// Android Comics > Discover: independent AniList catalog controls. The desktop
// Home browser and the Sources provider directory deliberately remain separate.
import { captureMountedMarkup, escapeHtml, markupSignature, mountedMarkupMatches, refreshImages } from "../ui/ui.js";
import { t } from "../ui/ui-i18n.js";
import { isExplicitAdultName } from "../../shared/reading/adult-name-filter.js";
import { comicsApi, favoriteSearchFailureNotice, favoriteSearchNextPage, mergeFavoriteSourceMatches, validFavoriteSourceMatch } from "./comics-api.js";
import { BROWSER_GENRES } from "./comics-browser.js";
import { androidComicDiscoverCardMarkup } from "./android-comics-card.js";
import { mountCatalogFilterSheet } from "../ui/catalog-filter-sheet.js";
import { disposeCatalogArtwork, mountCatalogArtwork } from "./comics-artwork.js";
import { cachedEntries, comicKey, libraryCard, libraryEntry, loadLibrary } from "./comics-render.js";
import { registerComicSourcePreview } from "./comics-title-subject.js";

const defaults = () => ({
  q: "", type: "", sort: "POPULARITY_DESC", status: "", genre: "",
  year: String(new Date().getFullYear()),
});
let remembered = defaults();
const TYPES = [["", "All types"], ["manga", "Manga"], ["manhwa", "Manhwa"],
  ["manhua", "Manhua"], ["oneshot", "One-shot"]];
const RANKS = [["POPULARITY_DESC", "Most popular"], ["SCORE_DESC", "Highest rated"],
  ["TRENDING_DESC", "Trending"], ["START_DATE_DESC", "Newest"],
  ["FAVOURITES_DESC", "Most favorited"]];
const STATES = [["", "Any status"], ["RELEASING", "Releasing"], ["FINISHED", "Finished"],
  ["HIATUS", "On hiatus"], ["CANCELLED", "Cancelled"],
  ["NOT_YET_RELEASED", "Not yet released"]];

const esc = (value) => escapeHtml(String(value ?? ""));
const label = (value) => esc(t(value));
const option = ([value, title], selected) =>
  '<option value="' + esc(value) + '"' + (value === selected ? ' selected' : '') + '>'
  + label(title) + '</option>';
const select = (name, title, options, selected) =>
  '<label class="android-comics-discover-field"><span>' + label(title) + '</span>'
  + '<select name="' + name + '">' + options.map((entry) => option(entry, selected)).join('')
  + '</select></label>';

function activeFilters(filters) {
  const original = defaults();
  return Object.keys(original).filter((key) => filters[key] !== original[key]).length;
}

function layout(filters) {
  const year = new Date().getFullYear();
  const years = [["", "All years"], ...Array.from({ length: year + 2 - 1950 },
    (_, index) => [String(year + 1 - index), String(year + 1 - index)])];
  return '<section class="comic-browser android-comics-discover" aria-label="' + label("Comic discovery") + '">'
    + '<form data-android-discover-form role="search">'
    + '<div class="android-comics-discover-search"><label><span class="ui-visually-hidden">'
    + label("Search titles") + '</span><input type="search" name="q" maxlength="100"'
    + ' autocomplete="off" placeholder="' + label("Search comic titles") + '" value="' + esc(filters.q) + '"></label>'
    + '<button type="submit" class="ui-btn ui-btn--primary ui-btn--sm">' + label("Search") + '</button></div>'
    + '<details class="android-comics-discover-disclosure" data-android-discover-filters>'
    + '<summary><span>' + label("Filters") + '</span><small data-android-discover-count>'
    + (activeFilters(filters) ? esc(activeFilters(filters)) + ' ' + label("active") : label("Year, genre, type and ranking"))
    + '</small><span aria-hidden="true" class="android-comics-discover-chevron">⌄</span></summary>'
    + '<div class="android-comics-discover-controls">'
    + select("year", "Year", years, filters.year)
    + select("genre", "Genre", [["", "Any genre"], ...BROWSER_GENRES.map((genre) => [genre, genre])], filters.genre)
    + select("type", "Type", TYPES, filters.type)
    + select("status", "Status", STATES, filters.status)
    + select("sort", "Rank by", RANKS, filters.sort)
    + '<button type="button" class="ui-btn ui-btn--ghost ui-btn--sm" data-android-discover-reset>'
    + label("Reset") + '</button></div></details></form>'
    + '<section class="android-comics-discover-saved" data-android-discover-saved hidden'
    + ' aria-label="Saved metadata matches"><h2>Saved matches</h2>'
    + '<div class="android-comics-discover-saved-grid" data-android-discover-saved-grid></div></section>'
    + '<p class="android-comics-discover-status" data-android-discover-status role="status" aria-live="polite"></p>'
    + '<div class="anime-browser-grid android-comics-discover-grid" data-android-discover-grid></div>'
    + '<div class="android-comics-discover-footer"><button type="button" class="ui-btn ui-btn--secondary ui-btn--sm"'
    + ' data-android-discover-more hidden>' + label("Load more") + '</button></div>'
    + '<section class="android-comics-discover-favorites" data-android-discover-favorites hidden'
    + ' aria-label="Favorite source matches"><h2>Favorite sources</h2>'
    + '<p data-android-discover-favorites-status role="status" aria-live="polite"></p>'
    + '<div class="android-comics-discover-favorites-grid" data-android-discover-favorites-grid></div>'
    + '<button type="button" class="ui-btn ui-btn--secondary ui-btn--sm"'
    + ' data-android-discover-favorites-more hidden>More sources</button></section></section>';
}

// Only explicit name markers or an authoritative adult flag are excluded here.
// This heuristic is intentionally not a broad substring filter; the backend's
// persisted showAdult setting remains the authoritative AniList query policy.
function isExplicitAdultComic(comic) {
  return comic?.isAdult === true || comic?.adult === true
    || isExplicitAdultName(comic?.title)
    || isExplicitAdultName(comic?.rating)
    || (Array.isArray(comic?.genres) && comic.genres.some(isExplicitAdultName));
}

/** Returns synchronous teardown. Shell owns CSS registration and route lifetime. */
export function mountAndroidComicsDiscover(holder, ctx, { isCurrent = () => true } = {}) {
  if (!holder) return () => {};
  // The shell owns saved-work opens; preview registration below stays read-only.
  const controller = new AbortController();
  let disposed = false;
  let revision = 0;
  let page = 0;
  let loading = false;
  let loaded = false;
  let hasNextPage = false;
  let error = "";
  let showAdult = false; // fail-closed for explicitly labeled titles until GET.
  let items = [];
  let filters = { ...remembered };
  let mountedGrid = null;
  let mountedSaved = null;
  let savedQuery = "";
  let favorite = { query: "", items: [], page: 0, nextPage: null,
    loading: false, loaded: false, error: "", warning: "", failed: 0, controller: null, generation: 0 };
  let mountedFavorites = null;
  holder.innerHTML = layout(filters);
  const form = holder.querySelector("[data-android-discover-form]");
  const filterSheet = mountCatalogFilterSheet({
    form,
    trigger: form.querySelector("[data-android-discover-filters] > summary"),
    content: form.querySelector(".android-comics-discover-controls"),
    title: t("Filters"),
    kind: "comics",
  });
  const status = holder.querySelector("[data-android-discover-status]");
  const grid = holder.querySelector("[data-android-discover-grid]");
  const more = holder.querySelector("[data-android-discover-more]");
  const savedSection = holder.querySelector("[data-android-discover-saved]");
  const savedGrid = holder.querySelector("[data-android-discover-saved-grid]");
  const favoritesSection = holder.querySelector("[data-android-discover-favorites]");
  const favoriteStatus = holder.querySelector("[data-android-discover-favorites-status]");
  const favoriteGrid = holder.querySelector("[data-android-discover-favorites-grid]");
  const favoriteMore = holder.querySelector("[data-android-discover-favorites-more]");
  const active = () => !disposed && holder.isConnected && isCurrent() && !controller.signal.aborted;
  const signedCover = (value) => /^\/api\/comics\/ext\/image\?[^#\s]+$/.test(String(value || "")) ? String(value) : "";

  const paintFavorites = () => {
    if (!active()) return;
    favoritesSection.hidden = favorite.query.length < 2 || favorite.query.length > 80;
    if (favoritesSection.hidden) return;
    favoriteStatus.textContent = favorite.error || favorite.warning || (favorite.loading ? t("Loading…")
      : favorite.loaded ? String(favorite.items.length) + " " + t("titles")
        : "");
    favoriteStatus.classList.toggle("is-error", Boolean(favorite.error));
    const markup = favorite.items.map((item, index) => {
      if (!validFavoriteSourceMatch(item)
        || (!showAdult && !item.workId && isExplicitAdultName(item.title))) return "";
      const title = String(item.title);
      const sourceName = String(item.sourceName || item.sourceId);
      const cover = signedCover(item.cover);
      return '<button type="button" class="android-comics-discover-source-card"'
        + (item.workId ? ' data-comics-open="' + esc(item.workId) + '"'
          : ' data-android-discover-source-index="' + index + '"')
        + ' aria-label="' + esc(t("View details") + ": " + title + " · " + sourceName) + '">'
        + '<span class="android-comics-discover-source-art">'
        + (cover ? '<img src="' + esc(cover) + '" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer">'
          : '<span aria-hidden="true">' + esc(title.slice(0, 1)) + '</span>') + '</span>'
        + '<strong title="' + esc(title) + '">' + esc(title) + '</strong>'
        + '<small title="' + esc(sourceName) + '">' + esc(sourceName) + '</small></button>';
    }).join("");
    const signature = markupSignature(markup);
    if (!mountedMarkupMatches(mountedFavorites, favoriteGrid, signature, { allowEmpty: true })) {
      favoriteGrid.innerHTML = markup;
      mountedFavorites = captureMountedMarkup(favoriteGrid, signature);
      refreshImages(favoriteGrid);
    }
    favoriteMore.hidden = !favorite.nextPage;
    favoriteMore.disabled = favorite.loading;
  };

  const render = () => {
    if (!active()) return;
    const visible = items.filter((comic) => showAdult || !isExplicitAdultComic(comic));
    const needle = filters.q.trim().toLocaleLowerCase();
    const metadataIds = new Set(visible.map((comic) => comicKey(comic?.anilistId)).filter(Boolean));
    const saved = needle.length >= 2 ? cachedEntries().filter((entry) => {
      const id = comicKey(entry?.id || entry);
      if (!id || metadataIds.has(id)) return false;
      const work = entry?.work || {};
      if (!showAdult && isExplicitAdultComic(work)) return false;
      return [work.title, ...(Array.isArray(work.aliases) ? work.aliases : [])]
        .some((name) => String(name || "").toLocaleLowerCase().includes(needle));
    }) : [];
    savedSection.hidden = saved.length === 0;
    const savedMarkup = saved.map((entry) => libraryCard(entry, ctx, { progress: true })).join("");
    const savedSignature = markupSignature(savedMarkup);
    if (!mountedMarkupMatches(mountedSaved, savedGrid, savedSignature, { allowEmpty: true })) {
      savedGrid.innerHTML = savedMarkup;
      mountedSaved = captureMountedMarkup(savedGrid, savedSignature);
      refreshImages(savedGrid);
    }
    status.textContent = error || (loading ? t("Loading comics from AniList…") : "");
    status.classList.toggle("is-error", Boolean(error));
    const markup = visible.map((comic) =>
      androidComicDiscoverCardMarkup(comic, { inLibrary: Boolean(libraryEntry(comic)) })).join("")
      || (loaded && !loading ? '<p class="anime-browser-empty">'
        + label("No comics matched these filters.") + '</p>' : "");
    const signature = markupSignature(markup);
    if (!mountedMarkupMatches(mountedGrid, grid, signature, { allowEmpty: true })) {
      disposeCatalogArtwork(grid);
      grid.innerHTML = markup;
      mountedGrid = captureMountedMarkup(grid, signature);
      refreshImages(grid);
      mountCatalogArtwork(grid);
    }
    more.hidden = !hasNextPage || Boolean(error);
    more.disabled = loading;
    more.textContent = t(loading ? "Loading…" : "Load more");
    paintFavorites();
  };

  const loadFavoriteSources = async ({ append = false } = {}) => {
    if (!active() || favorite.loading || favorite.query.length < 2 || favorite.query.length > 80) return;
    const target = favorite;
    const nextPage = append ? target.nextPage : 1;
    if (!nextPage) return;
    const ticket = ++target.generation;
    const request = new AbortController();
    target.controller = request;
    target.loading = true;
    target.error = "";
    paintFavorites();
    try {
      const data = await comicsApi.searchFavoriteSources({ q: target.query, page: nextPage },
        { signal: request.signal });
      if (!active() || favorite !== target || ticket !== target.generation || request.signal.aborted) return;
      target.items = mergeFavoriteSourceMatches(append ? target.items : [],
        Array.isArray(data?.items) ? data.items : []);
      target.page = nextPage;
      target.nextPage = favoriteSearchNextPage(data?.nextPage, nextPage);
      target.loaded = true;
      target.failed += Number(data?.failed) || 0;
      target.warning = favoriteSearchFailureNotice({ failed: target.failed });
    } catch (failure) {
      if (active() && favorite === target && ticket === target.generation && !request.signal.aborted)
        target.error = String(failure?.message || t("Couldn't load comics"));
    } finally {
      if (target.controller === request) target.controller = null;
      if (favorite === target && ticket === target.generation && active()) {
        target.loading = false;
        paintFavorites();
      }
    }
  };

  const refreshFavoriteQuery = ({ retry = false } = {}) => {
    const nextQuery = String(filters.q || "").trim();
    if (favorite.query === nextQuery) {
      if (retry && favorite.error && !favorite.loading && nextQuery.length >= 2 && nextQuery.length <= 80)
        void loadFavoriteSources({ append: Boolean(favorite.loaded && favorite.nextPage) });
      else paintFavorites();
      return;
    }
    favorite.controller?.abort();
    ++favorite.generation;
    favorite = { query: nextQuery, items: [], page: 0, nextPage: null,
      loading: false, loaded: false, error: "", warning: "", failed: 0, controller: null, generation: 0 };
    mountedFavorites = null;
    favoriteGrid.replaceChildren();
    if (nextQuery.length >= 2 && nextQuery.length <= 80) void loadFavoriteSources();
    else paintFavorites();
  };

  const refreshSavedQuery = () => {
    const query = String(filters.q || "").trim();
    if (query.length < 2) { savedQuery = ""; return; }
    if (query === savedQuery) return;
    savedQuery = query;
    // Reuse the real Library cache only on title text. Filters-only browsing
    // and repeat filter changes never fetch saved metadata again.
    void loadLibrary().then(() => {
      if (active() && filters.q.trim() === query) render();
    }).catch(() => { /* AniList and favorites remain independent. */ });
  };

  const load = async ({ append = false } = {}) => {
    if (!active() || loading) return;
    const request = ++revision;
    const nextPage = append ? page + 1 : 1;
    loading = true;
    error = "";
    if (!append) { items = []; loaded = false; page = 0; hasNextPage = false; }
    render();
    try {
      const result = await comicsApi.browse({ ...filters, page: nextPage });
      if (!active() || revision !== request) return;
      const seen = new Set(append ? items.map((item) => item.anilistId) : []);
      const incoming = (Array.isArray(result?.items) ? result.items : [])
        .filter((item) => item?.anilistId && !seen.has(item.anilistId) && seen.add(item.anilistId));
      items = append ? [...items, ...incoming] : incoming;
      page = nextPage;
      hasNextPage = Boolean(result?.hasNextPage);
      loaded = true;
    } catch (failure) {
      if (active() && revision === request) error = failure?.message || t("Couldn't load comics");
    } finally {
      if (revision === request) { loading = false; render(); }
    }
  };

  const submit = ({ retryFavorites = false } = {}) => {
    const data = new FormData(form);
    const next = defaults();
    for (const key of Object.keys(next)) next[key] = String(data.get(key) || "").trim();
    filters = next;
    remembered = { ...next };
    const summary = form.querySelector("[data-android-discover-count]");
    summary.textContent = activeFilters(filters)
      ? activeFilters(filters) + " " + t("active") : t("Year, genre, type and ranking");
    // Invalidate any prior request; a new selection must not be blocked by it.
    ++revision;
    loading = false;
    void load();
    refreshFavoriteQuery({ retry: retryFavorites });
    refreshSavedQuery();
  };

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (active()) submit({ retryFavorites: true });
  }, { signal: controller.signal });
  form.addEventListener("change", (event) => {
    if (active() && event.target.matches("select")) submit();
  }, { signal: controller.signal });
  form.addEventListener("click", (event) => {
    if (!active() || !event.target.closest("[data-android-discover-reset]")) return;
    const initial = defaults();
    for (const [key, value] of Object.entries(initial)) form.elements.namedItem(key).value = value;
    submit();
  }, { signal: controller.signal });
  more.addEventListener("click", () => { if (active() && !loading && hasNextPage) void load({ append: true }); },
    { signal: controller.signal });
  favoriteMore.addEventListener("click", () => {
    if (active() && !favorite.loading && favorite.nextPage) void loadFavoriteSources({ append: true });
  }, { signal: controller.signal });
  holder.addEventListener("click", (event) => {
    if (!active()) return;
    const button = event.target.closest("[data-android-discover-source-index]");
    if (!button || !favoriteGrid.contains(button)) return;
    event.preventDefault();
    const index = Number(button.dataset.androidDiscoverSourceIndex);
    const item = Number.isSafeInteger(index) ? favorite.items[index] : null;
    if (!validFavoriteSourceMatch(item) || item.workId) return;
    const id = registerComicSourcePreview({ previewWorkId: item.previewWorkId,
      sourceId: item.sourceId, sourceName: item.sourceName, path: item.path,
      title: item.title, cover: item.cover, favorite: true });
    if (!id || !ctx?.openFeatureTitle) {
      favorite.error = t("This source preview is unavailable.");
      paintFavorites();
      return;
    }
    void Promise.resolve(ctx.openFeatureTitle({ feature: "comics", item: id }))
      .catch((error) => {
        if (active()) { favorite.error = String(error?.message || t("Could not open this title.")); paintFavorites(); }
      });
  }, { signal: controller.signal });
  const win = holder.ownerDocument.defaultView;
  win?.addEventListener("lvl:pull-refresh", () => { if (active()) submit({ retryFavorites: true }); }, { signal: controller.signal });
  holder.ownerDocument.addEventListener("comics:adult-filter-change", (event) => {
    if (!active()) return;
    showAdult = event.detail?.showAdult === true;
    render();
    // Refetch because the server filters adult results before sending pages.
    submit();
  }, { signal: controller.signal });

  void comicsApi.settings().then((saved) => {
    if (!active()) return;
    showAdult = saved?.showAdult === true;
    render();
  }).catch(() => { /* Keep explicit-name protection without misreporting the saved preference. */ });
  void load();
  refreshFavoriteQuery();
  refreshSavedQuery();
  return () => {
    disposed = true;
    filterSheet.dispose();
    ++revision;
    favorite.controller?.abort();
    controller.abort();
    disposeCatalogArtwork(grid);
  };
}
