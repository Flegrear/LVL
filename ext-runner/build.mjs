// Builds LVL's extension runner into ext-runner/build/dist:
//   lvl-ext-runner.jar, lib/*.jar, runtime/ (a Java runtime with only the modules
//   the runner uses, made with jlink) and NOTICE.txt.
// The JDK is the Eclipse Temurin pinned in jdk.json (jdk.mjs downloads it once), for
// Gradle and jlink alike: the runtime ships in LVL's installer, and Temurin's licence
// allows that. LVL_RUNNER_JDK=<folder> uses another JDK (local experiments only).
// Needs network for the first build.
// Usage: node ext-runner/build.mjs [--skip-fetch] [--skip-runtime]
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureJdk, JDK_PIN, releaseInfo, verifyJdkArchive, isPinnedJdk } from "./jdk.mjs";
import { verifyPinnedVendor } from "./fetch.mjs";
import { acquireSharedBuildLock, assertBuildOutput, assertFileInventory, checkedJson, hashFile,
  listOrdinaryFiles, sha256Bytes, verifyReviewedInputs, verifyDependencyFiles } from "../scripts/release-provenance.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, "build", "dist");
const pin = JSON.parse(fs.readFileSync(path.join(here, "suwayomi.json"), "utf8"));
const args = new Set(process.argv.slice(2));
const projectRoot = path.dirname(here);
const receiptName = 'ext-runner/build/runner-release.json';
// https://gradle.org/release-checksums/ (9.8.1 binary ZIP and wrapper JAR).
// The pinned Suwayomi commit has the URL but omits distributionSha256Sum.
export const GRADLE_PIN = Object.freeze({
  version: '9.8.1',
  url: 'https://services.gradle.org/distributions/gradle-9.8.1-bin.zip',
  distributionSha256: 'dce76f55f8e251a3a1f130eb120f30b3d271de2b76c9b0729d316b5a1b6dc01f',
  wrapperSha256: '3b8a25775a69158b5ad2b1d17a80a88dc7b40a352a73eb27d06c612a7ce68e98',
});
const ANDROID_JAR_PIN = Object.freeze({
  component: 'com.github.Suwayomi:android-jar:1.0.0',
  filename: 'android-jar-1.0.0.jar',
  sha256: '2743be4f4c9ba50f8c86ccc0769e5be5246542488b34e6085a2574ca8ac303e3',
});

// Independently enforce the same upstream compatibility API pin as Gradle,
// rather than accepting a mutually consistent but substituted receipt/JAR.
export function verifyPinnedRunnerAndroidJar(rows) {
  const matches = rows.filter(row => row[1] === ANDROID_JAR_PIN.component ||
    row[2]?.toLowerCase() === ANDROID_JAR_PIN.filename);
  if (matches.length !== 2 ||
      !['compileClasspath','runtimeClasspath'].every(configuration => matches.some(row =>
        row[0] === configuration && row[1] === ANDROID_JAR_PIN.component &&
        row[2] === ANDROID_JAR_PIN.filename && row[3] === ANDROID_JAR_PIN.sha256)))
    throw new Error('Runner Android compatibility dependency differs from reviewed pin');
  return true;
}

export function verifiedWrapperProperties(properties, wrapperSha256, pin = GRADLE_PIN) {
  const urls = [...properties.matchAll(/^distributionUrl=(.*)$/gm)];
  const hashes = [...properties.matchAll(/^distributionSha256Sum=(.*)$/gm)];
  if (urls.length !== 1 || urls[0][1].trim().replace('\\:', ':') !== pin.url ||
      wrapperSha256 !== pin.wrapperSha256 || hashes.length > 1 ||
      (hashes.length && hashes[0][1].trim() !== pin.distributionSha256))
    throw new Error('Pinned Gradle wrapper URL, JAR or distribution checksum differs');
  // Use a fresh distribution directory inside this wrapper's owned project.
  // A pre-existing .ok marker must never bypass ZIP verification.
  return [
    'distributionBase=PROJECT', 'distributionPath=wrapper/dists',
    'zipStoreBase=PROJECT', 'zipStorePath=wrapper/dists',
    'distributionUrl=' + pin.url.replace(':', '\\:'),
    'distributionSha256Sum=' + pin.distributionSha256,
    'networkTimeout=10000', 'validateDistributionUrl=true', '',
  ].join('\n');
}

function prepareReleaseWrapper() {
  const source = path.join(here, '.vendor/suwayomi/gradle/wrapper');
  const jar = path.join(source, 'gradle-wrapper.jar');
  const properties = verifiedWrapperProperties(fs.readFileSync(path.join(source, 'gradle-wrapper.properties'), 'utf8'), hashFile(jar));
  const root = assertBuildOutput(here, path.join(here, '.vendor', 'release-wrapper-' + randomUUID()));
  const target = path.join(root, 'gradle/wrapper');
  fs.mkdirSync(root);
  fs.mkdirSync(target, { recursive: true });
  const isolatedJar = path.join(target, 'gradle-wrapper.jar');
  fs.copyFileSync(jar, isolatedJar, fs.constants.COPYFILE_EXCL);
  if (hashFile(isolatedJar) !== GRADLE_PIN.wrapperSha256) throw new Error('Copied Gradle wrapper differs from pin');
  fs.writeFileSync(path.join(target, 'gradle-wrapper.properties'), properties, { flag: 'wx' });
  return isolatedJar;
}

// Reconcile the resolved runtime graph with the independently inventoried
// shipped JARs. A hash of arbitrary receipt JSON alone proves neither.
export function verifyRunnerDependencies(rows, outputDir, inputsDir = null) {
  if (!Array.isArray(rows) || !rows.length) throw new Error('Missing runner dependency inventory');
  const configurations = new Map([['compileClasspath', new Map()], ['runtimeClasspath', new Map()]]);
  const runtimeJars = new Map();
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 4) throw new Error('Invalid runner dependency row');
    const [configuration, component, filename, digest] = row;
    const entries = configurations.get(configuration);
    if (!entries || typeof component !== 'string' || !component.trim() || /[\x00-\x1f]/.test(component) ||
        typeof filename !== 'string' || !/^[\w.+-]+\.(?:jar|aar|zip|pom)$/.test(filename) ||
        typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest))
      throw new Error('Invalid runner dependency identity');
    const key = JSON.stringify([component, filename]);
    if (entries.has(key)) throw new Error('Duplicate runner dependency identity');
    entries.set(key, digest);
    if (configuration === 'runtimeClasspath' && filename.endsWith('.jar')) {
      const folded = filename.toLowerCase();
      if (runtimeJars.has(folded)) throw new Error('Colliding runner runtime JAR names');
      runtimeJars.set(folded, { filename, digest });
    }
  }
  const compile = configurations.get('compileClasspath'), runtime = configurations.get('runtimeClasspath');
  if (!compile.size || !runtime.size || !runtimeJars.size) throw new Error('Incomplete runner dependency inventory');
  for (const [key, digest] of compile) {
    if (runtime.has(key) && runtime.get(key) !== digest) throw new Error('Runner dependency bytes changed across classpaths');
  }
  const shipped = listOrdinaryFiles(path.join(outputDir, 'lib'));
  if (shipped.length !== runtimeJars.size || shipped.some(item => {
    const expected = runtimeJars.get(item.path.toLowerCase());
    return !expected || expected.filename !== item.path || expected.digest !== item.sha256;
  })) throw new Error('Shipped runner JARs differ from resolved runtime dependencies');
  // Gradle returns POM-only GraalVM platform artifacts in the runtime graph.
  // They are authenticated snapshot inputs, never shipped JARs.
  if (inputsDir !== null) verifyDependencyFiles(inputsDir, rows, { allowPom: true });
  return rows.length;
}

export function retainedJdkInventoryDigest(vendorDir, relative, pin = JDK_PIN) {
  // Only the fresh extraction allocated by ensureJdk is eligible, never a
  // development cache, arbitrary path, symlink or other worktree.
  if (typeof relative !== 'string' || !/^jdk-unpack-[A-Za-z0-9]{6}\/[\w.+-]+$/.test(relative) ||
      relative.split('/')[1] !== pin.release)
    throw new Error('Runner receipt lacks an owned extracted JDK identity');
  const home = assertBuildOutput(vendorDir, path.join(vendorDir, relative));
  if (!isPinnedJdk(home, pin)) throw new Error('Retained JDK identity differs from reviewed pin');
  return sha256Bytes(Buffer.from(JSON.stringify(listOrdinaryFiles(home))));
}

export function verifyRunnerOutputReceipt(receipt, { reviewedCommit, sourceInputs, vendor, jdkPin,
  jdkInventorySha256, dependencySha256, outputDir }) {
  if (receipt?.schemaVersion !== 1 || receipt.reviewedCommit !== reviewedCommit ||
      receipt.jdkArchiveSha256 !== jdkPin || receipt.dependenciesSha256 !== dependencySha256 ||
      !/^[a-f0-9]{64}$/.test(jdkInventorySha256 || '') ||
      receipt.jdkInventorySha256 !== jdkInventorySha256 ||
      JSON.stringify(receipt.sourceInputs) !== JSON.stringify(sourceInputs) ||
      JSON.stringify(receipt.vendor) !== JSON.stringify(vendor) ||
      receipt.gradleVersion !== GRADLE_PIN.version ||
      receipt.gradleDistributionSha256 !== GRADLE_PIN.distributionSha256 ||
      receipt.gradleWrapperSha256 !== GRADLE_PIN.wrapperSha256)
    throw new Error('Runner release receipt identity or build input mismatch');
  assertFileInventory(outputDir, receipt.output);
  if (!receipt.output.some(item => item.path === 'lvl-ext-runner.jar') ||
      !receipt.output.some(item => item.path.startsWith('runtime/bin/java')) ||
      !receipt.output.some(item => item.path.startsWith('lib/')))
    throw new Error('Runner release receipt has incomplete output');
  return receipt;
}

export function verifyRunnerReceipt({ root = projectRoot, reviewedCommit,
  outputDir = path.join(root, 'ext-runner/build/dist') }) {
  const source = verifyReviewedInputs({ root, reviewedCommit, platform: 'windows' });
  const vendor = verifyPinnedVendor(root, { verifyBuildTools: true });
  const jdk = checkedJson(path.join(root, 'ext-runner/jdk.json'));
  const entry = jdk.downloads[process.platform + '-' + process.arch];
  if (!entry) throw new Error('No release JDK pin for this platform');
  const archive = path.join(root, 'ext-runner/.vendor/jdk', path.basename(new URL(entry.url).pathname));
  verifyJdkArchive(archive, entry.sha256);
  const receipt = checkedJson(path.join(root, receiptName));
  const jdkInventorySha256 = retainedJdkInventoryDigest(path.join(root, 'ext-runner/.vendor/jdk'),
    receipt.jdkHome, jdk);
  const dependencies = path.join(root, 'ext-runner/build/runner-dependencies.json');
  const rows = JSON.parse(fs.readFileSync(dependencies, 'utf8'));
  verifyRunnerDependencies(rows, outputDir,
    path.join(root, 'ext-runner/build/runner-dependency-inputs'));
  verifyPinnedRunnerAndroidJar(rows);
  if (receipt.gradleVersion !== GRADLE_PIN.version ||
      receipt.gradleDistributionSha256 !== GRADLE_PIN.distributionSha256 ||
      receipt.gradleWrapperSha256 !== GRADLE_PIN.wrapperSha256)
    throw new Error('Runner receipt lacks the reviewed Gradle toolchain identity');
  return verifyRunnerOutputReceipt(receipt, { reviewedCommit, sourceInputs: source.inputs, vendor,
    jdkPin: entry.sha256, jdkInventorySha256, dependencySha256: hashFile(dependencies),
    outputDir });
}

// JDK modules the runner and the extensions use: images and fonts (java.desktop), the
// manifest XML, preferences, TLS with EC keys, other charsets and locales (sites'
// dates), zip file systems (bytecode fixes), and what GraalJS and Kotlin need.
export const MODULES = Object.freeze([
  "java.base", "java.desktop", "java.logging", "java.management", "java.naming", "java.net.http", "java.prefs",
  "java.sql", "java.xml", "jdk.charsets", "jdk.crypto.ec", "jdk.localedata", "jdk.unsupported", "jdk.zipfs",
]);

function run(command, commandArgs, options = {}) {
  const result = spawnSync(command, commandArgs, { stdio: "inherit", timeout: 20 * 60_000, shell: false, windowsHide: true, ...options });
  if (result.status !== 0) throw new Error(`${path.basename(command)} ${commandArgs.slice(0, 3).join(" ")} failed (${result.status ?? result.error?.message})`);
}

async function javaHome(release = false) {
  const override = process.env.LVL_RUNNER_JDK;
  if (override) {
    if (release) throw new Error('LVL_RUNNER_JDK override is development-only');
    if (!fs.existsSync(path.join(override, "bin", jlinkName()))) throw new Error(`LVL_RUNNER_JDK has no bin/${jlinkName()}: ${override}`);
    console.warn(`Using LVL_RUNNER_JDK (${releaseInfo(override).IMPLEMENTOR || "unknown vendor"}); don't ship this build unless its licence allows it.`);
    return override;
  }
  return ensureJdk(JDK_PIN, { release, offline: args.has('--offline') });
}
const jlinkName = () => (process.platform === "win32" ? "jlink.exe" : "jlink");

// A Java runtime's system properties ({ "java.vendor": "Eclipse Adoptium", … }). jlink's
// "release" file only lists the version and modules, so ask the runtime itself.
function runtimeProps(runtime) {
  const java = path.join(runtime, "bin", process.platform === "win32" ? "java.exe" : "java");
  if (!fs.existsSync(java)) return {};
  const probe = spawnSync(java, ["-XshowSettings:properties", "-version"], { encoding: "utf8", timeout: 60_000, windowsHide: true });
  return Object.fromEntries([...`${probe.stderr}${probe.stdout}`.matchAll(/^\s+([\w.]+) = (.*)$/gm)].map((match) => [match[1], match[2].trim()]));
}

function sizeOf(target) {
  if (!fs.existsSync(target)) return 0;
  const stat = fs.statSync(target);
  if (!stat.isDirectory()) return stat.size;
  return fs.readdirSync(target).reduce((sum, name) => sum + sizeOf(path.join(target, name)), 0);
}
const mb = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

export function notice() {
  return [
    "LVL extension runner",
    "",
    "Runs Mihon/Tachiyomi extensions for LVL's Comics section. It contains code from",
    `Suwayomi-Server (${pin.repo.replace(/\.git$/, "")}), commit ${pin.commit}:`,
    "- AndroidCompat and the suwayomi.* helpers, under the Mozilla Public License 2.0",
    "  (https://mozilla.org/MPL/2.0/). The source of those files is available at the",
    "  commit above; LVL's changed versions are in LVL's ext-runner folder.",
    "- The Tachiyomi source API (eu.kanade.tachiyomi.*), under the Apache License 2.0.",
    "- Android apksig (com.android.apksig.*), used for real APK signature verification,",
    "  is included in lib/ under the Apache License 2.0.",
    "The libraries in lib/ keep their own licences. Some jars carry their licence text;",
    "the installed LVL lists every jar in its THIRD_PARTY_NOTICES.txt.",
    "runtime/ is a Java runtime made with jlink from Eclipse Temurin (OpenJDK) "
      + `${runtimeProps(path.join(dist, "runtime"))["java.runtime.version"] || JDK_PIN.release},`,
    `under ${JDK_PIN.license}; its notices are in runtime/legal/.`,
    "",
  ].join("\n");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const explicitCommit = process.argv[process.argv.indexOf('--reviewed-commit') + 1];
  const reviewedCommit = args.has('--reviewed-commit') ? explicitCommit :
    (process.env.GITHUB_ACTIONS === 'true' ? process.env.GITHUB_SHA : null);
  if (args.has('--verify-release')) {
    if (!reviewedCommit) throw new Error('Runner verification requires a reviewed commit');
    console.log(JSON.stringify({ reviewedCommit, files: verifyRunnerReceipt({ reviewedCommit }).output.length }));
  } else {
  const release = Boolean(reviewedCommit);
  if (release && (args.has('--skip-fetch') || args.has('--skip-runtime') || process.env.LVL_RUNNER_JDK))
    throw new Error('Release runner requires fresh complete build with pinned JDK and vendor sources');
  if (release && args.has('--offline'))
    throw new Error('Release wrapper requires a fresh checksum-verified distribution; offline build unavailable');
  const source = release ? verifyReviewedInputs({ root: projectRoot, reviewedCommit, platform: 'windows' }) : null;
  const unlock = acquireSharedBuildLock(projectRoot);
  try {
  const receiptFile = assertBuildOutput(here, path.join(projectRoot, receiptName));
  if (fs.existsSync(receiptFile)) fs.unlinkSync(receiptFile);
  const home = await javaHome(release);
  console.log(`JDK: ${home}`);
  if (!args.has("--skip-fetch")) run(process.execPath, [path.join(here, "fetch.mjs"), ...(args.has('--offline') ? ['--offline'] : [])]);
  const vendor = release ? verifyPinnedVendor(projectRoot, { verifyBuildTools: true }) : null;
  const jdkInventory = release ? listOrdinaryFiles(home) : null;
  const gradlew = path.join(here, ".vendor", "suwayomi", process.platform === "win32" ? "gradlew.bat" : "gradlew");
  const releaseWrapper = release ? prepareReleaseWrapper() : null;
  assertBuildOutput(here, dist);
  const launcher = release ? path.join(home, 'bin', process.platform === 'win32' ? 'java.exe' : 'java') : gradlew;
  run(launcher, [...(release ? ['-classpath', releaseWrapper, 'org.gradle.wrapper.GradleWrapperMain'] : []),
    "-p", here, ...(release ? ['clean', 'runnerDependencyReceipt'] : []), "dist", "--console=plain", "--no-daemon",
    ...(args.has("--offline") ? ["--offline", "--max-workers=2", "-Pkotlin.compiler.execution.strategy=in-process"] : [])],
    { env: { ...process.env, JAVA_HOME: home }, shell: !release && process.platform === "win32" });
  if (!args.has("--skip-runtime")) {
    const runtime = path.join(dist, "runtime");
    // build/dist/runtime is this script's own output.
    fs.rmSync(assertBuildOutput(here, runtime), { recursive: true, force: true });
    run(path.join(home, "bin", jlinkName()), ["--add-modules", MODULES.join(","), "--strip-debug", "--no-header-files", "--no-man-pages",
      "--compress=zip-6", "--output", runtime]);
    const made = runtimeProps(runtime);
    console.log(`runtime/: ${made["java.vendor"] || "?"} ${made["java.runtime.version"] || "?"}`);
    if (!process.env.LVL_RUNNER_JDK && made["java.vendor"] !== JDK_PIN.implementor) throw new Error(`runtime/ was made from ${made["java.vendor"] || "an unknown JDK"}, not ${JDK_PIN.vendor}`);
  }
  fs.writeFileSync(path.join(dist, "NOTICE.txt"), notice());
  if (release) {
    const after = verifyReviewedInputs({ root: projectRoot, reviewedCommit, platform: 'windows' });
    if (JSON.stringify(after.inputs) !== JSON.stringify(source.inputs) ||
        JSON.stringify(verifyPinnedVendor(projectRoot, { verifyBuildTools: true })) !== JSON.stringify(vendor))
      throw new Error('Runner source or vendor inputs changed during build');
    assertFileInventory(home, jdkInventory);
    const jdkEntry = JDK_PIN.downloads[process.platform + '-' + process.arch];
    const jdkHome = path.relative(path.join(here, '.vendor/jdk'), home).replaceAll('\\', '/');
    const receipt = { schemaVersion: 1, reviewedCommit, sourceInputs: source.inputs, vendor,
      jdkArchiveSha256: jdkEntry.sha256, jdkHome, jdkInventorySha256: sha256Bytes(Buffer.from(JSON.stringify(jdkInventory))),
      gradleVersion: GRADLE_PIN.version, gradleDistributionSha256: GRADLE_PIN.distributionSha256,
      gradleWrapperSha256: GRADLE_PIN.wrapperSha256,
      dependenciesSha256: hashFile(path.join(here, 'build/runner-dependencies.json')),
      output: listOrdinaryFiles(dist) };
    fs.writeFileSync(receiptFile, JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx' });
    verifyRunnerReceipt({ reviewedCommit });
  }
  const parts = { "lvl-ext-runner.jar": path.join(dist, "lvl-ext-runner.jar"), "lib/": path.join(dist, "lib"), "runtime/": path.join(dist, "runtime") };
  for (const [name, target] of Object.entries(parts)) console.log(`${name.padEnd(20)} ${mb(sizeOf(target))}`);
  console.log(`${"total".padEnd(20)} ${mb(sizeOf(dist))}`);
  } finally { unlock(); }
  }
}
