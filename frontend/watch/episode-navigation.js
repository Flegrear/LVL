// Next and previous episodes, and autoplay next.
import { artworkFallback, toast } from "../ui/ui.js";
import { chapterCode, chapterPlayOrder, groupChapterSources } from "../../shared/media/series-sources.js";
import { continuationVideoQuality } from "../player/video-quality-intent.js";
import { autoNextInline, autoNextToggle, state } from "../../app.js";
import { $ } from "../app/dom.js";
import { fetchJson } from "../app/http.js";
import { navigationRouteEpoch, viewActive } from "../app/navigation.js";
import { revealPlayerControls } from "../player/player-core.js";
import {
  claimPlaybackIntent, playbackLoadRequestId, playLibraryEpisode,
  refinePlaybackMetadataReservation, retirePlaybackMetadataReservation,
} from "../player/torrent-playback.js";
import { playbackIntentOwner } from "../player/playback-intent.js";
import {
  renderWatchChapters, updateChapterButtons, watchEpisodeSourceLookups, watchEpisodeSourcesOpen,
} from "./watch-page.js";
import { currentChapterNavigation, libraryEntryById, librarySeriesForEntry } from "../library/library-data.js";
import {
  addCatalogChapterSource, catalogChapterTarget, chapterUpcoming, invalidateManualCatalogPlayback,
  manualCatalogPlaybackId, savedCatalogChapters,
} from "../title/title-chapters.js";
import { homeTitleIndex } from "../catalog/home-title-index.js";
import { compareStreamsByPeers } from "../catalog/catalog-search.js";

export async function findWatchEpisodeSources(action, { force = false } = {}) {
  const chapter = action?.catalog;
  if (!chapter?.id || !action.list) return;
  const existing = watchEpisodeSourceLookups.get(chapter.id);
  if (!force && (existing?.status === "ready" || existing?.status === "loading")) return;
  const lookup = { status: "loading", rows: [] };
  watchEpisodeSourceLookups.set(chapter.id, lookup);
  renderWatchChapters();
  try {
    const view = { seasons: action.list.seasons };
    const data = await fetchJson(`/api/streams?type=series&id=${encodeURIComponent(chapter.id)}`);
    const groups = groupChapterSources(data.streams || [], catalogChapterTarget(view, chapter));
    lookup.rows = [...groups.episodeFiles, ...groups.others]
      .filter((stream) => stream.magnet)
      .sort(compareStreamsByPeers);
    lookup.status = "ready";
  } catch (error) {
    lookup.status = "error";
    lookup.error = error.message || "Source lookup failed";
  }
  if (watchEpisodeSourceLookups.get(chapter.id) === lookup && watchEpisodeSourcesOpen === chapter.code) renderWatchChapters();
}

export let autoNextInterval = null;
let autoNextRemaining = 0;
let autoNextSource = "";
let autoNextDismissedSource = "";
let autoNextPrefetchKey = "";
export let autoNextEnabled = localStorage.getItem("lvl-autoplay-next") !== "0";
const AUTO_NEXT_SECONDS = 8;

function autoNextSourceId() {
  const source = state.currentSource;
  return source?.libraryId && source.fileIndex !== null && source.fileIndex !== undefined
    ? `${source.libraryId}:${source.fileIndex}` : "";
}

export function clearAutoNext({ resetDismissal = false } = {}) {
  if (autoNextInterval !== null) window.clearInterval(autoNextInterval);
  autoNextInterval = null;
  autoNextSource = "";
  $("#player-up-next").hidden = true;
  if (resetDismissal) autoNextDismissedSource = "";
}

export function cancelAutoNext() {
  autoNextDismissedSource = autoNextSource || autoNextSourceId();
  clearAutoNext();
}

export function invalidateAutoNextAfterEpisodeEdit(series, code) {
  const source = state.currentSource;
  if (!source?.libraryId || source.fileIndex == null) return;
  const entry = libraryEntryById(source.libraryId);
  if (!entry || !series) return;
  const exactOwner = (series.sources || []).some((item) => item.id === entry.id);
  // A single legacy source with no group metadata remains addressable for
  // immediate replay invalidation. More than one same-name source is not a
  // verified episode association and must never authorize cross-source work.
  const legacy = !Array.isArray(series.sources) && entry.seriesKey === series.key
    && state.library.filter((item) => item.seriesKey === series.key).length === 1;
  if (!exactOwner && !legacy) return;
  if (exactOwner && typeof librarySeriesForEntry === "function"
    && librarySeriesForEntry(entry)?.routeKey !== (series.routeKey || series.key)) return;
  const selected = entry.episodes?.find((episode) => Number(episode.fileIndex) === Number(source.fileIndex));
  if (String(selected?.code || "").toUpperCase() !== String(code || "").toUpperCase()) return;
  // A watched-state edit is a new user intent, even if it does not replace
  // the media URL. Stop both an armed timer and an already-in-flight lookup.
  cancelAutoNext();
  invalidateManualCatalogPlayback();
}

export function playAutoNextNow() {
  if (!autoNextSource || autoNextSourceId() !== autoNextSource) return clearAutoNext();
  clearAutoNext();
  void playAdjacentChapter(1);
}

export function startAutoNext() {
  if (!autoNextEnabled) return;
  const key = autoNextSourceId();
  if (!key || key === autoNextDismissedSource || autoNextInterval !== null || !viewActive("watch")) return;
  const catalog = currentCatalogNeighbors();
  const nextNav = currentChapterNavigation().next;
  const next = catalog?.next || nextNav?.episode;
  if (!next || adjacentChapterBusy) return;
  autoNextSource = key;
  autoNextRemaining = AUTO_NEXT_SECONDS;
  const label = next.code || (Number.isInteger(next.season) && Number.isInteger(next.episode)
    ? chapterCode(next.season, next.episode) : next.episodeTitle || "Next episode");
  const title = String(next.name || next.episodeTitle || next.title || "").trim();
  $("#player-up-next-title").textContent = title ? `${label} · ${title}` : label;
  const preview = $("#player-up-next-image");
  if (preview) {
    const fallbackTitle = state.currentSource?.title || "Next episode";
    const fallback = artworkFallback(fallbackTitle, { ratio: "wide", label });
    const thumbnail = String(next.thumbnail || next.image || nextNav?.episode?.thumbnail || "").trim();
    preview.onerror = () => {
      preview.onerror = null;
      preview.src = fallback;
    };
    preview.src = thumbnail || fallback;
  }
  const update = () => { $("#player-up-next-countdown").textContent = `Playing in ${autoNextRemaining} second${autoNextRemaining === 1 ? "" : "s"}`; };
  update();
  $("#player-up-next").hidden = false;
  revealPlayerControls();
  autoNextInterval = window.setInterval(() => {
    if (autoNextSourceId() !== key || !viewActive("watch")) return clearAutoNext();
    autoNextRemaining -= 1;
    if (autoNextRemaining <= 0) return playAutoNextNow();
    update();
  }, 1000);
}

export function prefetchUpcomingChapter() {
  if (!autoNextEnabled || !autoNextSourceId() || !state.mediaDurationMs) return;
  const remaining = state.mediaDurationMs - state.currentMs;
  if (remaining > 60_000 || remaining < 0) return;
  const catalog = currentCatalogNeighbors();
  const chapter = catalog?.next;
  if (!chapter?.id) return;
  const key = `${autoNextSourceId()}|${chapter.id}`;
  if (autoNextPrefetchKey === key) return;
  autoNextPrefetchKey = key;
  // Warm the server's short-lived source cache without starting a second
  // player or torrent. The actual episode begins only after the countdown.
  void fetch(`/api/streams?type=series&id=${encodeURIComponent(chapter.id)}`).catch(() => {});
}

// Chapters are saved one at a time, so previous/next follow the catalog's chapter order when the
// series is known: a saved neighbor plays right away, an unsaved one gets a source first (same
// order as Play in series details). Without catalog data they follow the Library's saved chapters.
export const catalogChapterLists = new Map();
let adjacentChapterBusy = false;

function catalogChapterListFrom(meta) {
  // Specials (S00) belong in the Watch episode rail, but never precede the
  // main series in automatic next/previous episode playback.
  const seasons = (meta?.seasons || []).filter((season) =>
    Number.isInteger(season?.season) && season.season >= 0
    && Array.isArray(season.episodes) && season.episodes.length);
  const chapters = seasons.filter((season) => season.season > 0)
    .flatMap((season) => season.episodes.map((episode) => ({ ...episode, season: season.season })));
  return { seasons, chapters };
}

// Catalog art and details (backdrop, logo, synopsis, year) for Library titles with a catalog id:
// Home's catalog first, then one metadata request per title. Series share the request that
// brings their chapter list (catalogChapterList).
export const movieArtRecords = new Map();
const CATALOG_CACHE_LIMIT = 128;
const CATALOG_RETRY_MS = 60_000;

function catalogRecord(records, type, id, onReady) {
  const record = records.get(id);
  if (record) {
    records.delete(id);
    records.set(id, record);
  }
  if (record?.pending) {
    if (onReady && !record.listeners.includes(onReady)) record.listeners.push(onReady);
    return record;
  }
  const now = Date.now();
  const ttl = type === "movie" || /^(ended|finished|completed)$/i.test(record?.meta?.status || "")
    ? 60 * 60_000 : 10 * 60_000;
  if (record?.failedAt != null ? now - record.failedAt < CATALOG_RETRY_MS
    : Number.isFinite(record?.fetchedAt) && now - record.fetchedAt < ttl) return record;
  if (!record && records.size >= CATALOG_CACHE_LIMIT) {
    const victim = [...records].find(([, value]) => !value.pending);
    if (!victim) return null;
    records.delete(victim[0]);
  }
  const next = { ...record, meta: record?.meta || null, list: record?.list || null,
    pending: true, failedAt: null, error: "", listeners: onReady ? [onReady] : [] };
  records.set(id, next);
  fetchJson(`/api/catalog/meta?type=${type}&id=${encodeURIComponent(id)}`)
    .then((data) => {
      if (records.get(id) !== next) return;
      if (!data?.meta) throw Error("No catalog metadata was included in the response");
      next.meta = data.meta;
      next.fetchedAt = Date.now();
      if (type === "series") {
        const list = catalogChapterListFrom(next.meta);
        if (list.seasons.length) next.list = list;
        else {
          next.failedAt = Date.now();
          next.error = "No episodes were included in the catalog response";
        }
      }
    })
    .catch((error) => {
      if (records.get(id) !== next) return;
      next.failedAt = Date.now();
      next.error = error?.message || "";
    })
    .finally(() => {
      next.pending = false;
      const listeners = next.listeners;
      next.listeners = [];
      if (records.get(id) !== next) return;
      if (type === "series") updateChapterButtons();
      listeners.forEach((listener) => { try { listener(type === "series" ? next.list : next.meta); } catch {} });
    });
  return next;
}

export function catalogMovieMeta(id, onReady = null) {
  return catalogRecord(movieArtRecords, "movie", id, onReady)?.meta || null;
}

export function libraryArtCached(series) {
  const id = series?.catalogId;
  if (!id) return null;
  return homeTitleIndex.get(id) || catalogChapterLists.get(id)?.meta || movieArtRecords.get(id)?.meta || null;
}

export function libraryArtFor(series, onReady = null, { full = false } = {}) {
  const id = String(series?.catalogId || "");
  if (!/^tt\d{5,12}$/.test(id)) return null;
  const cached = libraryArtCached(series);
  if (!full && (cached?.background || cached?.description)) return cached;
  if (series.type !== "movie") {
    catalogChapterList(id, onReady);
    return catalogChapterLists.get(id)?.meta || cached;
  }
  return catalogMovieMeta(id, onReady) || cached;
}

export function catalogChapterList(catalogId, onReady = null) {
  return catalogRecord(catalogChapterLists, "series", catalogId, onReady)?.list || null;
}

export function currentCatalogNeighbors() {
  const source = state.currentSource;
  if (!source?.libraryId || source.fileIndex === null || source.fileIndex === undefined) return null;
  const entry = libraryEntryById(source.libraryId);
  if (!/^tt\d{5,12}$/.test(String(entry?.catalogId || "")) || entry.catalogType === "movie") return null;
  const episode = entry.episodes?.find((item) => Number(item.fileIndex) === Number(source.fileIndex));
  const match = String(episode?.code || "").match(/^S(\d{2})E(\d{2,4})$/i);
  if (!match) return null;
  const list = catalogChapterList(entry.catalogId);
  if (!list) return null;
  const index = list.chapters.findIndex((chapter) => chapter.season === Number(match[1]) && chapter.episode === Number(match[2]));
  if (index < 0) return null;
  const pick = (offset) => {
    const chapter = list.chapters[index + offset];
    return chapter && !chapterUpcoming(chapter) ? chapter : null;
  };
  return { entry, list, previous: pick(-1), next: pick(1) };
}

export async function playCatalogNeighbor({ entry, list }, chapter) {
  // An unsaved Up Next chapter can spend time looking up providers. A newer
  // selection or leaving Watch must win even if that lookup resolves later.
  let expectedLoadId = playbackLoadRequestId;
  const expectedManualSelection = manualCatalogPlaybackId;
  const watchRoute = navigationRouteEpoch();
  const code = chapterCode(chapter.season, chapter.episode);
  const view = {
    meta: { id: entry.catalogId, type: "series", name: entry.displayTitle || entry.title, poster: entry.coverUrl || "", aliases: entry.aliases || [] },
    seasons: list.seasons,
  };
  const saved = savedCatalogChapters(view.meta).get(code);
  if (saved) {
    if (!viewActive("watch") || manualCatalogPlaybackId !== expectedManualSelection) return;
    await playLibraryEpisode(saved.entry.id, Number(saved.episode.fileIndex), { qualityIntent: continuationVideoQuality(state.currentSource) });
    return;
  }
  // Unsaved neighbors must own the selection before asking for providers; a
  // pending fetch is a real B intent even without a Watch header or media URL.
  const claimed = claimPlaybackIntent("neighbor", { qualityIntent: continuationVideoQuality(state.currentSource) });
  if (!claimed) return;
  expectedLoadId = claimed.requestId;
  const stillCurrent = () => playbackIntentOwner.canContinue(claimed.intent)
    && viewActive("watch") && navigationRouteEpoch() === watchRoute && playbackLoadRequestId === expectedLoadId
    && manualCatalogPlaybackId === expectedManualSelection;
  let accepted = false;
  try {
    $("#media-status").textContent = `Finding a source for ${code}…`;
    toast(`Finding a source for ${code}…`);
    const data = await fetchJson(`/api/streams?type=series&id=${encodeURIComponent(chapter.id)}`);
    if (!stillCurrent()) return;
    const candidates = chapterPlayOrder(groupChapterSources(data.streams || [], catalogChapterTarget(view, chapter)));
    if (!candidates.length) throw new Error(`No playable source was found for ${code}.`);
    let lastError = null;
    for (const stream of candidates) {
      if (!stillCurrent()) return;
      refinePlaybackMetadataReservation(claimed.metadataReservation, stream.magnet);
      try {
        await addCatalogChapterSource(view, chapter, stream, {
          play: true, quiet: true, stillCurrent, parentIntent: claimed.intent,
          onPlaybackStart: (loadId) => { expectedLoadId = loadId; },
        });
        accepted = true;
        return;
      } catch (error) {
        if (error?.name === "AbortError") return; // Another selection owns playback now.
        lastError = error;
      }
    }
    throw lastError || new Error(`No source for ${code} passed torrent validation.`);
  } catch (error) {
    if (!stillCurrent()) return;
    $("#media-status").textContent = `Couldn't play ${code}`;
    toast(error.message || `Couldn't play ${code}`, { tone: "error" });
  } finally {
    playbackIntentOwner.settle(claimed.intent, accepted ? "accepted" : "failed");
    await retirePlaybackMetadataReservation(claimed.metadataReservation);
  }
}

export async function playAdjacentChapter(direction) {
  clearAutoNext();
  if (adjacentChapterBusy) return;
  adjacentChapterBusy = true;
  try {
    const catalog = currentCatalogNeighbors();
    const chapter = catalog ? (direction < 0 ? catalog.previous : catalog.next) : null;
    if (chapter) {
      await playCatalogNeighbor(catalog, chapter);
      return;
    }
    const nav = currentChapterNavigation();
    const target = direction < 0 ? nav.previous : nav.next;
    if (target) await playLibraryEpisode(target.entry.id, Number(target.episode.fileIndex), { qualityIntent: continuationVideoQuality(state.currentSource) });
  } finally {
    adjacentChapterBusy = false;
  }
}

export function setAutoplayNextEnabled(enabled) {
  autoNextEnabled = Boolean(enabled);
  localStorage.setItem("lvl-autoplay-next", autoNextEnabled ? "1" : "0");
  if (autoNextToggle) autoNextToggle.checked = autoNextEnabled;
  if (autoNextInline) autoNextInline.setAttribute("aria-pressed", String(autoNextEnabled));
  if (!autoNextEnabled) cancelAutoNext();
}
