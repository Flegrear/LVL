// The files LVL keeps in the sync storage (a GitHub repo, a Google Drive app folder, a folder):
//   lvl-sync.json                      format version, encryption settings, passphrase check
//   changes/<device>/000001.json       changes made on one device, numbered, never edited
//   snapshots/<device>.json            one device's whole view now and then, so a new device
//                                      reads a snapshot plus the later change files
// Only the device in the path writes its files, so two devices never write the same file.
// Files are plain JSON by default; with the passphrase option every file except lvl-sync.json
// is encrypted (crypto.js), its path bound to it.
// storage: { list() -> [{ path, version }], read(path, version) -> text,
//            write(path, text, { version }) -> new version,
//            head() -> { version } (optional: the whole storage's version, cheap to ask) }
import { SYNC_FORMAT, SYNC_FORMAT_VERSION, createRegistry } from "./records.js";
import { decryptText, encryptText, makeCheck, newKdfSettings, validateKdf } from "./crypto.js";

export const SETTINGS_FILE = "lvl-sync.json";
const CHANGE_FILE = /^changes\/([a-z0-9][a-z0-9-]{2,31})\/(\d{6})\.json$/;
const SNAPSHOT_FILE = /^snapshots\/([a-z0-9][a-z0-9-]{2,31})\.json$/;
const MAX_CHANGES_PER_FILE = 5000;
const MAX_SNAPSHOT_RECORDS = 100_000;
export const MAX_SYNC_FILE_BYTES = 64 * 1024 * 1024;
const MAX_FILE_BYTES = MAX_SYNC_FILE_BYTES;
// Bound the fresh pull retained by the preapply journal. These are admission
// ceilings, not a claim that JS heap or existing local state is this size.
export const SYNC_PULL_LIMITS = Object.freeze({ bytes: 128 * 1024 * 1024, records: 200_000, files: 4096 });
const MAX_CHANGE_SEQUENCE = 999_999; // The v1 immutable filename grammar contains six digits.
const encoder = new TextEncoder();
// Local checkpoint markers, never remote paths. Old clients ignore them.
const VALIDATED = "!validated-v2";
const rejectedKey = (path) => `!rejected:${path}`;
const observedKey = (path) => `!observed:${path}`;
const validSeq = (seq, minimum) => Number.isSafeInteger(seq) && seq >= minimum && seq <= MAX_CHANGE_SEQUENCE;
const boundedByteLength = (text) => {
  if (typeof text !== "string" || text.length > MAX_FILE_BYTES) return -1;
  const bytes = encoder.encode(text).length;
  return bytes <= MAX_FILE_BYTES ? bytes : -1;
};
// JSON.stringify's two-space layout, counted from the compact representation.
// Count indentation without allocating a potentially huge pretty string for a
// deeply nested (but compact, otherwise valid) record.
function prettyBytes(compact, depth = 0) {
  let bytes = encoder.encode(compact).length, quoted = false, escaped = false;
  for (let i = 0; i < compact.length; i++) {
    const c = compact[i];
    if (quoted) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') quoted = false;
      continue;
    }
    if (c === '"') quoted = true;
    else if (c === "{" || c === "[") {
      depth++;
      if (compact[i + 1] !== (c === "{" ? "}" : "]")) bytes += 1 + 2 * depth;
    } else if (c === "}" || c === "]") {
      depth--;
      if (compact[i - 1] !== (c === "}" ? "{" : "[")) bytes += 1 + 2 * depth;
    } else if (c === ",") bytes += 1 + 2 * depth;
    else if (c === ":") bytes++;
  }
  return bytes;
}
// AES-GCM adds a 16-byte authentication tag and a fixed 12-byte IV. The
// resulting JSON envelope contains only ASCII base64 and fixed punctuation.
const encryptedEnvelopeBytes = encoder.encode(JSON.stringify({ v: 1, iv: "A".repeat(16), data: "" })).length;
const encryptedBytes = plain => encryptedEnvelopeBytes + 4 * Math.ceil((plain + 16) / 3);
const oversized = () => Object.assign(new Error("Sync file exceeds its byte budget; local changes were retained"), {
  code: "sync_record_too_large", status: 413,
});
function checkedFileBytes(data, encrypted, limit, compact = false) {
  const empty = { ...data, changes: [] };
  const dense = encrypted || compact;
  let plain = encoder.encode(dense ? JSON.stringify(empty) : `${JSON.stringify(empty, null, 2)}\n`).length;
  const check = () => {
    const wire = encrypted ? encryptedBytes(plain) : plain;
    if (plain > limit || wire > limit) throw oversized();
    return wire;
  };
  // The array lives directly inside the envelope. Pretty mode adds a leading
  // newline+4 spaces and a trailing newline+2 spaces, then comma+newline+4
  // spaces between records. Compact mode adds commas only.
  if (!dense && data.changes.length) plain += 8;
  for (let i = 0; i < data.changes.length; i++) {
    const compact = JSON.stringify(data.changes[i]) ?? "null";
    plain += dense ? encoder.encode(compact).length : prettyBytes(compact, 2);
    if (i) plain += dense ? 1 : 6;
    check();
  }
  return check();
}
export const changePath = (device, seq) => `changes/${device}/${String(seq).padStart(6, "0")}.json`;
export const snapshotPath = (device) => `snapshots/${device}.json`;

// lvl-sync.json for a new sync: the format, and with a key, the passphrase settings and a check value.
export async function newSettingsFile({ key = null, kdf = null } = {}) {
  const base = { format: SYNC_FORMAT, version: SYNC_FORMAT_VERSION, encrypted: Boolean(key) };
  return JSON.stringify(key ? { ...base, kdf, check: await makeCheck(key) } : base, null, 1);
}
export { newKdfSettings };

// Reads lvl-sync.json; a newer layout than this LVL knows stops syncing (never written over).
export function readSettingsFile(text) {
  if (typeof text !== "string" || text.length > 16 * 1024 || encoder.encode(text).length > 16 * 1024)
    throw new Error("lvl-sync.json exceeds its byte budget");
  let settings;
  try { settings = JSON.parse(text); } catch { throw new Error("lvl-sync.json isn't readable"); }
  if (settings?.format !== SYNC_FORMAT || !Number.isSafeInteger(settings.version) || settings.version < 1) throw new Error("This storage isn't an LVL sync");
  if (settings.version > SYNC_FORMAT_VERSION)
    throw Object.assign(new Error("A newer LVL set up this sync; update LVL on this device to keep syncing"), { code: "update-lvl" });
  const invalid = () => Object.assign(new Error("Invalid sync encryption settings; preserve the original repository and check its format"), { code: "sync_encryption_settings", status: 409 });
  if (Object.hasOwn(settings, "encrypted") && typeof settings.encrypted !== "boolean") throw invalid();
  const encrypted = settings.encrypted ?? Boolean(settings.kdf);
  if (encrypted) {
    validateKdf(settings.kdf);
    if (typeof settings.check !== "string" || !settings.check || settings.check.length > 4096) throw invalid();
  } else if (settings.kdf != null || settings.check != null && settings.check !== "") throw invalid();
  return { ...settings, encrypted };
}

export function createSyncLog({ storage, device, key = null, now = Date.now, beforeWrite = null, maxWriteBytes = MAX_SYNC_FILE_BYTES, pullBudget = {} }) {
  if (!Number.isSafeInteger(maxWriteBytes) || maxWriteBytes < 1 || maxWriteBytes > MAX_SYNC_FILE_BYTES)
    throw new RangeError("Invalid sync file write budget");
  const limits = { ...SYNC_PULL_LIMITS, ...pullBudget };
  for (const name of Object.keys(SYNC_PULL_LIMITS))
    if (!Number.isSafeInteger(limits[name]) || limits[name] < 1 || limits[name] > SYNC_PULL_LIMITS[name])
      throw new RangeError("Invalid sync pull budget");
  const fitsWrite = text => typeof text === "string" && text.length <= maxWriteBytes
    && encoder.encode(text).length <= maxWriteBytes;
  const registry = createRegistry(undefined, { now });
  // Keep plain records indented so fields and individual edits are readable on GitHub.
  const encode = async (path, data, compact = false) => {
    checkedFileBytes(data, Boolean(key), maxWriteBytes, compact);
    const plain = key || compact ? JSON.stringify(data) : `${JSON.stringify(data, null, 2)}\n`;
    if (!fitsWrite(plain)) throw oversized();
    const text = key ? await encryptText(key, path, plain) : plain;
    if (!fitsWrite(text)) throw oversized();
    return text;
  };
  const write = (path, text, options = {}) => {
    beforeWrite?.();
    return storage.write(path, text, { ...options, beforeWrite });
  };
  const readJson = async (path, version, admitBytes = null) => {
    const text = await storage.read(path, version);
    const storedBytes = boundedByteLength(text);
    if (storedBytes < 0) throw Object.assign(new Error("Sync file exceeds its byte budget"), { code: "not-sync-file" });
    admitBytes?.(storedBytes);
    const plain = key ? await decryptText(key, path, text) : text;
    if (key) {
      const bytes = boundedByteLength(plain);
      if (bytes < 0) throw Object.assign(new Error("Sync file exceeds its byte budget"), { code: "not-sync-file" });
      admitBytes?.(bytes);
    }
    return JSON.parse(plain);
  };
  // A file that is damaged, from another passphrase or not LVL's is skipped (and reported),
  // so one bad file can't stop syncing; a network error still stops this sync.
  const unreadable = (error) => error?.code === "decrypt-failed" || error?.code === "not-sync-file" || error instanceof SyntaxError;
  const assertChangeShape = (changes, seq) => {
    if (!validSeq(seq, 1))
      throw Object.assign(new Error("This device's sync log sequence reached the v1 protocol limit; local changes remain pending"), {
        status: 409, code: "sync_sequence_limit",
      });
    if (changes.length > MAX_CHANGES_PER_FILE) throw oversized();
  };
  const sameChange = (content, changes, seq) => content?.device === device && content.seq === seq
    && Array.isArray(content.changes) && content.changes.length === changes.length
    && changes.every((change, i) => JSON.stringify(content.changes[i]) === JSON.stringify(change));
  // Only a readable, exact immutable payload can discharge an ambiguous PUT.
  // Absence is never evidence of prior success; the next create-only write
  // still has to win the provider's immutable path conflict check.
  const inspectChange = async (changes, seq, expectedVersion = null) => {
    assertChangeShape(changes, seq);
    const path = changePath(device, seq);
    const matching = (await storage.list()).filter(file => file.path === path);
    beforeWrite?.(); // Also guards read-only acknowledgement against stale owners.
    if (!matching.length) return { reason: "missing" };
    const existing = matching[0];
    if (matching.length !== 1 || typeof existing.version !== "string" || !existing.version
      || expectedVersion && existing.version !== expectedVersion) return { reason: "changed" };
    let content;
    try { content = await readJson(path, existing.version); }
    catch (error) {
      if (unreadable(error) || error.code === "invalid-response" || error.status === 404)
        return { reason: "unreadable" };
      throw error;
    }
    beforeWrite?.();
    if (!sameChange(content, changes, seq)) return { reason: "different" };
    const current = (await storage.list()).filter(file => file.path === path);
    beforeWrite?.();
    if (current.length !== 1 || current[0].version !== existing.version) return { reason: "changed" };
    return { path, version: existing.version, replayed: true };
  };

  return {
    // Preflight the exact immutable envelope without writing or allocating
    // the complete serialized/encrypted file.
    checkChange(changes, seq, { compact = false } = {}) {
      assertChangeShape(changes, seq);
      return checkedFileBytes({ device, seq, changes }, Boolean(key), maxWriteBytes, compact);
    },
    inspectChange,
    // Everything new since `seen` ({ path: version } of files already read): snapshots that
    // changed, then change files not read yet. Returns the changes, the new `seen`, the
    // files skipped, the next number for this device's own change files, and every path listed.
    async pull(seen = {}, { retryPaths = [] } = {}) {
      const files = await storage.list();
      const next = { ...seen };
      // Prior releases could mark an unread immutable file seen based solely
      // on a snapshot claim. Re-read those versions once after upgrade.
      const validated = seen[VALIDATED] === "1";
      next[VALIDATED] = "1";
      // Previous installations could acknowledge a file containing a future
      // clock. A persisted retry path must override even an existing seen
      // entry and an otherwise covering snapshot.
      const retry = new Set(retryPaths);
      const changes = [];
      const skipped = [];
      const deferred = [];
      const used = { bytes: 0, records: 0, files: 0 };
      const admit = (kind, count) => {
        if (used[kind] + count > limits[kind])
          throw Object.assign(new Error("Sync history exceeds the local pull budget. No partial pull was acknowledged. Keep the repository and local data; use a compatible bounded-history recovery build."), {
            code: "sync_history_limit", status: 413,
          });
        used[kind] += count;
      };
      let ownLast = 0;
      // null when the file was skipped: unreadable, or readable without a list of changes.
      const reject = (file) => {
        skipped.push(file.path);
        next[rejectedKey(file.path)] = file.version;
      };
      const tryRead = async (file, owner, seq = null) => {
        admit("files", 1);
        let content;
        try { content = await readJson(file.path, file.version, bytes => admit("bytes", bytes)); } catch (error) {
          if (!unreadable(error)) throw error;
        }
        const snapshot = seq === null;
        if (content?.device === owner && Array.isArray(content.changes)
          && content.changes.length <= (snapshot ? MAX_SNAPSHOT_RECORDS : MAX_CHANGES_PER_FILE)
          && (snapshot ? validSeq(content.upTo, 0) : validSeq(seq, 1) && content.seq === seq)) {
          admit("records", content.changes.length);
          if (content.changes.some((change) => registry.read(change).status === "future"))
            deferred.push(file.path);
          return content;
        }
        delete next[file.path];
        reject(file);
        return null;
      };
      const snapshots = files.filter((file) => SNAPSHOT_FILE.test(file.path));
      for (const file of snapshots) {
        const owner = SNAPSHOT_FILE.exec(file.path)[1];
        if (validated && !retry.has(file.path)
          && (seen[file.path] === file.version || seen[rejectedKey(file.path)] === file.version)) continue;
        const snapshot = await tryRead(file, owner);
        if (!snapshot) continue;
        delete next[rejectedKey(file.path)];
        if (!deferred.includes(file.path)) next[file.path] = file.version;
        else delete next[file.path];
        for (const change of snapshot.changes) changes.push(change);
      }
      const changeFiles = files.map((file) => ({ file, match: CHANGE_FILE.exec(file.path) })).filter((item) => item.match)
        .sort((a, b) => a.file.path.localeCompare(b.file.path));
      for (const { file, match } of changeFiles) {
        const [, owner, number] = match;
        const seq = Number(number);
        if (owner === device) ownLast = Math.max(ownLast, seq);
        if (seen[rejectedKey(file.path)] === file.version && !retry.has(file.path)) continue;
        const originalVersion = seen[file.path] || seen[observedKey(file.path)];
        if (originalVersion && originalVersion !== file.version) {
          // Immutable paths are never replaced. Keep the accepted version and
          // report the rewrite without applying or acknowledging its payload.
          reject(file);
          continue;
        }
        if (validated && !retry.has(file.path) && seen[file.path] === file.version) continue;
        // A v1 snapshot contains no proof that every retained immutable file
        // was represented. Read every unseen change file independently.
        const content = await tryRead(file, owner, seq);
        if (!content) {
          next[observedKey(file.path)] = file.version;
          continue;
        }
        delete next[rejectedKey(file.path)];
        if (!deferred.includes(file.path)) {
          next[file.path] = file.version;
          delete next[observedKey(file.path)];
        } else {
          delete next[file.path];
          next[observedKey(file.path)] = file.version;
        }
        for (const change of content.changes) changes.push(change);
      }
      return { changes, seen: next, skipped, deferred, nextSeq: ownLast + 1, paths: new Set(files.map((file) => file.path)) };
    },
    // Writes this device's next change file.
    async push(changes, seq, { compact = false } = {}) {
      if (!changes.length) return null;
      assertChangeShape(changes, seq);
      const path = changePath(device, seq);
      const planned = { device, seq, changes };
      // Serialize once: a transient branch conflict may retry this exact
      // immutable file, never invent another sequence, clock or set of changes.
      const text = await encode(path, planned, compact);
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const version = await write(path, text);
          return { path, version };
        } catch (error) {
          if (error.code !== "conflict") throw error;
          // GitHub may have committed the file but its response was lost.
          const proof = await inspectChange(changes, seq);
          if (proof.replayed) return proof;
          if (proof.reason !== "missing")
            throw Object.assign(new Error("A remote file changed on GitHub; its immutable sequence cannot be replaced"),
              { code: "sync_immutable_conflict", recoveryReason: proof.reason });
          if (attempt === 2) throw error;
          // The branch moved, but our path does not exist. Refresh its head
          // and allow a bounded retry without changing the payload.
          await storage.head?.();
        }
      }
    },
    // Replaces this device's snapshot: all current changes, up to its change file `upTo`.
    async snapshot(changes, upTo, version) {
      const path = snapshotPath(device);
      const planned = { device, upTo, changes };
      if (changes.length > MAX_SNAPSHOT_RECORDS) return version ?? null;
      try { return await write(path, await encode(path, planned), { version }); }
      catch (error) {
        // Snapshots are an optional acceleration, never required for durable
        // immutable publication. Large state remains available via the log.
        if (error.code === "sync_record_too_large") return version ?? null;
        if (error.code !== "conflict") throw error;
        const current = (await storage.list()).find((file) => file.path === path);
        if (!current) throw error;
        const content = await readJson(path, current.version);
        if (content?.device !== device || content?.upTo !== upTo
          || JSON.stringify(content.changes) !== JSON.stringify(changes)) throw error;
        return current.version;
      }
    },
  };
}

// A storage in memory, for tests and as the reference for real storages.
export function memoryStorage() {
  const files = new Map();
  let counter = 0;
  return {
    files,
    async head() { return { version: `h${counter}` }; },
    async list() { return [...files].map(([path, file]) => ({ path, version: file.version })); },
    async read(path) {
      if (!files.has(path)) throw Object.assign(new Error(`${path} is missing`), { code: "missing" });
      return files.get(path).text;
    },
    async write(path, text, { version } = {}) {
      const current = files.get(path);
      if (current && current.version !== version) throw Object.assign(new Error(`${path} changed`), { code: "conflict" });
      if (!current && version) throw Object.assign(new Error(`${path} is missing`), { code: "conflict" });
      const file = { text, version: `v${++counter}` };
      files.set(path, file);
      return file.version;
    },
  };
}
