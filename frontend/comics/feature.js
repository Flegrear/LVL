// Comics, registered in frontend/features/registry.js. Desktop keeps Comics
// in Home's top bar, the main Library (Comics filter and "All"), Settings ›
// Comics and title pages. Android adds a separate /comics four-section destination
// that reuses the real saved Library and existing updates/provider/discovery APIs.
// A manga opens on its anime's title
// page with the Manga chip open, or on its own title page (/title?f=comics&item=…).
// /comic?id=…&read=<file>&page=<n> is the reader, over whichever page opened it.
import { toast } from "../ui/ui.js";
import { t } from "../ui/ui-i18n.js";
import { comicsApi, pageUrl } from "./comics-api.js";
import { COMICS_ES } from "./comics-i18n.js";
import { STATUS_LABELS, cachedEntries, comicCardMarkup, comicKey, libraryGroup, readerNameKey, readerNames, rememberEntry, renderComicsHome, renderComicsLibrary } from "./comics-render.js";
import { renderComicsSettings } from "./comics-settings.js";
import { checkComicsEnabled, comicsEnabled, leaveComicsTab } from "./comics-enabled.js";
import { openReader } from "../reader/reader.js";
import { createReaderProgressQueue, orderedReaderSourceChoices, readerChapterPosition } from "../reader/reader-core.js";
import { canReplayReaderProgress, createReaderProgressJournal, matchesReaderProgressReceipt, readerProgressChainProof, reconcileReaderProgressGeneration } from "../reader/progress-journal.js";
import { COMIC_SETTINGS_SECTIONS, COMIC_HOME_SECTIONS, COMIC_HOOKS, TITLE_SECTIONS } from "./comics-extensions.js";
import { sourceLanguages } from "./comics-sources.js";
import { annotateMissingSourceChapters, flattenIndex, mergeSourceChapters } from "./comics-chapters.js";
import { preloadChapterImages, requestChapterPreloadJson } from "./comics-chapter-preload.js";
import { knownAnimeCatalog, matchLibraryAnime, openComic as openComicTitle } from "./comics-links.js";
import { comicTitleSubject, comicTitles, loadComicTitle } from "./comics-title-subject.js";
import { joinedToVideo } from "../../shared/reading/franchise.js";

let renderId = 0;
let openedFrom = "home";
// What the reader needs about the comic: { id, comic, chaptersReady }.
const page = { id: null, data: null };
let reader = null;
let readerKey = "";
let readerPushed = false;
let readerRoute = null;
const readerProofs = new WeakMap();
let committingReader = null;
// The visible reader and the latest navigation intent have separate lifetimes:
// a rejected target must never invalidate the reader that was already open.
let readerGeneration = 0;
let navigationGeneration = 0;
const resumeRecords = new Map();
// Across consecutive mounted instances of the SAME work/chapter, progress
// requests must retain their causal order. Authorize each snapshot while the
// reader still owns the route; later asynchronous transport may only send that
// already-admitted snapshot, never infer a work from a title or new reader.
const progressWriters = new Map();
const progressGenerations = new Map();
const progressErrorAt = new Map();
const journalErrorAt = new Map();
const journal = () => createReaderProgressJournal({ storage: window.localStorage });
const warnJournal = (key, error) => {
  if (Date.now() - (journalErrorAt.get(key) || 0) <= 15_000) return;
  journalErrorAt.set(key, Date.now());
  toast(t("Reading progress couldn't be saved locally. Keep this page open until it syncs."));
  void error;
};
function noteProgressGeneration(workId, fileId, sourceId, contentWitness, generation,
  { receipt = null, sent = null, duplicate = false } = {}) {
  const key = `${workId}\n${fileId}`;
  const prior = progressGenerations.get(key);
  const next = reconcileReaderProgressGeneration(prior, { sourceId, contentWitness,
    generation, receipt, sent, duplicate });
  if (next) progressGenerations.set(key, next);
}
function progressQueueFor(workId, payload) {
  const key = `${workId}\n${payload.fileId}`;
  let queue = progressWriters.get(key);
  if (!queue) {
    queue = createReaderProgressQueue(async ({ workId: owner, payload: saved, keepalive: final,
      operationId: op, recovered = false }) => {
      const token = progressGenerations.get(key);
      if (!token || token.sourceId !== saved.sourceId || token.contentWitness !== saved.contentWitness)
        throw Error("Reader source or content generation is unknown; reopen before saving.");
      if (!recovered && journal().hasUncertainPredecessor(owner, saved.fileId, op))
        throw Error("An earlier reader operation has no verified acknowledgment; preserving both pending saves.");
      if (token.generation !== saved.expectedGeneration && !recovered) {
        // A new snapshot can inherit ONLY the immediately preceding accepted
        // operation for this exact source/content and original generation.
        // SQLite independently checks that predecessor and rejects any
        // intervening sync/import/local write; uncertain ops never rebase.
        const proof = readerProgressChainProof(saved, token);
        if (!proof)
          throw Error("Reader progress changed before dispatch; reopen to reconcile the pending save.");
        const updated = journal().rebaseUnsent(owner, saved.fileId, op, proof);
        if (!updated) throw Error("Reader operation is already sent or superseded; preserving its original receipt identity.");
        Object.assign(saved, updated);
      }
      // Persist 'dispatched' synchronously BEFORE network activity. A crash or
      // response loss can no longer cause the original digest to be rewritten.
      const dispatched = journal().markDispatched(owner, saved.fileId, op);
      if (!dispatched) throw Error("Reader operation was superseded; refusing unjournaled dispatch.");
      Object.assign(saved, dispatched);
      return comicsApi.saveProgress({ ...saved, progressVersion: saved.version, operationId: op,
        workId: owner, expectedGeneration: saved.expectedGeneration,
        ...(saved.sourceId === "local" ? { revision: saved.contentWitness } : { pageWitness: saved.contentWitness }),
      }, owner, { keepalive: final });
    }, {
      onAccepted: (receipt, sent) => {
        if (!matchesReaderProgressReceipt(receipt, sent)) return;
        noteProgressGeneration(sent.workId, sent.payload.fileId, sent.payload.sourceId,
          sent.payload.contentWitness, receipt.progressReceipt.generation,
          { receipt: receipt.progressReceipt, sent, duplicate: receipt.progressDuplicate === true });
        try { journal().acknowledge(sent.workId, sent.payload.fileId, sent.operationId); }
        catch (error) { warnJournal(key, error); }
      },
      onError: (error) => {
        const recent = progressErrorAt.get(key) || 0;
        if (Date.now() - recent > 8000 && readerRoute?.id === workId && readerRoute?.read === payload.fileId) {
          progressErrorAt.set(key, Date.now());
          toast(t("Reading progress couldn't be saved. Try again."));
        }
        void error;
      },
      onIdle: () => {
        if (progressWriters.get(key) === queue) progressWriters.delete(key);
      },
    });
    progressWriters.set(key, queue);
  }
  return queue;
}
function submitOwnedProgress(workId, payload, { keepalive = false, sourceId = "", revision = "" } = {}) {
  const key = `${workId}\n${payload.fileId}`;
  const contentWitness = sourceId === "local" ? revision : payload.pageWitness;
  const prior = progressGenerations.get(key);
  if (!prior || prior.sourceId !== sourceId || prior.contentWitness !== contentWitness) {
    const error = Error("Reader generation or source proof unavailable; reopen before saving");
    warnJournal(key, error);
    return Promise.reject(error);
  }
  let saved;
  try {
    saved = journal().record({ workId, fileId: payload.fileId, sourceId,
      revision, pageWitness: payload.pageWitness, page: payload.page, pages: payload.pages,
      finished: Boolean(payload.finished), chapter: payload.chapter ?? null,
      volume: payload.volume ?? null, expectedGeneration: prior.generation });
  } catch (error) {
    warnJournal(key, error);
    return Promise.reject(error);
  }
  return progressQueueFor(workId, payload).enqueue({ workId,
    payload: { ...payload, ...saved, contentWitness, sourceId },
    keepalive, operationId: saved.operationId });
}
function rememberMountedReader(route) {
  // Two rapid source changes may finish HTTP requests out of order. Serialize
  // only the small per-work session pointer; chapter pages still save normally.
  const previous = resumeRecords.get(route.id) || Promise.resolve();
  const saved = previous.catch(() => {}).then(() => comicsApi.recordResume(route.id, route.read));
  resumeRecords.set(route.id, saved);
  void saved.finally(() => {
    if (resumeRecords.get(route.id) === saved) resumeRecords.delete(route.id);
  }).catch(() => {});
  void saved.catch(() => {});
}
// reader.js calls saveSoon(true) synchronously inside close(). During an
// accepted handover reader already points to the *new* instance, so only the
// previous mounted instance may finish its last forced save in this window.
// Never grant this allowance to a detached/prepared/failed reader.
const finalProgressReaders = new WeakSet();
function closeMountedReader(instance) {
  if (!instance) return;
  finalProgressReaders.add(instance);
  try { instance.close({ keepUrl: true }); }
  finally { finalProgressReaders.delete(instance); }
}

export function parseComicQuery(search = "") {
  const params = new URLSearchParams(search);
  const id = comicKey(params.get("id") || "") || comicKey(Number(/^\d+$/.test(params.get("id") || "") ? params.get("id") : NaN));
  if (!id) return null;
  const read = /^(?:f[0-9a-f]{16}|ex-[0-9a-f]{20})$/.test(params.get("read") || "") ? params.get("read") : null;
  const tab = ["chapters", "details", "sources", "related"].includes(params.get("tab")) ? params.get("tab") : null;
  // page: null when the address has none (the reader then resumes the saved page).
  const page = /^\d{1,6}$/.test(params.get("page") || "") ? Math.min(100_000, Number(params.get("page"))) : null;
  return { id, read, page, back: params.get("back") === "1", tab };
}

export function resumeExpectation(search = "") {
  const params = new URLSearchParams(search);
  if (params.get("resume") !== "1") return null;
  const sourceId = params.get("source") || "";
  const rawChapter = params.get("chapter");
  const rawVolume = params.get("volume");
  const validNumber = (value) => /^\d{1,5}(?:\.\d{1,3})?$/.test(value || "");
  if (sourceId !== "local" && !/^-?\d{1,20}$/.test(sourceId) ||
      (sourceId !== "local" && !validNumber(rawChapter)) ||
      (rawChapter !== null && !validNumber(rawChapter)) ||
      (rawVolume !== null && rawVolume !== "" && !validNumber(rawVolume)))
    throw Error("The saved chapter's source or volume could not be verified.");
  return {
    ...(rawChapter === null ? {} : { chapter: rawChapter }),
    ...(rawVolume === null ? {} : { volume: rawVolume === "" ? null : rawVolume }),
    sourceId,
    resume: true,
  };
}

// at: the page to open (null resumes the saved page).
const comicUrl = (id, read, at = null) => `?id=${encodeURIComponent(id)}${read ? `&read=${read}${at === null || at === undefined ? "" : `&page=${Number(at) || 0}`}` : ""}`;

function openComic(ctx, id, options) {
  // Keep the dedicated Comics destination highlighted when a saved
  // Collection card, Discover result or Updates entry opens its title/reader.
  openedFrom = ctx.viewActive("library") ? "library" : ctx.viewActive("comics") ? "comics" : "home";
  // Desktop workspace cards open their own Comics title, not an associated
  // video. Android's Comics route, Home and Library keep the franchise navigation.
  if (openedFrom === "comics" && !document.documentElement.classList.contains("lvl-android")) {
    const key = comicKey(id);
    if (key) return ctx.openFeatureTitle({ feature: "comics", item: key, ...options });
    return;
  }
  return openComicTitle(ctx, id, options);
}

// The comic and its chapter index, for the reader.
function readerData(id, ctx) {
  if (page.id === id && page.data) return page.data;
  page.id = id;
  const loading = loadComicTitle(id, ctx).then(() => comicTitles.get(id));
  const availabilityReady = loading.then(async (known) => {
    try { return await comicsApi.availability(id, sourceLanguages(ctx.preferences?.() || {}, known?.comic || {})); }
    catch { return null; }
  });
  const chapterDisplayReady = loading.then(async (known) => {
    const items = flattenIndex(known?.index);
    const availability = await availabilityReady;
    return annotateMissingSourceChapters(mergeSourceChapters(items, availability?.chapters || []), availability);
  });
  page.data = {
    id,
    loaded: loading,
    availabilityReady,
    // The title page's list: the index plus chapters only the chosen sources have (0, 21.5).
    chapterDisplayReady,
    chaptersReady: chapterDisplayReady.then(list => list.filter(item => !item.inferredMissing)),
    get comic() { return comicTitles.get(id)?.comic || {}; },
  };
  return page.data;
}

// Use the exact provider chapter already verified by the reader endpoint.
// An extension's opaque IDs and cross-origin paths are not browser URLs.
export function readerSourceSite(favorite, path) {
  try {
    const base = new URL(favorite?.baseUrl);
    let address = String(path || "");
    if (address.startsWith("/~r/")) address = decodeURIComponent(address.slice(4));
    if (!/^https?:\/\//i.test(address) && !/^\/(?!\/)/.test(address)) return "";
    const url = new URL(address, base);
    if (!["https:", "http:"].includes(url.protocol) || url.origin !== base.origin || url.username || url.password) return "";
    return url.href;
  } catch { return ""; }
}

async function readerSourceAddress(availabilityReady, sourceId, readerId) {
  if (!sourceId || sourceId === "local") return "";
  const available = await availabilityReady;
  const units = (available?.units || []).filter(unit => unit.id === readerId && unit.sourceId === sourceId);
  const links = (available?.sources || []).filter(link => link.sourceId === sourceId && !link.error);
  if (units.length !== 1 || links.length !== 1) return "";
  const favorite = (await comicsApi.favorites()).favorites?.find(item => String(item.id) === sourceId);
  return readerSourceSite(favorite, units[0].path) || readerSourceSite(favorite, links[0].mangaId);
}

function closeReader() {
  ++navigationGeneration;
  ++readerGeneration;
  closeMountedReader(reader);
  reader = null;
  readerKey = "";
  readerRoute = null;
}

const readerIdValid = (value) => typeof value === "string" && /^(?:f[0-9a-f]{16}|ex-[0-9a-f]{20})$/.test(value);
const sameUnit = (a, b) => a !== null && a !== undefined && a !== "" && b !== null && b !== undefined && b !== "" && Number(a) === Number(b);
const isUnvolumed = (value) => value === null || value === undefined || value === "";
const sameVolume = (a, b) => isUnvolumed(a) || isUnvolumed(b)
  ? isUnvolumed(a) && isUnvolumed(b)
  : sameUnit(a, b) || String(a).trim() === String(b).trim();
// D's reader passes an exact volume for Next/Previous/sidebar. `undefined`
// from older callers means unknown and is only safe for one matching chapter
// number. `null` is an explicit unvolumed row, not an unknown volume.
function indexedReaderUnit(list, chapter, requestedVolume = undefined, { allowUnlisted = false } = {}) {
  const matches = list.filter((item) => sameUnit(item.chapter, chapter));
  if (!matches.length && allowUnlisted) return { chapter: String(chapter), volume: requestedVolume, ambiguous: false };
  const exact = requestedVolume === undefined ? matches
    : matches.filter((item) => sameVolume(item.volume, requestedVolume));
  if (exact.length !== 1) throw Error("This chapter needs an unambiguous volume selection.");
  return { chapter: String(exact[0].chapter), volume: exact[0].volume ?? null, ambiguous: matches.length > 1 };
}
const routeAt = (route) => comicUrl(route.id, route.read, route.page);
const routeIsCurrent = (route) => {
  const now = window.location.pathname === "/comic" ? parseComicQuery(window.location.search) : null;
  return Boolean(now && now.id === route.id && now.read === route.read);
};

// A remote source's returned chapter ID has no chapter/volume in /chapter's
// candidate payload. Ask the *actual reader* endpoint to prove its identity.
// Never open a file from another work, an empty archive, or a wrong volume.
export function verifyReaderInfo(route, info, target = null) {
  if (!readerIdValid(route.read) || info?.workId !== route.id || info.file?.id !== route.read || !(Number(info.pages) > 0))
    throw Error("The selected chapter could not be verified.");
  if (target?.sourceId && (route.read.startsWith("ex-")
    ? info.sourceId !== target.sourceId : target.sourceId !== "local"))
    throw Error("The saved chapter belongs to a different source.");
  if (target?.resume && target.volume !== undefined) {
    const actual = route.read.startsWith("ex-") ? info.volume : info.file?.volume;
    if (!sameVolume(actual, target.volume))
      throw Error("The saved source returned a different volume.");
  }
  if (target?.chapter === null || target?.chapter === undefined || target?.chapter === "") return;
  if (route.read.startsWith("ex-")) {
    if (!sameUnit(info.chapter, target.chapter)) throw Error("The selected source returned a different chapter.");
  } else {
    const file = info.file || {};
    const chapterHit = file.chapter !== null && file.chapter !== undefined && file.chapter !== ""
      && Number(target.chapter) >= Number(file.chapter)
      && Number(target.chapter) <= Number(file.chapterEnd || file.chapter);
    const volumeHit = (file.chapter === null || file.chapter === undefined || file.chapter === "")
      && target.volume && file.volume && Number(target.volume) >= Number(file.volume)
      && Number(target.volume) <= Number(file.volumeEnd || file.volume);
    if (!chapterHit && !volumeHit) throw Error("The selected file belongs to a different chapter.");
  }
  const remote = route.read.startsWith("ex-");
  const actualVolume = remote ? info.volume : info.file?.volume;
  const hasActualVolume = remote ? Object.hasOwn(info, "volume") && info.volume !== undefined
    : Object.hasOwn(info.file || {}, "volume") && info.file.volume !== undefined;
  const volumeRange = !remote && !isUnvolumed(actualVolume) && !isUnvolumed(target.volume)
    && Number(target.volume) >= Number(info.file.volume)
    && Number(target.volume) <= Number(info.file.volumeEnd ?? info.file.volume);
  // An unlabelled source is safe for a genuinely unique chapter number, but
  // not when two volumes contain that same number. Explicit contradictory
  // nonempty metadata must always be refused, even for a unique number.
  if (target.ambiguous && (!hasActualVolume || (!sameVolume(target.volume, actualVolume) && !volumeRange)))
    throw Error("This chapter needs an exact matching volume to open safely.");
  if (hasActualVolume && !isUnvolumed(actualVolume) && target.volume !== undefined
    && !sameVolume(target.volume, actualVolume) && !volumeRange)
    throw Error("The selected source returned a different volume.");
}

// Open into an unmounted host. openReader() itself appends a DOM tree and calls
// onPage during its first render, *before* its promise resolves. Keeping its
// callbacks gated means the old route/page/reader survives metadata and render
// failures, and no staging progress is persisted.
async function prepareReader(section, ctx, route, isAllowed, target = null, targetName = null, cascadeNotice = false, awaitFirstPage = false, awaitLastPage = false) {
  const data = readerData(route.id, ctx);
  await data.loaded;
  if (!isAllowed()) return null;
  const known = targetName || readerNames.get(readerNameKey(route.id, route.read)) || {};
  const info = await comicsApi.readerFile(route.read, {
    workId: route.id, name: known.label || "", describe: route.read.startsWith("ex-"),
  });
  if (!isAllowed()) return null;
  verifyReaderInfo(route, info, target);
  const verifiedSourceId = route.read.startsWith("ex-") ? info.sourceId : "local";
  const contentWitness = route.read.startsWith("ex-") ? info.pageWitness : info.file?.revision;
  noteProgressGeneration(route.id, route.read, verifiedSourceId, contentWitness, info.progressGeneration);
  const currentChapter = known.chapter ?? info.chapter ?? info.file?.chapter ?? null;
  // `null` provided by a selected row means unvolumed. Only an absent volume
  // may fall back to reader metadata; never erase a known exact row identity.
  const currentVolume = known.volume !== undefined ? known.volume
    : route.read.startsWith("ex-") ? info.volume : info.file?.volume;
  const chaptersReady = Promise.resolve(data.chaptersReady).then((list) => list || []);
  const langs = sourceLanguages(ctx.preferences?.() || {}, data.comic);
  const key = `${route.id}|${route.read}`;
  const stage = document.createElement("div");
  let mounted = false;
  let instance = null;
  let born = -1;
  // A crash may leave a newer unacknowledged page than the server returned
  // on this mount. Until the user explicitly navigates, do not let the
  // reader's automatic initial snapshot supersede that durable pending entry.
  let recoveredPending = null;
  let navigatedAfterMount = false;
  try { recoveredPending = journal().pending(route.id, route.read); }
  catch (error) { warnJournal(key, error); }
  const verifiedRecovery = canReplayReaderProgress(recoveredPending, {
    workId: route.id, fileId: route.read, sourceId: verifiedSourceId,
    contentWitness, pages: info.pages, generation: info.progressGeneration,
  });
  const replayPending = async () => {
    if (!verifiedRecovery || !owns()) return false;
    // Preserve/replay older uncertain operations before their newer, never
    // dispatched successors. Each pass rereads the durable journal and proves
    // the same mounted work/unit/source/content/page count anew.
    for (let attempt = 0; attempt < 128 && owns(); attempt++) {
      const latest = journal().pending(route.id, route.read);
      if (!latest) { recoveredPending = null; return true; }
      if (!canReplayReaderProgress(latest, { workId: route.id, fileId: route.read,
        sourceId: verifiedSourceId, contentWitness, pages: info.pages,
        generation: info.progressGeneration })) return false;
      await progressQueueFor(route.id, latest).enqueue({ workId: route.id,
        payload: { ...latest, contentWitness }, keepalive: false,
        operationId: latest.operationId, recovered: latest.dispatched !== false });
      if (journal().pending(route.id, route.read)?.operationId === latest.operationId) return false;
    }
    return false;
  };
  const initialPage = Number.isSafeInteger(route.page) ? route.page : Number(info.file?.progress?.page) || 0;
  const owns = () => mounted && reader === instance && readerGeneration === born
    && readerKey === key && routeIsCurrent(route) && ctx.viewActive?.("comic") !== false;
  // Warm the next chapters only after the new reader's route is committed.
  // Each candidate must prove the exact chapter AND linked provider identity.
  // Warmed images are retained by the server's quota-limited disk cache and
  // the browser's private HTTP cache, not by an unbounded JS blob collection.
  const preloadNextChapters = async ({ targets = [], count = 0, signal, isCurrent = () => true } = {}) => {
    const allowed = () => owns() && !signal?.aborted && isCurrent();
    if (!allowed() || !count) return;
    // A direct reader URL after app restart may lack a transient readerNames
    // entry. The actual reader endpoint is authoritative for this provider;
    // stale display labels or saved candidate names are never source proof.
    const sourceId = route.read.startsWith("ex-") ? (info.sourceId || "") : "local";
    if (route.read.startsWith("ex-") && !sourceId) return; // never infer a provider from a shared display name
    const list = await chaptersReady;
    if (!allowed()) return;
    const metadata = (id) => requestChapterPreloadJson(id.startsWith("f")
      ? `/api/reader/files/${encodeURIComponent(id)}`
      : `/api/reader/remote/${encodeURIComponent(id)}?${new URLSearchParams({ work: route.id, name: "", describe: "1" })}`,
    { signal });
    await preloadChapterImages({ targets: targets.slice(0, count), signal, isCurrent: allowed,
      resolve: async (next) => {
        if (!allowed()) return null;
        if (next.file) {
          if (!/^f[0-9a-f]{16}$/.test(next.file)) return null;
          const nextInfo = await metadata(next.file);
          if (!allowed()) return null;
          verifyReaderInfo({ id: route.id, read: next.file }, nextInfo, { sourceId: "local" });
          return { readerId: next.file, pages: Number(nextInfo.pages) || 0 };
        }
        if (next.chapter === undefined || next.chapter === null || !sourceId) return null;
        const at = readerChapterPosition(list, { chapter: next.chapter, volume: next.volume ?? null });
        if (at.index < 0) return null;
        const { candidates } = await requestChapterPreloadJson(
          `/api/comics/work/${encodeURIComponent(route.id)}/chapter?${new URLSearchParams({
            chapter: String(next.chapter), volume: next.volume ?? "", langs: langs.join(","),
          })}`, { signal }) || {};
        if (!allowed()) return null;
        const candidatesOnSource = (candidates || []).filter((candidate) =>
          readerIdValid(candidate.readerId) && candidate.sourceId === sourceId
          && candidate.kind === (route.read.startsWith("ex-") ? "ext" : "local"));
        for (const candidate of candidatesOnSource) {
          try {
            const nextInfo = await metadata(candidate.readerId);
            if (!allowed()) return null;
            verifyReaderInfo({ id: route.id, read: candidate.readerId }, nextInfo,
              { chapter: String(next.chapter), volume: next.volume ?? null,
                sourceId, ambiguous: list.filter((item) => sameUnit(item.chapter, next.chapter)).length > 1 });
            return { readerId: candidate.readerId, pages: Number(nextInfo.pages) || 0 };
          } catch { /* wrong-volume or unreadable candidate: never prefetch it */ }
        }
        return null;
      },
      fetchPage: (id, at, aborted) => {
        const timeout = AbortSignal.timeout(30_000);
        const combined = aborted && typeof AbortSignal.any === "function" ? AbortSignal.any([aborted, timeout]) : aborted || timeout;
        return fetch(pageUrl(id, at), { signal: combined, cache: "force-cache", headers: { Accept: "image/*" }, priority: "low" });
      },
    });
  };
  const next = async (nextId, at = null, unit = null, check = () => true, { cascadeNotice: automatic = false } = {}) => {
    const serial = ++navigationGeneration;
    const valid = () => owns() && navigationGeneration === serial && check();
    if (!readerIdValid(nextId) || nextId === route.read || !valid()) return false;
    return handoverReader(section, ctx, { id: route.id, read: nextId, page: at }, valid, unit, null, true, automatic);
  };
  try {
    instance = await openReader(stage, {
      fileId: route.read,
      // A saved/linked ordinal is stale when the provider reorders its pages.
      // The server remaps the actual saved image or conservatively starts at 0.
      page: info.pageRebased ? info.file?.progress?.page ?? 0 : route.page,
      comic: data.comic,
      chapter: currentChapter, volume: currentVolume, cascadeNotice,
      chapters: data.chapterDisplayReady || chaptersReady,
      sourceUnits: data.availabilityReady,
      source: known.source || info.source || (route.read.startsWith("f") ? t("Your file") : ""),
      sourceSite: readerSourceAddress(data.availabilityReady, verifiedSourceId, route.read).catch(() => ""),
      sources: currentChapter !== null || route.read.startsWith("ex-") ? async () => {
        if (!owns()) return [];
        const now = readerNames.get(readerNameKey(route.id, route.read)) || known;
        const chapter = now.chapter ?? currentChapter;
        if (chapter === null || chapter === undefined || chapter === "") return [];
        const list = await chaptersReady;
        if (!owns()) return [];
        let unit;
        try { unit = indexedReaderUnit(list, chapter, now.volume !== undefined ? now.volume : currentVolume, { allowUnlisted: true }); }
        catch { return []; } // No arbitrary sources for an ambiguous current unit.
        const result = await comicsApi.candidates(route.id, unit.chapter, unit.volume ?? "", langs);
        if (!owns()) return [];
        const candidates = Array.isArray(result?.candidates) ? result.candidates : [];
        return candidates.filter((item) => readerIdValid(item.readerId)).map((item) => ({ ...item, name: item.name || t("Your file") }));
      } : null,
      onSource: async (nextId, at) => {
        const serial = ++navigationGeneration;
        const valid = () => owns() && navigationGeneration === serial;
        try {
          const identity = readerNames.get(readerNameKey(route.id, route.read)) || known;
          const list = await chaptersReady;
          if (!valid()) return false;
          const chapter = identity.chapter ?? currentChapter;
          const volume = identity.volume !== undefined ? identity.volume : currentVolume;
          const unit = chapter !== null && chapter !== undefined && chapter !== ""
            ? indexedReaderUnit(list, chapter, volume, { allowUnlisted: true }) : null;
          if (!readerIdValid(nextId) || nextId === route.read) return false;
          return await handoverReader(section, ctx, { id: route.id, read: nextId, page: at }, valid, unit, null, true);
        } catch (error) { if (valid()) toast(error?.message || t("Cannot open the selected chapter.")); return false; }
      },
      onChapter: async (chapter, { volume = undefined, isCurrent, strictSource = false, startAtBeginning = false } = {}) => {
        const serial = ++navigationGeneration;
        const valid = () => owns() && navigationGeneration === serial && (typeof isCurrent !== "function" || isCurrent());
        const list = await chaptersReady;
        if (!valid()) return false;
        const unit = indexedReaderUnit(list, chapter, volume);
        const response = await comicsApi.candidates(route.id, unit.chapter, unit.volume ?? "", langs);
        if (!valid()) return false;
        if (!Array.isArray(response?.candidates)) throw Error("Chapter sources could not be loaded.");
        const kind = route.read.startsWith("ex-") ? "ext" : "local";
        const currentIdentity = readerNames.get(readerNameKey(route.id, route.read)) || known;
        // Automatic chapter continuation requires the currently opened unit's
        // authoritative source ID. A remembered/displayed name is not proof.
        const verifiedSourceId = kind === "ext" ? (info.sourceId || "") : "local";
        const currentSourceId = route.read.startsWith("ex-")
          ? (info.sourceId || currentIdentity.sourceId || "") : "local";
        const others = response.candidates.filter((entry) => readerIdValid(entry.readerId) && entry.readerId !== route.read
          && entry.kind === (entry.readerId.startsWith("ex-") ? "ext" : "local"));
        // A scroll-driven automatic chapter transition must never silently
        // switch to another provider. Manual Next keeps its fallback choices.
        const choices = orderedReaderSourceChoices(others, {
          kind, sourceId: strictSource ? verifiedSourceId : currentSourceId, strict: strictSource,
        });
        if (!choices.length) throw Error(t("No chosen source has this chapter yet."));
        let lastError = null;
        for (const choice of choices) {
          if (!valid()) return false;
          if (choice.kind === "ext" && !choice.sourceId) continue;
          const label = { label: `${data.comic?.title || ""} · ${t("Chapter {number}", { number: unit.chapter })}`, chapter: unit.chapter, volume: unit.volume, source: choice.name || "", sourceId: choice.sourceId || "" };
          try {
            // A candidate's default page=0 means "no explicit position";
            // the reader then resumes an unfinished saved chapter page.
            const at = startAtBeginning ? 0 : Number(choice.page) > 0 ? Number(choice.page) : null;
            const verifiedUnit = { ...unit, sourceId: choice.kind === "ext" ? choice.sourceId : "local" };
            const moved = await handoverReader(section, ctx, { id: route.id, read: choice.readerId, page: at }, valid, verifiedUnit, label, true, strictSource);
            if (moved || !valid()) return moved;
          } catch (error) { lastError = error; }
        }
        if (!valid()) return false;
        throw lastError || Error(t("No chosen source has this chapter yet."));
      },
      onCascadeBack: async (back, { isCurrent = () => true } = {}) => {
        // The retained previous tail is inert. Re-entering it must resolve the
        // exact old reader, work, provider, volume and page before it can own
        // progress again. Never substitute a candidate with a matching title.
        const serial = ++navigationGeneration;
        const valid = () => owns() && navigationGeneration === serial && isCurrent();
        if (!valid() || back?.workId !== route.id || !readerIdValid(back.fileId) ||
            back.fileId === route.read || !Number.isSafeInteger(back.page) ||
            back.page < 0 || back.page >= back.pages ||
            (back.fileId.startsWith("ex-") && !back.sourceId)) return false;
        const list = await chaptersReady;
        if (!valid()) return false;
        let target = { sourceId: back.fileId.startsWith("ex-") ? back.sourceId : "local" };
        if (back.chapter !== null && back.chapter !== undefined && back.chapter !== "") {
          const unit = indexedReaderUnit(list, back.chapter, back.volume ?? null,
            { allowUnlisted: !back.fileId.startsWith("ex-") });
          target = { ...unit, sourceId: target.sourceId };
        } else if (back.fileId.startsWith("ex-")) return false;
        if (!valid()) return false;
        return handoverReader(section, ctx, { id: route.id, read: back.fileId, page: back.page },
          valid, target, null, true, false, back);
      },
      onPreloadChapters: preloadNextChapters,
      api: {
        readerFile: async (fileId) => fileId === route.read ? info : comicsApi.readerFile(fileId, { workId: route.id }),
        // Only a current mounted reader saves normally. A superseded mounted
        // reader may save its exact final page *only during its own close()*.
        // Staging, failed routes, and late callbacks cannot write progress.
        saveProgress: (progress, { close = false } = {}) => mounted && progress?.fileId === route.read
          && (owns() || finalProgressReaders.has(instance))
          ? recoveredPending && !navigatedAfterMount
            ? Promise.resolve() // no blind overwrite of an unacknowledged crash snapshot
            : submitOwnedProgress(route.id, { ...progress, ...(route.read.startsWith("ex-") ? { pageWitness: info.pageWitness } : {}),
            chapter: readerNames.get(readerNameKey(route.id, progress.fileId))?.chapter ?? currentChapter,
            volume: readerNames.get(readerNameKey(route.id, progress.fileId))?.volume !== undefined
              ? readerNames.get(readerNameKey(route.id, progress.fileId)).volume : currentVolume ?? null },
            { keepalive: close, sourceId: route.read.startsWith("ex-") ? info.sourceId : "local",
              revision: info.file?.revision || "" })
          : Promise.resolve(),
        pageUrl,
      },
      onPage: (fileId, at, intent = {}) => {
        if (!owns() || fileId !== route.read) return;
        if (intent.explicitPageTurn === true && at !== initialPage) navigatedAfterMount = true;
        readerRoute.page = at;
        history.replaceState(history.state, "", `/comic${comicUrl(route.id, fileId, at)}`);
      },
      onOpenFile: (fileId, at = null, options = {}) => next(fileId, at, null, () => true, options),
      onClose: () => {
        if (!owns()) return;
        mounted = false;
        ++readerGeneration;
        ++navigationGeneration;
        reader = null;
        readerKey = "";
        readerRoute = null;
        void COMIC_HOOKS.readerClosed?.(route.id, ctx, data.comic);
        leaveReader(ctx, route);
      },
    });
    if (!isAllowed()) { instance?.close({ keepUrl: true }); return null; }
    if (awaitFirstPage && !(await instance.waitForFirstPage({ timeoutMs: 12000, isCurrent: isAllowed }))) {
      instance.close({ keepUrl: true });
      return null; // an unready head must never replace the readable old strip
    }
    if (awaitLastPage && !(await instance.waitForCascadeTail({ timeoutMs: 12000, isCurrent: isAllowed }))) {
      instance.close({ keepUrl: true });
      return null; // a following preview must not overtake the old last page
    }
    const root = stage.querySelector(".reader");
    if (!root) throw Error("The selected reader did not open.");
    readerProofs.set(instance, info);
    return { instance, root, key, route, replayPending, verifiedRecovery,
      recoveredPending: recoveredPending
      ? { page: recoveredPending.page, sourceId: recoveredPending.sourceId } : null,
      mounted: (generation) => { born = generation; mounted = true; } };
  } catch (error) {
    instance?.close({ keepUrl: true });
    // openReader owns teardown when initialization fails before returning an instance.
    // This is only a defensive discarded-stage DOM guard, not partial-handle
    // cleanup; a normal close above is for a fully returned instance only.
    stage.querySelector(".reader")?.remove();
    throw error;
  }
}

async function handoverReader(section, ctx, route, valid, unit = null, targetName = null, replaceUrl = false, cascadeNotice = false, reverseBridge = null) {
  const previous = reader;
  const previousKey = readerKey;
  const previousRoute = readerRoute ? { ...readerRoute } : null;
  const previousPage = { id: page.id, data: page.data };
  const previousGeneration = readerGeneration;
  const key = `${route.id}|${route.read}`;
  let prepared = null;
  let committed = false;
  try {
    prepared = await prepareReader(section, ctx, route, valid, unit, targetName, cascadeNotice,
      cascadeNotice || Boolean(reverseBridge), Boolean(reverseBridge));
    if (!prepared || !valid()) { prepared?.instance.close({ keepUrl: true }); return false; }
    section.append(prepared.root);
    reader = prepared.instance;
    readerKey = key;
    readerRoute = { ...route };
    const newGeneration = ++readerGeneration;
    try {
      if (replaceUrl) {
        committingReader = reader;
        try {
          const accepted = ctx.switchView("comic", { query: routeAt(route), historyMode: "replace" });
          if (accepted === false) throw Error("The selected chapter route was rejected.");
        } finally { committingReader = null; }
      }
      if (!routeIsCurrent(route)) throw Error("The selected reader route was not accepted.");
      if ((cascadeNotice || reverseBridge) && previous) {
        const oldRoot = [...section.querySelectorAll(".reader")].find(element => element !== prepared.root);
        if (oldRoot) prepared.instance.inheritCascadeChrome?.(oldRoot.classList.contains("is-chrome-hidden"));
      }
      if (cascadeNotice && previous) {
        const tail = previous.snapshotCascadeEdge?.("tail");
        if (!tail || !prepared.instance.attachCascadeBridge?.(tail, { side: "before" }))
          throw Error("The next chapter's scroll bridge is not ready.");
      } else if (reverseBridge && previous) {
        if (reverseBridge.fileId !== route.read || reverseBridge.workId !== route.id) throw Error("Invalid previous chapter bridge.");
        const head = previous.snapshotCascadeEdge?.("head");
        if (!head || !prepared.instance.attachCascadeBridge?.(head, { side: "after", point: reverseBridge }))
          throw Error("The previous chapter's scroll bridge is not ready.");
      }
    } catch (error) {
      reader = previous;
      readerKey = previousKey;
      readerRoute = previousRoute;
      readerGeneration = previousGeneration;
      prepared.instance.close({ keepUrl: true });
      if (previousRoute && !routeIsCurrent(previousRoute)) {
        try { ctx.switchView("comic", { query: routeAt(previousRoute), historyMode: "replace" }); } catch { /* retain original reader */ }
      }
      throw error;
    }
    // Do not allow the new reader to persist until its route is accepted;
    // its initial render already called onPage/saveSoon while unmounted.
    prepared.mounted(newGeneration);
    committed = true;
    if (prepared.recoveredPending)
      toast(t(prepared.verifiedRecovery
        ? `Page ${prepared.recoveredPending.page + 1} has a pending save; verifying the original operation.`
        : `Page ${prepared.recoveredPending.page + 1} is preserved but source, manifest or generation proof changed; reconcile before saving.`));
    if (prepared.verifiedRecovery)
      void prepared.replayPending().catch((error) => {
        if (reader === prepared.instance)
          toast(t(error?.message || "Pending page needs reconciliation; no newer server progress was overwritten."));
      });
    closeMountedReader(previous);
    if (cascadeNotice || reverseBridge) prepared.instance.activateCascadeChrome?.();
    rememberMountedReader(route);
    if (targetName) readerNames.set(readerNameKey(route.id, route.read), targetName);
    else if (!readerNames.get(readerNameKey(route.id, route.read))?.chapter && unit?.chapter)
      readerNames.set(readerNameKey(route.id, route.read), { chapter: String(unit.chapter), volume: unit.volume ?? null, source: "" });
    const pageNumber = Number(prepared.root.querySelector(".reader__slider")?.value);
    if (Number.isInteger(pageNumber) && pageNumber > 0) {
      readerRoute.page = pageNumber - 1;
      history.replaceState(history.state, "", `/comic${routeAt(readerRoute)}`);
    }
    prepared.root.focus({ preventScroll: true });
    prepared.instance.startPreloading?.();
    return true;
  } catch (error) {
    if (prepared && !committed) prepared.instance.close({ keepUrl: true });
    // A failed old request must NEVER roll back a newer Back/route intent.
    // Restore work metadata only when this request is still the current one.
    if (valid() && previous && previous === reader && previousRoute) {
      page.id = previousPage.id;
      page.data = previousPage.data;
      if (!routeIsCurrent(previousRoute)) {
        try { ctx.switchView("comic", { query: routeAt(previousRoute), historyMode: "replace" }); } catch { /* retain original reader */ }
      }
    }
    throw error;
  }
}

async function syncReader(section, ctx, route) {
  if (!route.read) return closeReader();
  const key = `${route.id}|${route.read}`;
  // Internal handovers synchronously activate their new route before mounting
  // its reader; only that exact internal activation may skip reconciliation.
  if (reader && reader === committingReader && readerKey === key) return true;
  // Reentrant activations supersede a previous pending attempt, even if its
  // target ID matches; the previous callback may now have been cancelled.
  const serial = ++navigationGeneration;
  const search = window.location.search;
  const valid = () => navigationGeneration === serial && routeIsCurrent(route)
    && window.location.search === search && ctx.viewActive?.("comic") !== false;
  const strictResume = new URLSearchParams(search).get("resume") === "1";
  try {
    const target = resumeExpectation(search);
    if (reader && readerKey === key) {
      // The mounted reader's exact verified metadata, not the URL's claims,
      // authorizes a same-file strict resume. Reject conflicting expectations.
      if (target) verifyReaderInfo(route, readerProofs.get(reader), target);
      if (route.page !== null && route.page !== readerRoute.page) {
        const actual = reader.goToPage(route.page);
        if (!Number.isSafeInteger(actual)) throw Error("The selected page could not be opened.");
        readerRoute.page = actual;
      }
      history.replaceState(history.state, "", `/comic${routeAt(readerRoute)}`);
      return true;
    }
    return await handoverReader(section, ctx, route, valid, target);
  } catch (error) {
    if (navigationGeneration !== serial) return false;
    if (reader && readerRoute && routeIsCurrent(readerRoute)) {
      if (valid()) history.replaceState(history.state, "", `/comic${routeAt(readerRoute)}`);
      toast(t(error?.message || "Cannot open the selected chapter."));
      return false;
    }
    if (!valid()) return false;
    if (reader) { toast(t(error?.message || "Cannot open the selected chapter.")); return false; }
    if (strictResume) {
      toast(t(`${error?.message || "The saved chapter is unavailable."} Choose a source from this comic to continue.`));
      leaveReader(ctx, route);
      return false;
    }
    // Explicit first-open links retain their historic source fallback. Failed
    // Next/Previous and other handovers NEVER call leaveReader or go Home.
    failedReaders.add(route.read);
    const opened = readerNames.get(readerNameKey(route.id, route.read)) || {};
    const other = opened.chapter ? await otherReader(route, opened, ctx).catch(() => null) : null;
    if (!valid()) return false;
    if (other && readerIdValid(other.readerId)) {
      toast(t("{source} couldn't open this chapter. Opening it from {other}.", { source: opened.source || t("This source"), other: other.name }));
      readerNames.set(readerNameKey(route.id, other.readerId), { ...opened, source: other.name });
      ctx.switchView("comic", { query: comicUrl(route.id, other.readerId, other.page ?? null), historyMode: "replace" });
      return false;
    }
    toast(t(error?.message || "Cannot open the selected chapter."));
    leaveReader(ctx, route);
    return false;
  }
}

// Readers that failed to open this session, so a fallback never goes back to one.
const failedReaders = new Set();
async function otherReader(route, opened, ctx) {
  const langs = sourceLanguages(ctx.preferences?.() || {}, page.data?.comic || {});
  const { candidates } = await comicsApi.candidates(route.id, opened.chapter, opened.volume || "", langs);
  return candidates.find((item) => item.readerId !== route.read && !failedReaders.has(item.readerId)) || null;
}

function leaveReader(ctx, route) {
  comicTitles.delete(route.id);
  page.id = null;
  if (readerPushed) { readerPushed = false; history.back(); }
  else void openComic(ctx, route.id, { historyMode: "replace" });
}

// One delegated listener for comic cards and controls anywhere in the app.
function installEvents(ctx) {
  void checkComicsEnabled(ctx);
  if (installEvents.done) return;
  installEvents.done = true;
  document.addEventListener("click", async (event) => {
    const opener = event.target.closest("[data-comics-open]");
    if (opener) return openComic(ctx, opener.dataset.comicsOpen);
    const control = event.target.closest("[data-comics-action]");
    if (control) {
      const action = control.dataset.comicsAction;
      // The Comics route (desktop and Android) has Discover; without that route,
      // the Home Comics tab keeps its own search/browse controls.
      if (action === "browse") {
        if (document.querySelector('.nav-btn[data-view="comics"]'))
          return ctx.switchView("comics", { query: "?tab=discover" });
        return document.querySelector("#home-tab-comics")?.click();
      }
      if (action === "retry") return ctx.switchView(ctx.viewActive("comic") ? "comic" : ctx.viewActive("library") ? "library" : "home", { historyMode: "replace" });
      return undefined;
    }
    const card = event.target.closest("[data-comic-id]");
    if (!card) return undefined;
    const id = card.dataset.comicId;
    if (event.target.closest("[data-ui-action]")?.dataset.uiAction !== "add" || !id.startsWith("anilist-")) return openComic(ctx, id);
    event.preventDefault();
    try {
      const { entry } = await comicsApi.setStatus(id, "PLANNING");
      rememberEntry(id, entry);
      card.outerHTML = comicCardMarkup(entry.work, ctx);
      ctx.refreshLibrary();
    } catch (error) {
      toast(error.message);
    }
    return undefined;
  });
}

// The desktop workspace and the Android route (phone shell) are registered separately. Share the one
// existing delegated Comics event handler; never install a competing listener.
export { installEvents as installComicsEvents };

export const comicsFeature = Object.freeze({
  id: "comics",
  styles: ["/frontend/comics/comics.css", "/frontend/reader/reader.css"],
  translations: { es: { ...COMICS_ES,
    Collection: "Colección", Updates: "Actualizaciones", Discover: "Descubrir",
    "Comics sections": "Secciones de cómics", Category: "Categoría",
    Uncategorized: "Sin categoría", "New category": "Nueva categoría",
    Create: "Crear", Rename: "Renombrar", Delete: "Eliminar",
    "Confirm delete": "Confirmar eliminación", Save: "Guardar",
    "Rename category": "Renombrar categoría", "Category for {title}": "Categoría de {title}",
    "Categories are stored on this device only.": "Las categorías se guardan solo en este dispositivo.",
    "Categories can't be changed on this device.": "No se pueden modificar categorías en este dispositivo.",
    "Couldn't save categories on this device.": "No se pudieron guardar las categorías en este dispositivo.",
    "Couldn't create a category on this device.": "No se pudo crear una categoría en este dispositivo.",
    "Choose a unique category name.": "Elegí un nombre único para la categoría.",
    "Deleting a category moves its comics to Uncategorized.": "Al eliminar una categoría, sus cómics pasan a Sin categoría.",
    "No comics in this group.": "No hay cómics en este grupo.", Other: "Otros",
    "Collection actions": "Acciones de colección",
    "Manage categories": "Administrar categorías", "Select all": "Seleccionar todo",
    "Remove from Collection": "Quitar de la colección", "selected": "seleccionados",
    "comics from your Comics Library? Local files are kept.": "cómics de tu biblioteca? Los archivos locales se conservan.",
    "The comic was not removed.": "El cómic no se quitó.",
    "Chapter updates": "Actualizaciones de capítulos",
  } },
  views: [{
    id: "comic", route: "/comic", label: "Comic", keepQuery: true, nav: false,
    navHighlight: () => openedFrom,
    mount(section, ctx) {
      installEvents(ctx);
      section.innerHTML = "<div class=\"comics-page\"></div>";
    },
    activate(section, ctx) {
      const route = parseComicQuery(window.location.search);
      if (!route || !comicsEnabled()) return void ctx.switchView("home", { historyMode: "replace" });
      // Comics open on title pages now; old /comic?id=… links land there.
      if (!route.read) return void openComic(ctx, route.id, { historyMode: "replace" });
      ++renderId;
      // Opened from a title page's chapters: closing the reader goes back there.
      if (route.back && !reader) readerPushed = true;
      void syncReader(section, ctx, route);
      COMIC_HOOKS.activate?.(ctx);
      return undefined;
    },
    deactivate() {
      closeReader();
      page.id = null;
      readerPushed = false;
    },
    onKey: (event) => Boolean(reader?.handleKey(event)),
  }],
  homeCategories: [{
    id: "comics", label: "Comics",
    render({ hero, rows }, ctx) {
      installEvents(ctx);
      if (!comicsEnabled()) {
        for (const target of [hero, rows]) if (target) target.innerHTML = "";
        return void leaveComicsTab("#view-home", "#home-tab-all");
      }
      const id = ++renderId;
      const home = document.querySelector("#view-home");
      void renderComicsHome({ hero, rows }, ctx, {
        isCurrent: () => id === renderId && home?.dataset.featureCategory === "comics" && home.classList.contains("is-active"),
        extraShelves: COMIC_HOME_SECTIONS.map((section) => () => section(ctx)),
      });
    },
  }],
  libraryFilters: [{
    id: "comics", label: "Comics",
    // "My lists" says Reading and Rereading here (core hook C0.8).
    statusLabels: { CURRENT: STATUS_LABELS.CURRENT, REPEATING: STATUS_LABELS.REPEATING },
    render(list, ctx, options = {}) {
      installEvents(ctx);
      if (!comicsEnabled()) {
        if (list) list.innerHTML = "";
        return void leaveComicsTab("#view-library", "#library-filter-all");
      }
      const id = ++renderId;
      const library = document.querySelector("#view-library");
      void renderComicsLibrary(list, ctx, { ...options, isCurrent: () => id === renderId && library?.dataset.featureFilter === "comics" });
    },
    // Counts for this filter's own list, which also has the manga shown on an anime's card in "All".
    statuses: (options, ctx) => (comicsEnabled() ? libraryGroup(options, ctx, () => ctx.refreshLibrary()).statuses : {}),
    // Synchronous, from the cached Library; the first call loads it and redraws.
    // A manga whose anime is in the Library shares that anime's card.
    allGroup(options, ctx) {
      if (!comicsEnabled()) { void checkComicsEnabled(ctx); return null; }
      installEvents(ctx);
      const ids = ctx.libraryTitleIds?.() || null;
      const group = libraryGroup(options, ctx, () => ctx.refreshLibrary(), { joined: (entry) => joinedToVideo(entry, ids, knownAnimeCatalog) });
      matchLibraryAnime(cachedEntries(), ctx);
      return group;
    },
  }],
  settingsTabs: [{
    id: "comics", label: "Comics",
    render: (panel, ctx) => renderComicsSettings(panel, ctx, { extraSections: COMIC_SETTINGS_SECTIONS.map((section) => (holder) => section(holder, ctx)) }),
  }],
  titleSections: TITLE_SECTIONS,
  titleSubjects: [comicTitleSubject],
});
