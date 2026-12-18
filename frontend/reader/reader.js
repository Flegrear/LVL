// Comic reader, laid out after the "PANEL" reference: chapters
// down the left, title and page count on top, the page in the middle, and
// progress, chapter buttons, page thumbnails and settings at the bottom.
// Pages come from api.pageUrl(id, n); progress is saved per page.
import { escapeHtml } from "../ui/ui.js";
import { t } from "../ui/ui-i18n.js";
import { atEnd, cascadeBridgePageWindow, cascadeBridgeSameOwner, clickAction, colorTemperatureFilter, comfortFilter, createReaderChapterAdvanceGate, createReaderScrollIntentController, createReaderTapGuard, createReaderUnitTransition, CREDIT_STRIP_ROWS, creditStripRows, defaultMode, keyAction, knownLatestReaderChapter, MAX_NEXT_CHAPTER_PRELOAD, narrowTallReaderPage, nextChapterPreloadTargets, normalizeComfort, normalizeMode, normalizeNextChapterPreload, readerAndroidTapAction, readerChapterIdentity, readerChapterNeighbours, readerChapterPosition, readerPageCount, readerSourceAtLatest, spreadOf, startPage, step, stripStep, wheelAction } from "./reader-core.js";
import { createOrderedReaderPages, readerPageAtOffset } from "./reader-page-window.js";
import { loadPageWithCacheRecovery } from "./image-decode-recovery.js";

const COMFORT_KEY = "lvl-reader-comfort-v1";
const DISPLAY_KEY = "lvl-reader-display-v1";
const SIDEBAR_KEY = "lvl-reader-sidebar-v1";
// Keep in step with the max-width:900px block in reader.css.
const NARROW_QUERY = "(max-width: 900px)";
// Page previews in the bottom bar can be turned off (they give away what's coming).
const PREVIEWS_KEY = "lvl-reader-previews-v1";
const CHAPTER_PRELOAD_KEY = "lvl-reader-next-chapters-v1";
const modeKey = (workId) => `lvl-reader-mode-v1:${workId}`;
const read = (key, fallback) => { try { return JSON.parse(localStorage.getItem(key) || "null") ?? fallback; } catch { return fallback; } };
const SAFE_IMAGE = /^(?:\/api\/comics\/[\w./-]+|https:\/\/[^\s"'()\\<>]+)$/;

// Reader-only icons, so the shared icon set stays as it is.
const ICONS = {
  back: '<path d="m14.5 6-6 6 6 6"/>',
  left: '<path d="m14.5 6-6 6 6 6"/>',
  right: '<path d="m9.5 6 6 6-6 6"/>',
  sidebar: '<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><path d="M9.5 4.5v15"/>',
  fullscreen: '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>',
  vertical: '<rect x="7" y="3.5" width="10" height="7.5" rx="1.2"/><rect x="7" y="13" width="10" height="7.5" rx="1.2"/>',
  double: '<rect x="3.5" y="5" width="8" height="14" rx="1.2"/><rect x="12.5" y="5" width="8" height="14" rx="1.2"/>',
  comfort: '<circle cx="12" cy="12" r="3.5"/><path d="M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6 7 7M17 17l1.4 1.4M5.6 18.4 7 17M17 7l1.4-1.4"/>',
  direction: '<path d="M19 12H5M10 7l-5 5 5 5"/>',
  settings: '<path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/>',
  previews: '<rect x="3" y="7" width="5" height="10" rx="1"/><rect x="9.5" y="7" width="5" height="10" rx="1"/><rect x="16" y="7" width="5" height="10" rx="1"/>',
  single: '<rect x="7" y="4.5" width="10" height="15" rx="1.2"/>',
  collapse: '<path d="m7 10 5 5 5-5"/>',
  reading: '<rect x="4" y="4.5" width="12" height="15" rx="1.5"/><path d="M9 8h11v12h-9"/>',
};
const svg = (name) => `<svg class="reader__icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">${ICONS[name]}</svg>`;
const iconButton = (name, label, extra = "") => `<button class="reader__icon-btn" type="button" data-reader="${name}" aria-label="${escapeHtml(t(label))}" title="${escapeHtml(t(label))}"${extra}>${svg(name)}</button>`;
const mobilePageButton = (side) => `<button class="reader__icon-btn reader__page-arrow" type="button" data-reader="${side}" aria-label="${escapeHtml(t(side === "left" ? "Previous page" : "Next page"))}">${svg(side)}<span class="reader__page-arrow-label" aria-hidden="true"></span></button>`;

const option = (kind, value, label) => `<button class="reader__choice" type="button" data-reader-choice="${kind}" data-choice-value="${value}" aria-pressed="false">${escapeHtml(t(label))}</button>`;
const choiceGroup = (kind, items) => `<div class="reader__choices" role="group">${items.map(([value, label]) => option(kind, value, label)).join("")}</div>`;
const settingSwitch = (name, label) => `<label class="reader__sheet-check"><input type="checkbox" data-reader-switch="${name}" /><span>${escapeHtml(t(label))}</span></label>`;
const preloadSetting = () => `<label class="reader__sheet-select-row"><span>${escapeHtml(t("Preload next chapters"))}</span><select data-reader-preload aria-label="${escapeHtml(t("Preload next chapters"))}">${Array.from({ length: MAX_NEXT_CHAPTER_PRELOAD + 1 }, (_v, count) => `<option value="${count}">${count}</option>`).join("")}</select></label>`;

export function readerMarkup(comic, pages) {
  const cover = SAFE_IMAGE.test(comic.cover || "") ? `<img class="reader__series-cover" src="${escapeHtml(comic.cover)}" alt="" />` : "";
  const genres = (comic.genres || []).slice(0, 3).map((genre) => `<span class="reader__badge">${escapeHtml(t(genre))}</span>`).join("");
  const facts = [comic.year, comic.chapters ? t("{count} chapters", { count: comic.chapters }) : "", comic.volumes ? t("{count} volumes", { count: comic.volumes }) : ""].filter(Boolean).join(" · ");
  const description = String(comic.description || "").replace(/\n{3,}/g, "\n\n").trim();
  const synopsis = description ? `<p class="reader__synopsis" data-see-more>${escapeHtml(description)}</p>` : "";
  const fits = [["height", "Fit height"], ["width", "Fit width"], ["original", "Original size"]];
  return `<aside class="reader__side" aria-label="${escapeHtml(t("Chapters"))}">`
    + `<div class="reader__side-head"><button class="reader__back" type="button" data-reader="close">${svg("back")}<span>${escapeHtml(t("Back to series"))}</span></button><button class="reader__icon-btn reader__side-toggle" type="button" data-reader="sidebar" aria-label="${escapeHtml(t("Hide chapters"))}" title="${escapeHtml(t("Hide chapters"))}" aria-expanded="true">${svg("sidebar")}</button></div>`
    + `<div class="reader__series">${cover}<div><strong>${escapeHtml(comic.title || "")}</strong>${genres ? `<span class="reader__badges">${genres}</span>` : ""}</div></div>`
    + `<div class="reader__side-tabs" role="tablist"><button type="button" role="tab" data-side-tab="chapters" aria-selected="true">${escapeHtml(t("Chapters"))}</button>`
    + `<button type="button" role="tab" data-side-tab="details" aria-selected="false">${escapeHtml(t("Details"))}</button></div>`
    + `<ol class="reader__chapters" data-side-panel="chapters"><li class="reader__note">${escapeHtml(t("Loading…"))}</li></ol>`
    + `<div class="reader__details" data-side-panel="details" hidden>${facts ? `<p class="reader__facts">${escapeHtml(facts)}</p>` : ""}<p class="reader__facts" data-reader-from hidden></p>${synopsis}</div></aside>`
    + `<section class="reader__main">`
    + `<header class="reader__bar"><button class="reader__mobile-back reader__icon-btn" type="button" data-reader="close" aria-label="${escapeHtml(t("Back to series"))}">${svg("back")}</button>${iconButton("sidebar", "Chapters", ' aria-expanded="true"')}`
    + `<div class="reader__heading"><strong>${escapeHtml(comic.title || "")}</strong><span class="reader__chapter-title"></span></div>`
    + `<div class="reader__pager">${iconButton("left", "Page to the left")}<span class="reader__count" aria-live="off"></span>${iconButton("right", "Page to the right")}</div>`
    + `<div class="reader__tools">${iconButton("fullscreen", "Fullscreen")}</div></header>`
    + `<main class="reader__stage" tabindex="0" aria-label="${escapeHtml(t("Reader pages. Tap the middle or press Escape to show controls."))}"></main>`
    + `<div class="reader__page-counter" aria-live="off"></div>`
    + `<footer class="reader__foot"><div class="reader__mobile-pages">${mobilePageButton("left")}<span class="reader__mobile-count" aria-live="off"></span>${mobilePageButton("right")}</div><div class="reader__progress"><span class="reader__end-num" data-reader-start>1</span><span class="reader__mobile-current"></span>`
    + `<input class="reader__slider" type="range" min="1" max="${Math.max(1, pages)}" aria-label="${escapeHtml(t("Page"))}" /><span class="reader__end-num" data-reader-last>${Math.max(1, pages)}</span></div>`
    + `<div class="reader__footrow"><button class="reader__chapter-btn reader__back-footer" type="button" data-reader="close" aria-label="${escapeHtml(t("Back to series"))}">${svg("back")}<span>${escapeHtml(t("Back"))}</span></button>`
    + `<button class="reader__chapter-btn" type="button" data-reader="prevChapter">${svg("left")}<span>${escapeHtml(t("Previous chapter"))}</span></button>`
    + `<div class="reader__strip"><button class="reader__strip-toggle" type="button" data-reader="previews" aria-pressed="true">${svg("collapse")}<span data-previews-label>${escapeHtml(t("Hide pages"))}</span></button>`
    + `<div class="reader__thumbs" role="list" aria-label="${escapeHtml(t("Pages"))}"></div></div>`
    + `<button class="reader__chapter-btn" type="button" data-reader="nextChapter"><span>${escapeHtml(t("Next chapter"))}</span>${svg("right")}</button>`
    + `<div class="reader__icons"><div class="reader__modes" role="group" aria-label="${escapeHtml(t("Reading mode"))}">${iconButton("single", "One page", ' aria-pressed="false"')}${iconButton("double", "Two pages", ' aria-pressed="false"')}${iconButton("vertical", "Cascade", ' aria-pressed="false"')}</div>`
    + `${iconButton("reading", "Reading mode", ' aria-expanded="false"')}`
    + `${iconButton("comfort", "Comfort", ' aria-expanded="false"')}${iconButton("direction", "Reading direction")}${iconButton("settings", "Reader settings", ' aria-expanded="false"')}</div></div><p class="reader__transition-status" role="status" aria-live="polite" hidden></p></footer>`
    + `<div class="reader__sheet-shade" data-reader-sheet-dismiss hidden></div><section class="reader__sheet" role="dialog" aria-modal="true" aria-label="${escapeHtml(t("Reader settings"))}" hidden>`
    + `<div class="reader__sheet-handle" aria-hidden="true"></div><div class="reader__sheet-tabs" role="tablist" aria-label="${escapeHtml(t("Reader settings"))}">`
    + `<button type="button" role="tab" data-reader-sheet-tab="reading" aria-selected="true">${escapeHtml(t("Reading mode"))}</button>`
    + `<button type="button" role="tab" data-reader-sheet-tab="general" aria-selected="false">${escapeHtml(t("General"))}</button>`
    + `<button type="button" role="tab" data-reader-sheet-tab="filters" aria-selected="false">${escapeHtml(t("Filters"))}</button></div>`
    + `<div class="reader__sheet-panel" data-reader-sheet-panel="reading"><h3>${escapeHtml(t("Reading mode"))}</h3>`
    + choiceGroup("layout", [["single", "Paged"], ["double", "Two pages"], ["vertical", "Cascade"], ["vertical-gaps", "Cascade with gaps"]])
    + `<h3>${escapeHtml(t("Direction"))}</h3>`
    + choiceGroup("direction", [["ltr", "Left to right"], ["rtl", "Right to left"]])
    + `<h3>${escapeHtml(t("Page size"))}</h3>` + choiceGroup("fit", fits)
    + settingSwitch("offset", "Shift spread")
    + `<p class="reader__hint">${escapeHtml(t("Tap the center of the page to show or hide controls."))}</p></div>`
    + `<div class="reader__sheet-panel" data-reader-sheet-panel="general" hidden>`
    + `<label class="reader__sheet-select-row" data-reader-source-row hidden><span>${escapeHtml(t("Read from"))}</span><select class="reader__select" data-reader="source" aria-label="${escapeHtml(t("Read from"))}"></select></label>`
    + `<h3>${escapeHtml(t("Background"))}</h3>`
    + choiceGroup("theme", [["black", "Black"], ["dark", "Dark"], ["sepia", "Sepia"], ["white", "White"]])
    + settingSwitch("pageNumber", "Show page number") + settingSwitch("previews", "Page previews") + preloadSetting()
    + `<button type="button" class="reader__sheet-action" data-reader="fullscreen">${svg("fullscreen")}${escapeHtml(t("Fullscreen"))}</button>`
    + `<h3>${escapeHtml(t("Chapters"))}</h3><div class="reader__sheet-chapters">`
    + `<button type="button" class="reader__sheet-action" data-reader="prevChapter">${svg("left")}${escapeHtml(t("Previous chapter"))}</button>`
    + `<button type="button" class="reader__sheet-action" data-reader="nextChapter">${escapeHtml(t("Next chapter"))}${svg("right")}</button></div></div>`
    + `<div class="reader__sheet-panel" data-reader-sheet-panel="filters" hidden><h3>${escapeHtml(t("Brightness"))}</h3>`
    + `<label class="reader__sheet-range"><input type="range" min="0" max="100" step="1" data-comfort="brightness" aria-label="${escapeHtml(t("Brightness"))}" /><output data-reader-brightness>100%</output></label>`
    + `<h3>${escapeHtml(t("Color temperature"))}</h3>`
    + `<label class="reader__sheet-range"><input type="range" min="-100" max="100" step="1" data-comfort="temperature" aria-label="${escapeHtml(t("Color temperature"))}" /><output data-reader-temperature>${escapeHtml(t("Neutral"))}</output></label>`
    + `<div class="reader__temperature-ends" aria-hidden="true"><span>${escapeHtml(t("Cool"))}</span><span>${escapeHtml(t("Warm"))}</span></div>`
    + settingSwitch("grayscale", "Grayscale") + settingSwitch("inverted", "Invert colors")
    + `</div></section>`
    + `</section>`;
}

// options: { fileId, page, comic, api: { readerFile, saveProgress, pageUrl }, chapter, chapters (array or promise of
//   [{ chapter, volume, title, cover }]), source (name of what's open), sources() -> [{ readerId, name, lang, page }]
//   sourceUnits (optional source availability promise with units and source errors),
//   (this chapter elsewhere), onSource(readerId, page), onChapter(chapter, {volume,isCurrent}),
//   onPreloadChapters({ targets, count, source, workId, signal, isCurrent }),
//   onClose(), onPage(fileId, page), onOpenFile(fileId) }. A source's exact volume
//   can come from options.volume or the verified reader metadata. Missing volume
//   (undefined) means unknown; explicit null means this unit has no volume.
export async function openReader(host, { fileId, page = null, comic = {}, api, chapter = null, volume = undefined, chapters = [], source = "", sourceSite = null, sources = null, sourceUnits = null, onSource, onChapter, onPreloadChapters, onCascadeBack, onClose, onPage, onOpenFile, cascadeNotice = false }) {
  const info = await api.readerFile(fileId);
  // Opened from its address alone: the server says which chapter and source this is.
  if (chapter === null || chapter === undefined) chapter = info.chapter ?? info.file?.chapter ?? null;
  if (volume === undefined) {
    if (Object.hasOwn(info, "volume")) volume = info.volume;
    else if (Object.hasOwn(info.file || {}, "volume")) volume = info.file.volume;
  }
  if (!source && info.source) source = info.source;
  const pages = Number(info.pages) || 0;
  let mode = normalizeMode(read(modeKey(info.workId), {}), defaultMode(comic, { wide: window.innerWidth >= 1280 && window.innerWidth > window.innerHeight * 1.3 }));
  let comfort = normalizeComfort(read(COMFORT_KEY, {}));
  const storedDisplay = read(DISPLAY_KEY, {});
  let display = { pageNumber: storedDisplay?.pageNumber !== false,
    grayscale: storedDisplay?.grayscale === true, inverted: storedDisplay?.inverted === true,
    stripGaps: storedDisplay?.stripGaps === true };
  let current = startPage(page, info.file?.progress, pages);
  let chapterDisplayList = Array.isArray(chapters) ? chapters : [];
  let chapterList = chapterDisplayList.filter(item => !item.inferredMissing);
  let sourceListing = null;
  let sourceLastCache = null;
  // Only a scroll-driven, successfully verified chapter handover gets an
  // inline chapter-start banner. Normal opens/resumes must keep their page.
  const showCascadeStart = Boolean(cascadeNotice && page === 0);
  let preloadChapters = normalizeNextChapterPreload(read(CHAPTER_PRELOAD_KEY, 2));
  let saveTimer = 0;
  let wheelAt = 0;
  let zoom = 1;
  let zoomLayout = "";
  let closed = false;
  const chapterAdvance = createReaderChapterAdvanceGate();
  let autoAdvancing = false;
  let preloadController = null;
  let preloadingStarted = false;
  const tapGuard = createReaderTapGuard();
  let autoFullscreenDenied = false;
  let nativeImmersiveWasAcknowledged = false;
  let ownsNativeImmersive = false;
  // A C-owned atomic handover first opens this reader into a detached staging
  // host. If initialization throws, no handle exists for C to close. Keep every
  // global/root listener and observer inside one abortable initialization.
  const listeners = new AbortController();
  let observeNative = null;
  let thumbObserver = null;
  const trimmed = new Map();
  let verticalLoader = null;
  let pagedLoader = null;
  let pagedPageOrder = [];
  let verticalPages = [];
  let verticalAnchor = 0;
  let scrollFrame = 0;
  let fitResizeFrame = 0;
  let scrollIntent = null;
  let unitTransition = null;
  let chapterTransitionGeneration = 0;
  let cascadeBridge = null;
  let initialPageStatus = "pending";
  let resolveInitialPage;
  const initialPageReady = new Promise((resolve) => { resolveInitialPage = resolve; });
  const settleInitialPage = (ready) => {
    if (initialPageStatus !== "pending") return;
    initialPageStatus = ready ? "ready" : "failed";
    resolveInitialPage(ready);
  };
  // Pages found to be wider than tall; two-page mode shows them alone.
  const wide = new Set();
  const pairing = () => ({ ...mode, wide });

  const root = document.createElement("div");
  try {
  root.className = "reader";
  root.setAttribute("role", "dialog");
  root.setAttribute("aria-label", t("Reader"));
  root.tabIndex = -1;
  root.innerHTML = readerMarkup(comic, pages);
  // Up to 900px wide the chapter list covers the page (reader.css), so it starts closed there
  // and closes after a chapter is picked; the saved choice is for the wide layout beside the page.
  const narrow = () => Boolean(window.matchMedia?.(NARROW_QUERY).matches);
  root.dataset.sidebar = !narrow() && read(SIDEBAR_KEY, window.innerWidth >= 1100) ? "open" : "closed";
  const syncSidebar = () => {
    for (const button of root.querySelectorAll('button[data-reader="sidebar"]'))
      button.setAttribute("aria-expanded", String(root.dataset.sidebar === "open"));
  };
  syncSidebar();
  host.append(root);
  const stage = root.querySelector(".reader__stage");
  const count = root.querySelector(".reader__count");
  const slider = root.querySelector(".reader__slider");
  const thumbs = root.querySelector(".reader__thumbs");
  const transitionStatus = root.querySelector(".reader__transition-status");
  const sheet = root.querySelector(".reader__sheet");
  const sheetShade = root.querySelector(".reader__sheet-shade");
  const onAndroidPhone = () => document.documentElement.classList.contains("lvl-android")
    && window.matchMedia?.("(max-width: 680px)")?.matches;
  let sheetTrigger = null;
  const saveDisplay = () => {
    try { localStorage.setItem(DISPLAY_KEY, JSON.stringify(display)); } catch {}
  };
  function closeSheet({ restoreFocus = true } = {}) {
    if (sheet.hidden) return;
    sheet.hidden = true;
    sheetShade.hidden = true;
    for (const part of [stage, root.querySelector(".reader__bar"), root.querySelector(".reader__foot")]) part.inert = false;
    sheetTrigger?.setAttribute("aria-expanded", "false");
    if (restoreFocus && sheetTrigger?.isConnected) sheetTrigger.focus({ preventScroll: true });
    sheetTrigger = null;
  }
  function selectSheetTab(name) {
    for (const tab of sheet.querySelectorAll("[data-reader-sheet-tab]"))
      tab.setAttribute("aria-selected", String(tab.dataset.readerSheetTab === name));
    for (const panel of sheet.querySelectorAll("[data-reader-sheet-panel]"))
      panel.hidden = panel.dataset.readerSheetPanel !== name;
    if (name === "general") void loadSources();
  }
  function syncSheet() {
    for (const choice of sheet.querySelectorAll("[data-reader-choice]")) {
      const field = choice.dataset.readerChoice;
      const selected = field === "theme" ? comfort.theme
        : field === "layout" && mode.layout === "vertical" && display.stripGaps ? "vertical-gaps" : mode[field];
      choice.setAttribute("aria-pressed", String(selected === choice.dataset.choiceValue));
    }
    for (const input of sheet.querySelectorAll("[data-reader-switch]")) {
      const field = input.dataset.readerSwitch;
      input.checked = field === "offset" ? mode.offset : field === "previews" ? previews : Boolean(display[field]);
      if (field === "offset") input.disabled = mode.layout !== "double";
    }
    root.dataset.pageNumber = display.pageNumber ? "on" : "off";
    root.dataset.stripGaps = display.stripGaps ? "on" : "off";
    const preloadSelect = sheet.querySelector("[data-reader-preload]");
    if (preloadSelect) preloadSelect.value = String(preloadChapters);
  }
  function openSheet(tab = "reading", trigger = null) {
    setChromeHidden(false);
    for (const name of ["settings", "reading", "comfort"])
      root.querySelector(`button[data-reader="${name}"]`)?.setAttribute("aria-expanded", "false");
    sheetTrigger = trigger;
    sheetTrigger?.setAttribute("aria-expanded", "true");
    syncSheet();
    selectSheetTab(tab);
    sheetShade.hidden = false;
    sheet.hidden = false;
    for (const part of [stage, root.querySelector(".reader__bar"), root.querySelector(".reader__foot")]) part.inert = true;
    sheet.querySelector('[data-reader-sheet-tab][aria-selected="true"]')?.focus({ preventScroll: true });
  }

  // The Android bridge hides system bars only; this reader keeps ownership of its
  // image, scroll position and chrome. A browser denied fullscreen still reads normally.
  const nativeImmersive = (on) => {
    try {
      const accepted = window.lvlAndroid?.requestReaderImmersive?.(on) === true;
      if (accepted && on && root.isConnected) ownsNativeImmersive = true;
      if (accepted && !on) ownsNativeImmersive = false;
      return accepted;
    } catch { return false; }
  };
  function setChromeHidden(hidden, { notifyNative = true } = {}) {
    if (closed || root.classList.contains("is-chrome-hidden") === hidden) return;
    // Explicit center reveal and native Back cancel any queued touch/wheel
    // momentum; layout-driven scroll events must not hide controls again.
    if (!hidden) scrollIntent?.reveal();
    root.classList.toggle("is-chrome-hidden", hidden);
    // Hidden toolbar buttons must not become invisible keyboard tab stops.
    for (const selector of [".reader__bar", ".reader__foot"]) {
      const bar = root.querySelector(selector);
      if (bar) bar.inert = hidden;
    }
    if (hidden) {
      closeSheet({ restoreFocus: false });
      // A focused hidden toolbar would otherwise reopen itself via :focus-within.
      stage.focus({ preventScroll: true });
    }
    if (notifyNative) nativeImmersive(hidden);
  }
  function browserFullscreen({ explicit = false } = {}) {
    if (closed || document.fullscreenElement || !root.requestFullscreen || (!explicit && autoFullscreenDenied)) return;
    // Fullscreen API needs a live user gesture. Scroll listeners have none, so
    // scrolling uses the always-available in-page immersive layout instead.
    if (window.navigator?.userActivation?.isActive === false) return;
    if (!explicit && (!narrow() || !window.matchMedia?.("(pointer: coarse)")?.matches)) return;
    try { Promise.resolve(root.requestFullscreen()).catch(() => { autoFullscreenDenied = true; }); }
    catch { autoFullscreenDenied = true; }
  }
  function enterImmersive({ gesture = false } = {}) {
    if (closed) return;
    const wasHidden = root.classList.contains("is-chrome-hidden");
    if (!wasHidden) setChromeHidden(true);
    if (gesture && !window.lvlAndroid?.requestReaderImmersive) browserFullscreen();
  }
  // Android Back leaves native immersive before navigating. Its acknowledgement
  // restores the toolbar without initiating a second bridge request.
  observeNative = typeof MutationObserver === "function"
    ? new MutationObserver(() => {
      const acknowledged = document.documentElement.classList.contains("android-reader-immersive");
      if (acknowledged) nativeImmersiveWasAcknowledged = true;
      else if (nativeImmersiveWasAcknowledged) {
        nativeImmersiveWasAcknowledged = false;
        setChromeHidden(false, { notifyNative: false });
      }
    }) : null;
  observeNative?.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
  const onFullscreenChange = () => {
    if (!document.fullscreenElement && !window.lvlAndroid?.requestReaderImmersive)
      setChromeHidden(false, { notifyNative: false });
  };
  document.addEventListener("fullscreenchange", onFullscreenChange, { signal: listeners.signal });

  const url = (n) => api.pageUrl(fileId, n);
  // Sources that stamp a credit strip onto their page files (MangaFox): each page is
  // shown without it, cropped once in a canvas (pages come through LVL, same origin).
  const trim = info.trim === "credit-strip";
  // Cropped-page object URLs are owned by this attempt, even before it returns.
  const trimming = new Map(); // page -> Promise<object URL | null>
  const src = (n) => trimmed.get(n) || url(n);
  async function cropStrip(img) {
    const width = img.naturalWidth;
    const height = img.naturalHeight;
    const rows = Math.min(height, CREDIT_STRIP_ROWS);
    if (!width || rows < 40) return null;
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = rows;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    context.drawImage(img, 0, height - rows, width, rows, 0, 0, width, rows);
    const rgba = context.getImageData(0, 0, width, rows).data;
    const gray = new Uint8Array(width * rows);
    for (let i = 0, j = 0; j < gray.length; i += 4, j += 1) gray[j] = (rgba[i] * 299 + rgba[i + 1] * 587 + rgba[i + 2] * 114) / 1000;
    const cut = creditStripRows(gray, width, rows);
    if (!cut) return null;
    canvas.height = height - cut;
    context.drawImage(img, 0, 0);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.95));
    return blob ? URL.createObjectURL(blob) : null;
  }
  function trimPage(n, img) {
    if (!trim || closed || trimmed.has(n) || img.src.startsWith("blob:")) return;
    if (!trimming.has(n)) {
      trimming.set(n, cropStrip(img).catch(() => null).then((objectUrl) => {
        if (objectUrl && (closed || !stage.contains(img) || img.dataset.readerState === "evicted")) {
          URL.revokeObjectURL(objectUrl);
          return null;
        }
        if (objectUrl) trimmed.set(n, objectUrl);
        return objectUrl;
      }).finally(() => trimming.delete(n)));
    }
    void trimming.get(n).then((objectUrl) => {
      if (!objectUrl || closed) return;
      for (const page of stage.querySelectorAll(`img.reader__page[data-page="${n}"]`))
        if (!page.src.startsWith("blob:") && page.dataset.readerState !== "evicted") page.src = objectUrl;
      const thumb = thumbs.querySelector(`[data-reader-page="${n}"] img`);
      if (thumb) {
        if (thumb.hasAttribute("src")) { thumb.dataset.previewState = "loading"; thumb.src = objectUrl; }
        else thumb.dataset.src = objectUrl;
      }
    });
  }
  const watchPage = (img) => { if (trim) img.addEventListener("load", () => trimPage(Number(img.dataset.page), img)); };
  let pagedPrefetch = [];
  const clearPagedPrefetch = () => {
    for (const img of pagedPrefetch) img.removeAttribute("src");
    pagedPrefetch = [];
  };
  const preload = (from) => {
    clearPagedPrefetch();
    for (let n = from + 1; n <= from + 3 && n < pages; n += 1) {
      if (trimmed.has(n)) continue;
      const img = new Image();
      pagedPrefetch.push(img);
      img.src = url(n);
    }
  };
  thumbs.innerHTML = Array.from({ length: pages }, (_v, n) => `<button class="reader__thumb" type="button" role="listitem" data-reader-page="${n}" aria-label="${escapeHtml(t("Page {number}", { number: n + 1 }))}">`
    + `<img data-src="${escapeHtml(url(n))}" alt="" decoding="async" /><span>${n + 1}</span></button>`).join("");
  const thumbCache = new Set();
  const thumbVisible = new Set();
  const evictThumb = (n) => {
    const thumb = thumbs.children[n];
    const img = thumb?.querySelector("img");
    if (!img) return;
    img.dataset.previewState = "idle";
    img.removeAttribute("src");
    img.dataset.src = src(n);
    thumbCache.delete(n);
  };
  const loadThumb = (thumb, revealed = false) => {
    const n = Number(thumb.dataset.readerPage);
    const img = thumb.querySelector("img[data-src]");
    if (!img || thumbCache.has(n)) return;
    if (!revealed && mode.layout === "vertical" && n > (verticalLoader?.visibleThrough ?? current)) return;
    img.dataset.previewState = "loading";
    const address = img.dataset.src;
    img.removeAttribute("data-src");
    thumbCache.add(n);
    img.src = address;
  };
  for (const thumb of thumbs.children) {
    const img = thumb.querySelector("img");
    img.addEventListener("load", () => {
      if (closed || !thumbCache.has(Number(thumb.dataset.readerPage)) || !img.naturalWidth) return;
      img.dataset.previewState = "ready";
      noteSize(Number(thumb.dataset.readerPage), img);
    }, { signal:listeners.signal });
    img.addEventListener("error", () => {
      if (img.hasAttribute("src")) img.dataset.previewState = "failed";
    }, { signal:listeners.signal });
  }
  // Thumbnails are the pages themselves: load only the ones the strip shows,
  // and none while previews are off.
  let previews = read(PREVIEWS_KEY, onAndroidPhone() ? false : true) !== false;
  thumbObserver = "IntersectionObserver" in window ? new IntersectionObserver((entries) => {
    if (!previews || closed) return;
    for (const entry of entries) {
      const number = Number(entry.target.dataset.readerPage);
      if (entry.isIntersecting) thumbVisible.add(number);
      else thumbVisible.delete(number);
    }
    // Keep the visible window (including the observer's margin) intact.
    // A fixed 12-image limit can be smaller than the strip itself, causing
    // continuous eviction and re-observation of still-visible thumbnails.
    for (const n of [...thumbCache]) if (!thumbVisible.has(n)) evictThumb(n);
    for (const n of thumbVisible) {
      const thumb = thumbs.children[n];
      if (thumb) loadThumb(thumb);
    }
  }, { root: thumbs, rootMargin: "0px 120px" }) : null;
  const watchThumbs = () => {
    for (const thumb of thumbs.children) {
      const img = thumb.querySelector("img[data-src]");
      if (!img) continue;
      if (thumbObserver) thumbObserver.observe(thumb);
      else if (previews && thumbCache.size < 12
        && (mode.layout !== "vertical" || Number(thumb.dataset.readerPage) <= (verticalLoader?.visibleThrough ?? current))) {
        loadThumb(thumb);
      }
    }
  };
  const applyPreviews = () => {
    root.dataset.previews = previews ? "on" : "off";
    const toggle = root.querySelector('button[data-reader="previews"]');
    toggle.setAttribute("aria-pressed", String(previews));
    toggle.querySelector("[data-previews-label]").textContent = t(previews ? "Hide pages" : "Show pages");
    if (previews) watchThumbs();
    else {
      thumbObserver?.disconnect();
      thumbVisible.clear();
      for (const n of [...thumbCache]) evictThumb(n);
    }
    syncSheet();
  };
  // The wheel scrolls the strip sideways.
  thumbs.addEventListener("wheel", (event) => {
    if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
    event.preventDefault();
    event.stopPropagation();
    thumbs.scrollLeft += event.deltaY;
  }, { passive: false, signal: listeners.signal });


  function applyComfort() {
    const filter = comfortFilter(comfort);
    // Filter individual pages, not the fixed reader container. Filtering the
    // whole container can turn a WebView compositor failure into a blank screen.
    root.style.removeProperty("filter");
    const imageFilters = [filter.active ? `brightness(${filter.brightness})` : "",
      colorTemperatureFilter(comfort.temperature),
      display.grayscale ? "grayscale(1)" : "", display.inverted ? "invert(1)" : ""].filter(Boolean);
    root.style.setProperty("--reader-page-filter", imageFilters.join(" ") || "none");
    // Match the solid reading surface to the page brightness without adding
    // another filtered compositor layer or dimming the settings controls.
    root.style.setProperty("--reader-brightness-percent", `${Math.round(filter.brightness * 1000) / 10}%`);
    root.dataset.theme = comfort.theme;
    for (const input of root.querySelectorAll("[data-comfort]")) {
      if (input.type === "checkbox") input.checked = comfort[input.dataset.comfort];
      else input.value = String(comfort[input.dataset.comfort]);
    }
    const brightness = sheet.querySelector("[data-reader-brightness]");
    if (brightness) brightness.textContent = `${comfort.brightness}%`;
    const temperature = sheet.querySelector("[data-reader-temperature]");
    if (temperature) temperature.textContent = comfort.temperature === 0 ? t("Neutral")
      : `${t(comfort.temperature < 0 ? "Cool" : "Warm")} ${Math.abs(comfort.temperature)}`;
    syncSheet();
  }

  function saveSoon(immediate = false) {
    clearTimeout(saveTimer);
    const payload = { fileId, page: current, pages, finished: atEnd(current, pages, pairing()),
      ...(info.file?.revision ? { revision: info.file.revision } : {}) };
    const send = () => api.saveProgress(payload, { close: immediate }).catch(() => {});
    if (immediate) return send();
    saveTimer = setTimeout(send, 800);
    return undefined;
  }
  // A normal close attempts a keepalive PUT; a tab/app pagehide also takes a
  // final mounted-only snapshot. Neither event claims a server acknowledgment
  // before the serialized network writer actually accepts the response.
  window.addEventListener("pagehide", () => {
    if (!closed && root.isConnected) void saveSoon(true);
  }, { signal: listeners.signal });

  // Local files go to the next file on disk; source chapters follow the chapter index.
  function chapterTargets() {
    // A local file never silently falls back to a remote/source chapter, even
    // at the boundary where it has no neighbour.
    if (/^f[0-9a-f]{16}$/.test(fileId)) return { prev: info.prev ? { file: info.prev } : null, next: info.next ? { file: info.next } : null };
    const near = readerChapterNeighbours(chapterList, { chapter, volume });
    return { prev: near.prev, next: near.next };
  }

  const lastOnThisSource = () => {
    if (!/^ex-[0-9a-f]{20}$/.test(fileId)) return null;
    if (sourceLastCache?.chapters === chapterList && sourceLastCache?.listing === sourceListing)
      return sourceLastCache.value;
    const value = readerSourceAtLatest(chapterList, { chapter, volume }, sourceListing, fileId, info.sourceId);
    sourceLastCache = { chapters: chapterList, listing: sourceListing, value };
    return value;
  };

  function cascadeChapterLabel(target) {
    if (target?.chapter !== null && target?.chapter !== undefined && String(target.chapter).trim())
      return t("Chapter {number}", { number: String(target.chapter) });
    if (target?.file) return t("Next chapter");
    if (chapter !== null && chapter !== undefined && String(chapter).trim())
      return t("Chapter {number}", { number: String(chapter) });
    return info.file?.name || t("Chapter");
  }

  // A staged reader resolves its first *decoded* page before the routing
  // owner commits an automatic scroll bridge. Neither a metadata response nor
  // a gray placeholder is sufficient to discard the readable old chapter.
  function waitForFirstPage({ timeoutMs = 12000, isCurrent = () => true } = {}) {
    if (closed || !isCurrent()) return Promise.resolve(false);
    if (initialPageStatus !== "pending") return Promise.resolve(initialPageStatus === "ready");
    return new Promise((resolve) => {
      let finished = false;
      const finish = (ok) => {
        if (finished) return;
        finished = true;
        clearTimeout(timeout);
        clearInterval(check);
        resolve(Boolean(ok && !closed && isCurrent()));
      };
      const timeout = setTimeout(() => finish(false), Math.max(100, Math.min(15000, timeoutMs)));
      const check = setInterval(() => { if (closed || !isCurrent()) finish(false); }, 150);
      void initialPageReady.then((ok) => finish(ok));
    });
  }

  function waitForCascadeTail({ timeoutMs = 12000, isCurrent = () => true } = {}) {
    if (closed || !isCurrent() || mode.layout !== "vertical") return Promise.resolve(false);
    if ((verticalLoader?.visibleThrough ?? -1) >= pages - 1) return Promise.resolve(true);
    // Reverse navigation can start on the penultimate old page. Wait for its
    // final page before retaining a following head; otherwise an appended
    // preview could jump past a missing/failed page and spoil the story order.
    return new Promise((resolve) => {
      let finished = false;
      const finish = (ready) => {
        if (finished) return;
        finished = true;
        clearTimeout(timeout);
        clearInterval(check);
        resolve(Boolean(ready && !closed && isCurrent()));
      };
      const checkNow = () => {
        if (closed || !isCurrent()) finish(false);
        else if ((verticalLoader?.visibleThrough ?? -1) >= pages - 1) finish(true);
        else if (verticalLoader?.blockingPage !== null &&
            verticalPages[verticalLoader.blockingPage]?.dataset.readerState === "failed") finish(false);
      };
      const timeout = setTimeout(() => finish(false), Math.max(100, Math.min(15000, timeoutMs)));
      const check = setInterval(checkNow, 120);
      checkNow();
    });
  }

  function snapshotCascadeEdge(edge = "tail") {
    if (closed || !root.isConnected || mode.layout !== "vertical" || !pages) return null;
    if (edge === "tail" && (verticalLoader?.visibleThrough ?? -1) < pages - 1) return null;
    const indices = cascadeBridgePageWindow(pages, edge, edge === "head" ? verticalAnchor : 0);
    const images = indices.map((n) => {
      const image = verticalPages[n];
      if (image?.tagName !== "IMG" || image.dataset.readerState !== "ready" || !image.naturalWidth || !image.naturalHeight)
        return null;
      // The old reader revokes cropped blob URLs when it closes. The original
      // same-origin page endpoint remains valid in the server's bounded cache.
      return { page: n, src: image.src?.startsWith("blob:") ? url(n) : image.currentSrc || image.src || url(n),
        width: image.naturalWidth, height: image.naturalHeight };
    }).filter(Boolean);
    if (!images.length || (edge === "tail" && images.at(-1).page !== pages - 1)) return null;
    const boundary = stage.querySelector(".reader__chapter-boundary");
    const anchorViewportY = boundary
      ? boundary.getBoundingClientRect().top - stage.getBoundingClientRect().top
      : stage.clientHeight * .65;
    return { fileId, workId: info.workId, sourceId: fileId.startsWith("ex-") ? info.sourceId : "local",
      chapter, volume: volume ?? null, pages, edge, images, anchorViewportY };
  }

  // Insert only two already-verified edge images, never a cloned chapter DOM,
  // listener or progress callback. The new reader owns *all* active progress;
  // this neighboring fragment is a reversible, inert visual preview.
  function attachCascadeBridge(snapshot, { side = "before", point = null } = {}) {
    if (closed || mode.layout !== "vertical" || cascadeBridge || !snapshot ||
        !cascadeBridgeSameOwner(snapshot, { fileId, workId: info.workId, sourceId: info.sourceId }) ||
        !["before", "after"].includes(side) || !Array.isArray(snapshot.images) ||
        (side === "after" && (verticalLoader?.visibleThrough ?? -1) < pages - 1) ||
        snapshot.images.length < 1 || snapshot.images.length > 2) return false;
    const fragment = document.createElement("section");
    fragment.className = "reader__bridge-fragment";
    fragment.dataset.readerBridge = side;
    fragment.setAttribute("aria-label", t(side === "before" ? "Previous" : "Next"));
    const seam = document.createElement("div");
    seam.className = "reader__bridge-seam";
    // One seam label survives the atomic swap, not a large End + Start pair.
    seam.textContent = side === "before"
      ? cascadeChapterLabel({ chapter, volume })
      : snapshot.chapter == null ? t("Next chapter") : cascadeChapterLabel(snapshot);
    if (side === "after") fragment.append(seam);
    for (const { page: number, src: imageUrl, width, height } of snapshot.images) {
      if (!Number.isSafeInteger(number) || number < 0 || number >= snapshot.pages ||
          typeof imageUrl !== "string" || !imageUrl || !Number.isFinite(width) || !Number.isFinite(height) ||
          width <= 0 || height <= 0) return false;
      const image = document.createElement("img");
      image.className = "reader__page reader__bridge-image";
      image.dataset.readerBridgePage = String(number);
      image.alt = t("Page {number}", { number: number + 1 });
      image.decoding = "async";
      image.width = width;
      image.height = height;
      image.src = imageUrl;
      fragment.append(image);
    }
    if (side === "before") fragment.append(seam);
    if (side === "before") {
      stage.prepend(fragment);
      stage.querySelector(".reader__chapter-start")?.remove();
    }
    else stage.append(fragment);
    cascadeBridge = { side, fragment, seam, owner: snapshot, armed: false,
      lastScrollTop: 0, forwardAttempted: false, reverseAttempted: false };
    // Both stages are live for this one synchronous route commit. Keep the old
    // boundary at the same viewport coordinate; never scroll to the top of the
    // fresh chapter after a successful automatic handover.
    if (side === "before") {
      const markerTop = seam.getBoundingClientRect().top - stage.getBoundingClientRect().top + stage.scrollTop;
      const y = Math.max(0, Math.min(stage.clientHeight * .9, Number(snapshot.anchorViewportY) || 0));
      stage.scrollTop = Math.max(0, markerTop - y);
    } else if (point && Number.isSafeInteger(point.page)) {
      const active = verticalPages[point.page];
      if (active && stage.contains(active)) {
        const top = active.getBoundingClientRect().top - stage.getBoundingClientRect().top + stage.scrollTop;
        const within = Math.max(0, Number(point.within) || 0);
        const viewportY = Math.max(0, Number(point.viewportY) || 0);
        stage.scrollTop = Math.max(0, top + within - viewportY);
      }
    }
    cascadeBridge.lastScrollTop = stage.scrollTop;
    return true;
  }

  // This compact marker is part of the Cascade itself. The reader still
  // verifies and atomically hands over the next chapter only on *continued*
  // scroll beyond this boundary; preload is optional and independent.
  function renderCascadeMarkers() {
    stage.querySelector(".reader__chapter-start")?.remove();
    stage.querySelector(".reader__chapter-boundary")?.remove();
    if (mode.layout !== "vertical") return;
    if (showCascadeStart && cascadeBridge?.side !== "before") {
      const start = document.createElement("div");
      start.className = "reader__chapter-start";
      start.dataset.readerCascade = "start";
      start.innerHTML = `<strong>${escapeHtml(cascadeChapterLabel({ chapter, volume }))}</strong>`;
      stage.prepend(start);
    }
    const next = lastOnThisSource() === true ? null : chapterTargets().next;
    if (!next) return;
    const boundary = document.createElement("section");
    boundary.className = "reader__chapter-boundary";
    boundary.dataset.readerCascade = "next";
    boundary.setAttribute("aria-label", t("Next chapter"));
    boundary.innerHTML = `<strong>${escapeHtml(cascadeChapterLabel(next))}</strong>`
      + `<span class="reader__chapter-boundary__hint" role="status" aria-live="polite">${escapeHtml(t("Keep scrolling to continue"))}</span>`
      + `<button type="button" class="reader__chapter-boundary__fallback" data-reader="nextChapter" hidden>${escapeHtml(t("Next chapter"))}</button>`;
    // A boundary must not appear while the chapter's earlier pages are still
    // unresolved; it is part of the accepted, completed strip.
    boundary.hidden = Boolean(verticalLoader && verticalLoader.visibleThrough < pages - 1);
    const followingPreview = stage.querySelector('[data-reader-bridge="after"]');
    if (followingPreview) stage.insertBefore(boundary, followingPreview);
    else stage.append(boundary);
  }

  function cascadeBoundaryHint(message, state = "ready") {
    const boundary = stage.querySelector(".reader__chapter-boundary");
    if (!boundary) return;
    boundary.dataset.state = state;
    const hint = boundary.querySelector(".reader__chapter-boundary__hint");
    if (hint) hint.textContent = message;
  }

  function scheduleChapterPreloads() {
    preloadController?.abort();
    preloadController = null;
    if (!preloadingStarted || closed || !root.isConnected || !preloadChapters
        || typeof onPreloadChapters !== "function") return;
    // Network capacity belongs to the current chapter's first page first.
    if (mode.layout === "vertical" && verticalLoader && verticalLoader.visibleThrough < verticalAnchor) return;
    // Keep chapter identity exact. Do not guess at duplicate chapter numbers
    // across volumes, and let the owner resolve this reader's source.
    const targets = nextChapterPreloadTargets(chapterList, { chapter, volume }, preloadChapters);
    if (!targets.length && /^f[0-9a-f]{16}$/.test(fileId) && info.next)
      targets.push({ file: info.next });
    if (lastOnThisSource() === true || !targets.length) return;
    const controller = new AbortController();
    preloadController = controller;
    const isCurrent = () => !closed && root.isConnected && preloadController === controller && !controller.signal.aborted;
    void Promise.resolve().then(() => isCurrent() && onPreloadChapters({
      targets, count: preloadChapters, source, fileId, workId: info.workId,
      signal: controller.signal, isCurrent,
    })).catch(() => {}); // Reading remains usable if the optional warm cache cannot fetch.
  }

  function paintChapters() {
    const list = root.querySelector(".reader__chapters");
    const { index: currentIndex } = readerChapterPosition(chapterList, { chapter, volume });
    const entry = currentIndex >= 0 ? chapterList[currentIndex] : null;
    const chapterName = entry ? t("Chapter {number}", { number: entry.chapter }) : "";
    const detail = String(entry?.title || "").trim();
    root.querySelector(".reader__chapter-title").textContent = entry
      ? (detail && detail.toLowerCase() !== chapterName.toLowerCase() ? `${chapterName} · ${detail}` : chapterName)
      : info.file?.name || "";
    const targets = chapterTargets();
    for (const button of root.querySelectorAll('[data-reader="prevChapter"]')) button.disabled = !targets.prev;
    for (const button of root.querySelectorAll('[data-reader="nextChapter"]')) button.disabled = !targets.next;
    if (!chapterDisplayList.length) { list.innerHTML = `<li class="reader__note">${escapeHtml(info.file?.name || t("No chapter list yet"))}</li>`; renderCascadeMarkers(); return; }
    let index = -1;
    list.innerHTML = chapterDisplayList.map(item => {
      if (!item.inferredMissing) index++;
      const tag = item.inferredMissing ? "div" : "button";
      const attrs = item.inferredMissing ? "" : ` type="button" data-reader-chapter="${escapeHtml(item.chapter)}" data-reader-chapter-index="${index}"${index === currentIndex ? ' aria-current="true"' : ""}`;
      return `<li><${tag} class="reader__ch"${attrs}>`
      + `<span class="reader__ch-number">${escapeHtml(item.chapter)}</span><span><strong>${escapeHtml(item.title || t("Chapter {number}", { number: item.chapter }))}</strong>`
      + `${item.volume ? `<span>${escapeHtml(t("Volume {number}", { number: item.volume }))}</span>` : ""}`
      + (item.missingSources || []).map(name => `<span class="reader__ch-missing">! ${escapeHtml(t("Chapter missing from {source}", { source: name }))}</span>`).join("")
      + `</span></${tag}></li>`;
    }).join("");
    list.querySelector('[aria-current="true"]')?.scrollIntoView({ block: "center" });
    renderCascadeMarkers();
  }

  function pagePlaceholder(n, state = "future", previous = null) {
    const placeholder = document.createElement("div");
    placeholder.className = "reader__page reader__page-placeholder";
    placeholder.dataset.page = String(n);
    placeholder.dataset.readerState = state;
    placeholder.setAttribute("role", "img");
    placeholder.setAttribute("aria-label", t("Page {number}", { number: n + 1 }));
    if (previous?.naturalWidth && previous?.naturalHeight) {
      placeholder.style.aspectRatio = `${previous.naturalWidth} / ${previous.naturalHeight}`;
      placeholder.style.minHeight = "0";
      if (mode.fit === "original") placeholder.style.width = `${previous.naturalWidth}px`;
    }
    return placeholder;
  }

  function loadDecodedPage(n, signal) {
    const load = (address) => new Promise((resolve, reject) => {
      const img = new Image();
      img.className = "reader__page";
      img.dataset.page = String(n);
      img.alt = t("Page {number}", { number: n + 1 });
      img.decoding = "async";
      const cleanup = () => {
        img.removeEventListener("load", complete);
        img.removeEventListener("error", failed);
        signal.removeEventListener("abort", abort);
      };
      const fail = (error) => { cleanup(); reject(error); };
      const complete = () => {
        Promise.resolve(typeof img.decode === "function" ? img.decode() : undefined)
          .then(() => { cleanup(); resolve(img); }, fail);
      };
      const failed = () => fail(new Error(t("Couldn't load page {number}.", { number: n + 1 })));
      const abort = () => { cleanup(); img.removeAttribute("src"); reject(new Error("Page request cancelled")); };
      if (signal.aborted) { abort(); return; }
      signal.addEventListener("abort", abort, { once: true });
      img.addEventListener("load", complete, { once: true });
      img.addEventListener("error", failed, { once: true });
      img.src = address;
    });
    const address = src(n);
    // Local archive bytes and already-trimmed blob URLs must not enter a
    // remote cache recovery route. Only exact remote page image failures can
    // request one decoder-proven, incarnation-scoped source refetch.
    return fileId.startsWith("ex-") && address === url(n)
      ? loadPageWithCacheRecovery(address, { loadImage: load, signal })
      : load(address);
  }

  function render() {
    // Render and scrollIntoView never arm immersive intent. The stage listener
    // only responds to fresh wheel/touch/keyboard/scrollbar navigation.
    verticalLoader?.close();
    verticalLoader = null;
    pagedLoader?.close();
    pagedLoader = null;
    pagedPageOrder = [];
    clearPagedPrefetch();
    verticalPages = [];
    // A layout change discards the optional adjacent preview. It does not
    // change the active chapter's progress or create a second session owner.
    cascadeBridge = null;
    if (scrollFrame) { cancelAnimationFrame(scrollFrame); scrollFrame = 0; }
    for (const objectUrl of trimmed.values()) URL.revokeObjectURL(objectUrl);
    trimmed.clear();
    root.dataset.layout = mode.layout;
    root.dataset.direction = mode.direction;
    root.dataset.fit = mode.fit;
    for (const side of ["left", "right"]) {
      const arrow = root.querySelector(`.reader__mobile-pages [data-reader="${side}"]`);
      const label = t((side === "left") === (mode.direction === "rtl") ? "Next page" : "Previous page");
      arrow.setAttribute("aria-label", label);
      arrow.title = label;
      arrow.querySelector(".reader__page-arrow-label").textContent = label;
    }
    root.querySelector('button[data-reader="single"]').setAttribute("aria-pressed", String(mode.layout === "single"));
    root.querySelector('button[data-reader="vertical"]').setAttribute("aria-pressed", String(mode.layout === "vertical"));
    root.querySelector('button[data-reader="double"]').setAttribute("aria-pressed", String(mode.layout === "double"));
    syncSheet();
    // A paged view starts each page unzoomed. Cascade keeps its zoom across
    // chapters until the layout changes.
    if (mode.layout !== "vertical" || zoomLayout !== mode.layout) zoom = 1;
    zoomLayout = mode.layout;
    applyZoom();
    if (mode.layout === "vertical") {
      verticalAnchor = current;
      stage.innerHTML = Array.from({ length: pages }, (_v, n) => `<div class="reader__page reader__page-placeholder" data-page="${n}" data-reader-state="future" role="img" aria-label="${escapeHtml(t("Page {number}", { number: n + 1 }))}"></div>`).join("");
      verticalPages = [...stage.children];
      if (pages) verticalLoader = createOrderedReaderPages({
        pages, start: current,
        load: loadDecodedPage,
        onReveal: (n, img) => {
          if (closed || mode.layout !== "vertical") return;
          const old = verticalPages[n];
          if (!old || !stage.contains(old)) return;
          img.dataset.readerState = "ready";
          old.replaceWith(img);
          verticalPages[n] = img;
          if (n === verticalAnchor) stage.scrollTop = 0;
          if (noteSize(n, img)) return;
          if (n === verticalAnchor) settleInitialPage(true);
          if (trim) trimPage(n, img); // decoded before mount, so load already fired
          if (previews) {
            const thumb = thumbs.children[n];
            if (thumb?.querySelector("img[data-src]")) {
              if (thumbObserver) { if (thumbVisible.has(n)) loadThumb(thumb, true); }
              else if (thumbCache.size < 12) loadThumb(thumb, true);
            }
          }
          if (n === verticalAnchor) scheduleChapterPreloads();
          if (n === pages - 1) {
            const boundary = stage.querySelector(".reader__chapter-boundary");
            if (boundary) boundary.hidden = false;
          }
        },
        onBlocked: (n, error) => {
          if (closed || mode.layout !== "vertical") return;
          if (n === verticalAnchor && error) settleInitialPage(false);
          let placeholder = verticalPages[n];
          if (!placeholder || !stage.contains(placeholder)) return;
          if (placeholder.tagName === "IMG" || placeholder.dataset.readerState === "failed") {
            const next = pagePlaceholder(n);
            placeholder.replaceWith(next);
            verticalPages[n] = placeholder = next;
          }
          placeholder.dataset.readerState = error ? "failed" : "pending";
          if (error) {
            placeholder.removeAttribute("role");
            placeholder.innerHTML = `<p role="alert">${escapeHtml(t("Couldn't load page {number}.", { number: n + 1 }))}</p>`
              + `<button type="button" data-reader-retry-page="${n}">${escapeHtml(t("Try again"))}</button>`;
          }
        },
        onRelease: (n, img) => {
          if (verticalPages[n] === img && stage.contains(img)) {
            const placeholder = pagePlaceholder(n, "evicted", img);
            img.replaceWith(placeholder);
            verticalPages[n] = placeholder;
            const objectUrl = trimmed.get(n);
            if (objectUrl) { URL.revokeObjectURL(objectUrl); trimmed.delete(n); }
          }
          img.removeAttribute("src");
        },
      });
      renderCascadeMarkers();
      // The restored/explicit start page is the first slot in this window;
      // earlier pages have no layout height, so late image loads cannot move it.
      stage.scrollTop = 0;
    } else {
      const shown = mode.layout === "double" ? spreadOf(current, pages, pairing()) : [current];
      const ordered = mode.direction === "rtl" ? [...shown].reverse() : shown;
      pagedPageOrder = [...shown];
      stage.innerHTML = `<div class="reader__spread">${ordered.map((n) => `<div class="reader__page reader__page-placeholder" data-page="${n}" data-reader-state="pending" role="img" aria-label="${escapeHtml(t("Page {number}", { number: n + 1 }))}"></div>`).join("")}</div>`;
      const slots = new Map([...stage.querySelectorAll(".reader__spread .reader__page")].map((part) => [Number(part.dataset.page), part]));
      // Keep the RTL spread reversed visually. Request/accept page identities
      // in chronological order so the later logical page never appears first.
      pagedLoader = createOrderedReaderPages({
        pages: pagedPageOrder.length, start: 0, ahead: 1, behind: 1,
        load: (index, signal) => loadDecodedPage(pagedPageOrder[index], signal),
        onReveal: (index, img) => {
          const n = pagedPageOrder[index];
          const slot = slots.get(n);
          if (closed || mode.layout === "vertical" || !slot || !stage.contains(slot)) return;
          img.dataset.readerState = "ready";
          slot.replaceWith(img);
          slots.set(n, img);
          if (noteSize(n, img)) return;
          if (index === 0) settleInitialPage(true);
          if (trim) trimPage(n, img);
        },
        onBlocked: (index, error) => {
          if (index === 0 && error) settleInitialPage(false);
          const n = pagedPageOrder[index];
          let slot = slots.get(n);
          if (closed || !slot || !stage.contains(slot)) return;
          if (slot.tagName === "IMG" || slot.dataset.readerState === "failed") {
            const replacement = pagePlaceholder(n, "pending");
            slot.replaceWith(replacement);
            slots.set(n, replacement);
            slot = replacement;
          }
          slot.dataset.readerState = error ? "failed" : "pending";
          if (error) {
            slot.removeAttribute("role");
            slot.innerHTML = `<p role="alert">${escapeHtml(t("Couldn't load page {number}.", { number: n + 1 }))}</p>`
              + `<button type="button" data-reader-retry-page="${n}">${escapeHtml(t("Try again"))}</button>`;
          }
        },
        onRelease: (_index, img) => img.removeAttribute("src"),
      });
      stage.scrollTop = 0;
      preload(Math.max(...shown));
    }
    updateCount();
  }

  // Wide pages (printed double-page spreads) stand alone in two-page mode.
  function noteSize(n, img) {
    const shown = mode.layout === "double" ? spreadOf(current, pages, pairing()) : [current];
    if (mode.fit === "height" && shown.includes(n)
        && narrowTallReaderPage(img.naturalWidth, img.naturalHeight, stage.clientWidth, stage.clientHeight)) {
      // Session-only correction for old saved Fit height, including a single
      // giant stitched page. Do not rewrite the reader's explicit stored mode.
      // Single and Cascade pages can resize in place (no second decode,
      // lost scroll or preloaded-page churn). A double spread needs one
      // re-render as a single page for a usable reading width.
      const wasDouble = mode.layout === "double";
      mode = { ...mode, layout: wasDouble ? "single" : mode.layout, fit: "width" };
      if (wasDouble) { render(); return true; }
      root.dataset.fit = "width";
      syncSheet();
      return false;
    }
    if (closed || wide.has(n) || !(img.naturalWidth > img.naturalHeight * 1.1)) return;
    wide.add(n);
    if (mode.layout === "double" && shown.includes(n)) { render(); return true; }
    return false;
  }

  function reconcileTallPageAfterMount() {
    if (closed || !root.isConnected || mode.fit !== "height") return;
    // A staged reader has zero CSS viewport size even when its first image
    // decoded successfully. Only after the route commits can its intrinsic
    // aspect be compared with the real Android/desktop reading viewport.
    const shown = mode.layout === "double" ? spreadOf(current, pages, pairing()) : [current];
    for (const n of shown) {
      const image = mode.layout === "vertical" ? verticalPages[n]
        : stage.querySelector(`.reader__spread img.reader__page[data-page="${n}"]`);
      if (image?.tagName === "IMG" && image.naturalWidth && image.naturalHeight
          && noteSize(n, image)) break;
      if (mode.fit === "width") break;
    }
  }
  // Orientation/fullscreen may turn an otherwise usable Fit-height page into
  // a sliver. One coalesced frame checks the *already decoded* active image;
  // no new fetch, persistent mode write or reader-owner transition is created.
  window.addEventListener("resize", () => {
    if (closed || fitResizeFrame || mode.fit !== "height") return;
    fitResizeFrame = requestAnimationFrame(() => {
      fitResizeFrame = 0;
      reconcileTallPageAfterMount();
    });
  }, { passive: true, signal: listeners.signal });

  function updateCount() {
    const shown = pages > 0 ? (mode.layout === "double" ? spreadOf(current, pages, pairing()) : [current]) : [];
    const pageText = readerPageCount(current, pages, pairing());
    count.textContent = pageText;
    root.querySelector(".reader__mobile-count").textContent = pageText;
    root.querySelector(".reader__mobile-current").textContent = pageText;
    const floatingCount = root.querySelector(".reader__page-counter");
    floatingCount.textContent = pageText;
    floatingCount.setAttribute("aria-label", pageText
      ? t("Page {page} of {pages}", { page: shown.map((n) => n + 1).join("–"), pages }) : "");
    slider.value = String(current + 1);
    // Progress and previews read left to right in every mode; only pages turn right to left.
    for (const thumb of thumbs.querySelectorAll('[aria-current="true"]')) thumb.removeAttribute("aria-current");
    for (const n of shown) thumbs.children[n]?.setAttribute("aria-current", "true");
    const active = thumbs.children[shown[0]];
    if (active && previews) thumbs.scrollLeft += active.getBoundingClientRect().left - thumbs.getBoundingClientRect().left - (thumbs.clientWidth - active.offsetWidth) / 2;
    // Detached atomic staging readers have no accepted route yet; C will set
    // the initial URL once it mounts. Do not announce a page from a failed or
    // still-unmounted candidate reader.
    if (root.isConnected) onPage?.(fileId, current);
  }

  function showEnd({ failed = false } = {}) {
    if (mode.layout === "vertical" && verticalLoader && verticalLoader.visibleThrough < pages - 1) return;
    if (mode.layout === "vertical" && chapterTargets().next && stage.querySelector(".reader__chapter-boundary")) {
      if (failed) {
        cascadeBoundaryHint(t("Couldn't open the next chapter. Choose Next chapter to try another source."), "error");
        const fallback = stage.querySelector(".reader__chapter-boundary__fallback");
        if (fallback) fallback.hidden = false;
      } else stage.scrollTo({ top:stage.scrollHeight - stage.clientHeight, behavior:"smooth" });
      return;
    }
    const end = document.createElement("div");
    end.className = "reader__endcard";
    const next = lastOnThisSource() === true ? null : chapterTargets().next;
    const knownLatest = lastOnThisSource() === true || (
      !next && knownLatestReaderChapter(fileId, info));
    const chapterName = root.querySelector(".reader__chapter-title").textContent
      || (chapter == null ? t("Chapter") : t("Chapter {number}", { number: String(chapter) }));
    const message = failed && next
      ? t("Couldn't open the next chapter. Choose Next chapter to try another source.")
      : knownLatest ? `${t("Last")} ${t("Chapter").toLocaleLowerCase()}`
        : t("End of {name}", { name: chapterName });
    end.innerHTML = `<p>${escapeHtml(message)}</p>`
      + (next ? `<button class="ui-btn ui-btn--primary" type="button" data-reader="nextChapter">${escapeHtml(t("Next chapter"))}</button>` : "")
      + `<button class="ui-btn ui-btn--secondary" type="button" data-reader="close">${escapeHtml(t("Back to series"))}</button>`;
    stage.querySelector(".reader__endcard")?.remove();
    stage.append(end);
  }

  function go(target) {
    const next = Math.max(0, Math.min(pages - 1, target));
    if (next === current) { if (atEnd(current, pages, pairing())) showEnd(); return; }
    unitTransition?.cancel(); // user kept reading; a stale target must not replace the scene
    chapterAdvance.reset();
    current = next;
    render();
    // Explicit page-turn intent is distinct from layout/thumbnail/scroll
    // measurements calling updateCount(). A restored unacknowledged journal
    // may only be superseded after a deliberate new page selection.
    if (root.isConnected) onPage?.(fileId, current, { explicitPageTurn: true });
    saveSoon();
  }

  // Long strip: one image can be several screens tall (webtoons) and its neighbour can start
  // mid-scene, so Next/Previous move by a screen (a little overlap) instead of jumping to the
  // next image's top, which skipped whatever was between. The page count follows the scroll.
  function scrollStrip(direction) {
    const by = stripStep(stage, direction);
    if (by === 0 && direction < 0 && verticalAnchor > 0 && current === verticalAnchor)
      return go(current - 1);
    if (by === "end") {
      if (verticalLoader && verticalLoader.visibleThrough < pages - 1) return undefined;
      return direction > 0 ? openAutoNext() : showEnd();
    }
    if (by) { enterImmersive(); stage.scrollBy({ top: by, behavior: "smooth" }); }
    return undefined;
  }

  function transitionMessage(message = "") {
    if (closed) return;
    transitionStatus.textContent = message;
    transitionStatus.hidden = !message;
  }
  unitTransition = createReaderUnitTransition({
    currentUnit: () => fileId,
    getWorkId: () => info.workId,
    loadUnit: (id) => api.readerFile(id),
    isCurrentReader: () => !closed && root.isConnected,
    onBusy: (busy) => {
      root.dataset.unitLoading = busy ? "true" : "false";
      if (busy) transitionMessage(t("Opening chapter…"));
      else if (transitionStatus.textContent === t("Opening chapter…")) transitionMessage();
    },
    onError: (message) => {
      setChromeHidden(false); // a failed cascade auto-next must be readable, not hidden under immersive chrome
      transitionMessage(message);
    },
    navigate: async (id, _verified, { isCurrent, startAtBeginning = false }) => {
      if (!isCurrent() || typeof onOpenFile !== "function")
        throw Error("Cannot open the selected chapter.");
      // Never close the old reader first: the routing owner closes it only
      // AFTER the next valid route is accepted. Failures keep current/page.
      await saveSoon(true);
      if (!isCurrent()) return false;
      const result = await onOpenFile(id, startAtBeginning ? 0 : null, { cascadeNotice: startAtBeginning });
      return result !== false;
    },
  });
  async function openTarget(target, { strictSource = false } = {}) {
    if (!target || closed) return false;
    // Foreground chapter resolution must have network priority. The optional
    // previous chapter's image/metadata prefetch releases its streams now,
    // rather than waiting for a successful reader handover to close it.
    preloadController?.abort();
    preloadController = null;
    if (target.file) {
      chapterTransitionGeneration++;
      return unitTransition.open(target.file, { startAtBeginning: strictSource });
    }
    if (target.chapter === null || target.chapter === undefined) return false;
    const selected = readerChapterPosition(chapterList, { chapter: target.chapter, volume: target.volume });
    if (selected.index < 0) {
      transitionMessage("This chapter cannot be identified uniquely by chapter and volume.");
      return false;
    }
    unitTransition.cancel();
    const serial = ++chapterTransitionGeneration;
    transitionMessage(t("Opening chapter…"));
    try {
      if (typeof onChapter !== "function") throw Error("No chapter source is available.");
      const result = await onChapter(target.chapter, { volume: target.volume ?? null,
        strictSource, startAtBeginning: strictSource,
        isCurrent: () => !closed && serial === chapterTransitionGeneration });
      if (closed || serial !== chapterTransitionGeneration) return false;
      if (result === false) throw Error("This chapter could not be opened.");
      transitionMessage();
      return true;
    } catch (error) {
      if (closed || serial !== chapterTransitionGeneration) return false;
      if (strictSource) setChromeHidden(false);
      transitionMessage(error?.message || "This chapter could not be opened.");
      return false;
    }
  }

  async function openAutoNext() {
    if (closed || autoAdvancing) return false;
    const target = lastOnThisSource() === true ? null : chapterTargets().next;
    if (!target) { showEnd(); return false; }
    // A genuine bottom-edge gesture may overtake the queued scroll rAF. Save
    // the verified terminal page of this chapter *before* starting the async
    // source lookup, instead of closing the old reader with a stale penultimate
    // page. No later/undecoded page is promoted and no new unit is marked read.
    if (mode.layout === "vertical" && pages > 0 && current < pages - 1 &&
        (verticalLoader?.visibleThrough ?? -1) >= pages - 1 &&
        stage.scrollHeight - stage.clientHeight - stage.scrollTop <= 2) {
      current = pages - 1;
      verticalLoader.progress(current);
      updateCount();
      saveSoon();
    }
    autoAdvancing = true;
    chapterAdvance.reset();
    cascadeBoundaryHint(t("Opening chapter…"), "loading");
    try {
      const moved = await openTarget(target, { strictSource: true });
      if (!moved && !closed) showEnd({ failed: true });
      return moved;
    } finally {
      autoAdvancing = false;
      if (!closed && stage.querySelector('.reader__chapter-boundary')?.dataset.state === 'loading')
        cascadeBoundaryHint(t("Keep scrolling to continue"));
    }
  }

  async function openAutoPrevious() {
    const bridge = cascadeBridge;
    if (!bridge || bridge.side !== "before" || !bridge.armed || closed || autoAdvancing
        || typeof onCascadeBack !== "function") return false;
    const preview = [...bridge.fragment.querySelectorAll("[data-reader-bridge-page]")];
    if (!preview.length) return false;
    // The viewport center determines which *verified* old page to restore;
    // the preview itself never writes a page, read mark or resume pointer.
    const center = stage.getBoundingClientRect().top + stage.clientHeight * .5;
    let image = preview[0];
    for (const item of preview) if (item.getBoundingClientRect().top <= center) image = item;
    const page = Number(image.dataset.readerBridgePage);
    if (!Number.isSafeInteger(page) || page < 0 || page >= bridge.owner.pages) return false;
    const within = Math.max(0, center - image.getBoundingClientRect().top);
    const serial = ++chapterTransitionGeneration;
    autoAdvancing = true;
    preloadController?.abort();
    preloadController = null;
    unitTransition?.cancel();
    try {
      const moved = await onCascadeBack({ ...bridge.owner, page, within,
        viewportY: stage.clientHeight * .5 }, {
        isCurrent: () => !closed && cascadeBridge === bridge && serial === chapterTransitionGeneration,
      });
      if (closed || cascadeBridge !== bridge || serial !== chapterTransitionGeneration) return false;
      if (!moved && !closed && serial === chapterTransitionGeneration)
        transitionMessage(t("Cannot open the selected chapter."));
      return moved === true;
    } catch (error) {
      if (!closed && serial === chapterTransitionGeneration)
        transitionMessage(error?.message || t("Cannot open the selected chapter."));
      return false;
    } finally {
      autoAdvancing = false;
    }
  }

  // The same chapter on the other chosen sources (and files), asked for once.
  let sourcesLoaded = null;
  function loadSources() {
    if (!sources || sourcesLoaded) return sourcesLoaded;
    sourcesLoaded = Promise.resolve(sources()).then((list) => {
      const options = (list || []).filter((item) => item && item.readerId);
      if (closed || options.length < 2) return;
      const select = root.querySelector('[data-reader="source"]');
      select.innerHTML = options.map((item) => `<option value="${escapeHtml(item.readerId)}"${item.readerId === fileId ? " selected" : ""}>${escapeHtml([item.name, item.lang].filter(Boolean).join(" - "))}</option>`).join("");
      root.querySelector("[data-reader-source-row]").hidden = false;
    }).catch(() => {});
    return sourcesLoaded;
  }

  function setMode(patch) {
    mode = normalizeMode({ ...mode, ...patch }, mode);
    localStorage.setItem(modeKey(info.workId), JSON.stringify(mode));
    render();
  }

  const actions = {
    next: () => { enterImmersive(); return mode.layout === "vertical" ? scrollStrip(1) : go(step(current, 1, pages, pairing())); },
    prev: () => { enterImmersive(); return mode.layout === "vertical" ? scrollStrip(-1) : go(step(current, -1, pages, pairing())); },
    // Header arrows point at the side of the page they turn to.
    left: () => actions[mode.direction === "rtl" ? "next" : "prev"](),
    right: () => actions[mode.direction === "rtl" ? "prev" : "next"](),
    first: () => { enterImmersive(); return go(0); },
    last: () => { enterImmersive(); return go(pages - 1); },
    close: () => close(),
    fullscreen: () => {
      closeSheet({ restoreFocus: false });
      if (document.fullscreenElement === root) {
        Promise.resolve(document.exitFullscreen?.()).catch(() => {});
        setChromeHidden(false);
      } else if (root.classList.contains("is-chrome-hidden")) setChromeHidden(false);
      else {
        enterImmersive();
        if (!window.lvlAndroid?.requestReaderImmersive) browserFullscreen({ explicit: true });
      }
    },
    nextFile: () => openTarget(chapterTargets().next),
    prevFile: () => openTarget(chapterTargets().prev),
    nextChapter: () => openTarget(chapterTargets().next),
    prevChapter: () => openTarget(chapterTargets().prev),
    bars: () => root.classList.contains("is-chrome-hidden") ? setChromeHidden(false) : enterImmersive({ gesture: true }),
    sidebar: () => {
      root.dataset.sidebar = root.dataset.sidebar === "open" ? "closed" : "open";
      if (!narrow()) localStorage.setItem(SIDEBAR_KEY, JSON.stringify(root.dataset.sidebar === "open"));
      syncSidebar();
      if (!document.documentElement.classList.contains("lvl-android")) {
        const next = root.querySelector(root.dataset.sidebar === "open" ? ".reader__side-toggle" : '.reader__bar [data-reader="sidebar"]');
        next?.focus({ preventScroll:true });
      }
    },
    single: () => setMode({ layout: "single" }),
    vertical: () => setMode({ layout: "vertical" }),
    double: () => setMode({ layout: "double" }),
    previews: () => {
      previews = !previews;
      localStorage.setItem(PREVIEWS_KEY, JSON.stringify(previews));
      applyPreviews();
      if (previews) updateCount();
    },
    direction: () => setMode({ direction: mode.direction === "rtl" ? "ltr" : "rtl" }),
    reading: (button) => openSheet("reading", button),
    settings: (button) => openSheet("general", button),
    comfort: (button) => openSheet("filters", button),
  };

  root.addEventListener("click", (event) => {
    if (event.target.closest("[data-reader-sheet-dismiss]")) { closeSheet(); return undefined; }
    const sheetTab = event.target.closest("[data-reader-sheet-tab]");
    if (sheetTab) { selectSheetTab(sheetTab.dataset.readerSheetTab); return undefined; }
    const sheetChoice = event.target.closest("[data-reader-choice]");
    if (sheetChoice) {
      const field = sheetChoice.dataset.readerChoice;
      const value = sheetChoice.dataset.choiceValue;
      if (field === "theme") {
        comfort = normalizeComfort({ ...comfort, theme: value });
        localStorage.setItem(COMFORT_KEY, JSON.stringify(comfort));
        applyComfort();
      } else if (field === "layout") {
        display.stripGaps = value === "vertical-gaps";
        saveDisplay();
        setMode({ layout: value === "vertical-gaps" ? "vertical" : value });
      } else setMode({ [field]: value });
      return undefined;
    }
    const tab = event.target.closest("[data-side-tab]");
    if (tab) {
      for (const item of root.querySelectorAll("[data-side-tab]")) item.setAttribute("aria-selected", String(item === tab));
      for (const panel of root.querySelectorAll("[data-side-panel]")) panel.hidden = panel.dataset.sidePanel !== tab.dataset.sideTab;
      return undefined;
    }
    const chapterButton = event.target.closest("[data-reader-chapter-index]");
    if (chapterButton && narrow()) {
      root.dataset.sidebar = "closed";
      syncSidebar();
    }
    if (chapterButton) {
      const index = Number(chapterButton.dataset.readerChapterIndex);
      if (!Number.isSafeInteger(index) || index < 0 || index >= chapterList.length) return undefined;
      const chosen = chapterList[index];
      const identity = readerChapterIdentity(chosen.chapter, chosen.volume);
      if (readerChapterPosition(chapterList, { chapter: chosen.chapter, volume: chosen.volume ?? null }).index !== index) {
        transitionMessage("This chapter cannot be identified uniquely by chapter and volume.");
        return undefined;
      }
      const currentIndex = readerChapterPosition(chapterList, { chapter, volume }).index;
      return index === currentIndex ? undefined : openTarget(identity);
    }
    const retryPage = event.target.closest("[data-reader-retry-page]");
    if (retryPage) {
      if (mode.layout === "vertical") verticalLoader?.retry(Number(retryPage.dataset.readerRetryPage));
      else pagedLoader?.retry(pagedPageOrder.indexOf(Number(retryPage.dataset.readerRetryPage)));
      return undefined;
    }
    const thumb = event.target.closest("[data-reader-page]");
    if (thumb) return go(Number(thumb.dataset.readerPage));
    const control = event.target.closest("button[data-reader]");
    if (control) return actions[control.dataset.reader]?.(control);
    if (!event.target.closest(".reader__stage")) return undefined;
    if (event.target.closest('button, a, input, select, textarea, label, [contenteditable], [role="button"]')) return undefined;
    if (tapGuard.blocked() || window.getSelection?.()?.toString().trim()) return undefined;
    const box = stage.getBoundingClientRect();
    const android = document.documentElement.classList.contains("lvl-android");
    const selected = zoom > 1 ? "bars" : android
      ? readerAndroidTapAction({
        x: event.clientX - box.left, y: event.clientY - box.top,
        width: box.width, height: box.height,
      }, mode)
      : clickAction(event.clientX - box.left, box.width, mode);
    if (selected !== "bars") enterImmersive({ gesture: true });
    return actions[selected]?.();
  }, { signal: listeners.signal });
  root.addEventListener("change", (event) => {
    if (event.target.matches("[data-reader-preload]")) {
      preloadChapters = normalizeNextChapterPreload(event.target.value);
      try { localStorage.setItem(CHAPTER_PRELOAD_KEY, JSON.stringify(preloadChapters)); } catch {}
      syncSheet();
      scheduleChapterPreloads();
      return undefined;
    }
    const setting = event.target.dataset.readerSwitch;
    if (setting === "offset") return setMode({ offset: event.target.checked });
    if (setting === "previews") {
      if (event.target.checked !== previews) actions.previews();
      return undefined;
    }
    if (["pageNumber", "grayscale", "inverted"].includes(setting)) {
      display[setting] = event.target.checked;
      saveDisplay();
      if (setting === "pageNumber") syncSheet();
      else applyComfort();
      return undefined;
    }
    const name = event.target.dataset.reader;
    if (name === "source") {
      if (event.target.value === fileId) return undefined;
      preloadController?.abort();
      preloadController = null;
      return onSource?.(event.target.value, current);
    }
    if (name === "fit" || name === "direction") return setMode({ [name]: event.target.value });
    if (name === "offset") return setMode({ offset: event.target.checked });
    const key = event.target.dataset.comfort;
    if (key) {
      comfort = normalizeComfort({ ...comfort, [key]: event.target.type === "checkbox" ? event.target.checked : event.target.value });
      localStorage.setItem(COMFORT_KEY, JSON.stringify(comfort));
      applyComfort();
    }
    return undefined;
  }, { signal: listeners.signal });
  root.addEventListener("input", (event) => {
    if (event.target === slider) go(Number(slider.value) - 1);
    else if (event.target.dataset.comfort && event.target.type === "range") {
      comfort = normalizeComfort({ ...comfort, [event.target.dataset.comfort]: event.target.value });
      applyComfort();
    }
  }, { signal: listeners.signal });
  root.addEventListener("keydown", (event) => {
    if (sheet.hidden) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeSheet();
    } else if (event.key === "Tab") {
      const controls = [...sheet.querySelectorAll('button:not([disabled]), input:not([disabled]), select:not([disabled])')]
        .filter((item) => item.getClientRects().length);
      if (!controls.length) return;
      if (event.shiftKey && document.activeElement === controls[0]) {
        event.preventDefault();
        controls.at(-1).focus();
      } else if (!event.shiftKey && document.activeElement === controls.at(-1)) {
        event.preventDefault();
        controls[0].focus();
      }
    }
  }, { signal: listeners.signal });
  // Ctrl + wheel (and touchpad pinch) zooms the pages anywhere in the reader,
  // instead of zooming the whole window. Zoom uses real sizes (CSS in
  // reader.css), so every part of a zoomed page can be scrolled to.
  function applyZoom() {
    root.style.setProperty("--reader-zoom", String(zoom));
    root.toggleAttribute("data-zoomed", zoom !== 1);
  }
  function zoomBy(event) {
    const delta = event.deltaMode === 1 ? event.deltaY * 33 : event.deltaMode === 2 ? event.deltaY * 400 : event.deltaY;
    let next = zoom * Math.exp(-Math.max(-300, Math.min(300, delta)) * 0.0015);
    next = Math.max(0.5, Math.min(4, next));
    if (Math.abs(next - 1) < 0.03) next = 1;
    if (next === zoom) return;
    // The point under the pointer (else the middle of the pages) stays in place.
    const box = stage.getBoundingClientRect();
    const inside = event.clientX >= box.left && event.clientX <= box.right && event.clientY >= box.top && event.clientY <= box.bottom;
    const x = inside ? event.clientX : box.left + box.width / 2;
    const y = inside ? event.clientY : box.top + box.height / 2;
    const anchor = mode.layout === "vertical"
      ? document.elementFromPoint(x, y)?.closest(".reader__page, .reader__bridge-fragment") || verticalPages[current]
      : stage.querySelector(".reader__spread");
    const before = anchor && stage.contains(anchor) ? anchor.getBoundingClientRect() : null;
    zoom = next;
    applyZoom();
    if (!before?.width || !before.height) return;
    const after = anchor.getBoundingClientRect();
    stage.scrollLeft += after.left + ((x - before.left) / before.width) * after.width - x;
    stage.scrollTop += after.top + ((y - before.top) / before.height) * after.height - y;
  }
  root.addEventListener("wheel", (event) => {
    if (!event.ctrlKey) return;
    event.preventDefault();
    zoomBy(event);
  }, { passive: false, signal: listeners.signal });
  stage.addEventListener("wheel", (event) => {
    // Ctrl + wheel is zoom (above), not reading scroll intent.
    if (event.ctrlKey) return;
    scrollIntent?.wheel();
    if (mode.layout === "vertical") {
      if (event.deltaY < 0 && stage.scrollTop <= 2 && current === verticalAnchor && current > 0) {
        // Restored chapters start at the saved page. An explicit upward
        // gesture can open an earlier page without decoding the entire prefix.
        if (Date.now() - wheelAt >= 250) { wheelAt = Date.now(); go(current - 1); }
        return;
      }
      // Cascade: only a deliberate continuation at the bottom changes chapters.
      const atBottom = stage.scrollHeight - stage.clientHeight - stage.scrollTop <= 2;
      if (chapterAdvance.wheel(atBottom && (verticalLoader?.visibleThrough ?? -1) >= pages - 1, event.deltaY)
          && !autoAdvancing) void openAutoNext();
      return;
    }
    if (zoom > 1) return;
    // A page taller than the window scrolls first, then turns at its edge.
    const sideways = Math.abs(event.deltaX) > Math.abs(event.deltaY);
    const overflow = mode.fit !== "height" && stage.scrollHeight - stage.clientHeight > 2;
    if (overflow && !sideways) {
      const room = event.deltaY > 0 ? stage.scrollHeight - stage.clientHeight - stage.scrollTop : stage.scrollTop;
      if (room > 2) return;
    }
    event.preventDefault();
    if (Date.now() - wheelAt < 250) return;
    wheelAt = Date.now();
    const action = wheelAction(event, mode, { overflow });
    if (action) actions[action]();
  }, { passive: false, signal: listeners.signal });
  let touch = null;
  stage.addEventListener("touchstart", (event) => {
    if (event.touches.length !== 1) tapGuard.multiTouch();
    scrollIntent?.touchStart();
    chapterAdvance.touchStart();
    touch = event.touches.length === 1 ? {
      x: event.touches[0].clientX, y: event.touches[0].clientY,
      lastY: event.touches[0].clientY, moved: false, advance: false,
    } : null;
  }, { passive: true, signal: listeners.signal });
  stage.addEventListener("touchmove", (event) => {
    if (event.touches.length !== 1) tapGuard.multiTouch();
    if (!touch || event.touches.length !== 1) return;
    const dx = event.touches[0].clientX - touch.x;
    const dy = event.touches[0].clientY - touch.y;
    const deltaY = event.touches[0].clientY - touch.lastY;
    touch.lastY = event.touches[0].clientY;
    if (Math.hypot(dx, dy) > 12) {
      touch.moved = true;
      scrollIntent?.touchDrag();
    }
    if (mode.layout === "vertical" && Math.abs(dy) > Math.abs(dx)) {
      const atBottom = stage.scrollHeight - stage.clientHeight - stage.scrollTop <= 2;
      if (chapterAdvance.touchMove(atBottom && (verticalLoader?.visibleThrough ?? -1) >= pages - 1, deltaY))
        touch.advance = true;
    }
  }, { passive: true, signal: listeners.signal });
  stage.addEventListener("touchend", (event) => {
    if (!touch) return;
    const started = touch;
    touch = null;
    if (started.moved) tapGuard.suppress();
    if (mode.layout === "vertical") {
      if (started.y - started.lastY < -70 && stage.scrollTop <= 2
          && current === verticalAnchor && current > 0) {
        go(current - 1);
        return;
      }
      if (started.advance && (verticalLoader?.visibleThrough ?? -1) >= pages - 1
          && stage.scrollHeight - stage.clientHeight - stage.scrollTop <= 2)
        void openAutoNext();
      return;
    }
    if (zoom > 1 || !event.changedTouches.length) return;
    const dx = event.changedTouches[0].clientX - started.x;
    const dy = event.changedTouches[0].clientY - started.y;
    if (Math.abs(dx) < 50 || Math.abs(dx) < Math.abs(dy)) return;
    enterImmersive({ gesture: true });
    actions[dx < 0 ? "right" : "left"]();
  }, { signal: listeners.signal });
  stage.addEventListener("touchcancel", () => {
    touch = null;
    tapGuard.multiTouch();
    chapterAdvance.reset();
  }, { passive: true, signal: listeners.signal });
  // Mouse scrollbar/track drag is genuine navigation even without wheel.
  // A touch on the image is not: touch scrolling is armed on real movement.
  stage.addEventListener("pointerdown", (event) => {
    tapGuard.pointerDown(event);
    if (event.pointerType !== "mouse" || event.target !== stage ||
        stage.scrollHeight <= stage.clientHeight + 1) return;
    const rect = stage.getBoundingClientRect();
    const edge = Math.max(12, stage.offsetWidth - stage.clientWidth);
    if (event.clientX >= rect.right - edge) {
      scrollIntent?.scrollbar();
      // Native scrollbar track clicks should scroll, not also turn a page.
      tapGuard.suppress();
    }
  }, { passive: true, signal: listeners.signal });
  stage.addEventListener("pointermove", (event) => tapGuard.pointerMove(event), { passive: true, signal: listeners.signal });
  stage.addEventListener("pointerup", (event) => tapGuard.pointerUp(event), { passive: true, signal: listeners.signal });
  stage.addEventListener("pointercancel", () => tapGuard.pointerCancel(), { passive: true, signal: listeners.signal });
  stage.addEventListener("scroll", () => tapGuard.scroll(), { passive: true, signal: listeners.signal });
  // One frame per group of scroll events; binary search only the accepted
  // visible strip. A 400-page chapter needs ~9 geometry checks instead of
  // scanning and measuring hundreds of page rectangles per touch event.
  function updateVerticalPosition() {
    scrollFrame = 0;
    if (closed || mode.layout !== "vertical" || !verticalLoader) return;
    const bridge = cascadeBridge;
    if (bridge?.side === "before") {
      const upward = stage.scrollTop < bridge.lastScrollTop - 2;
      bridge.lastScrollTop = stage.scrollTop;
      const bottom = bridge.fragment.getBoundingClientRect().bottom - stage.getBoundingClientRect().top;
      // A new chapter must first enter the viewport before returning to the
      // previous one is eligible. A staged mount or image reflow alone cannot
      // silently replace the accepted reader with its predecessor.
      if (bottom <= stage.clientHeight * .4) {
        bridge.armed = true;
        bridge.reverseAttempted = false;
      }
      if (bridge.armed && upward && bottom >= stage.clientHeight * .72 && !bridge.reverseAttempted) {
        bridge.reverseAttempted = true;
        void openAutoPrevious();
        return;
      }
    } else if (bridge?.side === "after" && !autoAdvancing &&
        (verticalLoader?.visibleThrough ?? -1) >= pages - 1) {
      // Reversing retains two pages from the next unit below this boundary.
      // They are a visual hint only: crossing into the head commits its
      // verified owner before further reading, never updates old progress.
      const top = bridge.fragment.getBoundingClientRect().top - stage.getBoundingClientRect().top;
      if (top >= stage.clientHeight * .9) bridge.forwardAttempted = false;
      else if (top <= stage.clientHeight * .55 && !bridge.forwardAttempted) {
        bridge.forwardAttempted = true;
        void openAutoNext();
        return;
      }
    }
    const last = Math.min(pages - 1, verticalLoader.visibleThrough);
    if (last < verticalAnchor) return;
    const y = stage.scrollTop + 40;
    // At the *accepted* chapter boundary the first viewport pixel may still
    // overlap the penultimate tall image, especially after chrome expands the
    // stage. Repeated scroll rAFs must not rewind a verified end-of-chapter
    // page into an older incomplete checkpoint while Next is opening.
    const low = last === pages - 1 && stage.scrollHeight - stage.clientHeight - stage.scrollTop <= 2
      ? pages - 1 : readerPageAtOffset(verticalAnchor, last, y, (n) => {
        const page = verticalPages[n];
        return page ? page.offsetTop + page.offsetHeight : Infinity;
      });
    const page = verticalPages[low];
    if (!page || !["ready", "evicted"].includes(page.dataset.readerState) || low === current) return;
    current = low;
    verticalLoader.progress(low);
    updateCount();
    saveSoon();
    if (low >= pages - 1 && (lastOnThisSource() === true || !chapterTargets().next)) showEnd();
  }
  scrollIntent = createReaderScrollIntentController(stage, { enterImmersive, onScroll: () => {
    if (mode.layout !== "vertical" || scrollFrame) return;
    scrollFrame = requestAnimationFrame(updateVerticalPosition);
  } });

  function close({ keepUrl = false } = {}) {
    if (closed) return;
    // C can cancel a successfully prepared reader before mounting it. Only a
    // reader that both reached the live document and entered native immersive
    // itself may release native bars; otherwise we'd exit the *old* reader's
    // immersive mode during an atomic handover.
    const releaseOwnedNative = root.isConnected && ownsNativeImmersive;
    closed = true;
    settleInitialPage(false);
    cascadeBridge = null;
    preloadController?.abort();
    preloadController = null;
    chapterAdvance.reset();
    chapterTransitionGeneration++;
    unitTransition?.close();
    scrollIntent?.disconnect();
    observeNative?.disconnect();
    listeners.abort();
    if (scrollFrame) { cancelAnimationFrame(scrollFrame); scrollFrame = 0; }
    if (fitResizeFrame) { cancelAnimationFrame(fitResizeFrame); fitResizeFrame = 0; }
    verticalLoader?.close();
    verticalLoader = null;
    pagedLoader?.close();
    pagedLoader = null;
    clearPagedPrefetch();
    document.removeEventListener("fullscreenchange", onFullscreenChange);
    if (releaseOwnedNative) nativeImmersive(false);
    thumbObserver?.disconnect();
    for (const objectUrl of trimmed.values()) URL.revokeObjectURL(objectUrl);
    trimmed.clear();
    saveSoon(true);
    if (document.fullscreenElement === root) Promise.resolve(document.exitFullscreen?.()).catch(() => {});
    root.remove();
    if (!keepUrl) onClose?.();
  }

  applyComfort();
  applyPreviews();
  render();
  paintChapters();
  if (source) {
    const from = root.querySelector("[data-reader-from]");
    from.textContent = `${t("Read from")}: ${source}`;
    from.hidden = false;
    Promise.resolve(sourceSite).then(address => {
      if (closed || !address) return;
      const url = new URL(address);
      if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) return;
      const link = document.createElement("a");
      link.href = url.href;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = from.textContent;
      from.replaceChildren(link);
    }).catch(() => {});
  }
  if (!Array.isArray(chapters)) Promise.resolve(chapters).then((list) => {
    if (!closed && Array.isArray(list)) {
      chapterDisplayList = list;
      chapterList = list.filter(item => !item.inferredMissing);
      paintChapters();
      scheduleChapterPreloads();
      if (stage.querySelector(".reader__endcard") && atEnd(current, pages, pairing())) showEnd();
    }
  }).catch(() => {});
  if (sourceUnits) Promise.resolve(sourceUnits).then((available) => {
    if (closed) return;
    sourceListing = available;
    renderCascadeMarkers();
    scheduleChapterPreloads();
    if (stage.querySelector(".reader__endcard") && atEnd(current, pages, pairing())) showEnd();
  }).catch(() => {});
  root.focus();
  saveSoon();
  return {
    close,
    goToPage(target) {
      if (closed || !Number.isSafeInteger(target)) return null;
      go(target);
      return current;
    },
    // An atomic cascade handover must retain the old reader's chrome geometry
    // before measuring its scroll anchor; otherwise the new reader opens with
    // bars visible, reducing its stage height and moving the bridge seam.
    inheritCascadeChrome(hidden) {
      if (!closed && mode.layout === "vertical")
        setChromeHidden(Boolean(hidden), { notifyNative: false });
    },
    activateCascadeChrome() {
      if (!closed && mode.layout === "vertical" && root.classList.contains("is-chrome-hidden"))
        nativeImmersive(true);
    },
    waitForFirstPage,
    waitForCascadeTail,
    snapshotCascadeEdge,
    attachCascadeBridge,
    startPreloading() {
      reconcileTallPageAfterMount();
      preloadingStarted = true;
      scheduleChapterPreloads();
    },
    handleKey(event) {
      if (!sheet.hidden) {
        if (event.key === "Escape") { event.preventDefault(); closeSheet(); return true; }
        return false;
      }
      if (event.target?.closest?.(".reader__select, input, textarea, button")) return false;
      if (event.target === stage && event.key === "Enter") {
        event.preventDefault();
        actions.bars();
        return true;
      }
      if (event.key === "Escape" && root.classList.contains("is-chrome-hidden")) {
        event.preventDefault();
        setChromeHidden(false);
        return true;
      }
      if (mode.layout === "vertical" && ["ArrowDown", "ArrowUp", "PageDown", "PageUp", " "].includes(event.key)) {
        scrollIntent?.keyboard();
        enterImmersive();
        if (["ArrowUp", "PageUp"].includes(event.key) && stage.scrollTop <= 2
            && current === verticalAnchor && current > 0) {
          event.preventDefault();
          go(current - 1);
          return true;
        }
        if (["ArrowDown", "PageDown", " "].includes(event.key) && !event.shiftKey
            && (verticalLoader?.visibleThrough ?? -1) >= pages - 1
            && stage.scrollHeight - stage.clientHeight - stage.scrollTop <= 2) {
          event.preventDefault();
          void openAutoNext();
          return true;
        }
        return false;
      }
      const action = keyAction(event, mode);
      if (!action) return false;
      event.preventDefault();
      actions[action]();
      return true;
    },
  };
  } catch (error) {
    // An atomic handover may have created a detached reader root and registered
    // fullscreen/native observers and scroll/listener handlers before a renderer,
    // page URL, chapter list or focus operation throws. C receives no handle in
    // this case. Dispose this candidate *without* close() because normal close
    // announces onClose, saves progress and toggles native immersive off (which
    // would corrupt the still-mounted reader's state). Never mask the root error.
    closed = true;
    settleInitialPage(false);
    cascadeBridge = null;
    try { preloadController?.abort(); } catch {}
    chapterTransitionGeneration++;
    try { unitTransition?.close(); } catch {}
    try { scrollIntent?.disconnect(); } catch {}
    try { observeNative?.disconnect(); } catch {}
    try { thumbObserver?.disconnect(); } catch {}
    try { if (scrollFrame) cancelAnimationFrame(scrollFrame); } catch {}
    try { if (fitResizeFrame) cancelAnimationFrame(fitResizeFrame); } catch {}
    try { verticalLoader?.close(); } catch {}
    try { pagedLoader?.close(); } catch {}
    try { listeners.abort(); } catch {}
    try { clearTimeout(saveTimer); } catch {}
    for (const objectUrl of trimmed.values()) {
      try { URL.revokeObjectURL(objectUrl); } catch {}
    }
    trimmed.clear();
    try { if (document.fullscreenElement === root) Promise.resolve(document.exitFullscreen?.()).catch(() => {}); } catch {}
    try { root.remove(); } catch {}
    throw error;
  }
}
