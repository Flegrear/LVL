// Comics section, server side. Registered in
// backend/features/registry.js; routes are local-only and run after core.
import { createComicsStore, COMIC_STATUSES } from "./comics-store.js";
import { DETAILS_QUERY, SEARCH_QUERY, browseQuery, browseVariables, catalogRetryTerms, exactCatalogTitle, homeQuery, normalizeComic, normalizeDetails, normalizeHome, searchQuery } from "./anilist-manga.js";
import { createMangaDexClient } from "./mangadex.js";
import { createCatalogArtworkResolver } from "./artwork.js";
import { compareUnitNumbers } from "../../shared/reading/units.js";
import { mainAnimeRelation } from "../../shared/reading/franchise.js";
import { createLocalLibrary } from "../reader/local-library.js";
import { closeAllArchives } from "../reader/pages.js";
import { createUploadMaintenance, handleLocalRoutes, localTitleEntry } from "./local-routes.js";
import { mangaForAnime } from "./anime-links.js";
import { createSourcesStore } from "./sources-store.js";
import { createComicDownloads } from "./torrent-downloads.js";
import { createImageCache, createMangaDexReader } from "./remote-reading.js";
import { describeRemoteChapter, handleSourceRoutes } from "./sources-routes.js";
import { chapterTimeline, createTracking, importEntries, newChapters, releasedAtMillis } from "./tracking.js";
import { fetchWikipediaList, mergeIndex, plausibleList } from "./chapter-index.js";
import { availability, chapterCandidates, createLinkedSources } from "./linked-sources.js";
import { createRepositoryCache, fetchRepository, filterExtensions } from "./extension-index.js";
import { createExtSources } from "./ext-sources.js";
import { checkHost, createRemoteFetch, isBotCheck } from "./remote-fetch.js";
import { createSourceBrowser, withBrowserFallback } from "./source-browser.js";
import { createAppBrowser } from "./app-browser.js";
import { createExtRunner } from "./ext-runner.js";
import { extChapterList, readSignedImage, signedImage, verifiedLinkedSourceInfo } from "./ext-routes.js";
import { LEGACY_ENGINE_PATHS } from "./runner-engine.js";
import { createVideoComics, handleVideoRoutes, NOT_IN_LIBRARY } from "./video-comics.js";
import { createMihonImport } from "./mihon-import.js";
import { createChapterMarks } from "./chapter-marks.js";
import { drainFeatureWork } from "../features/feature-host.js";
import nodePath from "node:path";
import crypto from "node:crypto";

const HOUR = 60 * 60 * 1000;
const ARTWORK_DEADLINE_MS = 17_000; // includes catalog lookup, identity verification and original image

// One constructor shared by the real Comics feature and its synthetic-socket
// integration test. A source engine cannot supply this verifier: it is bound
// to the currently enabled repository and favorite owner in the server.
export function createVerifiedSourceRemote({
  remoteFactory = (options) => createRemoteFetch(options), sourceBrowser = null, ext, sources,
} = {}) {
  return withBrowserFallback(remoteFactory({
    verifyRepositoryMigration: (claim) => {
      const repo = sources?.get(claim.repositoryId);
      if (!repo || !repo.enabled || repo.kind !== "mihon-repo") return null;
      return ext?.verifyRepositoryMigration(claim, { repositoryUrl: repo.config?.url }) || null;
    },
  }), sourceBrowser, { checkHost, isBotCheck });
}
async function withinArtworkDeadline(run, budgetMs = ARTWORK_DEADLINE_MS,
  { now = Date.now, schedule = setTimeout, unschedule = clearTimeout } = {}) {
  const deadline = now() + budgetMs;
  let timer;
  try {
    return await Promise.race([run(deadline), new Promise((_, reject) => {
      timer = schedule(() => reject(Object.assign(new Error("Catalog artwork deadline elapsed"), { status: 504 })), budgetMs);
      timer.unref?.();
    })]);
  } finally { unschedule(timer); }
}
export const COMICS_CACHE_MS = Object.freeze({ home: 12 * HOUR, search: HOUR, details: 7 * 24 * HOUR, units: 24 * HOUR });
// 9: Wikipedia lists split into parts ("Lists of One Piece chapters") are read part by part.
// 10: indexes built while Wikipedia refused requests are no longer kept for a day.
// 11: Wikipedia gives numbers only (no titles); parts named in {{Main|…}} (Naruto) are read.
// 12: ranges ("Mission: 1-5"), side chapters (Bleach 0.8), other series on the page (Dragon Ball Z) and commented volumes.
// 13: volume-aware index preserves V1C1 and V2C1 instead of reusing a cached
// chapter-number-only merge for another day.
export const COMICS_CACHE_VERSION = 13;

const asset = (file) => [`/${file}`, { file, cacheControl: "no-cache" }];
export const COMICS_ASSETS = Object.freeze([
  ["/comic", { file: "index.html", cacheControl: "no-store" }],
  ["/comics", { file: "index.html", cacheControl: "no-store" }],
  asset("frontend/comics/desktop-comics.js"),
  asset("frontend/comics/comics-workspace.js"),
  asset("frontend/comics/desktop-comics-panels.js"),
  asset("frontend/comics/desktop-comics-collection.js"),
  asset("frontend/comics/desktop-comics-discover.js"),
  asset("frontend/comics/desktop-comics-sources.js"),
  asset("frontend/comics/desktop-comics-updates.js"),
  asset("frontend/comics/desktop-comics-card.js"),
  asset("frontend/comics/desktop-comics.css"),
  asset("frontend/comics/desktop-comics-collection.css"),
  asset("frontend/comics/desktop-comics-discover.css"),
  asset("frontend/comics/desktop-comics-sources.css"),
  asset("frontend/comics/desktop-comics-updates.css"),
  asset("frontend/comics/desktop-comics-card.css"),
  asset("shared/reading/adult-name-filter.js"),
  asset("frontend/comics/feature.js"),
  asset("frontend/comics/comics-enabled.js"),
  asset("frontend/comics/comics-api.js"),
  asset("frontend/comics/comics-render.js"),
  asset("frontend/comics/comics-browser.js"),
  asset("frontend/comics/comics-artwork.js"),
  asset("frontend/comics/comics-provider.js"),
  asset("frontend/comics/comics-manga.js"),
  asset("frontend/comics/comics-video.js"),
  asset("frontend/comics/comics-title-subject.js"),
  asset("frontend/comics/comics-score.js"),
  asset("frontend/comics/comics-chapters.js"),
  asset("frontend/comics/comics-chapter-preload.js"),
  asset("frontend/comics/comics.css"),
  asset("frontend/comics/comics-settings.js"),
  asset("frontend/comics/comics-i18n.js"),
  asset("frontend/comics/comics-extensions.js"),
  asset("frontend/comics/comics-links.js"),
  asset("frontend/comics/comics-sources.js"),
  asset("frontend/comics/comics-source-filter.js"),
  asset("frontend/comics/comics-tracking.js"),
  asset("frontend/reader/reader.js"),
  asset("frontend/reader/image-decode-recovery.js"),
  asset("frontend/reader/reader-core.js"),
  asset("frontend/reader/progress-journal.js"),
  asset("frontend/reader/reader-page-window.js"),
  asset("frontend/reader/reader.css"),
  asset("shared/reading/units.js"),
  asset("shared/reading/ids.js"),
  asset("shared/reading/franchise.js"),
]);

function anilistIdFrom(value) {
  const match = /^(?:anilist-)?([1-9]\d{0,9})$/.exec(String(value || ""));
  return match ? Number(match[1]) : null;
}

// Library snapshot: enough to draw the card offline, and the anime its title page opens on.
function cardSnapshot(comic) {
  const { id, anilistId, title, aliases, cover, color, format, status, chapters, volumes, score, genres, country, year } = comic;
  return { id, anilistId, title, aliases, cover, color, format, status, chapters, volumes, score, genres, country, year,
    ...(Array.isArray(comic.relations) ? { anime: mainAnimeRelation(comic.relations) } : {}) };
}

// Distinguish a provider outage from an authoritative verified no-match.
// These failures have independent retry horizons; successful empty results
// are not marked failed and retain the normal catalog units TTL.
export function unitsRetryDue(value, ageMs) {
  return Boolean((value?.wikiFailed && ageMs >= 30 * 60_000)
    || (value?.mangadexFailed && ageMs >= 60_000));
}

export function createComicsServerFeature({ mangadexFactory = () => createMangaDexClient(), now = Date.now,
  mangadexReaderFactory = () => createMangaDexReader(),
  artworkFactory = (options) => createCatalogArtworkResolver(options),
  artworkDeadlineMs = ARTWORK_DEADLINE_MS,
  artworkTiming = {},
  downloadsFactory = (options) => createComicDownloads(options), wikipediaFetch = (titles) => fetchWikipediaList(titles),
  repositoryFetch = (repoUrl) => fetchRepository(repoUrl), remoteFactory = (options) => createRemoteFetch(options),
  browserFactory = (options) => (process.env.LVL_EXT_HOST_SOCKET ? createAppBrowser({ dataDir: options.dir }) : createSourceBrowser(options)),
  runnerFactory = (options) => createExtRunner(options) } = {}) {
  const extensionRepoCache = createRepositoryCache({ load: repositoryFetch, now });
  return {
    id: "comics",
    assets: COMICS_ASSETS,
    apiPrefixes: ["/api/comics", "/api/reader"],
    create(ctx) {
      const store = createComicsStore({ db: ctx.db, now });
      const mangadex = mangadexFactory();
      const anilist = ctx.anilist;
      const inflight = new Map();
      const backgroundWork = new Set();
      const activeRoutes = new Set();
      let runtimeActive = store.settings().enabled;
      let runtimeEpoch = 0;
      let closed = false;
      let pausePromise = null;
      let pausePending = false;
      let pauseReceipt = null;
      const isActive = epoch => runtimeActive && !closed && epoch === runtimeEpoch;
      const trackBackground = task => {
        const promise = Promise.resolve(task);
        backgroundWork.add(promise);
        void promise.finally(() => backgroundWork.delete(promise)).catch(() => {});
        return promise;
      };
      const catalogSnapshots = new Map();
      function rememberCatalog(items) {
        for (const comic of items || []) {
          const id = Number(comic?.anilistId);
          if (!Number.isSafeInteger(id) || id < 1 || !comic?.title || comic?.hidden) continue;
          catalogSnapshots.delete(id);
          catalogSnapshots.set(id, { title: comic.title, aliases: Array.isArray(comic.aliases) ? comic.aliases : [], at: Date.now() });
          while (catalogSnapshots.size > 256) catalogSnapshots.delete(catalogSnapshots.keys().next().value);
        }
      }

      // background: a stale copy is answered at once while the fresh one loads (chosen
      // sources' chapter lists: an hour-old list beats every chapter panel waiting on the site).
      async function cached(name, maxAgeMs, load, { background = false } = {}) {
        if (!runtimeActive || closed) throw new Error("Comics is stopping");
        const epoch = runtimeEpoch;
        // Bump COMICS_CACHE_VERSION when normalization changes, so old entries are refetched.
        const key = `v${COMICS_CACHE_VERSION}:${name}`;
        const hit = store.cacheGet(key);
        if (hit && maxAgeMs > 0 && now() - hit.fetchedAt < maxAgeMs) return { value: hit.value, fetchedAt: hit.fetchedAt, stale: false };
        if (!inflight.has(key)) {
          inflight.set(key, (async () => {
            try {
              const value = await load();
              if (!isActive(epoch)) throw new Error("Comic cache generation retired");
              store.cachePut(key, value);
              return { value, fetchedAt: now(), stale: false };
            } finally {
              inflight.delete(key);
            }
          })());
        }
        if (hit && background) {
          inflight.get(key).catch(() => {});
          return { value: hit.value, fetchedAt: hit.fetchedAt, stale: true };
        }
        try {
          return await inflight.get(key);
        } catch (error) {
          if (hit) return { value: hit.value, fetchedAt: hit.fetchedAt, stale: true };
          throw error;
        }
      }

      // Adult content (Settings › Comics, off by default). Details are cached with
      // adult titles kept and hidden on the way out, so turning it off hides them at once.
      const showAdult = () => store.settings().showAdult;
      const adultTag = () => (showAdult() ? "|adult" : "");
      const details = async (id) => {
        const result = await cached(`details:${id}`, COMICS_CACHE_MS.details, async () => {
          if (!anilist?.query) throw new Error("AniList is not available");
          return normalizeDetails((await anilist.query(DETAILS_QUERY, { id }))?.Media, { adult: true }) || { hidden: true, anilistId: id };
        });
        return result.value?.adult && !showAdult() ? { ...result, value: { hidden: true, anilistId: id } } : result;
      };

      // Wikipedia refuses requests for a while when it's busy ("too many requests"); an index
      // built then is rebuilt after 30 minutes instead of a day, so the full list arrives.
      const loadUnits = async (id, comic) => {
        let wikiFailed = false;
        let mangadexFailed = false;
        const [mangadexId, wiki] = await Promise.all([
          mangadex.findByAniList(id, [comic.title, ...(comic.aliases || [])]).catch(() => { mangadexFailed = true; return null; }),
          wikipediaFetch([comic.title, comic.title.split(/\s*[:：]\s+/)[0], ...(comic.aliases || []).filter((alias) => /^[\x20-\x7e]+$/.test(alias))]).catch(() => { wikiFailed = true; return null; }),
        ]);
        const [aggregate, covers] = mangadexId
          ? await Promise.all([mangadex.aggregate(mangadexId).catch(() => { mangadexFailed = true; return null; }),
              mangadex.covers ? mangadex.covers(mangadexId).catch(() => { mangadexFailed = true; return null; }) : null])
          : [null, null];
        return { mangadexId, mangadex: aggregate, covers, wikipedia: wiki && plausibleList(wiki.volumes, { chaptersTotal: comic.chapters }) ? wiki : null,
          ...(wikiFailed ? { wikiFailed: true } : {}), ...(mangadexFailed ? { mangadexFailed: true } : {}) };
      };
      const units = async (id, comic) => {
        const result = await cached(`units:${id}`, COMICS_CACHE_MS.units, () => loadUnits(id, comic));
        const age = now() - result.fetchedAt;
        if (!unitsRetryDue(result.value, age)) return result;
        return cached(`units:${id}`, 0, () => loadUnits(id, comic));
      };

      const fail = (res, error) => ctx.json(res, Number(error?.status) === 404 ? 404 : 502, { error: error?.message || "Comics data is unavailable" });

      // ---- Local files
      const local = createLocalLibrary({ db: ctx.db, dataRoot: ctx.dataRoot || ".", now });
      const searchTitles = async (name) => {
        const data = await anilist.query(SEARCH_QUERY, { q: String(name).slice(0, 100), page: 1, sort: ["SEARCH_MATCH"] });
        return (data?.Page?.media || []).map(normalizeComic).filter(Boolean);
      };
      // Adds an AniList title to the Library (keeps an existing entry's status unless one is given).
      async function ensureEntry(id, status = null, { isCurrent = () => true } = {}) {
        if (!isCurrent()) return null;
        const existing = store.libraryGet(id);
        if (existing && !status && String(existing.work?.title || "").trim()) return existing;
        const comic = (await details(id)).value;
        if (comic?.hidden || comic?.anilistId !== id || !String(comic?.title || "").trim() || comic.title === "Untitled")
          throw Object.assign(new Error("This title isn't available"), { status: 404 });
        // Folder removal/scan generation retirement can occur while details
        // is awaited. No newly verified card may outlive its pending file.
        if (!isCurrent()) return null;
        return store.librarySet(id, status || existing?.status || "PLANNING", cardSnapshot(comic));
      }
      // A rejected/hidden metadata fetch must reach the matcher: treating it as
      // a fulfilled null would claim AniList ownership without a usable card.
      const matchOptions = { search: searchTitles, ensureLibrary: async (id, { isCurrent = () => true } = {}) => {
        const entry = await ensureEntry(id, null, { isCurrent });
        if (!isCurrent()) return null;
        if (entry?.id !== `anilist-${id}` || !String(entry.work?.title || "").trim())
          throw new Error("Comic Library metadata is incomplete");
        return entry;
      } };
      let pendingScan = null;
      function rescan({ wait = false } = {}) {
        if (!runtimeActive || closed) return Promise.resolve({ folders: [], matched: [], cancelled: true });
        const run = local.scanAll(matchOptions);
        pendingScan = run;
        run.catch(() => {});
        return wait ? run : Promise.resolve({ started: true });
      }
      const localCover = (workId) => {
        const first = local.files(workId)[0];
        if (first) return `/api/reader/files/${first.id}/pages/0`;
        // A comic read from sources: the cover of the entry it was made from.
        const source = videoComics.sourceTitle(workId);
        return source?.cover_url ? signedImage(source.cover_url, source.cover_source) : "";
      };
      // Entries saved before snapshots carried the anime get it from the details,
      // one at a time in the background (AniList's queue paces them).
      let backfilling = null;
      function backfillAnime(entries) {
        if (!runtimeActive || closed) return;
        const epoch = runtimeEpoch;
        const missing = entries.filter((entry) => entry.anilistId && entry.work && !Object.hasOwn(entry.work, "anime"));
        if (!missing.length || backfilling) return;
        backfilling = (async () => {
          for (const entry of missing.slice(0, 50)) {
            if (!isActive(epoch)) break;
            try {
              const comic = (await details(entry.anilistId)).value;
              if (isActive(epoch) && comic && !comic.hidden) store.librarySnapshot(entry.anilistId, cardSnapshot(comic));
            } catch { /* tried again on the next start */ }
          }
        })().finally(() => { backfilling = null; });
      }
      function libraryEntries() {
        const counts = local.fileCounts();
        // readChapters: the highest chapter finished, for the card's progress in the Library's Comics filter.
        const read = (id) => marks.summary(id).chapters || 0;
        const anilistEntries = store.library().map((entry) => ({ ...entry, files: counts.get(entry.id) || 0, readChapters: read(entry.id) }));
        backfillAnime(anilistEntries);
        const localEntries = local.localTitles().filter((row) => counts.get(row.id))
          .map((row) => ({ ...localTitleEntry(row, counts.get(row.id), localCover(row.id)), files: counts.get(row.id), readChapters: read(row.id) }));
        // Comics read from sources: listed once a status is set or reading starts.
        const sourceEntries = videoComics.libraryRows().filter((row) => !counts.get(row.id)).map((row) => sourceTitleEntry(row, read(row.id)));
        return [...anilistEntries, ...localEntries, ...sourceEntries];
      }
      function sourceTitleEntry(row, readChapters = 0) {
        const entry = localTitleEntry(row, 0, localCover(row.id));
        return { ...entry, files: 0, readChapters, work: { ...entry.work, format: "COMIC", video: videoComics.originOf(row.id) } };
      }
      function localComic(row) {
        const files = local.files(row.id);
        const source = videoComics.isSourceTitle(row.id);
        return { id: row.id, local: true, anilistId: null, title: row.title, aliases: [], cover: localCover(row.id), format: source && !files.length ? "COMIC" : "LOCAL",
          volumes: null, chapters: null, genres: [], staff: [], relations: [], links: [], description: "", files: files.length,
          ...(source ? { sourceOnly: true, video: videoComics.originOf(row.id) } : {}) };
      }
      function localUnits(workId) {
        const groups = new Map();
        for (const file of local.files(workId)) {
          const key = file.volume ?? null;
          if (!groups.has(key)) groups.set(key, { volume: key, chapters: [] });
          if (file.chapter) groups.get(key).chapters.push({ chapter: file.chapter });
        }
        const volumes = [...groups.values()].sort((a, b) => compareUnitNumbers(a.volume, b.volume));
        return { source: "local", volumes, chapterCount: volumes.reduce((sum, group) => sum + group.chapters.length, 0) };
      }

      // ---- Sources
      const sources = createSourcesStore({ db: ctx.db, now });
      const mangadexReader = mangadexReaderFactory();
      const images = createImageCache({ dir: nodePath.join(ctx.dataRoot || ".", "comics-cache") });
      const catalogArtwork = typeof mangadex?.findArtworkByAniList === "function"
        ? artworkFactory({ mangadex, imageCache: images, now }) : null;
      // Only the installed isolated desktop owner can admit an explicit source check.
      const ext = createExtSources({ db: ctx.db, now, adult: () => store.settings().showAdult });
      const sourceBrowser = browserFactory({ dir: nodePath.join(ctx.dataRoot || ".", "runtime", "source-browser"),
        resolveSource: (id) => ext.favorite(id), resolveRepo: (id) => sources.get(id) });
      // Only the currently owned repository/source SQLite state can approve a
      // redirected POST. Client route bodies and provider redirects never
      // receive or create this constructor-level authority.
      const remote = createVerifiedSourceRemote({ remoteFactory, sourceBrowser, ext, sources });
      const marks = createChapterMarks({ db: ctx.db, now });
      const downloads = downloadsFactory({
        folder: local.defaultFolder,
        onComplete: (job) => {
          if (!runtimeActive || closed) return;
          const epoch = runtimeEpoch;
          return trackBackground((async () => {
            await local.scanAll(matchOptions);
            if (isActive(epoch) && job.workId) local.assignPath(job.folder, job.workId);
          })());
        },
      });
      async function workInfo(workId) {
        if (workId.startsWith("local-")) {
          const row = local.localTitle(workId);
          if (!row) throw Object.assign(new Error("This title isn't available"), { status: 404 });
          return { comic: localComic(row), mangadexId: null };
        }
        const id = anilistIdFrom(workId);
        const comic = (await details(id)).value;
        if (comic.hidden) throw Object.assign(new Error("This title isn't available"), { status: 404 });
        const listed = await units(id, comic).catch(() => null);
        return { comic, mangadexId: listed?.value?.mangadexId || null };
      }
      const sourceDeps = { ctx, sources, downloads, local, cached, images, workInfo, ext, remote, store,
        linked: createLinkedSources({ db: ctx.db, now }), availability, chapterCandidates, marks,
        extensionRepos: extensionRepoCache, filterExtensions };
      // Install the remaining generation triggers once chapter/mark/link
      // producers have created their SQLite tables. Core's direct sync SQL
      // then advances exact reader generations without a Core-owned edit.
      local.installExtendedProgressTriggers();
      // Entries chosen with LVL's old theme engines take the extension's path form.
      sourceDeps.linked.migrateLegacy(LEGACY_ENGINE_PATHS);
      // The extension runner: sources LVL has no engine for run their own extension.
      // It starts only when such a source is used, and stops with Comics.
      const runnerDir = nodePath.join(ctx.dataRoot || ".", "runtime", "ext-runner");
      sourceDeps.runnerDir = runnerDir;
      sourceDeps.runner = runnerFactory({ dataDir: runnerDir });
      // Comics on series and movie pages: drafts, where each comic was added, related titles.
      const videoComics = createVideoComics({ db: ctx.db, now, local, linked: sourceDeps.linked });
      sourceDeps.videoComics = videoComics;
      sourceDeps.readSignedImage = readSignedImage;
      // Settings › Comics › Import from Mihon or Tachiyomi.
      const mihonImport = createMihonImport({
        query: (text, variables) => { if (!anilist?.query) throw new Error("AniList is not available"); return anilist.query(text, variables); },
        db: ctx.db, store, snapshot: cardSnapshot, local, linked: sourceDeps.linked, ext, videoComics, now,
        showAdult: () => store.settings().showAdult,
        repositories: () => sources.list().filter((source) => source.kind === "mihon-repo").map((source) => source.config.url),
        extensions: async () => (await Promise.all(sources.enabled("mihon-repo").map(async (repo) => {
          try { return ((await extensionRepoCache.get(repo.config.url))?.extensions || []).map((item) => ({ ...item, repo: repo.id })); } catch { return []; }
        }))).flat(),
      });

      // ---- Tracking
      const tracking = createTracking({ db: ctx.db, now });
      // Starting to read moves a title from Planning (or not in the Library) to Reading.
      async function onProgress(workId) {
        if (String(workId).startsWith("local-")) {
          const row = local.localTitle(workId);
          // NOT_IN_LIBRARY: a comic read from sources that wasn't in the Library yet.
          if (row?.status === "PLANNING" || row?.status === NOT_IN_LIBRARY) local.setLocalStatus(workId, "CURRENT");
          return;
        }
        const id = anilistIdFrom(workId);
        if (!id) return;
        const entry = store.libraryGet(id);
        if (!entry) await ensureEntry(id, "CURRENT").catch(() => {});
        else if (entry.status === "PLANNING") store.librarySet(id, "CURRENT", entry.work);
      }
      sourceDeps.onProgress = onProgress;

      // Read positions belong to local/remote progress; this resolves only
      // the last reader that was actually opened. A removed favorite, missing
      // file, or changed link remains a recoverable saved target.
      async function resolveResume(workId, target) {
        const readerId = target.readerId.startsWith("ex-")
          ? ext.resolveChapterId(target.readerId) : target.readerId;
        const unavailable = (reason, sourceId = null) => ({
          ...target, status: "unavailable", sourceId, reason,
        });
        if (readerId.startsWith("f")) {
          const file = local.file(readerId);
          if (!file || file.work_id !== workId || file.error)
            return unavailable("The saved local chapter is unavailable. Check its folder or choose a source.", "local");
          return { ...target, status: "ready", sourceId: "local",
            chapter: file.chapter ?? null, volume: file.volume ?? null };
        }
        const stored = ext.chapter(readerId);
        if (!stored) return unavailable("The saved source chapter is no longer available. Choose a source.");
        const sourceId = stored.sourceId;
        if (!ext.favorite(sourceId) || !sourceDeps.linked.list(workId).some((link) =>
          link.kind === "ext" && link.sourceId === sourceId))
          return unavailable("The saved source is no longer linked or available. Choose a source.", sourceId);
        const described = await describeRemoteChapter(workId, readerId, sourceDeps).catch(() => null);
        if (!described || described.sourceId !== sourceId || !described.chapter)
          return unavailable("The saved chapter could not be verified on its source. Refresh or choose a source.", sourceId);
        return { ...target, readerId, status: "ready", sourceId, chapter: described.chapter,
          volume: described.volume ?? null };
      }

      // Settings › Comics › Enable Comics. Off: every route but the settings answers 409, and
      // the folder scans, comic downloads, the source browser and the extension runner stop.
      const comicsOn = () => store.settings().enabled;
      let uploadMaintenance = null;
      function startLocal() {
        if (closed || pausePending || (pauseReceipt && !pauseReceipt.drained))
          throw new Error("The previous Comics generation has not drained");
        if (uploadMaintenance) return;
        pausePromise = null;
        pauseReceipt = null;
        runtimeActive = true;
        runtimeEpoch++;
        local.start(matchOptions);
        uploadMaintenance = createUploadMaintenance(local.defaultFolder);
        void uploadMaintenance.start().catch(() => {});
      }
      function pause() {
        if (pausePromise) return pausePromise;
        runtimeActive = false;
        runtimeEpoch++;
        pausePending = true;
        const maintenance = uploadMaintenance;
        uploadMaintenance = null;
        const invoke = run => { try { return Promise.resolve(run()); } catch (error) { return Promise.reject(error); } };
        const routes = [...activeRoutes];
        const retireSources = () => [
          invoke(() => downloads.stop()),
          invoke(() => remote.stop?.()),
          invoke(() => sourceDeps.runner?.stop?.()),
        ];
        const tasks = [
          invoke(() => local.stop()),
          invoke(() => maintenance?.stop()),
          ...retireSources(),
          ...routes, ...inflight.values(), ...backgroundWork,
          ...(backfilling ? [backfilling] : []),
        ];
        // A route or stale-while-revalidate producer may continue after its
        // socket closes. Hold the old generation until these owners settle.
        pausePromise = Promise.allSettled(tasks).then(async results => {
          // A previously admitted route may have been awaiting a body or
          // provider before acquiring a source. Retire any such late owner
          // before exposing a replacement generation.
          const lateStops = routes.length ? await Promise.allSettled(retireSources()) : [];
          closeAllArchives();
          const unsuccessful = result => result.status === "rejected" || result.value?.drained === false;
          const failures = [...results, ...lateStops].filter(unsuccessful).length;
          // Retired cache/read operations may reject normally; only stop
          // hooks themselves are authoritative teardown receipts.
          const failedStops = [...results.slice(0, 5), ...lateStops].filter(unsuccessful).length;
          return { drained: failedStops === 0, failures: failedStops, settledFailures: failures };
        }).then(receipt => { pauseReceipt = receipt; return receipt; })
          .finally(() => { pausePending = false; });
        return pausePromise;
      }

      async function handle(req, res, url) {
        const path = url.pathname;
        if (path !== "/api/comics/settings" && (!runtimeActive || closed || !comicsOn())) {
          return ctx.json(res, 409, { error: "Comics is turned off. Turn it on in Settings › Comics.", code: "comics-off" }), true;
        }
        if (path === "/api/comics/import/mihon" || path === "/api/comics/import/mihon/apply") return (await mihonImport.handle(req, res, path, ctx), true);
        const resume = /^\/api\/comics\/work\/(anilist-[1-9]\d{0,9}|local-[0-9a-f]{12})\/resume$/.exec(path);
        if (resume) {
          if (req.method !== "GET" && req.method !== "POST") return ctx.methodNotAllowed(res, ["GET", "POST"]), true;
          if (req.method === "GET") {
            const target = local.resumeTarget(resume[1]);
            return ctx.json(res, 200, target ? await resolveResume(resume[1], target) : { status: "none" }), true;
          }
          let input;
          try { input = await ctx.readJsonBody(req, 4096); }
          catch { return ctx.json(res, 400, { error: "Invalid JSON body" }), true; }
          const readerId = String(input?.readerId || "");
          if (!/^(?:f[0-9a-f]{16}|ex-[0-9a-f]{20})$/.test(readerId))
            return ctx.json(res, 400, { error: "Invalid reader" }), true;
          const checked = await resolveResume(resume[1], { readerId, page: 0, pages: 0, finished: false });
          if (checked.status !== "ready")
            return ctx.json(res, 409, { error: checked.reason, target: checked }), true;
          local.recordResume(resume[1], checked.readerId);
          return ctx.json(res, 200, { saved: true }), true;
        }
        if (await handleLocalRoutes(req, res, url, { ctx, local, ensureEntry, rescan, onProgress, marks })) return true;
        if (await handleSourceRoutes(req, res, url, sourceDeps)) return true;
        const tracked = /^\/api\/comics\/work\/(anilist-[1-9]\d{0,9}|local-[0-9a-f]{12})\/(ratings|read)$/.exec(path);
        if (tracked) {
          if (tracked[2] === "read") return req.method === "GET" ? (ctx.json(res, 200, marks.summary(tracked[1])), true) : (ctx.methodNotAllowed(res, ["GET"]), true);
          if (req.method === "GET") return ctx.json(res, 200, tracking.ratings(tracked[1])), true;
          if (req.method !== "PUT") return ctx.methodNotAllowed(res, ["GET", "PUT"]), true;
          let body;
          try { body = await ctx.readJsonBody(req, 4096); } catch { return ctx.json(res, 400, { error: "Invalid JSON body" }), true; }
          try { return ctx.json(res, 200, tracking.rate(tracked[1], body?.volume ?? "", body?.score ?? null)), true; } catch (error) { return ctx.json(res, 400, { error: error.message }), true; }
        }
        if (path === "/api/comics/library/import") {
          if (req.method !== "POST") return ctx.methodNotAllowed(res, ["POST"]), true;
          let body;
          try { body = await ctx.readJsonBody(req, 8 * 1024 * 1024); } catch { return ctx.json(res, 400, { error: "Invalid JSON body" }), true; }
          const imported = importEntries(body?.lists);
          for (const item of imported) store.librarySet(item.anilistId, item.status, cardSnapshot(item.comic));
          return ctx.json(res, 200, { imported: imported.length }), true;
        }
        if (path === "/api/comics/updates") {
          if (req.method !== "GET") return ctx.methodNotAllowed(res, ["GET"]), true;
          const languages = String(url.searchParams.get("langs") || "en").split(",").filter((code) => /^[a-z]{2}(?:-[a-z0-9]{2,3})?$/.test(code)).slice(0, 4);
          try {
            // An explicit Android-only variant; the legacy Home shelf below is
            // deliberately unchanged, including its read/status filter/shape.
            if (url.searchParams.get("feed") === "timeline") {
              const pageText = url.searchParams.get("page") || "1";
              const limitText = url.searchParams.get("limit") || "24";
              if (!/^[1-9]\d{0,2}$/.test(pageText) || !/^[1-9]\d{0,1}$/.test(limitText)
                || Number(limitText) > 40 || Number(pageText) > 100)
                return ctx.json(res, 400, { error: "Invalid timeline page or limit" }), true;
              const page = Number(pageText), limit = Number(limitText);
              const entries = libraryEntries();
              const revisions = entries.slice(0, 120).map((entry) => [entry.id, entry.status,
                entry.updatedAt || 0, sourceDeps.linked.revision?.(entry.id) || 0]);
              const digest = crypto.createHash("sha256").update(JSON.stringify({ revisions,
                showAdult: store.settings().showAdult, languages })).digest("hex").slice(0, 24);
              const snapshot = await cached(`android-timeline:${digest}`,
                url.searchParams.get("refresh") === "1" ? 0 : 5 * 60_000, () => chapterTimeline({
                entries,
                // No work is started until the Android Updates tab asks for it.
                // A maximum of three lookups are active at a time; source lists
                // reuse the existing source-specific hourly cache.
                loadFor: async (entry) => {
                  const ownerRevision = sourceDeps.linked.revision?.(entry.id) ?? 0;
                  const links = sourceDeps.linked.list(entry.id).filter((link) => link.kind === "ext"
                    && Boolean(ext.favorite(link.sourceId))
                    && (store.settings().showAdult || !ext.favorite(link.sourceId)?.adult));
                  let sourceError = null;
                  if (links.length) {
                    try {
                      const link = links[0];
                      const chapters = await extChapterList(link, sourceDeps, entry.work.title);
                      // A source that was replaced/unlinked during the request
                      // cannot publish a stale chapter against its former work.
                      if (ownerRevision !== sourceDeps.linked.revision?.(entry.id)
                          || !ext.favorite(link.sourceId)) return { unsupported: true, chapters: [] };
                      const sorted = chapters.filter((chapter) => chapter?.id && !chapter.externalUrl)
                        .sort((a, b) => (releasedAtMillis(b.publishedAt) ?? -1) - (releasedAtMillis(a.publishedAt) ?? -1)
                          || Number(b.chapter ?? -1) - Number(a.chapter ?? -1)
                          || String(a.id).localeCompare(String(b.id)));
                      if (sorted.length) return { chapters: sorted.slice(0, 5).map((item) => ({
                        ...item, source: link.name || "",
                      })) };
                    } catch (error) { sourceError = error; }
                  }
                  if (!entry.anilistId) {
                    if (sourceError) throw sourceError;
                    return { unsupported: true, chapters: [] };
                  }
                  const comic = (await details(entry.anilistId)).value;
                  if (!comic || comic.hidden) return { unsupported: true, chapters: [] };
                  const indexed = (await units(entry.anilistId, comic)).value;
                  if (!indexed?.mangadexId) return { unsupported: true, chapters: [] };
                  const latest = (await cached(`md-latest:${indexed.mangadexId}|${languages.join(",")}`,
                    6 * HOUR, () => mangadexReader.latest(indexed.mangadexId, languages))).value;
                  return { chapters: latest.slice(0, 5).map((item) => ({ ...item, source: "MangaDex" })) };
                },
              }));
              const result = snapshot.value;
              const total = result.items.length;
              const from = (page - 1) * limit;
              // Snapshot cache is persisted across server restarts, but signed
              // source-cover URLs are per-process. Hydrate cards from the live
              // Library so cached releases never reuse an expired signature.
              const currentEntries = new Map(entries.map((entry) => [entry.id, entry]));
              const items = result.items.slice(from, from + limit)
                .flatMap((row) => currentEntries.has(row.entry.id)
                  ? [{ ...row, entry: currentEntries.get(row.entry.id) }] : []);
              return ctx.json(res, 200, { feed: "timeline", items,
                page, limit, total, snapshotAt: snapshot.fetchedAt,
                hasMore: from + limit < total, scanned: result.scanned,
                eligible: result.eligible, incomplete: result.incomplete,
                failures: result.failures, unsupported: result.unsupported, stale: snapshot.stale }), true;
            }
            const items = await newChapters({
              entries: store.library(), languages, readSummary: (workId) => marks.summary(workId),
              unitsFor: async (id) => { const comic = (await details(id)).value; return comic.hidden ? null : (await units(id, comic)).value; },
              fetchLatest: async (mangadexId, langs) => (await cached(`md-latest:${mangadexId}|${langs.join(",")}`, 6 * HOUR, () => mangadexReader.latest(mangadexId, langs))).value,
            });
            return ctx.json(res, 200, { items }), true;
          } catch (error) { return fail(res, error), true; }
        }
        if (path === "/api/comics/for-anime") {
          if (req.method !== "GET") return ctx.methodNotAllowed(res, ["GET"]), true;
          const anilistId = anilistIdFrom(url.searchParams.get("anilistId") || "");
          const title = String(url.searchParams.get("title") || "").trim().slice(0, 100);
          const year = Number.parseInt(url.searchParams.get("year"), 10) || null;
          if (!anilistId && !title) return ctx.json(res, 400, { error: "anilistId or title is required" }), true;
          try {
            const key = anilistId ? `for-anime:${anilistId}` : `for-anime:t:${title.toLowerCase()}|${year || ""}`;
            const result = await cached(key, COMICS_CACHE_MS.details, () => mangaForAnime(anilist, { anilistId, title, year }));
            ctx.json(res, 200, { ...result.value, stale: result.stale });
          } catch (error) { fail(res, error); }
          return true;
        }
        // Match a saved *source-only* comic for presentation. Unlike the
        // legacy /match route, this never transfers file/reader ownership or
        // creates a separate AniList Library entry.
        const sourceMatch = /^\/api\/comics\/work\/(local-[0-9a-f]{12})\/source-match$/.exec(path);
        if (sourceMatch) {
          if (req.method !== "PUT") return ctx.methodNotAllowed(res, ["PUT"]), true;
          const workId = sourceMatch[1];
          if (!videoComics.eligibleSourceMatch(workId))
            return ctx.json(res, 404, { error: "A saved source-only comic with an existing source is required" }), true;
          let body;
          try { body = await ctx.readJsonBody(req, 2048); }
          catch { return ctx.json(res, 400, { error: "Invalid JSON body" }), true; }
          const value = body?.anilistId;
          if (!body || typeof body !== "object" || Array.isArray(body)
            || !Object.hasOwn(body, "anilistId")
            || (value !== null && (typeof value !== "number" || !Number.isSafeInteger(value)
              || value < 1 || value > 9_999_999_999)))
            return ctx.json(res, 400, { error: "Choose a valid AniList ID or null" }), true;
          if (value !== null) {
            let catalog;
            try { catalog = (await details(value)).value; }
            catch (error) { return fail(res, error), true; }
            if (!catalog || catalog.hidden || catalog.anilistId !== value
              || (catalog.adult && !showAdult()) || !String(catalog.title || "").trim()
              || catalog.title === "Untitled")
              return ctx.json(res, 404, { error: "This AniList manga isn't available" }), true;
          }
          // Recheck after awaiting AniList; a scan or unlink may have changed
          // the owner. The store itself also guards the exact SQLite row.
          if (!videoComics.eligibleSourceMatch(workId))
            return ctx.json(res, 409, { error: "This source comic changed; reopen it" }), true;
          const saved = videoComics.matchSourceTitle(workId, value);
          return saved ? (ctx.json(res, 200, saved), true)
            : (ctx.json(res, 409, { error: "This source comic changed; reopen it" }), true);
        }
        // Explicit source-title presentation fallback after the user declines
        // an AniList match. Its request supplies no provider identity or URL:
        // the only candidates are this saved work's existing exact ext links.
        const sourceInfoRoute = /^\/api\/comics\/work\/(local-[0-9a-f]{12})\/source-info$/.exec(path);
        if (sourceInfoRoute) {
          if (req.method !== "PUT") return ctx.methodNotAllowed(res, ["PUT"]), true;
          const workId = sourceInfoRoute[1];
          if (!videoComics.eligibleSourceMatch(workId))
            return ctx.json(res, 404, { error: "A saved source-only comic and linked source are required" }), true;
          let body;
          try { body = await ctx.readJsonBody(req, 1024); }
          catch { return ctx.json(res, 400, { error: "Invalid source information request" }), true; }
          if (!body || typeof body !== "object" || Array.isArray(body)
            || Object.keys(body).length)
            return ctx.json(res, 400, { error: "Source information takes an empty object" }), true;
          const revision = sourceDeps.linked.revision?.(workId) ?? 0;
          const links = sourceDeps.linked.list(workId).filter((link) => link.kind === "ext");
          let selected = null;
          // No open-ended provider discovery. The signed repository index
          // must uniquely verify the already persisted source ID and path.
          // One invalid link does not disqualify another, separately linked
          // and verified source (still a strict bounded set of candidates).
          for (const link of links.slice(0, 8)) {
            try { selected = await verifiedLinkedSourceInfo(link, sourceDeps); }
            catch { selected = null; }
            if (selected) break;
          }
          if (!selected)
            return ctx.json(res, 409, { error: "No currently verified linked source can supply this title's information" }), true;
          if (!videoComics.eligibleSourceMatch(workId)
            || (sourceDeps.linked.revision?.(workId) ?? 0) !== revision)
            return ctx.json(res, 409, { error: "The source link changed; reopen the comic" }), true;
          // Recheck current signer, exact origin/path and adult policy after
          // the asynchronous repository read, before any local write.
          const linked = sourceDeps.linked.list(workId).find((link) => link.kind === "ext"
            && link.sourceId === selected.sourceId && link.mangaId === selected.mangaPath);
          let current = null;
          try { if (linked) current = await verifiedLinkedSourceInfo(linked, sourceDeps); } catch {}
          if (!current || current.proof !== selected.proof
            || (sourceDeps.linked.revision?.(workId) ?? 0) !== revision
            || !videoComics.eligibleSourceMatch(workId))
            return ctx.json(res, 409, { error: "The verified source changed; retry its information" }), true;
          const saved = videoComics.saveSourceInfo(workId, current);
          return saved ? (ctx.json(res, 200, saved), true)
            : (ctx.json(res, 409, { error: "The saved source comic changed; reopen it" }), true);
        }
        const localWork = /^\/api\/comics\/work\/(local-[0-9a-f]{12})(\/units)?$/.exec(path);
        if (localWork) {
          if (req.method !== "GET") return ctx.methodNotAllowed(res, ["GET"]), true;
          const row = local.localTitle(localWork[1]);
          if (!row) return ctx.json(res, 404, { error: "This title isn't available" }), true;
          if (localWork[2]) return ctx.json(res, 200, localUnits(row.id)), true;
          const files = local.files(row.id).length;
          const sourceOnly = videoComics.isSourceTitle(row.id) && !files;
          const library = sourceOnly ? (row.status === NOT_IN_LIBRARY ? null : sourceTitleEntry(row)) : localTitleEntry(row, files, localCover(row.id));
          let comic = localComic(row);
          if (sourceOnly && videoComics.eligibleSourceMatch(row.id)) {
            const matchedAnilistId = videoComics.matchedAnilistId(row.id);
            comic = { ...comic, matchedAnilistId };
            if (matchedAnilistId !== null) {
              // AniList enriches only presentation. Never replace the local
              // work ID, source cover/title, reader fields or saved status.
              // Missing/old metadata must not make this source comic unreadable.
              let matched = null;
              try { matched = (await details(matchedAnilistId)).value; } catch {}
              if (matched && !matched.hidden && matched.anilistId === matchedAnilistId
                && (!matched.adult || showAdult()) && videoComics.eligibleSourceMatch(row.id)
                && videoComics.matchedAnilistId(row.id) === matchedAnilistId) {
                comic = { ...comic, score: matched.score ?? null,
                  matchedTitle: matched.title || "", aliases: matched.aliases || [],
                  description: matched.description || "", synopsis: matched.description || "",
                  staff: matched.staff || [], genres: matched.genres || [],
                  format: matched.format || comic.format,
                  type: matched.format || "", catalogFormat: matched.format || "",
                  year: matched.year ?? null, country: matched.country || "",
                  popularity: matched.popularity ?? null, catalogStatus: matched.status || "",
                  volumes: matched.volumes ?? null, chapters: matched.chapters ?? null };
              }
              // An explicit unmatch or a new match during the awaited catalog
              // lookup supersedes this response's original local association.
              const currentMatch = videoComics.matchedAnilistId(row.id);
              if (currentMatch !== matchedAnilistId)
                comic = { ...localComic(local.localTitle(row.id) || row), matchedAnilistId: currentMatch };
            }
          }
          // An explicit source-information choice is local and independent of
          // AniList matching. Its receipt names the exact still-linked title;
          // only a current matching signed repository proof may decorate it.
          // Repository outages never make the original source work unreadable.
          const sourceReceipt = sourceOnly ? videoComics.sourceInfoReceipt(row.id) : null;
          if (sourceReceipt) {
            let verified = null;
            try { verified = await verifiedLinkedSourceInfo(sourceReceipt.link, sourceDeps); } catch {}
            const currentReceipt = videoComics.sourceInfoReceipt(row.id);
            if (currentReceipt?.proof === sourceReceipt.proof
              && currentReceipt.sourceId === sourceReceipt.sourceId
              && currentReceipt.mangaPath === sourceReceipt.mangaPath) {
              // The saved link's title/provider/language were known when the
              // user explicitly opted in. These local facts survive a source
              // outage; distinguish them from *current* signer verification.
              const linked = currentReceipt.link;
              const linkedTitle = String(linked.title || "").slice(0, 200) || comic.title;
              const provider = String(linked.name || "").slice(0, 120);
              const language = String(linked.lang || "").slice(0, 12);
              comic = { ...comic, sourceInfo: true, sourceInfoVerified: false,
                sourceInfoSourceId: currentReceipt.sourceId,
                sourceInfoProvider: provider, sourceInfoLanguage: language,
                sourceInfoTitle: linkedTitle,
                sourceInfoDetails: {
                  sourceId: currentReceipt.sourceId, provider, title: linkedTitle,
                  language, cover: comic.cover || "",
                } };
              if (verified?.proof === sourceReceipt.proof) {
                comic = { ...comic, sourceInfoVerified: true,
                  sourceInfoSourceId: verified.sourceId,
                  sourceInfoProvider: verified.sourceName,
                  sourceInfoLanguage: verified.language,
                  sourceInfoTitle: verified.linkedTitle || comic.title,
                  sourceInfoDetails: {
                    sourceId: verified.sourceId,
                    provider: verified.sourceName,
                    title: verified.linkedTitle || comic.title,
                    language: verified.language,
                    cover: comic.cover || "",
                  } };
              }
            }
          }
          return ctx.json(res, 200, { comic, library,
            ...(Object.hasOwn(comic, "matchedAnilistId") ? { matchedAnilistId: comic.matchedAnilistId } : {}),
            ...(comic.sourceInfo === true ? { sourceInfo: true } : {}) }), true;
        }
        // Comics on a series or movie page: video-comics.js.
        if (await handleVideoRoutes(req, res, url, { ctx, videoComics, workInfo })) return true;
        if (path === "/api/comics/home") {
          if (req.method !== "GET") return ctx.methodNotAllowed(res, ["GET"]), true;
          try {
            // "home2": the rows after New series, Top rated and Completed were added.
            const adult = showAdult();
            const result = await cached(`home2${adultTag()}`, COMICS_CACHE_MS.home, async () =>
              ({ sections: normalizeHome(await anilist.query(homeQuery(undefined, { adult }), { perPage: 20, pool: 50 }), { adult }) }));
            for (const section of result.value.sections || []) rememberCatalog(section.items);
            ctx.json(res, 200, { ...result.value, fetchedAt: result.fetchedAt, stale: result.stale });
          } catch (error) { fail(res, error); }
          return true;
        }
        // Home's comic browser: ?q=&type=&sort=&status=&genre=&year=&page= (adult titles only with the setting on).
        if (path === "/api/comics/browse") {
          if (req.method !== "GET") return ctx.methodNotAllowed(res, ["GET"]), true;
          const parsed = browseVariables(Object.fromEntries(url.searchParams));
          if (parsed.error) return ctx.json(res, 400, { error: parsed.error }), true;
          try {
            const adult = showAdult();
            const result = await cached(`browse:${parsed.key}${adultTag()}`, COMICS_CACHE_MS.search, async () => {
              const data = await anilist.query(browseQuery(parsed.variables, { adult }), parsed.variables);
              return { items: (data?.Page?.media || []).map((media) => normalizeComic(media, { adult })).filter(Boolean), hasNextPage: Boolean(data?.Page?.pageInfo?.hasNextPage) };
            });
            rememberCatalog(result.value.items);
            ctx.json(res, 200, { ...result.value, page: parsed.variables.page, stale: result.stale });
          } catch (error) { fail(res, error); }
          return true;
        }
        if (path === "/api/comics/search") {
          if (req.method !== "GET") return ctx.methodNotAllowed(res, ["GET"]), true;
          const q = String(url.searchParams.get("q") || "").trim().slice(0, 100);
          const genre = String(url.searchParams.get("genre") || "").trim().slice(0, 40);
          const page = Math.min(20, Math.max(1, Number.parseInt(url.searchParams.get("page"), 10) || 1));
          if (!q && !genre) return ctx.json(res, 400, { error: "Enter a title or choose a genre" }), true;
          try {
            // Omit absent GraphQL search/genre arguments; sending a null or
            // empty genre can turn a known popular title into zero results.
            const variables = { ...(q ? { q } : {}), ...(genre ? { genre } : {}),
              page, sort: q ? ["SEARCH_MATCH"] : ["POPULARITY_DESC"] };
            const adult = showAdult();
            // Version the key away from the old strict-format/null-genre cache.
            // A provider-verified empty result gets a short retry horizon.
            const result = await cached(`search2:${q.toLowerCase()}|${genre}|${page}${adultTag()}`,
              q && !genre ? 10 * 60_000 : COMICS_CACHE_MS.search, async () => {
              const data = await anilist.query(searchQuery({ adult, includeSearch: Boolean(q), includeGenre: Boolean(genre) }), variables);
              if (!Array.isArray(data?.Page?.media))
                throw new Error("AniList search returned an incomplete result");
              const items = data.Page.media.map((media) => normalizeComic(media, { adult })).filter(Boolean);
              const complete = typeof data.Page.pageInfo?.hasNextPage === "boolean";
              if (items.length || data.Page.media.length || !complete || data.Page.pageInfo.hasNextPage
                || !q || genre || page !== 1) return {
                items, hasNextPage: data.Page.pageInfo?.hasNextPage === true,
                ...(complete && (items.length || !data.Page.media.length) ? {} : { incomplete: true }),
              };
              // Only after a genuinely empty restricted result: an exact title
              // can be catalogued as another MANGA media format (e.g. a novel).
              // Use the existing AniList client, at most two query terms, and
              // require an actual title/alias match before showing anything.
              let incomplete = false;
              for (const term of catalogRetryTerms(q)) {
                const broad = await anilist.query(searchQuery({ adult, includeGenre: false, restrictFormats: false }),
                  { q: term, page: 1, sort: ["SEARCH_MATCH"] });
                if (!Array.isArray(broad?.Page?.media))
                  throw new Error("AniList title retry returned an incomplete result");
                const candidates = broad.Page.media.map((media) => normalizeComic(media, { adult }))
                  .filter((comic) => comic && exactCatalogTitle(comic, q));
                if (candidates.length) return { items: candidates, hasNextPage: false, exactTitleFallback: true };
                if (typeof broad.Page.pageInfo?.hasNextPage !== "boolean" || broad.Page.pageInfo.hasNextPage)
                  incomplete = true;
              }
              return { items: [], hasNextPage: false, ...(incomplete ? { incomplete: true } : {}) };
            });
            rememberCatalog(result.value.items);
            ctx.json(res, 200, { ...result.value, page, stale: result.stale });
          } catch (error) { fail(res, error); }
          return true;
        }
        // Settings › Comics choices: { showAdult, enabled }.
        if (path === "/api/comics/settings") {
          if (req.method === "GET") return ctx.json(res, 200, store.settings()), true;
          if (req.method !== "PUT") return ctx.methodNotAllowed(res, ["GET", "PUT"]), true;
          let input;
          try { input = await ctx.readJsonBody(req, 1024); } catch { return ctx.json(res, 400, { error: "Invalid JSON body" }), true; }
          for (const key of ["showAdult", "enabled"]) {
            if (Object.hasOwn(input || {}, key) && typeof input[key] !== "boolean") return ctx.json(res, 400, { error: `${key} must be true or false` }), true;
          }
          const wasOn = comicsOn();
          if (closed || (input?.enabled === true && (pausePending || (pauseReceipt && !pauseReceipt.drained))))
            return ctx.json(res, 409, { error: "Comics is still stopping. Retry shortly.", code: "comics-stopping" }), true;
          const saved = store.saveSettings(input || {});
          if (Object.hasOwn(input || {}, "showAdult")) catalogSnapshots.clear();
          if (wasOn && !saved.enabled) await drainFeatureWork([["comics:pause", pause()]], 1500);
          else if (!wasOn && saved.enabled) startLocal();
          return ctx.json(res, 200, saved), true;
        }
        // The URL accepts only a canonical AniList ID; titles come from our
        // AniList details cache and the MangaDex numeric crosswalk is mandatory.
        // The lookup is lazy: Home and browse never wait for cover probing.
        const artwork = /^\/api\/comics\/work\/anilist-([1-9]\d{0,9})\/artwork$/.exec(path);
        if (artwork) {
          if (req.method !== "GET") return ctx.methodNotAllowed(res, ["GET"]), true;
          if (!catalogArtwork) return ctx.json(res, 404, { error: "Catalog artwork is unavailable" }), true;
          const id = Number(artwork[1]);
          try {
            const image = await withinArtworkDeadline(deadline => trackBackground((async () => {
              const snapshot = catalogSnapshots.get(id);
              const comic = snapshot && Date.now() - snapshot.at < HOUR ? { ...snapshot, anilistId: id } : (await details(id)).value;
              if (!comic || comic.hidden || comic.anilistId !== id)
                throw Object.assign(new Error("This title isn't available"), { status: 404 });
              const candidate = await catalogArtwork.find(id, [comic.title, ...(comic.aliases || [])], { deadline });
              if (!candidate) throw Object.assign(new Error("No verified cover for this title"), { status: 404 });
              return catalogArtwork.image(candidate, { deadline });
            })()), artworkDeadlineMs, artworkTiming);
            res.writeHead(200, {
              "Content-Type": image.type, "Content-Length": image.buffer.length,
              "Cache-Control": "private, max-age=21600",
              "X-Content-Type-Options": "nosniff",
              "X-LVL-Cover-Width": String(image.width),
              "X-LVL-Cover-Height": String(image.height),
              "X-LVL-Cover-Source": "MangaDex",
            });
            res.end(image.buffer);
          } catch (error) { fail(res, error); }
          return true;
        }
        const cover = /^\/api\/comics\/work\/([^/]+)\/cover\/(\d{1,5}(?:\.\d{1,2})?)$/.exec(path);
        if (cover) {
          if (req.method !== "GET") return ctx.methodNotAllowed(res, ["GET"]), true;
          const id = anilistIdFrom(cover[1]);
          if (!id) return ctx.json(res, 400, { error: "Invalid comic id" }), true;
          try {
            const comic = (await details(id)).value;
            if (comic.hidden) return ctx.json(res, 404, { error: "This title isn't available" }), true;
            const { mangadexId, covers } = (await units(id, comic)).value;
            const file = covers?.[cover[2]];
            if (!mangadexId || !file) return ctx.json(res, 404, { error: "No cover" }), true;
            const image = await images.get(`cover:${mangadexId}:${file}`, () => mangadexReader.image(`https://uploads.mangadex.org/covers/${mangadexId}/${file}.256.jpg`));
            res.writeHead(200, { "Content-Type": image.type, "Content-Length": image.buffer.length, "Cache-Control": "private, max-age=604800", "X-Content-Type-Options": "nosniff" });
            res.end(image.buffer);
          } catch (error) { fail(res, error); }
          return true;
        }
        const work = /^\/api\/comics\/work\/([^/]+)(\/units)?$/.exec(path);
        if (work) {
          if (req.method !== "GET") return ctx.methodNotAllowed(res, ["GET"]), true;
          const id = anilistIdFrom(work[1]);
          if (!id) return ctx.json(res, 400, { error: "Invalid comic id" }), true;
          try {
            const comic = (await details(id)).value;
            if (comic.hidden) return ctx.json(res, 404, { error: "This title isn't available" }), true;
            if (!work[2]) {
              ctx.json(res, 200, { comic, library: store.libraryGet(id) });
              return true;
            }
            const result = await units(id, comic);
            const index = mergeIndex({ wikipedia: result.value.wikipedia, mangadex: result.value.mangadex, chaptersTotal: comic.chapters, volumesTotal: comic.volumes });
            const covers = result.value.covers || {};
            for (const group of index.volumes) if (group.volume && covers[group.volume]) group.cover = `/api/comics/work/anilist-${id}/cover/${encodeURIComponent(group.volume)}`;
            ctx.json(res, 200, { ...index, source: index.sources[0] || null, mangadexId: result.value.mangadexId || null, wikipediaPage: result.value.wikipedia?.page || null,
              partial: !index.complete, volumesTotal: comic.volumes, chaptersTotal: comic.chapters, stale: result.stale });
          } catch (error) { fail(res, error); }
          return true;
        }
        if (path === "/api/comics/library") {
          if (req.method !== "GET") return ctx.methodNotAllowed(res, ["GET"]), true;
          ctx.json(res, 200, { entries: libraryEntries(), statuses: COMIC_STATUSES });
          return true;
        }
        const entry = /^\/api\/comics\/library\/([^/]+)$/.exec(path);
        if (entry) {
          if (/^local-[0-9a-f]{12}$/.test(entry[1])) {
            // A comic read from sources keeps its sources and pages; it only leaves the Library.
            const sourceOnly = videoComics.isSourceTitle(entry[1]) && !local.files(entry[1]).length;
            if (req.method === "DELETE") return ctx.json(res, 200, { removed: sourceOnly ? local.setLocalStatus(entry[1], NOT_IN_LIBRARY) : local.removeLocal(entry[1]) }), true;
            if (req.method !== "PUT") return ctx.methodNotAllowed(res, ["PUT", "DELETE"]), true;
            let body;
            try { body = await ctx.readJsonBody(req, 4096); } catch { return ctx.json(res, 400, { error: "Invalid JSON body" }), true; }
            if (!COMIC_STATUSES.includes(String(body?.status))) return ctx.json(res, 400, { error: `Status must be one of ${COMIC_STATUSES.join(", ")}` }), true;
            if (!local.setLocalStatus(entry[1], body.status)) return ctx.json(res, 404, { error: "This title isn't available" }), true;
            const row = local.localTitle(entry[1]);
            if (sourceOnly) return ctx.json(res, 200, { entry: sourceTitleEntry(row, marks.summary(row.id).chapters || 0) }), true;
            const files = local.files(row.id).length;
            return ctx.json(res, 200, { entry: { ...localTitleEntry(row, files, localCover(row.id)), files } }), true;
          }
          const id = anilistIdFrom(entry[1]);
          if (!id) return ctx.json(res, 400, { error: "Invalid comic id" }), true;
          if (req.method === "DELETE") {
            ctx.json(res, 200, { removed: store.libraryRemove(id) });
            return true;
          }
          if (req.method !== "PUT") return ctx.methodNotAllowed(res, ["PUT", "DELETE"]), true;
          let body;
          try { body = await ctx.readJsonBody(req, 4096); } catch { return ctx.json(res, 400, { error: "Invalid JSON body" }), true; }
          const status = String(body?.status || "PLANNING");
          if (!COMIC_STATUSES.includes(status)) return ctx.json(res, 400, { error: `Status must be one of ${COMIC_STATUSES.join(", ")}` }), true;
          try {
            const comic = (await details(id)).value;
            if (comic.hidden) return ctx.json(res, 404, { error: "This title isn't available" }), true;
            ctx.json(res, 200, { entry: store.librarySet(id, status, cardSnapshot(comic)) });
          } catch (error) { fail(res, error); }
          return true;
        }
        return false;
      }

      return {
        async handle(req, res, url) {
          if (url.pathname === "/api/comics/settings") return handle(req, res, url);
          const task = handle(req, res, url);
          activeRoutes.add(task);
          try { return await task; }
          finally { activeRoutes.delete(task); }
        },
        start: () => { if (comicsOn()) startLocal(); },
        stop: () => { closed = true; return pause(); },
        local,
        rescan,
        get pendingScan() { return pendingScan; },
      };
    },
  };
}

export const comicsServerFeature = createComicsServerFeature();
