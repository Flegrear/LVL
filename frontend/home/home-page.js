// Home: rows, hero and catalog loading.
import {
  bindHero, bindShelves, buttonMarkup, cardLibraryActionMarkup, cardMarkup, emptyMarkup,
  captureMountedMarkup, heroDetailsButtonMarkup, heroLibraryButtonMarkup, heroMarkup, markupSignature,
  mountedMarkupMatches, refreshImages, setActiveTab,
  shelfMarkup, shelfScrollLeft, forgetShelfScrolls, skeletonHeroMarkup, skeletonShelfMarkup, toast,
} from "../ui/ui.js";
import {
  buildHomeFeed, catalogCardItem, categoryNoun, heroSlideItem, indexCatalogSeries, libraryCategory,
  libraryRecommendations, savedWhen,
} from "../catalog/home-feed.js";
import { animeBrowser, clientFeatures, homeBrowseCategory, state } from "../../app.js";
import { $ } from "../app/dom.js";
import { fetchJson } from "../app/http.js";
import { renderWatchChapters } from "../watch/watch-page.js";
import { libraryArtCached } from "../watch/episode-navigation.js";
import {
  addCatalogPlaceholder, buildLibrarySeries, librarySeriesChapterCount,
} from "../library/library-data.js";
import { libraryCardImage, renderLibrary } from "../library/library-page.js";
import { openHomeTitle, openLibrarySeries, prefetchTitleMeta, savedTitleBadge } from "../title/title-page.js";
import { animeBrowserMarkup, loadAnimeBrowser, renderAnimeBrowserResults } from "./anime-browser.js";
import { homeTitleIndex, replaceHomeTitleIndex } from "../catalog/home-title-index.js";
import { tvVideoItems } from "../tv/tv-watch-only.js";
export { homeTitleIndex } from "../catalog/home-title-index.js";

export const HOME_CATALOG_REFRESH_MS = 10 * 60 * 1000;
let homeCatalogLoadPromise = null;
let homeCatalogQueuedLoad = null;
let homeCatalogQueuedForce = false;
let homeCatalogQueuedRotate = false;
let homeCatalogEpoch = 0;

let homeHeroController = null;
let homeCatalogError = "";
// The saved lists are showing because fetching fresh ones failed.
let homeCatalogSavedOnly = false;
let homeSavedRefresh = null;
let homeSavedRefreshEpoch = 0;
let homeSavedRefreshAt = 0;
let homeRenderedCategory = "";
let homeSavedPlace = null;
let mountedLibraryRecommendations = null;
// Keep the already mounted shelves when an unchanged catalog is revisited.
// Retaining their DOM avoids decoding/reflowing hundreds of cards on Android,
// and preserves the viewer's row scroll, focused action and current hero slide.
let mountedHomeMarkup = null;
// A newly shown tab builds this many rows before its first paint; the rest
// follow in the next task (see renderHome).
const HOME_FIRST_ROWS = 3;
const HOME_ROWS_PER_TASK = 4;
let homeRowsTask = 0;

// Hovering or focusing a card for a moment starts loading its details (see
// prefetchTitleMeta), so opening it rarely waits for the catalog.
let homePrefetchTimer = 0;
const homePrefetchContainers = new WeakSet();
function queueHomeTitlePrefetch(event) {
  window.clearTimeout(homePrefetchTimer);
  const id = event.target.closest?.("[data-title-id]")?.dataset.titleId;
  if (id) homePrefetchTimer = window.setTimeout(() => {
    if ($("#view-home")?.classList.contains("is-active")) prefetchTitleMeta(homeTitleIndex.get(id));
  }, 150);
}
function installHomePrefetch(hero, rows) {
  for (const container of [hero, rows]) {
    if (homePrefetchContainers.has(container)) continue;
    homePrefetchContainers.add(container);
    container.addEventListener("pointerover", queueHomeTitlePrefetch, { passive: true });
    container.addEventListener("focusin", queueHomeTitlePrefetch);
  }
}

function rebuildHomeTitleIndex() {
  replaceHomeTitleIndex(state.homeCatalog);
}

function homeLibraryItems(librarySeries) {
  const animeIds = new Set((state.homeCatalog.anime || []).map((meta) => meta.id).filter(Boolean));
  return librarySeries.map((series) => {
    const chapters = librarySeriesChapterCount(series);
    const unit = series.type === "movie" ? "video" : "episode";
    return {
      key: series.routeKey || series.key,
      title: series.title,
      ...libraryCardImage(series),
      type: series.type,
      mediaKind: libraryCategory(series, { animeIds, details: libraryArtCached(series) }),
      catalogId: series.catalogId || "",
      meta: [series.type === "movie" ? "Movie" : "Series", chapters ? `${chapters} ${unit}${chapters === 1 ? "" : "s"}` : "No sources yet"],
    };
  });
}

// Home cards show only the title below the artwork; the Top 10 row has no
// position tags (its order is the ranking).
function homeRowMarkup(row, { category, isInLibrary }) {
  const id = `home-row-${row.id}`;
  if (row.variant === "library") {
    return shelfMarkup({
      id,
      title: row.title,
      subtitle: row.subtitle,
      cards: row.items.map((item) => cardMarkup(item, { actions: false, primaryAction: "library", nameOnly: true })),
    });
  }
  return shelfMarkup({
    id,
    title: row.title,
    subtitle: row.subtitle,
    variant: row.variant,
    cards: row.items.map((meta) => cardMarkup(catalogCardItem(meta, { category, detailed: row.variant === "wide" }), {
      variant: row.variant,
      inLibrary: isInLibrary(meta),
      nameOnly: true,
    })),
  });
}

function homeHeroSlides(hero, findSaved) {
  return hero.map((meta) => {
    const match = findSaved(meta);
    return {
      ...heroSlideItem(meta),
      actions: [heroLibraryButtonMarkup(Boolean(match), savedTitleBadge(match)?.label), heroDetailsButtonMarkup()],
    };
  });
}

function addHomeTitleToLibrary(meta) {
  const entry = addCatalogPlaceholder(meta, { aliases: [meta.name], externalSource: "HOME" });
  if (!entry) return;
  markHomeTitleInLibrary(meta);
  toast(`${meta.name} added to your Library`);
  if ($("#view-library")?.classList.contains("is-active")) renderLibrary();
}

// Flip every card and hero button for this title to the saved state without re-rendering rows.
export function markHomeTitleInLibrary(meta) {
  if (!meta?.id) return;
  document.querySelectorAll(`[data-title-id="${CSS.escape(meta.id)}"]`).forEach((holder) => {
    holder.classList.add("is-in-library");
    const slot = holder.querySelector('[data-ui-slot="library"]');
    if (slot) {
      const hadFocus = slot.contains(document.activeElement);
      slot.innerHTML = cardLibraryActionMarkup(meta.name, true);
      if (hadFocus) slot.querySelector("button")?.focus();
    }
    const heroButton = holder.querySelector('[data-ui-slot="hero-library"]');
    if (heroButton) {
      const hadFocus = heroButton === document.activeElement;
      heroButton.outerHTML = heroLibraryButtonMarkup(true);
      if (hadFocus) holder.querySelector('[data-ui-slot="hero-library"]')?.focus();
    }
  });
}

// One delegated handler for Home and "Recommended next": cards, hero buttons and retry.
export function handleCatalogCardAction(event) {
  const trigger = event.target.closest("[data-ui-action]");
  if (!trigger || !event.currentTarget.contains(trigger)) return;
  const action = trigger.dataset.uiAction;
  if (action === "retry") {
    void loadHomeCatalog({ force: true });
    return;
  }
  if (action === "retry-saved") {
    trigger.disabled = true;
    void refreshSavedHomeCatalog({ manual: true }).finally(() => { if (trigger.isConnected) trigger.disabled = false; });
    return;
  }
  const holder = trigger.closest("[data-title-id], [data-series-key]");
  if (!holder) return;
  if (!holder.dataset.titleId) {
    openLibrarySeries(holder.dataset.seriesKey);
    return;
  }
  const meta = homeTitleIndex.get(holder.dataset.titleId);
  if (!meta) return;
  if (action === "add") addHomeTitleToLibrary(meta);
  else openHomeTitle(meta);
}

export function renderLibraryRecommendations(seriesGroups = buildLibrarySeries()) {
  const section = $("#library-recommendations");
  if (!section) return;
  if (!state.homeLoaded) {
    mountedLibraryRecommendations = null;
    section.innerHTML = homeCatalogError
      ? shelfMarkup({
        id: "library-recommended",
        title: "Recommended next",
        empty: emptyMarkup({ title: "Recommendations unavailable", text: "The catalog could not be loaded. Try again from Home.", compact: true }),
      })
      : skeletonShelfMarkup({ count: 8 });
    return;
  }
  const findSaved = indexCatalogSeries(seriesGroups);
  const isInLibrary = (meta) => Boolean(findSaved(meta));
  const picks = libraryRecommendations(state.homeCatalog, { seed: state.homeCatalog.seed, isInLibrary });
  const markup = shelfMarkup({
    id: "library-recommended",
    title: "Recommended next",
    cards: picks.map((meta) => cardMarkup(catalogCardItem(meta), { inLibrary: false })),
    empty: emptyMarkup({ title: "No new recommendations", compact: true }),
  });
  const signature = markupSignature(markup);
  if (mountedMarkupMatches(mountedLibraryRecommendations, section, signature)) return;
  section.innerHTML = markup;
  mountedLibraryRecommendations = captureMountedMarkup(section, signature);
  bindShelves(section);
  refreshImages(section);
}

function renderHomeLoading(hero, rows) {
  mountedHomeMarkup = null;
  homeHeroController?.destroy();
  homeHeroController = null;
  homeRenderedCategory = "";
  hero.hidden = false;
  hero.innerHTML = skeletonHeroMarkup();
  rows.setAttribute("aria-busy", "true");
  rows.innerHTML = `<p class="ui-visually-hidden">Loading the catalog…</p>${skeletonShelfMarkup()}${skeletonShelfMarkup()}${skeletonShelfMarkup()}`;
}

function renderHomeError(hero, rows, message) {
  mountedHomeMarkup = null;
  homeHeroController?.destroy();
  homeHeroController = null;
  homeRenderedCategory = "";
  hero.hidden = true;
  hero.innerHTML = "";
  rows.removeAttribute("aria-busy");
  const detail = String(message || "The catalog service did not respond.").trim();
  rows.innerHTML = emptyMarkup({
    icon: "alert",
    title: "Couldn't load the catalog",
    text: /[.!?]$/.test(detail) ? detail : `${detail}.`,
    action: buttonMarkup({ label: "Try again", icon: "refresh", attrs: { "data-ui-action": "retry" } }),
  });
}

// Re-renders of the same category (background refresh, sources added from search) should not
// throw the viewer back to the start of every row or to the first hero slide.
function captureHomePlace(hero, rows) {
  const saved = homeSavedPlace;
  homeSavedPlace = null;
  const place = { tracks: new Map(), heroTitleId: "", focus: null };
  if (homeRenderedCategory !== homeBrowseCategory) return place;
  // Positions are recorded as rows scroll (ui.js), so this reads no layout.
  // Hiding the view resets the live scroll but not the record.
  rows.querySelectorAll(".ui-shelf[id]").forEach((shelf) => {
    const left = shelfScrollLeft(shelf);
    if (left > 0) place.tracks.set(shelf.id, left);
  });
  // Rows replaced while Home was hidden keep the snapshot taken on leave.
  if (!place.tracks.size && saved) saved.tracks.forEach((left, id) => place.tracks.set(id, left));
  place.heroTitleId = hero.querySelector(".ui-hero__slide.is-active")?.dataset.titleId || saved?.heroTitleId || "";
  const active = document.activeElement;
  const holder = active?.closest?.("[data-title-id], [data-series-key]");
  if (holder && (rows.contains(active) || hero.contains(active))) {
    place.focus = {
      shelfId: active.closest(".ui-shelf[id]")?.id || "",
      titleId: holder.dataset.titleId || "",
      seriesKey: holder.dataset.seriesKey || "",
      action: active.dataset.uiAction || "",
    };
  }
  return place;
}

// Remember where Home is before another view replaces it.
export function saveHomePlace() {
  homeSavedPlace = captureHomePlace($("#home-hero"), $("#home-rows"));
}

// Tabs keep their rendered content while another tab shows: switching back to a
// tab whose markup is unchanged moves its nodes back in instead of parsing them
// again. Only an intact render (nothing has changed it since) is kept, and rows
// start from the beginning again, as they did when tabs were rebuilt.
const homeTabCache = new Map();
function stashHomeTab(hero, rows) {
  const category = homeRenderedCategory;
  const mounted = mountedHomeMarkup;
  mountedHomeMarkup = null;
  if (!category || !mounted?.rows || !mounted.hero
    || !mountedMarkupMatches(mounted.rows, rows, mounted.rows.signature)
    || !mountedMarkupMatches(mounted.hero, hero, mounted.hero.signature, { allowEmpty: true })) return;
  forgetShelfScrolls(rows);
  const keep = (container) => {
    const fragment = document.createDocumentFragment();
    fragment.append(...container.childNodes);
    return fragment;
  };
  homeTabCache.set(category, { rowsSignature: mounted.rows.signature, heroSignature: mounted.hero.signature, hero: keep(hero), rows: keep(rows) });
}

function restoreHomePlace(place, hero, feed) {
  if (place.heroTitleId && homeHeroController) {
    const index = feed.hero.findIndex((meta) => meta.id === place.heroTitleId);
    if (index > 0) homeHeroController.go(index);
  }
  place.tracks.forEach((left, id) => {
    const track = document.getElementById(id)?.querySelector(":scope > .ui-shelf__track");
    if (track) track.scrollLeft = left;
  });
  const focus = place.focus;
  if (!focus) return;
  const scope = focus.shelfId ? document.getElementById(focus.shelfId) : hero;
  const selector = focus.titleId ? `[data-title-id="${CSS.escape(focus.titleId)}"]` : `[data-series-key="${CSS.escape(focus.seriesKey)}"]`;
  const holder = scope?.querySelector(selector);
  const target = holder?.querySelector(`[data-ui-action="${CSS.escape(focus.action)}"]`)
    || holder?.querySelector("[data-ui-action]");
  target?.focus({ preventScroll: true });
}

export function renderHome() {
  const hero = $("#home-hero");
  const rows = $("#home-rows");
  if (!hero || !rows) return;
  // Every route back to Home (switchView → loadHomeCatalog) renders it, so skip hidden renders.
  // They would also lose row scroll positions, which can't be restored on a hidden view.
  if (!$("#view-home")?.classList.contains("is-active")) return;
  installHomePrefetch(hero, rows);
  setActiveTab($("#home-tabs"), homeBrowseCategory);
  $("#home-panel")?.setAttribute("aria-labelledby", `home-tab-${homeBrowseCategory}`);
  $("#home-topbar")?.classList.toggle("is-solid", window.scrollY > 24);
  // A feature category (Comics…) renders its own hero and rows, without the video catalog.
  const homePage = $("#view-home");
  if (typeof clientFeatures !== "undefined" && clientFeatures.homeCategoryIds.includes(homeBrowseCategory)) {
    homeHeroController?.destroy();
    homeHeroController = null;
    if (homeRenderedCategory !== homeBrowseCategory) stashHomeTab(hero, rows);
    mountedHomeMarkup = null;
    rows.removeAttribute("aria-busy");
    if (homePage) homePage.dataset.featureCategory = homeBrowseCategory;
    clientFeatures.showHomeCategory(homeBrowseCategory, { hero, rows });
    homeRenderedCategory = homeBrowseCategory;
    return;
  }
  if (homePage) delete homePage.dataset.featureCategory;
  if (!state.homeLoaded) {
    if (homeCatalogError) renderHomeError(hero, rows, homeCatalogError);
    else renderHomeLoading(hero, rows);
    return;
  }
  const place = captureHomePlace(hero, rows);
  const librarySeries = buildLibrarySeries();
  const findSaved = indexCatalogSeries(librarySeries);
  const isInLibrary = (meta) => Boolean(findSaved(meta));
  const feed = buildHomeFeed(state.homeCatalog, {
    category: homeBrowseCategory,
    seed: state.homeCatalog.seed,
    isInLibrary,
    library: homeLibraryItems(librarySeries),
  });
  const heroHtml = heroMarkup(homeHeroSlides(feed.hero, findSaved));
  const rowMarkup = feed.rows.map((row) => homeRowMarkup(row, { category: feed.category, isInLibrary }));
  if (feed.category === "anime") {
    const topIndex = feed.rows.findIndex((row) => row.id === "top-anime");
    if (topIndex >= 0) rowMarkup[topIndex] = animeBrowserMarkup();
    else rowMarkup.unshift(animeBrowserMarkup());
  }
  const rowsHtml = homeSavedNoteMarkup() + (feed.rows.length || feed.category === "anime"
    ? rowMarkup.join("")
    : emptyMarkup({
      icon: "film",
      title: `No ${categoryNoun(feed.category)} to show`,
      text: "The catalog came back empty. Try again in a moment.",
      action: buttonMarkup({ label: "Try again", icon: "refresh", attrs: { "data-ui-action": "retry" } }),
    }));
  const rowsSignature = markupSignature(rowsHtml);
  const heroSignature = markupSignature(heroHtml);
  if (homeRenderedCategory === feed.category
    && mountedMarkupMatches(mountedHomeMarkup?.rows, rows, rowsSignature)
    && mountedMarkupMatches(mountedHomeMarkup?.hero, hero, heroSignature, { allowEmpty: true })
    && (!feed.hero.length || homeHeroController)) {
    rows.removeAttribute("aria-busy");
    restoreHomePlace(place, hero, feed);
    return;
  }
  if (homeRenderedCategory !== feed.category) {
    homeHeroController?.destroy();
    homeHeroController = null;
    stashHomeTab(hero, rows);
  }
  homeHeroController?.destroy();
  const cached = homeTabCache.get(feed.category);
  homeTabCache.delete(feed.category);
  const task = ++homeRowsTask;
  let later = [];
  if (cached && cached.rowsSignature === rowsSignature && cached.heroSignature === heroSignature) {
    // The same content this tab showed before: reuse its nodes, parsed once.
    hero.replaceChildren(cached.hero);
    rows.replaceChildren(cached.rows);
  } else {
    hero.innerHTML = heroHtml;
    // A new tab (or the first Home) builds only the rows on its first screen
    // now and adds the rest right after that paints. A refresh of the shown
    // tab keeps building all rows at once, so its scroll position holds. The
    // anime browser always comes in the first part (its results render now).
    const browserAt = feed.category === "anime" ? rowMarkup.findIndex((markup) => markup.includes('id="anime-browser"')) : -1;
    const first = Math.max(HOME_FIRST_ROWS, browserAt + 1);
    const split = homeRenderedCategory !== feed.category && (feed.category !== "anime" || browserAt >= 0)
      && rowMarkup.length > first + 1;
    if (split) {
      rows.innerHTML = rowMarkup.slice(0, first).join("");
      later = rowMarkup.slice(first);
    } else rows.innerHTML = rowsHtml;
  }
  hero.hidden = feed.hero.length === 0;
  homeHeroController = feed.hero.length ? bindHero(hero) : null;
  rows.removeAttribute("aria-busy");
  mountedHomeMarkup = later.length ? null : {
    rows: captureMountedMarkup(rows, rowsSignature),
    hero: captureMountedMarkup(hero, heroSignature),
  };
  bindShelves(rows);
  refreshImages(hero);
  refreshImages(rows);
  restoreHomePlace(place, hero, feed);
  homeRenderedCategory = feed.category;
  if (later.length) {
    // A few rows per task, so a click while they arrive is not held up.
    const step = () => {
      if (task !== homeRowsTask || !rows.isConnected || homeRenderedCategory !== feed.category
        || !$("#view-home")?.classList.contains("is-active")) return;
      rows.insertAdjacentHTML("beforeend", later.splice(0, HOME_ROWS_PER_TASK).join(""));
      bindShelves(rows);
      refreshImages(rows);
      if (later.length) { setTimeout(step, 0); return; }
      mountedHomeMarkup = {
        rows: captureMountedMarkup(rows, rowsSignature),
        hero: captureMountedMarkup(hero, heroSignature),
      };
    };
    requestAnimationFrame(() => setTimeout(step, 0));
  }
  if (feed.category === "anime") {
    renderAnimeBrowserResults();
    if (!animeBrowser.loaded && !animeBrowser.loading) void loadAnimeBrowser();
  }
}

export async function loadHomeCatalog({ force = false, rotate = false, skipFreshLibraryRecommendations = false } = {}) {
  if (homeCatalogLoadPromise) {
    if (force || rotate) {
      // Concurrent manual refreshes share one follow-up request. A request
      // during the initial load is never silently swallowed by that old GET.
      homeCatalogQueuedForce ||= force;
      homeCatalogQueuedRotate ||= rotate;
      if (!homeCatalogQueuedLoad) {
        homeCatalogQueuedLoad = homeCatalogLoadPromise.catch(() => {}).then(() => {
          const nextForce = homeCatalogQueuedForce;
          const nextRotate = homeCatalogQueuedRotate;
          homeCatalogQueuedForce = false;
          homeCatalogQueuedRotate = false;
          homeCatalogQueuedLoad = null;
          return loadHomeCatalog({ force: nextForce, rotate: nextRotate });
        });
      }
      return homeCatalogQueuedLoad;
    }
    if (!state.homeLoaded && $("#view-home")?.classList.contains("is-active")) renderHome();
    return homeCatalogLoadPromise;
  }
  if (state.homeLoaded && rotate && !force) {
    state.homeCatalog.seed = (Number(state.homeCatalog.seed) || 0) + 1;
    if ($("#view-home")?.classList.contains("is-active")) renderHome();
    if ($("#view-library")?.classList.contains("is-active")) renderLibraryRecommendations();
    toast("Fresh picks shuffled in");
    return;
  }
  const fresh = state.homeLoaded && Date.now() - state.homeCatalogUpdatedAt < HOME_CATALOG_REFRESH_MS;
  if (fresh && !force) {
    if ($("#view-home")?.classList.contains("is-active")) renderHome();
    if (!skipFreshLibraryRecommendations && $("#view-library")?.classList.contains("is-active")) renderLibraryRecommendations();
    return;
  }
  if (!state.homeLoaded) {
    homeCatalogError = "";
    if ($("#view-home")?.classList.contains("is-active")) renderHome();
  }
  const epoch = ++homeCatalogEpoch;
  homeCatalogLoadPromise = (async () => {
    try {
      const data = await fetchJson("/api/catalog/home");
      if (epoch !== homeCatalogEpoch) return;
      if (!data.stale) homeCatalogSavedOnly = false;
      applyHomeCatalog(data, { rotate });
      // Saved lists (just after a start, or while Cinemeta fails): ask for
      // fresh ones now instead of in ten minutes.
      if (data.stale && epoch === homeCatalogEpoch) void refreshSavedHomeCatalog();
    } catch (error) {
      if (epoch !== homeCatalogEpoch) return;
      if (state.homeLoaded) {
        toast(error.message || "Could not refresh the Home catalog", { tone: "error" });
      } else {
        homeCatalogError = error.message || "Could not load the Home catalog.";
        if ($("#view-home")?.classList.contains("is-active")) renderHome();
        if ($("#view-library")?.classList.contains("is-active")) renderLibraryRecommendations();
      }
    }
  })().finally(() => {
    homeCatalogLoadPromise = null;
  });
  return homeCatalogLoadPromise;
}

// keepSeed: the rows keep their order where the lists didn't change.
function applyHomeCatalog(data, { rotate = false, keepSeed = false } = {}) {
  const seed = keepSeed && state.homeLoaded ? state.homeCatalog.seed
    : (Number(data.seed) || Math.floor(Date.now() / HOME_CATALOG_REFRESH_MS)) + (rotate ? 1 : 0);
  state.homeCatalog = {
    movies: tvVideoItems(data.movies),
    series: tvVideoItems(data.series),
    anime: tvVideoItems(data.anime),
    seed,
    stale: Boolean(data.stale),
    partial: Boolean(data.partial),
    generatedAt: Number(data.generatedAt) || 0,
  };
  rebuildHomeTitleIndex();
  homeCatalogError = "";
  state.homeLoaded = true;
  state.homeCatalogUpdatedAt = Date.now();
  if ($("#view-home")?.classList.contains("is-active")) renderHome();
  if ($("#view-watch")?.classList.contains("is-active")) renderWatchChapters();
  if ($("#view-library")?.classList.contains("is-active")) renderLibrary();
}

// One request that skips the server's saved copy. If Cinemeta still doesn't
// answer, Home keeps the saved lists and says so (homeSavedNoteMarkup).
function refreshSavedHomeCatalog({ manual = false } = {}) {
  if (homeSavedRefresh) {
    if (homeSavedRefreshEpoch === homeCatalogEpoch) return homeSavedRefresh;
    // A normal request superseded the background one. Allow one follow-up
    // after it drains; it cannot publish or block a newer stale snapshot forever.
    const requestedEpoch = homeCatalogEpoch;
    return homeSavedRefresh.then(() => requestedEpoch === homeCatalogEpoch
      && (manual || state.homeCatalog?.stale) ? refreshSavedHomeCatalog({ manual: true }) : undefined);
  }
  if (!manual && Date.now() - homeSavedRefreshAt < 60_000) return Promise.resolve();
  homeSavedRefreshAt = Date.now();
  const epoch = homeSavedRefreshEpoch = ++homeCatalogEpoch;
  homeSavedRefresh = (async () => {
    try {
      const data = await fetchJson("/api/catalog/home?refresh=1");
      if (epoch !== homeCatalogEpoch) return;
      homeCatalogSavedOnly = Boolean(data.stale);
      applyHomeCatalog(data, { keepSeed: true });
    } catch {
      if (epoch !== homeCatalogEpoch) return;
      homeCatalogSavedOnly = true;
      if ($("#view-home")?.classList.contains("is-active")) renderHome();
    }
  })().finally(() => { homeSavedRefresh = null; });
  return homeSavedRefresh;
}

function homeSavedNoteMarkup() {
  if (!homeCatalogSavedOnly || !state.homeCatalog?.stale) return "";
  return `<p class="home-saved-note" role="status">Showing titles saved ${savedWhen(state.homeCatalog.generatedAt)}. Cinemeta isn't answering right now.`
    + ` ${buttonMarkup({ label: "Try again", size: "sm", variant: "ghost", attrs: { "data-ui-action": "retry-saved" } })}</p>`;
}
