// Home's anime browser.
import { artworkFallback, escapeHtml, refreshImages } from "../ui/ui.js";
import { savedWhen } from "../catalog/home-feed.js";
import {
  animeCatalogCombinedSearchNames, animeCatalogRootSearchNames, animeCatalogSearchNames,
  animeCatalogSubtitleSearchNames, resolveUniqueAnimeSearchBatch,
  verifiedAnimeCatalogMatch, verifiedAnimeLibraryCatalogMatch,
} from "../catalog/anime-catalog-match.js";
import { animeBrowser, homeBrowseCategory } from "../../app.js";
import { $ } from "../app/dom.js";
import { fetchJson, postJson } from "../app/http.js";
import { navigationRouteEpoch, viewActive } from "../app/navigation.js";
import { buildLibrarySeries } from "../library/library-data.js";
import { openTitlePage } from "../title/title-page.js";
import { homeTitleIndex } from "../catalog/home-title-index.js";

const animeBrowserTitleCache = new Map();
const ANIME_TITLE_CACHE_LIMIT = 150;
const ANIME_TITLE_CACHE_TTL_MS = 10 * 60_000;
function makeAnimeBrowserTitleCacheRoom() {
  if (animeBrowserTitleCache.size < ANIME_TITLE_CACHE_LIMIT) return true;
  // Pending owners cannot be evicted: hover and click must share their work.
  for (const [key, record] of animeBrowserTitleCache) {
    if (!record.pending) {
      animeBrowserTitleCache.delete(key);
      return true;
    }
  }
  return false;
}
let openingMedia = null;
export let animeBrowserPrefetchTimer = null;

function animeBrowserExactCatalogMatch(media, candidates = []) {
  return verifiedAnimeCatalogMatch(media, candidates);
}

// AniList IDs are not IMDb IDs. Resolve only exact English/romaji aliases, reusing
// a known local catalog ID first and sharing pending lookups across hover and click.
// A Kitsu or MyAnimeList card has its own key; its `id` is an AniList ID or null.
export function resolveAnimeBrowserCatalog(media) {
  const key = media.key ? String(media.key) : Number(media.id);
  const cached = animeBrowserTitleCache.get(key);
  if (cached && (cached.pending || cached.until > Date.now())) return cached.promise;
  if (cached) animeBrowserTitleCache.delete(key);
  const linkedLibrary = buildLibrarySeries();
  const local = verifiedAnimeLibraryCatalogMatch(media, linkedLibrary)
    || animeBrowserExactCatalogMatch(media, [
    ...homeTitleIndex.values(),
    ...linkedLibrary.filter((series) => series.catalogId).map((series) => ({
      id: series.catalogId, name: series.title,
      type: series.type === "movie" ? "movie" : "series",
    })),
  ]);
  if (local) {
    const promise = Promise.resolve(local);
    if (makeAnimeBrowserTitleCacheRoom())
      animeBrowserTitleCache.set(key, { promise, pending: false, until: Date.now() + ANIME_TITLE_CACHE_TTL_MS });
    return promise;
  }
  const distinctNames = animeCatalogSearchNames(media);
  if (!distinctNames.length) return Promise.reject(new Error("This title has no searchable name."));
  // At capacity, only existing work and local matches are admitted. A new
  // click can retry after a pending lookup settles; prefetch already ignores errors.
  if (!makeAnimeBrowserTitleCacheRoom()) {
    const error = new Error("The catalog is busy. Please try again in a moment.");
    error.code = "CATALOG_BUSY";
    return Promise.reject(error);
  }
  // Wait for every alias in the same batch. Two different known IMDb IDs
  // cannot be decided by which HTTP response happens to arrive first.
  const searchNames = (names) => resolveUniqueAnimeSearchBatch(media, names, async (title) => {
    const response = await fetchJson(`/api/catalog/search?q=${encodeURIComponent(title)}`);
    return response.results || [];
  });
  const promise = searchNames(distinctNames).catch(async (originalError) => {
    if (originalError.code !== "CATALOG_NO_MATCH") throw originalError;
    const roots = animeCatalogRootSearchNames(media);
    // Some providers omit the original series from sequel-title searches.
    // Query the show's root only when both primary aliases failed.
    if (roots.length) {
      try { return await searchNames(roots); }
      catch (rootError) { if (rootError.code !== "CATALOG_NO_MATCH") throw rootError; }
    }
    // Cross-language combinations and shortened romanized subtitles can
    // retrieve the original IMDb series when provider token matching fails.
    // Neither search expression becomes a trusted identity alias.
    const alternateQueries = [...animeCatalogSubtitleSearchNames(media), ...animeCatalogCombinedSearchNames(media)];
    if (alternateQueries.length) {
      try { return await searchNames(alternateQueries); }
      catch (alternateError) { if (alternateError.code !== "CATALOG_NO_MATCH") throw alternateError; }
    }
    throw new Error("No verified LVL catalog match found for this anime.");
  });
  const record = { promise, pending: true, until: 0 };
  animeBrowserTitleCache.set(key, record);
  promise.then(() => {
    if (animeBrowserTitleCache.get(key) !== record) return;
    record.pending = false;
    record.until = Date.now() + ANIME_TITLE_CACHE_TTL_MS;
  }, () => {
    if (animeBrowserTitleCache.get(key) === record) animeBrowserTitleCache.delete(key);
  });
  return promise;
}
const animeBrowserSelect = (label, name, values, hidden = false) => `<label${hidden ? " hidden" : ""}>${label}<select name="${name}">${values.map(([value, title]) =>
  `<option value="${escapeHtml(value)}"${String(animeBrowser.filters[name]) === String(value) ? " selected" : ""}>${escapeHtml(title)}</option>`).join("")}</select></label>`;
// AniList cards keep their AniList ID as the key; Kitsu and MyAnimeList cards send one.
const animeBrowserItemKey = (item) => String(item?.key || item?.id);
export function animeBrowserMarkup() {
  return `<section class="anime-browser" id="anime-browser" aria-label="Anime discovery">
    ${animeBrowserFormMarkup()}
    <p id="anime-browser-status" class="anime-browser-status" role="status" aria-live="polite"></p>
    <div id="anime-browser-results" class="anime-browser-grid"></div>
    <div class="anime-browser-footer"><button id="anime-browser-more" type="button" class="ui-btn ui-btn--secondary" hidden>Load more</button></div>
  </section>`;
}
// What each source can filter by. A hidden filter keeps its value (it is sent and
// ignored), so it is back when the user returns to a source that has it.
const ANIME_BROWSER_SOURCES = {
  anilist: { name: "AniList", hide: [], drop: {} },
  kitsu: { name: "Kitsu", hide: ["season"], drop: { sort: ["TRENDING_DESC"], format: ["TV_SHORT"], status: ["HIATUS"] } },
  mal: { name: "MyAnimeList", hide: [], drop: { sort: ["TRENDING_DESC"], format: ["TV_SHORT"], status: ["HIATUS"] } },
};
function animeBrowserSourceInfo() {
  return ANIME_BROWSER_SOURCES[animeBrowser.filters.source] || ANIME_BROWSER_SOURCES.anilist;
}
function animeBrowserFormMarkup() {
  return `<form id="anime-browser-form" class="anime-browser-filters" role="search">${animeBrowserFormFields()}</form>`;
}
function animeBrowserFormFields() {
  const year = new Date().getFullYear();
  const source = animeBrowserSourceInfo();
  const only = (name, values) => values.filter(([value]) => !source.drop[name]?.includes(value));
  const years = [["all", "All years"], ...Array.from({ length: year - 1940 + 2 }, (_, index) => [String(year + 1 - index), String(year + 1 - index)])];
  const seasons = [["", "All seasons"], ...["WINTER", "SPRING", "SUMMER", "FALL"].map((season) => [season, season[0] + season.slice(1).toLowerCase()])];
  return `
      <label>Search <input name="search" type="search" enterkeyhint="search" placeholder="Anime title" maxlength="90" value="${escapeHtml(animeBrowser.filters.search)}" /></label>
      ${animeBrowserSelect("Year", "year", years)}
      ${animeBrowserSelect("Season", "season", seasons, source.hide.includes("season"))}
      ${animeBrowserSelect("Rank by", "sort", only("sort", [["POPULARITY_DESC", "Most popular"], ["SCORE_DESC", "Highest rated"], ["TRENDING_DESC", "Trending"], ["START_DATE_DESC", "Newest"]]))}
      ${animeBrowserSelect("Format", "format", only("format", [["", "All formats"], ...["TV", "TV_SHORT", "MOVIE", "OVA", "ONA", "SPECIAL"].map((value) => [value, value.replace("_", " ")])]))}
      ${animeBrowserSelect("Status", "status", only("status", [["", "Any status"], ["RELEASING", "Airing"], ["FINISHED", "Finished"], ["NOT_YET_RELEASED", "Upcoming"], ["HIATUS", "Hiatus"]]))}
      ${animeBrowserSelect("Genre", "genre", [["", "Any genre"], ...["Action", "Adventure", "Comedy", "Drama", "Fantasy", "Horror", "Mahou Shoujo", "Mecha", "Music", "Mystery", "Psychological", "Romance", "Sci-Fi", "Slice of Life", "Sports", "Supernatural", "Thriller"].map((genre) => [genre, genre])])}
      ${animeBrowserSelect("Source", "source", Object.entries(ANIME_BROWSER_SOURCES).map(([id, { name }]) => [id, name]))}
    `;
}
// MyAnimeList answers only apps that send a client ID, which the user gets for free.
function animeBrowserMalSetupMarkup() {
  return `<div class="anime-browser-setup">
    <p class="anime-browser-setup__title">MyAnimeList needs a client ID</p>
    <p>MyAnimeList only answers apps that send a client ID. Getting one is free:</p>
    <ol>
      <li>Sign in at <a href="https://myanimelist.net/apiconfig" target="_blank" rel="noopener noreferrer">myanimelist.net/apiconfig</a> and select Create ID.</li>
      <li>Any app name and description work. For the two web addresses, http://localhost is fine.</li>
      <li>Copy the Client ID (not the Client Secret) and paste it here.</li>
    </ol>
    <form id="anime-browser-mal" class="anime-browser-setup__form">
      <input name="clientId" type="text" autocomplete="off" spellcheck="false" maxlength="128" placeholder="Client ID" aria-label="MyAnimeList client ID" />
      <button class="ui-btn ui-btn--primary ui-btn--sm" type="submit">Save</button>
    </form>
    <p class="anime-browser-setup__note">The ID stays on this computer.</p>
  </div>`;
}
export function renderAnimeBrowserResults() {
  if (!viewActive("home") || homeBrowseCategory !== "anime") return;
  const grid = $("#anime-browser-results");
  const status = $("#anime-browser-status");
  const more = $("#anime-browser-more");
  if (!grid || !status || !more) return;
  const opening = openingMedia && openingMedia.token === animeBrowser.openRequestId
    && openingMedia.epoch === navigationRouteEpoch() ? openingMedia : null;
  status.textContent = animeBrowser.error || (animeBrowser.loading ? `Loading anime from ${animeBrowserSourceInfo().name}…` : opening?.message || animeBrowser.notice || "");
  status.classList.toggle("is-error", Boolean(animeBrowser.error));
  const cards = animeBrowser.items.map((item) => {
    const key = animeBrowserItemKey(item);
    return `<button class="anime-browser-card${opening?.key === key ? " is-resolving" : ""}" type="button" data-anime-id="${escapeHtml(key)}"${opening?.key === key ? ' aria-busy="true"' : ""}>
    <span class="anime-browser-art"><img src="${escapeHtml(item.cover || artworkFallback(item.title))}" alt="" loading="lazy" decoding="async" data-fallback="poster" data-fallback-title="${escapeHtml(item.title)}"${item.coverFallback && item.coverFallback !== item.cover ? ` data-fallback-src="${escapeHtml(item.coverFallback)}"` : ""} /></span>
    <strong>${escapeHtml(item.title)}</strong>
    <span class="ui-visually-hidden">${escapeHtml([item.year, item.season && item.season[0] + item.season.slice(1).toLowerCase(), item.format, Number(item.score) > 0 && Number(item.score) <= 100 ? `${(Number(item.score) / 10).toFixed(1)}/10` : ""].filter(Boolean).join(" - "))}</span>
  </button>`;
  }).join("");
  const setup = animeBrowser.setup === "mal-client-id" && !animeBrowser.loading;
  // Keep a half-typed client ID when the grid repaints for the same setup.
  if (!(setup && grid.querySelector("#anime-browser-mal")))
    grid.innerHTML = setup ? animeBrowserMalSetupMarkup()
      : cards || (animeBrowser.loaded && !animeBrowser.loading ? '<p class="anime-browser-empty">No anime matched these filters.</p>' : "");
  more.hidden = !animeBrowser.hasNextPage || Boolean(animeBrowser.error);
  more.disabled = animeBrowser.loading;
  more.textContent = animeBrowser.loading ? "Loading…" : "Load more";
  refreshImages(grid);
}
export async function loadAnimeBrowser({ append = false } = {}) {
  const token = ++animeBrowser.requestId;
  ++animeBrowser.openRequestId;
  openingMedia = null;
  const page = append ? animeBrowser.page + 1 : 1;
  const sourceName = animeBrowserSourceInfo().name;
  animeBrowser.loading = true;
  animeBrowser.error = "";
  animeBrowser.notice = "";
  animeBrowser.setup = "";
  if (!append) { animeBrowser.items = []; animeBrowser.page = 0; animeBrowser.loaded = false; animeBrowser.hasNextPage = false; }
  renderAnimeBrowserResults();
  try {
    const params = new URLSearchParams({ ...animeBrowser.filters, page: String(page) });
    const data = await fetchJson(`/api/anime/discover?${params}`);
    if (token !== animeBrowser.requestId) return;
    const shown = new Set(append ? animeBrowser.items.map(animeBrowserItemKey) : []);
    const items = (data.items || []).filter((item) => !shown.has(animeBrowserItemKey(item)));
    animeBrowser.items = append ? [...animeBrowser.items, ...items] : items;
    animeBrowser.page = page;
    animeBrowser.hasNextPage = Boolean(data.hasNextPage);
    animeBrowser.loaded = true;
    // MyAnimeList without a client ID: the grid asks for one.
    animeBrowser.setup = data.setup || "";
    // The source didn't answer and this is the last saved answer for these filters.
    animeBrowser.notice = data.stale ? `Showing results saved ${savedWhen(data.savedAt)}. ${sourceName} isn't answering right now.` : "";
  } catch (error) {
    if (token !== animeBrowser.requestId) return;
    // MyAnimeList refused the saved client ID: ask for another one.
    if (error.code === "mal-client-id") animeBrowser.setup = "mal-client-id";
    animeBrowser.error = error.message || `Could not load ${sourceName} anime`;
  } finally {
    if (token === animeBrowser.requestId) {
      animeBrowser.loading = false;
      renderAnimeBrowserResults();
    }
  }
}
// Reads the filters from the form. A new source first gets its own filters, and
// a value it can't use becomes that filter's first choice ("Most popular").
export function applyAnimeBrowserForm(form) {
  const read = (target) => {
    const values = new FormData(target);
    for (const key of Object.keys(animeBrowser.filters)) animeBrowser.filters[key] = String(values.get(key) || "");
  };
  const before = animeBrowser.filters.source;
  read(form);
  if (animeBrowser.filters.source === before || !form.isConnected) return;
  // The same form element stays (the phone layout is bound to it); its fields change.
  const focused = form.contains(document.activeElement) ? document.activeElement.name : "";
  form.innerHTML = animeBrowserFormFields();
  read(form);
  if (focused) form.elements.namedItem(focused)?.focus?.();
}
// Saves the client ID typed in the grid's MyAnimeList setup, then loads the grid.
export async function saveAnimeBrowserMalClientId(form) {
  const clientId = String(new FormData(form).get("clientId") || "").trim();
  const status = $("#anime-browser-status");
  const button = form.querySelector('button[type="submit"]');
  const say = (text, error = false) => {
    if (!status) return;
    status.textContent = text;
    status.classList.toggle("is-error", error);
  };
  if (!clientId) return say("Paste the client ID first.", true);
  if (button) button.disabled = true;
  say("Checking the client ID with MyAnimeList…");
  try {
    await postJson("/api/anime/mal-client-id", { clientId });
    void loadAnimeBrowser();
  } catch (error) {
    say(error.message || "Could not save the client ID", true);
  } finally {
    if (button?.isConnected) button.disabled = false;
  }
}
export async function openAnimeBrowserTitle(id) {
  const key = String(id);
  const media = animeBrowser.items.find((item) => animeBrowserItemKey(item) === key);
  if (!media) return;
  const token = ++animeBrowser.openRequestId;
  const owner = {key, token, epoch: navigationRouteEpoch(), message: `Finding ${media.title} in the LVL catalog…`};
  openingMedia = owner;
  const current = () => token === animeBrowser.openRequestId && openingMedia === owner
    && owner.epoch === navigationRouteEpoch() && viewActive("home") && homeBrowseCategory === "anime";
  const status = $("#anime-browser-status");
  const card = [...($("#anime-browser-results")?.querySelectorAll("[data-anime-id]") || [])]
    .find((item) => item.dataset.animeId === key);
  card?.classList.add("is-resolving");
  card?.setAttribute("aria-busy", "true");
  if (status) {
    status.classList.remove("is-error");
    status.textContent = owner.message;
  }
  try {
    const match = await resolveAnimeBrowserCatalog(media);
    if (!current()) return;
    openTitlePage({ id: match.id, type: match.type, meta: match });
  } catch (error) {
    if (current() && status?.isConnected) {
      status.textContent = error.message || "Could not open anime";
      status.classList.add("is-error");
    }
  } finally {
    // An older click must not clear the same card's newer pending feedback.
    if (openingMedia === owner || openingMedia?.key !== key || !card?.isConnected) {
      card?.classList.remove("is-resolving");
      card?.removeAttribute("aria-busy");
    }
    if (openingMedia === owner) {
      openingMedia = null;
      if (status?.isConnected && status.textContent === owner.message) status.textContent = animeBrowser.notice || "";
      // A rerender can replace the original card during the lookup. Retire the
      // current card without erasing an error message set by the catch above.
      const latest = [...($("#anime-browser-results")?.querySelectorAll("[data-anime-id]") || [])]
        .find((item) => item.dataset.animeId === key);
      latest?.classList.remove("is-resolving");
      latest?.removeAttribute("aria-busy");
    }
  }
}
// Prefetch only after the pointer settles on a card; keyboard focus works too.
function queueAnimeBrowserPrefetch(event) {
  if (event.type === "pointerover" && !["mouse", "pen"].includes(event.pointerType)) return;
  const card = event.target.closest?.("[data-anime-id]");
  if (!card || !viewActive("home") || homeBrowseCategory !== "anime") return;
  window.clearTimeout(animeBrowserPrefetchTimer);
  const epoch = navigationRouteEpoch();
  animeBrowserPrefetchTimer = window.setTimeout(() => {
    animeBrowserPrefetchTimer = null;
    if (epoch !== navigationRouteEpoch() || !viewActive("home") || homeBrowseCategory !== "anime") return;
    const media = animeBrowser.items.find((item) => animeBrowserItemKey(item) === card.dataset.animeId);
    if (media && card.isConnected) void resolveAnimeBrowserCatalog(media).catch(() => {});
  }, 220);
}
export function wireAnimeBrowserPrefetch() {
  $("#home-rows")?.addEventListener("pointerover", queueAnimeBrowserPrefetch);
  $("#home-rows")?.addEventListener("focusin", queueAnimeBrowserPrefetch);
  $("#home-rows")?.addEventListener("pointerout", (event) => {
    const card = event.target.closest?.("[data-anime-id]");
    if (card && !card.contains(event.relatedTarget)) {
      window.clearTimeout(animeBrowserPrefetchTimer);
      animeBrowserPrefetchTimer = null;
    }
  });
}
