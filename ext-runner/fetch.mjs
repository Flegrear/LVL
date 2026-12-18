// Gets the Suwayomi-Server sources the runner reuses, at the commit in suwayomi.json,
// and copies only the parts it needs into .vendor/src:
// - AndroidCompat (Android APIs on the JVM) and its Config module, without the
//   Chromium WebView layer (KCEF) and without the 38 MB of bundled fonts
//   (Typeface falls back to Java's fonts when they are missing);
// - the Tachiyomi source API (eu.kanade.tachiyomi), without the local source, the
//   Cloudflare interceptor and the files LVL replaces (NetworkHelper, AppInfo, AppModule);
// - four small Suwayomi helpers (bytecode fixes, child-first class loader, Rx bridge).
// Nothing from Suwayomi is committed to LVL. Usage: node ext-runner/fetch.mjs
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { assertUnlinkedPath, assertBuildOutput, acquireSharedBuildLock, listOrdinaryFiles } from "../scripts/release-provenance.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const pin = JSON.parse(fs.readFileSync(path.join(here, "suwayomi.json"), "utf8"));
const vendor = path.join(here, ".vendor");
const checkout = path.join(vendor, "suwayomi");
const out = path.join(vendor, "src", "main");

const SPARSE = [
  "/AndroidCompat/",
  "/server/src/main/kotlin/eu/kanade/tachiyomi/",
  "/server/src/main/kotlin/suwayomi/tachidesk/manga/impl/util/BytecodeEditor.kt",
  "/server/src/main/kotlin/suwayomi/tachidesk/manga/impl/util/ChildFirstURLClassLoader.kt",
  "/server/src/main/kotlin/suwayomi/tachidesk/manga/impl/util/lang/RxCoroutineBridge.kt",
  "/server/src/main/kotlin/suwayomi/tachidesk/manga/impl/util/lang/JsonObject.kt",
  "/gradle/",
  "/gradlew",
  "/gradlew.bat",
  "/LICENSE",
];

// [from (in the checkout), to (under .vendor/src/main), files to leave out (relative to from)]
const COPIES = [
  ["AndroidCompat/src/main/java", "java", [
    /^xyz\/nulldev\/androidcompat\/AndroidCompatInitializer\.kt$/,
    /^xyz\/nulldev\/androidcompat\/webkit\/(CefHelper|KcefHelper|KcefWebSettings|KcefWebViewProvider)\.kt$/,
    /^org\/chromium\//,
  ]],
  ["AndroidCompat/Config/src/main/java", "java", []],
  ["server/src/main/kotlin/eu/kanade/tachiyomi", "java/eu/kanade/tachiyomi", [
    /^source\/local\//,
    /^util\/storage\//,
    /^network\/interceptor\/CloudflareInterceptor\.kt$/,
    /^network\/NetworkHelper\.kt$/,
    /^(AppInfo|AppModule)\.kt$/,
    /^LICENSE$/,
  ]],
  ["server/src/main/kotlin/suwayomi", "java/suwayomi", []],
  ["AndroidCompat/src/main/resources", "resources", [/^font\//]],
];

function git(args, options = {}) {
  const result = spawnSync("git", args, { cwd: checkout, encoding: "utf8", timeout: 300_000, ...options });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${(result.stderr || result.stdout || "").trim().slice(0, 400)}`);
  return result.stdout.trim();
}

// The upstream tree specifies eol=crlf on Windows helper scripts. The release
// gate authenticates raw Git blobs, not the checkout-filtered representation.
// A newly owned vendor clone must therefore preserve bytes even when upstream
// or the user's global attributes request transformations.
export function configureRawVendorCheckout(directory) {
  const info = assertUnlinkedPath(path.join(directory, '.git/info'));
  const attributes = assertUnlinkedPath(path.join(info, 'attributes'));
  const contents = '* -text -eol -filter -ident -working-tree-encoding\n';
  if (fs.existsSync(attributes)) {
    if (fs.readFileSync(attributes, 'utf8') !== contents)
      throw new Error('Vendor raw checkout attributes differ; use a fresh isolated vendor checkout');
  } else {
    fs.writeFileSync(attributes, contents, { flag: 'wx' });
  }
}

function fetchCheckout() {
  assertUnlinkedPath(checkout);
  fs.mkdirSync(checkout, { recursive: true });
  if (!fs.existsSync(path.join(checkout, ".git"))) {
    git(["init", "-q"]);
    git(["config", "core.autocrlf", "false"]);
    configureRawVendorCheckout(checkout);
    git(["remote", "add", "origin", pin.repo]);
  }
  let head = "";
  try { head = git(["rev-parse", "HEAD"]); } catch { head = ""; }
  if (head === pin.commit) return false;
  if (process.argv.includes('--offline')) throw new Error('Pinned vendor checkout unavailable for offline build');
  git(["sparse-checkout", "set", "--no-cone", ...SPARSE]);
  git(["fetch", "-q", "--depth", "1", "--filter=blob:none", "origin", pin.commit]);
  git(["checkout", "-q", "--detach", "FETCH_HEAD"]);
  return true;
}

// Derive the exact selected source set from the pinned Git tree, not the
// mutable sparse working directory (which can contain ignored source files).
export function pinnedVendorSelection(projectRoot, { verifyBuildTools = false } = {}) {
  const runner = path.join(projectRoot, 'ext-runner');
  const pinned = JSON.parse(fs.readFileSync(path.join(runner, 'suwayomi.json'), 'utf8'));
  const source = assertUnlinkedPath(path.join(runner, '.vendor', 'suwayomi'));
  const invoke = args => {
    const result = spawnSync('git', ['-C', source, ...args], { encoding: 'utf8', timeout: 30000,
      maxBuffer: 8 * 1024 * 1024, windowsHide: true });
    if (result.status !== 0) throw new Error(`Cannot read pinned extension API Git tree: ${args[0]}`);
    return result.stdout;
  };
  if (!/^[a-f0-9]{40}$/.test(pinned.commit) ||
      invoke(['rev-parse', 'HEAD^{commit}']).trim() !== pinned.commit ||
      invoke(['status', '--porcelain', '--untracked-files=all']).trim())
    throw new Error('Extension API vendor source differs from its pinned Git commit');
  const tree = invoke(['ls-tree', '-r', '-z', pinned.commit, '--', ...SPARSE.map(name => name.replace(/^\//, '').replace(/\/$/, ''))]);
  const selection = new Map();
  const buildTools = [];
  for (const row of tree.split('\0').filter(Boolean)) {
    const match = /^(100644|100755) blob ([a-f0-9]{40})\t(.+)$/.exec(row);
    if (!match) throw new Error('Linked or malformed pinned extension API tree entry');
    const [, , oid, relative] = match;
    const rule = COPIES.find(([from]) => relative.startsWith(from + '/'));
    const tool = relative.startsWith('gradle/') || ['gradlew', 'gradlew.bat'].includes(relative);
    if (!rule && !(verifyBuildTools && tool)) continue;
    const tail = rule ? relative.slice(rule[0].length + 1) : relative;
    if (rule && rule[2].some(pattern => pattern.test(tail))) continue;
    const filename = assertBuildOutput(source, path.join(source, relative));
    const stat = fs.lstatSync(filename);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Invalid pinned extension source: ${relative}`);
    const bytes = fs.readFileSync(filename);
    const digest = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    if (digest !== oid) throw new Error(`Extension API vendor source differs from its pinned Git commit: ${relative}`);
    if (rule) {
      const target = `${rule[1]}/${tail}`;
      if (selection.has(target)) throw new Error(`Duplicate pinned source target: ${target}`);
      selection.set(target, bytes);
    } else buildTools.push({ path: relative, sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length });
  }
  if (!selection.size) throw new Error('Pinned extension API selection is empty');
  if (verifyBuildTools && !['gradlew', 'gradlew.bat', 'gradle/wrapper/gradle-wrapper.jar',
    'gradle/wrapper/gradle-wrapper.properties', 'gradle/libs.versions.toml'].every(name => buildTools.some(item => item.path === name)))
    throw new Error('Pinned Gradle wrapper/catalog inputs are incomplete');
  return { commit: pinned.commit, selection, buildTools: buildTools.sort((a, b) => a.path.localeCompare(b.path, 'en')) };
}

export function verifyPinnedVendor(projectRoot, options = {}) {
  const { commit, selection, buildTools } = pinnedVendorSelection(projectRoot, options);
  const root = path.join(projectRoot, 'ext-runner', '.vendor', 'src', 'main');
  const expected = [...selection].map(([relative, bytes]) => ({ path: relative,
    sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length }))
    .sort((a, b) => a.path.localeCompare(b.path, 'en'));
  const inventory = listOrdinaryFiles(root);
  if (JSON.stringify(inventory) !== JSON.stringify(expected))
    throw new Error('Generated extension API differs from the pinned Git source selection');
  return { commit, inventory, buildTools };
}

function copySelection() {
  const projectRoot = path.dirname(here);
  const { selection } = pinnedVendorSelection(projectRoot);
  const owned = assertBuildOutput(vendor, path.join(vendor, "src"));
  fs.rmSync(owned, { recursive: true, force: true });
  for (const [relative, bytes] of selection) {
    const target = assertBuildOutput(out, path.join(out, relative));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, bytes, { flag: 'wx' });
  }
  verifyPinnedVendor(projectRoot);
  return selection.size;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const release = acquireSharedBuildLock(path.dirname(here));
  try {
    const fetched = fetchCheckout();
    const count = copySelection();
    console.log(`Suwayomi ${pin.commit.slice(0, 10)}${fetched ? " fetched" : " already present"}; ${count} files in .vendor/src`);
  } finally { release(); }
}
