// Final APK and generated vendor verification are kept separate from the
// historically pinned native recipe verifier. Application-level changes do
// not invalidate the existing immutable Android native input artifact.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import AdmZip from 'adm-zip';
import { ABIS, checkNativeSources, checkStage, readAndroidVersion,
  verifyPinnedExtensionSource as verifyLegacyExtensionSource } from './release-check.mjs';
import { hashFile, listOrdinaryFiles, assertUnlinkedPath, verifyDependencyFiles } from '../../scripts/release-provenance.mjs';
import { verifyPinnedVendor } from '../../ext-runner/fetch.mjs';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ELF_MACHINE = { 'arm64-v8a': 183, x86_64: 62 };
const TOOLS = [['node','node','libnode_exec.so'], ['ffmpeg','ffmpeg','libffmpeg_exec.so'], ['ffmpeg','ffprobe','libffprobe_exec.so']];
// Observed in the retained Maven AAR, matching both published module variant
// digests and the Gradle content-addressed cache key. Keep the APK bytes exact.
export const QUICKJS = Object.freeze({
  component: 'app.cash.quickjs:quickjs-android:0.9.2',
  filename: 'quickjs-android-0.9.2.aar',
  sha256: 'b20a0addc8dd091b22f16c730000204030734231678d2b88538be0ac579510e2',
  jni: Object.freeze({
    'arm64-v8a': Object.freeze({bytes: 854224, sha256: 'b1cbb6a134d9def33e234bfc019c4c83df853435017ab5d0f066a65cb0ab8713'}),
    x86_64: Object.freeze({bytes: 928224, sha256: '91916976f38cf1b83d62a2dde3f41a0355284bf72c568c6a61e34e0a9388258f'}),
  }),
});
// Existing transitive runtime dependency of okhttp-zstd. Retained AAR,
// module metadata, and both actual AGP native-merge runs agree byte for byte.
export const ZSTD = Object.freeze({
  component: 'com.squareup.zstd:zstd-kmp-android:0.4.0',
  filename: 'zstd-kmp-release.aar',
  sha256: '2778570454ae78026df42ace7168b8a6500f2521a5d497f2ab2fc0f804247826',
  jni: Object.freeze({
    'arm64-v8a': Object.freeze({bytes: 731872, sha256: '10ec47f13bee884450b0911066019ba7aa6b4164a4c1f8c33c9d30dd3fd8868a'}),
    x86_64: Object.freeze({bytes: 816568, sha256: 'fefcbdcd59580a3043c62380a83d92f13c031c278481e22591a2c75112296e28'}),
  }),
});
const NATIVE_DEPENDENCIES = Object.freeze([
  [QUICKJS, 'libquickjs.so', 'QuickJS'],
  [ZSTD, 'libzstd-kmp.so', 'Zstd'],
]);
// AGP merges this asset from the actual OkHttp Android AAR, not the LVL
// stage. The retained module metadata and both the AAR and diagnostic APK
// asset bytes agree. It is not an arbitrary extra stage asset.
export const OKHTTP = Object.freeze({
  component: 'com.squareup.okhttp3:okhttp-android:5.5.0',
  filename: 'okhttp.aar',
  sha256: '6c7fd12f092e64ca2eae0b8a8023900c0d7ffec57888cf8abc8085c6f42e1dcc',
  asset: Object.freeze({path: 'PublicSuffixDatabase.list',
    sha256: 'c75ab827afd7ffff59a51b14729c25dbfc3b45237eb40ccf02bec7b7d44304a4', bytes: 132737}),
});
const PINNED_DEPENDENCIES = Object.freeze([
  ...NATIVE_DEPENDENCIES.map(([pin, , label]) => [pin, label]),
  [OKHTTP, 'OkHttp'],
]);
const fail = message => { throw new Error('Android final release: ' + message); };
// Inspect the resolved artifact bytes, not merely their Maven names. This
// covers class/JNI providers in ordinary JARs and AAR embedded JARs.
// It is not a general DEX or ELF symbol audit.
function verifyQuickJsProviders(inputsDir, rows) {
  const maxArchive = 128 * 1024 * 1024;
  const inspect = (zip, depth, owner) => {
    const entries = zip.getEntries();
    if (entries.length > 100000) fail('Oversized dependency archive inventory');
    const names = new Set();
    for (const entry of entries) {
      const name = entry.entryName;
      const key = name.toLowerCase();
      if (name.includes('\\') || name.startsWith('/') || name.replace(/\/$/, '').split('/').some(p => !p || p === '.' || p === '..') || names.has(key))
        fail('Unsafe or duplicate dependency archive entry');
      names.add(key);
      if (entry.isDirectory) continue;
      if (/(?:^|\/)app\/cash\/quickjs\/.*\.class$/i.test(name) || /(?:^|\/)libquickjs\.so$/i.test(name))
        fail('Unapproved QuickJS provider in ' + owner);
      if (/\.(?:jar|aar|zip)$/i.test(name)) {
        if (depth >= 2 || entry.header.size > maxArchive) fail('Unreviewed nested dependency archive');
        const nested = entry.getData();
        if (nested.length !== entry.header.size) fail('Invalid nested dependency archive');
        inspect(new AdmZip(nested), depth + 1, owner);
      }
    }
  };
  for (const [component, filename, digest] of rows) {
    if (component === QUICKJS.component && filename === QUICKJS.filename && digest === QUICKJS.sha256) continue;
    const file = path.join(inputsDir, digest, filename);
    if (ordinaryFile(file).size > maxArchive) fail('Oversized dependency archive');
    inspect(new AdmZip(file), 0, component);
  }
}
export function verifyAndroidDependencies(rows, inputsDir = null) {
  if (!Array.isArray(rows) || !rows.length) fail('Missing Android dependency inventory');
  const keys = new Set();
  const found = new Set();
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 3) fail('Invalid Android dependency row');
    const [component, filename, digest] = row;
    if (typeof component !== 'string' || !component.trim() || /[\x00-\x1f]/.test(component) ||
        typeof filename !== 'string' || !/^[\w.+-]+\.(?:aar|jar|zip)$/.test(filename) ||
        typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) fail('Invalid Android dependency identity');
    const key = JSON.stringify([component, filename]);
    if (keys.has(key)) fail('Duplicate Android dependency identity');
    keys.add(key);
    // Reject known competing QuickJS identities before accepting a receipt.
    // This is a metadata policy, not a general duplicate-class/DEX audit.
    const quickjsRelated = /quickjs/i.test(component) || /quickjs/i.test(filename) ||
      digest === QUICKJS.sha256 || digest === 'ce7e15ccfa51b5599201c7304b7601c71609a81711e4728dc3fa75e793f13584';
    if (quickjsRelated && (component !== QUICKJS.component || filename !== QUICKJS.filename || digest !== QUICKJS.sha256))
      fail('QuickJS AAR does not match reviewed dependency bytes (unapproved identity)');
    for (const [pin, label] of PINNED_DEPENDENCIES) {
      if (component !== pin.component && filename !== pin.filename) continue;
      if (component !== pin.component || filename !== pin.filename || digest !== pin.sha256)
        fail(label + ' AAR does not match reviewed dependency bytes');
      found.add(pin);
    }
  }
  for (const [pin, label] of PINNED_DEPENDENCIES)
    if (!found.has(pin)) fail('Missing reviewed ' + label + ' AAR');
  if (inputsDir !== null) {
    verifyDependencyFiles(inputsDir, rows);
    verifyQuickJsProviders(inputsDir, rows);
  }
  return rows;
}
export function verifyQuickJsLibrary(item, abi) {
  const expected = QUICKJS.jni[abi];
  if (!expected || item?.path !== `lib/${abi}/libquickjs.so` ||
      item.source !== 'dependency' || item.bytes !== expected.bytes || item.sha256 !== expected.sha256)
    fail('QuickJS JNI library does not match reviewed AAR bytes');
}
export function verifyNativeDependencyLibraries(items, abi) {
  if (!ABIS.includes(abi) || !Array.isArray(items)) fail('Invalid dependency JNI inventory');
  const dependencies = items.filter(item => item.source === 'dependency');
  for (const [pin, name, label] of NATIVE_DEPENDENCIES) {
    const matches = dependencies.filter(item => item.path === `lib/${abi}/${name}`);
    const expected = pin.jni[abi];
    if (matches.length !== 1 || matches[0].bytes !== expected.bytes || matches[0].sha256 !== expected.sha256)
      fail(label + ' JNI library does not match reviewed AAR bytes');
  }
  if (dependencies.length !== NATIVE_DEPENDENCIES.length) fail('Unapproved dependency JNI inventory');
}
function ordinaryFile(file) {
  assertUnlinkedPath(file);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.isSymbolicLink() || !stat.size) fail('missing or invalid file: ' + file);
  return stat;
}
export function verifyPinnedExtensionSource(projectRoot = ROOT) {
  const legacy = verifyLegacyExtensionSource(projectRoot);
  const proof = verifyPinnedVendor(projectRoot);
  const inventory = proof.inventory.filter(item => item.path.startsWith('java/'))
    .map(item => ({ ...item, path: item.path.slice(5) }));
  if (proof.commit !== legacy.commit || JSON.stringify(inventory) !== JSON.stringify(legacy.inventory))
    fail('Generated extension API differs from the pinned Git source selection');
  return { commit: proof.commit, inventory };
}

function apkEntries(apk) {
  ordinaryFile(apk);
  const packaged = new AdmZip(apk);
  const entries = new Map();
  for (const entry of packaged.getEntries()) {
    const name = entry.entryName;
    if (name.includes('\\') || name.startsWith('/') || name.replace(/\/$/, '').split('/').some(part => !part || part === '.' || part === '..') ||
        entries.has(name)) fail(`Unsafe or duplicate APK entry: ${name}`);
    entries.set(name, entry);
  }
  return entries;
}

// The standalone repository demo is not an installed Android asset. Inspect
// the actual embedded archive, even when the stage receipt agrees with it.
function assertNoRepositoryExamples(entries) {
  const isExample = name => /^(?:assets\/)?examples(?:\/|$)/i.test(name.replaceAll('\\', '/'));
  if ([...entries.keys()].some(isExample)) fail('Source-only example in APK assets');
  const app = entries.get('assets/lvl-app.zip');
  if (!app || app.isDirectory || app.header.size > 400 * 1024 * 1024)
    fail('Missing or oversized embedded Android app ZIP');
  const archive = new AdmZip(app.getData());
  if (archive.getEntries().some(entry => isExample(entry.entryName)))
    fail('Source-only example in embedded Android app ZIP');
}

// Pinned AGP adds these two binary, DEX-derived startup profiles outside its
// merged assets. Keep them in the total inventory, but require independent
// byte evidence from the clean compileReleaseArtProfile task, not the APK.
const ART_PROFILES = [
  ['baseline.prof', 'binary_art_profile', '70726f0030313000'],
  ['baseline.profm', 'binary_art_profile_metadata', '70726d0030303200'],
];
const artAsset = name => /^dexopt(?:\/|$)/i.test(name);
const maxArtProfileBytes = 1024 * 1024;

function artProfileRecord(name, data, expectedHeader) {
  if (data.length <= 8 || data.length > maxArtProfileBytes ||
      data.subarray(0, 8).toString('hex') !== expectedHeader)
    fail('Unexpected generated ART profile format or size: ' + name);
  return { path: 'dexopt/' + name,
    sha256: crypto.createHash('sha256').update(data).digest('hex'), bytes: data.length };
}

export function readGradleArtProfiles(appBuildDir) {
  return ART_PROFILES.map(([name, intermediate, header]) => {
    const file = path.join(appBuildDir, 'intermediates', intermediate, 'release', 'compileReleaseArtProfile', name);
    assertUnlinkedPath(file);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size > maxArtProfileBytes)
      fail('Missing or oversized Gradle ART profile output: ' + name);
    return artProfileRecord(name, fs.readFileSync(file), header);
  });
}

function checkArtProfileReceipt(entries, proof) {
  const actual = [...entries].filter(([name, entry]) => name.startsWith('assets/') &&
    artAsset(name.slice(7)) && !entry.isDirectory);
  if (!Array.isArray(proof) || actual.length !== proof.length ||
      (actual.length !== 0 && actual.length !== ART_PROFILES.length))
    fail('Signed APK ART profile pair differs from reviewed Gradle output');
  if (actual.length === 0) return [];
  return ART_PROFILES.map(([name, , header], i) => {
    const entry = entries.get('assets/dexopt/' + name);
    if (!entry || entry.isDirectory || entry.header.size > maxArtProfileBytes)
      fail('Missing or oversized signed APK ART profile: ' + name);
    const row = artProfileRecord(name, entry.getData(), header);
    if (proof[i]?.path !== row.path || proof[i].bytes !== row.bytes || proof[i].sha256 !== row.sha256)
      fail('Signed APK ART profile bytes differ from reviewed Gradle output: ' + name);
    return row;
  });
}

export function checkApkStageAssets(apk, stage, { abi = null, dependencies = null, artProfiles = [] } = {}) {
  const assets = path.join(stage, 'assets');
  const stagedAssets = listOrdinaryFiles(assets);
  if (stagedAssets.some(entry => entry.path.toLowerCase() === OKHTTP.asset.path.toLowerCase()))
    fail('Dependency asset must not originate from the application stage');
  if (stagedAssets.some(entry => artAsset(entry.path))) fail('ART profiles must not originate from the application stage');
  if (dependencies !== null) verifyAndroidDependencies(dependencies);
  const entries = apkEntries(apk);
  const verifiedProfiles = checkArtProfileReceipt(entries, artProfiles);
  const expected = [...stagedAssets, ...(dependencies === null ? [] : [OKHTTP.asset]), ...verifiedProfiles]
    .sort((a,b) => a.path.localeCompare(b.path, 'en'));
  if (!expected.some(entry => entry.path === 'lvl-stage-provenance.json') ||
      !expected.some(entry => entry.path === 'lvl-app.zip')) fail('missing reviewed APK payload inventory');
  const packagedAssets = [...entries].filter(([name, entry]) => name.startsWith('assets/') && !entry.isDirectory);
  if (packagedAssets.length !== expected.length) fail('Signed APK asset inventory differs from reviewed stage and dependencies');
  for (const entry of expected) {
    const embedded = entries.get(`assets/${entry.path}`);
    if (!embedded || embedded.isDirectory || embedded.header.size !== entry.bytes ||
        crypto.createHash('sha256').update(embedded.getData()).digest('hex') !== entry.sha256) {
      fail(`Signed APK does not embed the reviewed stage asset: ${entry.path}`);
    }
  }
  assertNoRepositoryExamples(entries);
  const native = [];
  if (abi !== null) {
    if (!ABIS.includes(abi)) fail('APK verification requires a supported split ABI');
    const staged = listOrdinaryFiles(path.join(stage, 'jniLibs', abi));
    const required = TOOLS.map(([, , name]) => name).sort();
    if (JSON.stringify(staged.map(item => item.path).sort()) !== JSON.stringify(required))
      fail('Unexpected reviewed native split inventory');
    const nativeEntries = [...entries].filter(([name, entry]) => name.startsWith('lib/') && !entry.isDirectory);
    for (const [name, entry] of nativeEntries) {
      const [prefix, actualAbi, basename, ...rest] = name.split('/');
      if (prefix !== 'lib' || actualAbi !== abi || rest.length || !/^[\w.-]+\.so$/.test(basename))
        fail(`Wrong ABI or invalid native library path: ${name}`);
      const contents = entry.getData();
      if (contents.length < 64 || contents.subarray(0, 4).toString('hex') !== '7f454c46' ||
          contents[4] !== 2 || contents[5] !== 1 || contents.readUInt16LE(18) !== ELF_MACHINE[abi])
        fail(`Wrong ELF architecture in APK: ${name}`);
      const digest = crypto.createHash('sha256').update(contents).digest('hex');
      const expectedLib = staged.find(item => item.path === basename);
      if (expectedLib && (expectedLib.sha256 !== digest || expectedLib.bytes !== contents.length))
        fail(`Signed APK native library differs from reviewed stage: ${name}`);
      if (!expectedLib && !NATIVE_DEPENDENCIES.some(([, name]) => basename === name)) fail(`Unapproved APK native library: ${name}`);
      native.push({ path: name, sha256: digest, bytes: contents.length, source: expectedLib ? 'stage' : 'dependency' });
    }
    for (const name of required) if (!native.some(item => item.path === `lib/${abi}/${name}`))
      fail(`Missing staged native library in APK: ${abi}/${name}`);
    native.sort((a, b) => a.path.localeCompare(b.path, 'en'));
    if (dependencies !== null) {
      verifyAndroidDependencies(dependencies);
      verifyNativeDependencyLibraries(native, abi);
    }
  }
  return { apk: path.basename(apk), sha256: hashFile(apk), verifiedAssetCount: expected.length,
    assetsSha256: crypto.createHash('sha256').update(JSON.stringify(expected)).digest('hex'),
    stageProvenanceSha256: hashFile(path.join(assets, 'lvl-stage-provenance.json')), abi, native,
    ...(verifiedProfiles.length ? { artProfiles: verifiedProfiles } : {}),
    ...(dependencies === null ? {} : { dependencies }) };
}

// Publication can independently recheck the receipt against the actual APK
// without a loose staging directory or Android tools.
export function verifyApkReceiptBytes(apk, receipt, { reviewedCommit, version, versionCode }) {
  const entries = apkEntries(apk);
  assertNoRepositoryExamples(entries);
  const verifiedProfiles = new Set(checkArtProfileReceipt(entries, receipt.artProfiles ?? []).map(item => item.path));
  const row = (name, entry) => {
    const bytes = entry.getData();
    return { path: name, sha256: crypto.createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length };
  };
  const assets = [...entries].filter(([name, entry]) => name.startsWith('assets/') && !entry.isDirectory)
    .map(([name, entry]) => row(name.slice(7), entry)).sort((a, b) => a.path.localeCompare(b.path, 'en'));
  if (assets.length !== receipt.verifiedAssetCount ||
      crypto.createHash('sha256').update(JSON.stringify(assets)).digest('hex') !== receipt.assetsSha256)
    fail('Final APK asset receipt differs from embedded inventory');
  verifyAndroidDependencies(receipt.dependencies);
  const dependencyAssets = assets.filter(item => item.path.toLowerCase() === OKHTTP.asset.path.toLowerCase());
  const dependencyAsset = dependencyAssets[0];
  if (dependencyAssets.length !== 1 || dependencyAsset.path !== OKHTTP.asset.path || dependencyAsset.bytes !== OKHTTP.asset.bytes ||
      dependencyAsset.sha256 !== OKHTTP.asset.sha256)
    fail('Final APK OkHttp dependency asset differs from reviewed AAR bytes');
  const stage = JSON.parse(entries.get('assets/lvl-stage-provenance.json').getData().toString('utf8'));
  const manifest = JSON.parse(entries.get('assets/lvl-app.json').getData().toString('utf8'));
  const proofSha = assets.find(item => item.path === 'lvl-stage-provenance.json')?.sha256;
  if (proofSha !== receipt.stageProvenanceSha256 || manifest.releaseProvenanceSha256 !== proofSha ||
      stage.reviewedCommit !== reviewedCommit || manifest.reviewedCommit !== reviewedCommit ||
      stage.candidateVersion !== version || manifest.version !== version || manifest.versionCode !== versionCode ||
      manifest.sha256 !== assets.find(item => item.path === 'lvl-app.zip')?.sha256 ||
      JSON.stringify(assets.filter(item => !verifiedProfiles.has(item.path) &&
        !['lvl-app.zip','lvl-app.json','lvl-stage-provenance.json',OKHTTP.asset.path].includes(item.path))) !== JSON.stringify(stage.nativeAssets))
    fail('Final APK embedded stage identity or native asset receipt mismatch');
  const libraries = [...entries].filter(([name, entry]) => name.startsWith('lib/') && !entry.isDirectory)
    .map(([name, entry]) => {
      const item = row(name, entry);
      const staged = stage.jniLibs.find(input => name === 'lib/' + input.path);
      if (staged && (staged.sha256 !== item.sha256 || staged.bytes !== item.bytes))
        fail('Final APK embedded native input differs from stage receipt');
      return { ...item, source: staged ? 'stage' : 'dependency' };
    }).sort((a, b) => a.path.localeCompare(b.path, 'en'));
  if (JSON.stringify(libraries) !== JSON.stringify(receipt.native)) fail('Final APK native receipt differs from embedded inventory');
  if (receipt.dependencies !== undefined) {
    verifyAndroidDependencies(receipt.dependencies);
    verifyNativeDependencyLibraries(libraries, receipt.abi);
  }
  return true;
}

export function verifyApkBadging(badging, { abi, version, versionCode }) {
  if (!ABIS.includes(abi)) fail('Invalid APK ABI identity');
  const lines = String(badging).split(/\r?\n/);
  const packages = lines.filter(line => line.startsWith('package:'));
  const codes = lines.filter(line => line.startsWith('native-code:'));
  const fields = Object.fromEntries([...(packages[0] || '').matchAll(/(\w+)='([^']*)'/g)].map(match => [match[1], match[2]]));
  if (packages.length !== 1 || fields.name !== 'io.github.flegrear.lvl' ||
      fields.versionName !== version || fields.versionCode !== String(versionCode) ||
      codes.length !== 1 || codes[0].trim() !== `native-code: '${abi}'` ||
      lines.some(line => /^application-debuggable(?:\s|$)/.test(line)))
    fail(`APK identity/version/ABI/debug flag mismatch for ${abi}`);
  return { applicationId: fields.name, version, versionCode, abi, debuggable: false };
}

function argsToOptions(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (!["--native-dir", "--stage-dir", "--version", "--reviewed-commit", "--apk", "--abi", "--badging-file", "--dependencies-file", "--dependencies-dir", "--gradle-app-build-dir"].includes(argv[i]) || !argv[i + 1] || o[argv[i]]) fail("usage: --native-dir <dir> [--stage-dir <dir> --version X.Y.Z --reviewed-commit <full-id> --apk <signed.apk> --abi <abi> --badging-file <aapt-output> --dependencies-file <json> --dependencies-dir <dir> --gradle-app-build-dir <dir>]");
    o[argv[i]] = argv[i + 1];
  }
  if (Boolean(o["--stage-dir"]) !== Boolean(o["--version"])) fail("--stage-dir requires --version, and vice versa");
  if (Boolean(o["--stage-dir"]) !== Boolean(o["--reviewed-commit"])) fail("staged release requires a reviewed commit");
  if (o["--apk"] && (!o["--stage-dir"] || !o["--abi"] || !o["--badging-file"] || !o["--dependencies-file"] || !o["--dependencies-dir"] || !o["--gradle-app-build-dir"])) fail('signed APK verification requires reviewed stage, ABI, dependency, manifest and Gradle ART profile evidence');
  if (!o["--apk"] && (o["--abi"] || o["--badging-file"] || o["--dependencies-file"] || o["--dependencies-dir"] || o["--gradle-app-build-dir"])) fail('APK identity options require --apk');
  return o;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const opts = argsToOptions(process.argv.slice(2));
    const native = checkNativeSources(path.resolve(opts["--native-dir"] || path.join(ROOT, "build/android-native")));
    const stage = opts["--stage-dir"] ? checkStage(path.resolve(opts["--stage-dir"]), opts["--version"],
      { reviewedCommit: opts["--reviewed-commit"] }) : null;
    if (stage) verifyPinnedExtensionSource(ROOT);
    const dependencies = opts["--apk"] ? verifyAndroidDependencies(
      JSON.parse(fs.readFileSync(opts["--dependencies-file"], 'utf8')), path.resolve(opts["--dependencies-dir"])) : null;
    const apk = opts["--apk"] ? {
      ...checkApkStageAssets(path.resolve(opts["--apk"]), path.resolve(opts["--stage-dir"]), {
        abi: opts["--abi"], dependencies, artProfiles: readGradleArtProfiles(path.resolve(opts["--gradle-app-build-dir"])) }),
      identity: verifyApkBadging(fs.readFileSync(opts["--badging-file"], 'utf8'), {
        abi: opts["--abi"], version: opts["--version"], versionCode: readAndroidVersion().versionCode }),
    } : null;
    console.log(JSON.stringify({ ok: true, native, stage, apk }));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

