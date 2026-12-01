// Home › Comics discovery: the same layout as Home's anime
// browser (filters bar, results grid, Load more), for comics in general, from
// AniList through /api/comics/browse. Adult titles never appear. Cards open the
// comic like any comic card (data-comics-open). Also the featured carousel.
import { bindHero, bindTabs, setActiveTab, buttonMarkup, captureMountedMarkup, escapeHtml, heroMarkup, markupSignature, mountedMarkupMatches, refreshImages, toast } from "../ui/ui.js";
import { t } from "../ui/ui-i18n.js";
import { comicsApi } from "./comics-api.js";
import { catalogArtworkMark, disposeCatalogArtwork, mountCatalogArtwork } from "./comics-artwork.js";
import { formatLabel } from "./comics-render.js";
import { sourceFilterMarkup, verifySourceCheck } from "./comics-sources.js";
import { readSourceChoice, reconcileFavoriteSource, selectFavoriteSource, sourceChoice, sourceChoices, watchFavoriteSource } from "./comics-source-filter.js";
import { createProviderSession } from "./comics-provider.js";
import { registerComicSourcePreview } from "./comics-title-subject.js";
import { WORK_ID } from "../../shared/reading/ids.js";

export const BROWSER_GENRES = Object.freeze(["Action", "Adventure", "Comedy", "Drama", "Ecchi", "Fantasy", "Horror", "Mahou Shoujo", "Mecha", "Music",
  "Mystery", "Psychological", "Romance", "Sci-Fi", "Slice of Life", "Sports", "Supernatural", "Thriller"]);
// Starts on this year's comics, as the anime browser starts on the current season.
const DEFAULT_FILTERS = Object.freeze({ q: "", type: "", sort: "POPULARITY_DESC", status: "", genre: "", year: String(new Date().getFullYear()) });
// Kept while the app is open, like the anime browser's filters.
const state = { filters: { ...DEFAULT_FILTERS }, items: [], page: 0, hasNextPage: false, loading: false, loaded: false, error: "", requestId: 0 };
let activeRequestSection = null;
const changed = (filters, selectedSource = readSourceChoice()) =>
  Object.keys(DEFAULT_FILTERS).some((key) => (filters[key] || "") !== DEFAULT_FILTERS[key]) || Boolean(selectedSource);

const select = (label, name, options, value) => `<label>${escapeHtml(t(label))}<select name="${name}">${options.map(([key, text]) =>
  `<option value="${escapeHtml(key)}"${String(value) === String(key) ? " selected" : ""}>${escapeHtml(t(text))}</option>`).join("")}</select></label>`;

export function comicBrowserMarkup(filters = state.filters, { year = new Date().getFullYear(), id = "comic-browser" } = {}) {
  const years = [["", "All years"], ...Array.from({ length: year + 1 - 1950 + 1 }, (_v, i) => [String(year + 1 - i), String(year + 1 - i)])];
  return `<section class="anime-browser comic-browser" id="${escapeHtml(id)}" aria-label="${escapeHtml(t("Comic discovery"))}">`
    + `<form class="anime-browser-filters" data-comic-browser role="search">`
    + `<label>${escapeHtml(t("Search"))}<input name="q" type="search" enterkeyhint="search" maxlength="100" autocomplete="off" placeholder="${escapeHtml(t("Comic title"))}" value="${escapeHtml(filters.q)}" /></label>`
    + select("Type", "type", [["", "All types"], ["manga", "Manga"], ["manhwa", "Manhwa"], ["manhua", "Manhua"], ["oneshot", "One-shot"]], filters.type)
    + select("Rank by", "sort", [["POPULARITY_DESC", "Most popular"], ["SCORE_DESC", "Highest rated"], ["TRENDING_DESC", "Trending"], ["START_DATE_DESC", "Newest"], ["FAVOURITES_DESC", "Most favorited"]], filters.sort)
    + select("Status", "status", [["", "Any status"], ["RELEASING", "Releasing"], ["FINISHED", "Finished"], ["HIATUS", "On hiatus"], ["CANCELLED", "Cancelled"], ["NOT_YET_RELEASED", "Not yet released"]], filters.status)
    + select("Genre", "genre", [["", "Any genre"], ...BROWSER_GENRES.map((genre) => [genre, genre])], filters.genre)
    + select("Year", "year", years, filters.year)
    // Source is a favorite-provider choice, not an AniList API parameter. It
    // lives inside this existing filter form so the phone's Filters disclosure
    // can display and reset it alongside Type, Genre and Year.
    + `<div class="comic-browser__source-filter" data-comic-browser-source-filter><input type="hidden" name="source" value="" /></div>`
    + buttonMarkup({ label: "Reset", variant: "ghost", size: "sm", attrs: { "data-comic-browser-reset": "", hidden: !changed(filters) } })
    + `</form><div class="ui-tabs comic-browser__source-modes" role="tablist" aria-label="${escapeHtml(t("Browse mode"))}" hidden>`
    + ["popular", "latest"].map(mode => `<button type="button" class="ui-tab" role="tab" data-value="${mode}" aria-selected="${mode === "popular"}" tabindex="${mode === "popular" ? 0 : -1}">${escapeHtml(t(mode === "popular" ? "Popular" : "Latest"))}</button>`).join("")
    + `</div><p class="anime-browser-status" role="status" aria-live="polite"></p>`
    // A source that asks for a browser check offers Verify right here; one its
    // repository moved to another ID offers Update.
    + `<div class="comic-browser__check" data-comic-browser-check hidden>${buttonMarkup({ label: "Verify", variant: "primary", size: "sm", attrs: { "data-comic-browser-verify": "" } })}</div>`
    + `<div class="comic-browser__check" data-comic-browser-update hidden>${buttonMarkup({ label: "Update", variant: "primary", size: "sm", attrs: { "data-comic-browser-replace": "" } })}</div>`
    + `<div class="anime-browser-grid"></div>`
    + `<div class="anime-browser-footer">${buttonMarkup({ label: "Load more", attrs: { "data-comic-browser-more": "", hidden: true } })}</div></section>`;
}

export function comicBrowserCardMarkup(comic, { inLibrary = false, desktopPosterOverlay = false, androidPosterOverlay = false } = {}) {
  const meta = [t(formatLabel(comic)), comic.year ? String(comic.year) : "", Number(comic.score) > 0 ? `${Number(comic.score).toFixed(1)}/10` : ""].filter(Boolean).join(" - ");
  const catalog = catalogArtworkMark(comic.anilistId, comic.cover);
  const imageAttrs = catalog ? ` data-comics-art-id="${catalog.id}" data-comics-art-original="${escapeHtml(catalog.url)}"` : "";
  // Opt in only through the desktop or Android Discover wrapper. Keep the exact opened
  // AniList identity, signed art attributes and saved badge for both variants.
  const numericScore = Number(comic.score);
  const score = Number.isFinite(numericScore) && numericScore > 0 && numericScore <= 10
    ? numericScore.toFixed(1) : "";
  // The desktop and the Android Comics sections each style their own overlay.
  const posterOverlay = desktopPosterOverlay ? "desktop" : androidPosterOverlay ? "android" : "";
  const overlay = posterOverlay
    ? (score ? `<span class="${posterOverlay}-comics-poster-score" title="${escapeHtml(t("Score"))}: ${score}/10">${score}</span>` : "")
      + `<strong class="${posterOverlay}-comics-poster-title">${escapeHtml(comic.title)}</strong>`
    : "";
  return `<button class="anime-browser-card comic-browser-card${posterOverlay ? ` ${posterOverlay}-comics-card` : ""}" type="button" data-comics-open="${escapeHtml(String(comic.anilistId))}">`
    + `<span class="anime-browser-art">${comic.cover ? `<img src="${escapeHtml(comic.cover)}" alt="" loading="lazy" decoding="async" data-fallback="poster" data-fallback-title="${escapeHtml(comic.title)}"${imageAttrs} />` : ""}`
    + (inLibrary ? `<span class="comic-browser-badge">${escapeHtml(t("In Library"))}</span>` : "") + overlay + "</span>"
    + (posterOverlay ? "</button>"
      // Only the title shows below the cover; format, year and score stay for screen readers.
      : `<strong>${escapeHtml(comic.title)}</strong><span class="ui-visually-hidden">${escapeHtml(meta)}</span></button>`);
}

// Loading and pagination also repaint the status/buttons. Preserve real image
// nodes when the ordered card markup has not changed; a different renderer can
// replace the grid or its first child, in which case it no longer owns the DOM.
const mountedBrowserGrids = new WeakMap();
function paintResults(section, inLibrary) {
  if (!section?.isConnected) return;
  const status = section.querySelector(".anime-browser-status");
  const grid = section.querySelector(".anime-browser-grid");
  const more = section.querySelector("[data-comic-browser-more]");
  status.textContent = state.error || (state.loading ? t("Loading comics from AniList…") : "");
  status.classList.toggle("is-error", Boolean(state.error));
  const markup = state.items.map((comic) => comicBrowserCardMarkup(comic, { inLibrary: inLibrary(comic) })).join("")
    || (state.loaded && !state.loading ? `<p class="anime-browser-empty">${escapeHtml(t("No comics matched these filters."))}</p>` : "");
  const signature = markupSignature(markup);
  if (!mountedMarkupMatches(mountedBrowserGrids.get(grid), grid, signature, { allowEmpty: true })) {
    disposeCatalogArtwork(grid);
    grid.innerHTML = markup;
    mountedBrowserGrids.set(grid, captureMountedMarkup(grid, signature));
    refreshImages(grid);
    mountCatalogArtwork(grid);
  }
  more.hidden = !state.hasNextPage || Boolean(state.error);
  more.disabled = state.loading;
  more.querySelector("span").textContent = t(state.loading ? "Loading…" : "Load more");
}

async function load(section, inLibrary, { append = false, isCurrent = () => true, onStarted = () => {} } = {}) {
  if (!section?.isConnected || !isCurrent()) return;
  const token = ++state.requestId;
  activeRequestSection = section;
  onStarted(token);
  const page = append ? state.page + 1 : 1;
  state.loading = true;
  state.error = "";
  if (!append) Object.assign(state, { items: [], page: 0, loaded: false, hasNextPage: false });
  paintResults(section, inLibrary);
  try {
    const data = await comicsApi.browse({ ...state.filters, page });
    if (token !== state.requestId || !isCurrent() || !section.isConnected) return;
    const known = new Set(state.items.map((item) => item.anilistId));
    state.items = append ? [...state.items, ...(data.items || []).filter((item) => !known.has(item.anilistId))] : data.items || [];
    Object.assign(state, { page, hasNextPage: Boolean(data.hasNextPage), loaded: true });
  } catch (error) {
    if (token === state.requestId && isCurrent()) state.error = error.message || t("Couldn't load comics");
  } finally {
    if (token === state.requestId) {
      state.loading = false;
      activeRequestSection = null;
      if (isCurrent() && section.isConnected) paintResults(section, inLibrary);
    }
  }
}

// Wires a freshly drawn browser; shows what's loaded and loads the first page once.
export function providerSelection(sourceId, mode, query) {
  const text = String(query || "").trim();
  return { sourceId, mode: text ? "search" : mode === "latest" ? "latest" : "popular", query: text };
}

export function mountComicBrowser(section, { ctx, inLibrary = () => false, isCurrent = () => true, onRemount = null } = {}) {
  if (!section) return;
  const form = section.querySelector("[data-comic-browser]");
  let favorites = [];
  let favoritesLoaded = false;
  let selectedSource = "";
  let awaitingSavedSource = Boolean(readSourceChoice());
  let sourceMode = "popular";
  let providerRevision = 0;
  const provider = createProviderSession(params => comicsApi.providerBrowse(params));
  let favoriteRevision = 0;
  let ownedRequest = 0;
  const localListeners = new AbortController();
  const active = () => sourceLifecycle.isActive() && isCurrent();
  const modes = section.querySelector(".comic-browser__source-modes");
  const grid = section.querySelector(".anime-browser-grid");
  const status = section.querySelector(".anime-browser-status");
  const more = section.querySelector("[data-comic-browser-more]");
  const check = section.querySelector("[data-comic-browser-check]");
  const update = section.querySelector("[data-comic-browser-update]");
  const search = form.elements.namedItem("q");
  const paintProvider = () => {
    if (!active() || !selectedSource) return;
    const result = provider.snapshot();
    setActiveTab(modes, result.mode === "search" ? "" : sourceMode);
    if (result.mode === "search") modes.querySelector('[data-value="popular"]').tabIndex = 0;
    // A failing source its repository moved to another ID says so first.
    const chosen = favorites.find((item) => String(item.id) === selectedSource);
    const outdated = Boolean(chosen?.update) && !result.loading && result.status !== "ok";
    status.textContent = [outdated ? t("{source} changed in its repository. Update it to keep your linked titles and reading history.", { source: chosen.name }) : "",
      result.error || (result.loading ? t("Loading…") : ""), result.warning, result.compatibilityWarning].filter(Boolean).join(" ");
    status.classList.toggle("is-error", Boolean(result.error));
    if (update) update.hidden = !outdated;
    // Only a source whose check LVL can open offers Verify; never a disabled flow.
    if (check) check.hidden = result.loading || result.status !== "blocked" || chosen?.supportsVerification !== true;
    disposeCatalogArtwork(grid);
    mountedBrowserGrids.delete(grid);
    grid.innerHTML = result.items.map(item => {
      const cover = /^\/api\/comics\/ext\/image\?[^#\s]+$/.test(String(item.cover || "")) ? item.cover : "";
      return `<button type="button" class="anime-browser-card comic-browser-card" data-integrated-provider-item="${escapeHtml(item.path)}"><span class="anime-browser-art">${cover ? `<img src="${escapeHtml(cover)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer">` : ""}</span><strong>${escapeHtml(item.title)}</strong></button>`;
    }).join("") || (result.loaded && !result.loading && !result.error ? `<p class="anime-browser-empty">${escapeHtml(t("No comics matched these filters."))}</p>` : "");
    more.hidden = !result.hasNextPage || Boolean(result.error);
    more.disabled = result.loading;
    more.querySelector("span").textContent = t(result.loading ? "Loading…" : "Load more");
    refreshImages(grid);
  };
  const loadHere = async ({ append = false } = {}) => {
    if (!active() || awaitingSavedSource) return;
    if (!selectedSource) return load(section, inLibrary, { append, isCurrent: () => active() && !selectedSource,
      onStarted: token => { ownedRequest = token; } });
    const ticket = ++providerRevision;
    const choice = providerSelection(selectedSource, sourceMode, search.value);
    const pending = append ? provider.more() : provider.load(choice);
    paintProvider();
    await pending;
    if (active() && ticket === providerRevision && selectedSource === choice.sourceId) paintProvider();
  };
  const applySource = id => {
    const next = sourceChoice(id, favorites);
    const wasWaiting = awaitingSavedSource;
    awaitingSavedSource = false;
    if (next === selectedSource) {
      if (wasWaiting) void loadHere();
      return;
    }
    selectedSource = next;
    ++providerRevision;
    if (ownedRequest === state.requestId && state.loading) {
      ++state.requestId; state.loading = false; state.loaded = false; activeRequestSection = null;
    }
    provider.reset({ sourceId: next, mode: sourceMode });
    modes.hidden = !next;
    if (check) check.hidden = true;
    section.classList.toggle("is-source-browsing", Boolean(next));
    search.placeholder = t(next ? "Search this source" : "Comic title");
    search.maxLength = next ? 80 : 100;
    for (const control of form.querySelectorAll("select")) {
      control.disabled = Boolean(next);
      const field = control.closest("label");
      if (field) field.hidden = Boolean(next);
    }
    if (!next) {
      state.filters.q = search.value.trim();
      state.loaded = false;
    }
    void loadHere();
  };
  bindTabs(modes, { onChange(mode) {
    if (!active() || !selectedSource) return;
    sourceMode = mode;
    search.value = "";
    state.filters.q = "";
    void loadHere();
  } });
  const sourceArea = form.querySelector("[data-comic-browser-source-filter]");
  const sourceInput = sourceArea?.querySelector('input[name="source"]');
  const paintSourceFilter = () => {
    if (!sourceArea || !active()) return;
    const selected = sourceChoice(selectedSource, favorites);
    sourceArea.querySelector("[data-comics-source-filter]")?.remove();
    // Keep the phone summary's hidden input across updates, without rendering
    // a second native source selector or changing AniList's request filters.
    sourceArea.insertAdjacentHTML("beforeend", sourceFilterMarkup(favorites, selected));
    if (sourceInput) {
      sourceInput.value = selected;
      sourceInput.dataset.sourceLabel = sourceArea.querySelector("[data-comics-source-filter] summary strong")?.textContent || "";
      sourceInput.dispatchEvent(new Event("input", { bubbles: true }));
    }
    if (!favorites.length && favoritesLoaded && !sourceArea.querySelector("[data-comic-no-favorites]")) {
      sourceArea.insertAdjacentHTML("beforeend", `<p class="comic-source__meta" data-comic-no-favorites>${escapeHtml(t("Add favorite sources in Settings › Comics."))}</p>`);
    } else if (favorites.length) sourceArea.querySelector("[data-comic-no-favorites]")?.remove();
    const reset = form.querySelector("[data-comic-browser-reset]");
    if (reset) reset.hidden = !changed(state.filters, selectedSource);
  };
  const initialFavoritesRevision = favoriteRevision;
  comicsApi.favorites().then(({ favorites: values = [] }) => {
    if (!active() || initialFavoritesRevision !== favoriteRevision) return;
    favorites = sourceChoices(values);
    favoritesLoaded = true;
    applySource(reconcileFavoriteSource(favorites));
    paintSourceFilter();
  }).catch(() => {
    if (!active()) return;
    if (awaitingSavedSource) {
      // Do not silently send a source-scoped query to AniList if validation
      // of the remembered favorite fails.
      status.textContent = t("Couldn't load sources.");
      status.classList.add("is-error");
    }
    sourceArea?.insertAdjacentHTML("beforeend", `<p class="comic-source__error" role="alert">${escapeHtml(t("Couldn't load sources."))}</p>`);
  });
  const onSourceChange = (event) => {
    if (Array.isArray(event.detail?.favorites)) {
      ++favoriteRevision;
      favorites = sourceChoices(event.detail.favorites);
      favoritesLoaded = true;
    }
    applySource(event.detail?.sourceId);
    if (favoritesLoaded && active()) paintSourceFilter();
  };
  const sourceLifecycle = watchFavoriteSource(section, onSourceChange, () => {
    localListeners.abort();
    ++providerRevision;
    provider.reset({ sourceId: "" });
    disposeCatalogArtwork(section);
    if (state.loading && ownedRequest === state.requestId) {
      ++state.requestId;
      state.loading = false;
      state.loaded = false;
      activeRequestSection = null;
    }
  });
  const read = () => {
    const data = new FormData(form);
    for (const key of Object.keys(DEFAULT_FILTERS)) {
      if (!selectedSource || key === "q") state.filters[key] = String(data.get(key) || "").trim();
    }
    const reset = form.querySelector("[data-comic-browser-reset]");
    if (reset) reset.hidden = !changed(state.filters, selectedSource);
  };
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (!active()) return;
    read(); void loadHere();
  }, { signal: localListeners.signal });
  form.addEventListener("change", (event) => {
    if (event.target.name !== "q" && event.target.name !== "source") form.requestSubmit();
  }, { signal: localListeners.signal });
  section.addEventListener("click", (event) => {
    if (!active()) return;
    const sourceButton = event.target.closest("[data-comics-source-choice]");
    if (sourceButton && form.contains(sourceButton) && favoritesLoaded) {
      selectFavoriteSource(sourceButton.dataset.comicsSourceChoice, favorites);
      sourceArea.querySelector("[data-comics-source-filter] summary")?.focus({ preventScroll: true });
      return;
    }
    if (event.target.closest("[data-comic-browser-more]") && !(selectedSource ? provider.snapshot().loading : state.loading)) void loadHere({ append: true });
    const verify = event.target.closest("[data-comic-browser-verify]");
    if (verify && selectedSource && !verify.disabled) {
      const source = favorites.find(row => String(row.id) === selectedSource);
      if (!source || source.supportsVerification !== true) return;
      verify.disabled = true;
      // Only a fresh request for this same view proves the check worked.
      void verifySourceCheck(source, async () => {
        if (!active() || selectedSource !== String(source.id)) return { status: "error" };
        await loadHere();
        return { status: provider.snapshot().status || "error" };
      }).catch(error => toast(error.message)).finally(() => { verify.disabled = false; });
      return;
    }
    const replace = event.target.closest("[data-comic-browser-replace]");
    if (replace && selectedSource && !replace.disabled) {
      const source = favorites.find(row => String(row.id) === selectedSource);
      if (!source?.update?.id) return;
      replace.disabled = true;
      void comicsApi.replaceSource(source.id, source.update.id).then(reply => {
        toast(t("{source} updated. Your linked titles and reading history were kept.", { source: source.name }));
        // Every Comics view follows the new ID; this browser loads it again.
        selectFavoriteSource(source.update.id, reply.favorites || []);
      }).catch(error => toast(error.message)).finally(() => { replace.disabled = false; });
      return;
    }
    const providerItem = event.target.closest("[data-integrated-provider-item]");
    if (providerItem && selectedSource) {
      const item = provider.snapshot().items.find(row => row.path === providerItem.dataset.integratedProviderItem);
      const source = favorites.find(row => String(row.id) === selectedSource);
      if (!item || !source) return;
      const id = WORK_ID.test(String(item.workId || "")) ? item.workId
        : registerComicSourcePreview({ ...item, sourceId: selectedSource, sourceName: source.name, favorite: true });
      if (id && ctx?.openFeatureTitle) void Promise.resolve(ctx.openFeatureTitle({ feature: "comics", item: id })).catch(error => toast(error.message));
      else toast(t("This source preview is unavailable."));
      return;
    }
    if (event.target.closest("[data-comic-browser-reset]")) {
      sourceLifecycle.dispose();
      disposeCatalogArtwork(section);
      selectedSource = "";
      selectFavoriteSource("", favorites);
      state.filters = { ...DEFAULT_FILTERS };
      Object.assign(state, { requestId: state.requestId + 1, items: [], page: 0, loaded: false, loading: false, hasNextPage: false });
      const fresh = section.ownerDocument.createElement("div");
      fresh.innerHTML = comicBrowserMarkup(undefined, { id: section.id || "comic-browser" });
      const replacement = fresh.firstElementChild;
      section.replaceWith(replacement);
      const cleanup = mountComicBrowser(replacement, { ctx, inLibrary, isCurrent, onRemount });
      onRemount?.(replacement, cleanup);
    }
  }, { signal: localListeners.signal });
  form.addEventListener("keydown", (event) => {
    const disclosure = event.target.closest("[data-comics-source-filter]");
    if (!disclosure) return;
    if (event.key === "Escape" && disclosure.open) {
      disclosure.open = false;
      disclosure.querySelector("summary")?.focus();
      event.preventDefault();
    } else if (["ArrowDown", "ArrowUp"].includes(event.key) && event.target.matches("[data-comics-source-choice]")) {
      const buttons = [...disclosure.querySelectorAll("[data-comics-source-choice]")];
      const at = buttons.indexOf(event.target);
      buttons[(at + (event.key === "ArrowDown" ? 1 : buttons.length - 1)) % buttons.length]?.focus();
      event.preventDefault();
    }
  }, { signal: localListeners.signal });
  if (awaitingSavedSource) status.textContent = t("Loading…");
  else if (state.loading && activeRequestSection !== section && active()) void loadHere();
  else if (state.loaded || state.loading) paintResults(section, inLibrary);
  else if (active()) void loadHere();
  const cleanup = () => sourceLifecycle.dispose();
  cleanup.refresh = () => { if (active()) void loadHere(); };
  return cleanup;
}

// Featured comics: a carousel like Home's, from the trending and new rows (only titles with a banner).
let heroController = null;
let heroWatch = null;
let featuredHero = null;
let featuredViewport = null;
let featuredSignature = null;
// Home's other categories share the hero node, but replace its descendants.
// An unchanged Comics shelf must not be mistaken for an unchanged hero.
export function hasMountedFeatured(hero) {
  return Boolean(hero && hero === featuredHero && featuredViewport && hero.contains(featuredViewport));
}
export function featuredSlides(sections, { limit = 6, inLibrary = () => false } = {}) {
  const pool = ["trending", "new"].flatMap((id) => sections.find((section) => section.id === id)?.items || []);
  const seen = new Set();
  return pool.filter((comic) => comic.banner && !seen.has(comic.anilistId) && seen.add(comic.anilistId)).slice(0, limit).map((comic) => ({
    title: comic.title, backdrop: comic.banner,
    meta: [t(formatLabel(comic)), comic.year ? String(comic.year) : "", ...(comic.genres || []).slice(0, 2).map((genre) => t(genre))].filter(Boolean),
    rating: Number(comic.score) > 0 ? Number(comic.score).toFixed(1) : "",
    description: comic.description ? comic.description.split("\n")[0].slice(0, 280) : "",
    actions: [buttonMarkup({ label: inLibrary(comic) ? "Open" : "Details", variant: "primary", size: "lg", icon: inLibrary(comic) ? "play" : "info", attrs: { "data-comics-open": String(comic.anilistId) } })],
  }));
}
export function showFeatured(hero, slides) {
  if (hero) {
    const markup = slides.length ? heroMarkup(slides, { label: t("Featured comics") }) : "";
    const signature = markupSignature(markup);
    const same = hero === featuredHero && featuredSignature === signature
      && (slides.length ? hasMountedFeatured(hero) : !hero.firstElementChild);
    if (same) {
      // A previous render may have temporarily concealed the shared hero.
      hero.hidden = !slides.length;
      return;
    }
    heroController?.destroy();
    heroController = null;
    heroWatch?.disconnect();
    heroWatch = null;
    featuredHero = hero;
    featuredViewport = null;
    featuredSignature = signature;
    hero.innerHTML = markup;
    hero.hidden = !slides.length;
    if (!slides.length) return;
  } else {
    heroController?.destroy();
    heroController = null;
    heroWatch?.disconnect();
    heroWatch = null;
    featuredHero = null;
    featuredViewport = null;
    featuredSignature = null;
    return;
  }
  heroController = bindHero(hero);
  refreshImages(hero);
  // Home's other tabs draw their own carousel here: stop this one when its slides are replaced.
  const viewport = hero.querySelector(".ui-hero__viewport");
  featuredViewport = viewport;
  const watch = new MutationObserver(() => {
    if (hero.contains(viewport)) return;
    if (heroWatch !== watch) return;
    heroController?.destroy();
    heroController = null;
    heroWatch?.disconnect();
    heroWatch = null;
    featuredViewport = null;
    featuredSignature = null;
  });
  heroWatch = watch;
  heroWatch.observe(hero, { childList: true });
}
