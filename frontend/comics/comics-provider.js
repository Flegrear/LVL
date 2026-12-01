import { buttonMarkup, escapeHtml, refreshImages, toast } from "../ui/ui.js";
import { t } from "../ui/ui-i18n.js";
import { comicsApi } from "./comics-api.js";
import { readSourceChoice, reconcileFavoriteSource, selectFavoriteSource, sourceChoice, sourceChoices, watchFavoriteSource } from "./comics-source-filter.js";
import { favoriteSourceLabels } from "./comics-sources.js";

export function createProviderSession(fetchPage) {
  let revision = 0;
  const state = { sourceId: "", mode: "popular", query: "", page: 0, hasNextPage: false, loading: false, loaded: false,
    error: "", status: "", items: [], warning: "", unsupportedPaths: 0, compatibilityWarning: "", needsPeerUpgrade: 0 };
  const snapshot = () => ({ ...state, items: [...state.items] });
  async function fetchNext(append, selection) {
    const token = ++revision;
    if (!append) Object.assign(state, { sourceId: selection.sourceId, mode: selection.mode, query: selection.query || "",
      page: 0, hasNextPage: false, items: [], loaded: false, warning: "", unsupportedPaths: 0,
      compatibilityWarning: "", needsPeerUpgrade: 0 });
    const page = append ? state.page + 1 : 1;
    state.loading = true;
    state.error = "";
    try {
      const result = await fetchPage({ sourceId: state.sourceId, mode: state.mode, query: state.query, page });
      if (token !== revision) return snapshot();
      state.status = result.status || "ok";
      state.loaded = true;
      state.page = page;
      const known = new Set(state.items.map((item) => item.path));
      state.items = append ? [...state.items, ...(result.items || []).filter((item) => !known.has(item.path))] : result.items || [];
      state.unsupportedPaths = (append ? state.unsupportedPaths : 0)
        + Math.max(0, Number(result.unsupportedPaths) || 0);
      state.needsPeerUpgrade = (append ? state.needsPeerUpgrade : 0)
        + Math.max(0, Number(result.needsPeerUpgrade) || 0);
      state.warning = state.unsupportedPaths
        ? `${state.unsupportedPaths} source title path(s) cannot be opened or synced by this version of LVL.` : "";
      state.compatibilityWarning = state.needsPeerUpgrade
        ? `${state.needsPeerUpgrade} title(s) require an updated LVL on older devices before their full source paths can be opened there.` : "";
      state.hasNextPage = state.status === "ok" && Boolean(result.hasNextPage) && page < 20;
      if (state.status !== "ok") state.error = result.error || (state.status === "unsupported" ? "This source doesn't support this view." : "This source couldn't load.");
    } catch (error) {
      if (token === revision) state.error = String(error?.message || "Source request failed");
    } finally {
      if (token === revision) state.loading = false;
    }
    return snapshot();
  }
  return {
    snapshot,
    reset(selection) {
      ++revision;
      Object.assign(state, { sourceId: selection.sourceId || "", mode: selection.mode || "popular", query: selection.query || "",
        page: 0, hasNextPage: false, loading: false, loaded: false, error: "", status: "", items: [],
        warning: "", unsupportedPaths: 0, compatibilityWarning: "", needsPeerUpgrade: 0 });
      return snapshot();
    },
    load: (selection) => fetchNext(false, selection),
    more: () => state.hasNextPage && !state.loading ? fetchNext(true) : Promise.resolve(snapshot()),
  };
}

const card = (item, opened) => `<article class="comic-provider-card"><div class="comic-provider-card__art">${item.cover ? `<img alt="" loading="lazy" decoding="async" src="${escapeHtml(item.cover)}" />` : ""}</div>
  <div class="comic-provider-card__copy"><strong>${escapeHtml(item.title)}</strong><small>${escapeHtml(opened ? t("In Library") : t("Source title"))}</small>
  ${buttonMarkup({ label: opened ? "Open" : "Add to Library", size: "sm", variant: opened ? "secondary" : "primary", attrs: {
    "data-provider-add": item.path,
  } })}</div></article>`;

export const providerBrowserMarkup = ({ standalone = false } = {}) => `<section class="comic-provider" data-comic-provider aria-label="${escapeHtml(t("Browse a source"))}">
  <div class="comic-provider__header"><h2>${escapeHtml(t("Browse a source"))}</h2><span>${escapeHtml(t("Choose a provider to see its titles."))}</span></div>
  <div class="comic-provider__tools">${standalone
    ? `<label class="comic-provider__standalone-source">${escapeHtml(t("Source"))}<select data-provider-source-select aria-label="${escapeHtml(t("Choose source"))}"><option value="">${escapeHtml(t("Loading…"))}</option></select></label>`
    : `<button type="button" class="ui-btn ui-btn--ghost ui-btn--sm comic-provider__choose-source" data-provider-open-filter>${escapeHtml(t("Select source in filters"))}</button>`}
  <div class="comic-provider__modes" role="group" aria-label="${escapeHtml(t("Browse mode"))}">
  ${["popular", "latest", "search"].map((mode) => `<button type="button" class="ui-btn ui-btn--sm ui-btn--ghost" data-provider-mode="${mode}" aria-pressed="${mode === "popular"}">${escapeHtml(t(({ popular: "Popular", latest: "Latest", search: "Search" })[mode]))}</button>`).join("")}</div>
  <form data-provider-query role="search" hidden><input type="search" maxlength="80" aria-label="${escapeHtml(t("Search this source"))}" placeholder="${escapeHtml(t("Search this source"))}" /><button type="submit" class="ui-btn ui-btn--primary ui-btn--sm">${escapeHtml(t("Search"))}</button></form></div>
  <p class="comic-provider__status" role="status" aria-live="polite"></p>${standalone ? `
  <button type="button" class="ui-btn ui-btn--secondary ui-btn--sm" data-provider-retry hidden>${escapeHtml(t("Try again"))}</button>
  <button type="button" class="ui-btn ui-btn--secondary ui-btn--sm" data-provider-retry-sources hidden>${escapeHtml(t("Try again"))}</button>
  <button type="button" class="ui-btn ui-btn--ghost ui-btn--sm" data-provider-manage-sources hidden>${escapeHtml(t("Add favorite sources in Settings › Comics."))}</button>` : ""}
  <div class="comic-provider__grid"></div>
  <div class="comic-provider__footer"><button type="button" class="ui-btn ui-btn--secondary ui-btn--sm" data-provider-more hidden>${escapeHtml(t("Load more"))}</button></div>
  </section>`;

export function mountProviderBrowser(section, ctx, { standalone = false, isCurrent = () => true } = {}) {
  if (!section) return;
  // The existing Android panel still calls this favorite-only browser. Route
  // just that mounted Sources panel to the new full directory, without
  // changing the desktop provider or the caller's synchronous disposal API.
  // The desktop and the Android Comics sections each have their own Sources view.
  const desktopPanel = section.closest('.desktop-comics-panel[data-comics-tab="sources"]');
  if (standalone && (desktopPanel || section.closest('.android-comics-panel[data-comics-tab="sources"]'))) {
    const holder = section.parentElement;
    let disposed = false;
    let cleanup = null;
    const view = desktopPanel
      ? import("./desktop-comics-sources.js").then((module) => module.mountDesktopComicsSources)
      : import("./android-comics-sources.js").then((module) => module.mountAndroidComicsSources);
    void view.then((mountSources) => {
      if (disposed || !holder?.isConnected || !isCurrent()) return;
      cleanup = mountSources(holder, ctx, { isCurrent });
    }).catch((error) => {
      if (!disposed && section.isConnected && isCurrent()) {
        const message = section.querySelector(".comic-provider__status");
        if (message) message.textContent = String(error?.message || t("Couldn't load sources."));
      }
    });
    return {
      dispose() { disposed = true; cleanup?.(); },
      // The Android directory independently owns the single pull-refresh
      // listener after it mounts; do not issue a second catalog fetch.
      refresh() {},
    };
  }
  const queryForm = section.querySelector("[data-provider-query]");
  const status = section.querySelector(".comic-provider__status");
  const grid = section.querySelector(".comic-provider__grid");
  const more = section.querySelector("[data-provider-more]");
  const retry = section.querySelector("[data-provider-retry]");
  const retrySources = section.querySelector("[data-provider-retry-sources]");
  const manageSources = section.querySelector("[data-provider-manage-sources]");
  const session = createProviderSession((params) => comicsApi.providerBrowse(params));
  let sources = new Map();
  let selectedSource = readSourceChoice();
  let favoritesLoaded = false;
  let favoriteRevision = 0;
  let favoriteError = "";
  let generation = 0;
  let choiceInitialized = false;
  const sourceSelect = standalone ? section.querySelector("[data-provider-source-select]") : null;
  const localListeners = new AbortController();
  const opened = new Map();
  const currentSource = () => sources.get(selectedSource);
  const active = () => section.isConnected && sourceLifecycle.isActive() && isCurrent();
  const paintSelect = () => {
    if (!sourceSelect) return;
    const choices = sourceChoices([...sources.values()]);
    const labels = favoriteSourceLabels(choices);
    const markup = choices.length
      ? choices.map((item) => `<option value="${escapeHtml(item.id)}">${escapeHtml(labels.get(String(item.id)))}</option>`).join("")
      : `<option value="">${escapeHtml(t(favoritesLoaded ? "No favorite sources yet" : "Loading…"))}</option>`;
    if (sourceSelect.dataset.options !== markup) {
      sourceSelect.innerHTML = markup;
      sourceSelect.dataset.options = markup;
    }
    sourceSelect.disabled = !choices.length;
    if (choices.length && choices.some((item) => String(item.id) === selectedSource))
      sourceSelect.value = selectedSource;
  };
  const paint = () => {
    if (!active()) return;
    paintSelect();
    const state = session.snapshot();
    for (const mode of section.querySelectorAll("[data-provider-mode]")) mode.setAttribute("aria-pressed", String(mode.dataset.providerMode === state.mode));
    queryForm.hidden = state.mode !== "search";
    const source = currentSource();
    const summary = favoriteError || state.error || (state.loading ? t("Loading…") : !sources.size && favoritesLoaded ? t("Add favorite sources in Settings › Comics.") :
      !source ? t("Choose a source to browse.") : state.loaded ? t("{count} titles", { count: state.items.length }) : t("Choose Popular, Latest or Search."));
    status.textContent = [summary, ...(!state.loading && !state.error ? [state.warning, state.compatibilityWarning].filter(Boolean) : [])].join(" ");
    status.classList.toggle("is-error", Boolean(state.error || favoriteError));
    if (retry) retry.hidden = !state.error || state.loading;
    if (retrySources) retrySources.hidden = !favoriteError;
    if (manageSources) manageSources.hidden = !favoritesLoaded || sources.size > 0;
    grid.innerHTML = state.items.map((item) => card(item, opened.get(`${state.sourceId}\n${item.path}`) || item.workId)).join("");
    more.hidden = !state.hasNextPage || Boolean(state.error);
    more.disabled = state.loading;
    refreshImages(grid);
  };
  const load = async (append = false) => {
    if (!active()) return;
    if (!currentSource()) return paint();
    const mode = section.querySelector("[data-provider-mode][aria-pressed=true]")?.dataset.providerMode || "popular";
    const query = queryForm.querySelector("input").value.trim();
    if (mode === "search" && !query) {
      session.reset({ sourceId: selectedSource, mode, query });
      paint();
      status.textContent = t("Enter a title to search this source.");
      return;
    }
    const request = ++generation;
    const promise = append ? session.more() : session.load({ sourceId: selectedSource, mode, query });
    paint();
    await promise;
    if (request === generation && active()) paint();
  };
  const applyChoice = (id, { fromFavorites = false } = {}) => {
    const options = [...sources.values()];
    const next = sourceChoice(id, options) || (standalone ? String(options[0]?.id || "") : "");
    // Desktop's existing source picker refreshes after an authoritative
    // favorites reload; Android standalone avoids duplicate equivalent loads.
    if (next === selectedSource && (standalone ? choiceInitialized : !fromFavorites)) { paint(); return; }
    choiceInitialized = true;
    selectedSource = next;
    ++generation;
    session.reset({ sourceId: selectedSource, mode: session.snapshot().mode });
    paint();
    if (selectedSource && session.snapshot().mode !== "search") void load();
    if (selectedSource && session.snapshot().mode === "search" && queryForm.querySelector("input").value.trim()) void load();
  };
  const onSourceChanged = (event) => {
    if (Array.isArray(event.detail?.favorites)) {
      ++favoriteRevision;
      sources = new Map(sourceChoices(event.detail.favorites).map((item) => [String(item.id), item]));
      favoritesLoaded = true;
      favoriteError = "";
    }
    if (favoritesLoaded && active()) applyChoice(event.detail?.sourceId || "");
  };
  const sourceLifecycle = watchFavoriteSource(section, onSourceChanged, () => {
    localListeners.abort();
    ++generation;
    session.reset({ sourceId: "", mode: session.snapshot().mode });
  });
  const fetchFavorites = () => {
    if (!active()) return;
    const revision = favoriteRevision;
    favoriteError = "";
    paint();
    void comicsApi.favorites().then(({ favorites = [] }) => {
      if (!active() || revision !== favoriteRevision) return;
      sources = new Map(sourceChoices(favorites).map((item) => [String(item.id), item]));
      favoritesLoaded = true;
      applyChoice(reconcileFavoriteSource([...sources.values()]), { fromFavorites: true });
    }).catch((error) => {
      if (!active() || revision !== favoriteRevision) return;
      favoriteError = error?.message || t("Couldn't load sources.");
      paint();
    });
  };
  fetchFavorites();
  section.addEventListener("click", async (event) => {
    if (!active()) return;
    if (event.target.closest("[data-provider-retry-sources]")) return fetchFavorites();
    if (event.target.closest("[data-provider-retry]")) return void load();
    if (event.target.closest("[data-provider-manage-sources]")) {
      if (Boolean(globalThis.LvlAndroid) || /\bLVL-Android\//.test(globalThis.navigator?.userAgent || "")) {
        ctx?.switchView?.("comics", { query: "?tab=sources", historyMode: "push" });
        return;
      }
      ctx?.switchView?.("settings");
      section.ownerDocument.querySelector("#settings-tab-comics")?.click();
      return;
    }
    if (event.target.closest("[data-provider-open-filter]")) {
      const home = section.closest(".comics-home-body");
      const disclosure = home?.querySelector(".phone-catalog-disclosure");
      const expand = disclosure?.querySelector(".phone-catalog-disclosure__toggle");
      if (expand?.getAttribute("aria-expanded") === "false" && !disclosure.hidden) expand.click();
      const source = home?.querySelector("[data-comic-browser-source-filter] summary");
      if (!source) {
        status.textContent = t(!favoritesLoaded ? "Comics filters are still loading."
          : !sources.size ? (Boolean(globalThis.LvlAndroid) ? "Choose favorites in Comics › Sources." : "Add favorite sources in Settings › Comics.") : "Comics filters are still loading.");
        return;
      }
      source?.focus({ preventScroll: true });
      if (source?.parentElement) source.parentElement.open = true;
      return;
    }
    const mode = event.target.closest("[data-provider-mode]");
    if (mode) {
      for (const button of section.querySelectorAll("[data-provider-mode]")) button.setAttribute("aria-pressed", String(button === mode));
      ++generation;
      session.reset({ sourceId: selectedSource, mode: mode.dataset.providerMode });
      paint();
      if (mode.dataset.providerMode !== "search") void load();
      else queryForm.querySelector("input").focus();
      return;
    }
    if (event.target.closest("[data-provider-more]")) return void load(true);
    const button = event.target.closest("[data-provider-add]");
    if (!button || !currentSource()) return;
    const item = session.snapshot().items.find((entry) => entry.path === button.dataset.providerAdd);
    if (!item) return;
    const sourceId = selectedSource;
    const request = generation;
    button.disabled = true;
    try {
      const reply = await comicsApi.providerAdd({ sourceId, path: item.path, title: item.title, cover: item.cover });
      opened.set(`${sourceId}\n${item.path}`, reply.workId);
      if (!active() || request !== generation || sourceId !== selectedSource) return;
      paint();
      if (!section.isConnected) return;
      await ctx?.openFeatureTitle?.({ feature: "comics", item: reply.workId });
    } catch (error) { toast(error.message); button.disabled = false; }
  }, { signal: localListeners.signal });
  queryForm.addEventListener("submit", (event) => { event.preventDefault(); if (active()) void load(); }, { signal: localListeners.signal });
  sourceSelect?.addEventListener("change", () => {
    if (!active()) return;
    selectFavoriteSource(sourceSelect.value, [...sources.values()]);
  }, { signal: localListeners.signal });
  paint();
  session.dispose = () => sourceLifecycle.dispose();
  session.refresh = () => {
    if (!active()) return;
    if (favoriteError || !favoritesLoaded || !currentSource()) fetchFavorites();
    else void load();
  };
  return session;
}
