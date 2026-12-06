// Lines subtitles up with the audio, and the sync status chip.
import { SPEECH_FRAME_MS, syncTrackToSpeech } from "../../shared/subtitles/subtitle-sync.js";
import { audioSync, pairedCueMemo, state, video } from "../../app.js";
import { saveLibrary } from "../app/saved-state.js";
import { $ } from "../app/dom.js";
import { fetchJson } from "../app/http.js";
import { currentSourceTracks, normalizeTrackLanguage } from "./player-tracks.js";
import { renderSubtitles, renderTracks, subtitleRenderMemo } from "./subtitle-display.js";
import { subtitleFingerprint, syncTrackToBestReference } from "./subtitle-timing.js";
import { currentLibraryEpisode } from "../watch/watched-status.js";

/* ---------------------------------------------------------------- Subtitle sync to the audio */

// Every downloaded or imported subtitle track is lined up with what is actually said in the video
// (subtitle-sync.js): short audio windows around the playhead as you watch, frame-rate
// mismatches and cuts included. Tracks from the file itself (embedded) are exact and stay as they
// are. Models are saved per episode and subtitle file, so a re-watch is synced right away.
const AUDIO_SYNC_WINDOW_S = 45;
const AUDIO_SYNC_MIN_WINDOW_S = 15;
const AUDIO_SYNC_MAX_WINDOWS = 24;
const AUDIO_SYNC_SAVE_VERSION = 2;
const AUDIO_SYNC_POLL_MS = 900;
const AUDIO_SYNC_REQUEST_INTERVAL_MS = 2500;

let playerSyncChipTimer = 0;
let playerSyncChipState = "";

export function audioSyncSource() {
  const source = state.currentSource;
  if (source?.kind !== "torrent" || !source.sessionId || source.fileIndex === null || source.fileIndex === undefined) return null;
  return { sessionId: source.sessionId, fileIndex: Number(source.fileIndex), audio: Math.max(0, Number(state.selectedAudioTrack) || 0) };
}

function audioSyncKey(source = audioSyncSource()) {
  return source ? `${source.sessionId}:${source.fileIndex}:${source.audio}` : "";
}

export function audioSyncTracks() {
  return currentSourceTracks().filter((track) => track.cues?.length && !track.exactMedia);
}

export function resetAudioSync() {
  window.clearTimeout(audioSync.timer);
  audioSync.request?.abort();
  const previousKey = audioSync.key;
  const nextKey = audioSyncKey();
  // The same episode can have differently edited language dubs. An audio
  // model verified against dub A must not be reused for dub B. Preserve manual
  // shifts, saved caption text and embedded timestamps.
  if (previousKey && previousKey !== nextKey) {
    currentSourceTracks().filter((track) => !track.exactMedia).forEach((track) => {
      if (track.syncSource === "audio" || track.syncFollowsId) {
        clearAudioTiming(track);
      }
      track.audioSync = { status: "waiting", windows: 0 };
      // Subtitle alignment is specific to the audio dub. Switching back to a
      // previously analysed dub must restore its own saved model immediately,
      // rather than showing no cues while speech analysis warms up again.
      applySavedSubtitleSync(track);
    });
    pairedCueMemo.clear();
    subtitleRenderMemo.key = "";
  }
  Object.assign(audioSync, { key: nextKey, generation: audioSync.generation + 1, windows: [], caches: new Map(), pending: false, timer: 0, timerDueAt: 0, failures: 0, lastCheckMs: -Infinity,
    request: null, pendingSlot: null, lastCoverageCheckAt: null, retryAt: 0, retrySlot: null,
    nextRequestAt: 0, lastSlot: null, failedLiveSlot: null });
  state.tracks.forEach((track) => { delete track.syncFollowsId; });
  playerSyncChipState = "";
  updatePlayerSyncStatus();
}

export function scheduleAudioSync(delayMs = 500) {
  if (!audioSyncSource() || !audioSyncTracks().length) return;
  const now = Date.now();
  const target = Number(state.currentMs) || 0;
  if (audioSync.pendingSlot && distanceToSlot(audioSync.pendingSlot, target) > 60_000) {
    // A distant seek should not wait for a decoder reading the old scene.
    // The original request retains its slot until its own finally block.
    audioSync.request?.abort();
  }
  if (audioSync.lastCoverageCheckAt == null) delayMs = Math.min(delayMs, 400);
  const retryNearTarget = audioSync.retrySlot && distanceToSlot(audioSync.retrySlot, target) <= 60_000;
  if (retryNearTarget && audioSync.failures >= 4) return;
  if (retryNearTarget) delayMs = Math.max(delayMs, (audioSync.retryAt || 0) - now);
  if (audioSync.lastSlot && distanceToSlot(audioSync.lastSlot, target) <= 60_000)
    delayMs = Math.max(delayMs, (audioSync.nextRequestAt || 0) - now);
  // Seeking/timeupdate may already have queued a near-term coverage check.
  // A later "playing" event must not push that check back by another 1.5 s.
  const dueAt = now + Math.max(0, delayMs);
  if (audioSync.timer && audioSync.timerDueAt && audioSync.timerDueAt <= dueAt) return;
  window.clearTimeout(audioSync.timer);
  audioSync.timerDueAt = dueAt;
  audioSync.timer = window.setTimeout(() => {
    audioSync.timer = 0;
    audioSync.timerDueAt = 0;
    void runAudioSyncStep();
  }, Math.max(0, delayMs));
}

// An explicit unwatch must survive timeupdate/pause events from a video that
// was already near its ending. A subsequent rewatch arms completion only
// after playback has returned to an earlier part of that episode.
export const explicitUnwatchCompletionArmed = new Set();

function trackSyncKey(track) {
  return String(track?.fingerprint || subtitleFingerprint(track?.cues || [])).slice(0, 400);
}

function savedMediaKey() {
  const source = state.currentSource;
  return source?.infoHash && source.fileIndex != null && Number.isInteger(Number(source.fileIndex))
    ? `${String(source.infoHash).toLowerCase()}:${Number(source.fileIndex)}` : "";
}

function clearAudioTiming(track) {
  track.syncAnchors = [];
  track.syncMode = "constant";
  delete track.syncSource;
  delete track.syncFollowing;
  delete track.syncFollowsId;
  track.syncRejected = false;
  track.syncConfidence = 0;
  track.audioSync = { status: "waiting", windows: 0 };
  // offsetMs is the user's manual timing adjustment.
}

function verifiedRanges(evidence) {
  const ranges = evidence?.ranges;
  if (!Array.isArray(ranges) || ranges.length !== evidence.windows || ranges.length > AUDIO_SYNC_MAX_WINDOWS) return [];
  const result = [];
  for (const range of ranges) {
    if (!Number.isFinite(range?.startMs) || !Number.isFinite(range?.endMs) || range.startMs < 0
      || range.endMs - range.startMs < 15_000 || range.startMs < (result.at(-1)?.toMs ?? 0)) return [];
    result.push({ fromMs: range.startMs, toMs: range.endMs });
  }
  const first = result[0], last = result.at(-1);
  if (!first || !last || Math.abs((last.fromMs + last.toMs - first.fromMs - first.toMs) / 2 - evidence.spanMs) > 1) return [];
  return result;
}

function confirmedAt(track, atMs = state.currentMs) {
  return track.syncSource === "audio" && track.audioSync?.status === "synced"
    && Number.isFinite(atMs) && Array.isArray(track.audioSync.verifiedRanges)
    && track.audioSync.verifiedRanges.some(range => Number.isFinite(range?.fromMs)
      && Number.isFinite(range?.toMs) && range.fromMs <= atMs && atMs < range.toMs);
}

function verifiedSavedModel(saved) {
  const evidence = saved?.evidence;
  const anchors = saved?.anchors;
  const validAnchor = (anchor) => Number.isFinite(anchor?.atMs) && Number.isFinite(anchor?.offsetMs)
    && Number.isFinite(anchor?.confidence);
  if (saved?.version !== AUDIO_SYNC_SAVE_VERSION || !savedMediaKey()
    || saved.sourceKey !== savedMediaKey() || !Number.isInteger(evidence?.windows)
    || evidence.windows < 2 || !Number.isFinite(evidence.spanMs) || evidence.spanMs < 45_000
    || !Array.isArray(anchors) || !anchors.length || !anchors.every(validAnchor)) return false;
  const ranges = verifiedRanges(evidence);
  if (ranges.length !== evidence.windows || !Array.isArray(saved.verifiedRanges)
    || ranges.length !== saved.verifiedRanges.length
    || !ranges.every((range, i) => range.fromMs === saved.verifiedRanges[i]?.fromMs
      && range.toMs === saved.verifiedRanges[i]?.toMs)) return false;
  if (saved.mode === "constant") return anchors.length === 1;
  if (saved.mode === "linear-drift") return anchors.length === 2 && evidence.windows >= 3 && evidence.spanMs >= 180_000
    && anchors[1].atMs > anchors[0].atMs;
  if (saved.mode === "piecewise-step") return anchors.length >= 2
    && (evidence.segmentWindows?.length === anchors.length && evidence.segmentWindows.every((count) => Number.isInteger(count) && count >= 2)
      || evidence.windows >= 3 && anchors.slice(0, -1).every((anchor) => anchor.located === true));
  return false;
}

// A model saved for this episode and subtitle file (from an earlier viewing) applies at once.
export function applySavedSubtitleSync(track) {
  const store = currentLibraryEpisode()?.episode?.subtitleSync || {};
  const audioIndex = Math.max(0, Number(state.selectedAudioTrack) || 0);
  const fingerprint = trackSyncKey(track);
  const saved = store[`${fingerprint}:audio:${audioIndex}`];
  if (track.exactMedia) return false;
  // Old records could have been extrapolated across an entire film from one
  // window. Do not promote those (or a different release) back to Synced.
  if (Number(saved?.audioIndex) !== audioIndex || !verifiedSavedModel(saved)) {
    if (track.syncSource === "audio" || track.syncSource === "provisional") clearAudioTiming(track);
    return false;
  }
  track.syncSource = "audio";
  track.syncMode = String(saved.mode || "constant");
  track.syncAnchors = saved.anchors.map((anchor) => ({ ...anchor }));
  track.syncRejected = false;
  track.audioSync = { status: "synced", saved: true, windows: saved.evidence.windows,
    evidence: saved.evidence, verifiedRanges: verifiedRanges(saved.evidence) };
  return true;
}

function saveSubtitleSync(track, model) {
  const current = currentLibraryEpisode();
  if (!current || !savedMediaKey() || !model.verified) return;
  const store = current.episode.subtitleSync && typeof current.episode.subtitleSync === "object" ? current.episode.subtitleSync : {};
  const audioIndex = Math.max(0, Number(state.selectedAudioTrack) || 0);
  store[`${trackSyncKey(track)}:audio:${audioIndex}`] = {
    mode: model.mode, anchors: model.anchors, audioIndex, savedAt: Date.now(),
    version: AUDIO_SYNC_SAVE_VERSION, sourceKey: savedMediaKey(), evidence: model.evidence,
    verifiedRanges: verifiedRanges(model.evidence),
  };
  const keys = Object.keys(store);
  if (keys.length > 8) keys.sort((a, b) => (store[a].savedAt || 0) - (store[b].savedAt || 0)).slice(0, keys.length - 8).forEach((key) => delete store[key]);
  current.episode.subtitleSync = store;
  current.entry.updatedAt = Date.now();
  saveLibrary();
}

// Audio that can be analysed without downloading or decoding anything new: what the playback
// conversion has already turned into audio (kept by the server), or what the browser has
// buffered for direct play (already on disk).
export async function audioReadyRanges(source) {
  const ranges = [];
  if (video.dataset.mode === "transcode") {
    try {
      const data = await fetchJson(`/api/torrents/${encodeURIComponent(source.sessionId)}/files/${source.fileIndex}/speech?coverage=1&audio=${source.audio}`,
        { signal: AbortSignal.timeout(350) });
      for (const range of data.ranges || []) {
        if (Number.isFinite(range.fromMs) && Number.isFinite(range.toMs) && range.toMs > range.fromMs)
          ranges.push({ fromMs: range.fromMs, toMs: range.toMs, live: true });
      }
    } catch {}
  }
  // The converter tape can lag behind a seek into an existing buffered
  // segment. Merge actual TimeRanges rather than inventing a continuous
  // played range from the old conversion origin to the new playhead.
  const context = state.transcodeContext;
  if (video.readyState < 2 || (video.currentSrc && video.src && video.currentSrc !== video.src)
    || (video.dataset.mode === "transcode" && context
      && (String(context.sessionId) !== String(source.sessionId) || Number(context.fileIndex) !== source.fileIndex
        || (context.audioIndex != null && Number(context.audioIndex) !== source.audio)))) return ranges;
  const base = video.dataset.mode === "transcode" ? Number(state.transcodeBaseOffsetSeconds) || 0 : 0;
  try {
    for (let index = 0; index < (video.buffered?.length || 0); index += 1) {
      const fromMs = (base + video.buffered.start(index)) * 1000;
      const toMs = (base + video.buffered.end(index)) * 1000;
      if (Number.isFinite(fromMs) && Number.isFinite(toMs) && toMs > fromMs)
        ranges.push({ fromMs, toMs, live: false });
    }
  } catch { /* SourceBuffer may be removed during a source transition. */ }
  return ranges;
}

function distanceToSlot(slot, target) {
  return Math.max(0, slot.startMs - target, target - slot.startMs - slot.durationMs);
}

function uncoveredRanges(fromMs, toMs) {
  let gaps = [{ fromMs, toMs }];
  for (const item of audioSync.windows) {
    const start = item.startMs, end = start + item.durationMs;
    gaps = gaps.flatMap((gap) => end <= gap.fromMs || start >= gap.toMs ? [gap]
      : [start > gap.fromMs && { fromMs: gap.fromMs, toMs: start },
        end < gap.toMs && { fromMs: end, toMs: gap.toMs }].filter(Boolean));
  }
  return gaps;
}

function nextAudioSyncWindow(ranges, durationMs) {
  const windowMs = AUDIO_SYNC_WINDOW_S * 1000;
  const minMs = AUDIO_SYNC_MIN_WINDOW_S * 1000;
  const now = state.currentMs;
  const full = audioSync.windows.length >= AUDIO_SYNC_MAX_WINDOWS;
  const nearAnalysed = audioSync.windows.some((item) => distanceToSlot(item, now) <= 30_000);
  // A long episode can exceed the bounded history; a distant new playhead
  // must still get a chance. Keep the history bounded by replacing a window
  // only for a new, otherwise uncovered region.
  if (full && nearAnalysed) return null;
  const candidates = [];
  for (const range of ranges) {
    if (!Number.isFinite(range.fromMs) || !Number.isFinite(range.toMs)) continue;
    for (const gap of uncoveredRanges(Math.max(0, range.fromMs), Math.min(durationMs || range.toMs, range.toMs))) {
      const fromMs = Math.ceil(gap.fromMs / SPEECH_FRAME_MS) * SPEECH_FRAME_MS;
      const toMs = Math.floor(gap.toMs / SPEECH_FRAME_MS) * SPEECH_FRAME_MS;
      if (toMs - fromMs < minMs) continue;
      const duration = Math.min(windowMs, toMs - fromMs);
      const start = Math.max(fromMs, Math.min(toMs - duration,
        Math.floor((now - 15_000) / SPEECH_FRAME_MS) * SPEECH_FRAME_MS));
      const slot = { startMs: start, durationMs: duration, live: range.live };
      slot.distance = distanceToSlot(slot, now);
      const failed = audioSync.failedLiveSlot;
      if (slot.live && failed?.until > Date.now()
        && slot.startMs < failed.startMs + failed.durationMs && failed.startMs < slot.startMs + slot.durationMs) continue;
      // Do not let old converter coverage block a distant pending seek.
      if (!nearAnalysed && slot.distance > 60_000) continue;
      candidates.push(slot);
    }
  }
  candidates.sort((a, b) => a.distance - b.distance || Number(b.live) - Number(a.live) || b.durationMs - a.durationMs);
  return candidates[0] || null;
}

export function decodeBase64Bytes(value) {
  const binary = atob(String(value || ""));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

async function runAudioSyncStep() {
  const source = audioSyncSource();
  if (!source) return;
  const key = audioSyncKey(source);
  if (audioSync.key !== key) resetAudioSync();
  if (audioSync.pending || !audioSyncTracks().length) return;
  const target = Number(state.currentMs) || 0;
  if (audioSync.retrySlot && distanceToSlot(audioSync.retrySlot, target) > 60_000) {
    audioSync.failures = 0;
    audioSync.retryAt = 0;
    audioSync.retrySlot = null;
  }
  if (audioSync.retrySlot && audioSync.failures >= 4) return;
  if (audioSync.retrySlot && Date.now() < (audioSync.retryAt || 0)) {
    scheduleAudioSync(audioSync.retryAt - Date.now());
    return;
  }
  if (audioSync.lastSlot && distanceToSlot(audioSync.lastSlot, target) <= 60_000
    && Date.now() < (audioSync.nextRequestAt || 0)) {
    scheduleAudioSync(audioSync.nextRequestAt - Date.now());
    return;
  }
  audioSync.lastCoverageCheckAt = Date.now();
  // Resetting for a new audio dub releases the old slot. A stale async step
  // must not release or alter the newer dub's in-flight sync request.
  const generation = audioSync.generation;
  const durationMs = Number(state.mediaDurationMs) || 0;
  if (!durationMs || (!$("#video-loading")?.hidden && !state.pendingSeek?.streamInstalled)) {
    scheduleAudioSync(AUDIO_SYNC_POLL_MS);
    return;
  }
  audioSync.pending = true;
  let slot = null;
  try {
    const ranges = await audioReadyRanges(source);
    if (audioSync.generation !== generation || audioSyncKey() !== key) return;
    slot = nextAudioSyncWindow(ranges, durationMs);
  } finally {
    if (audioSync.generation === generation) audioSync.pending = false;
  }
  if (!slot) {
    // A valid audio range may not exist yet. Don't show "Syncing" forever
    // while no analysis is actually running (e.g. stalled peers or an intro).
    let waiting = false;
    audioSyncTracks().forEach((track) => {
      if (!confirmedAt(track) && track.audioSync?.status !== "failed"
        && track.audioSync?.phase !== "buffer") {
        track.audioSync = { ...(track.audioSync || {}), status: track.syncSource === "audio" ? "synced" : "waiting",
          phase: "buffer", windows: track.audioSync?.evidence?.windows ?? audioSync.windows.length };
        waiting = true;
      }
    });
    if (waiting) renderTracks();
    if (audioSyncTracks().some((track) => !confirmedAt(track) && track.audioSync?.status !== "failed")
      && (audioSync.windows.length < AUDIO_SYNC_MAX_WINDOWS
        || !audioSync.windows.some((item) => distanceToSlot(item, state.currentMs) <= 30_000))) scheduleAudioSync(AUDIO_SYNC_POLL_MS);
    updatePlayerSyncStatus();
    return;
  }
  audioSync.pending = true;
  const controller = new AbortController();
  audioSync.request = controller;
  audioSync.pendingSlot = slot;
  audioSyncTracks().forEach((track) => {
    track.audioSync = { ...(track.audioSync || {}), status: track.syncSource === "audio" ? "synced" : "syncing", phase: "analysis" };
  });
  renderTracks();
  updatePlayerSyncStatus();
  try {
    const params = new URLSearchParams({ start: (slot.startMs / 1000).toFixed(2), duration: (slot.durationMs / 1000).toFixed(2), audio: String(source.audio) });
    if (slot.live) params.set("live", "only");
    const response = await fetch(`/api/torrents/${encodeURIComponent(source.sessionId)}/files/${source.fileIndex}/speech?${params}`, {
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(52_000)]),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(new Error(data.error || `Audio analysis failed (${response.status})`), { status: response.status });
    if (audioSync.generation !== generation || audioSyncKey() !== key) return;
    if (controller.signal.aborted) {
      scheduleAudioSync(100);
      return;
    }
    const activity = decodeBase64Bytes(data.activity);
    const actualStart = Number(data.startMs), actualDuration = Number(data.durationMs);
    if (!Number.isFinite(actualStart) || actualStart < 0 || Math.abs(actualStart - slot.startMs) > SPEECH_FRAME_MS
      || Number(data.audio) !== source.audio || Number(data.frameMs) !== SPEECH_FRAME_MS
      || actualDuration !== activity.length * SPEECH_FRAME_MS || actualDuration < 15_000
      || actualDuration > slot.durationMs + SPEECH_FRAME_MS)
      throw Object.assign(new Error("Incomplete or mismatched audio analysis window"), { status: 422 });
    if (audioSync.windows.length >= AUDIO_SYNC_MAX_WINDOWS) {
      // Remove a redundant region before an isolated one; a distant seek
      // must not erase the only historical support for a drift hypothesis.
      const centers = audioSync.windows.map((item) => item.startMs + item.durationMs / 2);
      const redundancy = centers.map((center, i) => Math.min(...centers.map((other, j) => i === j ? Infinity : Math.abs(center - other))));
      const evict = audioSync.windows.map((item, i) => ({ i, redundancy: redundancy[i], distance: distanceToSlot(item, state.currentMs) }))
        .sort((a, b) => a.redundancy - b.redundancy || b.distance - a.distance)[0].i;
      audioSync.windows.splice(evict, 1);
    }
    audioSync.windows.push({ startMs: actualStart, durationMs: actualDuration, activity });
    audioSync.failures = 0;
    audioSync.retrySlot = null;
    audioSync.retryAt = 0;
    audioSync.lastSlot = slot;
    audioSync.nextRequestAt = Date.now() + AUDIO_SYNC_REQUEST_INTERVAL_MS;
    applyAudioSync();
    scheduleAudioSync(AUDIO_SYNC_REQUEST_INTERVAL_MS);
  } catch (error) {
    if (audioSync.generation !== generation || audioSyncKey() !== key) return;
    if (controller.signal.aborted) {
      scheduleAudioSync(100);
      return;
    }
    if (slot.live && error?.status === 409) {
      // The tape is temporarily stale. A separately buffered browser
      // window may be decoded; do not blindly turn this same tape request
      // into a torrent read.
      audioSync.failedLiveSlot = { ...slot, until: Date.now() + 5000 };
      scheduleAudioSync(400);
      return;
    }
    audioSync.failures += 1;
    // No playable audio or a timed-out torrent cannot be fixed by immediately
    // repeating the same expensive FFmpeg request. Surface an actionable state.
    if ([400, 404, 422, 504].includes(error?.status) || error?.name === "TimeoutError")
      audioSync.failures = 4;
    audioSync.retrySlot = slot;
    if (audioSync.failures < 4) {
      const delay = error?.status === 429 || error?.status === 409 ? 1500 : 3000 * audioSync.failures;
      audioSync.retryAt = Date.now() + delay;
      scheduleAudioSync(delay);
    } else {
      audioSyncTracks().forEach((track) => {
        if (track.syncSource !== "audio") track.audioSync = { status: "failed", error: error.message };
      });
      renderTracks();
      updatePlayerSyncStatus();
    }
  } finally {
    if (audioSync.generation === generation && audioSync.request === controller) {
      audioSync.pending = false;
      audioSync.request = null;
      audioSync.pendingSlot = null;
    }
  }
}

function applyAudioSync() {
  let changed = false;
  for (const track of audioSyncTracks()) {
    const cacheKey = `${track.id}:${trackSyncKey(track)}`;
    if (!audioSync.caches.has(cacheKey)) audioSync.caches.set(cacheKey, new Map());
    const fit = syncTrackToSpeech(audioSync.windows, track.cues, { cache: audioSync.caches.get(cacheKey) });
    const model = fit?.model;
    const tried = audioSync.windows.length;
    const ranges = model?.verified ? verifiedRanges(model.evidence) : [];
    if (model?.verified && ranges.length >= 2) {
      const before = JSON.stringify([track.syncMode, track.syncAnchors]);
      const previousEvidence = JSON.stringify(track.audioSync?.evidence);
      track.syncSource = "audio";
      track.syncMode = model.mode;
      track.syncAnchors = model.anchors;
      track.syncRejected = false;
      track.syncConfidence = Math.max(...model.anchors.map((anchor) => Number(anchor.confidence) || 0));
      delete track.syncFollowing;
      delete track.syncFollowsId;
      track.audioSync = { status: "synced", phase: "verified", windows: model.evidence.windows,
        evidence: model.evidence, verifiedRanges: ranges };
      const timingChanged = before !== JSON.stringify([track.syncMode, track.syncAnchors]);
      if (timingChanged) changed = true;
      if (timingChanged || previousEvidence !== JSON.stringify(model.evidence)) saveSubtitleSync(track, model);
    } else {
      // New local evidence may still be immature. A verified saved model
      // keeps only its original confirmed ranges, not every analysed window.
      if (track.syncSource === "audio" && !verifiedRanges(track.audioSync?.evidence).length) {
        clearAudioTiming(track);
        changed = true;
      }
      track.audioSync = { ...(track.audioSync || {}),
        status: track.syncSource === "audio" ? "synced" : tried >= AUDIO_SYNC_MAX_WINDOWS ? "failed" : "syncing",
        phase: "collecting", windows: track.audioSync?.evidence?.windows ?? tried };
    }
  }
  // A track without its own match yet follows one that has it (line-by-line alignment), so the
  // second language doesn't drift off screen while its sync is still being worked out.
  const reference = audioSyncTracks().find((track) => track.syncSource === "audio");
  if (reference) {
    for (const track of audioSyncTracks()) {
      if (track.syncSource === "audio" || track.syncFollowsId === `${reference.id}:${JSON.stringify(reference.syncAnchors)}`) continue;
      const before = JSON.stringify([track.syncMode, track.syncAnchors]);
      syncTrackToBestReference(track);
      track.syncFollowsId = `${reference.id}:${JSON.stringify(reference.syncAnchors)}`;
      if (!track.syncRejected) track.syncFollowing = normalizeTrackLanguage(reference.language) || "other track";
      if (before !== JSON.stringify([track.syncMode, track.syncAnchors])) changed = true;
    }
  }
  renderTracks();
  updatePlayerSyncStatus();
  if (!changed) return;
  pairedCueMemo.clear();
  subtitleRenderMemo.key = "";
  renderSubtitles();

  // This general media message may remain after a seek. The chip and track
  // controls, refreshed at the current playback clock, own confirmation.
  $("#media-status").textContent = "Subtitle timing updated";
}

// Called from timeupdate: a playhead away from every analysed window gets its own window.
export function checkAudioSyncCoverage() {
  if (!audioSync.key) return;
  // A seek or moving outside the verified half-open range changes the chip
  // even if an audio request for an earlier position remains in flight.
  updatePlayerSyncStatus();
  if (audioSync.pending) {
    if (audioSync.pendingSlot && distanceToSlot(audioSync.pendingSlot, state.currentMs) > 60_000) scheduleAudioSync(100);
    return;
  }
  if (Math.abs(state.currentMs - audioSync.lastCheckMs) < 5000) return;
  audioSync.lastCheckMs = state.currentMs;
  const covered = audioSyncTracks().every((track) => confirmedAt(track));
  const jumped = audioSyncTracks().some((track) => track.syncMode === "piecewise-step" && (track.syncAnchors || []).some((anchor, index, list) => index < list.length - 1 && !anchor.located));
  if (!covered || jumped) scheduleAudioSync(400);
}

// Small chip on the player: shown while subtitles are being synced, briefly once they are.
export function updatePlayerSyncStatus() {
  const chip = $("#player-sync-status");
  if (!chip) return;
  const tracks = audioSyncSource() ? audioSyncTracks() : [];
  const synced = tracks.filter((track) => confirmedAt(track));
  const waiting = tracks.filter((track) => !confirmedAt(track) && track.audioSync?.phase === "analysis");
  const failed = tracks.filter((track) => !confirmedAt(track) && track.audioSync?.status === "failed");
  const estimated = tracks.some((track) => !confirmedAt(track) && track.syncSource === "audio");
  const stateKey = !tracks.length ? "none" : waiting.length ? `busy:${synced.length}:${waiting.length}` : failed.length && !synced.length ? "failed" : synced.length === tracks.length ? "done" : estimated || synced.length ? "estimated" : "none";
  if (stateKey === playerSyncChipState) return;
  playerSyncChipState = stateKey;
  window.clearTimeout(playerSyncChipTimer);
  const busy = stateKey.startsWith("busy");
  chip.classList.toggle("is-busy", busy);
  if (stateKey === "none") {
    chip.hidden = true;
    return;
  }
  chip.textContent = busy ? "Checking subtitle audio"
    : stateKey === "failed" ? "Subtitle audio not confirmed"
      : stateKey === "estimated" ? "Subtitle timing estimated here" : "Subtitle audio confirmed here";
  chip.hidden = false;
  if (!busy) playerSyncChipTimer = window.setTimeout(() => { chip.hidden = true; }, stateKey === "failed" ? 8000 : 4000);
}
