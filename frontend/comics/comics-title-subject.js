// A manga's own title page: /title?f=comics&item=anilist-…, for
// manga with no TV/web anime and for local titles. Core draws it like a video
// title (hero, "Chapters" heading, chips); the Manga block fills the chapters.
import { escapeHtml, toast } from "../ui/ui.js";
import { t } from "../ui/ui-i18n.js";
import { comicsApi, favoriteSourcePreviewTicket, validSourcePreviewTicket } from "./comics-api.js";
import { comicKey, formatLabel, libraryEntry, loadLibrary, refreshLibraryAfterWrite } from "./comics-render.js";
import { bindComicAbout, comicAboutMarkup, mangaBlocks, matchMarkup, resumeComicReading, resumeReaderQuery } from "./comics-manga.js";
import { chapterSortPreference, groupPreference, previewSourceChapterListMarkup, saveChapterSortPreference, saveGroupPreference } from "./comics-chapters.js";
import { pushScore } from "./comics-tracking.js";
import { mountMangaScore } from "./comics-score.js";
import { comicsEnabled } from "./comics-enabled.js";

let aboutFor = { id: "", comic: null };

const STATUS_TEXT = { RELEASING: "Releasing", FINISHED: "Finished", HIATUS: "On hiatus", CANCELLED: "Cancelled", NOT_YET_RELEASED: "Not yet released" };
// work id -> { state: "loading" | "ready" | "missing", comic, index, files, ratings }
export const comicTitles = new Map();
const COMIC_TITLE_LIMIT = 128;
const COMIC_TITLE_RETRY_MS = 60_000;

// Session-only source previews. Never populate comicTitles: that map is also
// used to enable saved-work chapters, reader actions and rating controls.
const sourcePreviews = new Map();
const PREVIEW_ID = /^local-[0-9a-f]{12}$/;
const WORK_ID = /^(?:anilist-[1-9]\d{0,9}|local-[0-9a-f]{12})$/;
const SOURCE_ID = /^-?\d{1,20}$/;
const sourcePath = (path) => typeof path === "string" && path.length <= 500
  && /^\/(?!\/)[^\s\\]*$/.test(path) && !/(^|\/)\.\.(\/|$)/.test(path);
const androidTitle = () => Boolean(globalThis.LvlAndroid)
  || /\bLVL-Android\//.test(globalThis.navigator?.userAgent || "")
  || Boolean(globalThis.document?.documentElement?.classList.contains("lvl-android"));
let activePreviewChapters = null;
const realMatchId = (value) => {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 && id <= 9999999999 ? id : null;
};
const matchedLocalSource = (comic) => comic?.local === true && comic?.sourceOnly === true
  && realMatchId(comic.matchedAnilistId) !== null;
const anilistComicScore = (comic) => {
  const eligible = !comic?.local || matchedLocalSource(comic);
  if (!eligible) return null;
  const score = Number(comic.score);
  return Number.isFinite(score) && score > 0 && score <= 10 ? score : null;
};

export function registerComicSourcePreview(input) {
  const id = String(input?.previewWorkId || "");
  const sourceId = String(input?.sourceId || "");
  const path = input?.path;
  if (!PREVIEW_ID.test(id) || !SOURCE_ID.test(sourceId) || !sourcePath(path)
    || !String(input?.title || "").trim() || comicTitles.has(id) || libraryEntry(id)) return "";
  const identity = JSON.stringify([sourceId, path]);
  if (sourcePreviews.has(id) && sourcePreviews.get(id).identity !== identity) return "";
  // Only an LVL-proxied, signed image is acceptable for a source preview.
  const cover = String(input.cover || "");
  const preview = sourcePreviews.get(id) || { pending: false, error: "" };
  Object.assign(preview, { identity, sourceId, path, title: String(input.title).slice(0, 500),
    cover: /^\/api\/comics\/ext\/image\?[^#\s]+$/.test(cover) ? cover : "",
    sourceName: String(input.sourceName || sourceId).slice(0, 200),
    favorite: input.favorite === true,
    // Opaque server-issued proof is scoped to this exact provider/path. The
    // ticket remains transient: it is never placed in saved-work state.
    previewTicket: validSourcePreviewTicket(input.previewTicket)
      ? input.previewTicket : favoriteSourcePreviewTicket(input) || preview.previewTicket || "" });
  sourcePreviews.delete(id);
  sourcePreviews.set(id, preview);
  while (sourcePreviews.size > 48) sourcePreviews.delete(sourcePreviews.keys().next().value);
  return id;
}

export function loadComicTitle(id, ctx) {
  const known = comicTitles.get(id);
  if (known) {
    comicTitles.delete(id);
    comicTitles.set(id, known);
    const ttl = known.comic?.status === "FINISHED" ? 60 * 60_000 : 10 * 60_000;
    if (known.pending) return known.pending;
    if (known.failedAt != null ? Date.now() - known.failedAt < COMIC_TITLE_RETRY_MS
      : Number.isFinite(known.fetchedAt) && Date.now() - known.fetchedAt < ttl)
      return Promise.resolve(known);
  } else if (comicTitles.size >= COMIC_TITLE_LIMIT) {
    const route = new URLSearchParams(globalThis.location?.search || "");
    const victim = [...comicTitles].find(([key, value]) =>
      !value.pending && key !== route.get("id") && key !== route.get("item"));
    if (!victim) return Promise.resolve(null);
    comicTitles.delete(victim[0]);
  }
  const entry = { state: "loading", comic: null, index: null, files: [], overall: null,
    ...known, failedAt: null };
  comicTitles.set(id, entry);
  entry.pending = Promise.allSettled([
    comicsApi.work(id),
    comicsApi.units(id),
    comicsApi.files(id),
    loadLibrary(),
    id.startsWith("anilist-") ? fetch(`/api/comics/work/${id}/ratings`).then((response) => (response.ok ? response.json() : null)) : null,
  ]).then(([workResult, indexResult, filesResult, _library, ratingsResult]) => {
    if (comicTitles.get(id) !== entry) return;
    const work = workResult.value;
    if (!work?.comic) {
      entry.failedAt = Date.now();
      entry.state = entry.comic ? "ready" : "missing";
      return;
    }
    const index = indexResult.value || entry.index;
    const files = Array.isArray(filesResult.value?.files) ? filesResult.value.files : entry.files;
    const ratings = ratingsResult.value;
    const fetched = work?.comic;
    let comic = fetched;
    if (fetched?.local && fetched?.sourceOnly) {
      // Preserve its ORIGINAL local title, file/source/read identity and work ID.
      // Read matching identity from GET /work (nested or envelope), and use
      // optional server-provided AniList display metadata only if available.
      const matchedAnilistId = realMatchId(fetched.matchedAnilistId ?? work?.matchedAnilistId);
      const display = fetched.matchedComic || work?.matchedComic || null;
      const suppliedScore = [fetched.score, fetched.matchedScore, work?.matchedScore, display?.score]
        .map(Number).find((score) => Number.isFinite(score) && score > 0 && score <= 10) ?? null;
      comic = { ...fetched, matchedAnilistId,
        // Server-verified source enrichment is presentation only. Never
        // manufacture this flag from the absence of an AniList match.
        sourceInfo: fetched.sourceInfo === true || work?.sourceInfo === true,
        ...(matchedAnilistId && !(Number(fetched.score) > 0 && Number(fetched.score) <= 10) && suppliedScore !== null
          ? { score: suppliedScore } : {}),
        ...(matchedAnilistId && !fetched.matchedTitle && typeof (work?.matchedTitle || display?.title) === "string"
          ? { matchedTitle: work?.matchedTitle || display.title } : {}) };
    }
    const partial = !indexResult.value || !Array.isArray(filesResult.value?.files);
    Object.assign(entry, { state: "ready", comic, index, files,
      overall: ratingsResult.status === "fulfilled" ? Number(ratings?.overall) || null : entry.overall,
      fetchedAt: Date.now(), failedAt: partial ? Date.now() : null, partial });
    if (matchedLocalSource(comic) && (anilistComicScore(comic) === null || !comic.matchedTitle)) {
      const matchedId = comic.matchedAnilistId;
      // Optional local GET metadata may omit AniList's title/rating. Fetch
      // the public catalog work read-only for display ONLY, never adopt its
      // ID, file list, sources, Library state, or remote score-write target.
      void comicsApi.work(`anilist-${matchedId}`).then((data) => {
        if (comicTitles.get(id) !== entry || entry.comic?.matchedAnilistId !== matchedId) return;
        const remote = data?.comic;
        if (!remote || Number(remote.anilistId) !== matchedId) return;
        const remoteScore = Number(remote.score);
        const next = { ...entry.comic };
        let changed = false;
        if (anilistComicScore(next) === null && Number.isFinite(remoteScore) && remoteScore > 0 && remoteScore <= 10) {
          next.score = remoteScore;
          changed = true;
        }
        if (!next.matchedTitle && typeof remote.title === "string" && remote.title.trim()) {
          next.matchedTitle = remote.title;
          changed = true;
        }
        if (changed) {
          entry.comic = next;
          const route = new URLSearchParams(globalThis.location?.search || "");
          if (route.get("f") === "comics" && route.get("item") === id) {
            const matchSlot = globalThis.document?.querySelector("#title-hero [data-comic-header-match]");
            if (matchSlot) matchSlot.dataset.matchWork = "";
          }
          ctx.refreshTitlePage?.();
        }
      }).catch(() => { /* local match remains valid while catalog is unavailable */ });
    }
  }).catch(() => {
    if (comicTitles.get(id) !== entry) return;
    entry.failedAt = Date.now();
    entry.state = entry.comic ? "ready" : "missing";
  }).finally(() => {
    entry.pending = null;
    if (comicTitles.get(id) === entry) ctx.refreshTitlePage?.();
  });
  return entry.pending;
}

// Title artwork comes from AniList (https) or LVL's own signed/archived
// images. Never let an imported source URL become executable image markup.
// An archive cover is a useful recovery path if a remote URL expires, with
// the existing image-fallback handler handling the failed request once.
function comicCoverUrl(value) {
  const url = String(value || "").trim();
  if (/^https:\/\/[^\s/?#@]+(?:[/?#][^\s]*)?$/i.test(url)) return url;
  if (/^\/api\/reader\/files\/f[0-9a-f]{16}\/pages\/0$/.test(url)) return url;
  if (/^\/api\/comics\/ext\/image\?[^#\s]+$/.test(url)) return url;
  return "";
}

export function describeComic(comic, { index = null, inLibrary = false, files = [] } = {}) {
  const chapters = index?.chapterCount || comic.chapters || 0;
  const volumes = (index?.volumes || []).filter((group) => group.volume).length || comic.volumes || 0;
  const credits = (comic.staff || []).filter((person) => /^(?:story|art|story & art|original (?:story|creator))\b/i.test(person.role || ""))
    .map((person) => person.name).filter(Boolean).slice(0, 2);
  const archive = files.find((file) => /^f[0-9a-f]{16}$/.test(String(file?.id || "")) && !file.error);
  const archiveCover = archive ? `/api/reader/files/${archive.id}/pages/0` : "";
  const remoteCover = comicCoverUrl(comic.cover);
  const poster = remoteCover || archiveCover;
  return {
    comicsHero: true,
    kind: t(formatLabel(comic)),
    name: comic.title,
    subtitle: comic.aliases?.[0] && comic.aliases[0] !== comic.title ? comic.aliases[0] : "",
    poster,
    posterFallback: poster && poster !== archiveCover ? archiveCover : "",
    backdrop: comic.banner || comic.cover || "",
    description: String(comic.description || "").split(/\n{2,}/).filter(Boolean).join(" "),
    genres: (comic.genres || []).slice(0, 6).map((genre) => t(genre)),
    facts: [credits.join(", "), STATUS_TEXT[comic.status] ? t(STATUS_TEXT[comic.status]) : "",
      // "Comic" is a redundant generic type under the Android source title.
      // Keep the genuine format on desktop and on other title types.
      androidTitle() && comic.local && comic.sourceOnly ? "" : t(formatLabel(comic)),
      comic.year ? String(comic.year) : "",
      comic.sourceInfo === true ? comic.sourceInfoProvider : "",
      chapters ? t("{count} chapters", { count: chapters }) : volumes ? t("{count} volumes", { count: volumes }) : ""].filter(Boolean),
    scores: anilistComicScore(comic) !== null ? [{ provider: "AniList", value: anilistComicScore(comic) }] : [],
    actions: [{ label: t("Resume"), icon: "play", attrs: { "data-comic-continue": comicKey(comic.local ? comic.id : comic) }, i18n: false }],
    inLibrary,
  };
}

// A source preview is not a saved work: its chapter list comes only from the
// ticket-bound, read-only provider endpoint. Keep the whole list of real rows
// separate from mangaBlocks, saved chapter marks, and reader/progress actions.
function mountSourcePreviewChapters(parts, id, preview) {
  const section = parts.main?.querySelector(".title-feature-section");
  if (!section) return;
  if (activePreviewChapters?.id === id && activePreviewChapters.preview === preview
    && activePreviewChapters.ticket === preview.previewTicket && section.contains(activePreviewChapters.host)) return;
  activePreviewChapters?.cancel();
  const host = section.ownerDocument.createElement("section");
  host.className = "comic-preview-chapters-panel";
  host.dataset.comicPreviewChapters = id;
  section.replaceChildren(host);
  const route = window.location.pathname + window.location.search;
  let controller = null;
  let serial = 0;
  const current = () => sourcePreviews.get(id) === preview && !libraryEntry(id)
    && !comicTitles.has(id) && parts.main.contains(host) && host.isConnected
    && window.location.pathname + window.location.search === route
    && new URLSearchParams(window.location.search).get("item") === id
    && new URLSearchParams(window.location.search).get("f") === "comics";
  const cancel = () => { ++serial; controller?.abort(); };
  const status = (message, { retry = false, error = false } = {}) => {
    if (!current()) return;
    host.innerHTML = `<p class="comic-preview-chapters-status${error ? " is-error" : ""}" role="${error ? "alert" : "status"}">`
      + escapeHtml(message) + "</p>"
      + (retry ? `<button type="button" class="ui-btn ui-btn--secondary ui-btn--sm" data-comic-preview-retry>${escapeHtml(t("Try again"))}</button>` : "");
  };
  const load = async () => {
    cancel();
    if (!current()) return;
    if (!preview.previewTicket) {
      status(t("This source did not supply a verified chapter preview. Open the title again from Sources after refreshing its catalog."));
      return;
    }
    controller = new AbortController();
    const request = serial;
    status(t("Loading chapters from this source…"));
    try {
      const reply = await comicsApi.previewSourceChapters({
        sourceId: preview.sourceId, path: preview.path, previewTicket: preview.previewTicket,
      }, { signal: controller.signal });
      if (!current() || serial !== request) return;
      const chapters = Array.isArray(reply?.chapters) ? reply.chapters : [];
      if (reply?.status === "ok") {
        if (!chapters.length) return status(t("This source has no published chapters for this title."));
        host.innerHTML = `<p class="comic-preview-chapters-status" role="status">${escapeHtml(t("{count} chapters from {source}", {
          count: chapters.length, source: String(reply.source?.name || preview.sourceName),
        }))}</p>` + previewSourceChapterListMarkup(chapters);
      } else if (reply?.status === "pending") {
        status(String(reply.error || t("This source is preparing its chapter list. Try again.")), { retry: true });
      } else if (reply?.status === "blocked") {
        status(String(reply.error || t("The source needs a site check in Comics › Sources before its chapters can be shown.")),
          { retry: true });
      } else if (reply?.status === "unsupported" || reply?.status === "licensed") {
        status(String(reply.error || t("This source cannot provide a chapter preview.")), { error: true });
      } else {
        status(String(reply?.error || t("This source couldn't load its chapters.")), { retry: true, error: true });
      }
    } catch (error) {
      if (current() && serial === request && !controller.signal.aborted) {
        const invalidTicket = [403, 404, 409].includes(error?.status);
        status(invalidTicket
          ? t("This chapter preview is no longer valid. Search or browse this source again.")
          : String(error?.message || t("Couldn't load chapters.")), { retry: !invalidTicket, error: true });
      }
    }
  };
  host.addEventListener("click", (event) => {
    if (current() && event.target.closest("[data-comic-preview-retry]")) void load();
  });
  activePreviewChapters = { id, preview, ticket: preview.previewTicket, host, cancel };
  void load();
}

export const comicTitleSubject = {
  id: "comics",
  describe(item, ctx) {
    const id = comicKey(item);
    if (!id || !comicsEnabled()) return { missing: true };
    const preview = sourcePreviews.get(id);
    if (preview && !comicTitles.has(id) && !libraryEntry(id)) {
      const guidance = preview.favorite
        ? t("This title is not saved to your Collection.")
        : t("Favorite this source in Comics Sources first to add this title to your Collection.");
      return { comicsHero: true, kind: androidTitle() ? t("Source title") : t("Source preview"), name: preview.title,
        poster: preview.cover, backdrop: preview.cover, posterFallback: "",
        description: androidTitle() ? "" : preview.favorite ? t("Preview from") + " " + preview.sourceName : guidance,
        facts: [preview.sourceName, t("Not in your Collection")],
        scores: [], actions: preview.favorite ? [{
          label: preview.pending ? t("Adding…") : t("Add"),
          icon: "plus", i18n: false,
          attrs: { "data-comic-source-add": id, "aria-disabled": String(preview.pending) }
        }] : [], inLibrary: false,
        aboutHtml: androidTitle() ? "" : '<section class="comic-block"><h3>' + escapeHtml(t("Source preview"))
          + '</h3><p>' + escapeHtml(guidance)
          + '</p><p>' + escapeHtml(preview.sourceName) + '</p>'
          + '<p data-comic-source-add-status role="' + (preview.error ? "alert" : "status")
          + '" aria-live="polite">' + escapeHtml(preview.error || (preview.pending ? t("Adding…") : "")) + '</p></section>' };
    }
    void loadComicTitle(id, ctx);
    const known = comicTitles.get(id);
    if (!known) return null;
    if (known.state === "loading") return null;
    if (known.state === "missing" || !known.comic) return { missing: true };
    return { ...describeComic(known.comic, { index: known.index, files: known.files,
      inLibrary: Boolean(libraryEntry(id)) || known.comic.local }),
      aboutHtml: androidTitle() ? "" : comicAboutMarkup(known.comic, known.files, known.index, { includeMatch: false }) };
  },
  // The hero's floating Resume control and LVL score. Library status now
  // belongs beside the Chapters / Sources tabs in the Manga section.
  mount(parts, item, ctx) {
    const id = comicKey(item);
    if (sourcePreviews.has(id) && !comicTitles.has(id) && !libraryEntry(id)) {
      {
        const preview = sourcePreviews.get(id);
        mountSourcePreviewChapters(parts, id, preview);
        // Matching and ratings persist against real saved work IDs only.
        // Explain the explicit save boundary instead of writing a fake match.
        const identity = parts.hero?.querySelector(".comic-detail-hero__identity");
        if (identity) {
          let slot = parts.hero.querySelector("[data-comic-header-match]");
          if (!slot) {
            slot = identity.ownerDocument.createElement("div");
            slot.className = "comic-detail-hero__match";
            slot.dataset.comicHeaderMatch = "true";
            identity.after(slot);
          }
          slot.innerHTML = '<p class="comic-match__gate" role="status">'
            + escapeHtml(t(preview.favorite
              ? "Choose Add to save this title before matching it to AniList or rating it."
              : "Favorite this source in Comics › Sources, then Add the title before matching or rating it."))
            + "</p>";
        }
      }
      if (!parts.hero || parts.hero.dataset.comicSourceAddBound) return;
      parts.hero.dataset.comicSourceAddBound = "1";
      parts.hero.addEventListener("click", (event) => {
        const button = event.target.closest("[data-comic-source-add]");
        if (!button || !parts.hero.contains(button)) return;
        const previewId = button.dataset.comicSourceAdd;
        const entry = sourcePreviews.get(previewId);
        if (!entry?.favorite || entry.pending || comicTitles.has(previewId) || libraryEntry(previewId)) return;
        const startRoute = window.location.pathname + window.location.search;
        const routeCurrent = () => button.isConnected && parts.hero.contains(button)
          && window.location.pathname + window.location.search === startRoute
          && new URLSearchParams(window.location.search).get("item") === previewId
          && new URLSearchParams(window.location.search).get("f") === "comics";
        if (!routeCurrent()) return;
        // Only this explicit detail-page gesture may persist a source title.
        if (activePreviewChapters?.id === previewId) activePreviewChapters.cancel();
        entry.pending = true;
        entry.error = "";
        const actionButtons = () => [...parts.hero.querySelectorAll("[data-comic-source-add]")]
          .filter((action) => action.dataset.comicSourceAdd === previewId);
        for (const action of actionButtons()) {
          action.disabled = true;
          action.setAttribute("aria-busy", "true");
          action.textContent = t("Adding…");
        }
        const showStatus = (message, error = false) => {
          if (!routeCurrent()) return;
          const status = parts.about?.querySelector("[data-comic-source-add-status]");
          if (status) { status.textContent = message; status.setAttribute("role", error ? "alert" : "status"); }
          // Feedback belongs beside the action as well as in About: About
          // can be below the fold on a narrow Android screen.
          const actions = button.closest(".comic-detail-hero__resume, .title-hero__actions");
          if (actions) {
            let feedback = actions.querySelector("[data-comic-source-action-feedback]");
            if (!feedback) {
              feedback = actions.ownerDocument.createElement("p");
              feedback.dataset.comicSourceActionFeedback = "true";
              feedback.style.cssText = "flex-basis:100%;margin:6px 0 0;font-size:.82rem;line-height:1.4;overflow-wrap:anywhere";
              actions.append(feedback);
            }
            feedback.textContent = message;
            feedback.setAttribute("role", error ? "alert" : "status");
            feedback.setAttribute("aria-live", error ? "assertive" : "polite");
          }
        };
        showStatus(t("Adding…"));
        void (async () => {
          try {
            const response = await comicsApi.providerAdd({
              sourceId: entry.sourceId, path: entry.path, title: entry.title, cover: entry.cover
            });
            const workId = String(response?.workId || "");
            if (!WORK_ID.test(workId)) throw new Error(t("The source did not return a library title."));
            // A real saved work always wins over the transient preview, even
            // when the backend assigns exactly the same canonical local ID.
            sourcePreviews.delete(previewId);
            if (activePreviewChapters?.id === previewId) activePreviewChapters.cancel();
            if (comicTitles.get(workId)?.state !== "ready") comicTitles.delete(workId);
            await refreshLibraryAfterWrite().catch(() => null);
            if (!routeCurrent()) return; // Navigation during POST must not be hijacked.
            try {
              await ctx.openFeatureTitle?.({ feature: "comics", item: workId, historyMode: "replace" });
              // Replacement can reuse the same URL when preview ID === work ID.
              const query = new URLSearchParams(window.location.search);
              if (workId === previewId && query.get("f") === "comics" && query.get("item") === workId)
                ctx.refreshTitlePage?.();
            } catch (error) {
              toast(t("Title saved, but its details could not be opened."));
            }
          } catch (error) {
            if (sourcePreviews.get(previewId) !== entry) return;
            entry.error = String(error?.message || t("Could not add this title."));
            showStatus(entry.error, true);
            if (routeCurrent()) {
              if (activePreviewChapters?.id === previewId) {
                activePreviewChapters.cancel();
                activePreviewChapters = null;
              }
              mountSourcePreviewChapters(parts, previewId, entry);
            }
          } finally {
            entry.pending = false;
            if (routeCurrent()) {
              for (const action of actionButtons()) {
                action.disabled = false;
                action.removeAttribute("aria-busy");
                action.textContent = t("Add");
              }
            }
          }
        })();
      });
      return;
    }
    activePreviewChapters?.cancel();
    activePreviewChapters = null;
    const known = comicTitles.get(id);
    if (!known?.comic || !parts.hero) return;
    aboutFor = { id, comic: known.comic };
    const refreshMatchedLocal = async (workId) => {
      // A match changes metadata ONLY, not this local reader/work identity.
      // The caller already confirmed this exact local ID with the API.
      // Retire its old snapshot independently of the initiating route.
      comicTitles.delete(workId);
      await refreshLibraryAfterWrite().catch(() => null);
    };
    const paintMatchedLocal = (workId) => {
      const query = new URLSearchParams(window.location.search);
      if (query.get("f") === "comics" && query.get("item") === workId) {
        const matchSlot = parts.hero.querySelector("[data-comic-header-match]");
        if (matchSlot) matchSlot.dataset.matchWork = "";
        ctx.refreshTitlePage?.();
      }
    };
    {
      // The title-page owner supplies this hero. Fill the existing gap below
      // its title/cover without touching the shared movie title-page module.
      const identity = parts.hero.querySelector(".comic-detail-hero__identity");
      const markup = matchMarkup(known.comic, known.files, {
        saved: Boolean(libraryEntry(id)), compact: true,
      });
      const current = parts.hero.querySelector("[data-comic-header-match]");
      if (!markup) current?.remove();
      else if (identity) {
        const slot = current || identity.ownerDocument.createElement("div");
        if (!current) {
          slot.className = "comic-detail-hero__match";
          slot.dataset.comicHeaderMatch = "true";
          identity.after(slot);
        }
        if (slot.dataset.matchWork !== id || !slot.firstElementChild) {
          slot.innerHTML = markup;
          slot.dataset.matchWork = id;
        }
        bindComicAbout(slot, () => aboutFor, ctx, { onSourceMatched: refreshMatchedLocal, onSourceMatchedPaint: paintMatchedLocal });
      }
    }
    if (parts.about && !androidTitle()) bindComicAbout(parts.about, () => aboutFor, ctx, { onSourceMatched: refreshMatchedLocal, onSourceMatchedPaint: paintMatchedLocal });
    const rating = parts.hero.querySelector("#title-lvl-rating-slot");
    // Core's video rating renderer empties this slot on each draw; fill it again.
    // LVL Manga ratings belong to this saved LOCAL work, independently of
    // whether AniList knows the title. No AniList score or sync is invented.
    const canRateManga = !known.comic.local || matchedLocalSource(known.comic)
      || (known.comic.sourceOnly === true && Boolean(libraryEntry(id)));
    if (rating && !canRateManga) rating.replaceChildren();
    if (rating && !rating.querySelector(".comic-manga-score") && canRateManga) {
      mountMangaScore(rating, { id, title: known.comic.title, index: known.index, volumeCount: Number(known.comic.volumes) || null },
        { onSaved: (overall) => known.comic.local ? undefined : pushScore(id, overall, ctx) });
    }
    if (androidTitle() && (!known.comic.local || matchedLocalSource(known.comic)) && anilistComicScore(known.comic) === null) {
      const scores = parts.hero.querySelector(".comic-detail-hero__scores");
      if (scores && !scores.querySelector('[data-title-rating-provider="AniList"]')) {
        const missing = scores.ownerDocument.createElement("span");
        missing.className = "title-rating title-rating--unavailable";
        missing.dataset.titleRatingProvider = "AniList";
        missing.textContent = "AniList · " + t("Not rated");
        scores.prepend(missing);
      }
    }
    const menu = parts.hero.querySelector("[data-comic-title-sort]");
    if (menu) {
      const list = mangaBlocks.get(id)?.chapterList;
      const sort = list?.sort || chapterSortPreference(id);
      const grouped = list?.groupByVolume ?? groupPreference(id, { phone: window.matchMedia?.("(max-width:680px)")?.matches === true });
      for (const button of menu.querySelectorAll("[data-comic-sort-order]")) button.setAttribute("aria-pressed", String(button.dataset.comicSortOrder === sort));
      const toggle = menu.querySelector("[data-comic-group-volumes]");
      if (toggle) toggle.checked = grouped;
    }
    if (!parts.hero.dataset.comicsBound) {
      parts.hero.dataset.comicsBound = "1";
      let resumeSerial = 0;
      parts.hero.addEventListener("click", (event) => {
        const order = event.target.closest("[data-comic-sort-order]");
        if (order) {
          const targetId = aboutFor.id;
          const value = order.dataset.comicSortOrder;
          saveChapterSortPreference(targetId, value);
          const block = mangaBlocks.get(targetId);
          if (block?.element.isConnected) block.chapterList?.setSort(value);
          for (const button of order.closest("[data-comic-title-sort]").querySelectorAll("[data-comic-sort-order]"))
            button.setAttribute("aria-pressed", String(button === order));
          order.closest("details").open = false;
          return;
        }
        const button = event.target.closest("[data-comic-continue]");
        if (!button) return;
        const targetId = button.dataset.comicContinue;
        const block = mangaBlocks.get(targetId);
        if (block?.element.isConnected) { void block.continueReading(); return; }
        // Hero Resume works while the chapter list is still loading.
        const serial = ++resumeSerial;
        const startRoute = window.location.pathname + window.location.search;
        const isCurrent = () => serial === resumeSerial && aboutFor.id === targetId && button.isConnected &&
          window.location.pathname + window.location.search === startRoute;
        void resumeComicReading(targetId, null, {
          isCurrent,
          open: (target) => ctx.switchView("comic", { query: resumeReaderQuery(targetId, target) }),
          onEmpty: () => toast(t("The chapter list is still loading.")),
          onUnavailable: (target) => {
            toast(t(target.reason || "The saved source is unavailable. Choose a source to continue."));
            ctx.openFeatureTitle({ feature: "comics", item: targetId, historyMode: "replace" });
          },
        }).catch((error) => { if (isCurrent()) toast(t(error?.message || "Couldn't load reading progress.")); });
      });
      parts.hero.addEventListener("change", (event) => {
        if (!event.target.matches("[data-comic-group-volumes]")) return;
        const targetId = aboutFor.id;
        saveGroupPreference(targetId, event.target.checked);
        const block = mangaBlocks.get(targetId);
        if (block?.element.isConnected) block.chapterList?.setGrouping(event.target.checked);
      });
    }
  },
};
