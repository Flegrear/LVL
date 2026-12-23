// Views and routes: switching views, the last Watch selection and the sidebar.
import { t } from "../ui/ui-i18n.js";
import {
  calendarUi, clientFeatures, DEFAULT_DOCUMENT_TITLE, learningEnabled, POPUP_HANDOFF, ROUTE_VIEWS,
  state, VIEW_ROUTES, viewScroll, watchRestoreReady,
} from "../../app.js";
import { $, $$ } from "./dom.js";
import { renderSettings } from "../settings/settings-page.js";
import { closeUpdateNotificationPopover, paintAppUpdateCard } from "../updates/app-updates.js";
import { finishWatchSettingsDetour, startTransferStats } from "../player/player-core.js";
import { loadMoreEmbeddedSubtitles } from "../player/embedded-subtitles.js";
import { closePlayerPopovers } from "../player/player-menus.js";
import { clearManualFloating, updateFloatingPlayback } from "../player/floating-player.js";
import {
  playLibraryEpisode, stopPlaybackIfHiddenAfterNavigation, watchPendingSelection,
  clearNativeWatchSelection, restoreAdoptedNativeWatchSelection, restoreNativeWatchRecovery, captureSavedPlaybackSelection,
} from "../player/torrent-playback.js";
import { playbackIntentOwner } from "../player/playback-intent.js";
import { clearAutoNext } from "../watch/episode-navigation.js";
import { libraryEntryById } from "../library/library-data.js";
import { renderLibrary } from "../library/library-page.js";
import { renderTitlePage, retireTitleMovieSelection } from "../title/title-page.js";
import { loadHomeCatalog, saveHomePlace } from "../home/home-page.js";
import { refreshRandomPickIndicator } from "../home/random-pick.js";
import { catalogSearchIsOpen, closeCatalogSearch } from "../catalog/catalog-search.js";
import { androidSectionsEnabled } from "../phone/android-sections.js";
import { tvHiddenLocation, tvHiddenView, tvWatchOnly } from "../tv/tv-watch-only.js";

export function viewActive(name) {
  return Boolean($(`#view-${name}`)?.classList.contains("is-active"));
}

const LAST_WATCH_SELECTION_KEY = "lvl-last-watch-selection-v1";
// Read once before switchView rewrites the history entry. The Android Activity
// supplies only an exact selection receipt in the local URL fragment, never a
// session credential. Even a malformed receipt must suppress unrelated restore.
const nativeRecoveryPrefix = "#lvl-native-recovery=";
const nativeRecoveryFragment = typeof window !== "undefined" && window.LvlAndroid
  && window.location.pathname === "/watch" && window.location.hash.startsWith(nativeRecoveryPrefix)
  ? window.location.hash.slice(nativeRecoveryPrefix.length) : null;

let watchRestoreSucceeded = false;
let watchRestoreAttempt = null;
let movieReturnSerial = 0;
let movieReturnOrigin = null;
let navigationEpoch = 0;
// Async UI actions may bind to the current navigation incarnation, even when
// a later navigation returns to exactly the same URL.
export const navigationRouteEpoch = () => navigationEpoch;

// Only a direct, owned title-to-Watch push may lend its previous history
// entry to Storage Settings. Never attach a destination to unrelated Watch.
export function captureMoviePlaybackOrigin(intent) {
  if (!viewActive("title") || window.location.pathname !== "/title"
    || !playbackIntentOwner.canContinue(intent)) return null;
  const origin = { id: ++movieReturnSerial, intent,
    url: window.location.pathname + window.location.search + window.location.hash,
    scroll: window.scrollY, enteredWatch: false, failedAt: null };
  movieReturnOrigin = origin;
  return origin;
}

export function rememberFailedMoviePlayback(origin) {
  if (!origin || movieReturnOrigin !== origin || !origin.enteredWatch
    || !viewActive("watch") || window.history.state?.movieOriginId !== origin.id
    || !playbackIntentOwner.canContinue(origin.intent)) return;
  origin.failedAt = Date.now();
}

let androidMovieSettingsOrigin = null;
let androidWatchSettingsOrigin = false;
let androidSettingsPlaybackDetour = false;
let failedAndroidMoviePlaybackRoute = null;
let androidSettingsBackEntry = null;
let androidSettingsBackSerial = 0;

// Only a Settings entry pushed by this live router from its authorized Watch
// or movie origin owns JS Back. No history-length heuristic or reload restore.
export function handleAndroidSettingsBack() {
  const entry = androidSettingsBackEntry;
  if (!androidSectionsEnabled() || !viewActive("settings") || !entry) return false;
  if (entry.pending) return true;
  if (window.location.href !== entry.href ||
      window.history.state?.lvlAndroidSettingsBack !== entry.id ||
      typeof window.history.back !== "function") return false;
  entry.pending = true;
  try {
    window.history.back();
    return true;
  } catch {
    entry.pending = false;
    return false;
  }
}

function currentAndroidMovieTitleRoute() {
  if (!androidSectionsEnabled() || !viewActive("title") || window.location.pathname !== VIEW_ROUTES.title) return null;
  const params = new URLSearchParams(window.location.search);
  if (params.get("type") !== "movie" || params.has("f") || params.has("item")
    || !(/^tt\d{5,12}$/.test(params.get("id") || "") || Boolean(params.get("key")))) return null;
  return { url: `${window.location.pathname}${window.location.search}${window.location.hash}`,
    search: window.location.search, scroll: window.scrollY, state: window.history.state };
}

// The Library player may move to /watch before it discovers that the selected
// movie exceeds the Storage budget. Only a failed Android movie Play can lend
// that prior title route to the next Settings -> Back traversal.
export function rememberFailedAndroidMoviePlayback({ url = "", scroll = 0, state: routeState = null } = {}) {
  if (!androidSectionsEnabled() || !viewActive("watch")) return;
  let target;
  try { target = new URL(url, window.location.origin); } catch { return; }
  const params = target ? new URLSearchParams(target.search) : null;
  if (!target || target.origin !== window.location.origin || target.pathname !== VIEW_ROUTES.title
    || params.get("type") !== "movie" || params.has("f") || params.has("item")
    || !(/^tt\d{5,12}$/.test(params.get("id") || "") || Boolean(params.get("key")))) return;
  failedAndroidMoviePlaybackRoute = {
    url: `${target.pathname}${target.search}${target.hash}`, search: target.search,
    scroll: Math.max(0, Number(scroll) || 0), state: routeState,
    fromFailedPlay: true, recordedAt: Date.now(),
  };
}

export function rememberWatchSelection(libraryId, fileIndex) {
  if (!libraryId || !Number.isInteger(Number(fileIndex))) return;
  try {
    localStorage.setItem(LAST_WATCH_SELECTION_KEY, JSON.stringify({ libraryId, fileIndex: Number(fileIndex) }));
  } catch (error) {
    console.warn("Could not save the last Watch selection:", error);
  }
}

function lastWatchSelection() {
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(LAST_WATCH_SELECTION_KEY) || "null"); } catch {}
  const candidates = [saved, ...state.library.filter((entry) => entry?.lastPlayedAt)
    .sort((a, b) => Number(b.lastPlayedAt) - Number(a.lastPlayedAt))
    .map((entry) => ({ libraryId: entry.id, fileIndex: entry.lastPlayedFileIndex }))];
  for (const candidate of candidates) {
    // Use the same strict saved-file admission as explicit Library playback.
    // Do not coerce false, empty or malformed legacy selectors into file zero.
    const selected = captureSavedPlaybackSelection(state.library, candidate?.libraryId, candidate?.fileIndex);
    if (selected) return selected;
  }
  return null;
}

export function restoreLastWatchOnVisit() {
  // An old A promise may never settle after manual B superseded it. It no
  // longer owns selection or restore admission; detach only that stale ref.
  // Its eventual callback still checks exact identity before touching C.
  if (watchRestoreAttempt?.intent && !playbackIntentOwner.owns(watchRestoreAttempt.intent))
    watchRestoreAttempt = null;
  if ((typeof POPUP_HANDOFF !== "undefined" && POPUP_HANDOFF) || !watchRestoreReady
    || watchRestoreSucceeded || watchRestoreAttempt || !viewActive("watch")
    || state.currentSource?.kind !== "idle" || watchPendingSelection || playbackIntentOwner.hasPendingSelection()) return;
  if (nativeRecoveryFragment !== null) {
    watchRestoreSucceeded = true; // Consume before reentering switchView.
    // A genuine selection during Library hydration supersedes the document's
    // native receipt even if that selection later failed before adoption.
    if (playbackIntentOwner.current()) return;
    let receipt = null;
    try { receipt = JSON.parse(decodeURIComponent(nativeRecoveryFragment)); } catch {}
    restoreNativeWatchRecovery(receipt);
    return;
  }
  const target = lastWatchSelection();
  if (!target) return;
  // Restore-in-flight and successful one-shot consumption are independent.
  // A newer manual selection can permanently supersede this token, even when
  // that manual source is still loading while Watch is hidden.
  const attempt = { intent: null, loadId: null };
  watchRestoreAttempt = attempt;
  const progress = target.episode.progress;
  const atMs = !progress?.finished && Number(progress?.positionMs) < Number(progress?.durationMs) * 0.92
    ? Math.max(0, Number(progress?.positionMs) || 0) : 0;
  const finish = (accepted) => {
    if (watchRestoreAttempt !== attempt) return;
    if (accepted && playbackIntentOwner.owns(attempt.intent)
      && playbackIntentOwner.current()?.phase === "adopted") watchRestoreSucceeded = true;
    watchRestoreAttempt = null;
  };
  let pending;
  try {
    pending = playLibraryEpisode(target.pin.libraryId, target.pin.index, {
      resumeAtSeconds: atMs / 1000,
      onIntentStarted: (intent) => { attempt.intent = intent; },
      onLoadRequest: (loadId) => { attempt.loadId = loadId; },
    });
  } catch (error) {
    finish(false);
    console.warn("Could not restore the last Watch selection:", error);
    return;
  }
  void pending.then(
    (accepted) => { finish(accepted); },
    (error) => {
      finish(false);
      console.warn("Could not restore the last Watch selection:", error);
    },
  );
}

export function viewFromLocation() {
  const pathname = window.location.pathname.replace(/\/$/, "") || "/";
  if (tvWatchOnly() && tvHiddenLocation(pathname, window.location.search)) return "home";
  // Retired Android preview pages are noninteractive placeholders. A bookmarked
  // or restored /books or /learning URL reopens the working Watch catalog.
  if (androidSectionsEnabled() && (pathname === "/books" || pathname === "/learning")) return "home";
  return ROUTE_VIEWS[pathname] || (pathname === "/tests" ? "test" : "home");
}

// Android's Watch tab is the existing catalog AND playback destination, not
// another router view. Determine the selected bottom tab from the real route,
// including cold /title loads and Back/Forward, rather than a stale prior tab.
function androidNavigationView(view) {
  if (view === "home" || view === "watch" || view === "calendar") return "watch";
  if (view === "comics" || view === "comic" || VIEW_ROUTES[view] === "/comics") return "comics";
  if (view === "title") {
    const params = new URLSearchParams(window.location.search);
    const feature = String(params.get("f") || "").toLowerCase();
    const section = String(params.get("section") || "").toLowerCase();
    return feature === "comics" || section === "manga" || section === "comics" ? "comics" : "watch";
  }
  return clientFeatures.navFor(view) || view;
}

// Only a Settings detour originating on the actual player returns there.
export function androidWatchTabDestination() {
  return androidSectionsEnabled() && viewActive("settings") && androidWatchSettingsOrigin
    ? "watch" : "home";
}

export function switchView(view, { historyMode = "push", restoreScroll = false, query } = {}) {
  const androidSections = androidSectionsEnabled();
  if (tvWatchOnly()) {
    // Canonicalize a reading bookmark/history entry in place, rather than
    // leaving a dead Comics/Books/Study page in TV's Back stack.
    if (tvHiddenLocation(window.location.pathname, window.location.search)) {
      view = "home";
      historyMode = "replace";
      restoreScroll = false;
    } else if (tvHiddenView(view)) return;
  }
  // This check MUST precede search dismissal, player cleanup, scroll saves and
  // history writes: disabled future destinations have zero navigation effects.
  if (androidSections && (view === "books" || view === "learning")) return;
  const epoch = ++navigationEpoch;
  const retainedWatchSource = view === "watch" && !viewActive("watch") && !watchPendingSelection
    ? state.currentSource : null;
  // Old preview deep links are replaced, never added to the Back stack. This
  // also handles a browser history traversal to one of those old entries.
  if (androidSections && ["/books", "/learning"].includes(window.location.pathname.replace(/\/$/, ""))) {
    historyMode = "replace";
    restoreScroll = false;
  }
  if (!learningEnabled && ["study", "review", "test"].includes(view)) view = "home";
  const leavingSettings = androidSections && viewActive("settings") && view !== "settings";
  // A departure, a replacement, or a traversal into Settings never inherits
  // the previous entry's authorization. Only the actual push below creates it.
  if (view !== "settings" || historyMode !== "push") androidSettingsBackEntry = null;
  let authorizeSettingsBack = false;
  if (androidSections && view === "settings" && historyMode === "push" && !viewActive("settings")) {
    // Settings is a sibling route, not the Watch root. Keep the exact
    // originating movie URL (including its key/query) for Android Back.
    androidMovieSettingsOrigin = currentAndroidMovieTitleRoute()
      || (viewActive("watch") && failedAndroidMoviePlaybackRoute
        && Date.now() - failedAndroidMoviePlaybackRoute.recordedAt < 20 * 60_000
        ? failedAndroidMoviePlaybackRoute : null);
    androidWatchSettingsOrigin = viewActive("watch") && !androidMovieSettingsOrigin;
    authorizeSettingsBack = Boolean(
      (viewActive("watch") && window.location.pathname === VIEW_ROUTES.watch)
      || (androidMovieSettingsOrigin && !androidMovieSettingsOrigin.fromFailedPlay
        && viewActive("title") && window.location.pathname === VIEW_ROUTES.title)
    );
    failedAndroidMoviePlaybackRoute = null;
  }
  if (leavingSettings && historyMode === "none" && androidMovieSettingsOrigin
    && (view === "home" && [VIEW_ROUTES.home, "/"].includes(window.location.pathname)
      || view === "watch" && androidMovieSettingsOrigin.fromFailedPlay
        && window.location.pathname === VIEW_ROUTES.watch)) {
    // Some Android WebView history stacks expose an older /home entry when
    // native Back skips a pushState title entry. Restore that exact title
    // *in-place*, never push another entry or change an unrelated destination.
    window.history.replaceState(androidMovieSettingsOrigin.state || { view: "title" },
      "", androidMovieSettingsOrigin.url);
    view = "title";
    restoreScroll = true;
  }
  if (leavingSettings && androidMovieSettingsOrigin) {
    if (view === "title" && window.location.pathname === VIEW_ROUTES.title
      && window.location.search === androidMovieSettingsOrigin.search)
      viewScroll.set(`title${androidMovieSettingsOrigin.search}`, androidMovieSettingsOrigin.scroll);
    androidMovieSettingsOrigin = null;
  }
  if (leavingSettings && androidWatchSettingsOrigin) {
    if (historyMode === "none" && view === "home" && [VIEW_ROUTES.home, "/"].includes(window.location.pathname)) {
      window.history.replaceState({ view: "watch" }, "", VIEW_ROUTES.watch);
      view = "watch";
      restoreScroll = true;
    }
    androidWatchSettingsOrigin = false;
  }
  if (androidSections && failedAndroidMoviePlaybackRoute && view !== "settings"
    && (view !== "watch" || viewActive("watch"))) failedAndroidMoviePlaybackRoute = null;
  if (catalogSearchIsOpen()) closeCatalogSearch();
  if (view === "watch") clearManualFloating();
  if (!VIEW_ROUTES[view]) view = "home";
  const settingsReturn = $("#settings-return-title");
  // Android returns from Settings through its own Back handling (below), not this button.
  const fromTitle = !androidSections && view === "settings" && viewActive("title") && historyMode === "push"
    && window.location.pathname === "/title";
  // The desktop movie-return flow; Android uses its own Settings Back (above).
  const origin = androidSections ? null : movieReturnOrigin;
  const enteringMovieWatch = Boolean(origin && !origin.enteredWatch && view === "watch"
    && viewActive("title") && historyMode === "push"
    && origin.url === window.location.pathname + window.location.search + window.location.hash
    && playbackIntentOwner.canContinue(origin.intent));
  const failedMovieSettings = Boolean(origin?.failedAt !== null && origin?.failedAt !== undefined
    && view === "settings" && viewActive("watch") && historyMode === "push"
    && window.history.state?.movieOriginId === origin.id
    && playbackIntentOwner.owns(origin.intent) && Date.now() - origin.failedAt < 20 * 60_000);
  const titleReturn = fromTitle ? { url: window.location.pathname + window.location.search + window.location.hash,
    scroll: window.scrollY } : failedMovieSettings ? { url: origin.url, scroll: origin.scroll } : null;
  if (fromTitle || enteringMovieWatch) {
    const saved = titleReturn || { url: origin.url, scroll: origin.scroll };
    window.history.replaceState({ ...window.history.state, titleSettingsReturn: saved }, "", saved.url);
  }
  if (enteringMovieWatch) origin.enteredWatch = true;
  else if (!(view === "watch" && viewActive("watch") && historyMode === "push")) movieReturnOrigin = null;
  if (view !== "title" && viewActive("title")) retireTitleMovieSelection();
  // A Watch -> Settings detour owns suspension before any new automatic
  // floating/PiP handoff. Starting one here sets the floating/pending exemption
  // and bypasses the settled decoder's exact pause ticket. Existing explicit
  // floating surfaces are still exempt in stopPlaybackIfHiddenAfterNavigation.
  const preserveSettingsPlayback = authorizeSettingsBack && androidWatchSettingsOrigin && view === "settings";
  if (!preserveSettingsPlayback) updateFloatingPlayback(view);
  const returningSettingsPlayback = leavingSettings && view === "watch" && androidSettingsPlaybackDetour;
  const retiringSettingsPlayback = androidSettingsPlaybackDetour && !returningSettingsPlayback
    && (leavingSettings || (view === "settings" && historyMode !== "push"));
  if (retiringSettingsPlayback) {
    androidSettingsPlaybackDetour = false;
    if (finishWatchSettingsDetour({ resume: false }))
      stopPlaybackIfHiddenAfterNavigation(view, { retiringSettingsPlayback: true });
  }
  if (stopPlaybackIfHiddenAfterNavigation(view, {
    preserveSettingsPlayback,
  })) {
    androidSettingsPlaybackDetour = true;
    // An adopted real player has already satisfied the one-shot Watch restore.
    // Clearing its downloads in Settings must not start a generic last source.
    watchRestoreSucceeded = true;
  }
  // The hidden, paused Watch view must not keep refreshing the torrent's
  // 30-minute server TTL. Resume the heartbeat only while Watch is visible;
  // floating playback is deliberately exempt from the hidden-page pause.
  if (view === "watch" && state.currentSource?.sessionId && !state.transferStatsTimer)
    startTransferStats(state.currentSource.sessionId);
  if (view !== "watch") {
    if (typeof clearNativeWatchSelection === "function") clearNativeWatchSelection({ preserveAdopted: true });
    clearAutoNext();
    closePlayerPopovers();
    if ($("#player-subtitle-dialog")?.open) $("#player-subtitle-dialog").close();
    phonePlayerNavigationHook?.();
  }
  // Capture the old route's scroll before changing which view is visible.
  const previousScrollY = window.scrollY;
  if (lastViewKey) viewScroll.set(lastViewKey, previousScrollY);
  if (view !== "home" && state.homeLoaded && $("#view-home")?.classList.contains("is-active")) {
    saveHomePlace();
  }
  $$(".view").forEach((element) => element.classList.toggle("is-active", element.id === `view-${view}`));
  // The top bars switch on this attribute (styles.css). A :has(#view-home.is-active)
  // check on the shell made every "is-active" change restyle the whole page.
  $(".app-shell")?.setAttribute("data-active-view", view);
  paintAppUpdateCard();
  const topbarLabel = $("#app-topbar-view-label");
  const sectionLabel = androidSections && (view === "home" || view === "watch") ? "Watch"
    : androidSections && view === "title" ? (androidNavigationView(view) === "comics" ? "Comics" : "Watch")
    : ({ home: "Home", watch: "Watch", library: "Library", calendar: "Calendar", study: "Study", review: "Review", test: "Tests", settings: "Settings", title: "Library" })[view] || clientFeatures.viewLabel(view);
  if (topbarLabel) {
    // The same label is the i18n source of truth; no mutation observer is
    // necessary and language changes cannot restore an obsolete Android name.
    if (androidSections) topbarLabel.setAttribute("data-i18n", sectionLabel);
    topbarLabel.textContent = t(sectionLabel);
  }
  if (androidSections) {
    // These headings are announced even when visually hidden. Keep their i18n
    // keys aligned, so a later language change cannot restore "Home".
    const homeHeading = $("#home-heading");
    if (homeHeading) {
      homeHeading.setAttribute("data-i18n", "Watch");
      homeHeading.textContent = t("Watch");
    }
    const homeButton = $("#section-home-button");
    if (homeButton) {
      homeButton.setAttribute("data-i18n-aria-label", "Watch");
      homeButton.setAttribute("data-i18n-title", "Watch");
      homeButton.setAttribute("aria-label", t("Watch"));
      homeButton.title = t("Watch");
    }
  }
  if ($(".app-shell")?.classList.contains("sidebar-expanded")) setSidebarExpanded(false, { persist: false });
  if (view !== "title" || androidSections) {
    const navView = androidSections ? androidNavigationView(view) : clientFeatures.navFor(view) || view;
    $$(".nav-btn").forEach((button) => {
      const selected = button.dataset.view === navView;
      button.classList.toggle("is-active", selected);
      if (androidSections && selected) button.setAttribute("aria-current", "page");
      else button.removeAttribute("aria-current");
    });
  }
  // Feature views with keepQuery: a sidebar click (push without a query) opens
  // the bare route, internal navigation passes { query }, reload and Back keep it.
  const featureQuery = clientFeatures.keepsQuery(view)
    ? (typeof query === "string" ? (query && !query.startsWith("?") ? `?${query}` : query)
      : historyMode === "push" ? "" : window.location.search)
    : null;
  const keepQuery = view === "title" || featureQuery !== null;
  const route = keepQuery ? `${VIEW_ROUTES[view]}${view === "title" ? window.location.search : featureQuery}` : VIEW_ROUTES[view];
  const here = keepQuery ? `${window.location.pathname}${window.location.search}` : window.location.pathname;
  // Replace the failed Watch entry (not the title) so ordinary browser Back
  // and the explicit Settings return both reach the original title directly.
  if (failedMovieSettings) window.history.replaceState({ view, titleReturn }, "", route);
  else if (historyMode === "replace") window.history.replaceState({ view }, "", route);
  else if (historyMode === "push" && here !== route) {
    if (authorizeSettingsBack) {
      // Android: only this Settings entry may answer the app's Back (handleAndroidSettingsBack).
      const id = ++androidSettingsBackSerial;
      window.history.pushState({ view, lvlAndroidSettingsBack: id }, "", route);
      androidSettingsBackEntry = { id, href: window.location.href, pending: false };
    } else window.history.pushState(titleReturn ? { view, titleReturn }
      : enteringMovieWatch ? { view, movieOriginId: origin.id } : { view }, "", route);
  }
  if (settingsReturn) {
    const saved = view === "settings" ? window.history.state?.titleReturn : null;
    settingsReturn.hidden = !saved || typeof saved.url !== "string" || !saved.url.startsWith("/title?");
    settingsReturn.onclick = settingsReturn.hidden ? null : () => {
      const current = window.history.state?.titleReturn;
      if (viewActive("settings") && current?.url === saved.url) window.history.back();
    };
  }
  if (view === "title") renderTitlePage();
  else if (document.title !== DEFAULT_DOCUMENT_TITLE) document.title = DEFAULT_DOCUMENT_TITLE;
  if (epoch !== navigationEpoch) return;
  if (typeof refreshRandomPickIndicator === "function") refreshRandomPickIndicator();
  if (epoch !== navigationEpoch) return;
  const previousKey = lastViewKey;
  lastViewKey = keepQuery ? `${view}${window.location.search}` : view;
  if (restoreScroll) {
    const saved = view === "title" && previousKey === "settings" ? window.history.state?.titleSettingsReturn : null;
    const exact = saved?.url === window.location.pathname + window.location.search + window.location.hash
      && Number.isFinite(saved.scroll) && saved.scroll >= 0;
    const top = exact ? saved.scroll : viewScroll.get(lastViewKey) || 0;
    requestAnimationFrame(() => {
      if (epoch === navigationEpoch) window.scrollTo({ top, behavior: "instant" });
    });
  } else if (previousKey && previousKey !== lastViewKey && previousScrollY !== 0) {
    window.scrollTo({ top: 0, behavior: "instant" });
  }
  if (view === "library") {
    renderLibrary();
    if (epoch !== navigationEpoch) return;
    void loadHomeCatalog({ skipFreshLibraryRecommendations: true });
  }
  if (epoch !== navigationEpoch) return;
  if (view === "calendar") calendarUi.activate();
  else calendarUi.deactivate();
  if (epoch !== navigationEpoch) return;
  clientFeatures.showView(view);
  if (epoch !== navigationEpoch) return;
  if (view === "settings") {
    renderSettings();
  }
  if (view === "home") void loadHomeCatalog();
  if (epoch !== navigationEpoch) return;
  if (returningSettingsPlayback) {
    androidSettingsPlaybackDetour = false;
    // The Watch DOM and its actual route are active before any playback request.
    finishWatchSettingsDetour({ resume: true });
  } else if (view === "watch") restoreLastWatchOnVisit();
  if (epoch !== navigationEpoch) return;
  if (view === "watch" && typeof restoreAdoptedNativeWatchSelection === "function")
    restoreAdoptedNativeWatchSelection();
  // If Home retired an extraction, a paused Watch has no timeupdate to
  // restart it. Recheck the retained file as soon as its Watch is visible,
  // without discarding attached tracks or already completed cue windows.
  if (epoch === navigationEpoch && retainedWatchSource?.kind === "torrent"
    && state.currentSource === retainedWatchSource && !watchPendingSelection)
    loadMoreEmbeddedSubtitles({ seeked: true });
}

// The phone popover state lives in the app shell, not the router. Register its
// dismissal hook at startup rather than importing app.js into navigation.
let phonePlayerNavigationHook = null;
export function registerPhonePlayerNavigationHook(callback) {
  phonePlayerNavigationHook = typeof callback === "function" ? callback : null;
}

export let lastViewKey = "";

export async function navigateWatchToLibrary(openDestination) {
  // Keep the originating click active for desktop PiP if the user selected it.
  openDestination();
}

export function setSidebarExpanded(expanded, { persist = false } = {}) {
  const allowExpand = window.innerWidth > 680;
  const next = Boolean(expanded && allowExpand);
  // The popover belongs to the expanded sidebar. Its fixed positioning would
  // otherwise leave an orphaned menu visible after the drawer is collapsed.
  if (!next) closeUpdateNotificationPopover();
  $(".app-shell").classList.toggle("sidebar-expanded", next);
  const label = next ? "Collapse navigation" : "Expand navigation";
  // Keep the translation annotations and the live label in sync. Otherwise
  // changing language can announce "Expand" while the drawer is already open.
  for (const toggle of [$("#sidebar-toggle"), $("#app-sidebar-toggle"), $("#section-sidebar-toggle")]) {
    if (!toggle) continue;
    toggle.setAttribute("aria-expanded", String(next));
    toggle.setAttribute("data-i18n-aria-label", label);
    toggle.setAttribute("data-i18n-title", label);
    toggle.setAttribute("aria-label", t(label));
    toggle.title = t(label);
  }
  // Drawer expansion is intentionally session-only. Persisting it in either
  // localStorage or SQLite made a refresh reopen the drawer over the player.
  // Keep the option for existing callers, but never write UI visibility.
  void persist;
}

export function activeSidebarLauncher() {
  return $("#view-home")?.classList?.contains("is-active") === false
    ? ($("#section-sidebar-toggle") || $("#app-sidebar-toggle")) : $("#app-sidebar-toggle");
}
