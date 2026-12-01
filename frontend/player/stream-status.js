// Torrent status is a bounded observation of server readers. The server does
// not verify which reader belongs to the video element or where its playhead
// is; never present an observed reader offset as the video's playhead.
const SLOW_AFTER_MS = 8_000;
const SLOW_RATE_BYTES_PER_SECOND = 16 * 1024;
const AUXILIARY_READER_ROLES = new Set(["probe", "subtitle", "speech"]);

const MESSAGES = Object.freeze({
  "no-peers": "Waiting for torrent data",
  "slow-source": "Waiting for torrent data",
  "missing-piece": "Waiting for torrent data",
  "waiting-for-piece": "Waiting for torrent data",
});

export function sourceStartupFailureDetail(error) {
  if (error?.code === "metadata_timeout") {
    return error.lastPeerCount === 0
      ? "Source metadata timed out. No peers were connected at the last check; retry or choose another source."
      : "Source metadata timed out. Retry or choose another source.";
  }
  if (error?.code === "player_storage_too_small")
    return "The selected video exceeds the player storage budget. Check Settings, Storage.";
  const status = Number(error?.httpStatus ?? error?.status);
  if (status === 429) {
    // Name the server's limit: "busy" alone hid which one was reached.
    const reason = String(error?.message || "").trim();
    return reason && reason.length <= 120 && !/^Request failed/.test(reason)
      ? `The server is busy (${reason}). Retry this source.`
      : "The server is busy. Retry this source.";
  }
  if ([502, 503, 504].includes(status)) return `The service did not complete the request (HTTP ${status}). Retry this source.`;
  if (error?.name === "TimeoutError") return "The source request timed out. Retry this source.";
  if (error?.name === "TypeError" && !Number.isInteger(status)) return "The source request could not reach the server. Retry this source.";
  return String(error?.message || "The source could not be opened.").slice(0, 240);
}

/**
 * Only diagnose a real, active stall. Missing diagnostics mean unknown, never
 * zero peers, a missing playhead piece or a codec failure.
 */
export function classifyPlaybackStreamStatus(health, {
  stalled = false, paused = false, seeking = false, ended = false,
} = {}) {
  if (!stalled || paused || seeking || ended || !health || typeof health !== "object") return null;
  const readers = Array.isArray(health.readers) ? health.readers : [];
  // Server snapshots also contain subtitle extraction, probe and speech-sync
  // readers. Their missing pieces cannot explain an HTML video decoder stall,
  // and must never turn a codec error into a torrent-starvation diagnosis.
  const playbackReaders = readers.filter((reader) => reader
    && !AUXILIARY_READER_ROLES.has(reader.role));
  if (readers.length && !playbackReaders.length) return null;
  // The first piece may already have been delivered. The backend measures the
  // next *undelivered* byte, so later stalls are observable without treating a
  // previously cached first piece as proof the rest of the Range is available.
  const missing = playbackReaders.filter((reader) => reader.nextPiecePresent === false);
  // A global 0-peer count alone is uninformative when the browser already has
  // the media cached. It must coincide with an observed active missing piece.
  if (health.peers === 0 && missing.length > 0 && Number(health.activeReaderCount) > 0)
    return { code: "no-peers", message: MESSAGES["no-peers"], networkStarvation: true };

  // A verified offset describes a requested stream range, not a verified
  // playback position. The backend explicitly marks playheadVerified=false.
  if (health.requestedRangeActive === true && health.requestedPiecePresent === false) {
    const code = health.status === "slow-source" ? "slow-source"
      : health.status === "waiting-for-piece" ? "waiting-for-piece" : "missing-piece";
    return { code, message: MESSAGES[code], networkStarvation: true };
  }

  // The player cannot identify which internal reader the observation belongs
  // to. Here we may describe only the swarm/reader's state, never assert that
  // the video playhead is unbuffered or waiting on that particular piece.
  if (missing.length && Number(health.activeReaderCount) > 0) {
    const lowRate = Number.isFinite(health.downloadBytesPerSecond)
      && health.downloadBytesPerSecond < SLOW_RATE_BYTES_PER_SECOND;
    const waitingLongEnough = missing.some((reader) => Number(reader.ageMs) >= SLOW_AFTER_MS);
    const code = lowRate && waitingLongEnough ? "slow-source" : "waiting-for-piece";
    return { code, message: MESSAGES[code], networkStarvation: true };
  }
  return null;
}

// Startup metadata is a different observation from a decoded-playback stall.
// Only the selected file's complete, active reader snapshot is admissible.
// This describes a source symptom, not the cause of a particular HTTP error.
export function classifyStartupProbeAvailability(payload, { sessionId, fileIndex } = {}) {
  if (typeof sessionId !== "string" || !sessionId || !Number.isSafeInteger(fileIndex)
    || fileIndex < 0 || fileIndex > 9999 || payload?.id !== sessionId || payload.state !== "ready") return "";
  const file = Array.isArray(payload.files) ? payload.files.find(item => item?.index === fileIndex) : null;
  // Older/incomplete payloads, cached metadata, and fully verified files are not proof of starvation.
  if (file?.verifiedComplete !== false || file.media !== null) return "";
  const health = payload.streamHealth;
  const readers = health?.readers;
  if (health?.observationComplete !== true || health.peers !== 0
    || !Array.isArray(readers) || readers.length === 0
    || health.observedReaderCount !== readers.length
    || !Number.isSafeInteger(health.activeReaderCount) || health.activeReaderCount < readers.length
    || health.observedMissingActiveRange !== true || health.observedRangeStatus !== "no-peers"
    || health.statusSource !== "observed-reader" || health.requestedOffset !== null) return "";
  if (!readers.every(reader => reader?.role === "probe" && reader.bytesDelivered === 0
    && reader.firstByteMs === null && reader.nextPiecePresent === false)) return "";
  return "Waiting for torrent data";
}

// The browser can identify its current startup owner, but not an individual
// FFprobe child. Never inherit an observation across a retry or source change.
export function ownsStartupProbeAvailability(attempt, {
  source, context, loadId, serial, pending, src, currentSrc, readyState, media, mode,
} = {}) {
  return Boolean(attempt?.startupProbeAvailabilityEnabled === true && attempt.controller?.signal?.aborted === false
    && !attempt.retryScheduled && !attempt.awaitingUserGesture
    && source?.kind === "torrent" && attempt.ownerSource === source
    && context && attempt.ownerContext === context && Number.isSafeInteger(loadId) && attempt.ownerLoadId === loadId
    && Number.isSafeInteger(serial) && attempt.serial === serial && attempt.pending === pending
    && pending?.priming === true && pending.streamInstalled === true
    && typeof source.sessionId === "string" && source.sessionId === context.sessionId
    && Number.isSafeInteger(source.fileIndex) && source.fileIndex >= 0 && source.fileIndex <= 9999
    && source.fileIndex === context.fileIndex
    && attempt.installedSrc && attempt.installedSrc === src && src === currentSrc
    && mode === "transcode" && Number.isInteger(readyState) && readyState >= 0 && readyState < 2 && !media);
}

// Match the existing stream-status freshness bound; it is not a new retry timer.
export function startupProbeAvailabilityText(attempt, now) {
  const observation = attempt?.startupAvailability;
  if (!observation?.message || !Number.isFinite(now) || !Number.isFinite(observation.at)
    || now < observation.at || now - observation.at > 4_500) return "";
  return observation.message;
}

// Resource Timing can corroborate HTTP 502, but cannot identify the failing
// backend stage. Only append the independently observed, recent source symptom.
export function startupProbeFailureContext(attempt, resource, now) {
  if (resource?.responseStatus !== 502 || resource.name !== attempt?.installedSrc
    || !Number.isFinite(attempt?.startupRequestStart) || !Number.isFinite(resource.startTime)
    || resource.startTime < attempt.startupRequestStart || !Number.isFinite(resource.responseEnd)
    || resource.responseEnd < resource.startTime || !startupProbeAvailabilityText(attempt, now)) return "";
  return "Last source check: no peers were connected and a metadata reader was waiting for data. Retry or choose another source.";
}
