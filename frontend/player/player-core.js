// The player: sources (direct, progressive, indexed, remux, transcode), loading, controls, recovery and transfer status.
import { noteProblem, requestCode, durationBucket } from "../support/problem-report.js";
import { playbackReportDetails } from "../support/report-media.js";
import { formatTime } from "../../shared/subtitles/subtitle-text.js";
import { toast } from "../ui/ui.js";
import { logoUrl } from "../catalog/home-feed.js";
import { torrentSeekPieceStatus } from "./torrent-piece-wait.js";
import { notifyPhonePlayerControlsHidden } from "./phone-seek-lifecycle.js";
import { sourceVideoQuality, sourceQualityAdmitted, explicitQualityContextMatches, allowCompatibilityFallback, allowPreparedVideo, originalCopyQueryAllowed, originalDirectStreamUrl, wireVideoQualityPreference } from "./video-quality-intent.js";
import { serverCanConvertVideo } from "./video-conversion-capability.js";
import { canUseEncodedH264Mse, canUseRemuxMse,
  canUseExperimentalOriginalHevcMse, createRemuxMseSession } from "./remux-mse.js";
import { createCopiedMsePrerollJump, createOriginalHevcMsePrerollJump } from "./copied-mse-preroll-jump.js";
import { currentProgressiveSnapshot, progressiveWindowProof } from "./progressive-window-proof.js";
import { normalizeAudioMode } from "../../shared/media/audio-policy.js";
import {
  changePlaybackRecoverySource, createPlaybackRecoveryState, failPlaybackRecoverySwitch,
  isPlaybackStallExpired, playbackRecoverySourceKey, playbackRetryStrategy, recordPlaybackProgress,
  requestPlaybackRecovery, rebindPlaybackRecoveryGeneration, directStartupReadEvidence,
} from "./playback-recovery.js";
import { addRecoveryEvent, recoveryEpisodeCode } from "./playback-diagnostics.js";
import { armTvSeekAdvisory } from "../tv/tv-seek-advisory.js";
import { tvWatchOnly } from "../tv/tv-watch-only.js";
import { armPauseProvenance as armPauseTrace, takePauseProvenance as takePauseTrace, pauseWithReason, notePauseIntent } from "./pause-provenance.js";
import { classifyPlaybackStreamStatus, classifyStartupProbeAvailability,
  ownsStartupProbeAvailability, startupProbeAvailabilityText, startupProbeFailureContext } from "./stream-status.js";
import {
  audioSync, compatProgress, createProgressiveSeekController, createStandaloneProgressiveMseLoader,
  findProgressiveReadySegment, frame, normalizeProgressiveSeekStatus,
  playbackMetrics, popupPlayer, progressiveReadyRanges, progressiveSeekAvailable,
  renderSubtitleWorkspace, state, titleSeedMeta, video,
} from "../../app.js";
import { $ as app$, $$ as app$$ } from "../app/dom.js";
import { fetchJson, postJson } from "../app/http.js";
import { isDeviceOutOfStorage, storageRecoveryCanRetry } from "./storage-recovery.js";
import { viewActive } from "../app/navigation.js";
import { playbackIntentOwner } from "./playback-intent.js";
import { installTorrentPauseOwner, torrentMediaUrl } from "./torrent-pause-owner.js";
import { remuxMseCacheAllowed } from "../settings/storage-settings.js";
import { remuxPreferenceIntentMatches } from "./remux-preference-intent.js";
import { transcodeQuery, transcodeVideoRoute } from "./player-tracks.js";
import { automaticVideoHdrRisk, renderPlayerVolume, setPlayerVolumePercent } from "./browser-media.js";
import { audioOutputMode } from "./player-menus.js";
import { renderSubtitles, subtitleRenderMemo } from "./subtitle-display.js";
import { refreshSubtitleTimelineFits } from "./subtitle-timing.js";
import { loadMoreEmbeddedSubtitles } from "./embedded-subtitles.js";
import { decodeBase64Bytes, scheduleAudioSync } from "./audio-sync.js";
import { episodeTimelineRanges, refreshEpisodeSkipOptions, renderEpisodeTimelineSegments } from "./episode-skips.js";
import { floatingDesktopPending, floatingDesktopWindow, updateFloatingControls } from "./floating-player.js";
import { playbackLoadRequestId, playLibraryEpisode, watchPendingSelection, currentTorrentRetry, currentWatchRetry, automaticRecoverySources } from "./torrent-playback.js";
import { updateChapterButtons, watchCatalogIdFor } from "../watch/watch-page.js";
import { recordWatchProgress } from "../watch/watched-status.js";
import { autoNextInterval, catalogChapterLists, clearAutoNext, movieArtRecords } from "../watch/episode-navigation.js";
import {
  buildLibrarySeries, currentChapterSources, libraryEntryById, librarySeriesForEntry,
} from "../library/library-data.js";
import { homeTitleIndex } from "../home/home-page.js";

// Browser Document PiP adopts the real video-frame subtree, so its controls
// leave the main document while keeping their original event listeners. Read
// from the live owner frame first and then from the opener for Watch panels.
const $ = selector => frame?.querySelector?.(selector) || app$(selector);
const $$ = selector => {
  const live = frame?.querySelectorAll?.(selector);
  return live?.length ? [...live] : app$$(selector);
};

let playerControlsHideTimer = null;
let playerControlsHideDeadline = null;
let playerControlsHiddenAt = null;
let playerChromePaintDeferred = false;
let playerChromePaintOwner = null;

let indexedSeekReady = null;
let indexedSeekStatusAt = 0;
let indexedSeekStatusPending = false;
let progressiveSeekReady = null;
let progressiveSeekStatusAt = 0;
let progressiveSeekStatusPending = false;
let progressiveIndexStatus = "unknown";
let progressiveWaitingSince = 0;
let progressiveEventStream = null;
let progressiveEventKey = "";
let progressiveRefreshAfterPending = false;
let progressiveSeekController = null;
let progressiveMseLoader = null;
let progressiveSeekOriginalMute = null;
let progressiveContinueController = null;
let progressiveBoundaryAttempt = null;
let progressiveTimelineKey = "";
let progressiveTimelineRangesFingerprint = "";
let progressiveTimelineVersion = 0;
export function closeProgressiveEventStream() {
  progressiveEventStream?.close();
  progressiveEventStream = null;
  progressiveEventKey = "";
  progressiveRefreshAfterPending = false;
}

// Settings takes one ticket before switching an indexed reader to native,
// rechecks it with allowNativeRestart after that URL/frame transition, then
// takes another ticket just before its preference PUT. A failed/late PUT may
// update this ticket's controls only while the second ticket still matches.
// No caller should replay saved pause, seek or audio selections over a newer
// source; the native reader remains valid if the preference write fails.
export function captureRemuxPreferenceIntent() {
  const source = state.currentSource;
  return {
    source,
    sessionId: source?.sessionId ?? null,
    fileIndex: source?.fileIndex ?? null,
    loadGeneration: playbackLoadRequestId,
    context: state.transcodeContext,
    videoSrc: video.src,
    selectedAudioTrack: state.selectedAudioTrack,
    audioIndex: state.transcodeContext?.audioIndex ?? null,
    audioMode: normalizeAudioMode(audioOutputMode),
    paused: video.paused,
    positionSeconds: absolutePlaybackSeconds(),
    selectedTrackId: state.selectedTrackId,
    baseLanguage: state.baseLanguage,
    targetLanguage: state.targetLanguage,
    pendingSeek: state.pendingSeek,
  };
}
export function remuxPreferenceIntentStillCurrent(ticket, options = {}) {
  return remuxPreferenceIntentMatches(ticket, captureRemuxPreferenceIntent(), options);
}
// The early retirement path removes dataset.indexed before the new decoder
// is assigned. The still-attached Range URL is independent evidence: retrying
// the Settings action must not mistake that retired flag for a takeover.
export function cacheDisableNeedsNativeTakeover() {
  const indexedUrl = src => /(?:^|\/)api\/torrents\/[^/?#]+\/files\/\d+\/indexed$/.test(String(src || "").split(/[?#]/, 1)[0]);
  return video.dataset.indexed === "1" || video.dataset.progressive === "1"
    || indexedUrl(video.src) || indexedUrl(video.currentSrc);
}
// Restore the verified indexed reader after a rejected cache-disable PUT only
// while the exact native decoder handoff still owns this source and user intent.
// A newer pause/seek/audio/source change must never be overwritten.
export function restoreIndexedAfterRejectedRemuxPreference(before, after) {
  if (!before?.source || !after?.source || before.source !== after.source
    || !remuxPreferenceIntentStillCurrent(after)
    || video.paused !== after.paused
    || !readyIndexedVideo() || video.dataset.indexed === "1"
    || state.pendingSeek !== after.pendingSeek) return false;
  const at = absolutePlaybackSeconds();
  if (!Number.isFinite(at) || at < 0) return false;
  return openIndexedSeekAt(at, { wasPlaying: !before.paused });
}
function ensureProgressiveEventStream(report, expected, context, source) {
  if (typeof window.EventSource !== "function" || !remuxMseCacheAllowed
    || !/^[a-f0-9]{64}$/i.test(String(report?.identityKey || ""))
    || !["waiting", "building", "partial-ready"].includes(report?.status)) {
    closeProgressiveEventStream(); return;
  }
  const key = `${report.identityKey}:${expected.generation}:${expected.sourceKey}:${expected.audioIndex}:${expected.audioMode}`;
  if (progressiveEventStream && progressiveEventKey === key) return;
  closeProgressiveEventStream();
  const url = `/api/torrents/${encodeURIComponent(context.sessionId)}/files/${context.fileIndex}/progressive/events?audio=${expected.audioIndex}&audioMode=${encodeURIComponent(expected.audioMode)}`;
  const stream = new window.EventSource(url);
  progressiveEventStream = stream;
  progressiveEventKey = key;
  stream.addEventListener("ready", () => {
    const live = progressiveSeekContext();
    if (progressiveEventStream !== stream
      || state.currentSource !== source || state.transcodeContext !== context
      || !live || live.generation !== expected.generation
      || live.audioIndex !== expected.audioIndex || live.audioMode !== expected.audioMode) {
      if (progressiveEventStream === stream) closeProgressiveEventStream();
      return;
    }
    // The SSE message is only an invalidation notification. Always refetch
    // atomically verified status rather than trusting event-supplied intervals.
    progressiveSeekStatusAt = 0;
    if (progressiveSeekStatusPending) progressiveRefreshAfterPending = true;
    else checkProgressiveSeekCache();
  });
}
function progressiveSeekContext() {
  if (!allowPreparedVideo(state.currentSource)) return null;
  const context = state.transcodeContext;
  if (!context?.sessionId || !Number.isInteger(context.fileIndex)
    || !(state.mediaDurationMs > 0) || !state.currentSource) return null;
  return {
    sourceKey: `torrent:${context.sessionId}:${context.fileIndex}`,
    generation: Number(playbackLoadRequestId) || 0,
    audioIndex: Number(context.audioIndex) || 0,
    audioMode: normalizeAudioMode(audioOutputMode),
    durationSeconds: state.mediaDurationMs / 1000,
    mediaToken: state.currentSource,
    mime: progressiveSeekReady?.report?.mime || '',
  };
}
function readyProgressiveWindow(target) {
  if (!remuxMseCacheAllowed) return null;
  const snapshot = currentProgressiveSnapshot(progressiveSeekReady, progressiveSeekContext(), state);
  return snapshot ? findProgressiveReadySegment(snapshot, target) : null;
}
function checkProgressiveSeekCache() {
  // An older still-running server may serve app.js but not this new
  // optional frontend module. Never poll unsupported endpoints or paint ready
  // ranges when the decoder helper could not load.
  if (!progressiveSeekAvailable) return;
  // Server-sent `ready` events invalidate this cache immediately. Keep a much
  // slower safety poll only while that authenticated stream is OPEN; otherwise
  // use the bounded 3s fallback. This avoids stat'ing thousands of completed
  // GOP files on every timer tick for a 58-minute episode.
  const intervalMs = progressiveEventStream?.readyState === 1 ? 30000 : 3000;
  if (!remuxMseCacheAllowed || !state.currentSource || !state.transcodeContext
    || video.dataset.mode !== "transcode" || video.dataset.indexed === "1"
    || progressiveSeekStatusPending || Date.now() - progressiveSeekStatusAt < intervalMs)
    return;
  const context = state.transcodeContext, source = state.currentSource;
  const expected = progressiveSeekContext();
  if (!expected) return;
  const url = `/api/torrents/${encodeURIComponent(context.sessionId)}/files/${context.fileIndex}/progressive/status?audio=${expected.audioIndex}&audioMode=${encodeURIComponent(expected.audioMode)}&generation=${expected.generation}`;
  progressiveSeekStatusAt = Date.now();
  progressiveSeekStatusPending = true;
  void fetchJson(url, { signal: AbortSignal.timeout(4500) }).then(report => {
    const current = progressiveSeekContext();
    if (state.transcodeContext !== context || state.currentSource !== source
      || !current || !remuxMseCacheAllowed || current.generation !== expected.generation
      || current.audioIndex !== expected.audioIndex
      || current.audioMode !== expected.audioMode) return;
    const nextStatus = report?.kind === "indexed-video-segments"
      ? String(report.status || "unavailable") : "unavailable";
    progressiveWaitingSince = nextStatus === "waiting"
      ? (progressiveIndexStatus === "waiting" && progressiveWaitingSince
        ? progressiveWaitingSince : Date.now()) : 0;
    progressiveIndexStatus = nextStatus;
    // An async response is not proof of a new source: bind the response to
    // exactly the selected episode/audio and its load generation.
    const scoped = report && { ...report, mediaToken: source };
    const snapshot = normalizeProgressiveSeekStatus(scoped, current);
    progressiveSeekReady = snapshot
      ? { report: scoped, snapshot, context, source, generation: expected.generation,
        audioIndex: expected.audioIndex, audioMode: expected.audioMode }
      : null;
    const fingerprint = JSON.stringify(snapshot ? progressiveReadyRanges(snapshot) : []);
    if (fingerprint !== progressiveTimelineRangesFingerprint) {
      progressiveTimelineRangesFingerprint = fingerprint;
      progressiveTimelineVersion += 1;
    }
    if (typeof ensureProgressiveEventStream === "function")
      ensureProgressiveEventStream(report,expected,context,source);
    renderProgressiveSeekableRanges();
  }).catch(() => {
    const current = progressiveSeekContext();
    if (state.transcodeContext === context && state.currentSource === source
      && current && remuxMseCacheAllowed && current.generation === expected.generation
      && current.audioIndex === expected.audioIndex && current.audioMode === expected.audioMode)
      progressiveIndexStatus = "unavailable";
  }).finally(() => {
    progressiveSeekStatusPending = false;
    if (progressiveRefreshAfterPending) {
      progressiveRefreshAfterPending = false;
      progressiveSeekStatusAt = 0;
      checkProgressiveSeekCache();
    }
  });
}
function renderProgressiveSeekableRanges() {
  const layer = $("#player-progress-progressive");
  if (!layer) return;
  const expected = progressiveSeekContext();
  // A verified FULL indexed MP4 is seekable across the entire episode. Its
  // authoritative ready overlay already paints the whole bar; don't leave
  // the narrower standalone-GOP safety gaps striped on top of that proof.
  const fullIndexedReady = video.dataset.indexed === "1" || readyIndexedVideo();
  const snapshot = fullIndexedReady ? null : currentProgressiveSnapshot(progressiveSeekReady, expected, state);
  const duration = expected?.durationSeconds || 0;
  // Avoid forcing layout during each timeupdate. ResizeObserver updates the
  // cached size when a phone rotates or the progress bar changes width.
  if (!layer.__lvlWidth || typeof ResizeObserver !== "function") {
    layer.__lvlWidth = layer.getBoundingClientRect?.().width || layer.clientWidth || 600;
    if (typeof ResizeObserver === "function" && !layer.__lvlWidthObserver) {
      layer.__lvlWidthObserver = new ResizeObserver((entries) => {
        const measured = entries[0]?.contentRect?.width;
        if (measured) { layer.__lvlWidth = measured; renderProgressiveSeekableRanges(); }
      });
      layer.__lvlWidthObserver.observe(layer);
    }
  }
  const width = Math.max(1,Math.min(16384,
    Math.ceil(layer.__lvlWidth
      * Math.min(3,window.devicePixelRatio || 1))));
  // The entire disjoint interval map is fingerprinted ONCE per verified
  // status response; ordinary timeupdate repaint checks use only its version.
  // A changed or revoked *interior* island must never remain falsely bright.
  const key = `${progressiveTimelineVersion}:${width}:${duration}:${fullIndexedReady}:`
    + String(progressiveSeekReady?.report?.identityKey || '');
  if (progressiveTimelineKey === key) return;
  progressiveTimelineKey = key;
  // Canvas keeps a 58-minute timeline with ~1,700 individually indexed GOPs
  // from allocating/reflowing thousands of span elements every status update.
  // The paint is intentionally only for independently verified *seekable*
  // positions, never torrent download percentages or unverified gap bytes.
  layer.width = width;
  layer.height = 2;
  const painter = layer.getContext?.('2d');
  if (!painter || !duration) return;
  painter.clearRect(0,0,width,2);
  painter.fillStyle = 'rgba(255,255,255,.4)';
  // Do not copy thousands of disjoint ranges on a timeupdate that didn't repaint.
  const ranges = snapshot ? progressiveReadyRanges(snapshot) : [];
  for (const {start,end} of ranges) {
    if (end <= start) continue;
    painter.fillRect(Math.max(0,start / duration * width),0,
      Math.max(0,(end-start) / duration * width),2);
  }
}
async function extendProgressivePlayback({ force = false } = {}) {
  const loader = progressiveMseLoader, win = loader?.currentWindow;
  const selection = progressiveSeekReady, context = progressiveSeekContext();
  if (progressiveContinueController || !win || video.dataset.progressive !== "1" || state.pendingSeek) return false;
  const snapshot = currentProgressiveSnapshot(selection, context, state);
  if (!snapshot) return false;
  const seconds = Number(video.currentTime);
  if (!force && (!Number.isFinite(seconds) || win.endSeconds - seconds > 1.5))
    return false;
  // Only a specifically verified NEXT GOP from the same source and exact init
  // may be appended; a downloaded hole or different audio/source is never
  // treated as continuous media. Keep the MSE buffer bounded.
  const next = snapshot.segments.find(item => item.id !== win.id
    && item.initHash === win.initHash
    && item.startSeconds >= win.endSeconds - 0.15
    && item.startSeconds <= win.endSeconds + 0.15
    && item.endSeconds > win.endSeconds + 0.1);
  if (!next) return false;
  const controller = new AbortController();
  progressiveContinueController = controller;
  const source = state.currentSource, transcode = state.transcodeContext;
  const loadId = playbackLoadRequestId;
  const current = () => !controller.signal.aborted
    && progressiveMseLoader === loader && video.dataset.progressive === "1"
    && state.currentSource === source && state.transcodeContext === transcode
    && playbackLoadRequestId === loadId && remuxMseCacheAllowed;
  try {
    return await loader.appendNext({segment:next,
      context:{...context,mime:selection.report.mime},
      signal:controller.signal,isCurrent:current});
  } finally {
    if (progressiveContinueController === controller) progressiveContinueController = null;
  }
}
export function progressiveBufferEndAroundCurrent() {
  // MSE may expose fewer buffered frames than the verified GOP metadata end
  // (audio/video timestamp rounding and demux trimming). Recovery must use
  // what the browser can actually play, not a theoretical final timestamp.
  const movieEnd = Number(progressiveMseLoader?.currentWindow?.endSeconds);
  const now = Number(video.currentTime);
  if (!Number.isFinite(movieEnd) || !Number.isFinite(now)) return null;
  try {
    for (let i = 0; i < (video.buffered?.length || 0); i += 1) {
      const start = video.buffered.start(i), end = video.buffered.end(i);
      if (start <= now + 0.1 && end >= now - 0.2) {
        return Math.min(movieEnd, end);
      }
    }
  } catch { /* SourceBuffer might be removed while its video source changes. */ }
  // No actual TimeRange covers the playhead. Metadata's GOP end is NOT
  // evidence that an unbuffered seek can be played from this SourceBuffer.
  return null;
}
export function continueProgressiveOrRecover({ force = false, fromEnded = false } = {}) {
  if (progressiveBoundaryAttempt || video.dataset.progressive !== "1"
    || state.pendingSeek || state.scrubbing || !progressiveMseLoader) return false;
  const at = Number(video.currentTime);
  const end = progressiveBufferEndAroundCurrent() ?? (force || fromEnded ? at : NaN);
  if (!Number.isFinite(end) || !Number.isFinite(at)
    || (!force && end - at > 1.5) || (!fromEnded && video.paused)) return false;
  const source = state.currentSource, transcode = state.transcodeContext;
  const loadId = playbackLoadRequestId, loader = progressiveMseLoader;
  const wasPlaying = fromEnded || playerIsPlaying();
  const attempt = { source, transcode, loadId, loader };
  progressiveBoundaryAttempt = attempt;
  const current = () => progressiveBoundaryAttempt === attempt
    && state.currentSource === source && state.transcodeContext === transcode
    && playbackLoadRequestId === loadId && progressiveMseLoader === loader
    && video.dataset.progressive === "1" && !state.pendingSeek;
  void extendProgressivePlayback({ force: true }).then(continued => {
    if (continued || !current()) return;
    // A delayed section HTTP response may settle after the viewer pressed
    // Pause. The initial `wasPlaying` snapshot is no longer permission to
    // restart playback and produce phantom audio after an intentional pause.
    if (!fromEnded && video.paused) return;
    const endNow = progressiveBufferEndAroundCurrent() ?? (force || fromEnded ? at : NaN);
    const position = Number(video.currentTime);
    if (!Number.isFinite(endNow) || !Number.isFinite(position)
      || (!fromEnded && position < endNow - 0.15)) return;
    const target = Math.max(0, Math.min(position,
      Math.max(0, state.mediaDurationMs / 1000 - 0.05)));
    if (typeof beginQuietSourceSwitch === "function") beginQuietSourceSwitch();
    if (!readyIndexedVideo() || !openIndexedSeekAt(target, { wasPlaying }))
      void restartTranscodeAt(target, { wasPlaying, forceNative: true });
  }).catch(() => {
    if (!current()) return;
    if (!fromEnded && video.paused) return;
    const target = Math.max(0, Number(video.currentTime) || 0);
    if (typeof beginQuietSourceSwitch === "function") beginQuietSourceSwitch();
    if (!readyIndexedVideo() || !openIndexedSeekAt(target, { wasPlaying }))
      void restartTranscodeAt(target, { wasPlaying, forceNative: true });
  }).finally(() => {
    if (progressiveBoundaryAttempt === attempt) progressiveBoundaryAttempt = null;
  });
  return true;
}
function indexedCacheStatusUrl(context = state.transcodeContext) {
  if (!allowPreparedVideo(state.currentSource)) return null;
  if (!context?.sessionId || !Number.isInteger(context.fileIndex)) return null;
  const audioIndex = Number.isInteger(context.audioIndex) ? context.audioIndex : (state.selectedAudioTrack || 0);
  const audioMode = normalizeAudioMode(audioOutputMode);
  // sections=1: playback runs from prepared sections, so the server keeps preparing them.
  const sections = video.dataset.progressive === "1" ? "&sections=1" : "";
  return `/api/torrents/${encodeURIComponent(context.sessionId)}/files/${context.fileIndex}/indexed/status?audio=${audioIndex}&audioMode=${encodeURIComponent(audioMode)}${sections}`;
}
function readyIndexedVideo() {
  if (!allowPreparedVideo(state.currentSource)) return false;
  const cache = indexedSeekReady, context = state.transcodeContext;
  return Boolean(remuxMseCacheAllowed && cache?.url
    && cache.context === context && cache.source === state.currentSource
    && cache.loadId === playbackLoadRequestId
    && cache.audioIndex === context?.audioIndex && cache.audioMode === normalizeAudioMode(audioOutputMode));
}

// A snapshot for the Storage screen. Only the authenticated exact source,
// audio plan and generation can mark cached positions as available.
export function playerFastSeekAvailability() {
  const context = progressiveSeekContext();
  const snapshot = currentProgressiveSnapshot(progressiveSeekReady, context, state);
  const fullIndexed = readyIndexedVideo();
  const exactRange = Boolean(snapshot);
  return {
    fullIndexed,
    exactRange,
    ranges: fullIndexed && context?.durationSeconds
      ? [{ start: 0, end: context.durationSeconds }]
      : exactRange ? progressiveReadyRanges(snapshot) : [],
    sourceMatches: Boolean(state.currentSource && (fullIndexed || exactRange)),
    audioMatches: Boolean(context && (fullIndexed || exactRange)),
    targetSeconds: absolutePlaybackSeconds(),
  };
}
function checkIndexedSeekCache() {
  // The server now atomically arbitrates the encoder slot in favor of
  // independently seekable GOP preparation before admitting the full-MP4
  // builder. Do not suppress ordinary indexed discovery here: paused players
  // may have no further timeupdate to revive a missed full-index request.
  if (!remuxMseCacheAllowed || video.dataset.mode !== "transcode"
    || video.dataset.indexed === "1" || !state.currentSource
    || !state.transcodeContext || indexedSeekStatusPending
    || Date.now() - indexedSeekStatusAt < 10000) return;
  const context = state.transcodeContext, source = state.currentSource;
  const loadId = playbackLoadRequestId;
  const audioIndex = context.audioIndex, audioMode = normalizeAudioMode(audioOutputMode);
  const detourEpoch = settingsWatchEpoch;
  const url = indexedCacheStatusUrl(context);
  if (!url) return;
  indexedSeekStatusAt = Date.now();
  indexedSeekStatusPending = true;
  void fetchJson(url, { signal: AbortSignal.timeout(4500) }).then(report => {
    if (detourEpoch !== settingsWatchEpoch || state.transcodeContext !== context || state.currentSource !== source
      || playbackLoadRequestId !== loadId || !allowPreparedVideo(source)
      || !remuxMseCacheAllowed || context.audioIndex !== audioIndex
      || normalizeAudioMode(audioOutputMode) !== audioMode) return;
    const prefix = `/api/torrents/${encodeURIComponent(context.sessionId)}/files/${context.fileIndex}/indexed?`;
    if (report?.status === "ready" && String(report.url || "").startsWith(prefix))
      indexedSeekReady = { context, source, loadId, audioIndex, audioMode, url: report.url };
    else indexedSeekReady = null;
    // A verified FULL indexed MP4 is more reliable than stitching tiny
    // independently verified progressive GOPs. Switching to it reloads the
    // video, which shows as a short pause with the loader, so do it now only
    // while paused. During playback the switch waits for the next seek or
    // section boundary, where the player changes source anyway.
    if (!settingsWatchDetour && readyIndexedVideo() && video.dataset.mode === "transcode"
      && video.dataset.indexed !== "1" && !state.pendingSeek
      && !(typeof failedCopySeekAdvisory !== "undefined" && failedCopySeekAdvisory)
      && !state.scrubbing && !video.ended && video.paused) {
      const at = absolutePlaybackSeconds();
      if (Number.isFinite(at) && at >= 0 && at < state.mediaDurationMs / 1000) {
        if (typeof beginQuietSourceSwitch === "function") beginQuietSourceSwitch();
        openIndexedSeekAt(at, { wasPlaying: false });
      }
    }
  }).catch(() => {}).finally(() => { indexedSeekStatusPending = false; });
}

// The player reveals the current show's logo gradually. The stage label is
// screen-reader text; titles without artwork use the same minimal progress fill.
export let playerLoadingLibraryId = "";
let playerLoadingArtworkRequest = 0;
let playerLoadingColorProgress = 0;
let playerLoadingArtworkPending = false;
function setPlayerLoadingArtwork(primary, fallback = "") {
  const brand = $("#video-loading-brand");
  const ghost = $("#video-loading-logo-ghost");
  const fill = $("#video-loading-logo-fill");
  if (!brand || !ghost || !fill) return;
  const key = `${primary || ""}\n${fallback || ""}`;
  if (brand.dataset.artworkKey === key) return;
  brand.dataset.artworkKey = key;
  const request = ++playerLoadingArtworkRequest;
  // An artwork request can finish long after the loading estimate jumps ahead.
  // Reveal every newly loaded logo from gray instead of starting fully colored.
  playerLoadingColorProgress = 0;
  drawPlayerLoadingProgress(playerLoadingVisualProgress);
  brand.hidden = true;
  playerLoadingArtworkPending = Boolean(primary);
  ghost.removeAttribute("src");
  fill.removeAttribute("src");
  if (!primary) return;
  const probe = new Image();
  const reveal = () => {
    if (request !== playerLoadingArtworkRequest) return;
    if (!probe.naturalWidth) return;
    playerLoadingArtworkPending = false;
    ghost.src = probe.src;
    fill.src = probe.src;
    brand.hidden = false;
    updatePlayerLoadingAnimation();
  };
  probe.onload = reveal;
  probe.onerror = () => {
    if (request !== playerLoadingArtworkRequest) return;
    if (fallback && probe.src !== fallback) probe.src = fallback;
    else playerLoadingArtworkPending = false;
  };
  probe.src = primary;
}
export function setPlayerLoadingTitle(entry = null, fallbackTitle = "") {
  playerLoadingLibraryId = entry?.id || "";
  // Local files without a verified catalog identity keep the minimal progress line.
  if (typeof document === "undefined") return;
  if (!entry) { setPlayerLoadingArtwork(""); return; }
  const series = librarySeriesForEntry(entry);
  const id = String(entry.catalogId || series?.catalogId || (series && watchCatalogIdFor(series)) || "");
  const raw = id
    ? String([catalogChapterLists.get(id)?.meta, movieArtRecords.get(id)?.meta, titleSeedMeta.get(id), homeTitleIndex.get(id)]
      .map((meta) => meta?.logo).find(Boolean) || "")
    : "";
  const primary = logoUrl({ id, logo: raw });
  setPlayerLoadingArtwork(primary, raw && raw !== primary ? raw : "");
}

// Loading stages arrive in bursts (e.g. 4%, then 68%). Interpolate the
// presentation independently, with a slow bounded advance between updates.
  // The reveal can never reach 100% before playback becomes ready.
let playerLoadingHideTimer = 0;
let playerLoadingVisualProgress = 0;
let playerLoadingVisualFrame = 0;
let playerLoadingVisualTimer = 0;
let playerLoadingVisualTime = 0;
function drawPlayerLoadingProgress(value) {
  const overlay = $("#video-loading");
  overlay?.style.setProperty("--load-fill", `${Number(value.toFixed(2))}%`);
  overlay?.style.setProperty("--logo-fill", `${Number(playerLoadingColorProgress.toFixed(2))}%`);
}
export function stopPlayerLoadingAnimation() {
  if (playerLoadingVisualFrame && typeof window.cancelAnimationFrame === "function")
    window.cancelAnimationFrame(playerLoadingVisualFrame);
  if (playerLoadingVisualTimer) window.clearTimeout(playerLoadingVisualTimer);
  playerLoadingVisualFrame = 0;
  playerLoadingVisualTimer = 0;
  playerLoadingVisualTime = 0;
}
function queuePlayerLoadingAnimation() {
  // A torrent can wait for peers for minutes. Android WebView need not repaint
  // the indeterminate logo at 60 FPS throughout that wait; 20Hz keeps motion
  // visible while reducing style updates and layout competition with decoding.
  if (window.LvlAndroid && typeof window.setTimeout === "function") {
    playerLoadingVisualTimer = window.setTimeout(() => {
      playerLoadingVisualTimer = 0;
      animatePlayerLoadingProgress(performance.now());
    }, 50);
  } else if (typeof window.requestAnimationFrame === "function") {
    playerLoadingVisualFrame = window.requestAnimationFrame(animatePlayerLoadingProgress);
  }
}
function animatePlayerLoadingProgress(time) {
  playerLoadingVisualFrame = 0;
  const overlay = $("#video-loading");
  if (!overlay || overlay.hidden || overlay.classList.contains("is-error")) return;
  const delta = playerLoadingVisualTime ? Math.min(0.08, Math.max(0, (time - playerLoadingVisualTime) / 1000)) : 1 / 60;
  playerLoadingVisualTime = time;
  const reported = state.loadingProgress;
  if (reported >= 100) {
    playerLoadingVisualProgress = Math.min(100, playerLoadingVisualProgress + 225 * delta);
  } else if (playerLoadingVisualProgress < reported) {
    playerLoadingVisualProgress = Math.min(reported, playerLoadingVisualProgress + 17 * delta);
  } else {
    const ceiling = Math.min(94, reported + 22);
    playerLoadingVisualProgress = Math.min(ceiling, playerLoadingVisualProgress + 0.85 * delta);
  }
  // Loading may spend minutes finding peers or preparing a decoder. Keep the
  // logo visibly active instead of freezing its color wipe around 70-92%.
  // The cycle is indeterminate: it does not claim a measured percentage.
  if (!$("#video-loading-brand")?.hidden) {
    playerLoadingColorProgress = reported >= 100
      ? Math.min(100, playerLoadingColorProgress + 48 * delta)
      : (playerLoadingColorProgress + 16 * delta) % 100;
  }
  drawPlayerLoadingProgress(playerLoadingVisualProgress);
  if (playerLoadingVisualProgress < 100 || (reported >= 100 && playerLoadingColorProgress < 100))
    queuePlayerLoadingAnimation();
}
function updatePlayerLoadingAnimation({ reset = false, error = false } = {}) {
  if (reset || error) stopPlayerLoadingAnimation();
  if (reset) { playerLoadingVisualProgress = 0; playerLoadingColorProgress = 0; }
  if (typeof window.requestAnimationFrame !== "function" || window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches) {
    playerLoadingVisualProgress = state.loadingProgress;
    // Reduced-motion mode should show a steady gray logo while loading,
    // not a misleading half-colored pseudo-percentage frozen for minutes.
    playerLoadingColorProgress = state.loadingProgress >= 100 ? 100 : 0;
    drawPlayerLoadingProgress(playerLoadingVisualProgress);
    return;
  }
  if (reset || error) drawPlayerLoadingProgress(playerLoadingVisualProgress);
  if (!error && !playerLoadingVisualFrame && !playerLoadingVisualTimer)
    queuePlayerLoadingAnimation();
}
let storageRecoveryTicket = null;
let sourceRecoveryTicket = null;
function ownsSourceRecovery(ticket) {
  return ticket && sourceRecoveryTicket === ticket && ticket.loadId === playbackLoadRequestId
    && ticket.owner === state.currentSource && viewActive("watch");
}
export function showPlayerSourceRecovery(retry, detail, error = null) {
  // Only bounded telemetry survives here, not the exception or its payload.
  sourceRecoveryTicket = { loadId: playbackLoadRequestId, owner: state.currentSource, retry, busy: false,
    reportCode: error?.code === "metadata_timeout" ? "timeout" : error ? requestCode(error) : "playback-error", routeStatus:error?.status ?? error?.httpStatus };
  setPlayerLoading(100, "Couldn't open this source", detail, { error: true, sourceRecovery: true });
}
export function showPlayerStorageRecovery(retry, { failedOwner = null, requiredFileBytes = null } = {}) {
  const loadId = playbackLoadRequestId;
  const owner = state.currentSource;
  storageRecoveryTicket = { loadId, owner, retry, busy: false,
    failedLease: failedOwner === owner && owner?.kind === "torrent" ? owner.sessionLease : null,
    requiredFileBytes, detached: false };
  setPlayerLoading(100, "Device out of storage", "Clear cached videos, then retry playback.", { error: true, storageRecovery: true });
}
function ownsStorageRecovery(ticket) {
  return ticket && storageRecoveryTicket === ticket && ticket.loadId === playbackLoadRequestId
    && ticket.owner === state.currentSource && viewActive("watch");
}
export function setPlayerLoading(percent, title = "Loading", detail = "", { error = false, storageRecovery = false, sourceRecovery = false } = {}) {
  if (!storageRecovery) storageRecoveryTicket = null;
  if (!sourceRecovery) sourceRecoveryTicket = null;
  if (typeof clearFailedCopySeekAdvisory === "function") clearFailedCopySeekAdvisory();
  if (!error && Date.now() < quietSwitchUntil && $("#video-loading")?.hidden) {
    quietSwitchLoading = [percent, title, detail];
    if (!quietSwitchTimer) quietSwitchTimer = window.setTimeout(() => {
      quietSwitchTimer = 0;
      const args = quietSwitchLoading;
      quietSwitchLoading = null;
      if (args && state.pendingSeek) setPlayerLoading(...args);
    }, Math.max(0, quietSwitchUntil - Date.now()));
    return;
  }
  quietSwitchUntil = 0;
  quietSwitchLoading = null;
  window.clearTimeout(playerLoadingHideTimer);
  playerLoadingHideTimer = 0;
  const previousStage = Number(state.loadingProgress) || 0;
  const value = error ? Math.min(94, Math.max(0, Number(state.loadingProgress) || 0))
    : Math.max(0, Math.min(94, Math.round(Number(percent) || 0)));
  state.loadingProgress = value;
  state.loadingDetail = String(detail || "");
  const overlay = $("#video-loading");
  if (!overlay) return;
  const failed = error || recoveryDisplayPhase === "failed";
  const recovering = recoveryDisplayPhase === "recovering" && !failed;
  // The visual bar deliberately creeps *ahead* of the last reported stage.
  // Comparing a repeated stage against that visual estimate wrongly restarted
  // the logo wipe on every torrent status update, leaving it half-colored
  // throughout long peer/decoder waits. Reset only for an actual stage rewind.
  const reset = overlay.hidden || (!failed && value + 2 < previousStage);
  overlay.hidden = false;
  overlay.classList.toggle("is-error", failed);
  overlay.classList.toggle("is-recovering", recovering);
  const actions = $("#video-loading-actions");
  if (actions) actions.hidden = !failed || (!storageRecovery && !sourceRecovery && !currentRecoveryKey());
  const retryAction = $("#player-retry-source");
  if (retryAction) {
    retryAction.hidden = storageRecovery;
    retryAction.textContent = typeof transcodeStartAttempt !== "undefined"
      && transcodeStartAttempt?.awaitingUserGesture ? "Play" : "Retry";
  }
  const storageAction = $("#player-clear-storage-retry");
  if (storageAction) { storageAction.hidden = !storageRecovery; storageAction.disabled = Boolean(storageRecoveryTicket?.busy); }
  overlay.style.setProperty("--progress", String(value));
  if ($("#video-loading-title")) $("#video-loading-title").textContent = storageRecovery ? title : recovering ? "Restoring playback" : failed && recoveryDisplayPhase === "failed" ? "Playback unavailable" : title;
  const report = $("#player-report-issue");
  if (report) {
    report.hidden = !failed;
    if (failed) {
      // The previous decoder can still exist during source acquisition.
      const acquiring = Boolean(sourceRecovery || storageRecovery);
      const mediaError = acquiring ? undefined : video.error?.code;
      const diagnosis = acquiring ? null : recoveryStallDiagnosis || currentStreamDiagnosis();
      const firstFrameFailure = recoveryDisplayPhase === "failed" && Boolean(recoveryFailureMessage);
      noteProblem({surface:"playback",stage:acquiring || firstFrameFailure ? "startup" : state.pendingSeek ? "seek" : "playback",
        code:storageRecovery ? "storage-limited" : sourceRecovery ? sourceRecoveryTicket?.reportCode : diagnosis?.networkStarvation ? diagnosis.code :
          firstFrameFailure ? "recovery-exhausted" : mediaError===3 ? "decoder-error" : recoveryDisplayPhase === "failed" ? "recovery-exhausted" : "playback-error",
        routeStatus:sourceRecovery ? sourceRecoveryTicket?.routeStatus : undefined, mediaError,
        codec:acquiring ? undefined : state.currentMediaProbe?.video?.codec,
        plan:acquiring ? undefined : video.dataset.mode === "torrent-direct" ? "direct" : video.dataset.mode === "transcode" ? (state.transcodeContext?.copyVideo ? "remux" : "transcode") : undefined,
        retries:acquiring ? undefined : recoveryDisplayEvents.filter(e=>e.label==="Retrying current source").length,
        sourcesTried:acquiring ? undefined : playbackRecovery.attemptedSourceKeys.length,
        switches:acquiring ? undefined : playbackRecovery.sourceSwitches,
        elapsed:!acquiring && recoveryDisplayEvents.length ? durationBucket(Date.now()-recoveryDisplayEvents[0].at) : undefined},
          playbackReportDetails({video,session:remuxMseSession,acquiring}));
    }
  }
  renderRecoveryOverlay();
  updatePlayerLoadingAnimation({ reset, error: failed });
}
// Automatic switches between sources of the same video (the next prepared
// section is missing, or the whole-episode file became ready) usually finish
// within a moment. During one, setPlayerLoading waits QUIET_SWITCH_MS and shows
// the loader only if the switch is still going, so a quick one doesn't flash it.
const QUIET_SWITCH_MS = 900;
let quietSwitchUntil = 0;
let quietSwitchTimer = 0;
let quietSwitchLoading = null;
function beginQuietSourceSwitch() {
  quietSwitchUntil = Date.now() + QUIET_SWITCH_MS;
}

function updateLoadingTransferDetail(payload) {
  const peers = Number(payload?.numPeers) || 0;
  const speed = Number(payload?.downloadSpeed) || 0;
  state.loadingTransferDetail = payload && (peers || speed)
    ? [speed ? `${formatTransferBytes(speed)}/s` : "", peers ? `${peers} peer${peers === 1 ? "" : "s"}` : ""].filter(Boolean).join(", ")
    : "";
}

// A new episode can spend seconds resolving its torrent and codec plan. During
// that gap the old HTMLVideoElement retains its last decoded picture even while
// the branded loader already shows the NEW episode's artwork. Unload it before
// any asynchronous metadata work; release visibility only for the new decoder.
let sourceFrameGate = null;
// The decoder may retain the previous episode's clock during startup.
// Hold the selected resume/seek target until this source has usable media.
let playerTimelineAwaitingFrame = null;
// The UI's last trustworthy elapsed time is not the subtitle cue timestamp:
// during a stalled decoder, a frozen frame can lag currentTime by seconds.
let playerDisplayAnchor = null;
function preserveCurrentFrameForTranscodeSeek() {
  const canvas = typeof document !== "undefined" ? document.getElementById("video-seek-freeze") : null;
  if (!canvas || !canvas.hidden || video.readyState < 2 || !video.videoWidth || !video.videoHeight
    || state.currentSource?.kind !== "torrent") return;
  // A superseded native window may have decoded a keyframe but has never
  // presented the requested target. Do not promote that preroll to a freeze.
  if ((typeof sourceFrameGate !== "undefined" && sourceFrameGate?.retired)
    || (state.pendingSeek?.priming && state.pendingSeek.streamInstalled
      && video.dataset?.mode === "transcode" && !video.src?.startsWith("blob:"))) return;
  try {
    // Phone playback fills a viewport whose shape can be wider (or much
    // taller) than 16:9. Don't letterbox into a fixed 16:9 bitmap and then
    // letterbox that bitmap again with CSS. Keep a small, source-shaped
    // bitmap so its picture and the live <video> use the same contain fit.
    if (document.documentElement?.classList?.contains("phone-player-native")) {
      const ratio = Math.min(1, 640 / video.videoWidth, 360 / video.videoHeight);
      const width = Math.max(1, Math.round(video.videoWidth * ratio));
      const height = Math.max(1, Math.round(video.videoHeight * ratio));
      if (canvas.width !== width) canvas.width = width;
      if (canvas.height !== height) canvas.height = height;
    }
    const drawing = canvas.getContext("2d", { alpha: false });
    if (!drawing) return;
    drawing.fillStyle = "#000";
    drawing.fillRect(0, 0, canvas.width, canvas.height);
    // Preserve contain aspect ratio rather than stretching 4:3/21:9 frames.
    const scale = Math.min(canvas.width / video.videoWidth, canvas.height / video.videoHeight);
    const w = video.videoWidth * scale, h = video.videoHeight * scale;
    drawing.drawImage(video, (canvas.width - w) / 2, (canvas.height - h) / 2, w, h);
    canvas.hidden = false;
  } catch { canvas.hidden = true; } // CORS/protected video: keep original black fallback.
}
function clearTranscodeSeekFrame() {
  const canvas = typeof document !== "undefined" ? document.getElementById("video-seek-freeze") : null;
  if (canvas) canvas.hidden = true;
}
function clearPreviousVideoFrame() {
  clearTranscodeSeekFrame();
  pauseWithReason(video, "source-frame-clear");
  video.style.visibility = "hidden";
  video.removeAttribute("src");
  video.load();
  sourceFrameGate = { src: "", source: null, loadId: null };
}
function expectNewVideoFrame() {
  if (!video.src) return;
  // Re-arm on EVERY decoder URL replacement, including retries and a same-
  // episode MSE -> native fallback after the first loadeddata cleared the
  // original episode-transition gate. Otherwise late errors from the old
  // decoder can be mistaken for the new stream's priming failure.
  video.style.visibility = "hidden";
  frame.classList.add("source-transition");
  sourceFrameGate = { src: video.src, source: state.currentSource, context: state.transcodeContext,
    loadId: playbackLoadRequestId, generation: video.__lvlLoadGeneration };
  return sourceFrameGate;
}
function sourceFrameGateOwnsDecoder(gate) {
  return Boolean(gate?.src && !gate.retired && state.currentSource === gate.source
    && state.transcodeContext === gate.context && playbackLoadRequestId === gate.loadId
    && video.__lvlLoadGeneration === gate.generation && video.src === gate.src
    && video.currentSrc === gate.src);
}
export function isNewSourceFramePending() {
  return Boolean(sourceFrameGate);
}
export function wireSourceFrameGate() {
  video.addEventListener("loadeddata", () => {
    const gate = sourceFrameGate;
    if (!sourceFrameGateOwnsDecoder(gate) || video.readyState < 2 || video.error) return;
    sourceFrameGate = null;
    // For copied keyframe seeks loadeddata can describe the preroll frame,
    // which is still hidden until the *requested* timestamp is presented.
    // Retain the last-picture backdrop through that hidden interval.
    if (!state.pendingSeek?.priming) clearTranscodeSeekFrame();
    video.style.visibility = "";
    frame.classList.remove("source-transition");
    if (!state.pendingSeek) finishPlayerLoading();
  });
}

export function beginSourceTransition() {
  video.__lvlRetireTorrentPause?.();
  closeRemuxMseSession();
  cancelTranscodeStart();
  clearAutoNext();
  // Retire the old torrent's polling owner as soon as navigation starts.
  // A slow discovery request may otherwise continue reporting old bytes and
  // issuing GETs until the new source has accepted a playback URL.
  stopTransferStats();
  // A user-selected new episode is a new incident; recovery-selected sources
  // retain the same bounded history across their asynchronous transition.
  if (typeof cancelDirectReadWait === "function") cancelDirectReadWait();
  if (!recoveryBusy) resetRecoveryDisplay();
  // The episode being left keeps where it stopped.
  if (frame.classList.contains("has-video") && video.src) recordWatchProgress({ force: true });
  frame.classList.add("source-transition");
  clearPreviousVideoFrame();
}

function finishPlayerLoading() {
  const overlay = $("#video-loading");
  if (typeof isNewSourceFramePending === "function" && isNewSourceFramePending()) return;
  frame.classList.remove("source-transition");
  // A late event from the old buffered media must not conceal a recovery/error
  // panel for the newly requested source.
  if (!overlay || overlay.hidden || overlay.classList.contains("is-error") || recoveryDisplayPhase === "recovering") return;
  state.loadingProgress = 100;
  overlay.style.setProperty("--progress", "100");
  updatePlayerLoadingAnimation();
  window.clearTimeout(playerLoadingHideTimer);
  // If playback was ready quickly, let the gray-to-color sweep visibly finish
  // instead of abruptly concealing the loader with only a few colored pixels.
  const quickHide = Boolean(window.LvlAndroid);
  let artworkWaitChecks = 0;
  const hideWhenRevealed = () => {
    if (state.loadingProgress !== 100 || overlay.hidden) { playerLoadingHideTimer = 0; return; }
    const brand = $("#video-loading-brand");
    // Artwork often arrives AFTER the first canplay/playing event. Previously
    // the loader disappeared during that image request and never showed a
    // gray-to-color transition at all. Allow one brief, bounded grace period
    // for the current show's logo, without holding an absent logo indefinitely.
    if (!quickHide && playerLoadingArtworkPending && artworkWaitChecks++ < 12) {
      playerLoadingHideTimer = window.setTimeout(hideWhenRevealed, 100);
      return;
    }
    if (!quickHide && brand && !brand.hidden && playerLoadingColorProgress < 99.5 && playerLoadingVisualFrame) {
      playerLoadingHideTimer = window.setTimeout(hideWhenRevealed, 100);
      return;
    }
    overlay.hidden = true;
    stopPlayerLoadingAnimation();
    playerLoadingHideTimer = 0;
  };
  playerLoadingHideTimer = window.setTimeout(hideWhenRevealed, quickHide ? 120 : 550);
}

// Leave desktop and adopted/PiP surfaces on their existing update policy.
function usesAndroidWatchChrome() {
  return Boolean(window.LvlAndroid && frame.ownerDocument === document
    && document.pictureInPictureElement !== video
    && !frame.classList.contains("is-document-pip")
    && !frame.classList.contains("is-popup-window")
    && !frame.classList.contains("is-popped-out")
    && !frame.closest?.("#view-watch")?.classList.contains("is-floating"));
}

export function clearPlayerControlsHideTimer() {
  if (playerControlsHideTimer !== null) window.clearTimeout(playerControlsHideTimer);
  playerControlsHideTimer = null;
  playerControlsHideDeadline = null;
}

export function usesDesktopPlayerControls() {
  return !window.LvlAndroid && !frame.ownerDocument.defaultView?.matchMedia?.("(hover: none) and (pointer: coarse)")?.matches;
}

const tvPlayerHoldSurfaces = ["#player-speed-menu", "#player-source-menu", "#player-audio-menu", "#player-subtitle-menu", "#responsive-player-more-panel"];
function usesTvWatchChrome() {
  return document.documentElement.classList.contains("lvl-tv") && usesAndroidWatchChrome();
}

function notifyTvWatchChrome(hidden) {
  if (usesTvWatchChrome()) frame.dispatchEvent(new CustomEvent("lvl:tv-watch-chrome-change", { detail: { hidden } }));
}

function playerControlsHeld() {
  const active = frame.ownerDocument.activeElement;
  const focused = $("#compat-controls")?.contains(active);
  // A remote leaves the last target focused even when put down. It's the
  // timer, explicit range editing, and open overlays that own TV chrome.
  if (usesTvWatchChrome()) {
    return video.paused || video.ended || video.seeking || state.scrubbing || Boolean(state.pendingSeek) ||
      Boolean(frame.querySelector("[data-tv-adjusting]")) ||
      tvPlayerHoldSurfaces.some(selector => frame.querySelector(selector)?.hidden === false) ||
      Boolean(frame.querySelector(".video-loading.is-seek-advisory:not([hidden])")) ||
      Boolean(document.querySelector("dialog[open]"));
  }
  // Mouse clicks leave DOM focus on buttons and ranges. Only keyboard-visible
  // focus should pin the desktop chrome; preserve the existing touch policy.
  if (!usesDesktopPlayerControls()) return Boolean(focused);
  if (focused && active?.matches?.(":focus-visible")) return true;
  if (state.scrubbing) return true;
  return ["#player-speed-menu", "#player-source-menu", "#player-audio-menu", "#player-subtitle-menu", "#responsive-player-more-panel"]
    .some(selector => frame.querySelector(selector)?.hidden === false);
}

export function hidePlayerControls() {
  clearPlayerControlsHideTimer();
  if (!frame.classList.contains("has-video")) {
    playerControlsHiddenAt = null;
    return;
  }
  // Keyboard interaction owns the chrome until focus actually leaves it (on
  // desktop: visible keyboard focus, an open menu or a scrub). An opacity-only
  // hide would otherwise leave invisible tabbable buttons.
  if (playerControlsHeld()) return;
  const android = usesAndroidWatchChrome();
  const wasHidden = frame.classList.contains("controls-hidden");
  if (!android || !wasHidden) frame.classList.add("controls-hidden");
  if (!wasHidden && frame.classList.contains("controls-hidden")) notifyTvWatchChrome(true);
  notifyPhonePlayerControlsHidden();
  // A phone menu can synchronously veto the hide. Never defer a visible bar.
  if (!frame.classList.contains("controls-hidden")) {
    playerControlsHiddenAt = null;
    if (playerChromePaintDeferred) updateCompatControls(true);
  } else if (android && !wasHidden) {
    playerControlsHiddenAt = performance.now();
  }
}

function armAndroidControlsHide(delay) {
  const timer = window.setTimeout(() => {
    if (playerControlsHideTimer !== timer) return;
    playerControlsHideTimer = null;
    if (playerControlsHideDeadline === null) return;
    const remaining = playerControlsHideDeadline - performance.now();
    if (remaining > 0) armAndroidControlsHide(Math.max(1, Math.ceil(remaining)));
    else hidePlayerControls();
  }, delay);
  playerControlsHideTimer = timer;
}

export function schedulePlayerControlsHide() {
  if (!frame.classList.contains("has-video") || playerControlsHeld()) {
    clearPlayerControlsHideTimer();
    return;
  }
  if (!usesAndroidWatchChrome()) {
    clearPlayerControlsHideTimer();
    playerControlsHideTimer = window.setTimeout(() => hidePlayerControls(), 3000);
    return;
  }
  // A burst updates one monotonic deadline, not one timeout per pointer event.
  // If a desktop timer is still installed after adoption, retire that timer.
  if (playerControlsHideDeadline === null) clearPlayerControlsHideTimer();
  playerControlsHideDeadline = performance.now() + 3000;
  if (playerControlsHideTimer === null) armAndroidControlsHide(3000);
}

export function revealPlayerControls() {
  if (!frame.classList.contains("has-video")) return;
  const wasHidden = frame.classList.contains("controls-hidden");
  if (!usesAndroidWatchChrome() || wasHidden) frame.classList.remove("controls-hidden");
  if (wasHidden) notifyTvWatchChrome(false);
  playerControlsHiddenAt = null;
  schedulePlayerControlsHide();
  // Pointer and keyboard reveal must refresh in this event, before paint.
  // Do not repeat the full work on every already-visible pointermove.
  if (playerChromePaintDeferred) updateCompatControls(true);
}

export function clearBufferingTimer() {
  if (state.bufferingTimer) window.clearTimeout(state.bufferingTimer);
  state.bufferingTimer = null;
}

let playbackRecovery = createPlaybackRecoveryState();
let recoveryWaitingSince = null;
let recoveryLastMotionAt = 0;
let recoveryLastPosition = -1;
export let recoveryBusy = false;
let recoveryAttemptOwner = null;
// A failed media load can leave paused=true even though the last user action
// was Play. Keep that intent until an actual user pause, so errors after resume
// still reach bounded recovery instead of being dismissed as idle.
let recoveryPlaybackRequested = false;
let recoveryPauseSerial = 0;
// The old decoder is intentionally paused while a recovery-selected Library
// source resolves. Controls must address that source's desired playback, not
// the temporary video.paused value. A newer load ID cannot inherit this token.
let recoveryAlternateIntent = null;
let recoveryWatchTimer = null;
let recoveryDisplayPhase = "";
let recoveryFailureMessage = "";
let directReadWait = null;
let recoveryDisplayEvents = [];
let recoveryDisplayEpisode = "";
let recoveryStallDiagnosis = null;
let streamStatusHealth = null;
let streamStatusAt = 0;
let streamStatusGeneration = 0;
let streamStatusController = null;
let latestTorrentPieceSnapshot = null;
let waitingTorrentSeek = null;
let waitingTorrentSeekNudge = 0;
let waitingTorrentSeekNudging = false;

function currentTorrentSeekPieceStatus(target) {
  const snapshot = latestTorrentPieceSnapshot;
  if (!snapshot || snapshot.source !== state.currentSource || Date.now() - snapshot.at > 10_000) return "unknown";
  const context = state.transcodeContext;
  if (!context || snapshot.sessionId !== context.sessionId || snapshot.fileIndex !== context.fileIndex) return "unknown";
  if (snapshot.verifiedComplete === true) return "verified-complete";
  if (!snapshot.map) return "unknown";
  try {
    return torrentSeekPieceStatus({
      buckets: decodeBase64Bytes(snapshot.map),
      targetSeconds: target,
      durationSeconds: Number(state.mediaDurationMs) / 1000 || snapshot.durationSeconds,
      verifiedComplete: false,
    });
  } catch { return "unknown"; }
}

// A missing torrent position can be prioritized by rechecking its copy start;
// the verified probe response, not the approximate downloaded-piece bitmap,
// decides when an unusually slow read can resume.
async function nudgeWaitingTorrentSeek() {
  const waiting = waitingTorrentSeek;
  if (!waiting?.context?.sessionId || waitingTorrentSeekNudging) return;
  const target = Math.max(0, Number(waiting.target) || 0);
  if (!target) return;
  waitingTorrentSeekNudging = true;
  try {
    const result = await fetchJson(`/api/torrents/${encodeURIComponent(waiting.context.sessionId)}/files/${waiting.context.fileIndex}/transcode-start?start=${target.toFixed(3)}&video=copy`,
      { signal: AbortSignal.timeout(20_000) });
    if (waitingTorrentSeek !== waiting || result?.verified !== true) return;
    if (state.currentSource !== waiting.source || state.transcodeContext !== waiting.context) return;
    reopenWaitingTorrentSeek(waiting);
  } catch { /* The torrent can still be downloading; retry on the next nudge. */ }
  finally { waitingTorrentSeekNudging = false; }
}

function clearWaitingTorrentSeek() {
  waitingTorrentSeek = null;
  if (waitingTorrentSeekNudge) clearInterval(waitingTorrentSeekNudge);
  waitingTorrentSeekNudge = 0;
}

// Only a verified old HEVC MSE owner reaching a missing-piece copy-origin
// preflight failure can request a fresh MSE recovery. Native MediaError and
// deliberately forced-native callers retain their existing one-way route.
function reopenWaitingTorrentSeek(waiting) {
  if (waitingTorrentSeek !== waiting || state.currentSource !== waiting.source
    || state.transcodeContext !== waiting.context) return;
  const ticket = waiting.hevcMseRecovery;
  let forceNative = true;
  if (ticket) {
    // A stale wait must not reopen a newer decoder or override later intent.
    if (playbackLoadRequestId !== ticket.loadId || video.__lvlLoadGeneration !== ticket.generation
      || video.src !== ticket.src || waiting.context.audioIndex !== ticket.audioIndex
      || state.selectedAudioTrack !== ticket.selectedAudio
      || normalizeAudioMode(audioOutputMode) !== ticket.audioMode
      || recoveryPauseSerial !== ticket.pauseSerial || state.pendingSeek || !video.paused) {
      clearWaitingTorrentSeek();
      return;
    }
    forceNative = !(!video.error && sourceQualityAdmitted(waiting.source)
      && remuxMseCacheAllowed
      && !(rejectedOriginalHevcMseOwner?.source === waiting.source
        && rejectedOriginalHevcMseOwner?.loadId === ticket.loadId)
      && canUseExperimentalOriginalHevcMse({
        video, media: state.currentMediaProbe, context: waiting.context,
        android: Boolean(window.LvlAndroid ||
          /\bLVL-Android\//.test(window.navigator?.userAgent || "")),
        optIn: window.__LVL_EXPERIMENTAL_ORIGINAL_HEVC_MSE !== false,
      }));
  }
  clearWaitingTorrentSeek();
  // One fresh ordinary attempt; do NOT bypass its copy-origin preflight or
  // mark it explicitSeek. A failed retry must not inherit this wait ticket.
  void openTranscodeAt(waiting.target, { wasPlaying: waiting.wasPlaying, forceNative });
}

function waitForMissingTorrentSeek(target, wasPlaying, { slowSeek = false, preserveHevcMse = false } = {}) {
  // MediaError4 does not prove an HEVC decode failure: a missing BitTorrent
  // piece may make FFmpeg finish without a usable fMP4 atom after HTTP 200.
  // Do not repeatedly start a converter while the byte-range is still absent.
  const pieceStatus = currentTorrentSeekPieceStatus(target);
  const noConversion = !serverCanConvertVideo();
  const waitAnyway = noConversion && Number(target) > 0 && (pieceStatus === "unknown" || slowSeek);
  if (pieceStatus !== "missing" && !waitAnyway) return false;
  const source = state.currentSource;
  const context = state.transcodeContext;
  if (!source?.sessionId || !context) return false;
  cancelTranscodeStart();
  pauseWithReason(video, "torrent-seek-wait");
  const hevcMseRecovery = preserveHevcMse && pieceStatus === "missing" && !video.error
    ? { loadId: playbackLoadRequestId, generation: video.__lvlLoadGeneration,
      src: video.src, audioIndex: context.audioIndex, selectedAudio: state.selectedAudioTrack,
      audioMode: normalizeAudioMode(audioOutputMode), pauseSerial: recoveryPauseSerial }
    : null;
  waitingTorrentSeek = { source, context, target, wasPlaying, nudgeOnly: slowSeek };
  if (hevcMseRecovery) waitingTorrentSeek.hevcMseRecovery = hevcMseRecovery;
  if (waitingTorrentSeekNudge) clearInterval(waitingTorrentSeekNudge);
  void nudgeWaitingTorrentSeek();
  waitingTorrentSeekNudge = setInterval(() => { void nudgeWaitingTorrentSeek(); }, 8000);
  const dataHere = pieceStatus === "likely-ready" || pieceStatus === "verified-complete";
  setPlayerLoading(90, dataHere ? "Loading this part of the video" : "Waiting for torrent data");
  return true;
}

function resumeWaitingTorrentSeek(payload, source) {
  const waiting = waitingTorrentSeek;
  if (!waiting) return;
  if (state.currentSource !== waiting.source || source !== waiting.source
    || state.transcodeContext !== waiting.context) {
    clearWaitingTorrentSeek();
    return;
  }
  if (waiting.nudgeOnly) return;
  // A verified complete file is safe immediately. Otherwise, the approximate
  // bucket must include the target AND its preceding possible keyframe window.
  if (currentTorrentSeekPieceStatus(waiting.target) === "missing") return;
  if (currentTorrentSeekPieceStatus(waiting.target) === "unknown") return;
  reopenWaitingTorrentSeek(waiting);
}

function invalidateStreamStatus() {
  streamStatusGeneration += 1;
  streamStatusController?.abort();
  streamStatusController = null;
  streamStatusHealth = null;
  streamStatusAt = 0;
  if (typeof transcodeStartAttempt !== "undefined" && transcodeStartAttempt?.startupAvailability)
    updateStartupProbeAvailability(transcodeStartAttempt);
}

function clearStreamStatusLabel() {
  const node = $("#media-status");
  if (node && recoveryStallDiagnosis?.message === node.textContent) node.textContent = "READY";
}

function currentStreamDiagnosis() {
  if (!currentRecoveryKey() || !streamStatusHealth || Date.now() - streamStatusAt > 4_500) return null;
  const recovering = recoveryDisplayPhase === "recovering";
  return classifyPlaybackStreamStatus(streamStatusHealth, {
    stalled: (recovering || recoveryWaitingSince !== null) && (recovering || video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA),
    paused: video.paused && !(recovering && recoveryPlaybackRequested),
    seeking: Boolean(state.pendingSeek || video.seeking),
    ended: Boolean(video.ended),
  });
}

function currentStartupProbeAttempt() {
  if (typeof transcodeStartAttempt === "undefined" || !transcodeStartAttempt?.startupProbeAvailabilityEnabled) return null;
  const attempt = transcodeStartAttempt;
  return ownsStartupProbeAvailability(attempt, {
    source: state.currentSource, context: state.transcodeContext, loadId: playbackLoadRequestId,
    serial: transcodeStartSerial, pending: state.pendingSeek, src: video.src,
    currentSrc: video.currentSrc, readyState: video.readyState, media: state.currentMediaProbe,
    mode: video.dataset.mode,
  }) ? attempt : null;
}

function currentStartupProbeMessage() {
  return startupProbeAvailabilityText(currentStartupProbeAttempt(), Date.now());
}

function updateStartupProbeAvailability(attempt, observation = null) {
  if (!attempt) return;
  const previous = attempt.startupAvailability;
  attempt.startupAvailability = observation;
  if ((previous?.message || observation?.message) && !$("#video-loading")?.hidden)
    renderRecoveryOverlay();
}

function cancelDirectReadWait() {
  if (!directReadWait) return;
  window.clearTimeout(directReadWait.timer);
  directReadWait = null;
}

function recoveryRetryCount() {
  return recoveryDisplayEvents.filter(event => event.label === "Retrying current source").length;
}

export function resetRecoveryDisplay() {
  cancelDirectReadWait();
  recoveryFailureMessage = "";
  storageRecoveryTicket = null;
  recoveryDisplayPhase = "";
  recoveryDisplayEvents = [];
  recoveryDisplayEpisode = "";
  recoveryStallDiagnosis = null;
  $("#video-recovery-details")?.removeAttribute("open");
}

function recordRecoveryDisplay(type, reason = "") {
  if (!recoveryDisplayEpisode) recoveryDisplayEpisode = recoveryEpisodeCode(state.currentSource?.sourceTag || watchPendingSelection?.episode?.code);
  const plan = video.dataset.mode === "torrent-direct" ? "direct"
    : video.dataset.mode === "transcode" ? (state.transcodeContext?.copyVideo ? "remux" : "transcode") : "other";
  const attempt = type === "retry" ? recoveryRetryCount() + 1
    : type === "switch" ? playbackRecovery.sourceSwitches : 0;
  recoveryDisplayEvents = addRecoveryEvent(recoveryDisplayEvents, {
    type, reason, plan, attempt, seconds: absolutePlaybackSeconds(),
  });
}

function renderRecoveryOverlay() {
  // During retries show only the regular LVL loading artwork, not a diagnostic
  // log. Preserve the bounded history for an actionable final failure.
  const shown = recoveryDisplayPhase === "failed";
  const diagnosis = recoveryStallDiagnosis || currentStreamDiagnosis();
  const message = $("#video-recovery-message");
  const meta = $("#video-recovery-meta");
  const details = $("#video-recovery-details");
  if (message) {
    const terminalDetail = recoveryDisplayPhase !== "failed" && $("#video-loading")?.classList.contains("is-error")
      ? String(state.loadingDetail || "").slice(0, 240) : "";
    const startupMessage = !shown && !$("#video-loading")?.classList.contains("is-error")
      ? currentStartupProbeMessage() : "";
    const storageDetail = storageRecoveryTicket ? String(state.loadingDetail || "").slice(0, 240) : "";
    message.hidden = !storageDetail && !shown && !(recoveryDisplayPhase === "recovering" && diagnosis) && !terminalDetail && !startupMessage;
    message.textContent = storageDetail || (shown
      ? recoveryFailureMessage || (diagnosis?.networkStarvation ? "Torrent data did not become available. Retry or choose another source." : diagnosis?.message)
        || "Playback stopped. Retry or choose another source."
      : terminalDetail || diagnosis?.message || startupMessage || "");
  }
  if (meta) {
    meta.hidden = !shown;
    const latestRetry = [...recoveryDisplayEvents].reverse().find((event) => event.label === "Retrying current source")?.attempt || 0;
    const retries = recoveryRetryCount();
    const count = recoveryDisplayPhase === "failed"
      ? `${playbackRecovery.attemptedSourceKeys.length} source${playbackRecovery.attemptedSourceKeys.length === 1 ? "" : "s"} attempted, ${retries} ${retries === 1 ? "retry" : "retries"}`
      : playbackRecovery.pendingSourceKey ? `Source switch ${playbackRecovery.sourceSwitches}`
        : `Retry ${Math.max(playbackRecovery.retryCount, latestRetry)}`;
    meta.textContent = `${recoveryDisplayEpisode || "Current video"} - ${formatTime(absolutePlaybackSeconds() * 1000)} - ${count}`;
  }
  if (details) {
    details.hidden = recoveryDisplayPhase !== "failed" || !recoveryDisplayEvents.length;
    if (!details.hidden) {
      const events = $("#video-recovery-events");
      if (events) {
        // Only predetermined labels and enum-derived reasons are logged.
        events.replaceChildren(...recoveryDisplayEvents.map((entry) => {
          const row = document.createElement("div");
          const time = new Date(entry.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
          row.textContent = `${time} - ${entry.label} - ${entry.plan}${entry.reason ? ` - ${entry.reason}` : ""}${entry.attempt ? ` - Attempt ${entry.attempt}` : ""}${entry.label === "Playback restored" ? ` - ${formatTime(entry.seconds * 1000)}` : ""}`;
          return row;
        }));
      }
    }
  }
}

function currentRecoveryKey() {
  const source = state.currentSource;
  return source?.kind === "torrent" ? playbackRecoverySourceKey(source.libraryId, source.fileIndex) : "";
}

// A new source starts its own recovery history (sourceGeneration: the load it belongs to).
export function changeRecoverySource(sourceGeneration) {
  if (typeof cancelDirectReadWait === "function") cancelDirectReadWait();
  playbackRecovery = changePlaybackRecoverySource(playbackRecovery, currentRecoveryKey(), { sourceGeneration });
  recoveryLastPosition = -1;
  recoveryLastMotionAt = Date.now();
  recoveryMotionAnchorRequired = true;
}

// Called only after the exact adopted Watch owner has survived navigation.
// Retire asynchronous attempts and establish a fresh frame-motion anchor
// without restoring the retry/switch budget or authorizing hidden playback.
export function rebindRecoveryAfterNavigation(previousGeneration, nextGeneration) {
  if (nextGeneration !== playbackLoadRequestId) return;
  const rebound = rebindPlaybackRecoveryGeneration(playbackRecovery, currentRecoveryKey(),
    previousGeneration, nextGeneration);
  if (rebound === playbackRecovery) return;
  playbackRecovery = rebound;
  if (typeof cancelDirectReadWait === "function") cancelDirectReadWait();
  recoveryAttemptOwner = null;
  recoveryBusy = false;
  recoveryAlternateIntent = null;
  recoveryPlaybackRequested = false;
  recoveryPauseSerial += 1;
  recoveryWaitingSince = null;
  recoveryLastPosition = -1;
  recoveryLastMotionAt = Date.now();
  recoveryMotionAnchorRequired = true;
}

export function markPlaybackMotion() {
  const sourceKey = currentRecoveryKey();
  if (!sourceKey || state.pendingSeek || video.seeking || video.paused === true
    || playbackRecovery.sourceKey && playbackRecovery.sourceKey !== sourceKey
    || playbackRecovery.sourceGeneration != null
      && playbackRecovery.sourceGeneration !== playbackLoadRequestId) return;
  const now = Date.now();
  if (!recoveryPictureVisible(now)) return;
  const mediaClock = absolutePlaybackSeconds();
  // After buffering the audio/media clock can advance while the decoder keeps
  // presenting the same picture. Those clock-only updates must not disarm the
  // frozen-frame watchdog or replenish the bounded recovery retry budget.
  // The raw rVFC clock is tied to this source, unlike the cue display clock
  // which intentionally falls back to currentTime when video frames are late.
  const hasFrameClock = typeof video.requestVideoFrameCallback === "function";
  const presented = hasFrameClock ? presentedSubtitleSeconds() : null;
  if (hasFrameClock && (!Number.isFinite(presented) || Math.abs(presented - mediaClock) > 0.75)) {
    // Keep one uncredited baseline so the first subsequent real forward frame
    // can close Recovery; the baseline alone earns no motion or retry reset.
    if (recoveryLastPosition < 0 && Number.isFinite(mediaClock)) recoveryLastPosition = mediaClock;
    return;
  }
  const position = hasFrameClock ? presented : mediaClock;
  const previous = recoveryLastPosition;
  const movedBack = previous >= 0 && position < previous - 0.25;
  const movedForward = previous >= 0 && position >= previous + 0.3;
  if (movedForward || movedBack || previous < 0) {
    // A first decoded frame after a long observation gap is a new anchor, not
    // five seconds of continuous playback. Use the existing five-second policy
    // for that break; a backward/large seek also starts at its proven frame.
    const observationGap = previous >= 0 && now - recoveryLastMotionAt >= 5_000;
    const clockJump = movedForward && position - previous > 15;
    const reanchor = recoveryMotionAnchorRequired || previous < 0 || observationGap
      || movedBack || clockJump;
    const advanced = movedForward && !observationGap && !movedBack && !clockJump;
    recoveryMotionAnchorRequired = false;
    recoveryLastPosition = position;
    recoveryLastMotionAt = now;
    recoveryWaitingSince = null;
    playbackRecovery = recordPlaybackProgress(playbackRecovery, {
      sourceKey: currentRecoveryKey(), currentTimeSeconds: position,
      sourceGeneration: playbackLoadRequestId,
      reanchor,
    });
    if (advanced && recoveryDisplayPhase === "recovering" && !recoveryBusy) {
      recordRecoveryDisplay("restored");
      recoveryDisplayPhase = "";
      recoveryStallDiagnosis = null;
      renderRecoveryOverlay();
      finishPlayerLoading();
    }
  }
}

// Private observation state belongs to the active source's decoded timeline;
// a visible frame after a hidden interval or seek must establish a new anchor.
let recoveryFrameVisibilitySuspended = false;
let recoveryMotionAnchorRequired = false;
function recoveryPictureVisible(now = Date.now()) {
  // Hidden Chromium tabs can play audio while suppressing video callbacks.
  // Native and document PiP remain rendered when the parent document is hidden.
  const visible = document.hidden !== true || document.pictureInPictureElement === video
    || Boolean(window.documentPictureInPicture?.window);
  if (!visible) { recoveryFrameVisibilitySuspended = true; return false; }
  if (recoveryFrameVisibilitySuspended) {
    recoveryFrameVisibilitySuspended = false;
    recoveryLastMotionAt = now;
    recoveryLastPosition = -1;
    recoveryMotionAnchorRequired = true;
  }
  return true;
}

function beginRecoveryWatch() {
  recoveryWaitingSince = Date.now();
  recoveryLastMotionAt = Date.now();
  recoveryLastPosition = -1;
  if (typeof recoveryMotionAnchorRequired !== "undefined") recoveryMotionAnchorRequired = true;
  if (recoveryWatchTimer !== null) return;
  recoveryWatchTimer = window.setInterval(() => {
    // PiP remains the active viewing surface after navigating to Library or
    // Title. Hidden Watch without PiP must stay idle, but PiP still needs the
    // same bounded torrent-stall recovery as the full player.
    if (!currentRecoveryKey() || !frame.classList.contains("has-video")
      || (!viewActive("watch") && !$("#view-watch")?.classList.contains("is-floating")
        && document.pictureInPictureElement !== video && !window.documentPictureInPicture?.window)
      || recoveryBusy || state.pendingSeek || video.seeking || video.ended || video.paused) return;
    const now = Date.now();
    // Keep the watchdog's readyState-based buffering test independent of the
    // picture visibility check, including before frame observation starts.
    const hiddenPicture = typeof recoveryPictureVisible === "function"
      ? !recoveryPictureVisible(now)
      : document.hidden === true && document.pictureInPictureElement !== video
        && !window.documentPictureInPicture?.window;
    const stalled = isPlaybackStallExpired({
      waitingSinceMs: recoveryWaitingSince, nowMs: now,
      paused: video.paused,
      seeking: Boolean(state.pendingSeek || video.seeking),
      ended: video.ended,
      readyState: video.readyState,
    });
    const frozen = !hiddenPicture && !video.paused && recoveryLastMotionAt && now - recoveryLastMotionAt >= 16_000
      && (!state.mediaDurationMs || absolutePlaybackSeconds() < state.mediaDurationMs / 1000 - 3);
    if ((stalled || frozen) && waitOutTorrentBuffering(now)) return;
    if (stalled || frozen) void recoverPlayback("stall");
  }, 2000);
}

// On devices without a video encoder, repeatedly reconnecting a torrent that
// is still buffering loses useful downloaded data. Give a progressing buffer
// time to catch up while keeping a bounded timeout when growth stops.
const TORRENT_BUFFERING_IDLE_MS = 20_000;
const LOADED_VIDEO_STALL_MS = 60_000;
let torrentBufferingMark = null;
function waitOutTorrentBuffering(now = Date.now()) {
  if (!state.currentSource?.sessionId || video.error) return false;
  // An observed active missing range is a live read, not a failed source.
  // Keep the decoder and reader alive until data arrives or the user leaves.
  // Missing/stale observations do not disable ordinary bounded recovery.
  const diagnosis = currentStreamDiagnosis();
  if (diagnosis?.networkStarvation) {
    const overlay = $("#video-loading");
    if (overlay?.hidden || overlay?.classList.contains("is-error")
      || (recoveryDisplayPhase !== "recovering" && $("#video-loading-title")?.textContent !== diagnosis.message))
      setPlayerLoading(Math.max(86, state.loadingProgress), diagnosis.message);
    return true;
  }
  if (serverCanConvertVideo()) return false;
  let bufferedEnd = 0;
  try { bufferedEnd = video.buffered?.length ? video.buffered.end(video.buffered.length - 1) : 0; } catch {}
  const mark = torrentBufferingMark;
  if (!mark || mark.src !== video.currentSrc || mark.at < recoveryLastMotionAt
    || bufferedEnd > mark.bufferedEnd + 0.25 || bufferedEnd < mark.bufferedEnd - 1) {
    torrentBufferingMark = { src: video.currentSrc, bufferedEnd, at: now };
    return true;
  }
  const loadedAhead = bufferedEnd - (Number(video.currentTime) || 0);
  return now - mark.at < (loadedAhead >= 5 ? LOADED_VIDEO_STALL_MS : TORRENT_BUFFERING_IDLE_MS);
}

export function stopRecoveryWatch() {
  if (typeof cancelDirectReadWait === "function") cancelDirectReadWait();
  if (recoveryWatchTimer !== null) window.clearInterval(recoveryWatchTimer);
  recoveryWatchTimer = null;
  recoveryWaitingSince = null;
}

async function forceCompatibilityTranscode() {
  const source = state.currentSource;
  const loadId = playbackLoadRequestId;
  if (!allowCompatibilityFallback(source) || !sourceQualityAdmitted(source) || watchPendingSelection) return false;
  if (!source?.sessionId || source.fileIndex === null || source.fileIndex === undefined) return false;
  const at = absolutePlaybackSeconds();
  const baseUrl = `/api/torrents/${encodeURIComponent(source.sessionId)}/files/${source.fileIndex}/transcode`;
  const proposed = { baseUrl, sessionId: source.sessionId, fileIndex: source.fileIndex, audioIndex: state.selectedAudioTrack || 0, forceH264: true };
  if (!transcodeVideoRoute({ qualityIntent: sourceVideoQuality(source), media: state.currentMediaProbe,
    context: proposed, canConvert: serverCanConvertVideo(), canPlayType: mime => video.canPlayType(mime) }).allowed) return false;
  state.transcodeContext = proposed;
  setPlayerLoading(15, "Recovering video", "Switching to compatible playback");
  const context = state.transcodeContext;
  const opened = await openTranscodeAt(at, { wasPlaying: true });
  if (!opened || state.currentSource !== source || playbackLoadRequestId !== loadId
    || state.transcodeContext !== context) return false;
  beginRecoveryWatch();
  return true;
}

// Read-only provenance for optional benchmark capture. Record the actual
// assignment boundary, not a later loadedmetadata/currentSrc timestamp.
// No route decision, playback action, asynchronous listener or secret token.
function directAssignmentBoundary(src, mode, generation) {
  try {
    const source = state.currentSource;
    if (mode !== "torrent-direct" || source?.kind !== "torrent" || source.videoQualityIntent !== "auto"
      || source.videoQualityAdmitted !== true || state.transcodeContext !== null
      || !/^[a-f0-9]{40}$/.test(source.infoHash || "") || !/^[a-f0-9-]{36}$/i.test(source.sessionId || "")
      || !Number.isSafeInteger(source.fileIndex) || source.fileIndex < 0
      || !Number.isSafeInteger(generation) || generation !== video.__lvlLoadGeneration
      || !Number.isSafeInteger(playbackLoadRequestId) || playbackLoadRequestId < 0
      || !Number.isSafeInteger(state.selectedAudioTrack) || state.selectedAudioTrack < 0
      || video.__lvlSourceOwner !== `torrent:${source.infoHash}:${source.fileIndex}`) return null;
    const expected = `/api/torrents/${encodeURIComponent(source.sessionId)}/files/${source.fileIndex}/stream`;
    const mediaOwnerBound = typeof source.mediaOwner === "string"
      && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(source.mediaOwner)
      && src === `${expected}?mediaOwner=${source.mediaOwner}`;
    if ((!mediaOwnerBound && (src !== expected || source.mediaOwner != null)) || typeof performance === "undefined" || !Number.isFinite(performance.timeOrigin) || performance.timeOrigin <= 0) return null;
    const assignedAt = performance.now();
    if (!Number.isFinite(assignedAt) || assignedAt < 0) return null;
    return Object.freeze({ assignedAt, timeOrigin: performance.timeOrigin, generation,
      loadId: playbackLoadRequestId, session: source.sessionId, infoHash: source.infoHash,
      fileIndex: source.fileIndex, audioIndex: state.selectedAudioTrack, sourceOwner: video.__lvlSourceOwner,
      ...(mediaOwnerBound ? { mediaOwnerBound: true } : {}) });
  } catch { return null; } // Diagnostics must never prevent ordinary playback.
}

function reloadDirectTorrentAt(seconds) {
  const source = state.currentSource, loadId = playbackLoadRequestId;
  if (!source?.sessionId || !sourceQualityAdmitted(source) || watchPendingSelection
    || video.dataset.mode !== "torrent-direct") return false;
  const target = Math.max(0, Number(seconds) || 0);
  const fileIndex = source.fileIndex;
  const routeUrl = sourceVideoQuality(source)==="original"
    ? originalDirectStreamUrl(source,source.originalDirectAdmission)
    : `/api/torrents/${encodeURIComponent(source.sessionId)}/files/${source.fileIndex}/stream`;
  const baseUrl = torrentMediaUrl(source, routeUrl);
  if (!baseUrl) return false;
  invalidateSubtitleFrameClock();
  if (typeof invalidateStreamStatus === "function") invalidateStreamStatus();
  video.__lvlRetireTorrentPause?.();
  const loadGeneration = (Number(video.__lvlLoadGeneration) || 0) + 1;
  video.__lvlLoadGeneration = loadGeneration;
  setPlayerLoading(18, "Reconnecting video", formatTime(target * 1000));
  if (video.__lvlResumeMetadataHandler)
    video.removeEventListener("loadedmetadata", video.__lvlResumeMetadataHandler);
  video.__lvlResumeMetadataHandler = null;
  const directBoundary = typeof directAssignmentBoundary === "function"
    ? directAssignmentBoundary(baseUrl, "torrent-direct", loadGeneration) : null;
  const assignedAt = globalThis.performance?.now?.();
  video.src = baseUrl;
  video.__lvlDirectAssignment = directBoundary;
  video.__lvlCaptureTorrentPauseAttachment?.();
  const directGate = expectNewVideoFrame();
  if (directGate) directGate.assignedAt = assignedAt;
  const expectedSrc = video.src;
  const ownsDirect = () => video.__lvlLoadGeneration === loadGeneration
    && state.currentSource === source && playbackLoadRequestId === loadId
    && state.currentSource?.fileIndex === fileIndex && sourceQualityAdmitted(source)
    && !watchPendingSelection && video.dataset.mode === "torrent-direct" && video.src === expectedSrc;
  if (target > 0) {
    const handleResumeMetadata = () => {
      const retire = () => {
        video.removeEventListener("loadedmetadata", handleResumeMetadata);
        if (video.__lvlResumeMetadataHandler === handleResumeMetadata) video.__lvlResumeMetadataHandler = null;
      };
      if (!ownsDirect()) { retire(); return; }
      // An outgoing decoder event must not consume the new resume listener.
      if (video.currentSrc !== expectedSrc) return;
      retire();
      try { video.currentTime = target; } catch {}
    };
    video.__lvlResumeMetadataHandler = handleResumeMetadata;
    video.addEventListener("loadedmetadata", handleResumeMetadata);
  }
  video.load();
  void video.play().catch(() => {
    // A rejected playback promise can leave the element paused without a
    // `waiting`/`error` event. The stall watchdog ignores paused elements, so
    // forward this failure to the existing bounded recovery controller.
    if (ownsDirect() && !state.pendingSeek && recoveryPlaybackRequested)
      void recoverPlayback("error");
  });
  beginRecoveryWatch();
  return true;
}

export async function recoverPlayback(reason = "error") {
  if (ownsStorageRecovery(storageRecoveryTicket) || !sourceQualityAdmitted(state.currentSource) || watchPendingSelection) return;
  const recoverySource = state.currentSource, recoveryLoadId = playbackLoadRequestId;
  // The same Library/file key can be selected again with a different quality
  // intent. An old retry must never become recovery for that new load.
  const ownsRetryLoad = () => state.currentSource === recoverySource
    && playbackLoadRequestId === recoveryLoadId && !watchPendingSelection;
  if (recoveryBusy || !currentRecoveryKey() || (video.ended && reason !== "early-eof") || state.pendingSeek) return;
  if (video.paused && state.loadingProgress >= 100 && !recoveryPlaybackRequested && reason !== "early-eof") return;
  // Media events can arrive after Home cancelled an unfinished load. Recovery
  // must not silently restart audio when there is no playback surface.
  const hasSurface = () => viewActive("watch") || $("#view-watch")?.classList.contains("is-floating")
    || floatingDesktopWindow || floatingDesktopPending
    || document.pictureInPictureElement === video || window.documentPictureInPicture?.window;
  if (!hasSurface()) return;
  const gate = typeof sourceFrameGate !== "undefined" && sourceFrameGate;
  if (typeof directReadWait !== "undefined" && directReadWait) {
    if (directReadWait.gate === gate) return; // Error event and play rejection for the same read.
    cancelDirectReadWait();
  }
  let startupRead;
  if (reason === "error" && video.dataset.mode === "torrent-direct" && [3, 4].includes(video.error?.code)
    && gate && sourceFrameGateOwnsDecoder(gate) && playbackRecovery.lastProgressSeconds == null) {
    try { startupRead = directStartupReadEvidence(performance.getEntriesByName(video.src, "resource"), video.src, gate.assignedAt, video.error.message); }
    catch { startupRead = "unknown"; } // Some WebViews do not expose resource timing.
  }
  const key = currentRecoveryKey();
  const alternatives = automaticRecoverySources(recoverySource, currentChapterSources()).map(({ entry, episode }) => ({
    key: playbackRecoverySourceKey(entry.id, episode.fileIndex), entry, episode,
  }));
  const next = requestPlaybackRecovery(playbackRecovery, {
    sourceKey: key, alternateSourceKeys: alternatives.map((item) => item.key), reason, startupRead,
    sourceGeneration: playbackLoadRequestId,
  });
  const action = next.action;
  if (!action.startupRead) playbackRecovery = next.state;
  if (action.type === "none") return;
  // The Library target may advance playbackLoadRequestId before becoming an
  // active source. Only that observed attempt may carry the existing recovery
  // incident across a failed alternate, never a later manual source choice.
  let recoverySwitchOwner = playbackRecovery;
  let recoverySwitchLoadId = playbackLoadRequestId;
  let alternateIntent = null;
  const ownsRecoveryLoad = () => playbackRecovery === recoverySwitchOwner
    && playbackLoadRequestId === recoverySwitchLoadId
    && currentRecoveryKey() === key;
  const ownsFailedRecoverySwitch = () => ownsRecoveryLoad()
    && (!alternateIntent || recoveryAlternateIntent === alternateIntent
      && alternateIntent.wantsPlay && recoveryPlaybackRequested)
    && (viewActive("watch") || $("#view-watch")?.classList.contains("is-floating")
      || floatingDesktopWindow || floatingDesktopPending
      || document.pictureInPictureElement === video || window.documentPictureInPicture?.window);
  if (!recoveryStallDiagnosis) recoveryStallDiagnosis = currentStreamDiagnosis();
  if (recoveryDisplayPhase !== "recovering") {
    recoveryDisplayEvents = [];
    recoveryDisplayEpisode = "";
    if (typeof recoveryFailureMessage !== "undefined") recoveryFailureMessage = "";
    recordRecoveryDisplay("problem", startupRead === "unavailable" ? "first-read" : startupRead === "unknown" ? "first-frame"
      : reason === "error" && !recoveryStallDiagnosis && [3, 4].includes(video.error?.code) ? "decode" : reason);
  }
  if (action.startupRead) {
    // Reserve no budget or server slot until a retry actually starts.
    const ticket = { gate, timer: 0 };
    directReadWait = ticket;
    recoveryDisplayPhase = "recovering";
    setPlayerLoading(18, "Reconnecting playback");
    ticket.timer = window.setTimeout(() => {
      if (directReadWait !== ticket) return;
      directReadWait = null;
      if (!ownsRetryLoad() || !hasSurface() || state.pendingSeek
        || sourceFrameGate !== gate || !sourceFrameGateOwnsDecoder(gate)) return;
      playbackRecovery = next.state;
      recordRecoveryDisplay("retry", startupRead === "unavailable" ? "first-read" : "first-frame");
      if (!reloadDirectTorrentAt(absolutePlaybackSeconds())) void recoverPlayback("error");
    }, action.attempt === 1 ? 700 : 1400);
    return;
  }
  if (action.type === "give-up") {
    if (startupRead === "unavailable") recoveryFailureMessage = "The video stream did not deliver the first frame. Retry or choose another source.";
    recordRecoveryDisplay("stopped", startupRead === "unavailable" ? "first-read" : reason);
    recoveryDisplayPhase = "failed";
    stopRecoveryWatch();
    $("#media-status").textContent = "Playback stopped: sources did not recover";
    setPlayerLoading(100, "Playback unavailable", "Try another source or return to Library.", { error: true });
    toast("Playback couldn't recover. You can choose another source.", { tone: "error" });
    return;
  }
  const attemptOwner = {};
  recoveryAttemptOwner = attemptOwner;
  recoveryBusy = true;
  recoveryDisplayPhase = "recovering";
  recordRecoveryDisplay(action.type === "retry-source" ? "retry" : "switch", reason);
  setPlayerLoading(18, "Reconnecting playback");
  try {
    if (action.type === "retry-source") {
      $("#media-status").textContent = "Recovering stalled video…";
      // A browser may report a decode/source error after torrent starvation.
      // Observed missing pieces cannot be fixed by changing the video codec.
      const strategy = playbackRetryStrategy(video.dataset.mode,
        (recoveryStallDiagnosis?.networkStarvation ? "stall" : reason), video.error?.code,
        { canConvert: allowCompatibilityFallback(state.currentSource) && serverCanConvertVideo() });
      if (strategy === "compatibility") {
        if (!await forceCompatibilityTranscode()) throw new Error("Compatibility playback could not start");
      } else if (strategy === "restart-direct") {
        if (!reloadDirectTorrentAt(absolutePlaybackSeconds())) throw new Error("Direct playback could not restart");
      }
      else if (strategy === "restart-transcode" && video.dataset.mode === "transcode") {
        const at = absolutePlaybackSeconds();
        // A progressive GOP is a short standalone MSE, not a resumable long
        // FFmpeg producer. After a long pause or MediaError4, don't re-enter
        // the same optional remux-MSE failure path. Prefer the separately
        // verified complete MP4; otherwise recover one-way through native.
        const fullIndexed = video.dataset.progressive === "1"
          && typeof readyIndexedVideo === "function" && readyIndexedVideo()
          && openIndexedSeekAt(at, { wasPlaying: true });
        if (!fullIndexed && !await restartTranscodeAt(at, {
          wasPlaying: true, forceNative: video.dataset.progressive === "1",
        }))
          throw new Error("Converted playback could not restart");
      }
    } else if (action.type === "switch-source") {
      const alternate = alternatives.find((item) => item.key === action.sourceKey);
      if (!alternate) throw new Error("Alternate source no longer exists");
      alternateIntent = { loadId: null, sourceKey: action.sourceKey, wantsPlay: recoveryPlaybackRequested || !video.paused, phase: "pending" };
      recoveryAlternateIntent = alternateIntent;
      recoveryStallDiagnosis = null; // The new source has no measured stall yet.
      const at = absolutePlaybackSeconds();
      setPlayerLoading(10, "Switching source", "The current video stopped responding");
      const switched = await playLibraryEpisode(alternate.entry.id, Number(alternate.episode.fileIndex), {
        resumeAtSeconds: at, qualityIntent: sourceVideoQuality(state.currentSource),
        recoveryCaptions: state.captionChoices?.captureRecovery(state.currentSource),
        onLoadRequest: (loadId) => { recoverySwitchLoadId = loadId; alternateIntent.loadId = loadId; },
        shouldAutoPlay: () => recoveryAlternateIntent === alternateIntent
          && playbackLoadRequestId === alternateIntent.loadId && alternateIntent.wantsPlay,
      });
      if (!switched) {
        if (!ownsRecoveryLoad() || recoveryAlternateIntent !== alternateIntent
          || playbackRecovery.pendingSourceKey !== action.sourceKey) return;
        playbackRecovery = failPlaybackRecoverySwitch(playbackRecovery, { sourceGeneration: recoverySwitchLoadId });
        recoverySwitchOwner = playbackRecovery;
        alternateIntent.phase = "failed";
        if (!alternateIntent.wantsPlay) return;
        throw new Error("The alternate source could not start.");
      }
      if (recoveryAlternateIntent === alternateIntent) alternateIntent.phase = "ready";
    }
    if (action.type === "switch-source" ? playbackLoadRequestId !== recoverySwitchLoadId : !ownsRetryLoad()) return;
    recoveryWaitingSince = Date.now();
    recoveryLastMotionAt = Date.now();
    recoveryLastPosition = -1;
  } catch (error) {
    if (action.type === "switch-source" ? !ownsFailedRecoverySwitch() : !ownsRetryLoad()) return;
    recordRecoveryDisplay("failed", reason);
    renderRecoveryOverlay();
    console.warn("Playback recovery attempt failed:", error);
    recoveryWaitingSince = Date.now() - 7_000; // retry or move to another source at next watchdog check
    recoveryLastMotionAt = Date.now() - 15_000;
    // A failed restart (including a rejected seek-origin lookup) can leave the
    // video paused. The stall watchdog rightly ignores user pauses, but cannot
    // recover this internally failed attempt; advance the bounded controller
    // even if it was a same-source retry. Never wake a different source.
    window.setTimeout(() => {
      if (currentRecoveryKey() === key && recoveryDisplayPhase === "recovering"
        && (action.type === "switch-source" ? ownsFailedRecoverySwitch()
          : ownsRetryLoad() && playbackRecovery === recoverySwitchOwner))
        void recoverPlayback(action.type === "switch-source" ? "alternate-failed" : "error");
    }, 400);
  } finally {
    if (recoveryAttemptOwner === attemptOwner) {
      recoveryAttemptOwner = null;
      recoveryBusy = false;
    }
  }
}

function scheduleBufferingIndicator() {
  clearBufferingTimer();
  if (ownsStorageRecovery(storageRecoveryTicket) || video.paused) return;
  state.bufferingTimer = window.setTimeout(() => {
    state.bufferingTimer = null;
    if (video.paused || video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA
      || (video.seeking && isPlayerTimeBuffered(video.currentTime))) return;
    setPlayerLoading(Math.max(86, state.loadingProgress), "Buffering", formatTime(state.currentMs));
    $("#media-status").textContent = currentStreamDiagnosis()?.message || "TORRENT - BUFFERING";
  }, 320);
}

export function absolutePlaybackSeconds() {
  if (state.pendingSeek) return state.pendingSeek.target;
  return (video.dataset.mode === "transcode" ? state.transcodeBaseOffsetSeconds : 0) + (Number(video.currentTime) || 0);
}

// Browser-decoded/downloaded fMP4 TimeRanges are *local to the current
// conversion window*, not the whole torrent's movie timeline. In particular,
// do not color the gap from conversion origin to the first buffered frame, or
// join a stale previous range to a newer non-contiguous one.
function playerReadyRangeSeconds() {
  // A verified completed indexed rendition is seekable for the entire episode
  // even while the old native/MSE reader finishes playing until the first seek.
  // readyIndexedVideo() is source/audio/Settings-generation guarded and only
  // true after the backend has atomically published a complete Range MP4.
  if ((video.dataset.indexed === "1" || (typeof readyIndexedVideo === "function" && readyIndexedVideo()))
    && state.mediaDurationMs > 0)
    return { start: 0, end: state.mediaDurationMs / 1000 };
  const ranges = video.buffered;
  if (!ranges?.length) return null;
  const base = video.dataset.mode === "transcode" ? state.transcodeBaseOffsetSeconds : 0;
  const now = Number(video.currentTime) || 0;
  for (let index = 0; index < ranges.length; index += 1) {
    try {
      const start = ranges.start(index), end = ranges.end(index);
      if (Number.isFinite(start) && Number.isFinite(end)
        && start <= now + 0.1 && end >= now)
        return { start: start + base, end: end + base };
    } catch { /* Range may be invalidated by a simultaneous source reset. */ }
  }
  return null;
}

// Only browser-buffered frames are instant seeks. A torrent's downloaded disk
// pieces are not necessarily available to the media element yet; a transcode
// explicitly starts a new stream for every nontrivial seek.
function isPlayerTimeBuffered(seconds) {
  if (video.dataset.mode === "transcode" && video.dataset.indexed !== "1"
    && video.dataset.progressive !== "1") return false;
  const ranges = video.buffered;
  if (!ranges || !Number.isFinite(seconds)) return false;
  const duration = Number(video.duration);
  const lookAhead = Number.isFinite(duration) && seconds >= duration - 0.35 ? 0 : 0.25;
  // Sparse progressive MSE is NOT buffered even 0.01s before a new island's
  // first decoded frame. Do not seek into that gap using the old ±100ms slack.
  const startTolerance = video.dataset.progressive === "1" ? 0 : 0.1;
  for (let index = 0; index < ranges.length; index += 1) {
    if (ranges.start(index) <= seconds + startTolerance
      && ranges.end(index) >= seconds + lookAhead) return true;
  }
  return false;
}
function hideLoadingForBufferedSeek() {
  const overlay = $("#video-loading");
  if (!overlay || overlay.hidden || overlay.classList.contains("is-error")) return;
  window.clearTimeout(playerLoadingHideTimer);
  playerLoadingHideTimer = 0;
  overlay.hidden = true;
  stopPlayerLoadingAnimation();
}

export function playerDisplaySeconds() {
  if (state.pendingSeek && Number.isFinite(Number(state.pendingSeek.target)))
    return rememberPlayerDisplaySeconds(state.pendingSeek.target);
  const previous = playerDisplayAnchor?.src === video.src
    && playerDisplayAnchor?.generation === video.__lvlLoadGeneration
    ? playerDisplayAnchor.seconds : Math.max(0, Number(state.currentMs) || 0) / 1000;
  // Buffered-end/durationchange/previous decoder events are not presented media.
  if (isNewSourceFramePending() || video.seeking || video.readyState < 2) return previous;
  const now = absolutePlaybackSeconds();
  if (!Number.isFinite(now) || now < 0) return previous;
  const awaiting = playerTimelineAwaitingFrame;
  const presented = presentedSubtitleSeconds();
  if (awaiting && awaiting.src === video.src && awaiting.generation === video.__lvlLoadGeneration) {
    if (now + 1.0 < awaiting.targetSeconds) return previous;
    // A paused/slow decoder can report currentTime=2:15 while still showing
    // preroll frame 0. On rVFC-capable browsers only the actual frame at the
    // requested movie time may end this source-owned resume guard.
    if (typeof video.requestVideoFrameCallback === "function"
      && (presented === null || !Number.isFinite(presented)
        || presented + 1.0 < awaiting.targetSeconds)) return previous;
    playerTimelineAwaitingFrame = null;
  }
  return rememberPlayerDisplaySeconds(presented !== null && Number.isFinite(presented)
    && Math.abs(presented - now) <= 1.25 ? presented : now);
}

function rememberPlayerDisplaySeconds(seconds) {
  const at = Math.max(0, Number(seconds) || 0);
  playerDisplayAnchor = { src: video.src, generation: video.__lvlLoadGeneration, seconds: at };
  return at;
}

// The visible elapsed-time label may follow the native clock after a long
// decoder stall, but captions must stay on the last *presented* frame. Keep
// these clocks separate so a timeupdate or late cue import cannot advance
// subtitles seven seconds past a frozen picture. Seek/source guards still own
// the selected target until this exact decoder is ready for its first frame.
export function playerSubtitleSeconds() {
  const display = playerDisplaySeconds();
  if (state.pendingSeek || video.seeking || isNewSourceFramePending()) return display;
  const awaiting = playerTimelineAwaitingFrame;
  if (awaiting && awaiting.src === video.src && awaiting.generation === video.__lvlLoadGeneration) return display;
  const presented = presentedSubtitleSeconds();
  return presented !== null && Number.isFinite(presented) && presented >= 0 ? presented : display;
}

export function playerDurationMs() {
  const known = Number(state.mediaDurationMs);
  if (Number.isFinite(known) && known > 0) return known;
  // Local files have stable native metadata; torrents may report only the
  // currently downloaded or converted window, including in direct mode.
  if (video.dataset.mode !== "local" || isNewSourceFramePending()
    || video.readyState < 1 || !video.src || video.currentSrc !== video.src) return 0;
  return Number.isFinite(video.duration) && video.duration > 0 ? video.duration * 1000 : 0;
}

// Downloaded parts of the playing file, drawn faintly under the timeline (bytes ≈ time).
function drawPlayerDownloadMap(fileMap) {
  const canvas = $("#player-progress-map");
  const legend = $("#player-saved-legend");
  if (!canvas) return;
  const context = canvas.getContext("2d");
  context.clearRect(0, 0, canvas.width, canvas.height);
  if (!fileMap?.map) {
    if (legend && !legend.hidden) legend.hidden = true;
    return;
  }
  // The ordinary complete map is 120 buckets of 255 (160 Base64 slashes).
  // At the fixed 600x1 size the old 120 five-pixel fills are disjoint.
  // Repaint even if identical: a canvas reset can invalidate its bitmap.
  if (canvas.width === 600 && canvas.height === 1 && fileMap.map === "/".repeat(160)) {
    context.fillStyle = "rgba(255,255,255,0.380)";
    context.fillRect(0, 0, canvas.width, canvas.height);
  } else {
    const values = decodeBase64Bytes(fileMap.map);
    const width = canvas.width / Math.max(1, values.length);
    for (let index = 0; index < values.length; index += 1) {
      if (!values[index]) continue;
      context.fillStyle = `rgba(255,255,255,${(0.1 + (values[index] / 255) * 0.28).toFixed(3)})`;
      context.fillRect(Math.floor(index * width), 0, Math.ceil(width), canvas.height);
    }
  }
  if (legend) {
    if (legend.hidden) legend.hidden = false;
    const percent = $("#player-saved-percent");
    const text = `${Math.round((Number(fileMap.progress) || 0) * 100)}%`;
    if (percent && percent.textContent !== text) percent.textContent = text;
  }
}

// Status messages show briefly under the title; routine playback states are not shown at all.
const ROUTINE_STATUS = /^(?:READY|TORRENT(?: STREAM| [-·] (?:TRANSCODING|TRANSCODE PLAYING|AUDIO → AAC|SEEKING .*|PLAYING|BUFFERING))|LOCAL .*|LIBRARY [-·] RESOLVING .*)$/i;
let mediaStatusTimer = 0;
export function watchMediaStatus() {
  const node = $("#media-status");
  if (!node) return;
  new MutationObserver(() => {
    const text = node.textContent.trim();
    window.clearTimeout(mediaStatusTimer);
    const visible = Boolean(text) && !ROUTINE_STATUS.test(text);
    node.classList.toggle("is-visible", visible);
    if (visible) mediaStatusTimer = window.setTimeout(() => node.classList.remove("is-visible"), /fail|error|could|no |unsupported/i.test(text) ? 12_000 : 6_000);
  }).observe(node, { childList: true, characterData: true, subtree: true });
}

function formatTransferBytes(bytes) {
  const value = Math.max(0, Number(bytes) || 0);
  if (value >= 1073741824) return `${(value / 1073741824).toFixed(2)} GB`;
  if (value >= 1048576) return `${(value / 1048576).toFixed(1)} MB`;
  if (value >= 1024) return `${(value / 1024).toFixed(0)} KB`;
  return `${Math.round(value)} B`;
}

export function updateTransferStats(payload = null) {
  // Series/season packs contain many files. Show the selected episode's
  // downloaded/total bytes, not the size of the entire pack. Upload accounting
  // remains torrent-wide because WebTorrent has no per-file upload total.
  const selectedFileIndex = Number(state.currentSource?.fileIndex);
  const hasSelectedFile = state.currentSource?.fileIndex != null && Number.isInteger(selectedFileIndex);
  const selectedFile = hasSelectedFile
    ? payload?.files?.find((file) => Number(file.index) === selectedFileIndex) : null;
  const down = Number(hasSelectedFile ? selectedFile?.downloaded : payload?.downloaded) || 0;
  const up = Number(payload?.uploaded) || 0;
  const setText = (node, value) => { if (node && node.textContent !== value) node.textContent = value; };
  setText($("#player-downloaded"), `↓ ${formatTransferBytes(down)}`);
  setText($("#player-uploaded"), `↑ ${formatTransferBytes(up)}`);
  const target = $("#player-download-target");
  const totalBytes = Number(hasSelectedFile ? selectedFile?.length : payload?.length);
  const hasTotal = Boolean(payload) && Number.isFinite(totalBytes) && totalBytes > 0;
  setText(target, `↓ ${formatTransferBytes(down)} / ${hasTotal ? formatTransferBytes(totalBytes) : "—"}`);
  const stats = $("#player-transfer-stats");
  if (stats) {
    const label = `Downloaded ${formatTransferBytes(down)}; total to download ${hasTotal ? formatTransferBytes(totalBytes) : "unknown"}`;
    if (stats.getAttribute("aria-label") !== label) stats.setAttribute("aria-label", label);
    if (stats.hidden !== !payload) stats.hidden = !payload;
  }
  updateLoadingTransferDetail(payload);
}

export function stopTransferStats() {
  if (state.transferStatsTimer) window.clearInterval(state.transferStatsTimer);
  state.transferStatsTimer = null;
  latestTorrentPieceSnapshot = null;
  if (typeof clearWaitingTorrentSeek === "function") clearWaitingTorrentSeek();
  invalidateStreamStatus();
}

export function startTransferStats(sessionId) {
  stopTransferStats();
  if (typeof playbackMetrics !== "undefined" && playbackMetrics && sessionId && state.currentSource?.sessionId === sessionId) {
    void playbackMetrics.trackTorrent(sessionId, state.currentSource.fileIndex);
  }
  updateTransferStats();
  if (!sessionId) { updateTransferStats(); return; }
  let inFlight = false;
  const refresh = async () => {
    const startupAttempt = currentStartupProbeAttempt();
    if (typeof transcodeStartAttempt !== "undefined" && transcodeStartAttempt?.startupAvailability
      && (!startupAttempt || !currentStartupProbeMessage())) updateStartupProbeAvailability(transcodeStartAttempt);
    if (inFlight) return;
    const startupCheckAt = Date.now();
    const source = state.currentSource;
    const generation = streamStatusGeneration;
    const loadGeneration = Number(video.__lvlLoadGeneration) || 0;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5_000)]);
    inFlight = true;
    streamStatusController = controller;
    try {
      if (source?.sessionId !== sessionId) return;
      const fileIndex = Number(source?.fileIndex);
      const query = Number.isInteger(fileIndex) && fileIndex >= 0 ? `?file=${fileIndex}` : "";
      const payload = await fetchJson(`/api/torrents/${encodeURIComponent(sessionId)}${query}`, { signal });
      if (signal.aborted || generation !== streamStatusGeneration || state.currentSource !== source
        || (Number(video.__lvlLoadGeneration) || 0) !== loadGeneration) return;
      if (isDeviceOutOfStorage(payload)) {
        const at = absolutePlaybackSeconds();
        stopTransferStats();
        cancelTranscodeStart();
        stopRecoveryWatch();
        clearBufferingTimer();
        recoveryPlaybackRequested = false;
        pauseWithReason(video, "storage-recovery-pause");
        showPlayerStorageRecovery(currentTorrentRetry(source, at, sourceVideoQuality(source)), { failedOwner: source, requiredFileBytes: source.fileLength });
        return;
      }
      const selectedFile = payload?.files?.find((item) => Number(item.index) === fileIndex);
      latestTorrentPieceSnapshot = {
        source, sessionId, fileIndex, at: Date.now(),
        map: payload.fileMap?.map || null,
        durationSeconds: Number(selectedFile?.durationSeconds) || 0,
        verifiedComplete: selectedFile?.verifiedComplete === true,
      };
      updateTransferStats(payload);
      drawPlayerDownloadMap(payload.fileMap || null);
      streamStatusHealth = payload.streamHealth || null;
      streamStatusAt = Date.now();
      // Only reuse this existing read-only poll for the same installed attempt.
      // It may have started before a retry replaced an identical native URL.
      if (startupAttempt && currentStartupProbeAttempt() === startupAttempt) {
        const message = classifyStartupProbeAvailability(payload, { sessionId, fileIndex });
        updateStartupProbeAvailability(startupAttempt, message ? { at: startupCheckAt, message } : null);
      }
      const diagnosis = currentStreamDiagnosis();
      // Preserve a measured stall if Chromium emits pause before its error.
      // User pauses and seeks clear it below, while a media error can reuse it
      // to avoid mistaking network starvation for an unsupported codec.
      if (diagnosis) recoveryStallDiagnosis = diagnosis;
      if (recoveryDisplayPhase === "recovering" || recoveryDisplayPhase === "failed") renderRecoveryOverlay();
      else if (diagnosis && !$("#video-loading")?.hidden)
        $("#media-status").textContent = diagnosis.message;
      resumeWaitingTorrentSeek(payload, source);
      // The server prepares seekable sections when the player asks for their
      // status. A paused video fires no media events, so ask from this timer
      // too; both checks limit themselves to one request every few seconds.
      checkProgressiveSeekCache();
      checkIndexedSeekCache();
    } catch {
      if (startupAttempt && currentStartupProbeAttempt() === startupAttempt)
        updateStartupProbeAvailability(startupAttempt);
    } finally {
      if (streamStatusController === controller) streamStatusController = null;
      inFlight = false;
    }
  };
  void refresh();
  state.transferStatsTimer = window.setInterval(refresh, 1500);
}

export function setMediaSource({ src, title, status, objectUrl = null, mode = "local", durationMs = 0, startAtSeconds = 0 }, { preserveTranscodeStart = false } = {}) {
  video.__lvlRetireTorrentPause?.();
  if (typeof forgetAcceptedNativeCopy === "function") forgetAcceptedNativeCopy();
  if (video.__lvlResumeMetadataHandler)
    video.removeEventListener("loadedmetadata", video.__lvlResumeMetadataHandler);
  video.__lvlResumeMetadataHandler = null;
  if (typeof cancelIndexedSeekAttempt === "function") cancelIndexedSeekAttempt();
  progressiveSeekController?.cancel();
  progressiveContinueController?.abort();
  progressiveBoundaryAttempt = null;
  closeProgressiveEventStream();
  progressiveMseLoader?.close?.();
  progressiveSeekController = null;
  progressiveMseLoader = null;
  if (progressiveSeekOriginalMute !== null) {
    video.muted = progressiveSeekOriginalMute;
    progressiveSeekOriginalMute = null;
  }
  delete video.dataset.indexed;
  delete video.dataset.progressive;
  if (typeof remuxMseSession !== "undefined" && remuxMseSession
    && remuxMseSession.objectUrl !== src) closeRemuxMseSession();
  if (typeof invalidateStreamStatus === "function") invalidateStreamStatus();
  invalidateSubtitleFrameClock();
  const loadGeneration = (Number(video.__lvlLoadGeneration) || 0) + 1;
  video.__lvlLoadGeneration = loadGeneration;
  if (!preserveTranscodeStart) cancelTranscodeStart();
  clearAutoNext({ resetDismissal: true });
  if (mode === "torrent-direct" || mode === "transcode") beginRecoveryWatch();
  else stopRecoveryWatch();
  if (video.dataset.objectUrl) {
    URL.revokeObjectURL(video.dataset.objectUrl);
    delete video.dataset.objectUrl;
  }
  pauseWithReason(video, "media-source-replace");
  transcodePauseSnapshot = null;
  video.dataset.mode = mode;
  window.clearTimeout(state.pendingSeek?.timer);
  state.pendingSeek = null;
  state.scrubbing = false;
  drawPlayerDownloadMap(null);
  progressiveSeekReady = null;
  progressiveSeekStatusAt = 0;
  progressiveIndexStatus = "unknown";
  progressiveWaitingSince = 0;
  progressiveTimelineKey = "";
  progressiveTimelineRangesFingerprint = "";
  progressiveTimelineVersion += 1;
  renderProgressiveSeekableRanges();
  if (mode !== "transcode") {
    state.transcodeBaseOffsetSeconds = 0;
    state.transcodeRequestedStartSeconds = 0;
    state.transcodeContext = null;
  }
  state.mediaDurationMs = Number.isFinite(Number(durationMs)) && Number(durationMs) > 0 ? Number(durationMs) : 0;
  video.controls = false;
  $("#compat-controls").hidden = !src;
  const directBoundary = typeof directAssignmentBoundary === "function"
    ? directAssignmentBoundary(src, mode, loadGeneration) : null;
  const assignedAt = mode === "torrent-direct" ? globalThis.performance?.now?.() : undefined;
  if (src) video.src = src;
  else video.removeAttribute("src");
  video.__lvlDirectAssignment = directBoundary;
  video.__lvlCaptureTorrentPauseAttachment?.();
  if (src && typeof expectNewVideoFrame === "function") {
    const gate = expectNewVideoFrame();
    if (gate && mode === "torrent-direct") gate.assignedAt = assignedAt;
  }
  // Arm trace ownership only after HTMLMediaElement.src has normalized the
  // installed URL; an outgoing decoded frame cannot claim this generation.
  if (src) playbackMetrics?.newSource({
    playbackMode: mode, installedSrc: video.src,
    startSeconds: Number(startAtSeconds) || 0,
    seekReopen: mode === "transcode" && Number(startAtSeconds) > 0,
    sourceClockBaseSeconds: mode === "transcode" ? state.transcodeBaseOffsetSeconds : 0,
  });
  const initialSeconds = Number.isFinite(Number(startAtSeconds)) ? Math.max(0, Number(startAtSeconds)) : 0;
  playerTimelineAwaitingFrame = src ? { src: video.src, generation: loadGeneration, targetSeconds: initialSeconds } : null;
  rememberPlayerDisplaySeconds(initialSeconds);
  if (objectUrl) video.dataset.objectUrl = objectUrl;
  if (src) frame.classList.add("has-video");
  else frame.classList.remove("has-video", "source-transition", "is-sync-preroll");
  revealPlayerControls();
  $("#media-title").textContent = title;
  $("#media-status").textContent = status;
  if (mode === "transcode") setPlayerLoading(Math.max(82, state.loadingProgress), "Starting stream");
  else if (mode === "torrent-direct") setPlayerLoading(Math.max(78, state.loadingProgress), "Buffering");
  else $("#video-loading").hidden = true;
  state.currentMs = initialSeconds * 1000;
  state.lastCueId = null;
  video.load();
  updateCompatControls();
  if (mode !== "transcode" && startAtSeconds > 0) {
    const expectedSrc = video.src;
    const handleResumeMetadata = () => {
      if (video.src !== expectedSrc || video.__lvlLoadGeneration !== loadGeneration) {
        video.removeEventListener("loadedmetadata", handleResumeMetadata);
        if (video.__lvlResumeMetadataHandler === handleResumeMetadata) video.__lvlResumeMetadataHandler = null;
        return;
      }
      // A queued loadedmetadata from the outgoing decoder must not consume
      // our resume listener before this selected source actually loads.
      if (video.currentSrc !== expectedSrc) return;
      video.removeEventListener("loadedmetadata", handleResumeMetadata);
      if (video.__lvlResumeMetadataHandler === handleResumeMetadata) video.__lvlResumeMetadataHandler = null;
      try { video.currentTime = Math.max(0, Number(startAtSeconds) || 0); } catch {}
    };
    video.__lvlResumeMetadataHandler = handleResumeMetadata;
    video.addEventListener("loadedmetadata", handleResumeMetadata);
  }
  updateChapterButtons();
  updatePlayerPreferenceButtons();
  renderSubtitleWorkspace();
}

export function updateCompatControls(forcePaint = false) {
  if (typeof checkProgressiveSeekCache === "function") checkProgressiveSeekCache();
  if (typeof checkIndexedSeekCache === "function") checkIndexedSeekCache();
  const currentMs = Math.max(0, (typeof playerDisplaySeconds === "function"
    ? playerDisplaySeconds() : absolutePlaybackSeconds()) * 1000);
  const nativeDurationMs = typeof playerDurationMs === "function"
    ? playerDurationMs() : Math.max(0, Number(state.mediaDurationMs) || 0);
  if (video.dataset.mode === "local" && nativeDurationMs && Math.abs(state.mediaDurationMs - nativeDurationMs) > 250) {
    state.mediaDurationMs = nativeDurationMs;
    refreshSubtitleTimelineFits();
  }
  // The native duration of a torrent stream can be a growing partial window.
  const durationMs = nativeDurationMs;
  const progress = $("#compat-progress");
  const durationKnown = durationMs > 0;
  const progressMax = String(durationKnown ? durationMs / 1000 : 1);
  if (progress.max !== progressMax) progress.max = progressMax;
  // A 2:15 resume against max=1 becomes a full/100%-looking range in Chromium.
  // Keep the elapsed text, but never suggest a playable fraction without a
  // verified whole-episode duration. Keyboard/arrows remain separate seeks.
  if (progress.disabled !== !durationKnown) progress.disabled = !durationKnown;
  if (!durationKnown && state.scrubbing) {
    state.scrubbing = false;
    const bubble = $("#player-scrub-time");
    if (bubble) bubble.hidden = true;
  }
  const playing = playerIsPlaying();
  const android = usesAndroidWatchChrome();
  const hidden = frame.classList.contains("controls-hidden");
  if (!hidden) playerControlsHiddenAt = null;
  const owner = playerChromePaintOwner;
  const samePaintOwner = android && owner !== null
    && owner.source === state.currentSource && owner.context === state.transcodeContext
    && owner.loadId === playbackLoadRequestId && owner.generation === video.__lvlLoadGeneration
    && owner.src === video.src && owner.progress === progress && owner.durationMs === durationMs
    && owner.audioIndex === state.transcodeContext?.audioIndex
    && owner.selectedAudioTrack === state.selectedAudioTrack && owner.audioMode === audioOutputMode
    && owner.mode === video.dataset.mode && owner.indexed === video.dataset.indexed
    && owner.progressive === video.dataset.progressive;
  // Skip only decorative timeline work after the 180ms hide transition.
  // Keep the actual time anchor, exact range/disabled state, transport labels,
  // and cache/recovery checks live. Never defer an owner or duration change,
  // a pending seek, paused playback, a new decoder, or a focused control.
  const deferTimeline = forcePaint !== true && samePaintOwner && durationKnown
    && hidden && playerControlsHiddenAt !== null && performance.now() - playerControlsHiddenAt >= 200
    && frame.classList.contains("has-video") && !$("#compat-controls")?.contains(document.activeElement)
    && playing && !video.paused && !video.ended && !video.error && video.readyState >= 3
    && !video.seeking && !state.pendingSeek && !state.scrubbing
    && !frame.classList.contains("source-transition") && !frame.classList.contains("is-sync-preroll")
    && !isNewSourceFramePending();
  if (!deferTimeline) renderEpisodeTimelineSegments();
  const play = $("#compat-play");
  if (play?.classList?.contains?.("is-playing") !== playing) play?.classList.toggle("is-playing", playing);
  const playLabel = playing ? "Pause" : "Play";
  if (play?.getAttribute?.("aria-label") !== playLabel) play?.setAttribute("aria-label", playLabel);
  if (play?.getAttribute?.("data-tooltip") !== playLabel) play?.setAttribute("data-tooltip", playLabel);
  // While the thumb is held, playback must not pull it back (that was the seek "ping-pong").
  const shownMs = state.scrubbing ? Number(progress.value) * 1000 : currentMs;
  const progressValue = String(durationKnown ? Math.min(currentMs / 1000, durationMs / 1000) : 0);
  if (!state.scrubbing && progress.value !== progressValue) progress.value = progressValue;
  if (deferTimeline) {
    playerChromePaintDeferred = true;
  } else {
    const timeText = `${formatTime(shownMs)} / ${durationMs ? formatTime(durationMs) : "--:--"}`;
    const time = $("#compat-time");
    if (time.textContent !== timeText) time.textContent = timeText;
    const readyRange = playerReadyRangeSeconds();
    const percent = (seconds) => (durationMs ? Math.max(0, Math.min(100, (seconds * 1000 * 100) / durationMs)) : 0);
    const played = $("#player-progress-played");
    const playedWidth = `${percent(shownMs / 1000)}%`;
    if (played.style.width !== playedWidth) played.style.width = playedWidth;
    const ready = $("#player-progress-ready");
    const readyLeft = `${readyRange ? percent(readyRange.start) : 0}%`;
    const readyWidth = `${readyRange ? Math.max(0, percent(readyRange.end) - percent(readyRange.start)) : 0}%`;
    if (ready.style.left !== readyLeft) ready.style.left = readyLeft;
    if (ready.style.width !== readyWidth) ready.style.width = readyWidth;
    renderProgressiveSeekableRanges();
    if (!android) playerChromePaintOwner = null;
    else if (!samePaintOwner) playerChromePaintOwner = {
      source: state.currentSource, context: state.transcodeContext, loadId: playbackLoadRequestId,
      generation: video.__lvlLoadGeneration, src: video.src, progress, durationMs,
      audioIndex: state.transcodeContext?.audioIndex, selectedAudioTrack: state.selectedAudioTrack,
      audioMode: audioOutputMode, mode: video.dataset.mode, indexed: video.dataset.indexed,
      progressive: video.dataset.progressive,
    };
    playerChromePaintDeferred = false;
  }
  const muted = (transcodeStartAttempt?.mutedForPreroll ? transcodeStartAttempt.wantedMuted : video.muted) || video.volume === 0;
  const mute = $("#player-mute");
  if (mute?.classList?.contains?.("is-muted") !== muted) mute?.classList.toggle("is-muted", muted);
  const muteLabel = muted ? "Unmute" : "Mute";
  if (mute?.getAttribute?.("aria-label") !== muteLabel) mute?.setAttribute("aria-label", muteLabel);
  if (mute?.getAttribute?.("data-tooltip") !== muteLabel) mute?.setAttribute("data-tooltip", muteLabel);
  renderPlayerVolume($("#player-volume"), video, muted);
}

export function updatePlayerPreferenceButtons() {
  const loop = $("#player-loop-line");
  loop.classList.toggle("is-active", state.loopLine);
  loop.setAttribute("aria-pressed", String(state.loopLine));
  const subs = $("#player-toggle-subs");
  subs.classList.toggle("is-active", state.subtitlesVisible);
  subs.setAttribute("aria-pressed", String(state.subtitlesVisible));
  subs.setAttribute("data-tooltip", "Captions");
  subs.setAttribute("aria-label", "Captions");
  const swap = $("#player-swap-languages");
  swap?.setAttribute("data-tooltip", `Swap ${state.targetLanguage} / ${state.baseLanguage} subtitles`);
  swap?.setAttribute("aria-label", `Swap ${state.targetLanguage} and ${state.baseLanguage} subtitles`);
}

// A copied video fragment begins at the keyframe preceding the requested
// timestamp. The server verifies that frame's original movie time before we
// open it. Keep the requested position in the controls while silently playing
// the preroll, then reveal/unmute only after the requested frame is presented.
export let transcodeStartAttempt = null;
let transcodeStartSerial = 0;
let remuxMseSession = null;
let activeLateAndroidCopyRefinement = null;
let indexedSeekAttempt = null;
let indexedGapSeekRequest = null;
let indexedPlaybackOwner = null;

// A post-frame play promise can settle after another decoder or seek owns
// this element. Recovery must use the exact owner that requested playback.
function preparedPlayOwnerCurrent(source, context, loadId, routeCurrent) {
  const src = video.src, generation = video.__lvlLoadGeneration;
  const pauseSerial = recoveryPauseSerial;
  return () => routeCurrent() && state.currentSource === source
    && state.transcodeContext === context && playbackLoadRequestId === loadId
    && allowPreparedVideo(source) && !state.pendingSeek
    && video.src === src && video.__lvlLoadGeneration === generation
    && recoveryPauseSerial === pauseSerial;
}
function cancelIndexedSeekAttempt() {
  const attempt = indexedSeekAttempt;
  if (!attempt) return;
  indexedSeekAttempt = null;
  attempt.cancel();
  if (state.pendingSeek === attempt.pending) state.pendingSeek = null;
}
function closeProgressiveForIndexedSeek() {
  // Full indexed MP4 owns the video element after this point. A former MSE
  // window, its append request, and the muted progressive rVFC callback must
  // never race the newly installed indexed source or leave playback muted.
  progressiveContinueController?.abort();
  progressiveContinueController = null;
  progressiveBoundaryAttempt = null;
  progressiveSeekController?.close();
  progressiveSeekController = null;
  progressiveMseLoader?.close?.();
  progressiveMseLoader = null;
  if (progressiveSeekOriginalMute !== null) {
    video.muted = progressiveSeekOriginalMute;
    progressiveSeekOriginalMute = null;
  }
  delete video.dataset.progressive;
}
function openIndexedSeekAt(target, { wasPlaying = !video.paused } = {}) {
  if (!readyIndexedVideo()) return false;
  const cache = indexedSeekReady;
  const source = state.currentSource, context = state.transcodeContext;
  const loadId = playbackLoadRequestId;
  const url = torrentMediaUrl(source, cache.url);
  if (!url) return false;
  if (typeof cancelIndexedSeekAttempt === "function") cancelIndexedSeekAttempt();
  closeProgressiveForIndexedSeek();
  closeRemuxMseSession();
  cancelTranscodeStart();
  invalidateSubtitleFrameClock();
  if (!video.paused) pauseWithReason(video, "indexed-seek-open");
  state.transcodeBaseOffsetSeconds = 0;
  state.transcodeRequestedStartSeconds = target;
  const pending = { target, wasPlaying, priming: true };
  const owner = {};
  indexedPlaybackOwner = owner;
  state.pendingSeek = pending;
  video.dataset.indexed = "1";
  video.dataset.mode = "transcode";
  state.currentMs = target * 1000;
  setPlayerLoading(18, "Preparing seekable video", formatTime(target * 1000));
  renderSubtitles();
  const previousObjectUrl = video.dataset.objectUrl;
  if (previousObjectUrl) {
    URL.revokeObjectURL(previousObjectUrl);
    delete video.dataset.objectUrl;
  }
  let watchdog = 0, frameId = null, stopped = false, prerollStarted = false, seekSubmitted = false;
  const originalMute = video.muted;
  video.muted = true; // Frame decoder must advance, never leak an early audio cue.
  let installedSrc = null;
  const decoderGeneration = (Number(video.__lvlLoadGeneration) || 0) + 1;
  const valid = () => !stopped && indexedSeekAttempt?.pending === pending
    && indexedPlaybackOwner === owner && installedSrc !== null && video.src === installedSrc
    && video.__lvlLoadGeneration === decoderGeneration
    && state.pendingSeek === pending && allowPreparedVideo(source)
    && state.currentSource === source && state.transcodeContext === context
    && playbackLoadRequestId === loadId && video.dataset.indexed === "1";
  const cancel = () => {
    stopped = true;
    video.muted = originalMute;
    window.clearTimeout(watchdog);
    video.removeEventListener("loadedmetadata", onMetadata);
    video.removeEventListener("loadeddata", onFrameReady);
    video.removeEventListener("seeked", onFrameReady);
    video.removeEventListener("error", onFailure);
    if (frameId !== null && video.cancelVideoFrameCallback)
      video.cancelVideoFrameCallback(frameId);
  };
  const fail = () => {
    if (!valid()) return;
    // Play/Pause during indexed priming updates this owned pending intent.
    const resume = pending.wasPlaying;
    cancelIndexedSeekAttempt();
    delete video.dataset.indexed;
    void openTranscodeAt(target, { wasPlaying: resume, forceNative: true });
  };
  const onPresentedFrame = (_now, metadata) => {
    frameId = null;
    if (!valid()) return;
    if (seekSubmitted && video.currentSrc === installedSrc && !video.seeking
      && Number.isFinite(metadata?.mediaTime) && Math.abs(metadata.mediaTime - target) <= 0.65
      && Number.isFinite(video.currentTime) && Math.abs(video.currentTime - target) <= 0.65
      && video.readyState >= 2 && !video.error) {
      const resume = pending.wasPlaying;
      cancelIndexedSeekAttempt();
      if (!resume) pauseWithReason(video, "indexed-frame-paused-intent");
      clearTranscodeSeekFrame();
      // A verified frame can arrive before the native loadeddata handler
      // clears its source gate. Do not leave the now-proven source obscured
      // behind the black transition/logo indefinitely.
      // This callback is already owned by the current source, load generation
      // and actual decoder frame. It is stronger evidence than loadeddata,
      // which can miss or arrive before an exact requested frame. A residual
      // transition from a different earlier decoder must not mask this video.
      sourceFrameGate = null;
      video.style.visibility = "";
      frame.classList.remove("source-transition");
      subtitlePresentedFrame = { src: video.src, base: 0, seconds: Number(metadata.mediaTime) };
      state.currentMs = target * 1000;
      renderSubtitles();
      // A full indexed MP4 has just presented the exact target frame. Do not
      // hold an unnecessary 550ms branded-loader reveal after seek completion.
      hideLoadingForBufferedSeek();
      schedulePresentedSubtitleFrame();
      updateCompatControls();
      // Muted indexed preroll can finish paused without another playing or
      // timeupdate event. Check speech coverage at the accepted movie position.
      if (typeof audioSync !== "undefined" && audioSync.key) scheduleAudioSync(400);
      if (resume && video.paused) {
        const ownsResume = preparedPlayOwnerCurrent(source, context, loadId,
          () => indexedPlaybackOwner === owner && video.dataset.indexed === "1");
        void video.play().catch(error => {
          if (ownsResume() && error?.name !== "NotAllowedError") void recoverPlayback("error");
        });
      }
      return;
    }
    if (valid()) frameId = video.requestVideoFrameCallback(onPresentedFrame);
  };
  const onFrameReady = () => {
    if (!valid() || !seekSubmitted || video.currentSrc !== installedSrc
      || video.seeking || video.error || video.readyState < 2 || frameId !== null) return;
    if (!prerollStarted) {
      prerollStarted = true;
      void video.play().catch(fail); // muted decode through the exact first frame
    }
    frameId = video.requestVideoFrameCallback(onPresentedFrame);
  };
  const onMetadata = () => {
    if (!valid() || seekSubmitted || video.currentSrc !== installedSrc
      || video.readyState < 1 || video.error) return;
    try { video.currentTime = target; seekSubmitted = true; } catch { fail(); return; }
    onFrameReady();
  };
  const onFailure = () => {
    if (valid() && video.currentSrc === installedSrc && video.error) fail();
  };
  indexedSeekAttempt = { pending, cancel };
  video.addEventListener("loadedmetadata", onMetadata);
  video.addEventListener("loadeddata", onFrameReady);
  video.addEventListener("seeked", onFrameReady);
  video.addEventListener("error", onFailure);
  watchdog = window.setTimeout(fail, 12000);
  // A reload of the exact same indexed URL is still a new decoder assignment.
  video.__lvlPrepareTorrentPauseAttachment?.(!pending.wasPlaying);
  video.__lvlLoadGeneration = decoderGeneration;
  video.src = url;
  video.__lvlCaptureTorrentPauseAttachment?.();
  installedSrc = video.src;
  if (typeof expectNewVideoFrame === "function") expectNewVideoFrame();
  video.load();
  updateCompatControls();
  return true;
}
function seekGapViaVerifiedIndexedOrNative(target, { wasPlaying = playerIsPlaying() } = {}) {
  // A target outside standalone GOPs is NOT an MSE seek. Before starting a
  // fresh native FFmpeg (which can compete with optional index producers),
  // refresh the COMPLETE MP4 status. The existing 10s poll may not yet have
  // discovered an already-committed Range MP4, even after torrent completion.
  const context = state.transcodeContext, source = state.currentSource;
  if (video.dataset.mode !== "transcode" || video.dataset.progressive !== "1"
    || !context?.sessionId
    || !state.currentSource || !remuxMseCacheAllowed) return false;
  const url = indexedCacheStatusUrl(context);
  if (!url) return false;
  indexedGapSeekRequest?.controller.abort();
  const audioIndex = context.audioIndex, audioMode = normalizeAudioMode(audioOutputMode);
  const loadId = playbackLoadRequestId;
  const controller = new AbortController();
  const pending = { target, wasPlaying: Boolean(wasPlaying), gapIndexedLookup: true };
  const attempt = { controller, pending };
  indexedGapSeekRequest = attempt;
  window.clearTimeout(state.pendingSeek?.timer);
  state.pendingSeek = pending;
  if (!video.paused) pauseWithReason(video, "indexed-gap-lookup");
  state.currentMs = target * 1000;
  setPlayerLoading(18, "Finding verified seekable video", formatTime(state.currentMs));
  renderSubtitles();
  updateCompatControls();
  const current = () => indexedGapSeekRequest === attempt && !controller.signal.aborted
    && playbackLoadRequestId === loadId && state.currentSource === source
    && state.transcodeContext === context && state.pendingSeek === pending
    && context.audioIndex === audioIndex && normalizeAudioMode(audioOutputMode) === audioMode;
  const nativeFallback = () => {
    if (!current()) return;
    // Clear only our own queued lookup, leaving the user's play/pause intent
    // intact for the existing bounded native seek/retry pathway.
    scheduleTranscodeSeek(target, { forceNative: true });
  };
  void fetchJson(url, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(4000)]) })
    .then(report => {
      if (!current()) return;
      const prefix = `/api/torrents/${encodeURIComponent(context.sessionId)}/files/${context.fileIndex}/indexed?`;
      if (allowPreparedVideo(source) && remuxMseCacheAllowed
        && report?.status === "ready" && String(report.url || "").startsWith(prefix)) {
        indexedSeekReady = { context, source, loadId, audioIndex, audioMode, url: report.url };
        if (readyIndexedVideo() && openIndexedSeekAt(target, { wasPlaying: pending.wasPlaying })) {
          loadMoreEmbeddedSubtitles({ seeked: true });
          return;
        }
      }
      nativeFallback();
    }).catch(() => nativeFallback()).finally(() => {
      if (indexedGapSeekRequest === attempt) indexedGapSeekRequest = null;
    });
  return true;
}
function openProgressiveSeekAt(target, { wasPlaying = !video.paused } = {}) {
  const section = readyProgressiveWindow(target);
  const snapshot = progressiveSeekReady;
  const context = progressiveSeekContext();
  if (!section || !snapshot || !context
    || !window.MediaSource?.isTypeSupported?.(snapshot.report.mime)
    || typeof video.requestVideoFrameCallback !== "function") return false;
  const previousUserMute = progressiveSeekOriginalMute;
  progressiveSeekController?.close();
  progressiveContinueController?.abort();
  progressiveBoundaryAttempt = null;
  progressiveMseLoader?.close?.();
  if (typeof cancelIndexedSeekAttempt === "function") cancelIndexedSeekAttempt();
  closeRemuxMseSession();
  cancelTranscodeStart();
  invalidateSubtitleFrameClock();
  const source = state.currentSource, transcode = state.transcodeContext;
  const loadId = playbackLoadRequestId;
  const oldMute = previousUserMute === null ? video.muted : previousUserMute;
  progressiveSeekOriginalMute = oldMute;
  pauseWithReason(video, "progressive-seek-open");
  video.muted = true;
  video.style.visibility = "";
  state.transcodeBaseOffsetSeconds = 0;
  state.transcodeRequestedStartSeconds = target;
  state.currentMs = target * 1000;
  const pending = { target, wasPlaying, priming: true, streamInstalled: true };
  state.pendingSeek = pending;
  video.dataset.progressive = "1";
  video.dataset.mode = "transcode";
  setPlayerLoading(18, "Seeking verified video section", formatTime(target * 1000));
  const ownsProgressive = () => progressiveSeekController === controller
    && progressiveMseLoader === loader && allowPreparedVideo(source)
    && state.currentSource === source && state.transcodeContext === transcode
    && playbackLoadRequestId === loadId && video.dataset.progressive === "1";
  const current = () => ownsProgressive() && state.pendingSeek === pending;
  const sameProgressiveSource = () => ownsProgressive()
    && (!state.pendingSeek || state.pendingSeek === pending);
  const requestWindow = async ({ segment, context: selected, signal }) => {
    if (!sameProgressiveSource() || selected.sourceKey !== context.sourceKey
      || selected.generation !== context.generation || signal.aborted)
      throw Error("Progressive source changed");
    const url = torrentMediaUrl(source, `/api/torrents/${encodeURIComponent(transcode.sessionId)}/files/${transcode.fileIndex}/progressive/window/${segment.id}?audio=${context.audioIndex}&audioMode=${encodeURIComponent(context.audioMode)}`);
    if (!url) throw Error("Progressive source changed");
    // A stalled HTTP body (not just MSE append/updateend) must have a finite
    // deadline. Otherwise appendNext awaits forever, keeping the single-flight
    // boundary recovery lock occupied after a long paused browser session.
    const boundedSignal = AbortSignal.any([signal, AbortSignal.timeout(8000)]);
    const response = await fetch(url, { signal: boundedSignal, cache: "no-store" });
    const proof = response.ok && sameProgressiveSource() && !boundedSignal.aborted
      ? progressiveWindowProof(response.headers, segment, {
        sessionId: transcode.sessionId, fileIndex: transcode.fileIndex,
        audioIndex: context.audioIndex, audioMode: context.audioMode,
      }) : null;
    if (!proof) {
      try { void response.body?.cancel().catch(() => {}); } catch {}
      throw Error("Verified section unavailable or timeline changed");
    }
    const buffer = new Uint8Array(await response.arrayBuffer());
    if (!sameProgressiveSource() || boundedSignal.aborted || buffer.byteLength !== proof.length)
      throw Error("Incomplete indexed section");
    return { segmentId: segment.id, sourceKey: context.sourceKey,
      generation: context.generation, audioIndex: context.audioIndex,
      audioMode: context.audioMode, startSeconds: proof.startSeconds, endSeconds: proof.endSeconds,
      mediaStartSeconds: proof.mediaStartSeconds, timelineOffsetSeconds: proof.timelineOffsetSeconds,
      initHash: proof.initHash, contentType: selected.mime,
      complete: true, verified: true, initVerified: true, bytes: buffer };
  };
  const loader = createStandaloneProgressiveMseLoader({ video, requestWindow,
    assignSource: objectUrl => {
      if (!current()) throw Error("Progressive source changed");
      video.__lvlPrepareTorrentPauseAttachment?.(!pending.wasPlaying);
      video.__lvlLoadGeneration = (Number(video.__lvlLoadGeneration) || 0) + 1;
      video.src = objectUrl;
      video.__lvlCaptureTorrentPauseAttachment?.();
    },
  });
  const controller = createProgressiveSeekController({
    video, getContext: progressiveSeekContext, loadWindow: loader,
    isVisible: () => video.style.visibility !== "hidden",
    // Begin muted decode ONLY after the verified new MSE source/section has
    // been attached; priming the old media before the window GET completed
    // could leave the new SourceBuffer paused with no presented-frame event.
    seekVideo: async ({ video: element, localSeconds, signal }) => {
      if (signal.aborted) throw Error("Progressive seek cancelled");
      element.currentTime = localSeconds;
      await element.play();
    },
  });
  progressiveMseLoader = loader;
  progressiveSeekController = controller;
  const retireSupersededProgressive = () => {
    // A new source may have claimed the same video before an old held decoder
    // promise settles. Release the exact retired controller, not the
    // successor's video.dataset, mute preference, pending seek or frame gate.
    if (progressiveSeekController !== controller) return;
    controller.close();
    loader.close();
    progressiveSeekController = null;
    progressiveMseLoader = null;
  };
  void controller.seek(snapshot.report, target).then(result => {
    if (!current() || progressiveSeekController !== controller) {
      retireSupersededProgressive();
      return;
    }
    if (!result?.ok) {
      controller.close(); loader.close();
      progressiveSeekController = null; progressiveMseLoader = null;
      video.muted = oldMute;
      progressiveSeekOriginalMute = null;
      if (!readyIndexedVideo() || !openIndexedSeekAt(target, { wasPlaying: pending.wasPlaying }))
        void openTranscodeAt(target, { wasPlaying: pending.wasPlaying, forceNative: true });
      return;
    }
    state.pendingSeek = null;
    state.currentMs = target * 1000;
    video.muted = oldMute;
    progressiveSeekOriginalMute = null;
    sourceFrameGate = null;
    video.style.visibility = "";
    frame.classList.remove("source-transition");
    clearTranscodeSeekFrame();
    subtitlePresentedFrame = { src: video.src, base: 0, seconds: result.absoluteSeconds };
    hideLoadingForBufferedSeek();
    renderSubtitles();
    schedulePresentedSubtitleFrame();
    updateCompatControls();
    // Like a native or warm seek, a verified standalone GOP can end paused.
    // The scheduler deduplicates an already queued check for this position.
    if (typeof audioSync !== "undefined" && audioSync.key) scheduleAudioSync(400);
    if (!pending.wasPlaying) pauseWithReason(video, "progressive-frame-paused-intent");
    else if (video.paused) {
      const ownsResume = preparedPlayOwnerCurrent(source, transcode, loadId, ownsProgressive);
      void video.play().catch(() => { if (ownsResume()) void recoverPlayback("error"); });
    }
    if (pending.wasPlaying) continueProgressiveOrRecover({ force: true });
  }).catch(() => {
    if (!current()) {
      retireSupersededProgressive();
      return;
    }
    video.muted = oldMute;
    progressiveSeekOriginalMute = null;
    controller.close(); loader.close();
    progressiveSeekController = null; progressiveMseLoader = null;
    if (!readyIndexedVideo() || !openIndexedSeekAt(target, { wasPlaying: pending.wasPlaying }))
      void openTranscodeAt(target, { wasPlaying: pending.wasPlaying, forceNative: true });
  });
  // The controller primes the freshly attached MSE source while muted and
  // restores the user's original play/pause intent after real frame proof.
  loadMoreEmbeddedSubtitles({ seeked: true });
  return true;
}
let remuxMseWarmSeek = null;
// A failed HEVC MSE decoder is never tried again in the same source load.
// Reopening a different Watch owner is the only way to make a new attempt;
// ordinary native copy stays the one-way fallback.
let rejectedOriginalHevcMseOwner = null;
// Original-copy HEVC MSE is on by default on Android (see remux-mse.js). A
// comparison run can turn it off for the page with
// window.__LVL_EXPERIMENTAL_ORIGINAL_HEVC_MSE = false.

function cancelRemuxMseWarmSeek() {
  const warm = remuxMseWarmSeek;
  remuxMseWarmSeek = null;
  if (!warm) return;
  if (warm.frameId !== null && typeof video.cancelVideoFrameCallback === "function")
    video.cancelVideoFrameCallback(warm.frameId);
  window.clearTimeout(warm.timer);
  if (warm.pending === state.pendingSeek) state.pendingSeek = null;
  // Cleanup belongs to the exact source/load/window that armed the frame
  // gate. An obsolete A cannot reset B's overlay or mute on cancellation.
  if (warmSeekOwnsAttachment(warm)) {
    frame.classList.remove("is-sync-preroll");
    if (warm.overlay) {
      if (warm.previousOverlayAriaHidden === null) warm.overlay.removeAttribute("aria-hidden");
      else warm.overlay.setAttribute("aria-hidden", warm.previousOverlayAriaHidden);
    }
    video.muted = warm.wantedMuted;
  }
}

function warmSeekOwnsAttachment(warm) {
  return Boolean(warm && remuxMseSession === warm.session && warm.src === video.src
    && state.currentSource === warm.source && state.transcodeContext === warm.context
    && playbackLoadRequestId === warm.loadId && video.__lvlLoadGeneration === warm.generation);
}

function warmSeekOwnsTarget(warm) {
  return warmSeekOwnsAttachment(warm)
    && state.transcodeBaseOffsetSeconds === warm.base
    && state.transcodeContext?.audioIndex === warm.audioIndex
    && state.selectedAudioTrack === warm.selectedAudio;
}

export async function takeR003AppendDiagnostic() {
  const session = remuxMseSession;
  if (!session || video.src !== session.objectUrl) return null;
  const capture = await session.takeAppendDiagnostic();
  return remuxMseSession === session && video.src === session.objectUrl ? capture : null;
}

// A settled attached decoder may survive a rejected copy-origin preflight.
// This receipt describes the installed media, not the proposed audio context.
let heldPreflightDecoder = null;
function decoderReceiptOwnsAttachment(receipt) {
  if (!receipt || state.currentSource !== receipt.source
    || playbackLoadRequestId !== receipt.loadId || video.__lvlLoadGeneration !== receipt.generation
    || video.src !== receipt.src || video.currentSrc !== receipt.src
    || video.dataset.mode !== "transcode" || state.transcodeBaseOffsetSeconds !== receipt.base) return false;
  if (receipt.remux) return remuxMseSession === receipt.remux
    && receipt.remux.objectUrl === receipt.src && video.dataset.progressive !== "1";
  const win = progressiveMseLoader?.currentWindow;
  return video.dataset.progressive === "1" && progressiveMseLoader === receipt.loader
    && progressiveSeekController === receipt.controller
    && win?.id === receipt.windowId && win?.initHash === receipt.initHash;
}
function heldDecoderMatchesRemux(mse, source, context, loadId) {
  const hold = heldPreflightDecoder, receipt = hold?.receipt;
  return Boolean(receipt && receipt.remux === mse && receipt.source === source
    && receipt.context === context && receipt.loadId === loadId
    && remuxMseSession === mse && state.currentSource === source
    && playbackLoadRequestId === loadId && video.src === receipt.src
    && video.__lvlLoadGeneration === receipt.generation
    && state.transcodeContext === hold.context
    && (hold.rollback ? !state.pendingSeek : state.pendingSeek === hold.attempt?.pending));
}
function heldDecoderOwnsRemux(mse, source, context, loadId) {
  return heldDecoderMatchesRemux(mse, source, context, loadId)
    && decoderReceiptOwnsAttachment(heldPreflightDecoder.receipt);
}
export function playerDecoderRollbackReceiptCurrent(receipt) {
  if (!decoderReceiptOwnsAttachment(receipt)
    || (state.transcodeContext !== receipt.context
      && !(heldPreflightDecoder?.receipt === receipt
        && heldPreflightDecoder.context === state.transcodeContext))
    || video.error || video.ended || video.seeking || video.readyState < 2
    || !Number.isFinite(video.currentTime) || Math.abs(video.currentTime - receipt.localClock) > 0.25
    || !isPlayerTimeBuffered(video.currentTime)) return false;
  if (receipt.remux)
    return !receipt.remux.needsResumeRefresh && receipt.remux.contains(video.currentTime);
  return !progressiveContinueController && !progressiveBoundaryAttempt;
}
export function capturePlayerDecoderRollbackReceipt() {
  if (state.pendingSeek || sourceFrameGate || playerTimelineAwaitingFrame
    || remuxMseWarmSeek || transcodeStartAttempt || recoveryBusy || recoveryDisplayPhase
    || !video.src?.startsWith("blob:")) return null;
  const common = { source: state.currentSource, context: state.transcodeContext,
    loadId: playbackLoadRequestId, generation: video.__lvlLoadGeneration,
    src: video.src, base: state.transcodeBaseOffsetSeconds, localClock: video.currentTime };
  const win = progressiveMseLoader?.currentWindow;
  const receipt = remuxMseSession ? { ...common, remux: remuxMseSession }
    : win && progressiveSeekController ? { ...common, loader: progressiveMseLoader,
      controller: progressiveSeekController, windowId: win.id, initHash: win.initHash } : null;
  return playerDecoderRollbackReceiptCurrent(receipt) ? Object.freeze(receipt) : null;
}
function retirePreviousDecoderForTranscode() {
  if (typeof cancelIndexedSeekAttempt === "function") cancelIndexedSeekAttempt();
  delete video.dataset.indexed;
  if (video.dataset.progressive === "1") {
    progressiveContinueController?.abort();
    progressiveBoundaryAttempt = null;
    progressiveSeekController?.close();
    progressiveMseLoader?.close?.();
    progressiveSeekController = null;
    progressiveMseLoader = null;
    if (progressiveSeekOriginalMute !== null) {
      video.muted = progressiveSeekOriginalMute;
      progressiveSeekOriginalMute = null;
    }
    delete video.dataset.progressive;
  }
  closeRemuxMseSession();
}
function closeRemuxMseSession() {
  cancelRemuxMseWarmSeek();
  heldPreflightDecoder = null;
  const previous = remuxMseSession;
  remuxMseSession = null;
  previous?.close();
}

// Each installed native-copy startup attempt (including a bounded transient
// retry) owns its own ticket. An FFprobe response may arrive on either side
// of complete(); only successful completion of that exact attempt can promote.
function armLateAndroidCopyMseRefinement(attempt) {
  const context = attempt.ownerContext;
  const source = attempt.ownerSource;
  const nativeSrc = attempt.installedSrc;
  if (!(window.LvlAndroid || /\bLVL-Android\//.test(window.navigator?.userAgent || ""))
    || transcodeStartAttempt !== attempt || state.currentMediaProbe
    || source?.kind !== "torrent" || !context?.copyVideo || context.forceH264
    || !remuxMseCacheAllowed || remuxMseSession
    || video.dataset.mode !== "transcode" || video.dataset.indexed === "1"
    || video.dataset.progressive === "1" || !attempt.pending.streamInstalled
    || !/^https?:\/\//.test(nativeSrc) || video.src !== nativeSrc
    || new URL(nativeSrc).searchParams.get("video") !== "copy") return null;
  const frameGeneration = Number(video.__lvlLoadGeneration) || 0;
  const audioIndex = context.audioIndex;
  const selectedAudio = state.selectedAudioTrack;
  const outputMode = normalizeAudioMode(audioOutputMode);
  const deadline = Date.now() + 30_000;
  let retired = false;
  let completed = false;
  let completeSerial = -1;
  let pauseSerial = -1;
  let pendingMedia = null;
  const cancel = () => {
    if (retired) return;
    retired = true;
    pendingMedia = null;
    video.removeEventListener("pause", cancel);
    video.removeEventListener("seeking", cancel);
    if (activeLateAndroidCopyRefinement === ticket) activeLateAndroidCopyRefinement = null;
  };
  const promote = (media) => {
    if (!completed || retired) return false;
    const current = activeLateAndroidCopyRefinement === ticket
      && Date.now() <= deadline
      && transcodeStartAttempt === null && state.pendingSeek === null
      // cancelTranscodeStart increments once for successful complete(); any
      // later seek/retry/replacement increments it again and revokes this owner.
      && transcodeStartSerial === completeSerial
      && recoveryPauseSerial === pauseSerial
      && playbackLoadRequestId === attempt.ownerLoadId
      && state.currentSource === source && state.transcodeContext === context
      && context.audioIndex === audioIndex && state.selectedAudioTrack === selectedAudio
      && normalizeAudioMode(audioOutputMode) === outputMode
      && context.copyVideo && !context.forceH264 && remuxMseCacheAllowed
      && (Number(video.__lvlLoadGeneration) || 0) === frameGeneration
      && state.currentMediaProbe === media
      && !remuxMseSession && video.src === nativeSrc && video.currentSrc === nativeSrc
      && video.dataset.mode === "transcode" && video.dataset.indexed !== "1"
      && video.dataset.progressive !== "1" && !state.scrubbing && !video.seeking
      && !video.paused && !video.error && video.readyState >= 2
      && canUseRemuxMse({ video, media, context });
    const position = current ? absolutePlaybackSeconds() : NaN;
    cancel();
    if (!current || !Number.isFinite(position) || position < 0) return false;
    // Reuse verified copied-keyframe seek and existing one-way MSE -> native
    // failure fallback. Retire before opening; it cannot re-promote a failure.
    void restartTranscodeAt(position, { wasPlaying: true });
    return true;
  };
  const ticket = {
    finishing: false,
    cancel,
    refine(media) {
      if (retired || Date.now() > deadline) { cancel(); return false; }
      if (!completed) {
        pendingMedia = media;
        return true; // Wait for THIS attempt's successful complete(), not a timer.
      }
      return promote(media);
    },
    completed() {
      if (retired || !ticket.finishing) return;
      completed = true;
      completeSerial = transcodeStartSerial;
      pauseSerial = recoveryPauseSerial;
      if (video.paused || video.error) { cancel(); return; }
      // Only after the startup play promise and decoder are ready. No startup
      // play/load/pause event can prematurely revoke the ticket.
      video.addEventListener("pause", cancel);
      video.addEventListener("seeking", cancel);
      if (pendingMedia) promote(pendingMedia);
    },
  };
  activeLateAndroidCopyRefinement?.cancel();
  activeLateAndroidCopyRefinement = ticket;
  return ticket;
}

export function fallbackActiveRemuxMseToNative({ wasPlaying = playerIsPlaying() } = {}) {
  const mse = remuxMseSession;
  // This is an error from the CURRENT MSE media element, not a cached seek
  // miss, an old source, or a user-directed pause. Never reopen unrelated media.
  if (!mse || video.dataset.mode !== "transcode" || video.src !== mse.objectUrl
    || !state.transcodeContext?.baseUrl || state.currentSource?.kind !== "torrent") return false;
  const position = absolutePlaybackSeconds();
  void openTranscodeAt(position, { wasPlaying, forceNative: true });
  return true;
}

// An idle session can expire while the browser/tab is suspended, even though
// the old decoded frame is still displayed. Retrying its stale session ID
// cannot repair that source. Resolve the SAME saved magnet/file only when the
// backend specifically reports session expiry; no arbitrary 404 retries.
function isExpiredTorrentPlaybackSession(error) {
  return [404, 410].includes(Number(error?.httpStatus ?? error?.status))
    && /(?:torrent session not found or expired|source session has expired)/i.test(String(error?.message || ""));
}

function reconnectExpiredTorrentPlayback(error, { source, target, isCurrent, wasPlaying, onPreflightFailure } = {}) {
  if (!isExpiredTorrentPlaybackSession(error) || !isCurrent?.()
    || !wasPlaying || onPreflightFailure
    || source?.kind !== "torrent" || !Number.isInteger(Number(source.fileIndex))
    || !libraryEntryById(source.libraryId)?.magnet) return false;
  // Validate the immutable saved row before retiring the old seek or
  // changing recovery state. The existing owned floating route may be hidden.
  const retry = currentTorrentRetry(source, target, sourceVideoQuality(source), {
    allowHidden: true,
    beforeRetry: () => {
      cancelTranscodeStart();
      recoveryPlaybackRequested = true;
      setPlayerLoading(18, "Reconnecting playback");
    },
  });
  return retry() !== false;
}

function seekInsideRemuxMse(target) {
  const session = remuxMseSession;
  const base = state.transcodeBaseOffsetSeconds;
  const local = target - base;
  // A second drag or seek button may supersede a still-awaiting presented
  // frame from THIS exact MSE source. It is safe to cancel that old frame
  // callback and retarget the same SourceBuffer. A real decoder replacement
  // or unrelated priming attempt must still take the normal restart path.
  const currentWarm = remuxMseWarmSeek;
  const supersedingOwnWarm = warmSeekOwnsTarget(currentWarm)
    && state.pendingSeek === currentWarm.pending && currentWarm.pending?.priming;
  if (!session || video.dataset.mode !== "transcode" || video.currentSrc !== video.src
    || (session.objectUrl && session.objectUrl !== video.src)
    || video.error || typeof video.requestVideoFrameCallback !== "function"
    || !Number.isFinite(local) || !session.contains(local)
    || session.requiresFreshCopySeek?.(local)
    || (state.pendingSeek?.priming && !supersedingOwnWarm)) return false;
  // A duplicate commit cannot improve an already-owned destination. Keep the
  // same frame callback, timeout and latest pause intent, rather than issuing
  // another native seek into the same SourceBuffer.
  if (supersedingOwnWarm && currentWarm.pending.target === target) return true;
  const wasPlaying = supersedingOwnWarm ? currentWarm.pending.wasPlaying : playerIsPlaying();
  session.cancelCopiedH264RestoreForBufferedSeek?.();
  cancelRemuxMseWarmSeek();
  invalidateSubtitleFrameClock();
  const source = state.currentSource;
  const context = state.transcodeContext;
  const loadId = playbackLoadRequestId;
  const src = video.src;
  const pending = { target, wasPlaying, priming: true, streamInstalled: true };
  const overlay = $("#subtitle-overlay");
  const warm = { session, pending, src, source, context, loadId,
    generation: video.__lvlLoadGeneration, base, audioIndex: context?.audioIndex,
    selectedAudio: state.selectedAudioTrack,
    frameId: null, timer: 0,
    wantedMuted: playerWantsMuted(), overlay,
    previousOverlayAriaHidden: overlay?.getAttribute("aria-hidden") ?? null };
  remuxMseWarmSeek = warm;
  state.pendingSeek = pending;
  state.currentMs = target * 1000;
  frame.classList.add("is-sync-preroll");
  overlay?.setAttribute("aria-hidden", "true");
  video.muted = true;
  const current = () => remuxMseWarmSeek === warm && state.pendingSeek === pending
    && warmSeekOwnsTarget(warm);
  const finish = mediaTime => {
    if (!current() || video.currentSrc !== src || video.readyState < 2 || video.error
      || video.seeking || !Number.isFinite(mediaTime)
      || mediaTime + 0.12 < local) return false;
    // Any MSE decoder can report a queued frame from the old higher position
    // after a backward seek. A lower bound alone cannot prove recovery,
    // including for original HEVC and encoded H.264 windows.
    const clock = Number(video.currentTime);
    if (!Number.isFinite(clock) || mediaTime > Math.max(local, clock) + 0.25) return false;
    const resumeAfterSeek = pending.wasPlaying && video.paused;
    subtitlePresentedFrame = { src, base, seconds: base + mediaTime };
    cancelRemuxMseWarmSeek();
    state.currentMs = (base + mediaTime) * 1000;
    renderSubtitles();
    if (!pending.wasPlaying) pauseWithReason(video, "warm-frame-paused-intent");
    finishPlayerLoading();
    updateCompatControls();
    schedulePresentedSubtitleFrame();
    if (audioSync.key) scheduleAudioSync(400);
    // Resume may have been requested while this paused seek was priming.
    if (resumeAfterSeek && !state.pendingSeek && remuxMseSession === session
      && state.currentSource === source && state.transcodeContext === context
      && playbackLoadRequestId === loadId && video.src === src) resumePlayback();
    return true;
  };
  const nextFrame = () => {
    if (!current()) return;
    warm.frameId = video.requestVideoFrameCallback((_now, metadata) => {
      warm.frameId = null;
      if (!current()) return;
      if (!finish(Number(metadata?.mediaTime))) nextFrame();
    });
  };
  // This exact position is already in the MSE SourceBuffer. Frame-gate the
  // subtitles/audio, but never show the logo for a genuine warm seek.
  hideLoadingForBufferedSeek();
  renderSubtitles();
  updateCompatControls();
  nextFrame();
  try { video.currentTime = local; }
  catch { scheduleTranscodeSeek(target, { forceNative: true }); return true; }
  warm.timer = window.setTimeout(() => {
    if (!current()) return;
    scheduleTranscodeSeek(target, { forceNative: true });
  }, 10_000);
  if (pending.wasPlaying) void video.play().catch(() => {
    if (!current()) return;
    scheduleTranscodeSeek(target, { forceNative: true });
  });
  return true;
}

export function cancelTranscodeStart({ preservePending = false, preserveDecoderHold = false,
  concealSupersededFrame = false } = {}) {
  if (!preserveDecoderHold) heldPreflightDecoder = null;
  if (typeof clearFailedCopySeekAdvisory === "function") clearFailedCopySeekAdvisory();
  // A successful native-copy complete() deliberately advances this serial once
  // before the late-probe ticket is consulted. Every OTHER cancellation,
  // including a later seek/retry/source change, retires that ticket.
  if (!transcodeStartAttempt?.lateCopyRefinement?.finishing)
    activeLateAndroidCopyRefinement?.cancel();
  transcodeStartSerial += 1;
  const attempt = transcodeStartAttempt;
  transcodeStartAttempt = null;
  if (!attempt) return;
  attempt.cacheTakeover?.retired();
  attempt.controller.abort("new playback request");
  if (attempt.frameId !== null && typeof video.cancelVideoFrameCallback === "function")
    video.cancelVideoFrameCallback(attempt.frameId);
  if (attempt.watchdog) window.clearTimeout(attempt.watchdog);
  if (attempt.retryTimer) window.clearTimeout(attempt.retryTimer);
  if (attempt.timeupdate) video.removeEventListener("timeupdate", attempt.timeupdate);
  if (attempt.loadeddata) video.removeEventListener("loadeddata", attempt.loadeddata);
  const ownsSharedMedia = state.currentSource === attempt.ownerSource
    && state.transcodeContext === attempt.ownerContext
    && playbackLoadRequestId === attempt.ownerLoadId
    && (!attempt.installedSrc || (video.src === attempt.installedSrc
      && (attempt.installedGeneration === undefined || video.__lvlLoadGeneration === attempt.installedGeneration)));
  if (ownsSharedMedia) {
    // A retarget can retire an installed native decoder before loadeddata,
    // or while its hidden GOP is advancing. Keep that unaccepted attachment
    // concealed until the replacement installs its own source gate. Ordinary
    // successful completion must still remove the preroll concealment.
    if ((preservePending || concealSupersededFrame) && state.pendingSeek === attempt.pending
      && attempt.pending.streamInstalled && attempt.installedSrc
      && !attempt.installedSrc.startsWith("blob:") && typeof sourceFrameGate !== "undefined") {
      sourceFrameGate = { src: video.src, source: state.currentSource, context: state.transcodeContext,
        loadId: playbackLoadRequestId, generation: video.__lvlLoadGeneration, retired: true };
      video.style.visibility = "hidden";
      frame.classList.add("source-transition");
      // An unaccepted native HEVC copy has no rollback authority. Hiding it
      // does not cancel its HTML media request or release the old producer.
      // Detach only this exact abandoned native window before the next probe;
      // keep concealment and the user's preserved seek intent.
      if (attempt.nativeHevcCopy === true && video.dataset.mode === "transcode"
        && !video.dataset.objectUrl) {
        video.__lvlRetireTorrentPause?.();
        video.__lvlLoadGeneration = (Number(video.__lvlLoadGeneration) || 0) + 1;
        video.removeAttribute("src");
        sourceFrameGate.src = video.src;
        sourceFrameGate.generation = video.__lvlLoadGeneration;
        video.load();
      }
    }
    frame.classList.remove("is-sync-preroll");
    if (attempt.overlay) {
      if (attempt.previousOverlayAriaHidden === null) attempt.overlay.removeAttribute("aria-hidden");
      else attempt.overlay.setAttribute("aria-hidden", attempt.previousOverlayAriaHidden);
    }
    if (attempt.mutedForPreroll) video.muted = attempt.wantedMuted;
  }
  if (state.pendingSeek === attempt.pending) {
    if (!preservePending) state.pendingSeek = null;
    else if (ownsSharedMedia) attempt.pending.restartAfterCancellation = {
      source: state.currentSource, context: state.transcodeContext,
      loadId: playbackLoadRequestId, src: video.src, generation: video.__lvlLoadGeneration,
    };
  }
  if (attempt.startupAvailability) updateStartupProbeAvailability(attempt);
}

// Only complete() of an installed native copy window establishes this owner.
// A readyState alone, a requested clock and a codec capability are not proof
// that the old decoder was accepted.
let acceptedNativeCopyOwner = null;
let failedCopySeekAdvisory = null;

function forgetAcceptedNativeCopy() {
  acceptedNativeCopyOwner = null;
}

function rememberAcceptedNativeCopy(attempt, query) {
  if (query.get("video") !== "copy" || !attempt.installedSrc
    || state.pendingSeek !== attempt.pending || !attempt.pending.streamInstalled
    || video.src !== attempt.installedSrc || video.currentSrc !== attempt.installedSrc || video.readyState < 2
    || video.error || video.dataset.objectUrl) return;
  acceptedNativeCopyOwner = {
    source: attempt.ownerSource, context: attempt.ownerContext,
    loadId: attempt.ownerLoadId, generation: video.__lvlLoadGeneration,
    src: attempt.installedSrc, base: state.transcodeBaseOffsetSeconds,
    audioIndex: query.get("audio"), audioMode: query.get("audioMode"),
  };
}

function ownsAcceptedNativeCopy(owner) {
  return Boolean(owner && acceptedNativeCopyOwner === owner
    && state.currentSource === owner.source && state.transcodeContext === owner.context
    && playbackLoadRequestId === owner.loadId && video.__lvlLoadGeneration === owner.generation
    && video.src === owner.src && video.currentSrc === owner.src
    && state.transcodeBaseOffsetSeconds === owner.base
    && String(Number.isInteger(owner.context.audioIndex) ? owner.context.audioIndex : state.selectedAudioTrack || 0) === owner.audioIndex
    && String(state.selectedAudioTrack || 0) === owner.audioIndex
    && normalizeAudioMode(audioOutputMode) === owner.audioMode
    && video.dataset.mode === "transcode" && video.dataset.indexed !== "1"
    && video.dataset.progressive !== "1" && !video.dataset.objectUrl && !remuxMseSession);
}

function captureRetainedNativeCopy() {
  const owner = acceptedNativeCopyOwner;
  // Do not bypass a real source/resume frame gate or recover a disconnected,
  // ended or still-priming decoder. Require a usable native buffered range.
  if (!ownsAcceptedNativeCopy(owner) || sourceFrameGate || playerTimelineAwaitingFrame
    || recoveryBusy || recoveryDisplayPhase || video.ended || video.seeking
    || !nativeTranscodeHasBufferedContinuation()) return null;
  return { owner, localClock: video.currentTime, frameGeneration: subtitleFrameGeneration };
}

function clearFailedCopySeekAdvisory({ restoreFocus = false } = {}) {
  const ticket = failedCopySeekAdvisory;
  if (!ticket) return;
  failedCopySeekAdvisory = null;
  ticket.stopAutoDismiss?.();
  const overlay = $("#video-loading");
  const shouldRestore = restoreFocus && tvWatchOnly() && viewActive("watch") && overlay?.contains(document.activeElement);
  if (overlay?.classList.contains("is-seek-advisory")) {
    overlay.classList.remove("is-seek-advisory", "is-error");
    overlay.hidden = true;
    state.loadingDetail = "";
    const actions = $("#video-loading-actions");
    if (actions) actions.hidden = true;
  }
  const dismiss = $("#player-dismiss-seek-failure");
  if (dismiss) dismiss.hidden = true;
  if (shouldRestore) {
    const previous = ticket.previousFocus;
    const target = previous && !previous.disabled && previous.getClientRects().length ? previous : $("#compat-play");
    target?.focus({ preventScroll: true });
  }
}

function ownsFailedCopySeekAdvisory(ticket) {
  return failedCopySeekAdvisory === ticket && transcodeStartSerial === ticket.serial
    && !video.error && !state.pendingSeek && (ticket.decoderReceipt
      ? state.transcodeContext === ticket.decoderReceipt.context
        && decoderReceiptOwnsAttachment(ticket.decoderReceipt)
      : ownsAcceptedNativeCopy(ticket.owner));
}

// Retire only the advisory's actual failed decoder. An error from newer media
// still belongs to the ordinary error path; a queued event with no MediaError
// says nothing about the retained decoder.
function retireFailedCopySeekForMediaError() {
  const ticket = failedCopySeekAdvisory;
  if (!ticket || !video.error) return false;
  const ownsMedia = ticket.decoderReceipt
    ? state.transcodeContext === ticket.decoderReceipt.context
      && decoderReceiptOwnsAttachment(ticket.decoderReceipt)
    : ownsAcceptedNativeCopy(ticket.owner);
  clearFailedCopySeekAdvisory();
  if (!ownsMedia) return false;
  forgetAcceptedNativeCopy();
  if (!video.paused || state.pendingSeek || recoveryPlaybackRequested) return false;
  setPlayerLoading(100, "Video synchronization unavailable",
    "The previous video is no longer playable. Retry or choose another source.", { error: true });
  return true;
}

function retainNativeCopyAfterFailedSeek(attempt, retained) {
  if (!retained || transcodeStartAttempt !== attempt || state.pendingSeek !== attempt.pending
    || attempt.pending.streamInstalled || attempt.installedSrc
    || !ownsAcceptedNativeCopy(retained.owner) || sourceFrameGate || playerTimelineAwaitingFrame
    || recoveryBusy || recoveryDisplayPhase || video.ended || video.seeking
    || subtitleFrameGeneration !== retained.frameGeneration
    || Math.abs(video.currentTime - retained.localClock) > 0.25
    || !nativeTranscodeHasBufferedContinuation()) return false;

  return finishRetainedCopySeek(attempt, { owner: retained.owner });
}
function finishRetainedCopySeek(attempt, { owner = null, decoderReceipt = null } = {}) {
  const { target, wasPlaying } = attempt.pending;
  // Retire only this rejected preflight. The prior URL, base, audio, decode
  // queues and subtitle frame evidence have never been replaced.
  cancelTranscodeStart();
  clearTranscodeSeekFrame();
  clearBufferingTimer();
  rememberPlayerDisplaySeconds(absolutePlaybackSeconds());
  refreshSubtitleClockForInteraction();
  recoveryWaitingSince = null;
  recoveryLastPosition = -1;
  recoveryLastMotionAt = Date.now();
  recoveryMotionAnchorRequired = true; // no seek/progress credit
  recoveryPlaybackRequested = Boolean(wasPlaying);
  const pauseSerial = ++recoveryPauseSerial;

  const detail = `Could not reach ${formatTime(target * 1000)}. The previous video position was retained. Retry this seek or choose another source.`;
  setPlayerLoading(100, "Seek unavailable", detail, { error: true });
  // This is an actionable seek advisory on ready media, not a stalled load.
  state.loadingProgress = 100;
  const overlay = $("#video-loading");
  overlay?.classList.add("is-seek-advisory");
  overlay?.style.setProperty("--progress", "100");
  const dismiss = $("#player-dismiss-seek-failure");
  if (dismiss) dismiss.hidden = false;
  const ticket = { owner, decoderReceipt, serial: transcodeStartSerial, target };
  failedCopySeekAdvisory = ticket;
  if (tvWatchOnly() && overlay) {
    const active = document.activeElement;
    ticket.previousFocus = frame.contains(active) && !overlay.contains(active) ? active : null;
    ticket.stopAutoDismiss = armTvSeekAdvisory(overlay, {
      owns: () => viewActive("watch") && !overlay.hidden && overlay.classList.contains("is-seek-advisory")
        && ownsFailedCopySeekAdvisory(ticket),
      dismiss: () => clearFailedCopySeekAdvisory(),
    });
  }
  playbackMetrics?.record("copy-seek-rejected-retained-window", {
    targetSeconds: target, retainedSeconds: absolutePlaybackSeconds(), wantsPlay: Boolean(wasPlaying),
  });
  renderSubtitles();
  schedulePresentedSubtitleFrame();
  loadMoreEmbeddedSubtitles({ seeked: true });
  if (audioSync.key) scheduleAudioSync(400);

  if (wasPlaying) {
    // No new media request or currentTime assignment. A late resume rejection
    // must not alter a newer seek, source or Pause.
    const onRejected = () => {
      if (!ownsFailedCopySeekAdvisory(ticket) || recoveryPauseSerial !== pauseSerial || !video.paused) return;
      recoveryPlaybackRequested = false;
      noteTranscodePause();
      state.loadingDetail = detail + " Press Play to resume the previous position.";
      renderRecoveryOverlay();
      updateCompatControls();
    };
    try { void Promise.resolve(video.play()).catch(onRejected); }
    catch { onRejected(); }
  } else {
    pauseWithReason(video, "retained-copy-paused-intent");
    noteTranscodePause();
  }
  updateCompatControls();
  return true;
}

export function setPlayerMutePreference(muted) {
  if (transcodeStartAttempt?.mutedForPreroll) {
    transcodeStartAttempt.wantedMuted = Boolean(muted);
    video.muted = true;
  } else if (remuxMseWarmSeek) {
    remuxMseWarmSeek.wantedMuted = Boolean(muted);
    video.muted = true;
  } else video.muted = Boolean(muted);
}

export async function setVolumeFromControls(value) {
  const percent = Number(value);
  const applied = setPlayerVolumePercent(video, percent);
  setPlayerMutePreference(percent === 0);
  updateCompatControls();
  updateFloatingControls();
  if (!await applied) {
    updateCompatControls();
    updateFloatingControls();
    toast("Volume boost is unavailable for this video");
  }
}

// Caption time follows the frame actually presented, not an HTMLMediaElement
// clock that may run ahead of its decoder after a long pause or copied seek.
let subtitlePresentedFrame = null;
let subtitleFrameRequestId = null;
let subtitleFrameGeneration = 0;
let subtitleLastPaintMs = -Infinity;
function invalidateSubtitleFrameClock() {
  subtitleFrameGeneration += 1;
  subtitlePresentedFrame = null;
  subtitleLastPaintMs = -Infinity;
  if (subtitleFrameRequestId !== null && typeof video.cancelVideoFrameCallback === "function")
    video.cancelVideoFrameCallback(subtitleFrameRequestId);
  subtitleFrameRequestId = null;
}
export function presentedSubtitleSeconds() {
  const presented = subtitlePresentedFrame;
  if (!presented || state.pendingSeek || video.seeking || presented.src !== video.src
    || presented.base !== (video.dataset.mode === "transcode" ? state.transcodeBaseOffsetSeconds : 0)) return null;
  return presented.seconds;
}
function visibleSubtitleClockSeconds() {
  const playing = absolutePlaybackSeconds();
  const presented = presentedSubtitleSeconds();
  // Chromium may suppress frame callbacks across pause/resume, tab backgrounding
  // or audio-track replacement even as playback/timeupdate advances. Never keep
  // an old cue clock indefinitely when it has diverged from audible playback.
  return presented !== null && Math.abs(presented - playing) <= 1.25 ? presented : playing;
}
export function refreshSubtitleClockForInteraction() {
  state.currentMs = (typeof playerDisplaySeconds === "function"
    ? playerDisplaySeconds() : visibleSubtitleClockSeconds()) * 1000;
  subtitleRenderMemo.key = "";
}
function schedulePresentedSubtitleFrame() {
  if (subtitleFrameRequestId !== null || state.pendingSeek?.priming || typeof video.requestVideoFrameCallback !== "function") return;
  const generation = subtitleFrameGeneration;
  const src = video.src;
  const base = video.dataset.mode === "transcode" ? state.transcodeBaseOffsetSeconds : 0;
  const id = video.requestVideoFrameCallback((_now, metadata) => {
    if (subtitleFrameRequestId !== id) return;
    subtitleFrameRequestId = null;
    if (generation !== subtitleFrameGeneration || src !== video.src || state.pendingSeek?.priming) return;
    const mediaTime = Number(metadata?.mediaTime);
    if (Number.isFinite(mediaTime) && mediaTime >= 0) {
      const seconds = base + mediaTime;
      subtitlePresentedFrame = { src, base, seconds };
      if (!state.pendingSeek && Math.abs(seconds * 1000 - subtitleLastPaintMs) >= 80) {
        subtitleLastPaintMs = seconds * 1000;
        state.currentMs = seconds * 1000;
        renderSubtitles();
      }
    }
    schedulePresentedSubtitleFrame();
  });
  subtitleFrameRequestId = id;
}

export function playerWantsMuted() {
  return transcodeStartAttempt?.mutedForPreroll ? transcodeStartAttempt.wantedMuted
    : remuxMseWarmSeek ? remuxMseWarmSeek.wantedMuted : video.muted;
}

// A verified late refusal owns the entire current route, not just its loader.
export function blockCurrentVideoRoute(source, detail) {
  if (!source || state.currentSource !== source) return false;
  source.videoQualityAdmitted = false;
  cancelTranscodeStart({ concealSupersededFrame: true });
  clearWaitingTorrentSeek();
  retirePreviousDecoderForTranscode();
  state.pendingSeek = null;
  pauseWithReason(video, "video-route-refused");
  setPlayerLoading(100, "Video format unavailable", detail, { error: true });
  return true;
}

export async function openTranscodeAt(seconds, { wasPlaying = !video.paused, initialize = null, seekRetry = 0,
  onPreflightFailure = null, forceNative = false, verifySession = false, fallbackH264 = false,
  lateCopyRefinement = null, explicitSeek = false, rollbackDecoder = null, cacheTakeover = null } = {}) {
  const context = state.transcodeContext;
  if (!context?.baseUrl) return false;
  const qualityIntent = sourceVideoQuality(state.currentSource);
  if (!sourceQualityAdmitted(state.currentSource)
    || (qualityIntent !== "auto" && !explicitQualityContextMatches(state.currentSource, context))) return false;
  const currentVideoRoute = () => transcodeVideoRoute({ qualityIntent, media: state.currentMediaProbe,
    context, canConvert: serverCanConvertVideo(), canPlayType: mime => video.canPlayType(mime), fallbackH264 });
  const selectedRoute = qualityIntent === "original" ? null : currentVideoRoute();
  // Before touching the old decoder, reject an incompatible explicit-copy
  // reopen. This also fences stale callers that pass fallbackH264 directly.
  const originalQualityQuery = qualityIntent === "original" ? transcodeQuery(0,
    Number.isInteger(context.audioIndex) ? context.audioIndex : state.selectedAudioTrack || 0) : null;
  if (selectedRoute?.allowed === false || (originalQualityQuery && (fallbackH264 || !originalCopyQueryAllowed(originalQualityQuery, state.currentMediaProbe)))) {
    let survivingDecoder = null;
    if (onPreflightFailure && !initialize) {
      // The menu has already proposed a new audio context. An early refusal
      // must participate in the same rollback contract as a failed probe.
      // Retire a superseded, not-yet-installed attempt, not its old decoder.
      const predecessor = transcodeStartAttempt;
      if (predecessor && predecessor.ownerSource === state.currentSource
        && predecessor.ownerLoadId === playbackLoadRequestId
        && state.pendingSeek === predecessor.pending
        && !predecessor.pending.streamInstalled && !predecessor.installedSrc) {
        cancelTranscodeStart();
      }
      if (!state.pendingSeek && decoderReceiptOwnsAttachment(rollbackDecoder)) {
        heldPreflightDecoder = { receipt: rollbackDecoder, context, attempt: null, rollback: true };
        if (playerDecoderRollbackReceiptCurrent(rollbackDecoder)) {
          survivingDecoder = rollbackDecoder;
          clearTranscodeSeekFrame();
        } else heldPreflightDecoder = null;
      }
    }
    onPreflightFailure?.({ wasPlaying, retainedDecoder: survivingDecoder });
    setPlayerLoading(100, originalQualityQuery ? "Original video unavailable" : "Video route unavailable", selectedRoute?.allowed === false
      ? "This playback change has no verified compatible video route on this device. Retry or select another source."
      : "This playback change requires a supported original-video route. Change quality in Settings and start a new selection to allow conversion.", { error: true });
    return false;
  }
  const retained = explicitSeek && !initialize && !onPreflightFailure && !fallbackH264
    ? captureRetainedNativeCopy() : null;
  // Capture the old settled decoder before cancellation clears its receipt.
  // Audio switches pass the receipt from before the menu changed context;
  // a repeated same-context seek can inherit the held attachment.
  const previousDecoder = rollbackDecoder || capturePlayerDecoderRollbackReceipt()
    || heldPreflightDecoder?.receipt;
  if (!initialize && typeof preserveCurrentFrameForTranscodeSeek === "function")
    preserveCurrentFrameForTranscodeSeek();
  if (typeof clearWaitingTorrentSeek === "function") clearWaitingTorrentSeek();
  // Direct retry/reopen can supersede an installed, unaccepted native HEVC
  // window without going through the seek queue. Use the same exact-owner
  // retirement before capturing the new preflight's URL and generation.
  if (transcodeStartAttempt?.nativeHevcCopy === true)
    cancelTranscodeStart({ concealSupersededFrame: true });
  else cancelTranscodeStart();
  transcodePauseSnapshot = null;
  const serial = transcodeStartSerial;
  const source = state.currentSource;
  const loadId = playbackLoadRequestId;
  const durationSeconds = state.mediaDurationMs > 0 ? state.mediaDurationMs / 1000 : 0;
  const target = Math.max(0, durationSeconds ? Math.min(Number(seconds) || 0, Math.max(0, durationSeconds - 0.25)) : Number(seconds) || 0);
  const audioIndex = Number.isInteger(context.audioIndex) ? context.audioIndex : state.selectedAudioTrack || 0;
  const query = originalQualityQuery || transcodeQuery(target, audioIndex);
  if (originalQualityQuery) {
    query.set("start", target.toFixed(3));
    query.set("audio", String(audioIndex));
  }
  // A decoder-rejection retry asks for H264 without mutating the shared
  // context. Only the accepted, current URL commits the new codec policy.
  if (selectedRoute) {
    query.delete("video");
    query.delete("hevc");
    query.delete("av1");
    if (selectedRoute.videoMode) query.set("video", selectedRoute.videoMode);
    if (selectedRoute.hevc) query.set("hevc", "1");
    if (selectedRoute.av1) query.set("av1", "1");
  }
  const copySeek = target > 0 && query.get("video") === "copy";
  // Snapshot proven original-HEVC ownership before this cold seek can retire
  // the old attachment. Merely advertising HEVC capability is not sufficient.
  const preserveHevcMseWait = Boolean(explicitSeek && !initialize && !forceNative
    && !fallbackH264 && !onPreflightFailure && copySeek && query.get("hevc") === "1"
    && source?.kind === "torrent" && !video.error
    && remuxMseSession?.originalHevcPrerollJumpVerified === true
    && video.src === remuxMseSession.objectUrl && video.currentSrc === video.src
    && !(rejectedOriginalHevcMseOwner?.source === source
      && rejectedOriginalHevcMseOwner?.loadId === loadId));
  const preflightSrc = video.src, preflightGeneration = video.__lvlLoadGeneration;
  const preflightAudioIndex = context.audioIndex, preflightSelectedAudio = state.selectedAudioTrack;
  const controller = new AbortController();
  const pending = { target, wasPlaying: Boolean(wasPlaying), timer: 0, priming: true,
    streamInstalled: false };
  const attempt = { serial, controller, pending, frameId: null, watchdog: 0,
    traceStartedAt: playbackMetrics ? Date.now() : null,
    ownerSource: source, ownerContext: context, ownerLoadId: loadId,
    installedSrc: null,
    seekRetry, retryTimer: 0, retryScheduled: false,
    pendingCodecFallback: Boolean(fallbackH264),
    timeupdate: null, mutedForPreroll: false, wantedMuted: video.muted,
    overlay: null, previousOverlayAriaHidden: null };
  if (cacheTakeover && forceNative && !initialize) attempt.cacheTakeover = cacheTakeover;
  transcodeStartAttempt = attempt;
  state.pendingSeek = pending;
  let retainedDecoder = null;
  if (copySeek && !initialize && !fallbackH264 && decoderReceiptOwnsAttachment(previousDecoder)) {
    heldPreflightDecoder = { receipt: previousDecoder, context, attempt, rollback: false };
    if (playerDecoderRollbackReceiptCurrent(previousDecoder)) retainedDecoder = previousDecoder;
    else heldPreflightDecoder = null;
  }
  // An unproven/priming decoder is never offered as rollback. A verified old
  // attachment stays installed until the current copy-origin probe succeeds.
  if (!retainedDecoder) retirePreviousDecoderForTranscode();
  attempt.wantedMuted = video.muted;
  if (!video.paused) pauseWithReason(video, "transcode-open");
  state.currentMs = target * 1000;
  setPlayerLoading(18, "Seeking", formatTime(state.currentMs));
  renderSubtitles();
  updateCompatControls();
  const current = () => transcodeStartAttempt === attempt && transcodeStartSerial === serial
    && !controller.signal.aborted && playbackLoadRequestId === loadId
    && state.transcodeContext === context && state.currentSource === source && sourceQualityAdmitted(source);
  const preflightCurrent = () => current() && (!(copySeek || explicitSeek) || (
    state.pendingSeek === pending && !pending.streamInstalled
    && video.src === preflightSrc && video.__lvlLoadGeneration === preflightGeneration
    && context.audioIndex === preflightAudioIndex && state.selectedAudioTrack === preflightSelectedAudio
    && normalizeAudioMode(audioOutputMode) === query.get("audioMode")
    && (!retained || (ownsAcceptedNativeCopy(retained.owner)
      && subtitleFrameGeneration === retained.frameGeneration))));
  // A seek may briefly overlap the old FFmpeg window or an in-flight seek
  // probe. Retrying a *current* window here is safer than surfacing a terminal
  // error that vanishes after one manual Retry. Keep the branded loader and
  // requested playback intent, but never loop or revive an obsolete seek.
  const openingConversion = target === 0 && !explicitSeek && !onPreflightFailure
    && (Boolean(initialize) || (context.forceH264 && typeof recoveryDisplayPhase !== "undefined" && recoveryDisplayPhase === "recovering"));
  const retryTransient = (reason, { onlyWhenBusy = false } = {}) => {
    if (!current()) return false;
    // The audio menu must not treat a merely scheduled retry as an installed
    // dub, or persist that choice before the preflight has succeeded. For
    // audio switching, fail back to the old playable stream instead.
    if (onPreflightFailure) return false;
    if (attempt.retryScheduled) return true;
    if (attempt.seekRetry >= 2) return false;
    if (onlyWhenBusy && reason?.httpStatus !== 429
      && !/\b(?:429|busy|too many)\b/i.test(String(reason?.message || ""))) return false;
    attempt.retryScheduled = true;
    playbackMetrics?.record("conversion-retry-scheduled", {
      targetSeconds: target, retryIndex: attempt.seekRetry + 1,
      reasonHttpStatus: Number(reason?.httpStatus) || null,
    });
    setPlayerLoading(20, "Preparing video", formatTime(target * 1000));
    const delay = attempt.seekRetry ? 1400 : 700;
    attempt.retryTimer = window.setTimeout(() => {
      if (!current() || (!pending.streamInstalled && !preflightCurrent())) return;
      if (openingConversion && typeof recordRecoveryDisplay === "function") recordRecoveryDisplay("retry", "conversion-start");
      void openTranscodeAt(target, {
        wasPlaying: pending.wasPlaying, initialize, seekRetry: attempt.seekRetry + 1,
        forceNative, fallbackH264, explicitSeek: explicitSeek && !pending.streamInstalled,
        rollbackDecoder: !pending.streamInstalled ? retainedDecoder : null,
        // A transient startup retry retains the SAME source/load-owned holder,
        // but the replacement URL must arm a fresh attempt-owned ticket.
        // Explicit native/MSE failure fallbacks never inherit refinement.
        lateCopyRefinement: initialize && !forceNative && !fallbackH264
          ? lateCopyRefinement : null,
      });
    }, delay);
    return true;
  };
  attempt.retryTransient = retryTransient;
  if (verifySession && context.sessionId) {
    try {
      await fetchJson(`/api/torrents/${encodeURIComponent(context.sessionId)}`,
        { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8_000)]) });
    } catch (error) {
      if (!preflightCurrent()) return false;
      if (reconnectExpiredTorrentPlayback(error, { source, target, isCurrent: preflightCurrent,
        wasPlaying: pending.wasPlaying, onPreflightFailure })) return true;
      // A temporary connectivity failure must not become a speculative
      // source switch; allow the existing stream fallback to make progress.
      if (isExpiredTorrentPlaybackSession(error)) {
        cancelTranscodeStart();
        setPlayerLoading(100, "Source expired", "Choose another source or retry this episode.", { error: true });
        return false;
      }
    }
  }
  let effectiveStart = target;
  if (copySeek) {
    try {
      const url = `/api/torrents/${encodeURIComponent(context.sessionId)}/files/${context.fileIndex}/transcode-start?start=${target.toFixed(3)}&video=copy&original=1`;
      const result = await fetchJson(url, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]) });
      if (!preflightCurrent()) return false;
      effectiveStart = Number(result?.effectiveStartSeconds);
      if (result?.verified !== true || !Number.isFinite(effectiveStart)
        || effectiveStart < 0 || effectiveStart > target + 0.001
        || Math.abs(Number(result.requestedStartSeconds) - target) > 0.003)
        throw new Error("Could not verify the copied video start timestamp");
    } catch (error) {
      if (!preflightCurrent()) return false;
      if (reconnectExpiredTorrentPlayback(error, { source, target, isCurrent: preflightCurrent,
        wasPlaying: pending.wasPlaying, onPreflightFailure })) return true;
      if (retryTransient(error, { onlyWhenBusy: true })) return true;
      // A timeout with a proven surviving decoder need not enter the
      // unbounded missing-piece nudge. Keep the old clock and ask explicitly.
      if (retained && retainNativeCopyAfterFailedSeek(attempt, retained)) return false;
      const survivingDecoder = playerDecoderRollbackReceiptCurrent(retainedDecoder) ? retainedDecoder : null;
      if (survivingDecoder && !onPreflightFailure && survivingDecoder.context === context) {
        finishRetainedCopySeek(attempt, { decoderReceipt: survivingDecoder });
        return false;
      }
      if (retainedDecoder && (!survivingDecoder
          || (!onPreflightFailure && survivingDecoder.context !== context))
        && (retainedDecoder.remux ? remuxMseSession === retainedDecoder.remux
          : progressiveMseLoader === retainedDecoder.loader
            && progressiveSeekController === retainedDecoder.controller)) {
        // The old decoder lost its proof during the probe. Do not leave an
        // unverified blob attached as though it were the requested audio.
        retirePreviousDecoderForTranscode();
      }
      const slowSeek = !serverCanConvertVideo()
        && (Number(error?.httpStatus) === 504 || error?.name === "TimeoutError");
      if (!onPreflightFailure && typeof waitForMissingTorrentSeek === "function"
        && ([502, 503, 504].includes(Number(error?.httpStatus)) || slowSeek)
        && waitForMissingTorrentSeek(target, pending.wasPlaying, {
          slowSeek, preserveHevcMse: preserveHevcMseWait,
        })) return true;
      // Audio switching may still be able to play the prior URL. Report the
      // latest user intent BEFORE cancelling the seek's pending state.
      if (survivingDecoder && onPreflightFailure) {
        heldPreflightDecoder.rollback = true;
        clearTranscodeSeekFrame();
      }
      onPreflightFailure?.({ wasPlaying: pending.wasPlaying, retainedDecoder: survivingDecoder });
      cancelTranscodeStart({ preserveDecoderHold: Boolean(survivingDecoder && onPreflightFailure) });
      pauseWithReason(video, "copy-preflight-failed");
      setPlayerLoading(100, "Video synchronization unavailable",
        error?.message || "Could not verify this video seek", { error: true });
      return false;
    }
  }
  if (!preflightCurrent()) return false;
  // A delayed keyframe probe must not commit a route whose encoder, metadata
  // or exact output mode changed while it was outstanding.
  if (selectedRoute) {
    const latest = currentVideoRoute();
    if (!latest.allowed || latest.videoMode !== selectedRoute.videoMode
      || Boolean(latest.hevc) !== Boolean(selectedRoute.hevc)
      || Boolean(latest.av1) !== Boolean(selectedRoute.av1)) {
      const surviving = playerDecoderRollbackReceiptCurrent(retainedDecoder) ? retainedDecoder : null;
      if (surviving && onPreflightFailure) {
        heldPreflightDecoder.rollback = true;
        clearTranscodeSeekFrame();
      }
      onPreflightFailure?.({ wasPlaying: pending.wasPlaying, retainedDecoder: surviving });
      cancelTranscodeStart({ preserveDecoderHold: Boolean(surviving && onPreflightFailure) });
      pauseWithReason(video, "video-route-changed");
      setPlayerLoading(100, "Video route changed", "The verified video route changed while preparing this window. Retry this source.", { error: true });
      return false;
    }
  }
  if (retainedDecoder) retirePreviousDecoderForTranscode();
  if (typeof forgetAcceptedNativeCopy === "function") forgetAcceptedNativeCopy();
  invalidateSubtitleFrameClock();
  state.transcodeBaseOffsetSeconds = effectiveStart;
  let src = torrentMediaUrl(source, `${context.baseUrl}?${query}`);
  if (!src) { cancelTranscodeStart(); return false; }
  let mse = null;
  const mseAvailable = !forceNative && typeof remuxMseCacheAllowed !== "undefined" && remuxMseCacheAllowed;
  const copiedMse = mseAvailable && query.get("video") === "copy"
    && canUseRemuxMse({ video, media: state.currentMediaProbe, context });
  // Android copied AVC: avoid spending the whole preceding GOP in hidden
  // playback when the exact requested frame is already buffered. Origin,
  // selected audio, contiguous range and fresh frame proof remain mandatory.
  // Other platforms retain the explicit experimental opt-in.
  const experimentalCopyJump = copiedMse && copySeek
    && (Boolean(window.LvlAndroid || /\bLVL-Android\//.test(window.navigator?.userAgent || ""))
      || window.__LVL_EXPERIMENTAL_COPIED_AVC_PREROLL_JUMP === true);
  const encodedMse = qualityIntent !== "original" && mseAvailable && canUseEncodedH264Mse({ video, media: state.currentMediaProbe, context, query });
  // Developer-only, volatile opt-in for an ORIGINAL copied-HEVC experiment.
  // It does not inherit H.264's verified disk GOP window/run-ahead and cannot
  // change desktop defaults. Exact hvc1/hev1 + hvcC + MediaSource admission
  // still happens on the response bytes before any SourceBuffer is opened.
  const originalHevcMse = mseAvailable && query.get("video") === "copy"
    && query.get("hevc") === "1"
    && !(rejectedOriginalHevcMseOwner?.source === source
      && rejectedOriginalHevcMseOwner?.loadId === loadId)
    && canUseExperimentalOriginalHevcMse({
      video, media: state.currentMediaProbe, context,
      android: Boolean(window.LvlAndroid ||
        /\bLVL-Android\//.test(window.navigator?.userAgent || "")),
      optIn: window.__LVL_EXPERIMENTAL_ORIGINAL_HEVC_MSE !== false,
    });
  // HEVC may skip hidden preroll only after its own response/init/frame proof
  // has been established by this one original-copy MSE producer.
  const experimentalHevcCopyJump = originalHevcMse && copySeek;
  if (copiedMse || encodedMse || originalHevcMse) {
    mse = createRemuxMseSession({
      // H.264 has same-producer verified run-ahead/cache admission. Original
      // HEVC intentionally has NO warm disk window or run-ahead privilege:
      // one normal HTTP-backed copy producer, exact hvcC and a cold fallback.
      video, url: `${src}&mse=1`,
      windowUrl: copiedMse
        ? torrentMediaUrl(source, `/api/torrents/${encodeURIComponent(context.sessionId)}/files/${context.fileIndex}/remux-cache/window`)
        : null,
      allowEncodedH264: encodedMse,
      allowOriginalHevc: originalHevcMse,
      diagnosticLoadId: copiedMse ? loadId : null,
      expectedHevcDepth: originalHevcMse
        ? (Number(state.currentMediaProbe?.video?.bitDepth) ||
          (/p10|10le|10be/i.test(String(state.currentMediaProbe?.video?.pixelFormat || "")) ? 10 : 8))
        : null,
      expectedStartSeconds: originalHevcMse || experimentalCopyJump ? target : null,
      expectedEffectiveStartSeconds: originalHevcMse || experimentalCopyJump ? effectiveStart : null,
      expectedAudioIndex: originalHevcMse || experimentalCopyJump ? audioIndex : null,
      isCurrent: () => remuxMseSession === mse && state.currentSource === source
        && (state.transcodeContext === context || heldDecoderOwnsRemux(mse, source, context, loadId))
        && playbackLoadRequestId === loadId
        && video.src === mse?.objectUrl,
      onFailure: (_error, _failureContext) => {
        // The old producer can fail while its replacement is being verified.
        // Invalidate rollback evidence without stealing the newer seek.
        if (heldDecoderMatchesRemux(mse, source, context, loadId)) {
          if (originalHevcMse) rejectedOriginalHevcMseOwner = { source, loadId };
          heldPreflightDecoder = null;
          remuxMseSession = null;
          return;
        }
        if (!mse || remuxMseSession !== mse || state.currentSource !== source
          || state.transcodeContext !== context || playbackLoadRequestId !== loadId
          || video.src !== mse.objectUrl) return;
        if (originalHevcMse) rejectedOriginalHevcMseOwner = { source, loadId };
        // Any MSE session can fail after startup or during a later warm seek.
        // The newer target and play intent belong to that seek; only the
        // still-current startup may reuse its original initialization.
        const latestPending = state.pendingSeek;
        const fallbackAt = Number.isFinite(latestPending?.target)
          ? latestPending.target : absolutePlaybackSeconds();
        const fallbackPlaying = playerIsPlaying();
        void openTranscodeAt(fallbackAt, {
          wasPlaying: fallbackPlaying,
          initialize: latestPending === pending && current() ? initialize : undefined,
          // A finite historical GOP ending is not a decoder failure. Start
          // a new original-copy MSE producer at the owned movie clock; any
          // actual failure of that fresh attachment still falls back once.
          forceNative: !(copiedMse && _failureContext?.cachedH264Gap === true
            && context.copyVideo && !context.forceH264
            && Boolean(window.LvlAndroid || /\bLVL-Android\//.test(window.navigator?.userAgent || ""))),
        });
      },
    });
    if (mse) {
      remuxMseSession = mse;
      src = mse.objectUrl;
    }
  }
  // A decoder/source-buffer failure is not an FFmpeg busy retry. One-way
  // fallback to the existing native stream, never repeat a broken MSE startup
  // twice before showing an unrecoverable synchronization error.
  attempt.fallbackToNative = () => {
    if (!mse || remuxMseSession !== mse || !current()) return false;
    if (originalHevcMse) rejectedOriginalHevcMseOwner = { source, loadId };
    void openTranscodeAt(target, {
      wasPlaying: pending.wasPlaying, initialize, forceNative: true, fallbackH264,
    });
    return true;
  };
  // Only the unprobed Android original-copy native startup may show the
  // metadata-reader hint. No playback decision is derived from the hint.
  attempt.startupProbeAvailabilityEnabled = Boolean(initialize && !mse && !fallbackH264
    && query.get("video") === "copy" && !state.currentMediaProbe
    && (window.LvlAndroid || /\bLVL-Android\//.test(window.navigator?.userAgent || "")));
  if (attempt.startupProbeAvailabilityEnabled && typeof performance !== "undefined")
    attempt.startupRequestStart = performance.now();
  if (initialize) {
    // setMediaSource clears any earlier pending seek; restore this attempt's
    // marker before its media events can release the branded loading overlay.
    setMediaSource({ ...initialize, src, objectUrl: mse?.objectUrl || null,
      mode: "transcode", startAtSeconds: target },
      { preserveTranscodeStart: true });
    state.pendingSeek = pending;
  } else {
    if (video.dataset.objectUrl) {
      URL.revokeObjectURL(video.dataset.objectUrl);
      delete video.dataset.objectUrl;
    }
    video.__lvlPrepareTorrentPauseAttachment?.(!pending.wasPlaying);
    video.__lvlLoadGeneration = (Number(video.__lvlLoadGeneration) || 0) + 1;
    video.src = src;
    video.__lvlCaptureTorrentPauseAttachment?.();
    if (typeof expectNewVideoFrame === "function") expectNewVideoFrame();
    if (mse) video.dataset.objectUrl = mse.objectUrl;
    video.load();
  }
  // Keyframe preflight runs while the previous fragment is still attached to
  // the video element. Its late ended/error events cannot describe the new
  // media window before this assignment completes.
  pending.streamInstalled = true;
  // HTMLMediaElement.src resolves a relative request URL to an absolute URL.
  // Compare the normalized installed value, not the original query string.
  attempt.installedSrc = video.src;
  attempt.installedGeneration = video.__lvlLoadGeneration;
  attempt.nativeHevcCopy = !mse && query.get("video") === "copy"
    && query.get("hevc") === "1" && state.currentMediaProbe?.video?.codec === "hevc";
  if (!current()) return false;
  if (!mse) attempt.cacheTakeover?.installed(attempt);
  // Reopening an FFmpeg seek replaces the decoder URL without calling
  // setMediaSource or emitting a native seeking event. Advance opt-in trace
  // ownership here, only for the actually installed/current attempt.
  if (!initialize) playbackMetrics?.newSource({
    playbackMode: "transcode", startSeconds: target, seekReopen: true,
    sourceClockBaseSeconds: effectiveStart, installedSrc: video.src,
  });
  playbackMetrics?.record("conversion-window-installed", {
    transport: mse ? "mse" : "native",
    requestedVideoMode: query.get("video") || "default",
    targetSeconds: target, windowOriginSeconds: effectiveStart,
    copyOriginVerified: copySeek,
    retryIndex: seekRetry,
  });
  if (lateCopyRefinement && initialize && !forceNative && !fallbackH264
    && seekRetry >= 0 && seekRetry <= 2 && !mse && query.get("video") === "copy") {
    const ticket = armLateAndroidCopyMseRefinement(attempt);
    if (ticket) {
      attempt.lateCopyRefinement = ticket;
      lateCopyRefinement.refine = ticket.refine;
      lateCopyRefinement.cancel = ticket.cancel;
    }
  }
  // Constructing a query is pure. Commit the fallback codec only when this
  // accepted source has actually installed that URL; rejected/stale preflights
  // must not mutate the next seek's codec policy.
  if (context.copyVideo && query.get("video") === "h264") context.forceH264 = true;
  state.transcodeRequestedStartSeconds = target;
  video.dataset.mode = "transcode";
  const prerollSeconds = Math.max(0, target - effectiveStart);
  const complete = (presentedMediaTime = null) => {
    if (!current()) return;
    const keepPlaying = pending.wasPlaying;
    if (presentedMediaTime !== null && Number.isFinite(presentedMediaTime)) {
      subtitlePresentedFrame = { src: video.src, base: effectiveStart, seconds: effectiveStart + presentedMediaTime };
    }
    playbackMetrics?.record("conversion-attempt-accepted", {
      transport: mse ? "mse" : "native",
      targetSeconds: target, windowOriginSeconds: effectiveStart,
      copyOriginVerified: copySeek,
      frameClockVerified: Number.isFinite(presentedMediaTime),
      firstPresentedLocalSeconds: Number.isFinite(presentedMediaTime) ? presentedMediaTime : null,
      startedToAcceptedMs: attempt.traceStartedAt === null ? null : Date.now() - attempt.traceStartedAt,
    });
    // Mark this exact native start successful BEFORE the ordinary serial
    // increment and pending-seek cleanup. Earlier metadata waits for this.
    const lateCopy = attempt.lateCopyRefinement;
    if (lateCopy && keepPlaying && !video.paused) lateCopy.finishing = true;
    if (!mse && typeof rememberAcceptedNativeCopy === "function") rememberAcceptedNativeCopy(attempt, query);
    // The restart boolean can also mean "retry scheduled" or "awaiting
    // gesture". Only this exact accepted native attachment may authorize a
    // destructive cache preference write. Completion retires the serial once.
    if (attempt.cacheTakeover && !mse && current() && state.pendingSeek === pending
        && pending.streamInstalled && !attempt.retryScheduled
        && attempt.installedSrc && video.src === attempt.installedSrc
        && video.currentSrc === attempt.installedSrc
        && video.__lvlLoadGeneration === attempt.installedGeneration
        && video.readyState >= 2 && !video.error) {
      attempt.cacheTakeover.accepted(Object.freeze({ source, context, loadId,
        src: attempt.installedSrc, generation: attempt.installedGeneration, serial: serial + 1 }));
    }
    cancelTranscodeStart();
    clearTranscodeSeekFrame();
    state.currentMs = (presentedSubtitleSeconds() ?? absolutePlaybackSeconds()) * 1000;
    renderSubtitles();
    updateCompatControls();
    if (!keepPlaying) pauseWithReason(video, "transcode-frame-paused-intent");
    finishPlayerLoading();
    schedulePresentedSubtitleFrame();
    if (audioSync.key) scheduleAudioSync(400);
    lateCopy?.completed();
  };
  // Autoplay policy denial isn't corrupt video. Keep the verified media window
  // and ask for a *synchronous* user gesture, instead of spawning 3 fresh
  // FFmpeg streams (and eventually misreporting video synchronization).
  const deferBlockedPlay = (error, { afterUserClick = false } = {}) => {
    if (error?.name !== "NotAllowedError" || !current()) return false;
    if (attempt.watchdog) window.clearTimeout(attempt.watchdog);
    attempt.watchdog = 0;
    // Chromium/Brave may reject sound autoplay when the initial Library click
    // has already been consumed by asynchronous torrent/FFprobe work. Muted
    // playback is permitted: first keep the SAME stream and start silently,
    // rather than forcing a second Play click or relaunching FFmpeg. Never
    // silently undo a user's intentional mute preference.
    if (!afterUserClick && pending.wasPlaying && !video.muted && !attempt.mutedAutoplayTried) {
      attempt.mutedAutoplayTried = true;
      video.muted = true;
      updateCompatControls();
      setPlayerLoading(18, "Starting muted playback");
      Promise.resolve(video.play()).then(() => {
        if (!current()) return;
        if (prerollSeconds <= 0.025) complete();
        else attempt.armWatchdog?.();
        toast("Your browser blocked automatic sound. Video is playing muted; use the speaker control to enable audio.", { timeout: 5500 });
      }).catch((mutedError) => {
        if (!current()) return;
        if (deferBlockedPlay(mutedError)) return;
        if (attempt.fallbackToNative?.() || retryTransient(mutedError)) return;
        cancelTranscodeStart();
        pauseWithReason(video, "muted-autoplay-failed");
        setPlayerLoading(100, "Video synchronization unavailable",
          mutedError?.message || "Could not begin playback", { error: true });
      });
      return true;
    }
    attempt.awaitingUserGesture = true;
    attempt.resumeAfterGesture = () => {
      if (!current() || !attempt.awaitingUserGesture) return false;
      attempt.awaitingUserGesture = false;
      setPlayerLoading(18, "Starting playback");
      // video.play() must run inside the Retry/Play button's click call stack;
      // a fresh asynchronous Library torrent resolution loses user activation.
      const playing = video.play();
      Promise.resolve(playing).then(() => {
        if (!current()) return;
        if (prerollSeconds <= 0.025) complete();
        else attempt.armWatchdog?.();
      }).catch((nextError) => {
        if (!current() || deferBlockedPlay(nextError, { afterUserClick: true })) return;
        if (attempt.fallbackToNative?.() || retryTransient(nextError)) return;
        cancelTranscodeStart();
        pauseWithReason(video, "gesture-play-failed");
        setPlayerLoading(100, "Video synchronization unavailable",
          nextError?.message || "Could not begin playback", { error: true });
      });
      return true;
    };
    const mediaErrorCode = Number(video.error?.code) || 0;
    setPlayerLoading(100, afterUserClick ? "Playback could not start" : "Playback needs a click",
      afterUserClick
        ? `Play was rejected again${mediaErrorCode ? ` (media error ${mediaErrorCode})` : ""}. The video may be unavailable, or the browser may be blocking playback. Try another source if it persists.`
        : "Your browser blocked automatic playback. Select Play to continue.", { error: true });
    return true;
  };
  if (prerollSeconds <= 0.025) {
    // An exact-keyframe start has no hidden GOP to consume, but the new
    // fragment can still be rejected (notably when a previous FFmpeg job
    // has not relinquished its slot). Do not declare it loaded while play()
    // is still pending or silently swallow that rejection.
    attempt.armWatchdog = () => { attempt.watchdog = window.setTimeout(() => {
      if (!current() || attempt.retryScheduled) return;
      if (attempt.fallbackToNative()) return;
      if (retryTransient(new Error("Video is still preparing"))) return;
      cancelTranscodeStart();
      pauseWithReason(video, "exact-start-watchdog");
      if (openingConversion && typeof recordRecoveryDisplay === "function") {
        recoveryFailureMessage = "The converted stream did not produce a first frame before the deadline. Retry or choose another source.";
        recordRecoveryDisplay("stopped", "conversion-timeout");
        recoveryDisplayPhase = "failed";
        stopRecoveryWatch();
      }
      setPlayerLoading(100, "Video synchronization unavailable",
        "The new video stream did not become ready.", { error: true });
    }, 45_000); };
    if (!pending.wasPlaying) {
      // Setting src and calling load() does not establish that the requested
      // frame has decoded. A paused seek can otherwise clear its priming
      // error handler before media bytes arrive, then report opaque error 4
      // when Play is pressed later. Wait for this source's actual loadeddata.
      const assignedSrc = video.src;
      const assignedGeneration = video.__lvlLoadGeneration;
      const ownsLoadedData = () => current() && state.pendingSeek === pending
        && video.src === assignedSrc && video.currentSrc === assignedSrc
        && video.__lvlLoadGeneration === assignedGeneration
        && video.readyState >= 2 && !video.error;
      let playQueued = false;
      attempt.loadeddata = () => {
        if (!ownsLoadedData()) return;
        if (!pending.wasPlaying) {
          complete();
          return;
        }
        // The user may press Play while that paused seek was still loading.
        // Recheck the exact decoder and latest intent before touching play(),
        // including another listener's synchronous source replacement.
        if (playQueued) return;
        playQueued = true;
        void Promise.resolve().then(async () => {
          if (!ownsLoadedData()) return;
          if (pending.wasPlaying) await video.play();
          if (ownsLoadedData()) complete();
        }).catch((error) => {
          if (!ownsLoadedData()) return;
          if (!pending.wasPlaying) { complete(); return; }
          if (deferBlockedPlay(error)) return;
          if (attempt.fallbackToNative?.() || retryTransient(error)) return;
          cancelTranscodeStart();
          pauseWithReason(video, "paused-start-play-failed");
          setPlayerLoading(100, "Video synchronization unavailable",
            error?.message || "Could not begin playback", { error: true });
        }).finally(() => { playQueued = false; });
      };
      video.addEventListener("loadeddata", attempt.loadeddata);
      attempt.armWatchdog();
      if (video.readyState >= 2 && video.currentSrc === assignedSrc) attempt.loadeddata();
      return true;
    }
    attempt.armWatchdog();
    try {
      await video.play();
    } catch (error) {
      if (!current()) return false;
      if (deferBlockedPlay(error)) return true;
      if (attempt.fallbackToNative()) return true;
      if (retryTransient(error)) return true;
      cancelTranscodeStart();
      pauseWithReason(video, "exact-start-play-failed");
      setPlayerLoading(100, "Video synchronization unavailable",
        error?.message || "Could not begin playback", { error: true });
      return false;
    }
    if (!current()) return false;
    if (attempt.retryScheduled) return true;
    complete();
    return true;
  }
  attempt.mutedForPreroll = true;
  attempt.wantedMuted = video.muted;
  frame.classList.add("is-sync-preroll");
  attempt.overlay = $("#subtitle-overlay");
  if (attempt.overlay) {
    attempt.previousOverlayAriaHidden = attempt.overlay.getAttribute("aria-hidden");
    attempt.overlay.setAttribute("aria-hidden", "true");
  }
  video.muted = true;
  const jumpGeneration = video.__lvlLoadGeneration;
  const jumpSelectedAudio = state.selectedAudioTrack;
  const jumpAudioMode = normalizeAudioMode(audioOutputMode);
  const jumpContextAudio = context.audioIndex;
  const frameOwner = () => current() && state.pendingSeek === pending
    && pending.streamInstalled && remuxMseSession === mse
    && video.src === attempt.installedSrc && video.currentSrc === attempt.installedSrc
    && video.__lvlLoadGeneration === jumpGeneration
    && context.audioIndex === jumpContextAudio && state.selectedAudioTrack === jumpSelectedAudio
    && normalizeAudioMode(audioOutputMode) === jumpAudioMode
    && state.transcodeBaseOffsetSeconds === effectiveStart;
  const jumpOwner = () => frameOwner() && context.copyVideo && !context.forceH264;
  const jump = (experimentalCopyJump || experimentalHevcCopyJump) && mse && Number.isSafeInteger(jumpGeneration)
    && jumpGeneration > 0 && typeof video.requestVideoFrameCallback === "function"
    ? (experimentalHevcCopyJump
      ? createOriginalHevcMsePrerollJump({ video, mse, localTarget: prerollSeconds, isCurrent: jumpOwner })
      : createCopiedMsePrerollJump({ video, mse, localTarget: prerollSeconds, isCurrent: jumpOwner }))
    : null;
  const ready = (mediaTime) => {
    if (!frameOwner() || isNewSourceFramePending() || video.seeking || video.error
      || video.readyState < 2 || !Number.isFinite(mediaTime) || mediaTime < 0) return;
    // An outgoing frame can have a much higher local PTS than the newly
    // installed window. The natural preroll needs the same clock evidence.
    const clock = Number(video.currentTime);
    if (!Number.isFinite(clock) || mediaTime > clock + 0.25) return;
    if (jump && !jump.accepts(mediaTime)) return;
    if (effectiveStart + mediaTime + 0.012 >= target) complete(mediaTime);
  };
  if (typeof video.requestVideoFrameCallback === "function") {
    const nextFrame = () => {
      if (!current()) return;
      attempt.frameId = video.requestVideoFrameCallback((_at, metadata) => {
        attempt.frameId = null;
        if (!current()) return;
        ready(Number(metadata?.mediaTime));
        // Reuse the already armed frame callback, avoiding a new timer or
        // event subscription. If ready() retired this attempt the owner
        // guard prevents even a stale currentTime write.
        if (jump && !isNewSourceFramePending() && jump.tryJump())
          playbackMetrics?.record("conversion-preroll-buffer-jump", {
            targetSeconds: target, windowOriginSeconds: effectiveStart,
            localTargetSeconds: prerollSeconds,
          });
        nextFrame();
      });
    };
    nextFrame();
  } else {
    attempt.timeupdate = () => ready(Number(video.currentTime));
    video.addEventListener("timeupdate", attempt.timeupdate);
  }
  // A missing torrent keyframe must never leave a silent hidden player stuck
  // indefinitely or release its preroll into visible/audible playback.
  attempt.armWatchdog = () => { attempt.watchdog = window.setTimeout(() => {
    if (!current()) return;
    if (attempt.fallbackToNative()) return;
    if (retryTransient(new Error("Video is still preparing"))) return;
    cancelTranscodeStart();
    pauseWithReason(video, "preroll-watchdog");
    setPlayerLoading(100, "Video synchronization unavailable",
      "Couldn't reach the requested frame. Retry the seek when more video is available.", { error: true });
  }, 45_000); };
  attempt.armWatchdog();
  void video.play().catch((error) => {
    if (!current()) return;
    if (deferBlockedPlay(error)) return;
    if (attempt.fallbackToNative()) return;
    if (retryTransient(error)) return;
    cancelTranscodeStart();
    setPlayerLoading(100, "Video synchronization unavailable",
      error?.message || "Could not begin synchronized playback", { error: true });
  });
  return true;
}

export async function restartTranscodeAt(seconds, { wasPlaying = !video.paused,
  forceNative = false, verifySession = false, explicitSeek = false } = {}) {
  return openTranscodeAt(seconds, { wasPlaying, forceNative, verifySession, explicitSeek });
}

export function cacheDisableNativeTakeoverStillCurrent(receipt) {
  return Boolean(receipt && receipt.source === state.currentSource && receipt.context === state.transcodeContext
    && receipt.loadId === playbackLoadRequestId && receipt.serial === transcodeStartSerial
    && !transcodeStartAttempt && !state.pendingSeek
    && receipt.src && video.src === receipt.src && video.currentSrc === receipt.src
    && video.__lvlLoadGeneration === receipt.generation
    && video.dataset.mode === "transcode" && !video.dataset.objectUrl && !remuxMseSession
    && !cacheDisableNeedsNativeTakeover() && video.readyState >= 2 && !video.error);
}

// Ordinary restarts retain their existing retry/gesture semantics. Storage
// alone awaits an actual accepted native attachment; a later automatic retry
// is free to recover playback but never inherits permission to purge cache.
export async function restartTranscodeForCacheDisable(seconds, { wasPlaying = !video.paused } = {}) {
  let active = true, installedAttempt = null, settle;
  const completed = new Promise(resolve => { settle = resolve; });
  const cacheTakeover = {
    installed(attempt) { if (active) installedAttempt = attempt; },
    accepted(receipt) { if (active) settle(receipt); },
    retired() { if (active) settle(null); },
  };
  const timer = window.setTimeout(() => settle(null), 65_000);
  try {
    const first = await Promise.race([
      openTranscodeAt(seconds, { wasPlaying, forceNative: true, cacheTakeover })
        .then(opened => ({ opened }), () => ({ opened: false })),
      completed.then(receipt => ({ receipt })),
    ]);
    if ("receipt" in first) return cacheDisableNativeTakeoverStillCurrent(first.receipt) ? first.receipt : null;
    if (!first.opened || !installedAttempt || installedAttempt.retryScheduled || installedAttempt.awaitingUserGesture) return null;
    const receipt = await completed;
    return cacheDisableNativeTakeoverStillCurrent(receipt) ? receipt : null;
  } finally {
    active = false;
    window.clearTimeout(timer);
  }
}

// A converted stream is re-opened at the new time. Seeks that arrive close together (holding the
// ±10 s button, dragging) are merged into one restart, so the player doesn't bounce between them.
function bufferedRemuxSeekTarget(target) {
  // Only shorten the input debounce for a *ready, currently decoded* copy-video
  // fragment. Its TimeRanges are local to the verified copy keyframe origin,
  // not absolute movie seconds. We still reopen FFmpeg and reverify the
  // destination keyframe; fMP4 does not support dependable native seeks.
  if (video.dataset.mode !== "transcode" || !state.transcodeContext?.copyVideo
    || state.transcodeContext.forceH264 || video.readyState < 3
    || video.seeking || state.scrubbing || state.pendingSeek) return false;
  const local = Number(target) - Number(state.transcodeBaseOffsetSeconds);
  if (!Number.isFinite(local) || local < 0) return false;
  const ranges = video.buffered;
  if (!ranges?.length) return false;
  try {
    for (let i = 0; i < ranges.length; i += 1) {
      // Do not treat edge-of-buffer / almost-expired fragments as warm.
      if (local >= ranges.start(i) + 0.1 && local <= ranges.end(i) - 0.25) return true;
    }
  } catch {}
  return false;
}

function scheduleTranscodeSeek(target, { forceNative = false } = {}) {
  // A repeated commit to the exact same queued target should not restart its
  // debounce or issue another window request. A changed decoder, audio or
  // target always owns a new request instead.
  const previousQueue = state.pendingSeek;
  const previousOwner = previousQueue?.queueOwner;
  if (previousQueue?.timer && previousQueue.target === target && previousOwner
    && previousOwner.source === state.currentSource && previousOwner.context === state.transcodeContext
    && previousOwner.audioIndex === state.transcodeContext?.audioIndex
    && previousOwner.loadId === playbackLoadRequestId && previousOwner.src === video.src
    && previousOwner.generation === video.__lvlLoadGeneration
    && previousOwner.forceNative === forceNative) return;
  if (typeof clearWaitingTorrentSeek === "function") clearWaitingTorrentSeek();
  if (typeof invalidateStreamStatus === "function") invalidateStreamStatus();
  const warmCopySeek = bufferedRemuxSeekTarget(target);
  const wasPlaying = state.pendingSeek ? state.pendingSeek.wasPlaying : !video.paused;
  // Capture the latest play/pause intent before retiring the warm gate. A cold
  // seek or watchdog must not leave the old callback, timer or mute installed.
  cancelRemuxMseWarmSeek();
  const source = state.currentSource;
  const context = state.transcodeContext;
  const mse = remuxMseSession;
  mse?.cancelRestore();
  const mayRestoreMseWindow = !forceNative && mse
    && target >= state.transcodeBaseOffsetSeconds
    && !mse.requiresFreshCopySeek?.(target - state.transcodeBaseOffsetSeconds);
  // Capture before pause/debounce: waiting until the cold source replacement
  // can lose the old frame (readyState, expired producer, or GPU backing).
  // Warm MSE restores have their own decoder and should never show a freeze.
  if (!mayRestoreMseWindow && typeof preserveCurrentFrameForTranscodeSeek === "function")
    preserveCurrentFrameForTranscodeSeek();
  const audioIndex = context?.audioIndex;
  const loadId = playbackLoadRequestId;
  cancelTranscodeStart({ concealSupersededFrame: true });
  window.clearTimeout(state.pendingSeek?.timer);
  // Set before pausing, so the old stream's pause event knows a seek is waiting.
  const queueOwner = { source, context, audioIndex, loadId, src: video.src,
    generation: video.__lvlLoadGeneration, forceNative };
  const ownsQueueDecoder = () => state.currentSource === queueOwner.source
    && state.transcodeContext === queueOwner.context
    && state.transcodeContext?.audioIndex === queueOwner.audioIndex
    && playbackLoadRequestId === queueOwner.loadId && video.src === queueOwner.src
    && video.__lvlLoadGeneration === queueOwner.generation;
  state.pendingSeek = { target, wasPlaying, timer: 0, queueOwner };
  const queued = state.pendingSeek;
  if (!video.paused) pauseWithReason(video, "queued-transcode-seek");
  state.currentMs = target * 1000;
  if (mayRestoreMseWindow) hideLoadingForBufferedSeek();
  else setPlayerLoading(18, "Seeking", formatTime(target * 1000));
  renderSubtitles();
  updateCompatControls();
  queued.timer = window.setTimeout(async () => {
    if (state.pendingSeek !== queued) return;
    // A newer Watch source, audio selection or navigation can supersede this
    // timer without a second seek event. Never restart their newer stream.
    if (!ownsQueueDecoder()) {
      if (state.pendingSeek === queued) state.pendingSeek = null;
      return;
    }
    if (mayRestoreMseWindow && remuxMseSession === mse) {
      let restored = false;
      try { restored = await mse.restoreWindow(queued.target, state.transcodeBaseOffsetSeconds); }
      catch { restored = false; }
      if (state.pendingSeek !== queued) return;
      if (!ownsQueueDecoder()) {
        state.pendingSeek = null;
        return;
      }
      if (restored && seekInsideRemuxMse(queued.target)) return;
    }
    if (state.pendingSeek !== queued) return;
    state.pendingSeek = null;
    if (mayRestoreMseWindow) setPlayerLoading(18, "Seeking", formatTime(queued.target * 1000));
    if (forceNative) void openTranscodeAt(queued.target, {
      wasPlaying: queued.wasPlaying, forceNative: true, explicitSeek: true,
    });
    else void restartTranscodeAt(queued.target, { wasPlaying: queued.wasPlaying, explicitSeek: true });
  }, warmCopySeek ? 180 : 280);
}

// While a seek is waiting, the player counts as playing if it will play once the seek lands.
export function playerIsPlaying() {
  if (typeof directReadWait !== "undefined" && directReadWait) return true;
  return state.pendingSeek ? Boolean(state.pendingSeek.wasPlaying) : !video.paused;
}

// FFmpeg's fragmented MP4 stream is a long-lived live encoder, not a stable
// seekable MP4 file. After a long pause the browser can retain stale audio and
// video decode queues even when its reported currentTime still looks correct.
// Recreate ONLY transcoded playback at the exact paused movie timestamp; keep
// directly buffered/local files untouched and preserve the selected audio track.
let transcodePauseSnapshot = null;
function noteTranscodePause() {
  transcodePauseSnapshot = video.dataset.mode === "transcode"
    && video.dataset.indexed !== "1"
    && !state.pendingSeek && state.transcodeContext?.baseUrl
    ? { at: Date.now(), src: video.src, position: absolutePlaybackSeconds(),
      source: state.currentSource, context: state.transcodeContext,
      generation: playbackLoadRequestId,
      progressive: video.dataset.progressive === "1" } : null;
}
function nativeTranscodeHasBufferedContinuation() {
  // Native fragmented MP4 can still have several decoded/buffered seconds
  // available after a long pause. A 30-second wall clock timeout alone is NOT
  // evidence that these frames expired or that the decoder needs replacing.
  // MSE producers are managed separately because a stale SourceBuffer can
  // report buffered TimeRanges even after its producer has ended.
  if ((typeof remuxMseSession !== "undefined" && remuxMseSession)
    || video.dataset.mode !== "transcode" || video.seeking
    || video.error || video.readyState < 3 || !Number.isFinite(video.currentTime)) return false;
  const buffered = video.buffered;
  if (!buffered?.length) return false;
  try {
    for (let i = 0; i < buffered.length; i += 1) {
      if (video.currentTime >= buffered.start(i) - 0.05
        && video.currentTime + 0.75 < buffered.end(i)) return true;
    }
  } catch {}
  return false;
}
function resyncTranscodeAfterLongPause() {
  if (video.dataset.indexed === "1") return false;
  const snapshot = transcodePauseSnapshot;
  if (!snapshot) return false;
  transcodePauseSnapshot = null;
  if (Date.now() - snapshot.at < 30_000 || video.dataset.mode !== "transcode"
    || state.pendingSeek || video.src !== snapshot.src || !state.transcodeContext?.baseUrl) return false;
  if (snapshot.source !== state.currentSource
    || snapshot.context !== state.transcodeContext
    || snapshot.generation !== playbackLoadRequestId) return false;
  const position = absolutePlaybackSeconds();
  // Never rewind to an earlier position if the user sought while paused.
  if (!Number.isFinite(position) || Math.abs(position - snapshot.position) > 0.5) return false;
  if (snapshot.progressive && video.dataset.progressive === "1") {
    // A standalone GOP is finite. After a long pause its SourceBuffer can
    // still report a buffered *frame* although the next GOP request timed out
    // and no new frame can be presented. Prefer the already verified complete
    // MP4, which refreshes the decoder at precisely the same movie timestamp.
    if (readyIndexedVideo() && openIndexedSeekAt(position,{wasPlaying:true})) return true;
    // Without a complete indexed file, retain genuinely usable frames, but
    // do not attempt to play from an absent or expired SourceBuffer range.
    const bufferEnd = progressiveBufferEndAroundCurrent();
    if (Number.isFinite(bufferEnd) && bufferEnd - Number(video.currentTime) > 0.75
      && video.readyState >= 3 && !video.error) return false;
    void restartTranscodeAt(position,{wasPlaying:true,forceNative:true,verifySession:true});
    return true;
  }
  const mse = typeof remuxMseSession !== "undefined" ? remuxMseSession : null;
  const expiredProducer = Boolean(mse?.ended || mse?.needsResumeRefresh);
  if (mse?.contains(position - state.transcodeBaseOffsetSeconds) && !expiredProducer)
    return false; // A LIVE MSE still retains this exact decoded timeline.
  if (!mse && nativeTranscodeHasBufferedContinuation()) return false;
  // A stale native FFmpeg response should not spawn another expensive worker
  // if a separately verified complete indexed MP4 has finished while paused.
  if (readyIndexedVideo() && openIndexedSeekAt(position,{wasPlaying:true})) return true;
  // A SourceBuffer TimeRange is NOT proof the FFmpeg producer survived a long
  // idle pause. Stale/ended MSE must reopen one-way in native playback.
  void restartTranscodeAt(position, {
    wasPlaying: true, forceNative: expiredProducer, verifySession: true,
  });
  return true;
}

// Settings is a temporary, same-document suspension of an already adopted
// decoder. Keep the identity volatile; do not reload a title or persist a
// play instruction that could survive a new source, route or application.
let settingsWatchDetour = null;
let settingsWatchEpoch = 0;
function settingsWatchOwner() {
  const owner = playbackIntentOwner.current();
  const source = state.currentSource, context = state.transcodeContext;
  if (owner?.phase !== "adopted" || !source || !["torrent", "local"].includes(source.kind)
    || !sourceQualityAdmitted(source) || watchPendingSelection
    || recoveryBusy || recoveryDisplayPhase === "recovering" || recoveryDisplayPhase === "failed"
    || state.pendingSeek || state.scrubbing || video.seeking || video.error || video.ended
    || transcodeStartAttempt || sourceFrameGate || indexedSeekAttempt || indexedGapSeekRequest
    || progressiveBoundaryAttempt || remuxMseWarmSeek || heldPreflightDecoder
    || !frame.classList.contains("has-video") || $("#video-loading")?.hidden !== true
    || video.readyState < 2 || !video.src || video.src !== video.currentSrc
    || !Number.isSafeInteger(video.__lvlLoadGeneration) || !video.__lvlSourceOwner
    || (source.kind === "torrent" && (!source.sessionId || !source.sessionLease))) return null;
  const position = absolutePlaybackSeconds();
  if (!Number.isFinite(position) || position < 0) return null;
  return {
    source, token: owner.token, loadId: playbackLoadRequestId, position,
    tuple: [source.kind, source.libraryId, source.fileIndex, source.infoHash, source.magnet,
      source.sessionId, source.sessionLease, source.sessionLease?.leaseToken, source.sessionLease?.incarnation,
      source.videoQualityIntent, source.videoQualityAdmitted, context, context?.baseUrl, context?.sessionId,
      context?.fileIndex, context?.copyVideo, context?.forceH264, context?.audioIndex,
      video.__lvlSourceOwner, video.__lvlLoadGeneration, video.src, video.currentSrc,
      video.dataset.mode, video.dataset.indexed, video.dataset.progressive, state.transcodeBaseOffsetSeconds,
      remuxMseSession, progressiveMseLoader, progressiveSeekController, remuxMseCacheAllowed,
      state.selectedAudioTrack, normalizeAudioMode(audioOutputMode), state.selectedTrackId, state.subtitlesVisible],
  };
}
function settingsWatchOwnerMatches(ticket, current) {
  return Boolean(ticket && current && ticket.source === current.source && ticket.token === current.token
    && ticket.loadId === current.loadId && Math.abs(ticket.position - current.position) <= 0.5
    && ticket.tuple.every((value, index) => value === current.tuple[index]));
}
export function suspendWatchForSettings() {
  if (settingsWatchDetour || !viewActive("watch")) return false;
  const owner = settingsWatchOwner();
  if (!owner) return false;
  settingsWatchEpoch += 1;
  settingsWatchDetour = { ...owner, wasPlaying: !video.paused };
  // Revoke deferred recovery/continuation autoplay without retiring the
  // decoder's load identity. The ticket alone remembers the pre-detour intent.
  const alternate = recoveryAlternateIntent;
  if (alternate?.loadId === playbackLoadRequestId) alternate.wantsPlay = false;
  recoveryPlaybackRequested = false;
  recoveryPauseSerial += 1;
  if (!video.paused) {
    pauseWithReason(video, "settings-watch-suspend");
    // The pause event is asynchronous; capture the actual pause point now.
    settingsWatchDetour.position = absolutePlaybackSeconds();
    noteTranscodePause();
  }
  clearBufferingTimer();
  return true;
}
export function finishWatchSettingsDetour({ resume = false } = {}) {
  const ticket = settingsWatchDetour;
  settingsWatchDetour = null; // Consume before reentrancy or any media request.
  if (!ticket) return false;
  if (!resume) return ticket.source === state.currentSource && ticket.loadId === playbackLoadRequestId
    && playbackIntentOwner.owns(ticket.token);
  if (!viewActive("watch") || !video.paused || !settingsWatchOwnerMatches(ticket, settingsWatchOwner())) return false;
  if (ticket.wasPlaying) resumePlayback();
  return true;
}
function settingsWatchHidden() {
  return Boolean(settingsWatchDetour && !viewActive("watch"));
}
function settingsWatchRejectHiddenPlay() {
  // A deliberate Settings cache toggle may need the existing silent, paused
  // decoder preroll. That is not permission to play the program while hidden.
  if (!settingsWatchHidden() || (state.pendingSeek?.priming && !state.pendingSeek.wasPlaying
    && video.muted && (transcodeStartAttempt?.mutedForPreroll
      || indexedSeekAttempt?.pending === state.pendingSeek
      || (progressiveSeekController && progressiveSeekOriginalMute !== null)))) return false;
  pauseWithReason(video, "settings-watch-hidden-play");
  return true;
}

export function resumePlayback() {
  if (settingsWatchHidden()) return;
  // The pop-up player has the video; LVL's window takes it back first.
  if (typeof popupPlayer !== "undefined" && popupPlayer.open) return;
  const alternate = recoveryAlternateIntent;
  if (alternate && alternate.loadId === playbackLoadRequestId) {
    // A real Resume belongs to this Library load even after B became ready or
    // its recovery overlay cleared. Retain the token: deferred startup still
    // consults its shouldAutoPlay() callback and late play events check it.
    alternate.wantsPlay = true;
    notePauseIntent(video, "alternate-resume-intent");
    if (alternate.phase !== "ready") {
      // B is still pending (or failed before adoption): never play old A.
      // Only this owned incident can resume its bounded C continuation.
      recoveryPlaybackRequested = true;
      recoveryPauseSerial += 1;
      if (state.pendingSeek && state.currentSource?.kind === "torrent"
        && playbackRecoverySourceKey(state.currentSource.libraryId, state.currentSource.fileIndex) === alternate.sourceKey)
        state.pendingSeek.wasPlaying = true;
      if (alternate.phase === "failed") {
        recoveryAlternateIntent = null;
        void recoverPlayback("alternate-failed");
      }
      updateCompatControls();
      return;
    }
  }
  if (state.pendingSeek) {
    transcodeStartAttempt?.lateCopyRefinement?.cancel();
    state.pendingSeek.wasPlaying = true;
    video.__lvlResumeTorrentPause?.();
    notePauseIntent(video, "pending-resume-intent");
    updateCompatControls();
    return;
  }
  // Explicit quality refusal is authoritative even if the old direct URL
  // remains attached. A pending Library selection cannot resume its old URL.
  if (watchPendingSelection || !sourceQualityAdmitted(state.currentSource)) return;
  // A failed play() promise can reject before a media 'play' event fires.
  // The user still requested Resume; let the resulting media error enter the
  // bounded recovery path instead of treating it as an idle paused player.
  recoveryPauseSerial += 1;
  recoveryPlaybackRequested = true;
  video.__lvlResumeTorrentPause?.();
  notePauseIntent(video, "resume-request");
  // A paused Watch can miss a newly completed full-MP4 status notification.
  // Rediscover it before reopening an expired progressive GOP or FFmpeg
  // producer; the authenticated ready callback may promote the same source.
  if (video.dataset?.mode === "transcode" && video.dataset.indexed !== "1"
    && typeof checkIndexedSeekCache === "function") checkIndexedSeekCache();
  if (resyncTranscodeAfterLongPause()) return;
  const source = state.currentSource;
  const loadId = playbackLoadRequestId;
  const src = video.src, detourEpoch = settingsWatchEpoch;
  video.play().catch((error) => {
    if (detourEpoch !== settingsWatchEpoch || state.currentSource !== source || playbackLoadRequestId !== loadId
      || video.src !== src || !recoveryPlaybackRequested) return;
    // A buffered but disconnected MSE can reject Play without emitting a
    // media error; prefer its one-way native fallback to a dead source.
    if (fallbackActiveRemuxMseToNative({ wasPlaying: true })) return;
    if (error?.name !== "NotAllowedError") void recoverPlayback("error");
  });
}

export function togglePlayback() {
  // The browser already paused its failed decoder; Pause cancels the logical
  // play request, not an unrelated future source or its decoder.
  if (typeof directReadWait !== "undefined" && directReadWait
    && sourceFrameGateOwnsDecoder(directReadWait.gate)) {
    cancelDirectReadWait();
    recoveryPlaybackRequested = false;
    recoveryPauseSerial += 1;
    stopRecoveryWatch();
    recoveryDisplayPhase = "";
    pauseWithReason(video, "startup-retry-pause");
    $("#video-loading").hidden = true;
    stopPlayerLoadingAnimation();
    updateCompatControls();
    return;
  }
  const alternate = recoveryAlternateIntent;
  if (alternate && alternate.loadId === playbackLoadRequestId
    && recoveryDisplayPhase === "recovering") {
    // Frame, Space, floating and all Play/Pause buttons share this handler.
    // During recovery B, paused means the *old decoder* was stopped, not that
    // the user asked to Resume A. Toggle the B intent without playing A.
    alternate.wantsPlay = !alternate.wantsPlay;
    recoveryPlaybackRequested = alternate.wantsPlay;
    recoveryPauseSerial += 1;
    if (state.currentSource?.kind === "torrent"
      && playbackRecoverySourceKey(state.currentSource.libraryId, state.currentSource.fileIndex) === alternate.sourceKey
      && state.pendingSeek) state.pendingSeek.wasPlaying = alternate.wantsPlay;
    if (!alternate.wantsPlay) pauseWithReason(video, "alternate-toggle-pause");
    else if (alternate.phase === "ready") resumePlayback();
    else if (alternate.phase === "failed") {
      recoveryAlternateIntent = null;
      void recoverPlayback("alternate-failed");
    }
    updateCompatControls();
    return;
  }
  if (state.pendingSeek) {
    transcodeStartAttempt?.lateCopyRefinement?.cancel();
    state.pendingSeek.wasPlaying = !state.pendingSeek.wasPlaying;
    if (state.pendingSeek.wasPlaying) video.__lvlResumeTorrentPause?.();
    notePauseIntent(video, "pending-toggle-intent");
    updateCompatControls();
    return;
  }
  if (video.paused) resumePlayback();
  else {
    // Ready B keeps its load-owned intent even after the recovery display
    // clears. A normal Pause must revoke it so late play events stay paused.
    if (alternate && alternate.loadId === playbackLoadRequestId)
      alternate.wantsPlay = false;
    recoveryPlaybackRequested = false;
    recoveryPauseSerial += 1;
    pauseWithReason(video, "toggle-pause");
  }
}

export function seekPlayerTo(seconds) {
  if (watchPendingSelection || !sourceQualityAdmitted(state.currentSource)) return false;
  // A phone commit may have retired the cold attempt while preserving its
  // virtual target. A stale preserved ticket must never act on another decoder.
  const preservedPending = state.pendingSeek;
  const preserved = preservedPending?.restartAfterCancellation;
  const preservedCurrent = Boolean(preserved && preserved.source === state.currentSource
    && preserved.context === state.transcodeContext && preserved.loadId === playbackLoadRequestId
    && preserved.src === video.src && preserved.generation === video.__lvlLoadGeneration);
  if (preserved && !preservedCurrent) return false;
  if (typeof clearFailedCopySeekAdvisory === "function") clearFailedCopySeekAdvisory();
  // An explicit seek supersedes any delayed native-copy refinement, including
  // a tiny in-buffer seek that does not reopen the transcode attempt.
  activeLateAndroidCopyRefinement?.cancel();
  // Native torrent duration may be only the 13s/65s conversion window. Never
  // clamp an actual movie seek to it when the episode's total is unknown.
  const durationSeconds = playerDurationMs() / 1000;
  const target = Math.max(0, durationSeconds ? Math.min(seconds, durationSeconds) : seconds);
  // Bind captions to the requested movie clock, not the old decoder clock:
  // an indexed or warm seek can take time to display its first new frame.
  const refreshSeekCaptions = () => loadMoreEmbeddedSubtitles({ seeked: true, atSeconds: target });
  if (video.dataset.indexed === "1" && !remuxMseCacheAllowed) {
    delete video.dataset.indexed;
    void restartTranscodeAt(target, { wasPlaying: playerIsPlaying(), forceNative: true });
    refreshSeekCaptions();
    return true;
  }
  if (video.dataset.indexed === "1" && Math.abs(target - absolutePlaybackSeconds()) > 0.2) {
    if (!state.pendingSeek) {
      // Indexed faststart MP4 supports standard HTTP byte-range seeking even
      // outside video.buffered; the browser fetches the needed moov/mdat.
      video.currentTime = target;
      state.currentMs = target * 1000;
      rememberPlayerDisplaySeconds(target);
      refreshSeekCaptions();
      renderSubtitles();
      updateCompatControls();
      return true;
    }
  }
  if (video.dataset.progressive === "1" && !state.pendingSeek
    && isPlayerTimeBuffered(target)) {
    hideLoadingForBufferedSeek();
    video.currentTime = target;
    state.currentMs = target * 1000;
    rememberPlayerDisplaySeconds(target);
    refreshSeekCaptions();
    renderSubtitles();
    updateCompatControls();
    return true;
  }
  if (video.dataset.progressive === "1" && !isPlayerTimeBuffered(target)) {
    // Even a 50ms seek can cross a decoded GOP boundary into a real MSE gap.
    // Do NOT let the generic <200ms path write video.currentTime into sparse
    // SourceBuffer time. Preserve the selected audio/source and play intent,
    // and use an actually verified completed MP4, independent GOP, or bounded
    // native fallback with a fresh explicit movie-clock seek.
    const wasPlaying = playerIsPlaying();
    if (readyIndexedVideo() && openIndexedSeekAt(target, { wasPlaying })) {
      refreshSeekCaptions();
      return true;
    }
    if (openProgressiveSeekAt(target, { wasPlaying })) {
      refreshSeekCaptions();
      return true;
    }
    if (!seekGapViaVerifiedIndexedOrNative(target, { wasPlaying }))
      scheduleTranscodeSeek(target, { forceNative: true });
    refreshSeekCaptions();
    return true;
  }
  if (video.dataset.mode === "transcode" && Math.abs(target - absolutePlaybackSeconds()) > 0.2
    && typeof readyIndexedVideo === "function" && readyIndexedVideo()
    && openIndexedSeekAt(target, { wasPlaying: playerIsPlaying() })) {
    refreshSeekCaptions();
    return true;
  }
  if (video.dataset.mode === "transcode" && Math.abs(target - absolutePlaybackSeconds()) > 0.2
    && openProgressiveSeekAt(target, { wasPlaying: playerIsPlaying() })) {
    refreshSeekCaptions();
    return true;
  }
  const warm = remuxMseWarmSeek;
  const pendingWarm = Boolean(warm && state.pendingSeek === warm.pending
    && remuxMseSession === warm.session && video.src === warm.src
    && state.currentSource === warm.source && state.transcodeContext === warm.context
    && playbackLoadRequestId === warm.loadId);
  if (video.dataset.mode === "transcode" && pendingWarm && warm.pending.target === target
    && warmSeekOwnsTarget(warm) && video.currentSrc === warm.src && !video.error) return true;
  if (video.dataset.mode === "transcode" && (pendingWarm || Math.abs(target - absolutePlaybackSeconds()) > 0.2)
    && typeof seekInsideRemuxMse === "function" && seekInsideRemuxMse(target)) {
    refreshSeekCaptions();
    return true;
  }
  if (video.dataset.mode === "transcode" && Math.abs(target - absolutePlaybackSeconds()) > 0.2
    && seekGapViaVerifiedIndexedOrNative(target, { wasPlaying: playerIsPlaying() })) {
    refreshSeekCaptions();
    return true;
  }
  // Fragmented transcodes are intentionally treated as timestamped windows,
  // not as one ever-growing seekable file. Native seeking inside a generated
  // fragment is browser-dependent and was the source of the broken +/-10s
  // behavior. Re-open the transcode at the absolute movie timestamp instead.
  // A pending target is only a virtual clock until its native copy is installed.
  // Even a tiny change (including phone scrub commit after cancel/preservePending)
  // must supersede the pending seek rather than write into the old decoder.
  const pending = state.pendingSeek;
  const cold = typeof transcodeStartAttempt === "undefined" ? null : transcodeStartAttempt;
  const liveCold = Boolean(pending && cold?.pending === pending
    && cold.ownerSource === state.currentSource && cold.ownerContext === state.transcodeContext
    && cold.ownerLoadId === playbackLoadRequestId && !cold.controller.signal?.aborted
    && (!cold.installedSrc || cold.installedSrc === video.src));
  if (video.dataset.mode === "transcode" && liveCold && target === pending.target) return true;
  const pendingTranscodeRetarget = Boolean(pending
    && (liveCold || (preservedCurrent && pending === preservedPending) || pending.timer
      || (!pending.streamInstalled && typeof ownsAcceptedNativeCopy === "function"
        && ownsAcceptedNativeCopy(acceptedNativeCopyOwner))));
  if (video.dataset.mode === "transcode"
    && (pendingWarm || pendingTranscodeRetarget || Math.abs(target - absolutePlaybackSeconds()) > 0.2)) {
    scheduleTranscodeSeek(target);
    // A transcode seek replaces the URL rather than dispatching native
    // seeking/timeupdate on the old video. Request the new subtitle window
    // immediately, including when the user seeks while paused.
    refreshSeekCaptions();
    return true;
  }
  if (Math.abs(target - absolutePlaybackSeconds()) > 0.2 && frame.classList.contains("has-video")) {
    if (isPlayerTimeBuffered(target)) {
      clearBufferingTimer();
      hideLoadingForBufferedSeek();
    } else {
      setPlayerLoading(18, "Seeking", formatTime(target * 1000));
    }
  }
  video.currentTime = video.dataset.mode === "transcode" ? Math.max(0, target - state.transcodeBaseOffsetSeconds) : target;
  state.currentMs = target * 1000;
  rememberPlayerDisplaySeconds(target);
  refreshSeekCaptions();
  renderSubtitles();
  updateCompatControls();
  return true;
}

export function seekPlayerBy(deltaSeconds) {
  return seekPlayerTo(absolutePlaybackSeconds() + deltaSeconds);
}

// ← and → seek 10 seconds, like the Back and Forward buttons. They also work right after a
// player control was used: on a focused player button, and on the position bar (its own arrow
// step would move it a tenth of a second). Elsewhere, focused fields and buttons keep their keys.
export function playerArrowSeek(event, tag) {
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return false;
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return false;
  if (!$("#view-watch")?.classList.contains("is-active") || !frame.classList.contains("has-video")) return false;
  const target = event.target;
  // On TV the remote owns focus navigation. Only OK-armed timeline arrows
  // use this shortcut; do not seek if a focus event briefly falls through.
  if (document.documentElement.classList.contains("lvl-tv")
      && (target?.id !== "compat-progress" || !target.hasAttribute("data-tv-adjusting"))) return false;
  const playerControl = frame.contains(target) && (tag === "button" || target.id === "compat-progress") && !target.closest?.('[role="menu"]');
  if (!playerControl && (["input", "textarea", "select", "button"].includes(tag) || target?.isContentEditable)) return false;
  event.preventDefault();
  seekPlayerBy(event.key === "ArrowLeft" ? -10 : 10);
  return true;
}

// While the pop-up has the video, nothing in LVL's window may start it again: its frame is
// hidden, Chromium pauses hidden muted video "to save power", and a seek or recovery still
// in progress then ended in a "Video synchronization unavailable" error. Same as a pause
// by the user, plus any pending start or seek is dropped.
// Explicit one-shot capture; callers can arm before Play and take after Stop.
export function armPauseProvenance() {
  return armPauseTrace({ video, getContext: () => ({
    source: state.currentSource, context: state.transcodeContext, remux: remuxMseSession,
    loadId: playbackLoadRequestId, pending: state.pendingSeek,
    selectedAudio: state.selectedAudioTrack, audioIndex: state.transcodeContext?.audioIndex,
    audioMode: normalizeAudioMode(audioOutputMode), base: state.transcodeBaseOffsetSeconds,
    recoveryWantsPlay: recoveryPlaybackRequested, pauseSerial: recoveryPauseSerial,
    sourceFramePending: isNewSourceFramePending(),
    cuePauseEnabled: state.pauseAfterCue, hadCue: Boolean(state.lastCueId),
  }) });
}
export function takePauseProvenance() { return takePauseTrace(video); }

export function suspendPlayerForPopup() {
  if (typeof cancelDirectReadWait === "function") cancelDirectReadWait();
  cancelTranscodeStart();
  recoveryPlaybackRequested = false;
  recoveryPauseSerial += 1;
  pauseWithReason(video, "popup-suspend");
  clearBufferingTimer();
}

export function wirePlayerVideoEvents() {
  if (typeof installTorrentPauseOwner === "function" && !video.__lvlRetireTorrentPause) {
    const stable = () => sourceQualityAdmitted(state.currentSource) && !watchPendingSelection
      && !state.pendingSeek && !state.scrubbing && !video.seeking && !video.error && !video.ended
      && !recoveryBusy && recoveryDisplayPhase !== "recovering" && recoveryDisplayPhase !== "failed"
      && !transcodeStartAttempt && !isNewSourceFramePending()
      && frame.classList.contains("has-video");
    const surface = () => viewActive("watch") || frame.classList.contains("is-document-pip")
        || $("#view-watch")?.classList.contains("is-floating") || floatingDesktopWindow
        || document.pictureInPictureElement === video;
    const snapshot = () => {
      const source = state.currentSource, intent = playbackIntentOwner.current();
      const lease = source?.sessionLease;
      if (source?.kind !== "torrent" || !["pending", "adopted"].includes(intent?.phase) || !lease?.id
        || lease.id !== source.sessionId || !lease.leaseToken || !lease.incarnation
        || !Number.isSafeInteger(source.fileIndex) || source.fileIndex < 0
        || !Number.isSafeInteger(video.__lvlLoadGeneration)
        || video.__lvlSourceOwner !== `torrent:${source.infoHash}:${source.fileIndex}`
        || !["torrent-direct", "transcode"].includes(video.dataset.mode)
        || !video.src) return null;
      return { source, lease, token: intent.token, phase: intent.phase, loadId: playbackLoadRequestId,
        generation: video.__lvlLoadGeneration, sourceOwner: video.__lvlSourceOwner,
        src: video.src, fileIndex: source.fileIndex };
    };
    let attachment = null;
    video.__lvlCaptureTorrentPauseAttachment = () => {
      attachment = snapshot();
      video.__lvlFinishTorrentPauseAttachment?.();
    };
    const owner = (assignedOnly = false) => {
      const live = snapshot();
      if (!attachment || !live || (!assignedOnly && video.currentSrc !== live.src)
        || Object.keys(attachment).some(key => key !== "phase" && attachment[key] !== live[key])) return null;
      return { ...live, attachment };
    };
    const retainedPausedSettings = () => Boolean(settingsWatchDetour && !settingsWatchDetour.wasPlaying
      && settingsWatchDetour.source === state.currentSource && settingsWatchDetour.loadId === playbackLoadRequestId
      && playbackIntentOwner.owns(settingsWatchDetour.token));
    installTorrentPauseOwner(video, {
      owner,
      eligible: () => stable() && surface() && video.readyState >= 2,
      pauseEligible: () => stable() && (surface() || retainedPausedSettings()) && video.readyState >= 2,
      resumeEligible: () => stable() && surface(),
      onAdopted: listener => playbackIntentOwner.onAdopted(listener),
      notify: message => toast(message, { tone: "error", timeout: 8000 }),
    });
  }
  if (window.__LVL_PAUSE_PROVENANCE === true) armPauseProvenance();
  // Android's MediaSession passes movie seconds, including after a copied
  // transcode reopened the decoder at an offset. The same source-aware seek
  // transaction as Watch's timeline owns the request and pause intent.
  video.__lvlAbsoluteTime = absolutePlaybackSeconds;
  video.__lvlDurationSeconds = () => playerDurationMs() / 1000;
  document.addEventListener?.("lvl:media-session-seek", (event) => {
    const seconds = Number(event.detail?.seconds);
    if (!Number.isFinite(seconds) || seconds < 0
      || !state.currentSource || !frame.classList.contains("has-video")) return;
    if (seekPlayerTo(seconds)) event.preventDefault();
  });
  // Detect tab hide/show even when Chromium throttles both video callbacks
  // and interval timers for the entire background interval.
  document.addEventListener?.("visibilitychange", () => recoveryPictureVisible());
  video.addEventListener("seeking", () => {
    if (typeof isNewSourceFramePending === "function" && isNewSourceFramePending()) return;
    if (typeof clearStreamStatusLabel === "function") clearStreamStatusLabel();
    if (typeof invalidateStreamStatus === "function") invalidateStreamStatus();
    if (typeof recoveryDisplayPhase !== "undefined" && recoveryDisplayPhase !== "recovering") recoveryStallDiagnosis = null;
    invalidateSubtitleFrameClock();
    // Native seeking while paused can dispatch no timeupdate. The subtitle
    // timeline must jump to the new playhead immediately.
    state.currentMs = absolutePlaybackSeconds() * 1000;
    rememberPlayerDisplaySeconds(state.currentMs / 1000);
    if (!state.pendingSeek?.priming) loadMoreEmbeddedSubtitles({ seeked: true });
    clearAutoNext();
    recoveryWaitingSince = null;
    if (isPlayerTimeBuffered(video.currentTime)) {
      clearBufferingTimer();
      hideLoadingForBufferedSeek();
    } else if (video.dataset.mode !== "transcode" && frame.classList.contains("has-video") && $("#video-loading")?.hidden) {
      setPlayerLoading(18, "Seeking", formatTime(video.currentTime * 1000));
    }
    renderSubtitles();
    if (usesAndroidWatchChrome()) updateCompatControls(true);
    // Check the new playhead promptly, even if playback remains paused. Already
    // matched subtitle anchors stay valid; only missing local speech coverage is sought.
    if (audioSync.key) scheduleAudioSync(400);
  });
  video.addEventListener("loadedmetadata", updateCompatControls);
  video.addEventListener("loadstart", invalidateSubtitleFrameClock);
  video.addEventListener("seeked", schedulePresentedSubtitleFrame);
  video.addEventListener("seeked", () => {
    if (usesAndroidWatchChrome()) updateCompatControls(true);
  });
  video.addEventListener("loadedmetadata", refreshEpisodeSkipOptions);
  video.addEventListener("durationchange", updateCompatControls);
  video.addEventListener("durationchange", refreshEpisodeSkipOptions);
  video.addEventListener("progress", updateCompatControls);
  video.addEventListener("canplay", () => {
    if (typeof isNewSourceFramePending === "function" && isNewSourceFramePending()) return;
    schedulePresentedSubtitleFrame();
    markPlaybackMotion();
    clearBufferingTimer();
    if (video.dataset.indexed === "1" && !state.pendingSeek && video.readyState >= 3) {
      frame.classList.remove("source-transition");
      hideLoadingForBufferedSeek();
    }
    if (!state.pendingSeek) finishPlayerLoading();
    updateCompatControls();
  });
  video.addEventListener("playing", () => {
    if (settingsWatchRejectHiddenPlay()) return;
    if (!sourceQualityAdmitted(state.currentSource)) {
      pauseWithReason(video, "unadmitted-playing-rejected");
      return;
    }
    if (typeof isNewSourceFramePending === "function" && isNewSourceFramePending()) return;
    if (typeof clearStreamStatusLabel === "function") clearStreamStatusLabel();
    if (typeof invalidateStreamStatus === "function") invalidateStreamStatus();
    recoveryStallDiagnosis = null;
    if (recoveryDisplayPhase === "recovering") renderRecoveryOverlay();
    schedulePresentedSubtitleFrame();
    if (!state.pendingSeek?.priming) {
      refreshSubtitleClockForInteraction();
      renderSubtitles();
    }
    if (autoNextInterval !== null) clearAutoNext();
    if (currentRecoveryKey() && recoveryWatchTimer === null) beginRecoveryWatch();
    clearBufferingTimer();
    markPlaybackMotion();
    if (video.dataset.indexed === "1" && !state.pendingSeek && video.readyState >= 3) {
      frame.classList.remove("source-transition");
      hideLoadingForBufferedSeek();
    }
    recoveryWaitingSince = null;
    if (!state.pendingSeek) finishPlayerLoading();
    if (video.dataset.mode === "transcode") $("#media-status").textContent = "TORRENT - TRANSCODE PLAYING";
    else if (video.dataset.mode === "torrent-direct") $("#media-status").textContent = "TORRENT - PLAYING";
    updateCompatControls();
    scheduleAudioSync(1500);
  });
  video.addEventListener("play", () => {
    if (settingsWatchRejectHiddenPlay()) return;
    if (ownsStorageRecovery(storageRecoveryTicket)) {
      pauseWithReason(video, "storage-recovery-pause");
      return;
    }
    const alternate = recoveryAlternateIntent;
    if (alternate && alternate.loadId === playbackLoadRequestId && !alternate.wantsPlay) {
      // A delayed play() or decoder start from B must not undo a real Pause.
      pauseWithReason(video, "alternate-late-play-rejected");
      return;
    }
    if (watchPendingSelection || !sourceQualityAdmitted(state.currentSource)) {
      pauseWithReason(video, "unadmitted-play-rejected");
      return;
    }
    if (typeof isNewSourceFramePending === "function" && isNewSourceFramePending()) return;
    recoveryPauseSerial += 1;
    recoveryPlaybackRequested = true;
    // Also cover browser media-key or native play calls bypassing resumePlayback.
    // restartTranscodeAt clears the snapshot before starting the replacement,
    // preventing recursive reloads.
    // An explicit Play after a previous exhausted failure is a fresh attempt.
    // Replace the stale red error panel with the normal branded loader instead
    // of carrying the old recovery incident into pause/resume.
    if (recoveryDisplayPhase === "failed" && !state.pendingSeek) {
      resetRecoveryDisplay();
      setPlayerLoading(28, "Resuming playback");
    }
    resyncTranscodeAfterLongPause();
  });
  video.addEventListener("pause", () => {
    if (ownsStorageRecovery(storageRecoveryTicket)) return;
    if (typeof isNewSourceFramePending === "function" && isNewSourceFramePending()) return;
    if (!recoveryPlaybackRequested && typeof clearStreamStatusLabel === "function") clearStreamStatusLabel();
    if (typeof invalidateStreamStatus === "function") invalidateStreamStatus();
    if (!recoveryPlaybackRequested) recoveryStallDiagnosis = null;
    if (!state.pendingSeek?.priming) {
      refreshSubtitleClockForInteraction();
      renderSubtitles();
    }
    if (state.pendingSeek?.priming && transcodeStartAttempt?.mutedForPreroll
      && !video.error) {
      // Browser/media-key Pause during silent preroll changes desired playback
      // intent. Continue only the hidden/muted preroll, then remain paused at
      // the requested frame instead of stranding the seek.
      transcodeStartAttempt.lateCopyRefinement?.cancel();
      state.pendingSeek.wasPlaying = false;
      notePauseIntent(video, "preroll-pause-event-intent");
      void video.play().catch(() => {});
      updateCompatControls();
      return;
    }
    // Browser media failures can emit pause BEFORE populating video.error. Our
    // own Pause controls clear intent immediately; native/media-key pauses clear
    // it after a short grace period for the matching error event to arrive.
    const pauseSerial = ++recoveryPauseSerial;
    if (!video.error && recoveryPlaybackRequested) window.setTimeout(() => {
      if (pauseSerial === recoveryPauseSerial && video.paused && !video.error
        && !state.pendingSeek && !(recoveryBusy && playbackRecovery.pendingSourceKey)) {
        // Source replacement pauses the old decoder before Library metadata
        // resolves. Its synthetic Pause must not cancel the already-requested
        // recovery after one second; explicit Pause clears intent immediately.
        recoveryPlaybackRequested = false;
        notePauseIntent(video, "pause-grace-cleared-intent");
        if (recoveryDisplayPhase !== "recovering") {
          if (typeof clearStreamStatusLabel === "function") clearStreamStatusLabel();
          recoveryStallDiagnosis = null;
        }
      }
    }, 1000);
    noteTranscodePause();
    clearBufferingTimer();
    recoveryWaitingSince = null;
    if (recoveryDisplayPhase === "recovering" && !state.pendingSeek && state.loadingProgress >= 100) resetRecoveryDisplay();
    // The old stream pauses while a merged seek waits: keep "Seeking" up until the new one plays.
    if (!state.pendingSeek && !video.error && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && $("#video-loading")
      && !(typeof failedCopySeekAdvisory !== "undefined" && failedCopySeekAdvisory)) $("#video-loading").hidden = true;
    if (!state.pendingSeek) recordWatchProgress({ force: true });
    updateCompatControls();
  });
  video.addEventListener("waiting", () => {
    if (typeof isNewSourceFramePending === "function" && isNewSourceFramePending()) return;
    if (currentRecoveryKey() && recoveryWaitingSince === null) recoveryWaitingSince = Date.now();
    if (video.dataset.mode === "transcode" || video.dataset.mode === "torrent-direct") scheduleBufferingIndicator();
  });
  video.addEventListener("stalled", () => {
    if (typeof isNewSourceFramePending === "function" && isNewSourceFramePending()) return;
    if (currentRecoveryKey() && recoveryWaitingSince === null) recoveryWaitingSince = Date.now();
    scheduleBufferingIndicator();
  });
  video.addEventListener("error", () => {
    if (ownsStorageRecovery(storageRecoveryTicket)) return;
    // Unloading A while B resolves can dispatch an old media error after the
    // branded B loader is already visible. New B errors are still handled once
    // B's assigned currentSrc is actively loading.
    if (typeof isNewSourceFramePending === "function" && isNewSourceFramePending()
      && (!sourceFrameGateOwnsDecoder(sourceFrameGate) || !video.error)) return;
    if (typeof failedCopySeekAdvisory !== "undefined" && failedCopySeekAdvisory) {
      if (!video.error) return;
      if (retireFailedCopySeekForMediaError()) return;
    }
    if (state.pendingSeek?.priming) {
      if (!state.pendingSeek.streamInstalled) return;
      if (typeof transcodeStartAttempt !== "undefined" && transcodeStartAttempt?.fallbackToNative?.()) return;
      // MediaError hides HTTP statuses from <video>. Resource Timing may expose
      // the same-origin status of its *existing* request; inspect it without
      // launching another FFmpeg conversion or replaying a stale source URL.
      const mediaCode = Number(video.error?.code) || 0;
      const mediaKind = video.currentSrc?.startsWith("blob:") ? "MSE" : "native";
      let responseStatus = 0;
      let startupFailureContext = "";
      try {
        if (typeof performance !== "undefined" && /^https?:\/\//.test(String(video.currentSrc || ""))) {
          const matches = performance.getEntriesByName(video.currentSrc, "resource");
          const latest = matches?.at(-1);
          const observed = Number(latest?.responseStatus);
          if (Number.isInteger(observed) && observed >= 100 && observed <= 599) responseStatus = observed;
          // Resource Timing alone cannot identify which backend stage failed.
          // Require a timing entry from this attempt before appending the
          // separate, bounded source observation to the existing HTTP detail.
          startupFailureContext = startupProbeFailureContext(currentStartupProbeAttempt(), latest, Date.now());
        }
      } catch { /* Timing details are optional; never affect playback. */ }
      playbackMetrics?.record("conversion-media-error", {
        mediaErrorCode: mediaCode, transport: mediaKind.toLowerCase(),
        httpStatus: responseStatus || null, targetSeconds: Number(state.pendingSeek.target) || 0,
      });
      if (typeof waitForMissingTorrentSeek === "function"
        && mediaKind === "native" && mediaCode === 4
        && (!responseStatus || responseStatus === 200)
        && waitForMissingTorrentSeek(Number(state.pendingSeek.target) || 0,
          Boolean(state.pendingSeek.wasPlaying))) return;
      // A device can advertise HEVC/AV1 support but reject its actual remuxed
      // fMP4 after a seek. If Resource Timing confirms a successful HTTP 200,
      // do not waste two FFmpeg slots retrying the same unsupported codec.
      // When the HTTP status is unavailable, retain bounded transient retries
      // before ONE compatibility fallback. Never silently tone-map HDR, repeat
      // a downgrade, or disguise an observed HTTP 429/5xx as a decoder issue.
      const probeVideo = state.currentMediaProbe?.video || {};
      const inputCodec = String(probeVideo.codec || "").toLowerCase();
      const failedCopy = state.transcodeContext?.copyVideo
        && !state.transcodeContext?.forceH264
        && !transcodeStartAttempt?.pendingCodecFallback && mediaKind === "native";
      const isHdr = automaticVideoHdrRisk(state.currentMediaProbe);
      const tryCompatibleVideoFallback = ({ requireHttpSuccess = false } = {}) => {
        if (!allowCompatibilityFallback(state.currentSource) || mediaCode !== 4 || !failedCopy || isHdr || !serverCanConvertVideo()
          || !["hevc", "h265", "av1"].includes(inputCodec)
          || (responseStatus !== 0 && responseStatus !== 200)
          || (requireHttpSuccess && responseStatus !== 200)) return false;
        const target = Number(state.pendingSeek.target) || 0;
        const wasPlaying = Boolean(state.pendingSeek.wasPlaying);
        void openTranscodeAt(target, { wasPlaying, forceNative: true, fallbackH264: true });
        return true;
      };
      if (tryCompatibleVideoFallback({ requireHttpSuccess: true })) return;
      if (transcodeStartAttempt?.retryTransient?.(video.error || new Error("The media window closed"))) return;
      if (tryCompatibleVideoFallback()) return;
      const details = ["The converted stream failed before the requested frame.",
        mediaCode ? `Media error ${mediaCode} (${mediaKind}).` : "",
        responseStatus ? `HTTP ${responseStatus}.` : "",
        startupFailureContext].filter(Boolean).join(" ");
      cancelTranscodeStart();
      pauseWithReason(video, "priming-media-error");
      setPlayerLoading(100, "Video synchronization unavailable",
        details, { error: true });
      return;
    }
    if (typeof fallbackActiveRemuxMseToNative === "function" && fallbackActiveRemuxMseToNative()) return;
    if (video.paused && state.loadingProgress >= 100 && !state.pendingSeek && !recoveryPlaybackRequested) return;
    if (currentRecoveryKey() && !recoveryBusy) {
      void recoverPlayback("error");
      return;
    }
    frame.classList.remove("source-transition");
    $("#video-loading").hidden = true;
    if (video.dataset.mode === "torrent-direct") $("#media-status").textContent = "This video's format can't play directly. Try another source.";
    if (video.dataset.mode === "transcode") $("#media-status").textContent = "Converting this video failed. Try another source.";
  });
}

export function progressTimeAt(clientX) {
  if (typeof playerDurationMs === "function" && !playerDurationMs()) return 0;
  const rect = compatProgress.getBoundingClientRect();
  const ratio = rect.width ? Math.max(0, Math.min(1, (clientX - rect.left) / rect.width)) : 0;
  return ratio * (Number(compatProgress.max) || 0);
}
export function showScrubTime(seconds) {
  const bubble = $("#player-scrub-time");
  if (typeof playerDurationMs === "function" && !playerDurationMs()) {
    if (bubble) bubble.hidden = true;
    return;
  }
  const max = Number(compatProgress.max) || 0;
  if (!bubble || !max) return;
  bubble.hidden = false;
  const segment = episodeTimelineRanges().find((range) => seconds >= range.start && seconds < range.end);
  bubble.textContent = `${formatTime(seconds * 1000)}${segment ? ` - ${segment.label}` : ""}`;
  const ratio = Math.max(0, Math.min(1, seconds / max));
  const width = compatProgress.getBoundingClientRect().width;
  // Longer chapter labels must not be clipped at either rounded video edge.
  const margin = bubble.offsetWidth / 2 + 6;
  bubble.style.left = width
    ? `${Math.max(Math.min(margin, width / 2), Math.min(width - Math.min(margin, width / 2), ratio * width))}px`
    : `${ratio * 100}%`;
}
export function endScrub() {
  if (!state.scrubbing) return;
  state.scrubbing = false;
  $("#player-scrub-time").hidden = true;
  updateCompatControls();
  if (usesDesktopPlayerControls()) schedulePlayerControlsHide();
}

export function wirePlayerSourceButtons() {
  wireVideoQualityPreference(app$("#settings-video-quality-intent"),
    app$("#settings-video-quality-persistence"), app$("#settings-video-quality-save"),
    message => toast(message, { tone: "error" }));
  $("#player-clear-storage-retry")?.addEventListener("click", async () => {
    const ticket = storageRecoveryTicket;
    if (!ownsStorageRecovery(ticket) || ticket.busy) return;
    ticket.busy = true;
    const button = $("#player-clear-storage-retry");
    if (button) button.disabled = true;
    try {
      // A typed failure on the active source may own the largest download.
      // Detach only that exact failed decoder; a pre-acquisition failure must
      // never clear the unrelated outgoing player's live lease.
      if (ticket.failedLease && !ticket.detached) {
        stopTransferStats();
        cancelTranscodeStart();
        video.__lvlSourceOwner = null;
        setMediaSource({ src: "", title: ticket.owner.title, status: "DEVICE OUT OF STORAGE", mode: "idle" });
        ticket.detached = true;
        if (!ownsStorageRecovery(ticket)) return;
        setPlayerLoading(100, "Device out of storage", "Clearing cached videos…", { error: true, storageRecovery: true });
      }
      const result = await postJson("/api/storage/clear-player", {
        confirmClearDownloads: true, ...(ticket.failedLease ? { ownerLease: ticket.failedLease } : {}),
      });
      if (!ownsStorageRecovery(ticket)) return;
      if (!storageRecoveryCanRetry(result, ticket.requiredFileBytes)) {
        const remaining = Number(result?.remainingBytes);
        const detail = Number.isFinite(remaining) && remaining > 0
          ? `${Math.ceil(remaining / 1024 ** 2)} MB of protected or uncleared downloads remain. Free device storage before retrying.`
          : "Not enough space was recovered. Free device storage before retrying.";
        setPlayerLoading(100, "Device out of storage", detail, { error: true, storageRecovery: true });
        return;
      }
      playbackRecovery = createPlaybackRecoveryState();
      const accepted = await ticket.retry();
      if (ownsStorageRecovery(ticket)) {
        if (accepted) storageRecoveryTicket = null;
        else setPlayerLoading(100, "Couldn't retry this source", "The saved selection changed. Choose it again in Library.", { error: true, storageRecovery: true });
      }
    } catch {
      if (ownsStorageRecovery(ticket))
        setPlayerLoading(100, "Device out of storage", "Could not clear cached videos. Free device storage and try again.", { error: true, storageRecovery: true });
    } finally {
      ticket.busy = false;
      if (ownsStorageRecovery(ticket) && button) button.disabled = false;
    }
  });
  $("#player-retry-source")?.addEventListener("click", async () => {
    const selection = sourceRecoveryTicket;
    if (selection) {
      // Before acquisition succeeds currentSource may still be the outgoing
      // episode. Never fall through to retry that unrelated source.
      if (!ownsSourceRecovery(selection) || selection.busy) return;
      selection.busy = true;
      try {
        resetRecoveryDisplay();
        playbackRecovery = createPlaybackRecoveryState();
        const accepted = await selection.retry();
        if (!accepted && ownsSourceRecovery(selection))
          setPlayerLoading(100, "Couldn't retry this source", "The saved selection changed. Choose it again in Library.", { error: true, sourceRecovery: true });
      } catch {
        if (ownsSourceRecovery(selection))
          setPlayerLoading(100, "Couldn't retry this source", "Choose the source again in Library.", { error: true, sourceRecovery: true });
      } finally { selection.busy = false; }
      return;
    }
    if (transcodeStartAttempt?.awaitingUserGesture && transcodeStartAttempt.resumeAfterGesture?.()) return;
    if (failedCopySeekAdvisory) {
      // MediaError can be populated before the queued error event runs.
      if (video.error) {
        retireFailedCopySeekForMediaError();
        return;
      }
      const ticket = failedCopySeekAdvisory;
      if (ownsFailedCopySeekAdvisory(ticket)) seekPlayerTo(ticket.target);
      else clearFailedCopySeekAdvisory();
      return;
    }
    const retry = currentWatchRetry(absolutePlaybackSeconds());
    resetRecoveryDisplay();
    playbackRecovery = createPlaybackRecoveryState();
    const accepted = retry();
    if (accepted === false)
      setPlayerLoading(100, "Couldn't retry this source", "The saved selection changed. Choose it again in Library.", { error: true });
  });
  $("#player-dismiss-seek-failure")?.addEventListener("click", () => {
    if (failedCopySeekAdvisory && video.error) {
      retireFailedCopySeekForMediaError();
      return;
    }
    clearFailedCopySeekAdvisory({ restoreFocus: true });
  });
  $("#player-choose-source")?.addEventListener("click", () => {
    sourceRecoveryTicket = null;
    clearFailedCopySeekAdvisory();
    resetRecoveryDisplay();
    $("#video-loading").hidden = true;
    $("#player-source-switcher")?.click();
  });
}

export function syncPlayerSpeed() {
  const rate = Number(video.playbackRate) || 1;
  const label = `${Number(rate.toFixed(2))}×`;
  const trigger = $("#speed-select");
  if (trigger) {
    trigger.textContent = label;
    trigger.setAttribute("aria-label", `Playback speed: ${label}`);
  }
  $$("#player-speed-menu [data-speed]").forEach((button) => {
    button.setAttribute("aria-checked", String(Number(button.dataset.speed) === rate));
  });
}
