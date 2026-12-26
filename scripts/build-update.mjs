// Source-only incremental LVL release archive. It never edits Git history or
// publishes a release; every archive byte comes from an audited HEAD Git blob.
// Added and changed installed sources are packed; deleted ones (and the old path of a
// moved one) go in the manifest's deletes, which the installed updater removes.
// Usage: node scripts/build-update.mjs --from v0.1.0 [--from-ref release-YYYY-MM-DD.N] [--out-dir dist]
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import AdmZip from "adm-zip";
import { isRetiredSetupSourceFile, isRunnerReleaseSourceFile, isRunnerTestSourceFile, isSetupSourceFile,
  isDeveloperSourceFile, isBinaryReleaseSource, isPrivateReleaseFile, androidTvLauncherBanner } from "./release-inputs.mjs";

const DEFAULT_ROOT = path.resolve(fileURLToPath(new URL("../", import.meta.url)));
const VERSION = /^(?:v)?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const HASH = /^[0-9a-f]{40,64}$/;
const SHA256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const MAX_FILE_BYTES = 16 * 1024 * 1024;
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const MAX_ZIP_BYTES = 80 * 1024 * 1024;
const MAX_FILE_COUNT = 2048;
const MAX_DIFF_BYTES = 8 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 512 * 1024;

// Stable workflow protocol: only an explicitly recognized installed-native
// incompatibility returns 42. Git, malformed source, environment and other
// builder failures return 1 and must stop publication without fallback.
export const NATIVE_INSTALLER_REQUIRED_EXIT = 42;
export class NativeInstallerRequiredError extends Error {
  constructor(message) { super(message); this.name = "NativeInstallerRequiredError"; }
}
const nativeInstallerRequired = (message) => { throw new NativeInstallerRequiredError(message); };

// An incremental payload never carries an installer, a binary runtime, native
// modules, generated executables or unreviewed developer fixtures.
// Top-level files the installed updater (runtime/update-apply.mjs, TOP) never deletes.
const TOP_LEVEL_FILES = new Set(["app.js", "index.html", "server.js", "package.json", "CHANGELOG.md"]);
// Repository, CI and release tooling that is never installed. Changing it
// doesn't touch the installed app, so it never forces the full installer.
const notInstalled = /^(?:README(?:\.[^/]*)?|LICENSE(?:\.[^/]*)?|\.gitignore|\.gitattributes|\.editorconfig|\.github\/.+|scripts\/.+|docs\/.+|tests\/.+|devtools\/.+|learning\/build-presets\.mjs)$/i;
// Android production build inputs are never installed by the Windows launcher.
// This intentionally excludes the Android local development/QA helpers and
// arbitrary android/* files: only reviewed Android source/build paths qualify.
// Never extend this exception to launcher/, installer/, runtime/ or dependencies.
const androidBuildOnly = /^android\/(?:RELEASE-NOTICE\.txt|app-version\.json|build\.gradle\.kts|gradle\.properties|server-preload\.cjs|settings\.gradle\.kts|stage-app\.mjs|update-apply\.mjs|app\/(?:build\.gradle\.kts|src\/main\/(?:AndroidManifest\.xml|kotlin\/[\w./-]+\.kt|res\/[\w./-]+\.xml))|native\/(?:Dockerfile|build-(?:node|ffmpeg)\.sh|docker-build\.ps1)|tools\/(?:build-release\.ps1|native-artifact\.mjs|release-assets\.mjs|release-check\.mjs|final-release-check\.mjs))$/;
// The reviewed troubleshooting collector, contracts and docs are repository-only.
// Use exact paths, not a support/ prefix: private config, unknown inputs and
// any path crossing into an installed location must still fail normal review.
const reportSupportBuildOnly = new Set([
  "support/README.txt",
  "support/cloudflare-reports/.gitignore",
  "support/cloudflare-reports/README.txt",
  "support/cloudflare-reports/migrations/0001_reports.sql",
  "support/cloudflare-reports/migrations/0002_detailed_report.sql",
  "support/cloudflare-reports/migrations/0003_report_description.sql",
  "support/cloudflare-reports/package-lock.json",
  "support/cloudflare-reports/package.json",
  "support/cloudflare-reports/retention-30d.sql",
  "support/cloudflare-reports/retention-preview.sql",
  "support/cloudflare-reports/src/ingest.js",
  "support/cloudflare-reports/test/ingest.test.mjs",
  "support/cloudflare-reports/test/local-worker.mjs",
  "support/cloudflare-reports/wrangler.jsonc",
  "support/cloudflare-reports/wrangler.production.jsonc.example",
  "support/problem-report-v1.schema.json",
  "support/problem-report-v2.schema.json",
  "support/problem-report-v3.schema.json",
]);
const windowsNotInstalled = (relative) => notInstalled.test(relative) || androidBuildOnly.test(relative) ||
  relative === androidTvLauncherBanner || isRunnerTestSourceFile(relative) || reportSupportBuildOnly.has(relative);
const windowsReserved = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

function versionParts(value) {
  const match = VERSION.exec(String(value || ""));
  if (!match) throw new Error(`Expected a plain three-part version (e.g. 0.1.1), got: ${String(value)}`);
  const parts = match.slice(1).map(Number);
  if (!parts.every((number) => Number.isSafeInteger(number) && number <= 2147483647))
    throw new Error(`Version exceeds supported limits: ${value}`);
  return { value: parts.join("."), parts };
}

function compareVersions(left, right) {
  const a = versionParts(left).parts;
  const b = versionParts(right).parts;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i] ? 1 : -1;
  return 0;
}

export function validatePatchPath(name) {
  if (typeof name !== "string" || !name || name.length > 240 || name.startsWith("/")
    || name.includes("\\") || name.includes(":") || /[\x00-\x1f\x7f<>"|?*]/.test(name))
    throw new Error(`Unsafe Git/ZIP path: ${JSON.stringify(name)}`);
  const segments = name.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === ".."
    || segment.startsWith(".") || segment.endsWith(".") || segment.endsWith(" ")
    || windowsReserved.test(segment) || Buffer.byteLength(segment, "utf8") > 255))
    throw new Error(`Unsafe Git/ZIP path: ${JSON.stringify(name)}`);
  return name;
}

function git(repoRoot, args, maxBuffer = MAX_DIFF_BYTES) {
  try {
    return execFileSync("git", ["-C", repoRoot, ...args], {
      encoding: "buffer", windowsHide: true, timeout: 20_000, maxBuffer,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    const detail = String(error.stderr || error.message || "").trim().slice(0, 700);
    throw new Error(`Git ${args[0]} failed: ${detail || "unknown error"}`);
  }
}

function gitText(repoRoot, args) {
  return git(repoRoot, args, 64 * 1024).toString("utf8").trim();
}

function readGitBlob(repoRoot, revision, relative, limit = MAX_FILE_BYTES) {
  validatePatchPath(relative);
  const listed = git(repoRoot, ["ls-tree", "-z", "--full-tree", revision, "--", relative]);
  const lines = listed.toString("utf8").split("\0").filter(Boolean);
  if (lines.length !== 1) throw new Error(`Missing or ambiguous tracked source blob: ${relative}`);
  const found = /^(\d{6}) (\w+) ([0-9a-f]{40,64})\t(.+)$/.exec(lines[0]);
  if (!found || found[4] !== relative || found[2] !== "blob" || found[1] !== "100644" || !HASH.test(found[3]))
    throw new Error(`Unsupported file mode, symlink, or object for patch: ${relative}`);
  const bytes = Number(gitText(repoRoot, ["cat-file", "-s", found[3]]));
  if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > limit)
    throw new Error(`Patch source exceeds ${limit} bytes: ${relative} (${bytes})`);
  const content = git(repoRoot, ["cat-file", "blob", found[3]], limit + 1024);
  if (content.length !== bytes) throw new Error(`Git blob size mismatch for ${relative}`);
  return content;
}

// Native-only changes are excluded from a source patch, but must still be
// ordinary, complete Git objects. Validate their tracked mode and existence
// without reading an installed executable (which may exceed patch size caps).
// A missing object or Git/environment failure is NOT a native fallback.
function verifyNativeGitBlob(repoRoot, revision, relative) {
  validatePatchPath(relative);
  const listed = git(repoRoot, ["ls-tree", "-z", "--full-tree", revision, "--", relative]);
  const lines = listed.toString("utf8").split("\0").filter(Boolean);
  if (lines.length !== 1) throw new Error(`Missing or ambiguous tracked native source: ${relative}`);
  const found = /^(\d{6}) (\w+) ([0-9a-f]{40,64})\t(.+)$/.exec(lines[0]);
  if (!found || found[4] !== relative || found[2] !== "blob"
      || !["100644", "100755"].includes(found[1]) || !HASH.test(found[3]))
    throw new Error(`Unsupported native Git object mode, symlink, or source: ${relative}`);
  const size = Number(gitText(repoRoot, ["cat-file", "-s", found[3]]));
  if (!Number.isSafeInteger(size) || size < 0)
    throw new Error(`Invalid native Git blob size: ${relative}`);
}

function parsedJson(bytes, label) {
  try {
    const value = JSON.parse(bytes.toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new Error("must be a JSON object");
    return value;
  } catch (error) {
    throw new Error(`Invalid ${label}: ${error.message}`);
  }
}

const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
function stringMap(value) {
  return record(value) && Object.values(value).every((entry) => typeof entry === "string");
}
const stringList = (value) => Array.isArray(value) && value.every((entry) => typeof entry === "string");
const binMap = (value) => typeof value === "string" || stringMap(value);
function validateNpmFields(value, label, { legacyLockEngines = false } = {}) {
  for (const name of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies",
    "scripts"]) {
    if (value[name] !== undefined && !stringMap(value[name]))
      throw new Error(`Invalid ${label} ${name} schema`);
  }
  // Some published npm lock entries retain an old upstream engines string
  // list (e.g. ["node >= 6.0"]); package.json itself still requires the npm
  // documented object of name-to-range strings. Numeric/object list items
  // are never accepted as a dependency or script map.
  if (value.engines !== undefined && !stringMap(value.engines)
      && !(legacyLockEngines && stringList(value.engines)))
    throw new Error(`Invalid ${label} engines schema`);
  for (const name of ["os", "cpu", "libc"]) {
    if (value[name] !== undefined && !stringList(value[name]))
      throw new Error(`Invalid ${label} ${name} schema`);
  }
  if (value.bin !== undefined && !binMap(value.bin))
    throw new Error(`Invalid ${label} bin schema`);
  if (value.packageManager !== undefined && typeof value.packageManager !== "string")
    throw new Error(`Invalid ${label} packageManager schema`);
  for (const name of ["bundledDependencies", "bundleDependencies"]) {
    if (value[name] !== undefined && typeof value[name] !== "boolean" && !stringList(value[name]))
      throw new Error(`Invalid ${label} ${name} schema`);
  }
  if (value.peerDependenciesMeta !== undefined &&
    (!record(value.peerDependenciesMeta) ||
      Object.values(value.peerDependenciesMeta).some((entry) =>
        !record(entry) || (entry.optional !== undefined && typeof entry.optional !== "boolean"))))
    throw new Error(`Invalid ${label} peerDependenciesMeta schema`);
}
function validatePackageMetadata(pkg, label) {
  if (!record(pkg) || typeof pkg.name !== "string" || !pkg.name.trim() || typeof pkg.version !== "string")
    throw new Error(`Invalid ${label} package name or version schema`);
  versionParts(pkg.version);
  validateNpmFields(pkg, label);
  if (pkg.type !== undefined && typeof pkg.type !== "string") throw new Error(`Invalid ${label} module type`);
  if (pkg.license !== undefined && (typeof pkg.license !== "string" || !pkg.license.trim()))
    throw new Error(`Invalid ${label} package license schema`);
}
// npm's lockfile packages keys identify filesystem-relative locations, not
// URLs or paths outside the project. The empty key denotes the root package;
// ordinary node_modules nesting and workspace paths are otherwise valid.
function validLockPackageLocation(location) {
  if (location === "") return true;
  if (location.startsWith("/") || /[\\:\x00-\x1f\x7f]/.test(location)) return false;
  return location.split("/").every((segment) =>
    segment !== "" && segment !== "." && segment !== "..");
}
function validateLockMetadata(lock, pkg, label) {
  if (!record(lock) || lock.version !== pkg.version || lock.name !== pkg.name ||
      !Number.isSafeInteger(lock.lockfileVersion) || lock.lockfileVersion < 1 ||
      !record(lock.packages) || !record(lock.packages[""]) ||
      lock.packages[""].version !== pkg.version || lock.packages[""].name !== pkg.name)
    throw new Error(`Invalid ${label} package-lock schema or package identity`);
  for (const [location, entry] of Object.entries(lock.packages)) {
    if (!validLockPackageLocation(location))
      throw new Error(`Invalid ${label} package-lock location: ${JSON.stringify(location)}`);
    if (!record(entry) || (entry.version !== undefined && typeof entry.version !== "string"))
      throw new Error(`Invalid ${label} package-lock packages entry ${location}`);
    if (entry.name !== undefined && typeof entry.name !== "string")
      throw new Error(`Invalid ${label} package-lock packages entry ${location} name schema`);
    validateNpmFields(entry, `${label} package-lock packages entry ${location}`,
      { legacyLockEngines: true });
    for (const flag of ["dev", "optional", "devOptional", "peer", "peerOptional",
      "inBundle", "hasInstallScript", "hasShrinkwrap", "link"]) {
      if (entry[flag] !== undefined && typeof entry[flag] !== "boolean")
        throw new Error(`Invalid ${label} package-lock packages entry ${location} ${flag} schema`);
    }
    for (const name of ["resolved", "integrity"]) {
      if (entry[name] !== undefined && typeof entry[name] !== "string")
        throw new Error(`Invalid ${label} package-lock packages entry ${location} ${name} schema`);
    }
  }
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort()
    .map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
  return JSON.stringify(value);
}

function onlyVersionChanged(oldValue, newValue, fromVersion, toVersion, lockfile = false) {
  if (oldValue.version !== fromVersion || newValue.version !== toVersion) return false;
  const oldCopy = structuredClone(oldValue);
  const newCopy = structuredClone(newValue);
  delete oldCopy.version;
  delete newCopy.version;
  if (lockfile) {
    if (oldCopy.packages?.[""]?.version !== fromVersion
      || newCopy.packages?.[""]?.version !== toVersion) return false;
    delete oldCopy.packages[""].version;
    delete newCopy.packages[""].version;
  }
  return stableJson(oldCopy) === stableJson(newCopy);
}

// -z gives literal paths (including tabs/quotes) and marks true renames rather
// than accidentally treating a move as a safe addition.
function changedEntries(repoRoot, oldCommit) {
  const data = git(repoRoot, ["diff", "--no-ext-diff", "--name-status", "-z", "--find-renames",
    oldCommit, "HEAD", "--"], MAX_DIFF_BYTES).toString("utf8").split("\0");
  const changes = [];
  for (let i = 0; i < data.length && data[i];) {
    const status = data[i++];
    if (!/^(?:A|M|D|T|R\d{1,3}|C\d{1,3})$/.test(status))
      throw new Error(`Unsupported Git diff status: ${status}`);
    const from = data[i++];
    if (from === undefined) throw new Error("Truncated Git diff paths");
    const to = /^[RC]/.test(status) ? data[i++] : null;
    if (/^[RC]/.test(status) && to === undefined) throw new Error("Truncated Git rename/copy");
    // Never-installed files may use dot folders (.github); skip them before
    // the strict path check that installed files must pass.
    if (windowsNotInstalled(from) && (to === null || windowsNotInstalled(to))) continue;
    validatePatchPath(from);
    if (to !== null) validatePatchPath(to);
    changes.push({ status, from, to });
    if (changes.length > MAX_FILE_COUNT * 4) throw new Error("Too many changed paths for an incremental patch");
  }
  return changes;
}

// Native changes justify a full installer only when they are *reviewed*
// source/build inputs. Unknown children of these directories (and any build/
// dist/node_modules artifact) must fail closed as ordinary source-review errors.
const reviewedNativeSources = new Set([
  "launcher/Launcher.cs", "launcher/LvlUpdater.cs", "launcher/LvlPopup.cs",
  "launcher/LvlSourceSandbox.cs", "launcher/LvlSourceWebView.cs", "launcher/LvlSourceCheck.cs",
  "installer/build.ps1", "installer/notices.mjs", "installer/setup.iss",
  "installer/stage.mjs", "installer/verify.mjs",
  "runtime/update-apply.mjs", "runtime/windows-install-transaction.mjs",
  "runtime/node.exe", "runtime/ffmpeg.exe", "runtime/ffprobe.exe",
  "installed-app.json", "THIRD_PARTY_NOTICES.txt",
]);
const installedNativeSource = /^(?:(?:launcher|installer|runtime|ext-runner|node_modules|build|dist)\/|installed-app\.json$|THIRD_PARTY_NOTICES\.txt$)/i;
function nativeIncompatibilityReason(relative, change) {
  if (installedNativeSource.test(relative))
    return `Full installer required: ${relative} changed (${change}). Launcher, runtime, packaging and dependencies cannot be patched.`;
  if (isBinaryReleaseSource(relative))
    return `Full installer required: binary/runtime file changed: ${relative}`;
  return null;
}

function inspectChangedPath(relative, change) {
  if (windowsNotInstalled(relative)) return "ignore";
  if (/^package-lock\.json$/i.test(relative)) return "lockfile";
  if (installedNativeSource.test(relative)) {
    if (!reviewedNativeSources.has(relative) && !isRunnerReleaseSourceFile(relative))
      throw new Error(`Full installer or source review required: unapproved native/build input ${relative} (${change})`);
    return "native";
  }
  if (isPrivateReleaseFile(relative)) throw new Error(`Full installer or source review required: unapproved private change ${relative}`);
  if (isDeveloperSourceFile(relative)) return "ignore";
  if (!isSetupSourceFile(relative) && !(change === "D" && isRetiredSetupSourceFile(relative)))
    throw new Error(`Full installer or source review required: unapproved change ${relative} (${change})`);
  return "include";
}

// Patch output has two lifetimes: a genuine native incompatibility must leave
// no probe/empty folders, and a failed source-only build must roll back *its
// own* temporary outputs and new folders. Never recursively remove anything.
// In particular, a destination beneath a junction must not follow it.
function verifyOutputHasNoLinkedAncestors(destination) {
  for (let cursor = destination; ; cursor = path.dirname(cursor)) {
    const stat = fs.lstatSync(cursor, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink())
      throw new Error(`Patch output must not traverse a symlink or junction: ${cursor}`);
    if (path.dirname(cursor) === cursor) break;
  }
}

function sameOwnedIdentity(current, original, type) {
  return current && current.dev === original.dev && current.ino === original.ino
    && !current.isSymbolicLink() && (type === "dir" ? current.isDirectory() : current.isFile());
}

function makeOutputDirectories(destination, existingAncestor, created) {
  let parent = existingAncestor;
  for (const segment of path.relative(existingAncestor, destination).split(path.sep).filter(Boolean)) {
    parent = path.join(parent, segment);
    try {
      fs.mkdirSync(parent);
      const stat = fs.lstatSync(parent);
      if (!stat.isDirectory() || stat.isSymbolicLink())
        throw new Error(`Patch output created unsafe directory: ${parent}`);
      created.push({ path: parent, stat });
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      const stat = fs.lstatSync(parent);
      if (!stat.isDirectory() || stat.isSymbolicLink())
        throw new Error(`Patch output path is not an ordinary directory: ${parent}`);
    }
  }
}

// Antivirus/indexers can retain transient Windows handles briefly. Retry only
// three bounded times; permanent failures are ordinary build errors with the
// exact owned residue reported, never a successful installer fallback.
function retryOwnedCleanup(operation) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try { return operation(); } catch (error) {
      if (attempt === 2 || !["EPERM", "EACCES", "EBUSY"].includes(error.code)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (attempt + 1));
    }
  }
}

function cleanupOwnedOutput(files, directories) {
  const failures = [];
  for (const item of [...files].reverse()) {
    try {
      retryOwnedCleanup(() => {
        const current = fs.lstatSync(item.path, { throwIfNoEntry: false });
        if (!current) return;
        if (!sameOwnedIdentity(current, item.stat, "file"))
          throw new Error(`Refusing to delete replaced patch temporary file: ${item.path}`);
        fs.unlinkSync(item.path);
      });
    } catch (error) {
      failures.push(`${item.path}: ${error.message}`);
    }
  }
  for (const item of [...directories].reverse()) {
    try {
      retryOwnedCleanup(() => {
        const current = fs.lstatSync(item.path, { throwIfNoEntry: false });
        if (!current) return;
        if (!sameOwnedIdentity(current, item.stat, "dir"))
          throw new Error(`Refusing to remove replaced patch directory: ${item.path}`);
        fs.rmdirSync(item.path); // Must be empty; never delete unrelated content.
      });
    } catch (error) {
      failures.push(`${item.path}: ${error.message}`);
    }
  }
  if (failures.length)
    throw new Error(`Patch output cleanup incomplete (owned residue may remain): ${failures.join("; ")}`);
}

function openOwnedTemporaryFile(filename, files) {
  const fd = fs.openSync(filename, "wx", 0o600);
  try {
    files.push({ path: filename, stat: fs.fstatSync(fd) });
    return fd;
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

function preflightNativeOutputDestination(destination, existingAncestor) {
  const directories = [];
  const files = [];
  try {
    makeOutputDirectories(destination, existingAncestor, directories);
    const fd = openOwnedTemporaryFile(
      path.join(destination, `.lvl-patch-preflight-${randomUUID()}.tmp`), files);
    fs.closeSync(fd);
  } finally {
    cleanupOwnedOutput(files, directories);
  }
}

/** Build one patch from an existing release tag to committed HEAD.
 * No Git writes, no worktree bytes, and no overwrite of existing release assets.
 * @returns {{archivePath:string, checksumPath:string, checksum:string, manifest:object}}
 */
export function buildUpdate({ repoRoot = DEFAULT_ROOT, fromVersion, fromRef = null, toVersion = null,
  outputDir = null } = {}) {
  if (!fromVersion) throw new Error("A prior release tag is mandatory: --from v0.1.0");
  const from = versionParts(fromVersion).value;
  const sourceTag = fromRef === null ? `v${from}` : fromRef;
  if (typeof sourceTag !== "string" || (sourceTag !== `v${from}` && !/^release-\d{4}-\d{2}-\d{2}\.[1-9]\d*$/.test(sourceTag)))
    throw new Error("Patch source tag must be the matching Windows version tag or a canonical combined release tag");
  const root = fs.realpathSync(path.resolve(repoRoot));
  // Do not compare Git's --show-toplevel spelling to Node's realpath. On
  // hosted Windows runners, Git may return an MSYS-style or differently
  // canonicalized path for the same directory. --show-prefix is empty only
  // when -C points at the actual worktree root (not a nested folder).
  if (gitText(root, ["rev-parse", "--is-inside-work-tree"]) !== "true"
      || gitText(root, ["rev-parse", "--show-prefix"]) !== "")
    throw new Error("Build root must be the exact Git repository root");
  const tag = `refs/tags/${sourceTag}`;
  const oldCommit = gitText(root, ["rev-parse", "--verify", `${tag}^{commit}`]);
  const headCommit = gitText(root, ["rev-parse", "--verify", "HEAD^{commit}"]);
  if (oldCommit === headCommit) throw new Error("No new commit since the prior release tag");
  try {
    git(root, ["merge-base", "--is-ancestor", oldCommit, headCommit], 64 * 1024);
  } catch {
    throw new Error(`Old release tag ${sourceTag} is not an ancestor of HEAD; cannot form a safe patch`);
  }

  const oldPackage = parsedJson(readGitBlob(root, oldCommit, "package.json", 1024 * 1024), "tagged package.json");
  const newPackageBytes = readGitBlob(root, headCommit, "package.json", 1024 * 1024);
  const newPackage = parsedJson(newPackageBytes, "HEAD package.json");
  validatePackageMetadata(oldPackage, "tagged");
  validatePackageMetadata(newPackage, "HEAD");
  if (oldPackage.name !== newPackage.name) throw new Error("Package identity changed; source review is required");
  if (oldPackage.version !== from) throw new Error(`Old version mismatch: tag ${sourceTag} contains package.json ${oldPackage.version}`);
  const to = versionParts(newPackage.version).value;
  if (newPackage.version !== to || compareVersions(to, from) <= 0)
    throw new Error(`Candidate HEAD package version ${newPackage.version} must be newer than ${from}`);
  if (toVersion !== null && versionParts(toVersion).value !== to)
    throw new Error(`Target version mismatch: requested ${toVersion} but HEAD package.json is ${to}`);
  // Validate both committed lockfile structures before deciding whether any
  // dependency change genuinely requires native/bootstrap rebuilding. An
  // invalid packages:null (or mismatched root identity) is an ordinary source
  // error, never the special installer fallback exit 42.
  const oldLock = parsedJson(readGitBlob(root, oldCommit, "package-lock.json", 16 * 1024 * 1024), "tagged package-lock.json");
  const newLock = parsedJson(readGitBlob(root, headCommit, "package-lock.json", 16 * 1024 * 1024), "HEAD package-lock.json");
  validateLockMetadata(oldLock, oldPackage, "tagged");
  validateLockMetadata(newLock, newPackage, "HEAD");
  // Collect native reasons, but defer the special exit-42 classification until
  // *every* changed source, its Git object and all ordinary builder constraints
  // have been validated. Never let diff iteration order mask a rejected source.
  const nativeReasons = [];
  if (!onlyVersionChanged(oldPackage, newPackage, from, to)) {
    // The reviewed MIT -> 0BSD migration is an installer incompatibility, not
    // patch-compatible metadata. Only version and that exact license may differ.
    const reviewedLicenseMigration = oldPackage.license === "MIT" && newPackage.license === "0BSD"
      && onlyVersionChanged({ ...oldPackage, license: "0BSD" }, newPackage, from, to);
    if (reviewedLicenseMigration) {
      nativeReasons.push("Full installer required: package.json license migrated from MIT to 0BSD");
    } else {
      // No other license transition can be concealed by an otherwise native
      // dependency or runtime change; those remain ordinary validation errors.
      if (oldPackage.license !== newPackage.license)
        throw new Error("Package metadata changed outside the reviewed version-only patch contract");
      const nativePackageFields = ["dependencies", "optionalDependencies", "peerDependencies", "bundledDependencies", "bundleDependencies",
        "engines", "scripts", "os", "cpu", "bin", "type", "packageManager"];
      if (nativePackageFields.some((field) => stableJson(oldPackage[field]) !== stableJson(newPackage[field])))
        nativeReasons.push("Full installer required: package.json changed installed dependencies, runtime or scripts");
      else throw new Error("Package metadata changed outside the reviewed version-only patch contract");
    }
  }

  const changed = changedEntries(root, oldCommit);
  const files = new Map();
  const deletes = new Set();
  const casefold = new Map();
  let totalBytes = 0;
  let changedPackage = false;
  // A deleted installed source goes in the manifest's deletes; the installed updater
  // (runtime/update-apply.mjs) removes it in the same transaction. The top-level files the
  // launcher and updater need can't be deleted by a patch.
  const removeSource = (source) => {
    const kind = inspectChangedPath(source, "D");
    if (kind === "ignore") return;
    if (kind === "lockfile" || TOP_LEVEL_FILES.has(source)) throw new Error(`Full installer required: ${source} can't be deleted by a patch`);
    if (kind === "native") {
      verifyNativeGitBlob(root, oldCommit, source);
      nativeReasons.push(nativeIncompatibilityReason(source, "D"));
      return;
    }
    deletes.add(source);
  };
  // A rename or copy is a deleted source (rename only) and an added destination.
  const expanded = [];
  for (const change of changed) {
    if (change.to === null) { expanded.push(change); continue; }
    if (/^R/.test(change.status)) expanded.push({ status: "D", from: change.from, to: null });
    expanded.push({ status: "A", from: change.to, to: null });
  }
  for (const change of expanded) {
    const source = change.from;
    if (change.status === "D") { removeSource(source); continue; }
    const kind = inspectChangedPath(source, change.status);
    if (kind === "ignore") continue;
    if (change.status !== "A" && change.status !== "M")
      throw new Error(`Full installer required: unsupported Git change ${change.status} on ${source}`);
    if (kind === "lockfile") {
      if (change.status !== "M") nativeReasons.push("Full installer required: package-lock.json was added/deleted/replaced");
      if (!onlyVersionChanged(oldLock, newLock, from, to, true))
        nativeReasons.push("Full installer required: package-lock.json dependency tree changed");
      continue; // Installer has runtime node_modules, never ships lockfile.
    }
    if (kind === "native") {
      verifyNativeGitBlob(root, headCommit, source);
      nativeReasons.push(nativeIncompatibilityReason(source, change.status));
      continue;
    }
    if (files.size >= MAX_FILE_COUNT) throw new Error(`Patch exceeds ${MAX_FILE_COUNT} files`);
    const folded = source.normalize("NFC").toLowerCase();
    if (casefold.has(folded)) throw new Error(`Case-insensitive archive path collision: ${source} and ${casefold.get(folded)}`);
    casefold.set(folded, source);
    const contents = source === "package.json" ? newPackageBytes : readGitBlob(root, headCommit, source);
    if (contents.length > MAX_FILE_BYTES) throw new Error(`Oversized patch file: ${source}`);
    totalBytes += contents.length;
    if (totalBytes > MAX_TOTAL_BYTES) throw new Error(`Patch exceeds ${MAX_TOTAL_BYTES} uncompressed bytes`);
    files.set(source, contents);
    if (source === "package.json") changedPackage = true;
  }
  if (!changedPackage) throw new Error("Updated HEAD package.json must be included in every versioned patch");
  for (const name of deletes) if (files.has(name)) deletes.delete(name);
  for (const name of deletes) {
    const folded = name.normalize("NFC").toLowerCase();
    if (casefold.has(folded)) throw new Error(`Case-insensitive path collision between a deleted and a patched file: ${name}`);
  }
  if (files.size + deletes.size > MAX_FILE_COUNT) throw new Error(`Patch exceeds ${MAX_FILE_COUNT} files`);
  const manifest = { format: "lvl-patch-v1", fromVersion: from, toVersion: to,
    files: [...files].sort(([a], [b]) => a.localeCompare(b, "en")).map(([relative, contents]) =>
      ({ path: relative, sha256: SHA256(contents) })), deletes: [...deletes].sort((a, b) => a.localeCompare(b, "en")) };
  const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2) + "\n", "utf8");
  if (manifestBytes.length > MAX_MANIFEST_BYTES) throw new Error("Oversized update manifest");
  const zip = new AdmZip();
  zip.addFile("manifest.json", manifestBytes);
  for (const item of manifest.files) zip.addFile(item.path, files.get(item.path));
  const zipBytes = zip.toBuffer();
  if (zipBytes.length > MAX_ZIP_BYTES) throw new Error("Compressed patch exceeds safety limit");

  const filename = `LVL-update-v${to}.zip`;
  const checksum = SHA256(zipBytes);
  const destination = path.resolve(outputDir || path.join(root, "dist"));
  const withinRepo = path.relative(root, destination).replaceAll("\\", "/");
  if (!withinRepo || (withinRepo !== ".." && !withinRepo.startsWith("../")
    && /^(?:assets|backend|frontend|learning|shared|launcher|installer|runtime|node_modules|scripts|tests)(?:\/|$)/i.test(withinRepo)))
    throw new Error("Patch output cannot overwrite the repository root or application/installer source directories");
  verifyOutputHasNoLinkedAncestors(destination);
  // Check the existing output ancestor without creating directories. A file
  // where an output directory is expected (or an inaccessible parent) is an
  // ordinary filesystem/environment error, even if a native change is present.
  let existingOutputAncestor = destination;
  let outputAncestorStat = fs.lstatSync(existingOutputAncestor, { throwIfNoEntry: false });
  while (!outputAncestorStat) {
    const parent = path.dirname(existingOutputAncestor);
    if (parent === existingOutputAncestor) throw new Error("Cannot resolve a usable patch output parent directory");
    existingOutputAncestor = parent;
    outputAncestorStat = fs.lstatSync(existingOutputAncestor, { throwIfNoEntry: false });
  }
  if (!outputAncestorStat.isDirectory())
    throw new Error(`Patch output ancestor is not a directory: ${existingOutputAncestor}`);
  fs.accessSync(existingOutputAncestor, fs.constants.W_OK);
  const archivePath = path.join(destination, filename);
  const checksumPath = `${archivePath}.sha256`;
  if (fs.existsSync(archivePath) || fs.existsSync(checksumPath))
    throw new Error(`Release asset already exists; refusing to overwrite: ${filename}`);
  // A native-only candidate still has to prove that the real output path is
  // usable. The temporary probe leaves no destination behind on fallback.
  if (nativeReasons.length > 0) {
    preflightNativeOutputDestination(destination, existingOutputAncestor);
    nativeInstallerRequired(nativeReasons[0]);
  }
  const nonce = randomUUID();
  const tempArchive = path.join(destination, `.${filename}.${nonce}.tmp`);
  const tempChecksum = `${tempArchive}.sha256`;
  const newDirectories = [];
  const ownedFiles = [];
  let published = false;
  try {
    makeOutputDirectories(destination, existingOutputAncestor, newDirectories);
    const archiveFd = openOwnedTemporaryFile(tempArchive, ownedFiles);
    try { fs.writeFileSync(archiveFd, zipBytes); } finally { fs.closeSync(archiveFd); }
    const checksumFd = openOwnedTemporaryFile(tempChecksum, ownedFiles);
    try { fs.writeFileSync(checksumFd, `${checksum} *${filename}\n`); } finally { fs.closeSync(checksumFd); }
    if (fs.existsSync(archivePath) || fs.existsSync(checksumPath))
      throw new Error(`Release asset already exists; refusing to overwrite: ${filename}`);
    fs.renameSync(tempArchive, archivePath);
    ownedFiles[0].path = archivePath;
    fs.renameSync(tempChecksum, checksumPath);
    ownedFiles[1].path = checksumPath;
    published = true;
  } finally {
    if (!published) cleanupOwnedOutput(ownedFiles, newDirectories);
  }
  return { archivePath, checksumPath, checksum, manifest };
}

function cli() {
  const args = process.argv.slice(2);
  const options = {};
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    const name = ({ "--from": "fromVersion", "--from-ref": "fromRef", "--to": "toVersion", "--out": "outputDir",
      "--out-dir": "outputDir", "--root": "repoRoot" })[key];
    if (!name || !args[i + 1] || args[i + 1].startsWith("--") || options[name] !== undefined)
      throw new Error("Usage: node scripts/build-update.mjs --from v0.1.0 [--from-ref release-YYYY-MM-DD.N] [--to 0.1.1] [--out-dir dist] [--root repo]");
    options[name] = args[++i];
  }
  const result = buildUpdate(options);
  console.log(`Built ${path.basename(result.archivePath)} (${result.manifest.files.length} reviewed files)\n${result.checksumPath}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { cli(); } catch (error) {
    console.error(`LVL patch build rejected: ${error.message}`);
    process.exitCode = error instanceof NativeInstallerRequiredError ? NATIVE_INSTALLER_REQUIRED_EXIT : 1;
  }
}
