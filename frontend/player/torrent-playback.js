// Opening torrents and local files, and choosing their video files.
import { emptyMarkup, escapeHtml, icon, metaMarkup, toast } from "../ui/ui.js";
import { waitForStartupMediaProbe, startupMediaProbeBudget, requestStartupMediaProbe } from "./media-startup.js";
import { isDeviceOutOfStorage } from "./storage-recovery.js";
import { sourceStartupFailureDetail } from "./stream-status.js";
import { bindVideoQualityIntent, capturedVideoQuality, isVideoQualityIntent, originalDirectStreamUrl, sourceQualityAdmitted } from "./video-quality-intent.js";
import { adoptTorrentMediaOwner, torrentLeaseBoundToOtherFile, torrentMediaUrl } from "./torrent-pause-owner.js";
import { automaticVideoHdrRisk, browserPlaybackBlockDetail, createPlaybackAdmissionObservation, selectBrowserPlaybackWithCapabilities } from "./browser-media.js";
import { rememberTvVideoAdmission } from "./playback-diagnostics.js";
import { formatBytes, frame, playbackMetrics, popupPlayer, state, TITLE_STATUS, video } from "../../app.js";
import { $, setToolStatus } from "../app/dom.js";
import { fetchJson, postJson } from "../app/http.js";
import { rememberWatchSelection, switchView, viewActive } from "../app/navigation.js";
import { mayShareTorrentResource, playbackIntentOwner, playbackSessionReservationOwner, torrentResourceKey } from "./playback-intent.js";
import { playerStorageLimit } from "../settings/storage-settings.js";
import {
  absolutePlaybackSeconds, beginSourceTransition, blockCurrentVideoRoute, cancelTranscodeStart, changeRecoverySource,
  clearBufferingTimer, openTranscodeAt, recoveryBusy, rebindRecoveryAfterNavigation, resetRecoveryDisplay, restartTranscodeAt,
  revealPlayerControls, setMediaSource, setPlayerLoading, setPlayerLoadingTitle, showPlayerStorageRecovery, showPlayerSourceRecovery, startTransferStats,
  stopTransferStats, suspendWatchForSettings, updateCompatControls, updateTransferStats,
} from "./player-core.js";
import {
  applyLanguagePreferencesToTracks, cleanMediaTitle, episodeIdentity, normalizeCollectionTitle,
  preferredAudioTrackIndex, releaseNeedsAudioTranscode, sourceTagFor, updatePlayerIdentity,
} from "./player-tracks.js";
import { audioOutputMode, renderPlayerAudioMenu, switchAudioTrack } from "./player-menus.js";
import { cancelPhoneTimelineScrub } from "./phone-seek-lifecycle.js";
import { serverCanConvertVideo } from "./video-conversion-capability.js";
import { refreshSubtitleTimelineFits } from "./subtitle-timing.js";
import { renderSubtitleStyleControls } from "./subtitle-style.js";
import {
  embeddedSubtitleImports, embeddedSubtitleProbePosition, enableDefaultEmbeddedSubtitles,
  retireEmbeddedSubtitleImports,
} from "./embedded-subtitles.js";
import { resetAudioSync } from "./audio-sync.js";
import { retireWebSubtitleImports } from "./subtitle-search.js";
import { refreshEpisodeSkipOptions } from "./episode-skips.js";
import { dismissPopupPlayer, floatingDesktopPending, floatingDesktopWindow } from "./floating-player.js";
import { renderWatchChapters, setWatchTheaterMode } from "../watch/watch-page.js";
import {
  buildLibrarySeries, catalogMediaKind, findLibrarySeriesByKey, libraryEntryById,
  librarySeriesKey, upsertLibrarySession,
} from "../library/library-data.js";
import { libraryChapterName, renderLibrary, updateLibrarySummary } from "../library/library-page.js";
import { saveLibrary } from "../app/saved-state.js";
import { renderHome } from "../home/home-page.js";
import { buttonText, catalogSeriesKey, librarySourceMetaFromStream, setButtonText } from "../catalog/catalog-search.js";

export function stopPlaybackIfHiddenAfterNavigation(destination, {
  preserveSettingsPlayback = false, retiringSettingsPlayback = false,
} = {}) {
  if (destination === "watch" || (!viewActive("watch") && !retiringSettingsPlayback)) return;
  // A source may still be resolving when Home is opened. The popup decision
  // was made before media could play: never let that old request start hidden
  // audio later unless an actual floating/PiP surface remains active.
  if ($("#view-watch")?.classList.contains("is-floating") || floatingDesktopWindow || (typeof popupPlayer !== "undefined" && popupPlayer.open)
    || floatingDesktopPending || document.pictureInPictureElement === video) return;
  if (preserveSettingsPlayback && destination === "settings" && suspendWatchForSettings()) {
    // Leave the settled decoder and its exact lease/load generation intact.
    // A hidden Watch must still stop refreshing its server TTL.
    stopTransferStats();
    return true;
  }
  video.__lvlRetireTorrentPause?.();
  playbackLoadRequestId += 1;
  if (typeof rotateWatchRetryAfterNavigation === "function") rotateWatchRetryAfterNavigation();
  retireEmbeddedSubtitleImports("Watch hidden without floating playback");
  retireWebSubtitleImports({ closeDialog: true });
  const currentIntent = playbackIntentOwner.current();
  if (currentIntent?.phase === "pending")
    playbackIntentOwner.cancelCurrentForNavigation(currentIntent.token);
  pendingDirectTorrentSelection = null;
  flushAbandonedLibrarySessions();
  cancelTranscodeStart();
  libraryPlaybackResolveController?.abort("left player without floating playback");
  libraryPlaybackResolveController = null;
  libraryPlaybackPendingMagnet = "";
  video.pause();
  clearBufferingTimer();
  stopTransferStats();
  resetRecoveryDisplay();
}

export function episodeSortKey(name) {
  const match = String(name).match(/S(\d{1,2})E(\d{1,4})(?!\d)/i)
    || String(name).match(/(?:^|\D)(\d{1,2})x(\d{1,4})(?:\D|$)/i);
  if (!match) return null;
  // The canonical chapter parser accepts four-digit episode numbers.
  // Reserve 10,000 ordinals per season to keep sort keys collision-free.
  return Number(match[1]) * 10_000 + Number(match[2]);
}

export function sortedVideoFiles(files) {
  return files.filter((file) => file.video).sort((a, b) => {
    const aEpisode = episodeSortKey(a.name);
    const bEpisode = episodeSortKey(b.name);
    if (aEpisode !== null && bEpisode !== null) return aEpisode - bEpisode;
    if (aEpisode !== null) return -1;
    if (bEpisode !== null) return 1;
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
  });
}

export function partitionTorrentVideos(files) {
  const videos = sortedVideoFiles(files);
  const bestByEpisode = new Map();
  videos.forEach((file) => {
    const key = episodeSortKey(file.name);
    if (key === null) return;
    const current = bestByEpisode.get(key);
    if (!current || Number(file.length || 0) > Number(current.length || 0)) bestByEpisode.set(key, file);
  });
  if (bestByEpisode.size < 2) return { primary: videos, extras: [] };
  const primaryIndexes = new Set([...bestByEpisode.values()].map((file) => file.index));
  return {
    primary: videos.filter((file) => primaryIndexes.has(file.index)),
    extras: videos.filter((file) => !primaryIndexes.has(file.index)),
  };
}

// Keep the intended title/episode visible in the normal split Watch layout
// while torrent discovery and media probing are still in progress.
export let watchPendingSelection = null;

// Explicit Settings clear only. Retire this page's exact torrent owner before
// the backend is asked to remove its download; do not release a newer source.
export function stopTorrentForStorageClear() {
  const source = state.currentSource;
  if (source?.kind !== "torrent") return null;
  const claim = claimPlaybackIntent("storage-clear");
  if (!claim) return null;
  dismissPopupPlayer();
  cancelPhoneTimelineScrub();
  retireEmbeddedSubtitleImports("clear downloaded videos");
  watchPendingSelection = null;
  stopTransferStats();
  clearBufferingTimer();
  resetRecoveryDisplay();
  state.currentSource = { kind: "idle", title: "No video loaded", sourceTag: "No source loaded", libraryId: null, fileIndex: null };
  state.currentMediaProbe = null;
  video.__lvlSourceOwner = null;
  changeRecoverySource(playbackLoadRequestId);
  resetAudioSync();
  setMediaSource({ src: "", title: "No video loaded", status: "NO SOURCE LOADED", mode: "idle" });
  updateTransferStats();
  renderWatchChapters();
  playbackIntentOwner.settle(claim.intent, "accepted");
  return source.sessionLease || null;
}

export async function releaseTorrentSession(lease, magnet = null, fromRetirement = false) {
  // A session ID alone has no deletion authority. A stale callback must never
  // be able to release a newer POST acquisition bearing the same ID.
  if (!lease?.id || !lease?.leaseToken || !lease?.incarnation || releasedTorrentLeases.has(lease)) return;
  if (!fromRetirement) {
    markAbandonedSession(lease, magnet);
    await flushAbandonedLibrarySessions();
    return;
  }
  if (torrentSessionHasConsumers(lease)) {
    markAbandonedSession(lease, magnet);
    return;
  }
  const existing = torrentLeaseReleasesInFlight.get(lease);
  if (existing) return existing;
  const request = (async () => {
    let response;
    try {
      const parameters = new URLSearchParams({ lease: lease.leaseToken, incarnation: lease.incarnation });
      const replacement = replacedLeaseModes.get(lease);
      if (replacement) parameters.set(replacement, "1");
      response = await fetch(`/api/torrents/${encodeURIComponent(lease.id)}?${parameters}`, { method: "DELETE" });
    } catch { /* Network interruption is retryable; no completed tombstone. */ }
    if (response?.ok || response?.status === 404 || response?.status === 410) {
      releasedTorrentLeases.add(lease);
      // A replaced source stopped; its files wait for this ticket.
      if (response?.status === 200) {
        const ticket = (await response.json().catch(() => null))?.discardTicket;
        if (typeof ticket === "string") replacementTickets.set(lease, ticket);
      }
      return;
    }
    // 409 means another stream still holds the final lease; retain and retry
    // the exact token after that stream closes, rather than marking success.
    markAbandonedSession(lease, magnet);
    if (!torrentLeaseRetryTimers.has(lease)) {
      const retry = setTimeout(() => {
        torrentLeaseRetryTimers.delete(lease);
        void flushAbandonedLibrarySessions();
      }, 2000);
      retry.unref?.();
      torrentLeaseRetryTimers.set(lease, retry);
    }
  })();
  torrentLeaseReleasesInFlight.set(lease, request);
  try { await request; }
  finally { if (torrentLeaseReleasesInFlight.get(lease) === request) torrentLeaseReleasesInFlight.delete(lease); }
}

export async function importCatalogStream(meta, stream, { button = null, seriesKey = null, quiet = false, rerenderLibrary = true, signal } = {}) {
  if (!stream?.magnet) throw new Error("Selected source did not provide a usable torrent hash.");
  const selected = seriesKey ? findLibrarySeriesByKey(seriesKey) : null;
  if (seriesKey && !selected) throw new Error("The selected Library title changed. Open it again before adding this source.");
  if (selected?.catalogId && meta?.id && (selected.catalogId !== meta.id
    || selected.type !== (meta.type === "movie" ? "movie" : "series")))
    throw new Error("This source belongs to a different verified catalog title.");
  // Importing without playback still holds a metadata resource lease. Its POST
  // can reuse an unresolved Library session, independently of selection intent.
  const reservation = playbackSessionReservationOwner.begin(null, stream.magnet);
  let oldText = "Add";
  let session;
  try {
    oldText = buttonText(button) || "Add";
    if (button) { button.disabled = true; setButtonText(button, "Opening…"); }
    if (!quiet) setToolStatus(TITLE_STATUS, "Checking the source…");
    session = await resolveTorrentMagnet(stream.magnet, (current, elapsed) => {
      if (!quiet) setToolStatus(TITLE_STATUS, `Opening the torrent… ${elapsed} s${current.numPeers ? `, ${current.numPeers} peer${current.numPeers === 1 ? "" : "s"}` : ""}`);
    }, { timeoutMs: 25_000, preferredFileIndex: Number.isInteger(stream.fileIdx) ? stream.fileIdx : null,
      signal, releaseOnFailure: false, onSession: (resolved) => observePlaybackMetadataSession(reservation, resolved) });
    if (selected && !findLibrarySeriesByKey(selected.routeKey || selected.key)?.sources.some((source) =>
      selected.sources.some((prior) => prior.id === source.id)))
      throw new Error("The selected Library title changed while this source was being resolved.");
    const entry = upsertLibrarySession(session, stream.magnet, {
      seriesKeyOverride: selected?.routeKey || catalogSeriesKey(meta),
      displayTitleOverride: meta.name,
      coverUrlOverride: meta.poster || "",
      catalogId: meta.id,
      catalogType: meta.type,
      mediaKind: catalogMediaKind(meta),
      sourceMeta: librarySourceMetaFromStream(stream),
      aliases: meta.aliases || [],
      render: false,
    });
    if (!entry) throw new Error("That torrent has no supported video file.");
    if (button) { setButtonText(button, "Added"); button.dataset.done = "1"; }
    if (!quiet) setToolStatus(TITLE_STATUS, `${meta.name} added to your Library`);
    if (rerenderLibrary && $("#view-library")?.classList.contains("is-active")) renderLibrary();
    else updateLibrarySummary();
    if (rerenderLibrary && state.homeLoaded && $("#view-home")?.classList.contains("is-active")) renderHome();
    return entry;
  } finally {
    retirePlaybackMetadataReservation(reservation, { session, releaseIfUnused: true, magnet: stream.magnet });
    if (button && button.dataset.done !== "1") { button.disabled = false; setButtonText(button, oldText); }
  }
}

function torrentFileRow(file) {
  const ext = file.name.split(".").pop()?.toUpperCase() || "";
  const episode = episodeIdentity(file.name);
  const chapter = libraryChapterName({ code: episode.code }) || episode.code;
  const hasTitle = episode.title && episode.title.toUpperCase() !== episode.code;
  const displayName = episode.code === "VIDEO" ? cleanMediaTitle(file.name) : hasTitle ? `${chapter}: ${episode.title}` : chapter;
  const facts = [ext, formatBytes(file.length), file.needsTranscode ? "Converted while it plays" : "Plays directly"];
  return `<div class="magnet-file">
    <div class="magnet-file__copy"><strong title="${escapeHtml(file.name)}">${escapeHtml(displayName)}</strong>${metaMarkup(facts)}</div>
    <button class="ui-btn ui-btn--secondary ui-btn--sm torrent-file-play" type="button" data-file-index="${file.index}">${icon("play")}<span>Play</span></button>
  </div>`;
}

function renderMagnetFiles(session) {
  const container = $("#magnet-files");
  const videoFiles = sortedVideoFiles(session.files || []);
  if (!videoFiles.length) {
    container.innerHTML = emptyMarkup({ compact: true, title: "No video files in this torrent" });
    return;
  }
  const { primary, extras } = partitionTorrentVideos(session.files || []);
  const looksLikeEpisodePack = extras.length > 0 && primary.every((file) => episodeSortKey(file.name) !== null);
  const headline = looksLikeEpisodePack
    ? `${primary.length} episode${primary.length === 1 ? "" : "s"}`
    : `${videoFiles.length} video${videoFiles.length === 1 ? "" : "s"}`;
  const extrasMarkup = extras.length
    ? `<details class="magnet-extras"><summary>${extras.length} extra${extras.length === 1 ? "" : "s"} and other files ${icon("chevron-down")}</summary><div class="magnet-file-list">${extras.map(torrentFileRow).join("")}</div></details>`
    : "";
  container.innerHTML = `<h3 class="magnet-files__head">${headline}</h3><div class="magnet-file-list">${primary.map(torrentFileRow).join("")}</div>${extrasMarkup}`;
  container.querySelectorAll(".torrent-file-play").forEach((button) => button.addEventListener("click", () => {
    const file = session.files.find((item) => item.index === Number(button.dataset.fileIndex));
    if (file) void playTorrentFile(session, file);
  }));
}

// Chapters saved from series details carry their catalog code and title (pack files can be
// numbered 1…148 across seasons), so those win over what the file name suggests.
function torrentFileIdentity(entry, file, collectionTitle) {
  const label = entry?.chapterLabels?.[String(file?.index)];
  if (label?.code) return { episode: { code: label.code, title: label.title || label.code }, sourceTag: `${collectionTitle} · ${label.code}` };
  return { episode: episodeIdentity(file?.name || ""), sourceTag: sourceTagFor(file, collectionTitle) };
}

function setCurrentTorrentSource(session, file, qualityIntent, { startAtSeconds = 0, expectedSavedPin = null, recoveryCaptions = null } = {}) {
  cancelPhoneTimelineScrub();
  // Theater is a temporary viewing choice, not the default for a new chapter.
  setWatchTheaterMode(false);
  watchPendingSelection = null;
  state.loadingProgress = 0;
  for (const importJob of embeddedSubtitleImports.values()) importJob.abort("source changed");
  const libraryId = String(session.infoHash || "").toLowerCase();
  const entry = expectedSavedPin ? currentSavedPlaybackSelection(state.library, expectedSavedPin)?.entry
    : libraryEntryById(libraryId) || upsertLibrarySession(session);
  if (expectedSavedPin && !entry) throw new Error("The saved video changed. Choose it again in Library.");
  setPlayerLoadingTitle(entry, session.name);
  const collectionTitle = entry?.displayTitle || entry?.title || normalizeCollectionTitle(session.name, file.name);
  const { episode, sourceTag } = torrentFileIdentity(entry, file, collectionTitle);
  state.currentSource = {
    kind: "torrent",
    videoQualityIntent: qualityIntent,
    videoQualityAdmitted: false,
    magnet: entry?.magnet || (session.infoHash ? `magnet:?xt=urn:btih:${session.infoHash}` : ""),
    infoHash: libraryId,
    title: collectionTitle,
    sourceTag,
    seriesKey: entry?.seriesKey || librarySeriesKey(collectionTitle),
    libraryId: entry?.id || libraryId,
    fileIndex: file.index,
    fileName: file.name,
    fileLength: file.length,
    episode,
    aliases: Array.isArray(entry?.aliases) ? entry.aliases : [],
    sessionId: session.id,
    sessionLease: session.sessionLease || null,
    catalogId: entry?.catalogId || "",
    catalogType: entry?.catalogType || "",
  };
  // Bind the actual adopted decoder to the exact saved selection at this load.
  const adopted = expectedSavedPin ? currentSavedPlaybackSelection(state.library, expectedSavedPin)
    : captureSavedPlaybackSelection(state.library, state.currentSource.libraryId, file.index);
  watchRetryOwner = adopted ? makeWatchRetryOwner(adopted.pin, qualityIntent, startAtSeconds,
    playbackIntentOwner.current()?.token, state.currentSource) : null;
  // An explicit selection must never inherit an old source's transcode URL.
  if (qualityIntent !== "auto") state.transcodeContext = null;
  // Stable per media file even when a transcode seek reopens the decoder.
  video.__lvlSourceOwner = `torrent:${libraryId}:${file.index}`;
  rememberWatchSelection(state.currentSource.libraryId, file.index);
  changeRecoverySource(playbackLoadRequestId);
  state.captionChoices?.adoptRecovery(state.currentSource, recoveryCaptions);
  applyLanguagePreferencesToTracks();
  resetAudioSync();
  updatePlayerIdentity(collectionTitle, episode);
  startTransferStats(session.id);
}

export let playbackLoadRequestId = 0;
// This is the intended saved selection, not the outgoing detached decoder.
let watchRetryOwner = null;
let libraryPlaybackResolveController = null;
let libraryPlaybackPendingMagnet = "";
let pendingDirectTorrentSelection = null;
const abandonedLibrarySessions = new Set(); // Only actual outstanding acquisition handles.
const releasedTorrentLeases = new WeakSet(); // Stale callbacks retain their own idempotence.
const torrentLeaseReleasesInFlight = new WeakMap();
const torrentLeaseRetryTimers = new WeakMap();

// Sources the user replaced. "discard": a pick that never played; its release
// stops it and deletes its files. "replaced": the previous source of the same
// episode; its release stops it now (option b: a source left for another
// episode keeps downloading), and its files and single-episode Library entry
// go once the new source has played REPLACEMENT_CONFIRM_SECONDS.
const replacedLeaseModes = new WeakMap();
const replacementTickets = new WeakMap();
const pendingReplacements = [];
const REPLACEMENT_CONFIRM_SECONDS = 10;
const PENDING_REPLACEMENT_MS = 10 * 60_000;
let replacementWatchAttached = false;

function markReplacedLease(lease, mode) {
  if (lease?.id && replacedLeaseModes.get(lease) !== "discard") replacedLeaseModes.set(lease, mode);
}

// The work (catalog title or series) and episode a source plays; null if unknown.
export function sourceEpisodeKey(source) {
  const work = source?.catalogId || source?.seriesKey;
  return work ? `${work}|${source.episode?.code || ""}` : null;
}

function noteSameEpisodeReplacement(previousSource, previousLease) {
  const current = state.currentSource;
  if (!previousLease || !previousSource || current?.kind !== "torrent" || current === previousSource
      || !current.sessionId || current.sessionId === previousSource.sessionId) return;
  const key = sourceEpisodeKey(previousSource);
  if (!key || key !== sourceEpisodeKey(current)) return;
  markReplacedLease(previousLease, "replaced");
  pendingReplacements.push({ key, lease: previousLease, libraryId: previousSource.libraryId || null, at: Date.now() });
  watchReplacementPlayback();
}

// Counts actual playback of the current source (not seeks or resume offsets).
function watchReplacementPlayback() {
  if (replacementWatchAttached || typeof video?.addEventListener !== "function") return;
  replacementWatchAttached = true;
  let counted = null, played = 0, lastTime = null;
  video.addEventListener("timeupdate", () => {
    if (!pendingReplacements.length) return;
    const current = state.currentSource;
    if (counted !== current) { counted = current; played = 0; lastTime = null; }
    const time = Number(video.currentTime);
    if (!video.paused && Number.isFinite(time) && lastTime !== null && time > lastTime && time - lastTime < 2)
      played += time - lastTime;
    lastTime = Number.isFinite(time) ? time : null;
    if (played >= REPLACEMENT_CONFIRM_SECONDS) void confirmReplacements(current);
  });
}

export async function confirmReplacements(current) {
  const now = Date.now();
  for (let i = pendingReplacements.length - 1; i >= 0; i -= 1)
    if (now - pendingReplacements[i].at > PENDING_REPLACEMENT_MS) pendingReplacements.splice(i, 1);
  const key = sourceEpisodeKey(current);
  const done = pendingReplacements.filter((item) => item.key === key && item.lease !== current?.sessionLease);
  if (!key || !done.length) return;
  for (const item of done) pendingReplacements.splice(pendingReplacements.indexOf(item), 1);
  const tickets = [];
  for (const item of done) {
    const ticket = replacementTickets.get(item.lease);
    if (ticket) { tickets.push(ticket); replacementTickets.delete(item.lease); }
    // Still held because its reader had not closed: the pending retry now
    // releases it together with its files.
    else if (!releasedTorrentLeases.has(item.lease)) replacedLeaseModes.set(item.lease, "discard");
  }
  if (tickets.length) await postJson("/api/torrents/discard", { tickets }).catch(() => null);
  const remove = new Set(done.map((item) => item.libraryId).filter((id) => id && id !== current?.libraryId
    && singleEpisodeEntry(libraryEntryById(id))));
  if (!remove.size) return;
  state.library = state.library.filter((entry) => !remove.has(entry.id));
  saveLibrary();
  if ($("#view-library")?.classList.contains("is-active")) renderLibrary();
  else updateLibrarySummary();
}

function singleEpisodeEntry(entry) {
  if (!entry) return false;
  return Array.isArray(entry.chapterFileIndexes) && entry.chapterFileIndexes.length
    ? entry.chapterFileIndexes.length === 1 : (entry.episodes || []).length <= 1;
}
let magnetDialogResolveController = null;
let magnetDialogListedSession = null;

function noteTorrentSessionAcquired(session) {
  if (!session?.id || !session.leaseToken || !session.incarnation) return;
  session.sessionLease ||= Object.freeze({
    id: session.id, leaseToken: session.leaseToken, incarnation: session.incarnation,
  });
}

function markAbandonedSession(lease) {
  if (lease?.id && lease.leaseToken && lease.incarnation && !releasedTorrentLeases.has(lease))
    abandonedLibrarySessions.add(lease);
}

function torrentSessionHasConsumers(lease) {
  if (!lease) return false;
  const active = libraryPlaybackResolveController;
  if (lease === state.currentSource?.sessionLease || lease === active?.sessionLease
    || lease === pendingDirectTorrentSelection?.sessionLease
    || lease === magnetDialogListedSession?.session.sessionLease) return true;
  return playbackSessionReservationOwner.hasLease(lease,
    (token) => playbackIntentOwner.owns(token));
}

// Release only after the exact pending resolver has retired. Its POST may have
// returned reused:false even when resolution failed before returning to caller.
export function retirePlaybackMetadataReservation(reservation, {
  session = null, releaseIfUnused = false, magnet = null, discard = false,
} = {}) {
  if (!reservation) return;
  const resolved = session || playbackSessionReservationOwner.session(reservation);
  if (releaseIfUnused && resolved?.sessionLease) {
    // A pick that never played: stop it and delete what it downloaded.
    if (discard) markReplacedLease(resolved.sessionLease, "discard");
    markAbandonedSession(resolved.sessionLease);
  }
  playbackSessionReservationOwner.retire(reservation);
  // Do not hold a finished selection pending on a slow DELETE response.
  // Cleanup is already tracked by the orphan ledger; all rejections settle.
  void flushAbandonedLibrarySessions();
}

// A catalog/neighbor root starts before it knows any magnet. Refine that
// *same* reservation as each candidate is chosen so an unrelated old session
// can be released even while the new candidate's POST is still outstanding.
export function refinePlaybackMetadataReservation(reservation, magnet) {
  if (playbackSessionReservationOwner.setMagnet(reservation, magnet))
    void flushAbandonedLibrarySessions();
}

export function observePlaybackMetadataSession(reservation, session) {
  noteTorrentSessionAcquired(session);
  playbackSessionReservationOwner.observe(reservation, session);
  // Once a POST identifies a different session, an unrelated fresh orphan can
  // be retired immediately, rather than waiting for metadata polling to finish.
  void flushAbandonedLibrarySessions();
}

// Genuine selections claim synchronously, before their first fetch. Nested
// catalog/Library starts inherit the exact parent token, but keep their own
// numeric request generation for existing async media and recovery checks.
export function claimPlaybackIntent(kind, { parentIntent = null, magnet = null, qualityIntent = null } = {}) {
  if (parentIntent !== null && (!playbackIntentOwner.canContinue(parentIntent) || !capturedVideoQuality(parentIntent))) return null;
  if (parentIntent === null && qualityIntent !== null && !isVideoQualityIntent(qualityIntent)) return null;
  // A new source/load intent retires all outstanding exact ZIP member picks
  // and their HTTP requests before any old response can be installed.
  retireWebSubtitleImports({ closeDialog: true });
  const intent = parentIntent || playbackIntentOwner.begin(kind);
  if (!bindVideoQualityIntent(intent, parentIntent, qualityIntent)) return null;
  if (typeof video !== "undefined") video.__lvlRetireTorrentPause?.();
  // Publish B's metadata reservation BEFORE aborting A. Even if B's POST is
  // not yet answered, it may reuse exactly the fresh session A would delete.
  const metadataReservation = ["library", "catalog", "catalog-source", "neighbor"].includes(kind)
    ? playbackSessionReservationOwner.begin(intent, magnet) : null;
  playbackSessionReservationOwner.retireStale((token) => playbackIntentOwner.owns(token));
  const requestId = ++playbackLoadRequestId;
  watchRetryOwner = null;
  if (typeof clearNativeWatchSelection === "function") clearNativeWatchSelection();
  libraryPlaybackResolveController?.abort("another playback selection started");
  libraryPlaybackResolveController = null;
  libraryPlaybackPendingMagnet = "";
  pendingDirectTorrentSelection = null;
  // The next Library/Direct owner installs its own reservation before flushing
  // abandoned sessions; no earlier POST may delete an unreported reused B.
  return { intent, requestId, root: parentIntent === null, metadataReservation };
}

// An episode edit invalidates only the catalog/neighbor lookup it belongs to.
// Another direct/Library/local owner is never cancelled by an old edit.
export function invalidatePlaybackIntentForEpisodeEdit(token) {
  if (!playbackIntentOwner.owns(token) || playbackIntentOwner.current()?.phase !== "cancel-requested") return false;
  playbackLoadRequestId += 1;
  retireWebSubtitleImports({ closeDialog: true });
  libraryPlaybackResolveController?.abort("episode changed while selecting a catalog source");
  libraryPlaybackResolveController = null;
  libraryPlaybackPendingMagnet = "";
  pendingDirectTorrentSelection = null;
  flushAbandonedLibrarySessions();
  return true;
}

// An aborted Library POST can own a fresh session before the replacement POST
// has reported whether it reuses that very session. Defer deletion until the
// current selection's reservation is known, and never delete a pending player.
function flushAbandonedLibrarySessions() {
  const pendingReleases = [];
  for (const lease of abandonedLibrarySessions) {
    if (torrentSessionHasConsumers(lease) || torrentLeaseRetryTimers.has(lease)) continue;
    abandonedLibrarySessions.delete(lease);
    pendingReleases.push(releaseTorrentSession(lease, null, true));
  }
  return Promise.allSettled(pendingReleases);
}

function retireDetachedOutgoingTorrentLease(previousLease, incomingLease, detached) {
  const android = Boolean(window.LvlAndroid) || /\bLVL-Android\//.test(window.navigator?.userAgent || "");
  if (!android || !detached || !previousLease || previousLease === incomingLease
      || state.currentSource?.sessionLease === previousLease) return;
  // Existing consumer/reservation checks and exact DELETE retry own release.
  // A rejected preflight after the source was replaced cannot leak the old lease.
  void releaseTorrentSession(previousLease);
}

async function playTorrentFile(session, file, { startAtSeconds = 0, requestId = null, parentIntent = null, shouldAutoPlay = () => true, expectedSavedPin = null, recoveryCaptions = null } = {}) {
  const directRoot = requestId === null;
  const claim = directRoot ? claimPlaybackIntent("direct")
    : parentIntent && playbackIntentOwner.canContinue(parentIntent) ? { intent: parentIntent, requestId } : null;
  if (!claim) return false; // A supplied stale parent may never claim a new root.
  const intent = claim.intent;
  const qualityIntent = capturedVideoQuality(intent);
  if (!qualityIntent) return false;
  const loadId = claim.requestId;
  const finishPreflight = (result) => {
    if (directRoot) playbackIntentOwner.settle(intent, result ? "accepted" : "failed");
    return result;
  };
  // Another video in LVL's window: the pop-up player closes.
  try {
    if (typeof dismissPopupPlayer === "function") dismissPopupPlayer();
  } catch (error) {
    finishPreflight(false);
    throw error;
  }
  let directSelection = directRoot ? Object.freeze({ loadId, sessionId: session.id, sessionLease: session.sessionLease, intent }) : null;
  let freshLease = null;
  if (directSelection) {
    pendingDirectTorrentSelection = directSelection;
    flushAbandonedLibrarySessions();
  }
  const clearDirectSelection = () => {
    if (freshLease && state.currentSource?.sessionLease !== freshLease)
      markAbandonedSession(freshLease);
    if (directSelection && pendingDirectTorrentSelection === directSelection) {
      pendingDirectTorrentSelection = null;
      flushAbandonedLibrarySessions();
    } else if (freshLease) flushAbandonedLibrarySessions();
  };
  let storageLimit;
  try {
    storageLimit = session.storageMode === "ephemeral" ? null : await playerStorageLimit();
  } catch (error) {
    clearDirectSelection();
    finishPreflight(false);
    throw error;
  }
  if (loadId !== playbackLoadRequestId || !playbackIntentOwner.canContinue(intent)) {
    clearDirectSelection();
    return finishPreflight(false);
  }
  // Library metadata can change while the storage-limit promise is pending.
  if (expectedSavedPin && !currentSavedPlaybackSelection(state.library, expectedSavedPin))
    throw new Error("The saved video changed. Choose it again in Library.");
  if (session.storageMode !== "ephemeral" && storageLimit && Number(file?.length) > storageLimit) {
    clearDirectSelection();
    const message = `This video is ${(Number(file.length) / 1024 ** 3).toFixed(1)} GB, more than the ${Math.round(storageLimit / 1024 ** 3)} GB set for player storage. Raise it in Settings, Storage.`;
    if (!$("#video-loading")?.hidden) {
      // The selected Library row, not the old decoder, owns this error.
      if (expectedSavedPin && ownsWatchRetry(watchRetryOwner))
        showPlayerSourceRecovery(currentWatchRetry(startAtSeconds), message);
      else setPlayerLoading(100, "Not enough player storage", message, { error: true });
    }
    toast(message, { tone: "error", timeout: 8000 });
    return finishPreflight(false);
  }
  // A dialog can still deliver a second file choice from the same acquired
  // session. The old media/pause marker binds its private lease to one file.
  // Acquire a fresh lease for the other exact file; never rotate its marker.
  if (directRoot && session.sessionLease && (torrentLeaseBoundToOtherFile(session.sessionLease, file.index)
    || (state.currentSource?.sessionLease === session.sessionLease && state.currentSource?.fileIndex !== file.index))) {
    try {
      const magnet = magnetDialogListedSession?.session === session ? magnetDialogListedSession.magnet
        : `magnet:?xt=urn:btih:${session.infoHash}`;
      const fresh = await resolveTorrentMagnet(magnet, null, {
        preferredFileIndex: file.index, signal: AbortSignal.timeout(15000), timeoutMs: 15000,
      });
      if (fresh.sessionLease?.leaseToken === session.sessionLease?.leaseToken)
        throw Error("A new file requires a fresh torrent acquisition.");
      freshLease = fresh.sessionLease;
      if (loadId !== playbackLoadRequestId || !playbackIntentOwner.canContinue(intent)
        || pendingDirectTorrentSelection !== directSelection) {
        clearDirectSelection();
        return finishPreflight(false);
      }
      const exactFile = fresh.files?.find(item => item.index === file.index && item.name === file.name
        && item.length === file.length && item.video);
      if (!freshLease || !exactFile || String(fresh.infoHash).toLowerCase() !== String(session.infoHash).toLowerCase())
        throw Error("The selected torrent file changed. Choose it again.");
      session = fresh;
      file = exactFile;
      directSelection = Object.freeze({ loadId, sessionId: session.id, sessionLease: session.sessionLease, intent });
      pendingDirectTorrentSelection = directSelection;
      flushAbandonedLibrarySessions();
    } catch {
      clearDirectSelection();
      if (loadId === playbackLoadRequestId && playbackIntentOwner.canContinue(intent))
        toast("Could not acquire the selected video. Choose the file again.", { tone: "error" });
      return finishPreflight(false);
    }
  }
  const previousSessionLease = state.currentSource?.kind === "torrent" ? state.currentSource.sessionLease : null;
  const previousSource = previousSessionLease ? state.currentSource : null;
  let directAccepted = false;
  let outgoingDetached = false;
  let selectedSource = null;
  let foregroundStarted = false;
  try {
  try {
    beginSourceTransition();
    outgoingDetached = true;
    if (loadId !== playbackLoadRequestId || !playbackIntentOwner.canContinue(intent)) return finishPreflight(false);
    if (expectedSavedPin && !currentSavedPlaybackSelection(state.library, expectedSavedPin))
      throw new Error("The saved video changed. Choose it again in Library.");
    setCurrentTorrentSource(session, file, qualityIntent, { startAtSeconds, expectedSavedPin, recoveryCaptions });
    selectedSource = state.currentSource;
  } finally {
    clearDirectSelection();
    noteSameEpisodeReplacement(previousSource, previousSessionLease);
    retireDetachedOutgoingTorrentLease(previousSessionLease, session.sessionLease, outgoingDetached);
  }
  const sourceCurrent = () => state.currentSource === selectedSource && loadId === playbackLoadRequestId
    && state.currentSource?.sessionId === session.id && Number(state.currentSource?.fileIndex) === Number(file.index)
    && state.currentSource?.sessionLease === session.sessionLease;
  $("#magnet-dialog")?.close();
  switchView("watch");
  renderWatchChapters();
  frame.classList.add("has-video");
  setPlayerLoading(Math.max(62, state.loadingProgress), "Preparing video");
  state.currentMediaProbe = null;
  state.selectedAudioTrack = 0;
  const adoptionCurrent = () => sourceCurrent() && playbackIntentOwner.canContinue(intent)
    && (!expectedSavedPin || currentSavedPlaybackSelection(state.library, expectedSavedPin));
  if (!await adoptTorrentMediaOwner(selectedSource, loadId, { isCurrent: adoptionCurrent }) || !adoptionCurrent()) {
    if (adoptionCurrent()) {
      selectedSource.videoQualityAdmitted = false;
      setPlayerLoading(100, "Video source unavailable", "The selected torrent acquisition could not be confirmed. Retry this source.", { error: true });
    }
    if (previousSessionLease && previousSessionLease !== session.sessionLease)
      void releaseTorrentSession(previousSessionLease);
    return false;
  }
  const currentEntry = state.currentSource?.libraryId ? libraryEntryById(state.currentSource.libraryId) : null;
  const audioReleaseHint = [
    file.name,
    session?.name,
    currentEntry?.rawName,
    currentEntry?.sourceMeta?.releaseName,
    currentEntry?.sourceMeta?.filename,
  ].filter(Boolean).join(" ");
  const filenameNeedsAudioTranscode = releaseNeedsAudioTranscode(audioReleaseHint);
  let probedMedia = null;
  const exactMetadataUrl = `/api/torrents/${encodeURIComponent(session.id)}/files/${file.index}/metadata`;
  const originalMetadataQuery = new URLSearchParams({ video: "copy" });
  if (qualityIntent === "original" && selectedSource.sessionLease?.leaseToken && selectedSource.sessionLease?.incarnation) {
    originalMetadataQuery.set("lease", selectedSource.sessionLease.leaseToken);
    originalMetadataQuery.set("incarnation", selectedSource.sessionLease.incarnation);
  }
  const metadataUrl = qualityIntent === "original" ? exactMetadataUrl+"?"+originalMetadataQuery : file.metadataUrl || exactMetadataUrl;
  const metadataRequest = requestStartupMediaProbe(
    signal => fetchJson(metadataUrl, { signal }), { isCurrent: sourceCurrent });
  setPlayerLoading(Math.max(68, state.loadingProgress), "Reading media");
  try {
    // Without video conversion, wait longer for codec details so an unknown
    // format does not immediately select an unavailable encoder.
    const canConvertVideo = serverCanConvertVideo();
    probedMedia = await waitForStartupMediaProbe(metadataRequest, { timeoutMs: startupMediaProbeBudget({
      file, qualityIntent, canConvert: canConvertVideo, canPlayType: mime => video.canPlayType(mime),
    }) });
    if (!sourceCurrent()) return false;
    if (probedMedia) {
      state.currentMediaProbe = probedMedia;
      state.selectedAudioTrack = preferredAudioTrackIndex(probedMedia);
      // Resume/next-chapter playback can begin late inside a 180s bucket.
      // Extract near that actual playhead instead of scanning unavailable old pieces.
      enableDefaultEmbeddedSubtitles(probedMedia, startAtSeconds, { urgent: startAtSeconds >= 12 });
      renderSubtitleStyleControls();
      const resolvedDurationMs = Number(probedMedia.durationMs) || Math.round(Number(probedMedia.durationSeconds || 0) * 1000);
      if (resolvedDurationMs) {
        file.durationMs = resolvedDurationMs;
        file.durationSeconds = resolvedDurationMs / 1000;
        state.mediaDurationMs = resolvedDurationMs;
        refreshSubtitleTimelineFits();
        refreshEpisodeSkipOptions();
        updateCompatControls();
      }
    }
    setPlayerLoading(Math.max(78, state.loadingProgress), "Starting playback");
  } catch (error) {
    console.warn("Could not read media metadata before playback startup:", error);
  }
  if (!sourceCurrent()) return false;
  const recordAdmission = (stage, observation, decision) => {
    if (!sourceCurrent()) return;
    const receipt = observation.receipt(decision);
    if (document.documentElement.classList.contains("lvl-tv")) rememberTvVideoAdmission(stage, receipt);
    selectedSource.videoAdmissionDiagnostics ??= {};
    selectedSource.videoAdmissionDiagnostics[stage] = { ...receipt, owner: {
      sessionId: selectedSource.sessionId, infoHash: selectedSource.infoHash, fileIndex: selectedSource.fileIndex,
      loadId, generation: video.__lvlLoadGeneration ?? null, selectedAudioTrack: state.selectedAudioTrack
    } };
  };
  const startupAudio=state.selectedAudioTrack, startupAudioMode=audioOutputMode;
  const startupObservation = createPlaybackAdmissionObservation({
    file, media: probedMedia, canPlayType: (mime) => video.canPlayType(mime),
    audioTrackOrder: state.selectedAudioTrack, audioMode: audioOutputMode,
    decodingInfo: window.navigator?.mediaCapabilities?.decodingInfo?.bind(window.navigator.mediaCapabilities),
    canConvert: serverCanConvertVideo(), qualityIntent, originalDirectAvailable: Boolean(probedMedia?.originalDirectAdmission),
  });
  const playbackDecision = await selectBrowserPlaybackWithCapabilities(startupObservation.options);
  if (!sourceCurrent() || state.selectedAudioTrack!==startupAudio || audioOutputMode!==startupAudioMode) return false;
  recordAdmission("startup", startupObservation, playbackDecision);
  // Route selection uses actual Chromium capabilities, not browser branding.
  if (playbackDecision.mode === "blocked") {
    selectedSource.videoQualityAdmitted = false;
    selectedSource.videoQualityRefusalReason = playbackDecision.reason;
    selectedSource.videoQualityRefusalSourceReason = playbackDecision.sourceReason || null;
    playbackMetrics?.selection({ playbackMode: "blocked",
      playbackReason: playbackDecision.sourceReason || playbackDecision.reason });
    if (previousSessionLease && previousSessionLease !== session.sessionLease)
      void releaseTorrentSession(previousSessionLease);
    setPlayerLoading(100, qualityIntent === "original" ? "Original video unavailable" : "Compatibility playback unavailable",
      browserPlaybackBlockDetail(playbackDecision, { qualityIntent, canConvert: serverCanConvertVideo() }), { error: true });
    return false;
  }
  const needsTranscode = !playbackDecision.direct || (filenameNeedsAudioTranscode && !probedMedia);
  if (!serverCanConvertVideo() && needsTranscode && !playbackDecision.copyVideo) {
    selectedSource.videoQualityAdmitted = false;
    setPlayerLoading(100, "This video can't play here yet",
      "Its video format needs converting, which LVL on this device can't do yet. Try another source.", { error: true });
    return false;
  }
  if (qualityIntent === "auto" && needsTranscode && !playbackDecision.copyVideo) {
    toast(!probedMedia?.video?.codec
      ? "Original video format is not yet verified. Starting compatibility playback."
      : "Using compatibility video conversion for this source.",
    { timeout: 5500 });
  }
  if (typeof playbackMetrics !== "undefined") playbackMetrics?.selection({ playbackMode: needsTranscode ? (playbackDecision.mode === "remux" ? "remux" : "transcode") : "direct",
    playbackReason: filenameNeedsAudioTranscode && !probedMedia ? "audio-unknown" : playbackDecision.reason });
  const action = needsTranscode ? "transcode" : "stream";
  const routeUrl = !needsTranscode && qualityIntent==="original"
    ? originalDirectStreamUrl(selectedSource,probedMedia?.originalDirectAdmission)
    : `/api/torrents/${encodeURIComponent(session.id)}/files/${file.index}/${action}`;
  const baseUrl = needsTranscode ? routeUrl : torrentMediaUrl(selectedSource, routeUrl);
  if (!baseUrl) {
    selectedSource.videoQualityAdmitted = false;
    if (previousSessionLease && previousSessionLease !== session.sessionLease)
      void releaseTorrentSession(previousSessionLease);
    setPlayerLoading(100,"Original video unavailable","Original direct source identity is not available. Retry this source.",{error:true});
    return false;
  }
  if (!needsTranscode && qualityIntent==="original") selectedSource.originalDirectAdmission=probedMedia.originalDirectAdmission;
  state.currentSource.videoQualityAdmitted = true;
  state.transcodeContext = needsTranscode ? { baseUrl, sessionId: session.id, fileIndex: file.index, audioIndex: state.selectedAudioTrack,
    copyVideo: playbackDecision.mode === "remux",
    ...(qualityIntent === "h264" || playbackDecision.reason === "auto-h264-codec" ? { forceH264: true } : {}) } : null;
  // Android may time out waiting for FFprobe and start original-copy native
  // playback before its H.264 SDR metadata arrives. Only that unprobed remux
  // startup may be reconsidered; never change desktop or an explicit fallback.
  const lateAndroidCopy = !probedMedia && needsTranscode && playbackDecision.mode === "remux"
    && (Boolean(window.LvlAndroid) || /\bLVL-Android\//.test(window.navigator?.userAgent || ""));
  const lateCopyRefinement = lateAndroidCopy ? {} : null;
  const episode = torrentFileIdentity(currentEntry, file, state.currentSource.title).episode;
  let durationMs = Number(file.durationMs) || state.mediaDurationMs || 0;
  state.transcodeBaseOffsetSeconds = needsTranscode ? Math.max(0, Number(startAtSeconds) || 0) : 0;
  setPlayerLoading(needsTranscode ? 84 : 76, needsTranscode
    ? (filenameNeedsAudioTranscode && !file.needsTranscode ? "Converting audio" : "Starting stream")
    : "Buffering");
  const sourceOptions = {
    title: state.currentSource.title,
    status: needsTranscode ? (playbackDecision.mode === "remux" ? "TORRENT - REMUXING" : filenameNeedsAudioTranscode && !file.needsTranscode ? "TORRENT - AUDIO → AAC" : "TORRENT - TRANSCODING") : "TORRENT STREAM",
    mode: needsTranscode ? "transcode" : "torrent-direct",
    durationMs,
    startAtSeconds,
  };
  foregroundStarted = true;
  if (needsTranscode) {
    const opened = await openTranscodeAt(startAtSeconds, {
      wasPlaying: shouldAutoPlay(), initialize: sourceOptions, lateCopyRefinement,
    });
    if (!opened || !sourceCurrent()) return false;
    if (!shouldAutoPlay()) {
      if (state.pendingSeek) state.pendingSeek.wasPlaying = false;
      video.__lvlTorrentPauseReason?.("startup-paused-intent");
      video.pause();
    }
  } else {
    setMediaSource({ ...sourceOptions, src: baseUrl });
  }
  updatePlayerIdentity(state.currentSource.title, episode);
  // The player no longer reads the previous torrent: free its slot (the server allows 4 sessions).
  if (previousSessionLease && previousSessionLease !== session.sessionLease)
    void releaseTorrentSession(previousSessionLease);
  if (!needsTranscode && shouldAutoPlay()) {
    const directSrc = video.src, directGeneration = video.__lvlLoadGeneration;
    const ownsDirectDecoder = () => sourceCurrent() && state.currentSource.videoQualityAdmitted
      && video.dataset.mode === "torrent-direct" && state.transcodeContext === null
      && video.src === directSrc && video.__lvlLoadGeneration === directGeneration;
    void video.play().then(() => {
      // Play promises can settle after the user paused a still-loading B.
      // Its source/load identity must also still be the one we installed.
      if (!shouldAutoPlay() && ownsDirectDecoder()) {
        video.__lvlTorrentPauseReason?.("startup-paused-intent");
        video.pause();
      }
    }).catch((error) => {
      if (error?.name !== "NotAllowedError" || video.muted
        || !ownsDirectDecoder() || !shouldAutoPlay()) return;
      // Same browser policy, but the direct torrent path has no FFmpeg attempt.
      video.muted = true;
      updateCompatControls();
      void video.play().then(() => {
        if (!shouldAutoPlay() && ownsDirectDecoder()) {
          video.__lvlTorrentPauseReason?.("startup-paused-intent");
          video.pause();
        }
        if (ownsDirectDecoder() && shouldAutoPlay())
          toast("Your browser blocked automatic sound. Video is playing muted; use the speaker control to enable audio.", { timeout: 5500 });
      }).catch(() => {});
    });
  } else if (!needsTranscode) {
    video.__lvlTorrentPauseReason?.("startup-paused-intent");
    video.pause();
  }
  window.setTimeout(async () => {
    let retainedForNativeStart = false;
    try {
      // Reuse the still-running probe rather than starting another 20s FFprobe
      // simply because the foreground grace period elapsed.
      const media = probedMedia || await metadataRequest;
      if (!media || !sourceCurrent() || state.currentMediaProbe && state.currentMediaProbe!==media) return;
      state.currentMediaProbe = media;
      const subtitlePosition = typeof embeddedSubtitleProbePosition === "function"
        ? embeddedSubtitleProbePosition(startAtSeconds) : startAtSeconds;
      enableDefaultEmbeddedSubtitles(media, subtitlePosition,
        { urgent: subtitlePosition >= 12 });
      // Resolve the video route before an automatic audio change can replace
      // the direct decoder with a different and potentially invalid route.
      const wantedIndex = !probedMedia && state.selectedAudioTrack === 0
        ? preferredAudioTrackIndex(media) : state.selectedAudioTrack;
      if (!sourceCurrent()) return;
      renderSubtitleStyleControls();
      const resolvedDurationMs = Number(media.durationMs) || Math.round(Number(media.durationSeconds || 0) * 1000);
      if (resolvedDurationMs) {
        file.durationMs = resolvedDurationMs;
        file.durationSeconds = resolvedDurationMs / 1000;
        state.mediaDurationMs = resolvedDurationMs;
        refreshSubtitleTimelineFits();
      }
      refreshEpisodeSkipOptions();
      renderPlayerAudioMenu();
      const captureDecisionOwner=()=>({context:state.transcodeContext,track:state.selectedAudioTrack,mode:audioOutputMode,
        copy:state.transcodeContext?.copyVideo,force:state.transcodeContext?.forceH264,audioIndex:state.transcodeContext?.audioIndex,
        generation:video.__lvlLoadGeneration,src:video.src,currentSrc:video.currentSrc,
        seek:state.pendingSeek,media:state.currentMediaProbe,route:video.dataset.mode});
      const decisionCurrent=owner=>sourceCurrent() && Object.entries(captureDecisionOwner()).every(([key,value])=>owner[key]===value);
      if (!probedMedia && video.dataset.mode === "transcode" && state.transcodeContext) {
        const owner=captureDecisionOwner();
        const observation = createPlaybackAdmissionObservation({
          file, media, canPlayType: (mime) => video.canPlayType(mime),
          audioTrackOrder: state.selectedAudioTrack, audioMode: audioOutputMode,
          decodingInfo: window.navigator?.mediaCapabilities?.decodingInfo?.bind(window.navigator.mediaCapabilities),
          canConvert: serverCanConvertVideo(), qualityIntent, originalDirectAvailable: Boolean(media?.originalDirectAdmission),
        });
        const refined = await selectBrowserPlaybackWithCapabilities(observation.options);
        if (!decisionCurrent(owner)) return;
        recordAdmission("lateTranscode", observation, refined);
        if (refined.mode === "blocked" || (qualityIntent === "auto" && state.transcodeContext.forceH264
          && (automaticVideoHdrRisk(media) || !serverCanConvertVideo()))) {
          blockCurrentVideoRoute(selectedSource,
            "The verified source cannot use the requested video route on this device. Retry or choose another source.");
          return;
        }
        if (qualityIntent === "auto" && refined.mode === "transcode" && state.transcodeContext.copyVideo) {
          if (state.pendingSeek || video.seeking) {
            blockCurrentVideoRoute(selectedSource, "The verified format needs a different video route. Retry this source.");
            return;
          }
          const needsNewDecoder = state.transcodeContext.copyVideo === true;
          state.transcodeContext.copyVideo = false;
          state.transcodeContext.forceH264 = true;
          if (needsNewDecoder) await restartTranscodeAt(absolutePlaybackSeconds(), { wasPlaying: !video.paused });
        }
        if (!sourceCurrent()) return;
        if (refined.copyVideo && !state.transcodeContext.forceH264) {
          if (!state.transcodeContext.copyVideo) {
            // Preserve the existing late-probe correction for a conversion.
            // Never replace an explicit pending seek with a late startup
            // refinement. Future selection/Retry uses the now-known metadata.
            if (state.pendingSeek || video.seeking) {
              if (qualityIntent === "auto" && automaticVideoHdrRisk(media))
                blockCurrentVideoRoute(selectedSource, "The verified HDR format requires an original video route. Retry this source.");
              return;
            }
            state.transcodeContext.copyVideo = true;
            const opened = await restartTranscodeAt(absolutePlaybackSeconds(), { wasPlaying: !video.paused });
            if (!sourceCurrent()) return;
            if (opened === false && qualityIntent === "auto" && automaticVideoHdrRisk(media)) {
              blockCurrentVideoRoute(selectedSource, "The verified HDR format requires an original video route. Retry this source.");
              return;
            }
          } else {
            // The current original-copy decoder was native only because its
            // probe missed startup. The installed attempt holds this until
            // its own successful complete() boundary, if still current.
            retainedForNativeStart = lateCopyRefinement?.refine?.(media) === true;
          }
        }
      }
      if (!sourceCurrent()) return;
      if (video.dataset.mode === "torrent-direct") {
        const owner=captureDecisionOwner();
        const observation = createPlaybackAdmissionObservation({
          file, media, canPlayType: (mime) => video.canPlayType(mime),
          audioTrackOrder: wantedIndex, audioMode: audioOutputMode,
          decodingInfo: window.navigator?.mediaCapabilities?.decodingInfo?.bind(window.navigator.mediaCapabilities),
          canConvert: serverCanConvertVideo(), qualityIntent, originalDirectAvailable: Boolean(media?.originalDirectAdmission),
        });
        const refined = await selectBrowserPlaybackWithCapabilities(observation.options);
        if (!decisionCurrent(owner)) return;
        recordAdmission("lateDirect", observation, refined);
        if (refined.mode === "blocked" || (!refined.copyVideo && !serverCanConvertVideo())) {
          blockCurrentVideoRoute(selectedSource, "The current format cannot use a verified playback route on this device.");
          return;
        }
        if (!refined.direct) {
          const installed = await switchAudioTrack(wantedIndex, { force: true, refineVideoRoute: true,
            forceCompatibilityVideo: refined.mode === "transcode" && qualityIntent === "auto" });
          if (!installed && decisionCurrent(owner)) {
            blockCurrentVideoRoute(selectedSource, "The verified video route could not be opened. Retry this source.");
            return;
          }
        }
      } else if (!probedMedia && sourceCurrent() && !state.pendingSeek && !video.seeking
        && state.selectedAudioTrack === 0 && wantedIndex > 0) {
        await switchAudioTrack(wantedIndex);
      }
      if (!sourceCurrent()) return;
      updateCompatControls();
    } catch (error) {
      console.warn("Could not read media metadata after playback startup:", error);
    } finally {
      // The exact initial native attempt may still be priming when metadata
      // resolves; its own complete()/failure boundary now owns retirement.
      if (!retainedForNativeStart) lateCopyRefinement?.cancel?.();
    }
  }, probedMedia ? 0 : 450);
  directAccepted = true;
  return true;
  } finally {
    // A selection that never reached foreground media must not retain its
    // acquisition merely because its retry pin is still displayed. Release
    // only this lease; the existing consumer guard protects a newer owner.
    if (!directAccepted && selectedSource && !foregroundStarted) {
      if (state.currentSource === selectedSource && selectedSource.sessionLease === session.sessionLease) {
        selectedSource.videoQualityAdmitted = false;
        selectedSource.sessionLease = null;
        if (loadId === playbackLoadRequestId) stopTransferStats();
      }
      void releaseTorrentSession(session.sessionLease);
    }
    if (directRoot) playbackIntentOwner.settle(intent, directAccepted ? "accepted" : "failed");
  }
}

function preparePlayerForLibraryLoad(entry, episode, { resumeAtSeconds = 0, onPrepared = null } = {}) {
  cancelTranscodeStart();
  setWatchTheaterMode(false);
  const pendingSelection = { libraryId: entry.id, fileIndex: episode?.fileIndex ?? null, episode };
  watchPendingSelection = pendingSelection;
  onPrepared?.(pendingSelection);
  if (episode) rememberWatchSelection(entry.id, episode.fileIndex);
  state.loadingProgress = 0;
  beginSourceTransition();
  video.pause();
  state.transcodeBaseOffsetSeconds = 0;
  state.transcodeRequestedStartSeconds = 0;
  state.transcodeContext = null;
  state.currentMediaProbe = null;
  state.mediaDurationMs = 0;
  state.currentMs = Math.max(0, Number(resumeAtSeconds) || 0) * 1000;
  frame.classList.add("has-video");
  $("#compat-controls").hidden = false;
  revealPlayerControls();
  updatePlayerIdentity(entry.displayTitle || entry.title || "Library source", episode ? { code: episode.code, title: episode.episodeTitle || episode.code } : null);
  setPlayerLoadingTitle(entry);
  $("#media-status").textContent = "LIBRARY - RESOLVING SOURCE";
  setPlayerLoading(4, "Connecting");
  switchView("watch");
  renderWatchChapters();
  // The outgoing decoder is intentionally detached while the next episode is
  // resolved. Display its selected resume point (and unknown total) immediately.
  updateCompatControls();
  return pendingSelection;
}

export async function resolveTorrentMagnet(magnet, onProgress, { timeoutMs = 0, preferredFileIndex = null, signal, releaseOnFailure = true, onSession, waitForPeers = false } = {}) {
  signal?.throwIfAborted();
  // The ID exists before the POST, independently of the backend's opaque
  // per-borrower token. If navigation aborts a response body after the server
  // has created a lease, the frontend can still cancel that exact acquisition.
  // This preserves immediate transport cancellation of the initial POST.
  // A refused ID stays refused on the server, so a retry gets a new one.
  let acquisitionId = newTorrentAcquisitionId();
  let acquiredLease = null;
  let cancellation = null;
  const cancelUnknownAcquisition = () => {
    if (acquiredLease || cancellation) return cancellation;
    cancellation = (async () => {
      let lastFailure = "no response";
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          const response = await fetch(`/api/torrent-acquisitions/${encodeURIComponent(acquisitionId)}`, {
            method: "DELETE", signal: AbortSignal.timeout(4_000),
          });
          if (response.status === 204) return true;
          lastFailure = `HTTP ${response.status}`;
          if (![409, 429, 500, 502, 503, 504].includes(response.status)) break;
        } catch (error) {
          lastFailure = error?.message || String(error);
        }
      }
      // Unknown or interrupted acknowledgments fall back to the backend's
      // finite lease TTL; never DELETE by shared torrent/session ID alone.
      console.warn(`Torrent acquisition cancellation unconfirmed (${lastFailure}); server expiry remains active.`);
      return false;
    })();
    return cancellation;
  };
  const onAcquisitionAbort = () => { void cancelUnknownAcquisition(); };
  signal?.addEventListener("abort", onAcquisitionAbort, { once: true });
  let session;
  for (let attempt = 0; ; attempt += 1) {
    try {
      session = await postJson("/api/torrents", {
        magnet, acquisitionId,
        ...(Number.isInteger(preferredFileIndex) && preferredFileIndex >= 0 ? { preferredFileIndex } : {}),
      }, { signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000) });
      break;
    } catch (error) {
      // Trying several sources in a row can fill the server's torrent session
      // slots while the sources just left are still being released: their
      // DELETEs reach the server after this POST. Release what this page
      // abandoned, wait briefly and ask again before reporting the server busy.
      if (attempt < TORRENT_SESSION_LIMIT_RETRY_MS.length && torrentSessionLimitRefusal(error) && !signal?.aborted) {
        await flushAbandonedLibrarySessions();
        if (await abortableDelay(TORRENT_SESSION_LIMIT_RETRY_MS[attempt], signal)) {
          acquisitionId = newTorrentAcquisitionId();
          continue;
        }
      }
      signal?.removeEventListener("abort", onAcquisitionAbort);
      void cancelUnknownAcquisition();
      throw error;
    }
  }
  signal?.removeEventListener("abort", onAcquisitionAbort);
  noteTorrentSessionAcquired(session);
  if (!session?.sessionLease) {
    void cancelUnknownAcquisition();
    throw new Error("Torrent acquisition response did not include a valid session lease.");
  }
  // Status GETs report the shared backend resource, not the acquiring POST's
  // private token. Keep this immutable acquisition through every poll.
  acquiredLease = session.sessionLease;
  let observerCompleted = false;
  try {
    // A failed observer did not record the POST's private lease. Even callers
    // that normally own cleanup cannot release an acquisition they never saw.
    onSession?.(session);
    observerCompleted = Boolean(onSession);
    signal?.throwIfAborted();
    const startedAt = Date.now();
    let timeoutStart = startedAt;
    let waitingForPeerData = false;
    // Sessions restored from disk usually need little more than an initial poll.
    let polls = 0;
    while (session.state !== "ready" && session.state !== "error") {
      onProgress?.(session, Math.floor((Date.now() - startedAt) / 1000));
      // A user-owned, cancellable Play can continue waiting for metadata from
      // peers. Once peers arrive, allow a fresh bounded metadata-read interval.
      // Import operations and automated recovery retain their original limit.
      const waitingForPeersNow = Boolean(waitForPeers && signal && session.numPeers === 0
        && (session.state === "resolving" || session.state === "resolving-slow"));
      if (waitingForPeersNow || waitingForPeerData) timeoutStart = Date.now();
      waitingForPeerData = waitingForPeersNow;
      if (timeoutMs > 0 && Date.now() - timeoutStart >= timeoutMs)
        throw Object.assign(new Error("Torrent metadata timed out. Trying another source may work."),
          { code: "metadata_timeout", lastPeerCount: Number.isSafeInteger(session.numPeers) ? session.numPeers : null });
      const delay = polls === 0 ? 150 : polls === 1 ? 400 : 1500;
      polls += 1;
      await new Promise((resolve, reject) => {
        const onAbort = () => { clearTimeout(timer); reject(signal.reason); };
        const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, delay);
        signal?.addEventListener("abort", onAbort, { once: true });
        if (signal?.aborted) onAbort();
      });
      session = await fetchJson(`/api/torrents/${encodeURIComponent(session.id)}`, { signal });
      if (acquiredLease) session.sessionLease = acquiredLease;
    }
    if (session.state === "error") {
      const error = new Error(session.error || "Torrent metadata could not be resolved.");
      if (isDeviceOutOfStorage(session)) error.code = "device_out_of_storage";
      throw error;
    }
    return session;
  } catch (error) {
    // The observer/caller handles a failed acquisition only when it actually
    // received the immutable handle; otherwise retire it here.
    if (acquiredLease && (releaseOnFailure || !observerCompleted))
      await releaseTorrentSession(acquiredLease);
    throw error;
  }
}

function newTorrentAcquisitionId() {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  // Older Chromium WebViews have getRandomValues even when randomUUID is
  // unavailable outside a secure context. Never fall back to Math.random.
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// Waits before each retry of a POST refused because every torrent session slot
// was in use (about 5 s in all, then the refusal is shown).
const TORRENT_SESSION_LIMIT_RETRY_MS = [800, 1500, 2500];

function torrentSessionLimitRefusal(error) {
  return Number(error?.httpStatus ?? error?.status) === 429
    && /active torrent sessions reached/i.test(String(error?.message || ""));
}

// Resolves true after ms, or false as soon as the signal aborts.
function abortableDelay(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve(false); return; }
    let timer = null;
    const onAbort = () => { clearTimeout(timer); resolve(false); };
    signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(true); }, ms);
  });
}

// A Library selection names a saved torrent file, not an arbitrary file in the
// newly resolved manifest. Legacy decimal-string indices remain supported;
// null/empty/boolean values must never resolve to file zero by coercion.
function savedPlaybackFileIndex(value) {
  if (typeof value === "string" && /^(?:0|[1-9]\d*)$/.test(value)) value = Number(value);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function captureSavedPlaybackSelection(library, libraryId, fileIndex) {
  const index = savedPlaybackFileIndex(fileIndex);
  if (index === null || typeof libraryId !== "string" || !libraryId || !Array.isArray(library)) return null;
  const entries = library.filter(item => item?.id === libraryId);
  if (entries.length !== 1) return null;
  const entry = entries[0];
  if (typeof entry.magnet !== "string" || !entry.magnet || !Array.isArray(entry.episodes)) return null;
  if (Array.isArray(entry.chapterFileIndexes)
    && !entry.chapterFileIndexes.some(value => savedPlaybackFileIndex(value) === index)) return null;
  const episodes = entry.episodes.filter(item => savedPlaybackFileIndex(item?.fileIndex) === index);
  if (episodes.length !== 1) return null;
  const episode = episodes[0];
  const entryHash = /^[a-f0-9]{40}$/i.test(entry.id) ? entry.id.toLowerCase() : null;
  const magnetKey = torrentResourceKey(entry.magnet);
  const magnetHash = /^[a-f0-9]{40}$/.test(magnetKey || "") ? magnetKey : null;
  if (!magnetKey || (!entryHash && !magnetHash) || (entryHash && magnetHash && entryHash !== magnetHash)) return null;
  // Older saved rows may have no byte length; do not invent one. A present
  // value must be an exact positive safe integer (including legacy strings).
  const length = episode.length == null ? null : savedPlaybackFileIndex(episode.length);
  if (episode.length != null && !(length > 0)) return null;
  return { entry, episode, pin: Object.freeze({ libraryId, index, magnet: entry.magnet,
    infoHash: entryHash || magnetHash, name: episode.name ?? null, length,
    catalogId: entry.catalogId ?? null, catalogType: entry.catalogType ?? null,
    seriesKey: entry.seriesKey ?? null, chapterCode: episode.code ?? null,
    labelCode: entry.chapterLabels?.[String(index)]?.code ?? null }) };
}

function currentSavedPlaybackSelection(library, pin) {
  const current = captureSavedPlaybackSelection(library, pin.libraryId, pin.index);
  return current && Object.keys(pin).every(key => pin[key] === current.pin[key]) ? current : null;
}

// Native restart receipts carry exact row identity, never a magnet, URL, or
// lease. Keep the last selected position in Activity memory even if disk writes
// are unavailable. The next document must revalidate against hydrated Library.
let nativeWatchSelection = null;
const nativeRecoveryKeys = ["libraryId", "index", "infoHash", "name", "length",
  "catalogId", "catalogType", "seriesKey", "chapterCode", "labelCode"];
function nativeWatchReceipt(pin, quality, position) {
  if (!pin || !["auto", "original", "h264"].includes(quality)
    || !Number.isFinite(position) || position < 0) return null;
  const receipt = Object.fromEntries(nativeRecoveryKeys.map(key => [key, pin[key]]));
  return { ...receipt, quality, position };
}
function sendNativeWatchReceipt(receipt) {
  if (typeof window === "undefined" || !window.LvlAndroid?.watchRecovery) return;
  try { window.LvlAndroid.watchRecovery(receipt ? JSON.stringify(receipt) : ""); } catch {}
}
export function clearNativeWatchSelection({ preserveAdopted = false } = {}) {
  if (preserveAdopted && nativeSelectionMatchesOwner(nativeWatchSelection, watchRetryOwner, { allowHidden: true })) {
    if (viewActive("watch") && nativeWatchPositionReadable(watchRetryOwner.source)) {
      const position = absolutePlaybackSeconds();
      if (Number.isFinite(position) && position >= 0)
        nativeWatchSelection.receipt = { ...nativeWatchSelection.receipt, position };
    }
    nativeWatchSelection.hidden = true;
  } else nativeWatchSelection = null;
  sendNativeWatchReceipt(null);
}
function publishNativeWatchSelection(pin, quality, position, loadId) {
  if (typeof window === "undefined" || !window.LvlAndroid?.watchRecovery) return;
  if (loadId !== playbackLoadRequestId) return;
  const receipt = nativeWatchReceipt(pin, quality, Math.max(0, Number(position) || 0));
  const hidden = !viewActive("watch");
  nativeWatchSelection = receipt ? { receipt, loadId, intent: playbackIntentOwner.current()?.token,
    hidden, sentAt: Date.now() } : null;
  if (!hidden) sendNativeWatchReceipt(receipt);
}
function nativeSelectionMatchesOwner(active, owner, { allowHidden = false, loadId = owner?.loadId } = {}) {
  return Boolean(active && owner?.source && active.intent === owner.intent && active.loadId === loadId
    && playbackIntentOwner.current()?.phase === "adopted" && ownsWatchRetry(owner, { allowHidden })
    && sourceQualityAdmitted(owner.source)
    && nativeRecoveryKeys.every(key => owner.pin[key] === active.receipt[key])
    && owner.quality === active.receipt.quality);
}
function nativeWatchPositionReadable(source) {
  return source?.kind === "torrent" && !watchPendingSelection && !state.pendingSeek
    && !video.seeking && !video.error && video.readyState >= 2
    && video.src && video.currentSrc === video.src
    && video.__lvlSourceOwner === `torrent:${source.infoHash}:${source.fileIndex}`
    && frame.classList.contains("has-video") && !frame.classList.contains("source-transition");
}
// A preserving detour may suspend the bridge projection, but it cannot
// manufacture a receipt for an edited row or another selection's decoder.
export function restoreAdoptedNativeWatchSelection() {
  const active = nativeWatchSelection;
  if (!active?.hidden || !viewActive("watch")) return false;
  if (!nativeSelectionMatchesOwner(active, watchRetryOwner)) {
    clearNativeWatchSelection();
    return false;
  }
  if (!nativeWatchPositionReadable(watchRetryOwner.source)) return false;
  const position = absolutePlaybackSeconds();
  if (Number.isFinite(position) && position >= 0) active.receipt = { ...active.receipt, position };
  active.hidden = false;
  active.sentAt = Date.now();
  sendNativeWatchReceipt(active.receipt);
  return true;
}
export function updateNativeWatchPosition(position, { force = false } = {}) {
  const active = nativeWatchSelection;
  const source = state.currentSource;
  if (!active || active.loadId !== playbackLoadRequestId
    || !viewActive("watch") || !nativeWatchPositionReadable(source)
    || source.libraryId !== active.receipt.libraryId || source.fileIndex !== active.receipt.index
    || !Number.isFinite(position) || position < 0) return;
  const now = Date.now();
  if (!active.hidden && !force && now - active.sentAt < 2000) return;
  const owner = watchRetryOwner;
  if (owner?.source !== source || !nativeSelectionMatchesOwner(active, owner)) return;
  active.sentAt = now;
  active.hidden = false;
  active.receipt = { ...active.receipt, position };
  sendNativeWatchReceipt(active.receipt);
}
function makeWatchRetryOwner(pin, quality, position, intent, source = null) {
  if (!pin || !isVideoQualityIntent(quality) || !Number.isFinite(position) || position < 0 || !intent) return null;
  return Object.freeze({ pin, quality, position, intent, loadId: playbackLoadRequestId,
    source, outgoing: state.currentSource });
}
function watchRetrySourceMatches(owner) {
  const source = owner.source, pin = owner.pin;
  if (!source) return true;
  const code = pin.labelCode || pin.chapterCode;
  return source.kind === "torrent" && source.libraryId === pin.libraryId
    && source.infoHash === pin.infoHash && source.fileIndex === pin.index && source.magnet === pin.magnet
    && source.fileName === pin.name && source.fileLength === pin.length
    && (source.catalogId || null) === (pin.catalogId || null)
    && (source.catalogType || null) === (pin.catalogType || null)
    && (!pin.seriesKey || source.seriesKey === pin.seriesKey)
    && (!code || source.episode?.code === code)
    && source.videoQualityIntent === owner.quality;
}
// Automatic recovery is not the manual source menu. The saved row must still
// describe the installed file, and a replacement needs positive work/chapter
// identity. No size equality is required between different encodes.
export function automaticRecoverySources(source, refs) {
  if (source?.kind !== "torrent" || state.currentSource !== source) return [];
  const current = captureSavedPlaybackSelection(state.library, source.libraryId, source.fileIndex);
  if (!current || !watchRetrySourceMatches({ source, pin: current.pin, quality: source.videoQualityIntent })) return [];
  const active = current.pin;
  const catalogId = active.catalogId;
  const kind = active.catalogType;
  if (typeof catalogId !== "string" || !/^tt\d{5,12}$/i.test(catalogId)
    || !["movie", "series"].includes(kind)) return [];
  const codeOf = pin => {
    const code = pin.chapterCode;
    return typeof code === "string" && (!pin.labelCode || pin.labelCode === code) ? code : null;
  };
  const chapter = codeOf(active);
  // A movie work ID identifies the film, not every file in a pack. Require
  // one unambiguous non-extra primary in each saved source and VIDEO identity.
  const isMoviePrimary = ({ entry, episode, pin }) => {
    if (episode.extra || codeOf(pin) !== "VIDEO") return false;
    const primary = entry.episodes.filter(item => !item?.extra);
    return primary.length === 1 && primary[0] === episode;
  };
  if (kind === "movie" ? !isMoviePrimary(current)
    : !/^S\d{2}E\d{2,4}$/.test(chapter || "") || current.episode.extra) return [];
  return refs.filter(({ entry, episode }) => {
    const candidate = captureSavedPlaybackSelection(state.library, entry?.id, episode?.fileIndex);
    // Reject stale refs, duplicate or hidden rows, and unknown catalog identity.
    if (!candidate || candidate.entry !== entry || candidate.episode !== episode
      || entry.libraryHidden === true || episode.extra) return false;
    const pin = candidate.pin;
    if (pin.infoHash === active.infoHash || pin.catalogType !== kind
      || typeof pin.catalogId !== "string" || pin.catalogId.toLowerCase() !== catalogId.toLowerCase()) return false;
    return kind === "movie" ? isMoviePrimary(candidate) : codeOf(pin) === chapter;
  });
}

function ownsWatchRetry(owner, { allowHidden = false } = {}) {
  return Boolean(owner && owner === watchRetryOwner && owner.loadId === playbackLoadRequestId
    && playbackIntentOwner.owns(owner.intent)
    && playbackIntentOwner.current()?.phase !== "cancel-requested"
    && (viewActive("watch") || allowHidden && owner.source)
    && state.currentSource === (owner.source || owner.outgoing)
    && watchRetrySourceMatches(owner) && currentSavedPlaybackSelection(state.library, owner.pin));
}
function rotateWatchRetryAfterNavigation() {
  const owner = watchRetryOwner;
  // Navigation retires old callbacks, not an already adopted exact selection.
  // Pending/failed pre-adoption owners must never be renewed on departure.
  if (!owner?.source || owner.loadId + 1 !== playbackLoadRequestId
    || !playbackIntentOwner.owns(owner.intent) || playbackIntentOwner.current()?.phase !== "adopted"
    || state.currentSource !== owner.source || !watchRetrySourceMatches(owner)
    || !currentSavedPlaybackSelection(state.library, owner.pin)) return;
  watchRetryOwner = makeWatchRetryOwner(owner.pin, owner.quality, owner.position, owner.intent, owner.source);
  if (nativeSelectionMatchesOwner(nativeWatchSelection, watchRetryOwner, { allowHidden: true, loadId: owner.loadId }))
    nativeWatchSelection.loadId = playbackLoadRequestId;
  rebindRecoveryAfterNavigation(owner.loadId, playbackLoadRequestId);
}
function retryOwnedWatch(owner, position, { allowHidden = false, beforeRetry = null } = {}) {
  return () => {
    if (!ownsWatchRetry(owner, { allowHidden })) return false;
    const { pin, quality } = owner;
    const resumeAtSeconds = owner.source ? position : owner.position;
    if (!Number.isFinite(resumeAtSeconds) || resumeAtSeconds < 0) return false;
    if (beforeRetry) {
      beforeRetry();
      if (!ownsWatchRetry(owner, { allowHidden })) return false;
    }
    return playLibraryEpisode(pin.libraryId, pin.index, { resumeAtSeconds, qualityIntent: quality });
  };
}
// The pending/failed Library selection owns Retry even before its decoder
// exists. Never substitute the old currentSource or its clock in that case.
export function currentWatchRetry(position) {
  const owner = watchRetryOwner;
  // A newly adopted source may still expose the outgoing/zero media clock.
  const at = owner?.source && frame.classList.contains("source-transition") ? owner.position : position;
  return retryOwnedWatch(owner, at);
}
export function currentTorrentRetry(source, position, quality, options = {}) {
  const owner = watchRetryOwner;
  if (!owner?.source || owner.source !== source || owner.quality !== quality
    || source?.kind !== "torrent" || owner.pin.infoHash !== source.infoHash
    || owner.pin.index !== source.fileIndex || owner.pin.name !== source.fileName
    || owner.pin.length !== source.fileLength) return () => false;
  return retryOwnedWatch(owner, position, options);
}
function exactNativeWatchSelection(library, receipt) {
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)
    || Object.keys(receipt).length !== nativeRecoveryKeys.length + 2
    || !["auto", "original", "h264"].includes(receipt.quality)
    || !Number.isFinite(receipt.position) || receipt.position < 0) return null;
  const current = captureSavedPlaybackSelection(library, receipt.libraryId, receipt.index);
  return current && nativeRecoveryKeys.every(key => receipt[key] === current.pin[key]) ? current : null;
}
export function restoreNativeWatchRecovery(receipt) {
  const selected = exactNativeWatchSelection(state.library, receipt);
  if (!selected) {
    setPlayerLoading(100, "Playback interrupted", "The exact saved source is no longer available. Choose it again in Library.", { error: true });
    return false;
  }
  const { entry, episode, pin } = selected;
  const claim = claimPlaybackIntent("native-recovery", { qualityIntent: receipt.quality });
  if (!claim) return false;
  const owner = makeWatchRetryOwner(pin, receipt.quality, receipt.position, claim.intent);
  watchRetryOwner = owner;
  try {
    preparePlayerForLibraryLoad(entry, episode, { resumeAtSeconds: owner.position });
    // Preparation can reenter navigation or another selection.
    if (!ownsWatchRetry(owner)) return false;
    // The selection is shown, not acquired. A separate user click authorizes
    // reopening this exact video; the immutable owner supplies quality/clock.
    publishNativeWatchSelection(pin, owner.quality, owner.position, owner.loadId);
    showPlayerSourceRecovery(retryOwnedWatch(owner, owner.position), "The server restarted. Retry this video to resume playback.");
    return true;
  } finally {
    playbackIntentOwner.settle(claim.intent, "failed");
  }
}

function resolveSavedPlaybackSelection(library, pin, session, acquiredLease) {
  const current = currentSavedPlaybackSelection(library, pin);
  if (!current || !acquiredLease || session?.sessionLease !== acquiredLease || session.id !== acquiredLease.id) return null;
  if (session?.state !== "ready" || !Array.isArray(session.files)
    || (pin.infoHash && (typeof session.infoHash !== "string" || session.infoHash.toLowerCase() !== pin.infoHash))) return null;
  const files = session.files.filter(item => savedPlaybackFileIndex(item?.index) === pin.index);
  if (files.length !== 1) return null;
  const file = files[0];
  if (file.index !== pin.index || file.video !== true || typeof file.name !== "string" || !file.name
    || !Number.isSafeInteger(file.length) || file.length <= 0
    || (pin.name !== null && pin.name !== file.name)
    || (pin.length !== null && pin.length !== file.length)) return null;
  return { entry: current.entry, file };
}

export async function playLibraryEpisode(libraryId, fileIndex, {
  resumeAtSeconds = 0, onLoadRequest = null, onIntentStarted = null,
  parentIntent = null, shouldAutoPlay = null, qualityIntent = null, recoveryCaptions = null,
} = {}) {
  const selection = captureSavedPlaybackSelection(state.library, libraryId, fileIndex);
  if (!selection) return false;
  const { pin } = selection;
  const claim = claimPlaybackIntent("library", { parentIntent, magnet: pin.magnet, qualityIntent });
  if (!claim) return false;
  const { intent, requestId: loadId, root } = claim;
  watchRetryOwner = makeWatchRetryOwner(pin, capturedVideoQuality(intent), resumeAtSeconds, intent);
  const controller = new AbortController();
  libraryPlaybackResolveController = controller;
  libraryPlaybackPendingMagnet = pin.magnet;
  // A Library intent supersedes a direct selection even if its storage check
  // never settles. Install B's controller first so cleanup waits for B's POST.
  flushAbandonedLibrarySessions();
  let reservedSession = null;
  let playAccepted = false;
  let pendingSelection = null;
  try {
    // Capture the exact owner before prepare reenters switchView("watch").
    // Callback and preparation errors must also reach the root's finally.
    onIntentStarted?.(intent);
    onLoadRequest?.(loadId);
    if (loadId !== playbackLoadRequestId || !playbackIntentOwner.canContinue(intent) || controller.signal.aborted) return false;
    const beforePrepare = currentSavedPlaybackSelection(state.library, pin);
    if (!beforePrepare) throw new Error("The saved video changed. Choose it again in Library.");
    pendingSelection = preparePlayerForLibraryLoad(beforePrepare.entry, beforePrepare.episode, {
      resumeAtSeconds, onPrepared: (selection) => { pendingSelection = selection; },
    });
    // Preparation and callbacks can synchronously replace the selected row or
    // its intent. Do not dispatch a POST after either authority was retired.
    if (loadId !== playbackLoadRequestId || !playbackIntentOwner.canContinue(intent) || controller.signal.aborted) return false;
    if (!currentSavedPlaybackSelection(state.library, pin)) throw new Error("The saved video changed. Choose it again in Library.");
    publishNativeWatchSelection(pin, capturedVideoQuality(intent), resumeAtSeconds, loadId);
    $("#media-status").textContent = `LIBRARY - RESOLVING ${beforePrepare.episode?.code || "VIDEO"}`;
    const session = await resolveTorrentMagnet(pin.magnet, (current, elapsed) => {
      if (loadId !== playbackLoadRequestId || !playbackIntentOwner.canContinue(intent)) return;
      const peerBoost = current.numPeers ? 16 : 0;
      const slowPenalty = current.state === "resolving-slow" ? 4 : 0;
      const percent = Math.min(58, 10 + peerBoost + Math.min(32, elapsed * 4) - slowPenalty);
      const peersKnown = Number.isSafeInteger(current.numPeers) && current.numPeers >= 0;
      setPlayerLoading(percent, peersKnown && current.numPeers === 0 ? "Waiting for torrent data" : "Reading source",
        peersKnown && current.numPeers > 0 ? `${current.numPeers} connected peer${current.numPeers === 1 ? "" : "s"}` : "");
    }, { preferredFileIndex: pin.index, timeoutMs: recoveryBusy ? 25_000 : 60_000, waitForPeers: !recoveryBusy,
      // This caller owns cleanup in finally, AFTER its reservation retires.
      // The resolver cannot DELETE while a replacement's POST is still unknown.
      signal: controller.signal, releaseOnFailure: false, onSession: (session) => {
        reservedSession = session;
        observePlaybackMetadataSession(claim.metadataReservation, session);
        controller.sessionId = session.id;
        controller.sessionLease = session.sessionLease;
        if (libraryPlaybackResolveController === controller) flushAbandonedLibrarySessions();
      } });
    if (loadId !== playbackLoadRequestId || !playbackIntentOwner.canContinue(intent) || controller.signal.aborted) return false;
    const resolved = resolveSavedPlaybackSelection(state.library, pin, session, reservedSession?.sessionLease);
    if (!resolved) throw new Error("The saved video no longer matches the resolved source. Choose it again in Library.");
    const { entry: currentEntry, file } = resolved;
    setPlayerLoading(62, "Source ready");
    const refreshed = upsertLibrarySession(session, pin.magnet, {
      seriesKeyOverride: currentEntry.seriesKey,
      displayTitleOverride: currentEntry.displayTitle || currentEntry.title,
      coverUrlOverride: currentEntry.coverUrl || "",
      catalogId: currentEntry.catalogId || "",
      catalogType: currentEntry.catalogType || "",
      sourceMeta: currentEntry.sourceMeta || null,
      aliases: currentEntry.aliases || [],
    });
    if (!refreshed) throw new Error("The saved source could not be refreshed. Choose it again in Library.");
    const updated = captureSavedPlaybackSelection(state.library, pin.libraryId, pin.index);
    // The refresh may fill absent legacy file metadata, but must not retarget
    // a catalog episode or change a previously known file identity.
    if (!updated || updated.pin.name !== file.name || updated.pin.length !== file.length
      || !Object.keys(pin).every(key => updated.pin[key] === pin[key]
        || (["name", "length"].includes(key) && pin[key] === null)
        || (["catalogId", "catalogType"].includes(key) && !pin[key] && updated.pin[key] === "")
        || (["seriesKey", "chapterCode"].includes(key) && !pin[key] && updated.entry === refreshed
          && typeof updated.pin[key] === "string" && updated.pin[key].length > 0)))
      throw new Error("The saved video changed. Choose it again in Library.");
    if (loadId !== playbackLoadRequestId || !playbackIntentOwner.canContinue(intent) || controller.signal.aborted) return false;
    watchRetryOwner = makeWatchRetryOwner(updated.pin, capturedVideoQuality(intent), resumeAtSeconds, intent);
    publishNativeWatchSelection(updated.pin, capturedVideoQuality(intent), resumeAtSeconds, loadId);
    const played = await playTorrentFile(session, file, {
      startAtSeconds: resumeAtSeconds, requestId: loadId, parentIntent: intent, expectedSavedPin: updated.pin, recoveryCaptions,
      shouldAutoPlay: () => typeof shouldAutoPlay === "function" ? Boolean(shouldAutoPlay(loadId)) : true,
    });
    playAccepted = played !== false && loadId === playbackLoadRequestId
      && playbackIntentOwner.canContinue(intent) && !controller.signal.aborted;
    return playAccepted;
  } catch (error) {
    if (loadId !== playbackLoadRequestId || !playbackIntentOwner.canContinue(intent) || controller.signal.aborted) return false;
    $("#media-status").textContent = "Couldn't open this source";
    const retrySelection = currentWatchRetry(resumeAtSeconds);
    if (isDeviceOutOfStorage(error)) showPlayerStorageRecovery(retrySelection, { requiredFileBytes: pin.length });
    else showPlayerSourceRecovery(retrySelection, sourceStartupFailureDetail(error), error);
    console.error(error);
    return false;
  } finally {
    // An unsuccessful request may retire its own pending Watch header, but
    // must never erase a newer manual selection or its request/controller.
    if (!playAccepted && pendingSelection?.libraryId && watchPendingSelection === pendingSelection)
      watchPendingSelection = null;
    if (libraryPlaybackResolveController === controller) {
      libraryPlaybackResolveController = null;
      libraryPlaybackPendingMagnet = "";
    }
    // Resolver timeout/error also needs cleanup, not just cancellation. Its
    // early release was protected by this controller's own reservation. Queue
    // once after retiring that reservation; a newer owner still wins.
    if (!playAccepted && reservedSession?.sessionLease)
      markAbandonedSession(reservedSession.sessionLease);
    playbackSessionReservationOwner.retire(claim.metadataReservation);
    flushAbandonedLibrarySessions();
    if (root) playbackIntentOwner.settle(intent, playAccepted ? "accepted" : "failed");
  }
}

export async function resolveMagnet(event) {
  event.preventDefault();
  const magnet = $("#magnet-input").value.trim();
  if (!magnet) return;
  const targetSeriesKey = state.pendingMagnetSeriesKey;
  const targetSeries = targetSeriesKey ? findLibrarySeriesByKey(targetSeriesKey) : null;
  if (targetSeriesKey && !targetSeries) {
    setToolStatus("#magnet-status", "The selected Library title changed. Open its magnet dialog again.", true);
    return;
  }
  const reservation = playbackSessionReservationOwner.begin(null, magnet);
  magnetDialogResolveController?.abort("another magnet was submitted");
  const controller = new AbortController();
  magnetDialogResolveController = controller;
  if (magnetDialogListedSession) {
    const listed = magnetDialogListedSession;
    magnetDialogListedSession = null;
    markAbandonedSession(listed.session.sessionLease);
    void flushAbandonedLibrarySessions();
  }
  let session = null;
  let listed = false;
  try {
    setToolStatus("#magnet-status", "Reading the torrent…");
    $("#magnet-files").innerHTML = "";
    session = await resolveTorrentMagnet(magnet, (current, elapsed) => {
      const peerCopy = current.numPeers ? `, ${current.numPeers} peer${current.numPeers === 1 ? "" : "s"}` : "";
      setToolStatus("#magnet-status", `${current.state === "resolving-slow" ? "Still reading the torrent" : "Reading the torrent"}… ${elapsed} s${peerCopy}`);
    }, { signal: controller.signal, releaseOnFailure: false,
      onSession: (resolved) => observePlaybackMetadataSession(reservation, resolved) });
    if (controller.signal.aborted || magnetDialogResolveController !== controller) return;
    const currentTarget = targetSeries && findLibrarySeriesByKey(targetSeries.routeKey || targetSeries.key);
    if (state.pendingMagnetSeriesKey !== targetSeriesKey
      || (targetSeries && (!currentTarget || !currentTarget.sources.some((source) =>
        targetSeries.sources.some((previous) => previous.id === source.id)))))
      throw new Error("The Library title changed while the magnet was being resolved. Nothing was imported.");
    const entry = upsertLibrarySession(session, magnet, {
      seriesKeyOverride: targetSeries?.routeKey || null,
      catalogId: targetSeries?.catalogId || "",
      catalogType: targetSeries?.catalogType || "",
    });
    if (!entry) throw new Error("This magnet cannot be attached safely to the selected Library work.");
    state.pendingMagnetSeriesKey = null;
    const videoCount = (session.files || []).filter((file) => file.video).length;
    const normalizedTitle = normalizeCollectionTitle(session.name, session.files?.find((file) => file.video)?.name);
    const where = targetSeriesKey && entry ? `, added to ${entry.displayTitle || entry.title}` : ", added to your Library";
    setToolStatus("#magnet-status", `${normalizedTitle}: ${videoCount} video${videoCount === 1 ? "" : "s"}${where}`);
    renderMagnetFiles(session);
    magnetDialogListedSession = { session, magnet };
    listed = true;
  } catch (error) {
    if (!controller.signal.aborted && magnetDialogResolveController === controller)
      setToolStatus("#magnet-status", error.message, true);
  } finally {
    if (magnetDialogResolveController === controller) magnetDialogResolveController = null;
    // A listed session belongs to the dialog for file choice until expiry or
    // playback; failed metadata work has no such consumer.
    const reported = session || playbackSessionReservationOwner.session(reservation);
    retirePlaybackMetadataReservation(reservation, { session: reported, releaseIfUnused: !listed, magnet });
  }
}

export function openMagnetDialog({ seriesKey = null } = {}) {
  const series = seriesKey ? findLibrarySeriesByKey(seriesKey) : null;
  if (seriesKey && !series) {
    setToolStatus("#magnet-status", "That Library title is no longer uniquely identified.", true);
    return;
  }
  state.pendingMagnetSeriesKey = series?.routeKey || null;
  $("#magnet-input").value = "";
  $("#magnet-files").innerHTML = "";
  $("#magnet-title").textContent = series ? `Add a magnet to ${series.title}` : "Open a magnet link";
  setToolStatus("#magnet-status", "");
  const dialog = $("#magnet-dialog");
  dialog.addEventListener("close", () => {
    magnetDialogResolveController?.abort("magnet dialog closed");
    magnetDialogResolveController = null;
    const listed = magnetDialogListedSession;
    magnetDialogListedSession = null;
    if (listed) {
      markAbandonedSession(listed.session.sessionLease);
      void flushAbandonedLibrarySessions();
    }
  }, { once: true });
  dialog.showModal();
  queueMicrotask(() => $("#magnet-input")?.focus());
}


export function wireLocalVideoInput() {
  $("#video-input").addEventListener("change", (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    const claim = claimPlaybackIntent("local");
    let accepted = false;
    let url = null;
    let installed = false;
    try {
    dismissPopupPlayer();
    cancelPhoneTimelineScrub();
    const abandonedSessionLease = state.currentSource?.sessionLease;
    // Local selection supersedes any torrent resolve/metadata response that
    // could otherwise install the old source after the file is chosen.
    flushAbandonedLibrarySessions();
    setWatchTheaterMode(false);
    watchPendingSelection = null;
    event.target.value = "";
    url = URL.createObjectURL(file);
    const title = normalizeCollectionTitle(file.name);
    setPlayerLoadingTitle(null, title);
    const fileInstanceId = crypto.randomUUID();
    state.currentSource = { kind: "local", title, sourceTag: title, libraryId: null, fileIndex: null, fileInstanceId };
    video.__lvlSourceOwner = `local:${fileInstanceId}`;
    state.currentMediaProbe = null;
    state.selectedAudioTrack = 0;
    resetAudioSync();
    if (abandonedSessionLease) void releaseTorrentSession(abandonedSessionLease);
    stopTransferStats();
    updateTransferStats();
    applyLanguagePreferencesToTracks();
    updatePlayerIdentity(title, { code: "VIDEO", title });
    setMediaSource({ src: url, title, status: "LOCAL MEDIA", objectUrl: url });
    installed = true;
    // "Play a video file" is in the Library's More menu: go to the player.
    switchView("watch");
    renderWatchChapters();
    accepted = true;
    } finally {
      if (url && !installed) URL.revokeObjectURL?.(url);
      playbackIntentOwner.settle(claim.intent, accepted ? "accepted" : "failed");
    }
  });
}
