// Torrent sessions: magnets, manifests, the session list and its expiry.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import FSChunkStore from "fs-chunk-store";
import { createStorageGuardedStore } from "./storage-guarded-store.js";
import { TvRollingStore, tvRollingStore, TV_TORRENT_BUFFER_BYTES, TV_EPHEMERAL_TORRENTS } from "./tv-rolling-store.js";
import { maybeTrackWholeSourceStoreClass } from "../media/whole-source-backing.js";
import { createTorrentSourceRetirementFence } from "./source-retirement-fence.js";
import { dropSpeechTapes } from "../media/speech-tape.js";
import { attachPeerManager } from "../media/peer-manager.js";
import {
  FALLBACK_TRACKERS, indexedVideoCache, internalReaderRoles, MAX_TORRENT_FILES,
  MAX_TORRENT_VIDEO_BYTES, mediaProbeCache, mime, port, progressiveIndexCache,
  progressiveIslandStarts, progressiveStarts, remuxSegmentCache, storage, streamHealth,
  TORRENT_SESSION_TTL_MS, torrentClient, torrentRoot, torrentSessions, VIDEO_EXTENSIONS,
} from "../../server.js";
import { json, readJsonBody } from "../app/http-helpers.js";
import { closeProgressiveReadyListeners } from "../streaming/torrent-stream.js";
import { getCachedMediaProbe } from "../media/torrent-probe.js";
import { invalidateSpeechWindowSession } from "../media/speech-activity.js";
import { mediaAdmissionsClosed } from "../media/media-shutdown.js";
import { attachTorrentRequestScheduler } from "./request-scheduler.js";
import { canRetireTorrentBorrower, canClearDownloadedTorrent, createTorrentDirectoryAdmission, oldestIdleTorrentSession, canRetireTorrentForCapacity, occupiedTorrentSessionSlots, awaitTorrentProducerRetirements } from "./directory-admission.js";
import { PLAYER_DISK_RESERVE_BYTES } from "../persistence/storage.js";
import { runStorageOperation } from "../persistence/storage-api.js";

const MAX_MAGNET_LENGTH = 16 * 1024;
const ANDROID_TORRENTS = process.platform === "android";
const TV_EPHEMERAL = TV_EPHEMERAL_TORRENTS;
const MAX_TORRENT_SESSIONS = TV_EPHEMERAL ? 2 : 4;
// Each POST receives an independent authority. Only the backend can determine
// when the final borrower has gone; bounded by a session's existing idle TTL.
const MAX_SESSION_LEASES = 256;
// A decoder may play buffered media between short Range requests. Keep a
// bounded grace period after a real stream reader closes, even if the original
// acquisition has reached its abandonment deadline.
const ACTIVE_STREAM_GAP_MS = 5 * 60_000;
const pendingTorrentDisposals = new Map();
// A vanished Map entry and WebTorrent's destroyed flag are not store-drain
// receipts. Keep these directories and hashes quarantined until proven closed.
const pendingDirectoryDisposals = new Set();
const pendingTorrentObjects = new Map();
const failedTorrentDisposals = new Set();
const torrentDisposalReceipts = new WeakMap();
const sourceRetirements = createTorrentSourceRetirementFence({
  isCurrent: session => {
    const receipt = torrentDisposalReceipts.get(session.torrent);
    return !mediaAdmissionsClosed() && torrentSessions.get(session.id) === session &&
      receipt?.started === false && session.torrent._destroy === receipt.wrapper;
  },
});
// Trusted backend-only contract. Registration is synchronous and exact-object
// scoped; no source authority is minted here. Owner close uses the same receipt.
export function registerTorrentSourceRetirement(record) {
  return sourceRetirements.register(record);
}
export function retireTorrentSourceBorrower(record) {
  return sourceRetirements.retire(record);
}
export function drainTorrentSourceBorrowers() {
  const sourceDrain = sourceRetirements.drainAll();
  // A removal started before shutdown has already disappeared from the media
  // shutdown Map snapshot. Join its exact disposal, including directory work.
  const disposals = [...pendingTorrentObjects.values()]
    .map(torrent => sourceRetirements.ownedSession(torrent)).filter(Boolean)
    .map(session => session.disposalPromise ?? false);
  return Promise.allSettled([sourceDrain, ...disposals]).then(results =>
    results[0].status === "fulfilled" && results[0].value === true &&
    results.slice(1).every(result => result.status === "fulfilled" && result.value !== false));
}
// Storage orphan cleanup and POST allocation share a synchronous reservation.
// The slot exists before either starts asynchronous filesystem/WebTorrent work.
// Hash slots also serialize distinct desktop UUID sessions for one infohash.
const { withFence: withTorrentDirectoryFence, hasFence: hasTorrentDirectoryFence } = createTorrentDirectoryAdmission();

// Storage owns disk paths and the deletion policy. It MUST use this API
// instead of deleting an absent-session folder from a stale async scan.
// The supplied callback performs only the already-selected, own-root removal.
export function retireOrphanTorrentDirectoryIfIdle(id, removeDirectory, { nonBlocking = false } = {}) {
  if (typeof id !== "string" || !/^[a-zA-Z0-9-]{1,64}$/.test(id)
    || typeof removeDirectory !== "function") return Promise.resolve(false);
  const key = `dir:${id}`;
  if (nonBlocking && hasTorrentDirectoryFence(key)) return Promise.resolve(false);
  return withTorrentDirectoryFence(key, async () => {
    if (torrentSessions.has(id) || pendingDirectoryDisposals.has(id)) return false;
    await removeDirectory();
    return true;
  });
}

// Optional newer-client acquisition identities: legacy token-based leases
// remain supported. One ID represents exactly one source/index and its one
// backend-issued lease, even if a browser aborts before receiving the POST body.
// Entries and cancellation tombstones are ephemeral, bounded and lazily pruned.
const MAX_TORRENT_ACQUISITIONS = 1024;
// Match the existing 30-minute session lease TTL without reading a circular
// server.js binding during module initialization.
const TORRENT_ACQUISITION_RETENTION_MS = 30 * 60_000;
const torrentAcquisitions = new Map();
const TORRENT_ACQUISITION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function validTorrentAcquisitionId(id) {
  return typeof id === "string" && id.length === 36 && TORRENT_ACQUISITION_ID.test(id);
}

function pruneTorrentAcquisitions(now = Date.now()) {
  for (const [id, record] of torrentAcquisitions) {
    if (record.expiresAt > now || record.state === "pending") continue;
    const session = record.sessionId && torrentSessions.get(record.sessionId);
    if (session && !session.closing && session.incarnation === record.incarnation)
      pruneExpiredTorrentLeases(session, now);
    // Never evict a live authority simply to make room for another request.
    if (session && !session.closing && session.incarnation === record.incarnation &&
        session.leases?.has(record.leaseToken)) continue;
    torrentAcquisitions.delete(id);
  }
}

function beginTorrentAcquisition(rawId, resource, preferredFileIndex) {
  if (mediaAdmissionsClosed()) return { mode: "error", status: 503, error: "media_shutdown" };
  if (rawId === undefined) return { mode: "legacy" };
  if (!validTorrentAcquisitionId(rawId)) return { mode: "error", status: 400, error: "invalid_torrent_acquisition_id" };
  const id = rawId.toLowerCase();
  pruneTorrentAcquisitions();
  const existing = torrentAcquisitions.get(id);
  if (existing) {
    // A cancel arriving before the POST has no source metadata, but still
    // fences every later POST carrying this exact acquisition ID.
    if (existing.resource !== null &&
        (existing.resource !== resource || existing.preferredFileIndex !== preferredFileIndex))
      return { mode: "error", status: 409, error: "torrent_acquisition_source_mismatch" };
    return { mode: "existing", record: existing };
  }
  if (torrentAcquisitions.size >= MAX_TORRENT_ACQUISITIONS)
    return { mode: "error", status: 429, error: "torrent_acquisition_capacity" };
  let resolveReady;
  const ready = new Promise((resolve) => { resolveReady = resolve; });
  const record = {
    resource, preferredFileIndex, state: "pending", ready, resolveReady,
    status: null, payload: null, sessionId: null, leaseToken: null, incarnation: null,
    expiresAt: Date.now() + TORRENT_ACQUISITION_RETENTION_MS,
  };
  torrentAcquisitions.set(id, record);
  return { mode: "new", record };
}

function finishTorrentAcquisition(record, status, payload) {
  if (!record || record.state !== "pending") return;
  record.status = status;
  record.payload = payload;
  if ((status === 200 || status === 202) && payload?.id && payload.leaseToken && payload.incarnation) {
    record.state = "active";
    record.sessionId = payload.id;
    record.leaseToken = payload.leaseToken;
    record.incarnation = payload.incarnation;
  } else {
    record.state = "failed";
  }
  record.expiresAt = Date.now() + TORRENT_ACQUISITION_RETENTION_MS;
  record.resolveReady?.();
  record.resolveReady = null;
}

function activeTorrentAcquisitionPayload(record) {
  if (record.state === "pending") return null;
  if (record.state !== "active") return { status: 410, payload: { error: "torrent_acquisition_retired" } };
  const session = torrentSessions.get(record.sessionId);
  if (session && !session.closing && session.incarnation === record.incarnation)
    pruneExpiredTorrentLeases(session);
  if (!session || session.closing || session.incarnation !== record.incarnation ||
      !session.leases?.has(record.leaseToken))
    return { status: 410, payload: { error: "torrent_acquisition_retired" } };
  return { status: record.status, payload: record.payload };
}

const MAX_TORRENT_VIDEO_FILES = 64;
const MAX_TORRENT_TOTAL_BYTES = 80 * 1024 * 1024 * 1024;

const MAX_TORRENT_SIDECAR_BYTES = 64 * 1024 * 1024;
const MAX_TORRENT_PATH_LENGTH = 512;

const TORRENT_SLOW_METADATA_MS = 20 * 1000;
const KEEP_DOWNLOADS = ANDROID_TORRENTS && !TV_EPHEMERAL;
const RESUME_TORRENT_FILE = "lvl-resume.torrent";
const RESUME_BITFIELD_FILE = "lvl-resume.bitfield";
const RESUME_SAVE_MS = 15_000;
const MAX_RESUME_TORRENT_BYTES = 8 * 1024 * 1024;
const MAX_RESUME_BITFIELD_BYTES = 2 * 1024 * 1024;

// The same torrent must use the same folder after Android terminates and
// restarts the server. Keep this derivation stable for existing downloads.
function downloadSessionId(infoHash) {
  const hex = crypto.createHash("sha256").update(`lvl-download:${infoHash}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function downloadFolder(id) {
  return path.join(torrentRoot, id);
}

function readDownloadResume(id) {
  if (!KEEP_DOWNLOADS) return null;
  const folder = downloadFolder(id);
  try {
    const metadataFile = path.join(folder, RESUME_TORRENT_FILE);
    const metadataBytes = fs.statSync(metadataFile).size;
    if (!(metadataBytes > 0 && metadataBytes <= MAX_RESUME_TORRENT_BYTES)) return null;
    const torrentFile = fs.readFileSync(metadataFile);
    let bitfield = null;
    try {
      const file = path.join(folder, RESUME_BITFIELD_FILE);
      const bytes = fs.statSync(file).size;
      if (bytes > 0 && bytes <= MAX_RESUME_BITFIELD_BYTES) bitfield = fs.readFileSync(file);
    } catch {}
    return { torrentFile, bitfield };
  } catch { return null; }
}

function forgetDownloadResume(id) {
  for (const name of [RESUME_TORRENT_FILE, RESUME_BITFIELD_FILE]) {
    try { fs.rmSync(path.join(downloadFolder(id), name), { force: true }); } catch {}
  }
  try {
    for (const name of fs.readdirSync(downloadFolder(id))) {
      if (/^lvl-probe-\d+\.json$/.test(name)) fs.rmSync(path.join(downloadFolder(id), name), { force: true });
    }
  } catch {}
}

function writeFileReplacing(file, data) {
  const temporary = `${file}.tmp`;
  fs.writeFileSync(temporary, data);
  fs.renameSync(temporary, file);
}

function saveDownloadResume(session) {
  const torrent = session?.torrent;
  if (!KEEP_DOWNLOADS || !torrent || torrent.destroyed || !torrent.pieces?.length || session.state !== "ready") return;
  try {
    const folder = downloadFolder(session.id);
    fs.mkdirSync(folder, { recursive: true });
    const metadataFile = path.join(folder, RESUME_TORRENT_FILE);
    if (torrent.torrentFile?.length && !fs.existsSync(metadataFile)) {
      writeFileReplacing(metadataFile, torrent.torrentFile);
    }
    // Persist the bitfield only after the store has checked the existing pieces.
    const bytes = torrent.bitfield?.buffer;
    const length = Math.ceil(torrent.pieces.length / 8);
    if (session.resumeDirty && torrent.ready === true && length <= MAX_RESUME_BITFIELD_BYTES && bytes?.length >= length) {
      writeFileReplacing(path.join(folder, RESUME_BITFIELD_FILE), Buffer.from(bytes.buffer, bytes.byteOffset, length));
      session.resumeDirty = false;
    }
  } catch (error) {
    console.warn(`Could not save download progress for ${session.id}:`, error.message);
  }
}

const DIRECT_VIDEO_EXTENSIONS = new Set([".mp4", ".m4v", ".webm", ".ogv", ".ogg"]);
const SAFE_TORRENT_SIDECAR_EXTENSIONS = new Set([
  ".srt", ".vtt", ".ass", ".ssa", ".sub", ".idx",
  ".jpg", ".jpeg", ".png", ".webp", ".gif",
  ".nfo", ".txt", ".sfv",
]);

export function internalTorrentSource(session, fileIndex, role) {
  const base = `http://127.0.0.1:${port}/api/torrents/${encodeURIComponent(session.id)}/files/${fileIndex}/stream`;
  const lease = internalReaderRoles.issue(session, fileIndex, role);
  return { url: lease?.urlFor(base) || base, release: () => lease?.release() };
}

function validateMagnet(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_MAGNET_LENGTH) return null;
  if (!value.startsWith("magnet:?")) return null;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "magnet:") return null;
    const xt = parsed.searchParams.get("xt") || "";
    if (!/^urn:btih:[a-f0-9]{32,40}$/i.test(xt)) return null;
    return value;
  } catch {
    return null;
  }
}

function magnetInfoHash(value) {
  try {
    const xt = new URL(value).searchParams.get("xt") || "";
    return xt.replace(/^urn:btih:/i, "").toLowerCase();
  } catch {
    return "";
  }
}

function fallbackTrackersForMagnet(value) {
  try {
    const parsed = new URL(value);
    return parsed.searchParams.has("tr") ? undefined : FALLBACK_TRACKERS;
  } catch {
    return undefined;
  }
}

export function safeTorrentRelativePath(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_TORRENT_PATH_LENGTH) return false;
  if (value.includes("\0") || /[\u0000-\u001f]/.test(value)) return false;
  if (/^(?:[a-z]:[\\/]|[\\/]{1,2})/i.test(value)) return false;
  const parts = value.split(/[\\/]+/);
  return parts.every((part) => part && part !== "." && part !== "..");
}

function validateTorrentManifest(torrent, { preferredFileIndex = null } = {}) {
  const files = Array.isArray(torrent?.files) ? torrent.files : [];
  if (!files.length) return { ok: false, reason: "Torrent contains no files" };
  const targeted = Number.isInteger(preferredFileIndex) && preferredFileIndex >= 0;
  const maxFiles = targeted ? Math.max(MAX_TORRENT_FILES, 512) : MAX_TORRENT_FILES;
  if (files.length > maxFiles) {
    return { ok: false, reason: `Torrent has too many files (${files.length}; max ${maxFiles})` };
  }

  let totalBytes = 0;
  let videoFiles = 0;
  let sidecarFiles = 0;
  const preferredFile = targeted ? files[preferredFileIndex] : null;
  for (const file of files) {
    const filePath = String(file.path || file.name || "");
    if (!safeTorrentRelativePath(filePath)) {
      return { ok: false, reason: "Torrent contains an unsafe file path" };
    }
    const length = Number(file.length);
    if (!Number.isSafeInteger(length) || length <= 0) {
      return { ok: false, reason: `Torrent contains an invalid file size: ${path.basename(filePath)}` };
    }
    totalBytes += length;
    if (!Number.isSafeInteger(totalBytes)) {
      return { ok: false, reason: "Torrent size metadata is invalid" };
    }
    if (!targeted && totalBytes > MAX_TORRENT_TOTAL_BYTES) {
      return { ok: false, reason: `Torrent is too large (max ${Math.round(MAX_TORRENT_TOTAL_BYTES / 1024 / 1024 / 1024)} GB)` };
    }

    const ext = path.extname(filePath).toLowerCase();
    if (targeted) continue;
    if (VIDEO_EXTENSIONS.has(ext)) {
      videoFiles += 1;
      if (videoFiles > MAX_TORRENT_VIDEO_FILES) {
        return { ok: false, reason: `Torrent has too many video files (max ${MAX_TORRENT_VIDEO_FILES})` };
      }
      if (length > MAX_TORRENT_VIDEO_BYTES) {
        return { ok: false, reason: `A video file is too large (max ${Math.round(MAX_TORRENT_VIDEO_BYTES / 1024 / 1024 / 1024)} GB)` };
      }
      continue;
    }
    if (!SAFE_TORRENT_SIDECAR_EXTENSIONS.has(ext)) {
      return { ok: false, reason: `Unsupported file type in torrent: ${ext || "no extension"}` };
    }
    sidecarFiles += 1;
    if (length > MAX_TORRENT_SIDECAR_BYTES) {
      return { ok: false, reason: `A sidecar file is too large: ${path.basename(filePath)}` };
    }
  }

  if (targeted) {
    if (!preferredFile) return { ok: false, reason: "Requested torrent file was not found" };
    const preferredPath = String(preferredFile.path || preferredFile.name || "");
    const preferredExt = path.extname(preferredPath).toLowerCase();
    const preferredLength = Number(preferredFile.length);
    if (!VIDEO_EXTENSIONS.has(preferredExt)) return { ok: false, reason: "Requested torrent file is not a supported video" };
    if (!Number.isSafeInteger(preferredLength) || preferredLength <= 0 || preferredLength > MAX_TORRENT_VIDEO_BYTES) {
      return { ok: false, reason: `Requested video is too large (max ${Math.round(MAX_TORRENT_VIDEO_BYTES / 1024 / 1024 / 1024)} GB)` };
    }
    return { ok: true, fileCount: files.length, videoFiles: 1, sidecarFiles: 0, totalBytes, targeted: true, preferredFileIndex };
  }

  if (!videoFiles) return { ok: false, reason: "Torrent contains no supported video files" };
  return { ok: true, fileCount: files.length, videoFiles, sidecarFiles, totalBytes };
}

// Frozen WebTorrent 3.0.21 uses _destroy(err, opts, cb) for both user
// destruction and fatal asynchronous store errors. The destroyed flag and
// close event precede parallel store/discovery/reader callbacks.
function observeTorrentDisposal(torrent) {
  if (!torrent) return null;
  if (torrentDisposalReceipts.has(torrent)) return torrentDisposalReceipts.get(torrent);
  if (torrent.destroyed || typeof torrent._destroy !== "function") return null;
  let settle;
  const completion = new Promise(resolve => { settle = resolve; });
  const receipt = { started: false, completion };
  const destroy = torrent._destroy;
  torrent._destroy = function(error, options, callback) {
    if (typeof options === "function") { callback = options; options = null; }
    if (receipt.started) return;
    receipt.started = true;
    // Fatal asynchronous errors and client-wide destruction both come here.
    // Preserve WebTorrent's synchronous bookkeeping; the exact store's guard
    // delays its physical disposal, and the receipt also joins borrower drain
    // in case run-parallel reports another teardown error early.
    const sourceDrain = sourceRetirements.begin(torrent);
    let done = false;
    const finish = failure => {
      if (done) return;
      done = true;
      const publish = ok => {
        const finalError = failure || (ok === true ? null : Error("Torrent source retirement unproven"));
        settle(!finalError);
        if (typeof callback === "function") callback(finalError || failure);
      };
      if (sourceDrain) void sourceDrain.then(publish, () => publish(false));
      else publish(true);
    };
    try { return destroy.call(this, error, options, finish); }
    catch (failure) { finish(failure); throw failure; }
  };
  receipt.wrapper = torrent._destroy;
  torrentDisposalReceipts.set(torrent, receipt);
  return receipt;
}
async function awaitTorrentDisposal(torrent, options) {
  if (!torrent) return;
  const receipt = observeTorrentDisposal(torrent);
  if (!receipt) throw Error("Torrent disposal completion is unknown");
  if (!receipt.started) torrent.destroy(options);
  if (!receipt.started) throw Error("Torrent disposal did not start");
  let timeout;
  try {
    const proven = await Promise.race([receipt.completion, new Promise(resolve => {
      timeout = setTimeout(() => resolve(false), 8000);
    })]);
    if (!proven) throw Error("Torrent disposal failed or was not acknowledged");
  } finally { clearTimeout(timeout); }
}
async function retireUnpublishedTorrent(torrent, id, infoHash, options) {
  if (!torrent) return;
  try { await awaitTorrentDisposal(torrent, options); }
  catch (error) {
    pendingDirectoryDisposals.add(id);
    pendingTorrentObjects.set(id, torrent);
    if (infoHash) failedTorrentDisposals.add(infoHash);
    throw error;
  }
}

export async function removeTorrentSession(id, { deleteFiles = false } = {}) {
  const session = torrentSessions.get(id);
  if (!session) return;
  if (session.closing) return session.disposalPromise;
  session.closing = true;
  pendingDirectoryDisposals.add(id);
  pendingTorrentObjects.set(id, session.torrent);
  torrentSessions.delete(id);
  const pendingHash = String(session.infoHash || session.torrent?.infoHash || "").toLowerCase();
  // Publish the disposal fence before the first await. A new POST for the
  // same infohash must not reuse a half-destroyed WebTorrent instance.
  const finished = (async () => {
  const sourceDrain = sourceRetirements.begin(session.torrent);
  if (sourceDrain && !await sourceDrain)
    throw Error("Torrent source retirement unproven");
  // A disconnected response may have released openStreams before its
  // FFmpeg and recorder have physically retired. Keep the directory and
  // admission slot fenced until their exact receipts settle.
  if (ANDROID_TORRENTS && !await awaitTorrentProducerRetirements(session))
    throw Error("Foreground remux retirement unproven");
  // Stop only the background conversion for this session; it may still be
  // reading selected pieces through an internal local HTTP stream.
  await indexedVideoCache.stopSession(id);
  await progressiveIndexCache.stopSession(id, { retire: true });
  for (const [key,attempt] of progressiveStarts) {
    if (attempt.sessionId===id) progressiveStarts.delete(key);
  }
  // Keys are SHA-256 cache identities. Session-scoped cleanup follows each
  // associated start; unused islands are bounded globally and on Settings OFF.
  if (!progressiveStarts.size) progressiveIslandStarts.clear();
  await remuxSegmentCache.dropSession(id, ANDROID_TORRENTS ? { requireDrained: true } : undefined);
  invalidateSpeechWindowSession(session);
  streamHealth.clear(session);
  internalReaderRoles.clear(session);
  session.peerManager?.stop();
  dropSpeechTapes(id);
  for (const key of mediaProbeCache.keys()) {
    if (key.startsWith(`${id}:`)) mediaProbeCache.delete(key);
  }
  clearTimeout(session.expiryTimer);
  clearTimeout(session.slowTimer);
  clearInterval(session.resumeTimer);
  saveDownloadResume(session);
  session.requestScheduler?.dispose();
  // Even automatic fatal-error teardown must have an actual completion
  // callback. Never remove files or release the fence on a swallowed error.
  await awaitTorrentDisposal(session.torrent, { destroyStore: !KEEP_DOWNLOADS });
  // Storage eviction on Android must remove persistent files while the hash
  // disposal fence still blocks a fresh POST from reusing this directory.
  if (deleteFiles) await fs.promises.rm(path.join(torrentRoot, id), {
    recursive: true, force: true, maxRetries: 2,
  });
  })();
  session.disposalPromise = finished;
  if (pendingHash) pendingTorrentDisposals.set(pendingHash, finished);
  // All physical fences/receipts are now published. Notification-only
  // listeners own no media lease; retire them synchronously before waiting
  // for any source/producer disposal, even if it stalls.
  closeProgressiveReadyListeners(id, session);
  try {
    await finished;
    pendingDirectoryDisposals.delete(id);
    pendingTorrentObjects.delete(id);
  } catch (error) {
    if (pendingHash) failedTorrentDisposals.add(pendingHash);
    throw error;
  } finally {
    if (pendingTorrentDisposals.get(pendingHash) === finished) pendingTorrentDisposals.delete(pendingHash);
  }
}

// A release names an immutable acquisition AND the incarnation it came from.
// Duplicate/stale tokens never acquire authority over a later session with
// the same ID. When the last lease leaves, removal is decided synchronously
// before awaiting any cache/WebTorrent cleanup.
function pruneExpiredTorrentLeases(session, now = Date.now()) {
  if (!(session?.leases instanceof Map)) return 0;
  for (const [token, expiresAt] of session.leases) {
    if (!Number.isFinite(expiresAt) || expiresAt <= now) session.leases.delete(token);
  }
  // Storage/capacity may have pruned the numeric authority first. The pause
  // transition state is never independent authority and is bounded by leases.
  for (const token of session.leasePauseStates?.keys() || [])
    if (!session.leases.has(token)) session.leasePauseStates.delete(token);
  for (const token of session.mediaOwners?.keys() || [])
    if (!session.leases.has(token)) session.mediaOwners.delete(token);
  return session.leases.size;
}

export function torrentSessionHasActiveBorrower(session, now = Date.now()) {
  return Boolean(session && !session.closing && !canRetireTorrentBorrower(session, {
    now, streamGapMs: ACTIVE_STREAM_GAP_MS,
  }));
}

// Storage eviction (oldest first, only when room is needed) may take a
// session the page has let go of (its final lease released) at once, instead
// of after the 5-minute gap: a source left for another episode otherwise
// fills a small budget while the new episode downloads. An open reader, a
// live lease or a recent read of a session still held keeps it.
function storageEvictionGapMs(session) {
  return session?.finalLeaseReleased === true ? 0 : ACTIVE_STREAM_GAP_MS;
}
export function torrentSessionHeldForStorage(session, now = Date.now()) {
  return Boolean(session && !session.closing && !canRetireTorrentBorrower(session, {
    now, streamGapMs: storageEvictionGapMs(session),
  }));
}

// Called by storage as the final, synchronous authority check. It fences the
// exact session incarnation before its first await, so POST cannot race a stale
// storage snapshot or remove the files for a replacement Android session.
export async function evictTorrentSessionIfIdle(id, expectedIncarnation = null) {
  const session = torrentSessions.get(id);
  if (!canRetireTorrentBorrower(session, { expectedIncarnation,
    streamGapMs: storageEvictionGapMs(session) })) return false;
  await removeTorrentSession(id, { deleteFiles: KEEP_DOWNLOADS });
  return true;
}

export async function clearDownloadedTorrentSession(id, expectedIncarnation, ownerLease) {
  let session = torrentSessions.get(id);
  // A just-detached player may still be closing its HTTP reader. Only wait
  // for the exact user-confirmed lease, then recheck the current incarnation.
  if (ownerLease?.id === id && ownerLease.incarnation === expectedIncarnation) {
    for (let attempt = 0; attempt < 4 && session?.incarnation === expectedIncarnation
        && session.leases?.has(ownerLease.leaseToken) && session.openStreams > 0; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 350));
      session = torrentSessions.get(id);
    }
  }
  if (!canClearDownloadedTorrent(session, { expectedIncarnation, ownerLease })) return false;
  await removeTorrentSession(id, { deleteFiles: true });
  return true;
}

export async function releaseTorrentSessionLease(id, leaseToken, incarnation, { replaced = false, discard = false } = {}) {
  const session = torrentSessions.get(id);
  if (!session || session.closing) return { status: 204 };
  if (typeof leaseToken !== "string" || typeof incarnation !== "string" ||
      !/^[0-9a-f-]{36}$/i.test(leaseToken) || !/^[0-9a-f-]{36}$/i.test(incarnation)) {
    return { status: 409, error: "torrent_lease_required" };
  }
  pruneExpiredTorrentLeases(session);
  if (incarnation !== session.incarnation || !session.leases?.has(leaseToken))
    return { status: 204 };
  if (session.leases.size === 1 && (Number(session.openStreams) || 0) > 0)
    return { status: 409, error: "torrent_session_in_use" };
  session.leases.delete(leaseToken);
  const releasedPause = session.leasePauseStates?.delete(leaseToken);
  session.mediaOwners?.delete(leaseToken);
  if (session.leases.size > 0) {
    if (releasedPause) scheduleSessionExpiry(session);
    return { status: 204 };
  }
  session.finalLeaseReleased = KEEP_DOWNLOADS;
  // A source the user replaced (another source of the same episode, or a
  // pick that never played) stops downloading now instead of being kept for
  // the grace below. A discard also deletes its files; otherwise they wait
  // for a discard ticket, redeemed once the replacement has played.
  if (discard || replaced) {
    const ticket = !discard && KEEP_DOWNLOADS ? issueDiscardTicket(session) : null;
    await removeTorrentSession(id, { deleteFiles: discard && KEEP_DOWNLOADS });
    return ticket ? { status: 200, payload: { discardTicket: ticket } } : { status: 204 };
  }
  // An HTTP Range reader may have just ended, while the player is decoding
  // buffered data. Keep the exact incarnation until its finite grace expires.
  if (!session.ephemeral && torrentSessionHasActiveBorrower(session)) {
    scheduleSessionExpiry(session);
    return { status: 204 };
  }
  await removeTorrentSession(id);
  return { status: 204 };
}

// Replaced downloads keep their files until their client confirms that the
// replacement plays. A ticket names one download; it is void once the same
// download is chosen again (a live session) and expires after ten minutes.
const DISCARD_TICKET_TTL_MS = 10 * 60_000;
const MAX_DISCARD_TICKETS = 256;
const discardTickets = new Map();

function issueDiscardTicket(session) {
  const now = Date.now();
  for (const [ticket, record] of discardTickets) if (record.expiresAt <= now) discardTickets.delete(ticket);
  if (discardTickets.size >= MAX_DISCARD_TICKETS) return null;
  const ticket = crypto.randomUUID();
  discardTickets.set(ticket, { id: session.id, expiresAt: now + DISCARD_TICKET_TTL_MS });
  return ticket;
}

export async function discardReplacedDownload(ticket) {
  const record = typeof ticket === "string" ? discardTickets.get(ticket) : null;
  if (!record || record.expiresAt <= Date.now()) {
    discardTickets.delete(ticket);
    return { status: 410, error: "discard_ticket_unknown" };
  }
  discardTickets.delete(ticket);
  if (!KEEP_DOWNLOADS) return { status: 204 };
  // The replaced session's own teardown may still be finishing.
  await pendingTorrentDisposalFor(record.id);
  return await storage.discardDownload(record.id)
    ? { status: 204 } : { status: 409, error: "download_in_use" };
}

// A refused download write asks for room: storage removes the oldest
// downloads nobody holds until the budget has STORAGE_ROOM_HEADROOM_BYTES
// (or the write) free. One request at a time; queued with every other
// storage operation; waits briefly so a retry sees the freed space.
const STORAGE_ROOM_HEADROOM_BYTES = 256 * 1024 ** 2;
const STORAGE_ROOM_RETRY_WAIT_MS = 2000;
let storageRoomRequest = null;
export function requestStorageRoom(bytes) {
  storageRoomRequest ||= runStorageOperation(() => storage.enforcePlayer({
    limitBytes: Math.max(0, storage.limits().playerBytes - Math.max(Number(bytes) || 0, STORAGE_ROOM_HEADROOM_BYTES)),
  })).catch(() => null)
    .then(() => new Promise(resolve => setTimeout(resolve, STORAGE_ROOM_RETRY_WAIT_MS).unref?.()))
    .finally(() => { storageRoomRequest = null; });
  return storageRoomRequest;
}

async function pendingTorrentDisposalFor(id) {
  const hash = String(pendingTorrentObjects.get(id)?.infoHash || "").toLowerCase();
  if (!hash) return;
  try { await pendingTorrentDisposals.get(hash); } catch { /* storage refuses a still-fenced folder */ }
}

// A POST can fail after granting a private lease but before sending its token.
// Roll back only that exact, unreported authority. Unlike a public DELETE, a
// failed acquisition has no surviving client to retry a 409: discard its token
// while preserving any other borrower or already-open media reader.
function rollbackUnreportedTorrentLease(lease) {
  const session = torrentSessions.get(lease.id);
  if (!session || session.closing || session.incarnation !== lease.incarnation ||
      !session.leases?.has(lease.leaseToken)) return null;
  session.leases.delete(lease.leaseToken);
  session.leasePauseStates?.delete(lease.leaseToken);
  session.mediaOwners?.delete(lease.leaseToken);
  if (torrentSessionHasActiveBorrower(session)) {
    if (session.leases.size === 0) scheduleSessionExpiry(session);
    return null;
  }
  // removeTorrentSession publishes the exact disposal fence before its first
  // await; a new POST may not reuse this incarnation while it is shutting down.
  return removeTorrentSession(lease.id);
}

function acquireTorrentSessionLease(session) {
  if (session.closing || mediaAdmissionsClosed()) return null;
  session.incarnation ||= crypto.randomUUID();
  session.leases ||= new Map();
  pruneExpiredTorrentLeases(session);
  if (session.leases.size >= MAX_SESSION_LEASES) return null;
  const leaseToken = crypto.randomUUID();
  session.leases.set(leaseToken, Date.now() + TORRENT_SESSION_TTL_MS);
  session.finalLeaseReleased = false;
  // Storage's idle policy uses lastUsedAt. A POST has already acquired a real
  // borrower before the first status GET, so it must not appear idle since 1970.
  session.lastUsedAt = Date.now();
  return { leaseToken, incarnation: session.incarnation };
}

// Private foreground playback adoption. A generation identifies one actual
// attachment of this lease/file. Minting or rotating it never renews a lease.
export function setTorrentMediaOwner(id, input) {
  const { leaseToken, incarnation, fileIndex, generation } = input || {};
  if (typeof leaseToken !== "string" || typeof incarnation !== "string" ||
      !/^[0-9a-f-]{36}$/i.test(leaseToken) || !/^[0-9a-f-]{36}$/i.test(incarnation) ||
      !Number.isSafeInteger(fileIndex) || fileIndex < 0 ||
      !Number.isSafeInteger(generation) || generation < 0)
    return { status: 400, error: "invalid_torrent_media_owner" };
  if (mediaAdmissionsClosed()) return { status: 503, error: "media_shutdown" };
  const session = torrentSessions.get(id), now = Date.now();
  if (!session || session.closing || session.incarnation !== incarnation)
    return { status: 410, error: "torrent_lease_retired" };
  pruneExpiredTorrentLeases(session, now);
  if (!session.leases?.has(leaseToken))
    return { status: 410, error: "torrent_lease_retired" };
  const file = session.torrent?.files?.[fileIndex];
  if (session.state !== "ready" || session.torrent?.destroyed || !file ||
      typeof file.name !== "string" || !VIDEO_EXTENSIONS.has(path.extname(file.name).toLowerCase()) ||
      !Number.isSafeInteger(file.length) || file.length <= 0 || file.length > MAX_TORRENT_VIDEO_BYTES)
    return { status: 409, error: "torrent_media_owner_file_unavailable" };
  const owners = session.mediaOwners ||= new Map();
  const previous = owners.get(leaseToken), pause = session.leasePauseStates?.get(leaseToken);
  for (const bound of [previous, pause]) {
    if (bound && (bound.fileIndex !== fileIndex || bound.file !== file || bound.torrent !== session.torrent ||
        bound.fileName !== file.name || bound.fileLength !== file.length))
      return { status: 409, error: "torrent_media_owner_file_mismatch" };
  }
  if (previous && generation < previous.generation)
    return { status: 409, error: "torrent_media_owner_stale" };
  if (previous && generation === previous.generation)
    return { status: 200, payload: { generation, mediaOwner: previous.mediaOwner } };
  const mediaOwner = crypto.randomUUID();
  owners.set(leaseToken, { generation, mediaOwner, fileIndex, file, torrent: session.torrent,
    fileName: file.name, fileLength: file.length });
  return { status: 200, payload: { generation, mediaOwner } };
}

// Capture once, before any async route admission. Only arm on the actual
// successful media body. Neither upstream producer bytes nor an open cache
// handle prove that this independent HTTP consumer accepted any bytes.
export function captureTorrentMediaProgress(session, fileIndex, url, req, res) {
  if (req.method !== "GET" || req.aborted || res.destroyed || res.writableEnded ||
      url?.searchParams?.has("lvl_reader") || url?.searchParams?.getAll("mediaOwner").length !== 1)
    return null;
  const mediaOwner = url.searchParams.get("mediaOwner");
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(mediaOwner)) return null;
  const incarnation = session.incarnation;
  const match = [...(session.mediaOwners || [])].find(([, owner]) => owner.mediaOwner === mediaOwner);
  if (!match) return null;
  const [leaseToken, owner] = match;
  const current = () => {
    const deadline = session.leases?.get(leaseToken);
    return !req.aborted && !res.destroyed && !res.writableEnded && !res.writableFinished &&
      torrentSessions.get(session.id) === session && !session.closing && !mediaAdmissionsClosed() &&
      session.state === "ready" && session.incarnation === incarnation && !session.torrent?.destroyed &&
      session.mediaOwners?.get(leaseToken) === owner && owner.fileIndex === fileIndex &&
      owner.torrent === session.torrent && owner.file === session.torrent?.files?.[fileIndex] &&
      owner.fileName === owner.file.name && owner.fileLength === owner.file.length &&
      Number.isFinite(deadline) && deadline > Date.now();
  };
  if (!current()) return null;
  let armed = false;
  return () => {
    if (armed || !current() || typeof res.write !== "function") return;
    armed = true;
    const original = res.write, own = Object.getOwnPropertyDescriptor(res, "write");
    let retired = false;
    const retire = () => {
      if (retired) return;
      retired = true;
      req.off("aborted", retire);
      res.off("finish", retire);
      res.off("close", retire);
      if (res.write === write) {
        if (own) Object.defineProperty(res, "write", own);
        else delete res.write;
      }
    };
    function write(...args) {
      // Preserve Node's original receiver/overloads, error and backpressure.
      // A false return still accepts this chunk into its writable queue.
      const result = original.apply(this, args);
      const chunk = args[0];
      // The optional observation must not turn accepted media into an HTTP
      // error even if attribution unexpectedly fails.
      try {
        if (!retired && this === res && typeof result === "boolean" &&
            chunk instanceof Uint8Array && chunk.byteLength > 0 && current())
          renewTorrentLeaseAfterMediaProgress(session, fileIndex, leaseToken, incarnation, mediaOwner);
      } catch { /* No credit. Preserve the original response. */ }
      return result;
    }
    res.write = write;
    req.once("aborted", retire);
    res.once("finish", retire);
    res.once("close", retire);
  };
}

// Explicit, finite pause ownership, not a heartbeat. Keep the effective
// deadline in the existing numeric lease Map so direct-source admission,
// capacity, storage, cancellation and acquisition replay agree. A window
// can be reused but never extended by repeated pause/resume commands; only
// exact adopted media progress after resume re-arms it.
export function setTorrentLeasePause(id, input) {
  const { leaseToken, incarnation, fileIndex, sequence, paused } = input || {};
  if (typeof leaseToken !== "string" || typeof incarnation !== "string" ||
      !/^[0-9a-f-]{36}$/i.test(leaseToken) || !/^[0-9a-f-]{36}$/i.test(incarnation) ||
      !Number.isSafeInteger(fileIndex) || fileIndex < 0 ||
      !Number.isSafeInteger(sequence) || sequence <= 0 || typeof paused !== "boolean")
    return { status: 400, error: "invalid_torrent_pause_transition" };
  if (mediaAdmissionsClosed()) return { status: 503, error: "media_shutdown" };
  const session = torrentSessions.get(id), now = Date.now();
  if (!session || session.closing || session.incarnation !== incarnation)
    return { status: 410, error: "torrent_lease_retired" };
  pruneExpiredTorrentLeases(session, now);
  const deadline = session.leases?.get(leaseToken);
  if (!Number.isFinite(deadline) || deadline <= now)
    return { status: 410, error: "torrent_lease_retired" };
  const file = session.torrent?.files?.[fileIndex];
  if (session.state !== "ready" || session.torrent?.destroyed || !file ||
      typeof file.name !== "string" || !VIDEO_EXTENSIONS.has(path.extname(file.name).toLowerCase()) ||
      !Number.isSafeInteger(file.length) || file.length <= 0 || file.length > MAX_TORRENT_VIDEO_BYTES)
    return { status: 409, error: "torrent_pause_file_unavailable" };
  const adopted = session.mediaOwners?.get(leaseToken);
  if (adopted && (adopted.fileIndex !== fileIndex || adopted.file !== file || adopted.torrent !== session.torrent ||
      adopted.fileName !== file.name || adopted.fileLength !== file.length))
    return { status: 409, error: "torrent_pause_file_mismatch" };
  const states = session.leasePauseStates ||= new Map();
  let state = states.get(leaseToken);
  const receipt = () => ({ status: 200, payload: {
    sequence: state.sequence, paused: state.paused, expiresAt: session.leases.get(leaseToken),
  } });
  if (state) {
    if (state.fileIndex !== fileIndex || state.file !== file || state.torrent !== session.torrent ||
        state.fileName !== file.name || state.fileLength !== file.length)
      return { status: 409, error: "torrent_pause_file_mismatch" };
    if (sequence < state.sequence || (sequence === state.sequence && paused !== state.paused))
      return { status: 409, error: "torrent_pause_transition_stale" };
    if (sequence === state.sequence) return receipt();
    if (paused === state.paused) { state.sequence = sequence; return receipt(); }
  } else {
    // A resume arriving before its older pause must still fence that pause;
    // it grants no lease time and consumes no pause window.
    state = { fileIndex, file, torrent: session.torrent, fileName: file.name, fileLength: file.length,
      sequence, paused: false, ordinaryDeadline: deadline, windowDeadline: null };
    states.set(leaseToken, state);
    if (!paused) return receipt();
  }
  if (paused) {
    if (state.windowDeadline !== null && state.windowDeadline <= now)
      return { status: 409, error: "torrent_pause_window_exhausted" };
    if (state.windowDeadline === null) {
      state.ordinaryDeadline = deadline;
      state.windowDeadline = now + 65 * 60_000 + ACTIVE_STREAM_GAP_MS;
    }
    session.leases.set(leaseToken, Math.max(state.ordinaryDeadline, state.windowDeadline));
  } else {
    // Preserve an unexpired ordinary deadline. After a long pause permit only
    // the remaining bounded recovery grace, not a new ordinary 30-minute TTL.
    session.leases.set(leaseToken, Math.max(state.ordinaryDeadline,
      Math.min(state.windowDeadline, now + ACTIVE_STREAM_GAP_MS)));
  }
  state.sequence = sequence;
  state.paused = paused;
  scheduleSessionExpiry(session);
  return receipt();
}

// Only an exact media response's accepted byte-progress callback may call
// this. Preserve the existing abandonment TTL; do not renew on status,
// headers, reader creation, or a watchdog. An expired lease is never revived.
export function renewTorrentLeaseAfterMediaProgress(session, fileIndex, leaseToken, incarnation, mediaOwner = undefined) {
  const now = Date.now(), deadline = session.leases?.get(leaseToken);
  if (torrentSessions.get(session.id) !== session || session.closing || session.state !== "ready"
    || session.torrent?.destroyed || mediaAdmissionsClosed() || session.incarnation !== incarnation
    || !(session.activeStreamFiles?.get(fileIndex) > 0)
    || !Number.isFinite(deadline) || deadline <= now) return false;
  const pause = session.leasePauseStates?.get(leaseToken);
  if (pause && (pause.fileIndex !== fileIndex || pause.torrent !== session.torrent ||
      pause.file !== session.torrent?.files?.[fileIndex] ||
      pause.fileName !== pause.file.name || pause.fileLength !== pause.file.length)) return false;
  const adopted = session.mediaOwners?.get(leaseToken);
  // Legacy strict-original authorization remains independent from credit.
  // Once adopted, a stale/absent/conflicting handle cannot re-arm the lease;
  // do not make the existing strict media gate reject otherwise valid bytes.
  if (adopted || mediaOwner !== undefined) {
    if (!adopted || adopted.mediaOwner !== mediaOwner || adopted.fileIndex !== fileIndex ||
        adopted.torrent !== session.torrent || adopted.file !== session.torrent?.files?.[fileIndex] ||
        adopted.fileName !== adopted.file.name || adopted.fileLength !== adopted.file.length) return true;
  }
  // Buffered/in-flight bytes during an explicitly paused window cannot
  // transform the bounded reservation into an indefinite one.
  if (pause?.paused) return true;
  // Limit writes to one per existing active-stream grace interval, without
  // reducing a valid longer deadline or changing any other borrower's lease.
  if (deadline < now + TORRENT_SESSION_TTL_MS - ACTIVE_STREAM_GAP_MS)
    session.leases.set(leaseToken, now + TORRENT_SESSION_TTL_MS);
  if (pause) {
    pause.ordinaryDeadline = session.leases.get(leaseToken);
    pause.windowDeadline = null;
  }
  return true;
}

export function scheduleSessionExpiry(session) {
  clearTimeout(session.expiryTimer);
  const now = Date.now(), incarnation = session.incarnation;
  // Keep the ordinary timer cadence, but do not overshoot a shorter remaining
  // live deadline after a resume or the last slice of a long pause.
  const latest = Math.max(0, ...Array.from(session.leases?.values() || [])
    .filter(expiry => Number.isFinite(expiry) && expiry > now));
  const delay = latest > now ? Math.min(TORRENT_SESSION_TTL_MS, latest - now) : TORRENT_SESSION_TTL_MS;
  const timer = setTimeout(() => {
    // A recycled Android download ID may now name another incarnation.
    // Only the timer of the still-owned object may expire that incarnation.
    if (torrentSessions.get(session.id) !== session || session.closing ||
        session.incarnation !== incarnation || session.expiryTimer !== timer) return;
    // Streaming may use a sequence of short Range requests. Do not retire a
    // playing episode in the gap between two verified media readers just
    // because its original POST lease has reached its finite abandonment TTL.
    const recentMediaRead = Number(session.lastStreamAt) > 0
      && Date.now() - session.lastStreamAt < TORRENT_SESSION_TTL_MS;
    const liveLeases = pruneExpiredTorrentLeases(session);
    if (liveLeases > 0 || (Number(session.openStreams) || 0) > 0 || recentMediaRead) {
      scheduleSessionExpiry(session);
      return;
    }
    void removeTorrentSession(session.id).catch(error => {
      console.warn(`Torrent expiry cleanup unconfirmed ${session.id}:`, error.message);
    });
  }, delay);
  session.expiryTimer = timer;
  session.expiryTimer.unref?.();
}

// How much of each stretch of one file is downloaded: 120 buckets over the file's bytes, 0-255 each.
// The player draws it under the timeline (bytes map roughly linearly to time).
export function fileDownloadMap(session, fileIndex, buckets = 120) {
  const torrent = session.torrent;
  const file = torrent?.files?.[fileIndex];
  const pieceLength = Number(torrent?.pieceLength) || 0;
  if (!file || !pieceLength || !torrent.bitfield || !(Number(file.length) > 0)) return null;
  const values = new Uint8Array(buckets);
  const offset = Number(file.offset) || 0;
  const length = Number(file.length);
  for (let bucket = 0; bucket < buckets; bucket += 1) {
    const from = offset + Math.floor((length * bucket) / buckets);
    const to = offset + Math.max(Math.floor((length * (bucket + 1)) / buckets) - 1, Math.floor((length * bucket) / buckets));
    const firstPiece = Math.floor(from / pieceLength);
    const lastPiece = Math.floor(to / pieceLength);
    let have = 0;
    for (let piece = firstPiece; piece <= lastPiece; piece += 1) if (torrent.bitfield.get(piece)) have += 1;
    values[bucket] = Math.round((have / (lastPiece - firstPiece + 1)) * 255);
  }
  return { buckets, progress: Number(file.progress) || 0, map: Buffer.from(values).toString("base64") };
}

function benchRequestSchedulerPayload(session) {
  const handle = session.requestScheduler;
  const snapshot = handle?.benchSnapshot?.() ?? {
    enabled: handle?.enabled === true, supported: handle?.supported === true,
    attached: false, reason: handle?.reason ?? null,
  };
  const wires = session.torrent.wires;
  if (!Array.isArray(wires)) return { ...snapshot, wireSnapshotAvailable: false };
  let liveRequestBearingWires = 0, unchokedRequestBearingWires = 0;
  let ordinaryRequestBearingWires = 0, unchokedOrdinaryRequestBearingWires = 0;
  let webSeedRequestBearingWires = 0, outstandingRequests = 0, unknownRequestWires = 0;
  for (const wire of wires) {
    if (!wire || wire.destroyed) continue;
    if (!Array.isArray(wire.requests)) { unknownRequestWires++; continue; }
    if (!wire.requests.length) continue;
    liveRequestBearingWires++;
    outstandingRequests += wire.requests.length;
    if (wire.peerChoking === false) unchokedRequestBearingWires++;
    if (wire.type === "webSeed") webSeedRequestBearingWires++;
    else {
      ordinaryRequestBearingWires++;
      if (wire.peerChoking === false) unchokedOrdinaryRequestBearingWires++;
    }
  }
  return { ...snapshot, wireSnapshotAvailable: true,
    liveRequestBearingWires, unchokedRequestBearingWires,
    ordinaryRequestBearingWires, unchokedOrdinaryRequestBearingWires,
    webSeedRequestBearingWires, outstandingRequests, unknownRequestWires };
}

export function sessionPayload(session) {
  const torrent = session.torrent;
  const bench = KEEP_DOWNLOADS && session.state === "ready"
    && session.infoHash === "b6d0745446fb127d45e5dfd5273e0c380ce2e6a9" && torrent.infoHash === session.infoHash
    && session.preferredFileIndex === 0;
  // WebTorrent's progress getters scan the same pieces as downloaded.
  // Reuse the synchronous snapshot; never cache progress across polls.
  const torrentDownloaded = torrent.downloaded;
  const payload = {
    id: session.id,
    state: session.state,
    error: session.error || null,
    errorCode: session.errorCode || null,
    infoHash: torrent.infoHash || session.infoHash,
    name: torrent.name || session.displayName || "Resolving torrent…",
    length: torrent.length || 0,
    ...(session.ephemeral ? {
      storageMode: "ephemeral",
      bufferBytes: tvRollingStore(torrent)?.bytes ?? 0,
      bufferLimitBytes: TV_TORRENT_BUFFER_BYTES,
      bufferPiecesEvicted: tvRollingStore(torrent)?.evicted ?? 0,
    } : {}),
    preferredFileIndex: Number.isInteger(session.preferredFileIndex) ? session.preferredFileIndex : null,
    numPeers: torrent.numPeers || 0,
    ...(bench ? { benchRequestScheduler: benchRequestSchedulerPayload(session) } : {}),
    progress: (torrent.length ? torrentDownloaded / torrent.length : 0) || 0,
    downloaded: Number(torrentDownloaded),
    uploaded: Number(torrent.uploaded) || 0,
    downloadSpeed: Number(torrent.downloadSpeed) || 0,
    uploadSpeed: Number(torrent.uploadSpeed) || 0,
    streamHealth: streamHealth.snapshot(session, { torrent }),
    peerChanges: session.peerManager?.stats() || null,
    safety: session.safety || null,
    files: (torrent.files || []).map((file, index) => {
      const ext = path.extname(file.name).toLowerCase();
      const cachedProbe = getCachedMediaProbe(session.id, index);
      const needsTranscode = cachedProbe?.compatibility?.defaultNeedsTranscode
        ?? (!DIRECT_VIDEO_EXTENSIONS.has(ext) || /(?:h\.?265|hevc|x265)/i.test(file.name));
      const downloaded = file.downloaded;
      return {
        index,
        name: file.name,
        path: file.path,
        length: file.length,
        downloaded,
        progress: file.length ? downloaded / file.length : 0,
        // Unlike downloaded/progress (which can include partial, not-yet-
        // verified piece bytes), done is WebTorrent's hash-verified file EOF.
        verifiedComplete: file.done === true && Number(downloaded) === Number(file.length),
        video: VIDEO_EXTENSIONS.has(ext),
        needsTranscode,
        type: file.type || mime[ext] || "application/octet-stream",
        streamUrl: `/api/torrents/${session.id}/files/${index}/stream`,
        transcodeUrl: `/api/torrents/${session.id}/files/${index}/transcode`,
        metadataUrl: `/api/torrents/${session.id}/files/${index}/metadata`,
        durationSeconds: cachedProbe?.durationSeconds ?? null,
        durationMs: cachedProbe?.durationMs ?? null,
        media: cachedProbe || null,
      };
    }),
  };
  if (!payload.downloaded)
    payload.downloaded = payload.files.reduce((sum, file) => sum + (Number(file.downloaded) || 0), 0);
  return payload;
}

function shouldRetryErroredTorrentSession(session, preferredFileIndex) {
  return session?.state === "error"
    && (preferredFileIndex !== null || session.safety?.ok !== false);
}

function selectPreferredTorrentDownload(session) {
  // WebTorrent's file.createReadStream() selects only its active byte range,
  // then DESELECTS that range when a seek/error closes the reader. Without an
  // ordinary file selection, a stalled/failed player leaves no demand for its
  // remaining episode pieces even if dozens of peers are connected.
  // Select exactly the validated, playable episode, never an entire pack.
  if (session?.state !== "ready" || session.safety?.ok !== true || session.ephemeral) return;
  const files = session.torrent?.files || [];
  const index = Number.isInteger(session.preferredFileIndex)
    ? session.preferredFileIndex : -1;
  const next = files[index];
  const valid = Boolean(next && VIDEO_EXTENSIONS.has(path.extname(next.name).toLowerCase())
    && Number(next.length) > 0 && Number(next.length) <= MAX_TORRENT_VIDEO_BYTES
    && Number(next.length) <= storage.limits().playerBytes);
  const desired = valid ? index : null;
  if (session.downloadSelectionIndex === desired) return;
  const previous = session.downloadSelectionIndex;
  if (Number.isInteger(previous)) files[previous]?.deselect();
  session.downloadSelectionIndex = null;
  if (desired === null) return;
  next.select();
  session.downloadSelectionIndex = desired;
}

export async function createTorrentSession(req, res) {
  const body = await readJsonBody(req);
  const magnet = validateMagnet(body.magnet);
  if (!magnet) {
    json(res, 400, { error: "A valid BitTorrent magnet URI is required" });
    return;
  }
  const preferredFileIndex = Number.isInteger(body.preferredFileIndex) && body.preferredFileIndex >= 0
    ? body.preferredFileIndex
    : null;

  const infoHash = magnetInfoHash(magnet);
  const acquisition = beginTorrentAcquisition(body.acquisitionId, infoHash, preferredFileIndex);
  if (acquisition.mode === "error") {
    json(res, acquisition.status, { error: acquisition.error });
    return;
  }
  if (acquisition.mode === "existing") {
    if (acquisition.record.state === "pending") await acquisition.record.ready;
    const outcome = activeTorrentAcquisitionPayload(acquisition.record);
    json(res, outcome?.status || 503, outcome?.payload || { error: "torrent_acquisition_unavailable" });
    return;
  }
  const acquisitionRecord = acquisition.record || null;
  let grantedLease = null;
  let responseCommitted = false;
  const rememberLease = (session, acquired) => {
    if (acquired) grantedLease = Object.freeze({
      id: session.id, leaseToken: acquired.leaseToken, incarnation: acquired.incarnation,
    });
    return acquired;
  };
  const canceled = () => acquisitionRecord && acquisitionRecord.state !== "pending";
  const send = (status, payload) => {
    // Only a completed response can commit its lease. If serialization or the
    // response write throws, finally still owns rollback of the unreported ID.
    json(res, status, payload);
    finishTorrentAcquisition(acquisitionRecord, status, payload);
    if (status === 200 || status === 202) responseCommitted = true;
  };
  try {
  // Android retains downloaded bytes and may reclaim idle sessions. Serialize
  // its POST admission across different hashes, through actual publication.
  const admit = () => withTorrentDirectoryFence(`hash:${infoHash}`, async () => {
  // A concurrent last-lease release may already have removed the old Map
  // entry but still be destroying its underlying WebTorrent instance.
  const pendingDisposal = pendingTorrentDisposals.get(infoHash);
  if (pendingDisposal) {
    try { await pendingDisposal; }
    catch { send(503, { error: "Torrent cleanup was not confirmed. Restart the app before retrying." }); return; }
  }
  if (failedTorrentDisposals.has(infoHash)) {
    send(503, { error: "Torrent cleanup was not confirmed. Restart the app before retrying." });
    return;
  }
  if (canceled()) { send(410, { error: "torrent_acquisition_cancelled" }); return; }
  let existingSession = [...torrentSessions.values()].find((session) =>
    session.infoHash === infoHash || session.torrent?.infoHash?.toLowerCase() === infoHash,
  );
  // Retry transient tracker/network failures even for magnet-only playback.
  // Keep deterministic safety rejections cached unless a different file was requested.
  if (shouldRetryErroredTorrentSession(existingSession, preferredFileIndex)
      && (KEEP_DOWNLOADS ? canRetireTorrentForCapacity(existingSession, {
        now: Date.now(), streamGapMs: ACTIVE_STREAM_GAP_MS,
        observedReaderCount: session => streamHealth.snapshot(session).activeReaderCount,
      }) : !existingSession?.leases?.size)) {
    await removeTorrentSession(existingSession.id);
    existingSession = null;
  }
  if (canceled()) { send(410, { error: "torrent_acquisition_cancelled" }); return; }
  if (existingSession) {
    const acquired = rememberLease(existingSession, acquireTorrentSessionLease(existingSession));
    if (!acquired) {
      // Admission may close while waiting for a prior disposal. A shutdown
      // refusal is 503, not a misleading exhausted-lease 429.
      if (mediaAdmissionsClosed()) send(503, { error: "media_shutdown" });
      else send(429, { error: "This torrent has too many active acquisitions; close old views or retry later" });
      return;
    }
    if (preferredFileIndex !== null) existingSession.preferredFileIndex = preferredFileIndex;
    selectPreferredTorrentDownload(existingSession);
    scheduleSessionExpiry(existingSession);
    send(200, { ...sessionPayload(existingSession), ...acquired, reused: true });
    return;
  }

  // Pending/failed disposal still occupies a physical session slot even
  // after the public Map entry disappears. Never reuse a quarantined slot.
  const occupied = (requestedOrphan = null) => occupiedTorrentSessionSlots(
    torrentSessions, pendingDirectoryDisposals, pendingTorrentObjects, torrentClient.torrents, requestedOrphan);
  const requestedOrphan = ANDROID_TORRENTS && torrentClient.torrents.find(candidate =>
    candidate.infoHash?.toLowerCase() === infoHash) || null;
  if (ANDROID_TORRENTS && occupied(requestedOrphan) >= MAX_TORRENT_SESSIONS && pendingTorrentDisposals.size) {
    const results = await Promise.allSettled([...pendingTorrentDisposals.values()]);
    if (results.some(result => result.status === "rejected")) {
      send(503, { error: "Torrent cleanup was not confirmed. Restart the app before retrying." });
      return;
    }
  }
  if (canceled()) { send(410, { error: "torrent_acquisition_cancelled" }); return; }
  if (mediaAdmissionsClosed()) { send(503, { error: "media_shutdown" }); return; }
  if (!ANDROID_TORRENTS && torrentSessions.size >= MAX_TORRENT_SESSIONS) {
    send(429, { error: `Maximum of ${MAX_TORRENT_SESSIONS} active torrent sessions reached` });
    return;
  }
  if (ANDROID_TORRENTS && occupied(requestedOrphan) >= MAX_TORRENT_SESSIONS) {
    const observedReaderCount = session => streamHealth.snapshot(session).activeReaderCount;
    const victim = oldestIdleTorrentSession(torrentSessions, Date.now(), ACTIVE_STREAM_GAP_MS, observedReaderCount);
    // No await between exact owner/readers recheck and synchronous retirement fence.
    if (!victim || torrentSessions.get(victim.id) !== victim
        || !canRetireTorrentForCapacity(victim, {
          now: Date.now(), streamGapMs: ACTIVE_STREAM_GAP_MS, observedReaderCount,
        })) {
      send(429, { error: `Maximum of ${MAX_TORRENT_SESSIONS} active torrent sessions reached` });
      return;
    }
    try { await removeTorrentSession(victim.id, { deleteFiles: false }); }
    catch {
      send(503, { error: "Torrent cleanup was not confirmed. Restart the app before retrying." });
      return;
    }
    if (occupied(requestedOrphan) >= MAX_TORRENT_SESSIONS) {
      send(429, { error: `Maximum of ${MAX_TORRENT_SESSIONS} active torrent sessions reached` });
      return;
    }
  }
  if (canceled()) { send(410, { error: "torrent_acquisition_cancelled" }); return; }
  if (mediaAdmissionsClosed()) { send(503, { error: "media_shutdown" }); return; }

  // A previous failed request can leave a WebTorrent instance registered even
  // when our session map no longer knows about it. Remove that orphan so a
  // retry of the same magnet does not fail as a duplicate torrent.
  const id = KEEP_DOWNLOADS && /^[0-9a-f]{40}$/.test(infoHash) ? downloadSessionId(infoHash) : crypto.randomUUID();
  await withTorrentDirectoryFence(`dir:${id}`, async () => {
  if (pendingDirectoryDisposals.has(id)) {
    send(503, { error: "Torrent cleanup was not confirmed. Restart the app before retrying." });
    return;
  }
  const orphan = torrentClient.torrents.find((candidate) => candidate.infoHash?.toLowerCase() === infoHash);
  if (orphan) await retireUnpublishedTorrent(orphan, id, infoHash, { destroyStore: !KEEP_DOWNLOADS });
  if (canceled()) { send(410, { error: "torrent_acquisition_cancelled" }); return; }
  // If storage was retiring an orphan, allocation resumed after its deletion.
  // Recheck the exact session object before reusing this directory.
  const afterDirectoryWait = torrentSessions.get(id);
  if (afterDirectoryWait && !afterDirectoryWait.closing) {
    if (afterDirectoryWait.infoHash !== infoHash) {
      send(409, { error: "torrent_session_directory_conflict" });
      return;
    }
    const acquired = rememberLease(afterDirectoryWait, acquireTorrentSessionLease(afterDirectoryWait));
    if (!acquired) {
      if (mediaAdmissionsClosed()) send(503, { error: "media_shutdown" });
      else send(429, { error: "This torrent has too many active acquisitions; close old views or retry later" });
      return;
    }
    scheduleSessionExpiry(afterDirectoryWait);
    send(200, { ...sessionPayload(afterDirectoryWait), ...acquired, reused: true });
    return;
  }
  if (canceled()) {
    send(410, { error: "torrent_acquisition_cancelled" });
    return;
  }
  if (mediaAdmissionsClosed()) {
    send(503, { error: "media_shutdown" });
    return;
  }
  const capacity = TV_EPHEMERAL ? null : await storage.liveLimits({ fresh: true });
  if (canceled()) { send(410, { error: "torrent_acquisition_cancelled" }); return; }
  if (mediaAdmissionsClosed()) { send(503, { error: "media_shutdown" }); return; }
  if (capacity && (capacity.disk.playerFreeBytes === null || capacity.disk.playerFreeBytes <= PLAYER_DISK_RESERVE_BYTES
      || capacity.disk.playerBudgetMaxBytes === 0)) {
    send(507, { error: "Device out of storage. Clear cached videos and retry.", code: "device_out_of_storage" });
    return;
  }
  try { if (!TV_EPHEMERAL) fs.mkdirSync(torrentRoot, { recursive: true }); }
  catch (error) {
    if (error?.code === "ENOSPC" || error?.code === "EDQUOT") {
      send(507, { error: "Device out of storage. Clear cached videos and retry.", code: "device_out_of_storage" });
      return;
    }
    throw error;
  }
  const resume = KEEP_DOWNLOADS ? readDownloadResume(id) : null;

  // No credit or inference at the actual add boundary: orphan disposal has
  // now completed, and all physical/quarantined slots must fit under four.
  if (ANDROID_TORRENTS && occupied() >= MAX_TORRENT_SESSIONS) {
    send(429, { error: `Maximum of ${MAX_TORRENT_SESSIONS} active torrent sessions reached` });
    return;
  }
  let torrent;
  const guardedStore = TV_EPHEMERAL ? null : createStorageGuardedStore(FSChunkStore, {
    reserve: bytes => storage.reserveTorrentWrite(bytes, id),
    reclaim: bytes => requestStorageRoom(bytes),
  });
  try {
    torrent = torrentClient.add(resume?.torrentFile || magnet, {
      path: path.join(torrentRoot, id),
      addUID: true,
      deselect: true,
      store: TV_EPHEMERAL ? TvRollingStore : maybeTrackWholeSourceStoreClass(guardedStore),
      ...(TV_EPHEMERAL ? { storeCacheSlots: 0 } : {}),
      destroyStoreOnDestroy: !KEEP_DOWNLOADS,
      announce: fallbackTrackersForMagnet(magnet),
      ...(resume?.bitfield?.length ? { bitfield: resume.bitfield } : {}),
    });
  } catch (error) {
    if (resume) forgetDownloadResume(id);
    // A synchronous error inside add() can leave a half-created torrent in
    // the client before add() returns an object on which to install listeners.
    const partial = torrentClient.torrents?.find(candidate => candidate.infoHash?.toLowerCase() === infoHash);
    if (partial) await retireUnpublishedTorrent(partial, id, infoHash, { destroyStore: !KEEP_DOWNLOADS });
    if (error?.code === "ENOSPC" || error?.code === "EDQUOT")
      send(507, { error: "Device out of storage. Clear cached videos and retry.", code: "device_out_of_storage" });
    else send(500, { error: error.message || "Unable to create torrent session" });
    return;
  }
  observeTorrentDisposal(torrent);
  // Install the torrent's terminal owner immediately after add returns,
  // before scheduler/peer attachment (which may synchronously emit errors).
  const displayName = (() => {
    try { return new URL(magnet).searchParams.get("dn") || ""; } catch { return ""; }
  })();
  const session = {
    id, torrent, requestScheduler: null, peerManager: null,
    infoHash, displayName, state: "resolving", error: null, ephemeral: TV_EPHEMERAL,
    incarnation: crypto.randomUUID(), leases: new Map(), preferredFileIndex,
    expiryTimer: null, slowTimer: null,
  };
  const handleTorrentError = (error) => {
    if (session.state === "error" || session.closing) return;
    clearTimeout(session.slowTimer);
    session.slowTimer = null;
    clearInterval(session.resumeTimer);
    session.resumeTimer = null;
    session.state = "error";
    session.error = error?.message || "Torrent error";
    if (error?.code === "ENOSPC" || error?.code === "EDQUOT") {
      session.errorCode = "device_out_of_storage";
      session.error = "Device out of storage. Clear cached videos and retry.";
    }
    session.requestScheduler?.dispose();
    session.peerManager?.stop();
  };
  torrent.on("error", handleTorrentError);
  if (resume && torrent.infoHash && String(torrent.infoHash).toLowerCase() !== infoHash) {
    // A stale or damaged metadata file must never seed another torrent's
    // pieces into this infohash-derived directory.
    forgetDownloadResume(id);
    await retireUnpublishedTorrent(torrent, id, infoHash, { destroyStore: false });
    send(409, { error: "Saved torrent details didn't match; try again" });
    return;
  }
  if (canceled()) {
    await retireUnpublishedTorrent(torrent, id, infoHash, { destroyStore: !KEEP_DOWNLOADS });
    send(410, { error: "torrent_acquisition_cancelled" });
    return;
  }

  try {
    // Browser/Windows torrents retain the original scheduling. Guard the
    // lifecycle for synchronous events emitted during either attachment.
    if (session.state !== "error" && ANDROID_TORRENTS && typeof attachTorrentRequestScheduler === "function") {
      session.requestScheduler = attachTorrentRequestScheduler(torrent, {
        enabled: true,
        ...(infoHash === "b6d0745446fb127d45e5dfd5273e0c380ce2e6a9" && preferredFileIndex === 0
          ? { maxWiresPerTick: 1, benchDiagnostics: true } : {}),
      });
      if (session.state === "error") session.requestScheduler?.dispose();
      if (!session.requestScheduler.supported)
        console.warn(`Android torrent request scheduling unavailable: ${session.requestScheduler.reason}`);
    }
    if (session.state !== "error") {
      Object.assign(session, {
        peerManager: attachPeerManager(torrent, { maxConns: () => torrentClient.maxConns }),
      });
      if (session.state === "error") session.peerManager?.stop();
    }
  } catch (error) { handleTorrentError(error); }
  torrentSessions.set(id, session);
  const acquired = rememberLease(session, acquireTorrentSessionLease(session));
  if (!acquired) {
    // A shutdown fence can close after WebTorrent.add but before a new session
    // receives its first borrower. Never report an unowned 202 source.
    await removeTorrentSession(id);
    send(503, { error: "media_shutdown" });
    return;
  }
  scheduleSessionExpiry(session);

  const markReady = () => {
    if (session.closing || torrentSessions.get(id) !== session
        || session.state === "ready" || session.state === "error") return;
    clearTimeout(session.slowTimer);
    session.slowTimer = null;
    for (const file of torrent.files || []) file.deselect();
    const safety = validateTorrentManifest(torrent, { preferredFileIndex: session.preferredFileIndex });
    session.safety = safety;
    if (!safety.ok) {
      handleTorrentError(new Error(`Torrent rejected: ${safety.reason}`));
      return;
    }
    if (session.ephemeral) {
      try {
        const store = tvRollingStore(torrent);
        if (!store) throw Error("The streaming buffer could not be initialized.");
        store.prepare();
      } catch (error) {
        handleTorrentError(error);
        return;
      }
    }
    session.state = "ready";
    session.error = null;
    selectPreferredTorrentDownload(session);
    if (KEEP_DOWNLOADS) {
      saveDownloadResume(session);
      session.resumeTimer = setInterval(() => saveDownloadResume(session), RESUME_SAVE_MS);
      session.resumeTimer.unref?.();
    }
  };
  if (KEEP_DOWNLOADS) {
    session.resumeDirty = true;
    torrent.on("verified", () => { session.resumeDirty = true; });
    torrent.once("ready", () => saveDownloadResume(session));
    torrent.once("done", () => { session.resumeDirty = true; saveDownloadResume(session); });
  }
  if (resume) torrent.once("infoHash", () => {
    if (String(torrent.infoHash || "").toLowerCase() === infoHash) return;
    forgetDownloadResume(id);
    torrent.emit("error", new Error("Saved torrent details didn't match; try again"));
  });
  torrent.once("metadata", markReady);
  torrent.once("ready", markReady);
  if (session.state !== "error") {
    session.slowTimer = setTimeout(() => {
      if (session.state === "resolving") session.state = "resolving-slow";
    }, TORRENT_SLOW_METADATA_MS);
    session.slowTimer.unref?.();
  }

  // Metadata may already be available for a cached/very fast torrent before
  // the listeners above are attached.
  if ((torrent.files || []).length) markReady();

  send(202, { ...sessionPayload(session), ...acquired, reused: false });
  });
  });
  if (ANDROID_TORRENTS) await withTorrentDirectoryFence("admission:torrent", admit);
  else await admit();
  } finally {
    // Drop the exact token synchronously before settling duplicate waiters.
    // Physical disposal may await caches; never mask the original POST error.
    let cleanup = null;
    if (grantedLease && !responseCommitted) {
      try { cleanup = rollbackUnreportedTorrentLease(grantedLease); }
      catch (error) { console.warn("Failed to roll back unreported torrent lease:", error); }
    }
    finishTorrentAcquisition(acquisitionRecord, 503, { error: "torrent_acquisition_unavailable" });
    if (cleanup) {
      try { await cleanup; }
      catch (error) { console.warn("Failed to finish unreported torrent disposal:", error); }
    }
  }
}

// Cancellations use an ID the client knew *before* sending its POST. The
// cancel path never needs the lost response body's token, but it still retires
// only the one server-issued token bound to this ID and incarnation.
export async function cancelTorrentAcquisition(rawId) {
  if (!validTorrentAcquisitionId(rawId))
    return { status: 400, error: "invalid_torrent_acquisition_id" };
  pruneTorrentAcquisitions();
  const id = rawId.toLowerCase();
  let record = torrentAcquisitions.get(id);
  if (!record) {
    if (torrentAcquisitions.size >= MAX_TORRENT_ACQUISITIONS)
      return { status: 429, error: "torrent_acquisition_capacity" };
    record = {
      resource: null, preferredFileIndex: null, state: "cancelled",
      ready: Promise.resolve(), resolveReady: null, status: null, payload: null,
      sessionId: null, leaseToken: null, incarnation: null,
      expiresAt: Date.now() + TORRENT_ACQUISITION_RETENTION_MS,
    };
    torrentAcquisitions.set(id, record);
    return { status: 204 };
  }
  if (record.state === "cancelled" || record.state === "failed") return { status: 204 };
  if (record.state === "cancelling") return record.cancelPromise;
  if (record.state === "pending") {
    record.state = "cancelled";
    record.expiresAt = Date.now() + TORRENT_ACQUISITION_RETENTION_MS;
    record.resolveReady?.();
    record.resolveReady = null;
    return { status: 204 };
  }
  // Mark before the first await: any concurrent/duplicate POST cannot revive
  // this record, and an overlapping DELETE remains bound to the exact token.
  record.state = "cancelling";
  record.expiresAt = Date.now() + TORRENT_ACQUISITION_RETENTION_MS;
  const operation = (async () => {
    try {
      const outcome = await releaseTorrentSessionLease(
        record.sessionId, record.leaseToken, record.incarnation);
      if (outcome.status === 204) {
        record.state = "cancelled";
        record.leaseToken = null;
      }
      return outcome;
    } finally {
      // A live stream legitimately rejects final-lease release with 409.
      // Restore this exact authority so GET and a later DELETE can retry.
      if (record.state === "cancelling") record.state = "active";
      record.cancelPromise = null;
    }
  })();
  record.cancelPromise = operation;
  return operation;
}

export function getTorrentSession(id) {
  const session = torrentSessions.get(id);
  if (!session) return null;
  session.lastUsedAt = Date.now();
  // Generic status/file reads have no ownership authority. Only a new
  // acquisition, exact fenced direct media progress or an explicit bounded
  // pause transition can extend a lease; anonymous GETs cannot pin borrowers.
  return session;
}

// While a stream or conversion is open, the session counts as playing (never evicted for space).
export function trackOpenStream(session, res, fileIndex = null) {
  session.openStreams = (Number(session.openStreams) || 0) + 1;
  session.lastStreamAt = Date.now();
  const tracksFile = Number.isSafeInteger(fileIndex) && fileIndex >= 0;
  if (tracksFile) {
    session.activeStreamFiles ||= new Map();
    session.activeStreamFiles.set(fileIndex, (session.activeStreamFiles.get(fileIndex) || 0) + 1);
  }
  res.once("close", () => {
    session.openStreams = Math.max(0, (Number(session.openStreams) || 0) - 1);
    if (tracksFile) {
      const remaining = (session.activeStreamFiles?.get(fileIndex) || 0) - 1;
      if (remaining > 0) session.activeStreamFiles.set(fileIndex, remaining);
      else session.activeStreamFiles?.delete(fileIndex);
    }
    session.lastUsedAt = Date.now();
    session.lastStreamAt = session.lastUsedAt;
    if (torrentSessions.get(session.id) === session && !session.closing)
      scheduleSessionExpiry(session);
  });
}

// A video bigger than the player storage limit can't be kept while it plays.
export function rejectOversizeVideo(res, file, session) {
  if (session?.ephemeral && tvRollingStore(session.torrent)) return false;
  const limit = storage.limits().playerBytes;
  if (Number(file?.length) <= limit) return false;
  if (Number(file?.length) > storage.currentPlayerBudgetMaxBytes()) {
    json(res, 507, { error: "Device out of storage. Clear cached videos and retry.", code: "device_out_of_storage" });
    return true;
  }
  json(res, 507, { error: `This video is ${(Number(file.length) / 1024 ** 3).toFixed(1)} GB, more than the ${Math.round(limit / 1024 ** 3)} GB of player storage. Raise the limit in Settings, Storage.`, code: "player_storage_too_small" });
  return true;
}
