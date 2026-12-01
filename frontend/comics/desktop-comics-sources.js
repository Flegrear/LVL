// Desktop Comics › Sources. Repository listing is read-only; only explicit
// favorite and Add actions change persisted reading/source state.
import { escapeHtml, icon, refreshImages, toast } from "../ui/ui.js";
import { t } from "../ui/ui-i18n.js";
import { comicsApi } from "./comics-api.js";
import { registerComicSourcePreview } from "./comics-title-subject.js";
import { createProviderSession } from "./comics-provider.js";
import { sourcesSettingsSection } from "./comics-sources.js";
import { reconcileFavoriteSource, selectFavoriteSource, sourceChoices, SOURCE_FILTER_EVENT } from "./comics-source-filter.js";
import { isExplicitAdultName } from "../../shared/reading/adult-name-filter.js";

const STYLE = "/frontend/comics/desktop-comics-sources.css";
const SOURCE_ID = /^-?\d{1,20}$/;
const WORK_ID = /^(?:anilist-[1-9]\d{0,9}|local-[0-9a-f]{12})$/;
const signedImage = (value) => /^\/api\/comics\/ext\/image\?[^#\s]+$/.test(String(value || "")) ? String(value) : "";
const BATCH = 80;
const collator = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });
const esc = (value) => escapeHtml(String(value ?? ""));
const label = (value) => esc(t(value));

function ensureStyle(doc) {
  if ([...doc.querySelectorAll('link[rel="stylesheet"]')].some((node) => node.getAttribute("href") === STYLE)) return;
  const link = doc.createElement("link");
  link.rel = "stylesheet"; link.href = STYLE; link.dataset.desktopComicsSources = "true";
  doc.head?.append(link);
}

function sourceLabel(source) {
  return [source.lang, source.host, source.supported === false ? t("Not supported yet") : "",
    source.viaExtension ? t("Extension") : ""].filter(Boolean).join(" · ");
}

function favoriteButton(source, on, busy = false) {
  const action = on ? t("Remove from favorites") : t("Add to favorites");
  return '<button type="button" class="desktop-comics-source-favorite' + (on ? " is-favorite" : "")
    + '" data-android-source-favorite="' + esc(source.id) + '" aria-label="' + esc(action + ": " + source.name)
    + '" title="' + esc(action) + '" aria-pressed="' + on + '"' + (busy ? " disabled" : "") + ">"
    + icon("star") + "</button>";
}

// The directory row and the opened provider use the exact same icon provided
// by the trusted repository catalogue. Never load a provider's raw icon URL.
function sourceInitials(source) {
  const words = String(source?.name || source?.extension || "").trim().split(/\s+/).filter(Boolean);
  return (words.length > 1 ? words.slice(0, 2).map((word) => word.slice(0, 1)).join("")
    : words[0]?.slice(0, 2) || "?").toLocaleUpperCase();
}
function sourceMarkContent(source) {
  const image = signedImage(source?.icon);
  return '<span>' + esc(sourceInitials(source)) + '</span>'
    + (image ? '<img src="' + esc(image) + '" alt="" loading="lazy" decoding="async" />' : '');
}

function sourceRow(source, favorite, busy) {
  return '<li class="desktop-comics-source-row' + (favorite ? " is-favorite" : "") + '"><button type="button" class="desktop-comics-source-open" data-android-source-open="'
    + esc(source.id) + '" aria-label="' + esc(t("Browse") + ": " + source.name) + '">'
    + '<span class="desktop-comics-source-mark" aria-hidden="true">' + sourceMarkContent(source) + '</span>'
    + '<span class="desktop-comics-source-copy"><strong>' + esc(source.name)
    + '</strong><small>' + esc(sourceLabel(source)) + "</small></span>"
    + "</button>" + favoriteButton(source, favorite, busy) + "</li>";
}

function coverCard(item) {
  const cover = signedImage(item.cover);
  return '<button type="button" class="desktop-comics-source-cover" data-android-source-item="'
    + esc(item.path) + '" aria-label="' + esc(t("View details") + ": " + item.title) + '">'
    + '<span class="desktop-comics-source-cover-art">'
    + (cover ? '<img src="' + esc(cover) + '" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" />' : "")
    + '</span><strong title="' + esc(item.title) + '">' + esc(item.title) + '</strong></button>';
}

/**
 * Owns only the desktop Sources panel. All async completions are fenced by
 * its synchronous teardown; the route owner selects/removes the panel.
 */
export function mountDesktopComicsSources(holder, ctx, { isCurrent = () => true } = {}) {
  if (!holder) return () => {};
  ensureStyle(holder.ownerDocument);
  const controller = new AbortController();
  let disposed = false;
  let revision = 0;
  let favoriteBusy = "";
  let catalog = [];
  let repositories = [];
  let favorites = [];
  let catalogLoaded = false;
  let favoritesLoaded = false;
  let favoriteRevision = 0;
  let showAdult = false;
  let adultRevision = 0;
  let catalogError = "";
  let favoritesError = "";
  const win = holder.ownerDocument.defaultView;
  const routeParams = new URLSearchParams(win?.location?.search || "");
  let selected = routeParams.get("tab") === "sources" && SOURCE_ID.test(routeParams.get("source") || "")
    ? routeParams.get("source") : "";
  let detailMode = routeParams.get("mode") === "latest" ? "latest" : "popular";
  let restoringRoute = Boolean(selected);
  let filter = "";
  let language = "";
  let rowLimit = BATCH;
  let directoryLoading = false;
  let managerMounted = false;
  let detailRevision = 0;
  const session = createProviderSession((params) => comicsApi.providerBrowse(params));
  const active = () => !disposed && holder.isConnected && isCurrent();
  const sourceQuery = (id = "", mode = "popular") => {
    const params = new URLSearchParams(win?.location?.search || "");
    params.set("tab", "sources");
    if (id) { params.set("source", String(id)); params.set("mode", mode === "latest" ? "latest" : "popular"); }
    else { params.delete("source"); params.delete("mode"); }
    return "?" + params.toString();
  };
  const rememberSourceState = (next = {}) => {
    if (!win?.history || win.location.pathname !== "/comics") return;
    const current = win.history.state;
    win.history.replaceState({ ...(current && typeof current === "object" ? current : {}), ...next },
      "", win.location.pathname + win.location.search);
  };
  const resume = (() => {
    const saved = win?.history?.state?.comicsSourceResume;
    if (!selected || saved?.sourceId !== selected || saved?.mode !== detailMode) return null;
    return { pages: Math.max(1, Math.min(20, Math.floor(Number(saved.pages) || 1))),
      y: Number.isFinite(Number(saved.y)) ? Math.max(0, Number(saved.y)) : 0 };
  })();
  const isFavorite = (id) => favorites.some((source) => String(source.id) === String(id));
  const allById = () => {
    const known = new Map();
    for (const source of catalog) if (SOURCE_ID.test(String(source?.id || ""))) known.set(String(source.id), source);
    for (const source of favorites) if (SOURCE_ID.test(String(source?.id || ""))) {
      const original = known.get(String(source.id)) || {};
      known.set(String(source.id), { ...original, ...source,
        // A stale/raw favorite icon must not shadow the trusted proxy icon
        // already shown in the exact catalogue row.
        icon: signedImage(source.icon) || signedImage(original.icon),
        repository: source.repository || original.repository,
        trust: source.trust || original.trust,
        supported: source.supported ?? original.supported,
        favorite: true });
    }
    return known;
  };
  const source = () => allById().get(selected);
  holder.innerHTML = '<section class="desktop-comics-directory" data-android-sources-directory>'
    + '<header class="desktop-comics-directory-heading"><h2>' + label("Sources") + "</h2>"
    + '<p>' + label("Browse installed repositories and choose favorites for your comics.") + "</p></header>"
    + '<div class="desktop-comics-directory-filters"><label><span class="ui-visually-hidden">' + label("Search sources") + "</span>"
    + '<input type="search" data-android-sources-search maxlength="80" autocomplete="off" placeholder="' + label("Search sources") + '" /></label>'
    + '<label><span class="ui-visually-hidden">' + label("Language") + "</span><select data-android-sources-language>"
    + '<option value="">' + label("All languages") + "</option></select></label></div>"
    + '<p class="desktop-comics-directory-status" role="status" aria-live="polite" data-android-sources-status></p>'
    + '<ul class="desktop-comics-source-list" data-android-source-list></ul>'
    + '<button type="button" class="desktop-comics-sources-more" data-android-source-rows-more hidden>' + label("Show more") + "</button>"
    + '<details class="desktop-comics-source-manager" data-android-source-manager><summary>' + label("Repositories and source settings")
    + icon("chevron-down") + '</summary><p class="desktop-comics-source-repositories" data-android-source-repositories></p>'
    + '<div data-android-source-manager-body></div></details></section>'
    + '<section class="desktop-comics-source-detail" data-android-source-detail hidden>'
    + '<header class="desktop-comics-source-detail-head"><button type="button" data-android-source-back aria-label="' + label("Back")
    + '">' + icon("arrow-left") + '</button><span class="desktop-comics-source-mark desktop-comics-source-mark--header" data-android-source-brand aria-hidden="true"></span>'
    + '<div class="desktop-comics-source-detail-name"><h2 data-android-source-title></h2><small data-android-source-subtitle></small></div>'
    + '<span data-android-source-star></span></header>'
    + '<div class="desktop-comics-source-modes" role="tablist" aria-label="' + label("Browse mode") + '">'
    + '<button type="button" role="tab" data-android-source-mode="popular" aria-selected="true">' + label("Popular") + "</button>"
    + '<button type="button" role="tab" data-android-source-mode="latest" aria-selected="false">' + label("Latest") + "</button></div>"
    + '<p class="desktop-comics-source-detail-status" role="status" aria-live="polite" data-android-source-detail-status></p>'
    + '<div class="desktop-comics-source-help" data-android-source-help hidden>'
    + '<button type="button" data-android-source-retry>' + label("Try again") + "</button>"
    + '<button type="button" data-android-source-verify hidden>' + label("Verify site") + "</button></div>"
    + '<div class="desktop-comics-source-cover-grid" data-android-source-grid></div>'
    + '<button type="button" class="desktop-comics-sources-more" data-android-source-pages-more hidden>' + label("Load more") + "</button>"
    + "</section>";
  const directory = holder.querySelector("[data-android-sources-directory]");
  const list = holder.querySelector("[data-android-source-list]");
  const directoryStatus = holder.querySelector("[data-android-sources-status]");
  const directoryMore = holder.querySelector("[data-android-source-rows-more]");
  const langSelect = holder.querySelector("[data-android-sources-language]");
  const detail = holder.querySelector("[data-android-source-detail]");
  const detailStatus = holder.querySelector("[data-android-source-detail-status]");
  const detailHelp = holder.querySelector("[data-android-source-help]");
  const verify = holder.querySelector("[data-android-source-verify]");
  const grid = holder.querySelector("[data-android-source-grid]");
  const pagesMore = holder.querySelector("[data-android-source-pages-more]");
  const manager = holder.querySelector("[data-android-source-manager]");
  const repoStatus = holder.querySelector("[data-android-source-repositories]");
  if (selected) {
    directory.hidden = true;
    detail.hidden = false;
    detailStatus.textContent = t("Loading…");
    session.reset({ sourceId: selected, mode: detailMode });
  }

  const paintDirectory = () => {
    if (!active()) return;
    const known = [...allById().values()];
    const languages = [...new Set(known.map((item) => String(item.lang || "")).filter(Boolean))].sort(collator.compare);
    const previousLanguage = langSelect.value;
    const markup = '<option value="">' + label("All languages") + "</option>" + languages.map((lang) =>
      '<option value="' + esc(lang) + '">' + esc(lang) + "</option>").join("");
    if (langSelect.dataset.options !== markup) { langSelect.innerHTML = markup; langSelect.dataset.options = markup; }
    langSelect.value = languages.includes(language) ? language : "";
    if (previousLanguage && !languages.includes(previousLanguage)) language = "";
    const needle = filter.trim().toLocaleLowerCase();
    const rows = known.filter((item) => {
      const fav = isFavorite(item.id);
      if (!fav && !showAdult && (item.nsfw === true || item.rating === "adult"
        || isExplicitAdultName(item.name) || isExplicitAdultName(item.extension))) return false;
      if (language && item.lang !== language && item.lang !== "all") return false;
      return !needle || [item.name, item.extension, item.host].some((value) => String(value || "").toLocaleLowerCase().includes(needle));
    }).sort((a, b) => Number(isFavorite(b.id)) - Number(isFavorite(a.id))
      || collator.compare(String(a.name || ""), String(b.name || "")) || collator.compare(String(a.id), String(b.id)));
    list.innerHTML = rows.slice(0, rowLimit).map((item) => sourceRow(item, isFavorite(item.id), favoriteBusy === String(item.id))).join("");
    directoryMore.hidden = rows.length <= rowLimit;
    directoryMore.textContent = t("Show more") + " (" + Math.min(rows.length, rowLimit) + " / " + rows.length + ")";
    const status = [directoryLoading ? t("Loading…") : "", favoritesError, catalogError,
      !directoryLoading ? rows.length ? String(rows.length) + " " + t("sources") : favoritesLoaded || catalogLoaded ? t("No sources found") : "" : ""].filter(Boolean);
    directoryStatus.textContent = status.join(" · ");
    repoStatus.textContent = repositories.map((repo) => [
      repo.name || t("Repository"),
      repo.error || (repo.fingerprintMatches === false ? t("Signing keys do not match")
        : repo.stale ? t("Cached index") : String(repo.count || 0) + " " + t("extensions")),
    ].join(": ")).join(" · ");
    directoryStatus.classList.toggle("is-error", Boolean(favoritesError || catalogError));
    if (!rows.length && (catalogError || favoritesError))
      list.innerHTML = '<li><button type="button" data-android-sources-retry>' + label("Try again") + "</button></li>";
  };

  const paintDetail = () => {
    if (!active() || !selected) return;
    const chosen = source();
    if (!chosen) {
      // Keep the route's source identity when the directory is offline.
      // A retry may recover it; do not silently replace the requested catalog.
      detailStatus.textContent = directoryLoading ? t("Loading…")
        : catalogError || favoritesError || t("Could not load the source directory.");
      detailHelp.hidden = directoryLoading;
      verify.hidden = true;
      pagesMore.hidden = true;
      grid.replaceChildren();
      return;
    }
    const brand = detail.querySelector("[data-android-source-brand]");
    const brandKey = signedImage(chosen.icon) + "\n" + sourceInitials(chosen);
    // Avoid re-fetching (or re-inserting a failed icon) on page loads and
    // favorite/status repaints. A catalogue icon change still replaces it.
    if (brand.dataset.brandKey !== brandKey) {
      brand.dataset.brandKey = brandKey;
      brand.innerHTML = sourceMarkContent(chosen);
    }
    detail.querySelector("[data-android-source-title]").textContent = chosen.name || t("Source");
    detail.querySelector("[data-android-source-subtitle]").textContent = sourceLabel(chosen);
    detail.querySelector("[data-android-source-star]").innerHTML = favoriteButton(chosen, isFavorite(chosen.id), favoriteBusy === selected);
    for (const tab of detail.querySelectorAll("[data-android-source-mode]"))
      tab.setAttribute("aria-selected", String(tab.dataset.androidSourceMode === detailMode));
    const state = session.snapshot();
    const warning = [state.warning, state.compatibilityWarning].filter(Boolean).join(" ");
    const unfavored = isFavorite(selected) ? "" : t("Read-only browsing. Add this source to Favorites before adding a title to your Library.");
    const error = state.error || (state.status === "unsupported" ? t("This source does not support browsing in LVL yet.") : "");
    const visibleItems = state.items.filter((item) =>
      showAdult || item.workId || !isExplicitAdultName(item.title));
    // No decorative count in a source's title grid. Empty/error/loading and
    // pagination remain meaningful; directory counts stay in paintDirectory.
    detailStatus.textContent = [state.loading ? t("Loading…") : error,
      !state.loading && !error && state.loaded && !visibleItems.length && !state.hasNextPage
        ? t("No titles found") : "", unfavored, warning].filter(Boolean).join(" · ");
    detailStatus.classList.toggle("is-error", Boolean(error));
    detailHelp.hidden = state.loading || !error || state.status === "unsupported";
    // Backend remains authoritative: a refused check is surfaced, never
    // converted into a favorite write or automatic challenge bypass. After a
    // check, the extension (Popular/Latest) gets the same site cookies.
    verify.hidden = state.status !== "blocked" || chosen.supportsVerification !== true;
    grid.innerHTML = visibleItems.map(coverCard).join("");
    pagesMore.hidden = !state.hasNextPage || Boolean(state.error);
    pagesMore.disabled = state.loading;
    refreshImages(grid);
  };

  const loadPage = async (more = false) => {
    if (!active() || !selected) return;
    const target = selected, token = ++detailRevision;
    const done = more ? session.more() : session.load({ sourceId: target, mode: detailMode, query: "" });
    paintDetail();
    await done;
    if (active() && token === detailRevision && target === selected) paintDetail();
  };

  const loadDirectory = async () => {
    if (!active()) return;
    const token = ++revision;
    const favoriteTicket = favoriteRevision;
    const adultTicket = adultRevision;
    directoryLoading = true; catalogError = ""; favoritesError = ""; paintDirectory(); paintDetail();
    const [directoryReply, favoritesReply, settingsReply] = await Promise.allSettled([
      comicsApi.extensionDirectory(), comicsApi.favorites(), comicsApi.settings(),
    ]);
    if (!active() || token !== revision) return;
    if (directoryReply.status === "fulfilled") {
      catalog = sourceChoices(directoryReply.value.sources || []); catalogLoaded = true;
      repositories = Array.isArray(directoryReply.value.repos) ? directoryReply.value.repos : [];
    } else catalogError = String(directoryReply.reason?.message || t("Could not load the source directory."));
    if (favoritesReply.status === "fulfilled" && favoriteTicket === favoriteRevision) {
      favorites = sourceChoices(favoritesReply.value.favorites || []); favoritesLoaded = true;
      // A directory read never rewrites the user's saved selected/default ID.
    } else if (favoritesReply.status === "rejected") {
      favoritesError = String(favoritesReply.reason?.message || t("Could not load favorite sources."));
    }
    if (settingsReply.status === "fulfilled" && adultTicket === adultRevision) showAdult = settingsReply.value?.showAdult === true;
    directoryLoading = false; paintDirectory();
    if (restoringRoute && selected) {
      const target = selected;
      if (!source()) return void paintDetail();
      paintDetail();
      await loadPage();
      // The old mounted panel is retired on title navigation. Recover its
      // page depth before restoring scroll; no provider/favorite writes.
      for (let page = 1; resume && page < resume.pages && active() && token === revision && selected === target
        && session.snapshot().hasNextPage && !session.snapshot().error; page += 1) await loadPage(true);
      if (!active() || token !== revision || selected !== target || session.snapshot().error) return;
      restoringRoute = false;
      if (resume) win?.requestAnimationFrame?.(() => {
        if (active() && token === revision && selected === target) win.scrollTo({ top: resume.y, behavior: "instant" });
      });
    } else paintDetail();
  };

  const toggleFavorite = async (id) => {
    if (!active() || favoriteBusy || !SOURCE_ID.test(String(id)) || !allById().has(String(id))) return;
    const next = !isFavorite(id);
    const favoriteTicket = ++favoriteRevision;
    favoriteBusy = String(id); paintDirectory(); paintDetail();
    try {
      const reply = await comicsApi.setFavorite(id, next);
      if (!active() || favoriteTicket !== favoriteRevision) return;
      favorites = sourceChoices(reply.favorites || []);
      favoritesLoaded = true; favoritesError = "";
      // This is the existing event/state channel for title Source filters and
      // every mounted provider selector. Do not choose the newly favored ID.
      const preferred = reconcileFavoriteSource(favorites);
      selectFavoriteSource(preferred, favorites);
      if (active()) { paintDirectory(); paintDetail(); }
      if (next && reply.favorite && reply.favorite.supported === false && active())
        toast(reply.favorite.error || t("LVL cannot read this source yet; it remains in Favorites."));
    } catch (error) { if (active()) toast(String(error?.message || t("Could not update Favorites."))); }
    finally { favoriteBusy = ""; if (active()) { paintDirectory(); paintDetail(); } }
  };

  const openSource = (id) => {
    if (!active() || !allById().has(String(id))) return;
    if (ctx?.switchView) {
      ctx.switchView("comics", { query: sourceQuery(id, "popular"), historyMode: "push" });
      if (win?.location?.pathname === "/comics"
        && new URLSearchParams(win.location.search).get("source") === String(id))
        rememberSourceState({ comicsSourceFromDirectory: true });
      return;
    }
    holder.querySelector("[data-android-source-preview]")?.remove();
    selected = String(id); detailMode = "popular"; ++detailRevision;
    session.reset({ sourceId: selected, mode: detailMode });
    directory.hidden = true; detail.hidden = false;
    paintDetail(); void loadPage();
  };

  const openItem = async (path, button) => {
    const chosen = source();
    const state = session.snapshot();
    const item = state.items.find((entry) => String(entry.path) === String(path));
    if (!chosen || !item || button.disabled) return;
    button.disabled = true;
    try {
      // The fetched item spread passes backend previewTicket through unchanged
      // to the title subject; neither navigation nor this grid consumes it.
      const id = item.workId && WORK_ID.test(item.workId) ? item.workId
        : registerComicSourcePreview({ ...item, sourceId: chosen.id, sourceName: chosen.name,
          favorite: isFavorite(chosen.id) });
      if (id && ctx?.openFeatureTitle) {
        // Store only presentation state in this history entry, not source
        // authority or a transient preview ticket. Back restores this route.
        rememberSourceState({ comicsSourceResume: {
          sourceId: selected, mode: detailMode, pages: Math.max(1, session.snapshot().page),
          y: Math.max(0, win?.scrollY || 0),
        } });
        await ctx.openFeatureTitle({ feature: "comics", item: id });
      } else if (active()) {
        // No backend canonical preview ID: present the fetched source title
        // truthfully here instead of inventing an ID or saving anything.
        const previous = holder.querySelector("[data-android-source-preview]");
        previous?.remove();
        const preview = holder.ownerDocument.createElement("section");
        preview.className = "desktop-comics-source-preview";
        preview.dataset.androidSourcePreview = "true";
        preview.setAttribute("role", "dialog");
        preview.setAttribute("aria-label", t("Source preview"));
        const cover = signedImage(item.cover);
        preview.innerHTML = '<button type="button" data-android-source-preview-close aria-label="' + label("Close")
          + '">' + icon("x") + '</button>'
          + (cover ? '<img src="' + esc(cover) + '" alt="" loading="lazy" decoding="async" />' : "")
          + '<h3>' + esc(item.title) + '</h3><p>'
          + esc(t("Source preview") + " · " + chosen.name + " · " + t("Not in your Collection")) + '</p>';
        detail.append(preview);
        preview.querySelector("button")?.focus();
      }
    } catch (error) { if (active()) toast(String(error?.message || t("Could not open this title."))); }
    finally { if (button.isConnected) button.disabled = false; }
  };

  holder.addEventListener("input", (event) => {
    if (!active() || !event.target.matches("[data-android-sources-search]")) return;
    filter = event.target.value; rowLimit = BATCH; paintDirectory();
  }, { signal: controller.signal });
  holder.addEventListener("change", (event) => {
    if (!active() || !event.target.matches("[data-android-sources-language]")) return;
    language = event.target.value; rowLimit = BATCH; paintDirectory();
  }, { signal: controller.signal });
  holder.addEventListener("click", (event) => {
    if (!active()) return;
    const button = event.target.closest("button");
    if (!button) return;
    if (button.matches("[data-android-source-preview-close]")) {
      button.closest("[data-android-source-preview]")?.remove(); return;
    }
    if (button.matches("[data-android-sources-retry]")) return void loadDirectory();
    if (button.matches("[data-android-source-rows-more]")) { rowLimit += BATCH; paintDirectory(); return; }
    if (button.dataset.androidSourceFavorite) return void toggleFavorite(button.dataset.androidSourceFavorite);
    if (button.dataset.androidSourceOpen) return openSource(button.dataset.androidSourceOpen);
    if (button.matches("[data-android-source-back]")) {
      if (win?.history?.state?.comicsSourceFromDirectory === true) {
        win.history.back(); return;
      }
      if (ctx?.switchView) {
        ctx.switchView("comics", { query: sourceQuery(), historyMode: "replace" }); return;
      }
      holder.querySelector("[data-android-source-preview]")?.remove();
      selected = ""; ++detailRevision; session.reset({ sourceId: "", mode: detailMode });
      detail.hidden = true; directory.hidden = false; paintDirectory(); return;
    }
    if (button.dataset.androidSourceMode) {
      if (detailMode === button.dataset.androidSourceMode) return;
      if (ctx?.switchView && selected) {
        const wasFromDirectory = win?.history?.state?.comicsSourceFromDirectory === true;
        ctx.switchView("comics", { query: sourceQuery(selected, button.dataset.androidSourceMode),
          historyMode: "replace" });
        if (wasFromDirectory) rememberSourceState({ comicsSourceFromDirectory: true });
        return;
      }
      detailMode = button.dataset.androidSourceMode; ++detailRevision;
      session.reset({ sourceId: selected, mode: detailMode }); paintDetail(); void loadPage(); return;
    }
    if (button.matches("[data-android-source-pages-more]")) return void loadPage(true);
    if (button.matches("[data-android-source-retry]")) {
      if (directoryLoading || session.snapshot().loading) return;
      return void (restoringRoute || !source() ? loadDirectory() : loadPage());
    }
    if (button.matches("[data-android-source-verify]")) {
      button.disabled = true;
      const sourceId = selected, ticket = ++detailRevision;
      detailStatus.textContent = t("Complete the site's check in the opened window, then press Done there.");
      void (async () => {
        let sessionId, completed = false;
        try {
          sessionId = (await comicsApi.openSourceCheck(sourceId)).sessionId;
          if (!sessionId) throw new Error(t("Site verification could not start."));
          // A check window opening is not proof of success. Follow the site's
          // state before reloading; every poll is bounded and route-fenced.
          for (let attempt = 0; attempt < 200; attempt += 1) {
            if (!active() || sourceId !== selected || ticket !== detailRevision) return;
            const state = await comicsApi.verifyState(sessionId);
            if (!state.open) {
              if (state.manualCompleted && state.active && active() && sourceId === selected && ticket === detailRevision) {
                completed = true; void loadPage();
              } else if (active() && sourceId === selected && ticket === detailRevision) {
                detailStatus.textContent = t("The source check ended without a usable session. Try Verify again.");
              }
              return;
            }
            await new Promise((resolve) => setTimeout(resolve, 1500));
          }
          if (active() && sourceId === selected && ticket === detailRevision)
            detailStatus.textContent = t("The site's check is still open. Try again after completing it.");
        } catch (error) {
          if (active() && sourceId === selected && ticket === detailRevision)
            toast(String(error?.message || t("Site verification could not start.")));
        } finally {
          if (sessionId && !completed) void comicsApi.cancelSourceCheck(sourceId, sessionId).catch(() => {});
          if (button.isConnected) button.disabled = false;
        }
      })();
      return;
    }
    if (button.dataset.androidSourceItem !== undefined) return void openItem(button.dataset.androidSourceItem, button);
  }, { signal: controller.signal });
  holder.addEventListener("error", (event) => {
    if (event.target.matches?.(".desktop-comics-source-mark img")) event.target.remove();
  }, { capture: true, signal: controller.signal });

  manager.addEventListener("toggle", () => {
    if (!active() || !manager.open || managerMounted) return;
    managerMounted = true;
    const body = holder.querySelector("[data-android-source-manager-body]");
    void sourcesSettingsSection(body, { managementOnly: true, isCurrent: active }).catch((error) => {
      if (active()) body.textContent = String(error?.message || t("Could not load repositories."));
    });
  }, { signal: controller.signal });
  holder.ownerDocument.addEventListener("comics:directory-refresh", () => {
    if (active()) void loadDirectory();
  }, { signal: controller.signal });
  holder.ownerDocument.addEventListener("comics:adult-filter-change", (event) => {
    if (!active() || typeof event.detail?.showAdult !== "boolean") return;
    ++adultRevision;
    showAdult = event.detail?.showAdult === true;
    paintDirectory(); paintDetail();
    // Server-side filtering may have removed rows from the cached result.
    // Refetch the current provider and directory under the saved preference.
    if (selected && !restoringRoute) { session.reset({ sourceId: selected, mode: detailMode }); void loadPage(); }
    void loadDirectory();
  }, { signal: controller.signal });
  holder.ownerDocument.addEventListener(SOURCE_FILTER_EVENT, (event) => {
    if (!active() || !Array.isArray(event.detail?.favorites)) return;
    ++favoriteRevision;
    favorites = sourceChoices(event.detail.favorites);
    favoritesLoaded = true; favoritesError = "";
    paintDirectory(); paintDetail();
  }, { signal: controller.signal });
  holder.ownerDocument.defaultView?.addEventListener("lvl:pull-refresh", () => {
    if (active()) void loadDirectory();
  }, { signal: controller.signal });
  void loadDirectory();
  return () => {
    disposed = true; ++revision; ++detailRevision;
    controller.abort(); session.reset({ sourceId: "", mode: detailMode });
    holder.replaceChildren();
  };
}
