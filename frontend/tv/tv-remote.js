// Native TV WebView only. Native Back owns overlay/history/launcher routing.
import { createPlayerVolumeRail, getPlayerVolumePercent } from "../player/browser-media.js";
import { t } from "../ui/ui-i18n.js";

const arrows = Object.freeze({
  ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1],
});
const selector = 'button, a[href], input:not([type="hidden"]):not([type="file"]), textarea, select, summary, [role="button"], [role="tab"], [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], [tabindex]';
const blocked = '[hidden], [inert], [aria-hidden="true"], [aria-disabled="true"], .ui-visually-hidden';
const textEntry = 'textarea,input:not([type]),input:is([type="search"],[type="text"],[type="email"],[type="tel"],[type="url"],[type="password"],[type="number"])';
const searchOpener = '#home-search-title,#section-search-title,#phone-top-search,#library-search-comics';
const catalogSurfaces = "#anime-browser-results, .ui-shelf__track, .lib-grid";
const catalogCard = ".anime-browser-card, .ui-card";
const localOverlay = '.player-popover:not([hidden]), [role="menu"]:not([hidden]), .lib-status-menu:not([hidden]), .random-pick-popover:not([hidden]), .catalog-search-shell:not([hidden])';
const verticalLane = ".lib-main, .lib-status-sidebar, #watch-chapters, #video-frame";
const verticalGroup = '.settings-card, [role="tabpanel"], #watch-chapters-body, #catalog-results';
const stableItem = '[data-anime-id], [data-title-id], [data-series-key], [data-watch-episode-code]';

// Physical neighbours use card edges rather than the inner button's center:
// title length or the overlay Add button must not look like a different row.
export function tvCatalogNeighbor(from, entries, [dx, dy]) {
  const sameRow = (rect) => Math.abs(rect.top - from.top) <= 2;
  const center = (rect) => (rect.left + rect.right) / 2;
  let best = null;
  for (const entry of entries) {
    const rect = entry.rect;
    const horizontal = center(rect) - center(from);
    const vertical = rect.top - from.top;
    if (dx ? !sameRow(rect) || dx * horizontal <= 2 : sameRow(rect) || dy * vertical <= 2) continue;
    const primary = Math.abs(dx ? horizontal : vertical);
    const secondary = dx ? Math.abs(vertical) : Math.abs(horizontal);
    if (!best || primary < best.primary - 2 || (Math.abs(primary - best.primary) <= 2 && secondary < best.secondary)) {
      best = { entry, primary, secondary };
    }
  }
  return best?.entry || null;
}

// Enter the bordering row of the neighbouring shelf/grid, keeping the
// nearest visual column (including when either shelf is scrolled sideways).
export function tvCatalogLaneTarget(from, entries, vertical) {
  if (!entries.length || !vertical) return null;
  const border = vertical > 0 ? Math.min(...entries.map(({ rect }) => rect.top))
    : Math.max(...entries.map(({ rect }) => rect.top));
  const columnDistance = ({ rect }) => Math.abs((rect.left + rect.right - from.left - from.right) / 2);
  let best = null;
  for (const entry of entries) {
    if (Math.abs(entry.rect.top - border) <= 2 && (!best || columnDistance(entry) < columnDistance(best))) best = entry;
  }
  return best;
}

// The native checkbox remains the input/click owner; its CSS track is the
// visible target for remote navigation, not the 1px transparent input.
function focusSurface(node) {
  if (!node.matches('input[type="checkbox"], input[type="radio"]')) return node;
  const track = node.nextElementSibling;
  return node.parentElement?.matches(".ui-switch, .ui-check") &&
    track?.matches(".ui-switch__track, .ui-check__box") ? track : node;
}

export function directionalScore(from, to, [dx, dy]) {
  const vertical = dy !== 0;
  const primary = vertical
    ? dy * ((to.top + to.bottom - from.top - from.bottom) / 2)
    : dx * ((to.left + to.right - from.left - from.right) / 2);
  if (primary <= 2) return Infinity;
  const crossStart = vertical ? "left" : "top";
  const crossEnd = vertical ? "right" : "bottom";
  const gap = Math.max(0, from[crossStart] - to[crossEnd], to[crossStart] - from[crossEnd]);
  const center = Math.abs((from[crossStart] + from[crossEnd] - to[crossStart] - to[crossEnd]) / 2);
  return primary + gap * (2.25 + Math.min(gap / primary, 4)) + center * 0.15;
}

// Choose the adjacent vertical band first. Only within that band does the
// nearest column win: a farther row or fixed chrome cannot win diagonally.
export function tvVerticalNeighbor(from, entries, vertical) {
  if (!vertical) return null;
  const middle = ({ top, bottom }) => (top + bottom) / 2;
  const middleX = ({ left, right }) => (left + right) / 2;
  let best = null;
  for (const entry of entries) {
    const to = entry.rect;
    const primary = vertical * (middle(to) - middle(from));
    if (primary <= 2) continue;
    // A short button and a tall field in the same row can have different
    // centers. If their centers are in each other's row, stay on this band.
    if (middle(to) >= from.top && middle(to) <= from.bottom &&
        middle(from) >= to.top && middle(from) <= to.bottom) continue;
    const edge = Math.max(0, vertical > 0 ? to.top - from.bottom : from.top - to.bottom);
    const horizontalGap = Math.max(0, from.left - to.right, to.left - from.right);
    const column = Math.abs(middleX(to) - middleX(from)) + horizontalGap * 2;
    if (!best || edge < best.edge - 6 ||
        (Math.abs(edge - best.edge) <= 6 && (column < best.column - 1 ||
          (Math.abs(column - best.column) <= 1 && primary < best.primary)))) {
      best = { entry, edge, column, primary };
    }
  }
  return best?.entry || null;
}

export function installTvRemote(win = window) {
  const doc = win.document;
  if (!doc.documentElement.classList.contains("lvl-tv")) return;
  const app = doc.querySelector(".app-shell");
  if (!app || app.dataset.tvRemote === "ready") return;
  app.dataset.tvRemote = "ready";
  // Disabling (not merely hiding) also closes the shared Theater shortcut.
  doc.querySelectorAll("#compat-controls :is(#player-float, #player-pip, #player-theater)").forEach((button) => {
    button.hidden = true;
    button.disabled = true;
  });
  const textInputs = new WeakMap();
  let editing = null;
  const volume = doc.getElementById("player-volume");
  const timeline = doc.getElementById("compat-progress");
  const playerFrame = doc.getElementById("video-frame");
  const playerRow = playerFrame?.querySelector(".player-control-row");
  const playerChrome = playerFrame?.querySelector("#compat-controls");
  const playerVideo = doc.getElementById("video");
  const watch = doc.getElementById("view-watch");
  if (playerFrame && playerVideo && watch) {
    const rail = createPlayerVolumeRail(win, playerFrame, { id: "tv-volume-hud", label: t("Volume") });
    const active = () => !doc.hidden && watch.classList.contains("is-active")
      && playerFrame.classList.contains("has-video") && playerVideo.readyState > 0;
    doc.addEventListener("lvl:tv-player-volume-changed", () => {
      if (!active()) return;
      const percent = getPlayerVolumePercent(playerVideo);
      const muted = playerVideo.muted || percent === 0;
      rail.show(Math.min(100, percent), percent, { muted, description: muted ? t("Muted") : "" });
    });
    for (const event of ["emptied", "loadstart"]) playerVideo.addEventListener(event, rail.hide);
    doc.addEventListener("visibilitychange", () => { if (!active()) rail.hide(); });
    new win.MutationObserver(() => { if (!active()) rail.hide(); })
      .observe(watch, { attributes: true, attributeFilter: ["class"] });
  }
  const playerRanges = [volume, timeline].filter(Boolean);
  const endRanges = () => playerRanges.forEach((range) => range.removeAttribute("data-tv-adjusting"));
  playerRanges.forEach((range) => range.setAttribute("aria-keyshortcuts", "Enter"));
  const prepareEntry = (field) => {
    if (!field?.matches?.(textEntry) || field.disabled) return false;
    if (!textInputs.has(field)) {
      if (field.readOnly) return false;
      textInputs.set(field, { inputMode: field.getAttribute("inputmode") });
    }
    if (field !== editing) {
      field.readOnly = true;
      field.setAttribute("inputmode", "none");
    }
    return true;
  };
  const endEdit = (returnFocus = true) => {
    const field = editing;
    if (!field) return false;
    editing = null;
    prepareEntry(field);
    if (doc.activeElement === field) {
      field.blur();
      if (returnFocus && field.isConnected && field.getClientRects().length) field.focus({ preventScroll: true });
    }
    return true;
  };
  const beginEdit = (field) => {
    if (!prepareEntry(field)) return false;
    if (editing === field) return true;
    endEdit(false);
    if (doc.activeElement === field) field.blur();
    editing = field;
    field.readOnly = false;
    const { inputMode } = textInputs.get(field);
    if (inputMode === null) field.removeAttribute("inputmode");
    else field.setAttribute("inputmode", inputMode);
    field.focus({ preventScroll: true });
    if (doc.activeElement === field) return true;
    endEdit(false);
    return false;
  };
  const prepareEntries = (root) => {
    prepareEntry(root);
    root.querySelectorAll?.(textEntry).forEach(prepareEntry);
  };
  // The native Android Back key may be consumed by the IME; the window-inset
  // callback gets the hide event even when the WebView never sees a key.
  win.addEventListener("lvl-tv-ime-hidden", () => endEdit());
  prepareEntries(doc);
  let pending = false;
  let route = app.dataset.activeView;
  const remembered = new Map();
  let lastFocused = null;
  let lastLocalAnchor = null;
  let lastPlayerControl = null;
  let lastChromeFocus = null;
  let parkedChrome = false;
  const wakeChrome = () => playerFrame?.dispatchEvent(new win.Event("lvl:tv-watch-chrome-wake"));
  if (playerFrame && playerChrome) {
    playerFrame.tabIndex = -1; // A visible video area, not a hidden button, owns idle D-pad.
    playerFrame.addEventListener("lvl:tv-watch-chrome-change", ({ detail }) => {
      const active = doc.activeElement;
      if (detail?.hidden) {
        parkedChrome = route === "watch" && (playerChrome.contains(active) || active === playerFrame);
        if (playerChrome.contains(active)) lastChromeFocus = active;
        if (parkedChrome) playerFrame.focus({ preventScroll: true });
        playerChrome.inert = true;
      } else {
        playerChrome.inert = false;
        if (parkedChrome && route === "watch" && active === playerFrame) {
          const saved = pick(lastChromeFocus) || pick(lastPlayerControl) || pick(doc.getElementById("compat-play"));
          saved?.node.focus({ preventScroll: true });
        }
        parkedChrome = false;
      }
    });
  }
  const nativeFullscreen = () => route === "watch" && doc.documentElement.classList.contains("android-fullscreen");
  const pick = (node) => {
    if (!(node instanceof win.HTMLElement) || !node.matches(selector) ||
        node.matches(":disabled") || node.closest(blocked)) return null;
    if (node.tabIndex < 0 && !node.matches('[role="tab"], [role^="menuitem"]')) return null;
    const surface = focusSurface(node);
    const rect = surface.getBoundingClientRect();
    const drawer = node.closest("#app-primary-nav");
    if (drawer && drawer.getBoundingClientRect().right <= 0) return null;
    const style = win.getComputedStyle(surface);
    return rect.width > 1 && rect.height > 1 && style.visibility === "visible" &&
      style.opacity !== "0" ? { node, rect } : null;
  };
  const modal = () => [...doc.querySelectorAll("dialog[open]")].reverse().find((node) => node.getClientRects().length);
  const scope = () => modal() || doc.fullscreenElement || (nativeFullscreen() && playerFrame) || doc;
  const topbar = () => doc.getElementById(route === "home" ? "home-topbar" : "section-topbar");
  const focus = (node) => {
    prepareEntry(node);
    node.focus({ preventScroll: true });
    if (doc.activeElement !== node) return false;
    const surface = focusSurface(node);
    surface.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
    // scrollIntoView doesn't know about the sticky app bar over page content.
    // Apply a correction only to ordinary content, not drawers or overlays.
    if (node.closest(".view.is-active") && !node.closest(localOverlay) && !modal() &&
        !nativeFullscreen() && !doc.fullscreenElement && win.scrollY > 0) {
      const bounds = topbar()?.getBoundingClientRect();
      if (bounds?.height > 0 && bounds.bottom > 0 && bounds.top >= -1 && bounds.top < win.innerHeight / 2) {
        const covered = surface.getBoundingClientRect().top - (bounds.bottom + 8);
        if (covered < -1) win.scrollBy({ top: Math.floor(covered), behavior: "instant" });
      }
    }
    return true;
  };
  const catalogEntries = (catalog, lane, exclude = null) => [...catalog.querySelectorAll(catalogCard)].flatMap((card) => {
    if (card === exclude || card.closest(catalogSurfaces) !== catalog) return [];
    const rect = card.getBoundingClientRect();
    if (rect.width <= 1 || rect.height <= 1) return [];
    const buttons = (card.matches(selector) ? [card] : [...card.querySelectorAll(selector)])
      .filter((node) => node.closest(catalogCard) === card && pick(node));
    const target = (lane && buttons.find((button) => button.closest(lane)))
      || buttons.find((button) => !button.closest(".ui-card__actions, .ui-card__body")) || buttons[0];
    return target ? [{ rect, target }] : [];
  });
  const neighboringCatalog = (catalog, from, lane, vertical, region) => {
    const shelves = catalog.matches(".ui-shelf__track");
    const group = catalog.closest("#home-rows, .library-recommendations-section") || catalog.closest(".view.is-active");
    if (!group || !region.contains(group)) return null;
    const catalogs = [...group.querySelectorAll(shelves ? ".ui-shelf__track" : ".lib-grid")];
    const index = catalogs.indexOf(catalog);
    if (index < 0) return null;
    for (let i = index + vertical; i >= 0 && i < catalogs.length; i += vertical) {
      const other = catalogs[i];
      if (other.contains(catalog) || catalog.contains(other) || other.closest(blocked) || !other.getClientRects().length) continue;
      const target = tvCatalogLaneTarget(from, catalogEntries(other, lane), vertical);
      if (target) return target;
    }
    return null;
  };
  const catalogMove = (current, direction, region) => {
    const card = current.closest(catalogCard);
    const catalog = card?.closest(catalogSurfaces);
    if (!catalog || !region.contains(catalog)) return null;
    const lane = current.closest(".ui-card__actions") ? ".ui-card__actions" : current.matches(".ui-card__body") ? ".ui-card__body" : null;
    const from = card.getBoundingClientRect();
    const next = tvCatalogNeighbor(from, catalogEntries(catalog, lane, card), direction);
    if (next) return next;
    // A real lateral edge never jumps diagonally out of this track or row.
    if (direction[0]) return { target: null };
    if (!card.matches(".anime-browser-card")) {
      const adjacent = neighboringCatalog(catalog, from, lane, direction[1], region);
      // A Down press on the last catalog row cannot land in a sticky header.
      // Up on the very first row still uses the ordinary route navigation.
      return adjacent || (direction[1] > 0 ? { target: null } : { boundary: catalog, rect: from });
    }
    if (direction[1] < 0) {
      const form = catalog.closest(".anime-browser")?.querySelector("#anime-browser-form");
      const filters = [...(form?.querySelectorAll(selector) || [])];
      const nearest = filters.reduce((best, node) => {
        const entry = pick(node);
        if (!entry) return best;
        const score = directionalScore(from, entry.rect, direction);
        return score < best.score ? { target: node, score } : best;
      }, { target: null, score: Infinity });
      return nearest.target ? nearest : null;
    }
    const more = catalog.closest(".anime-browser")?.querySelector("#anime-browser-more");
    return { target: pick(more) ? more : null };
  };
  // Resolve content, scroll containers and chrome as separate vertical
  // territories. Viewport clipping is not disqualification: the previous
  // real row can be above the fold, while the sticky bar stays on screen.
  const verticalMove = (origin, vertical, scopeRoot, menu, skipCatalog = null) => {
    const current = origin.node;
    const overlay = menu || current.closest(localOverlay);
    const drawer = current.closest("#app-primary-nav");
    const view = doc.querySelector(".view.is-active");
    const header = topbar();
    const lane = current.closest(verticalLane);
    const entries = (root, inContent = false, scopedLane = lane) => [...root.querySelectorAll(selector)]
      .filter(node => node !== current && !node.contains(current) && (!inContent || !node.closest(localOverlay)) &&
        (!skipCatalog || node.closest(catalogSurfaces) !== skipCatalog || !node.closest(catalogCard)) &&
        (!inContent || !node.closest(verticalLane) || node.closest(verticalLane) === scopedLane))
      .map(pick).filter(Boolean);
    const nextIn = (root, inContent = false) => root && tvVerticalNeighbor(origin.rect, entries(root, inContent), vertical);
    if (overlay) return nextIn(overlay);
    if (scopeRoot !== doc) return nextIn(scopeRoot);
    if (drawer) return nextIn(drawer);
    if (!view) return null;
    if (header?.contains(current)) {
      if (vertical < 0) return null;
      const available = entries(view, true, null).concat(
        // Watch/Library may only have eligible controls within their main lane.
        entries(view.querySelector(".lib-main, #video-frame") || view, true,
          view.querySelector(".lib-main, #video-frame"))
          .filter(entry => entry.node.closest(verticalLane))
      );
      const visibleTop = header.getBoundingClientRect().bottom + 2;
      const visible = available.filter(({ rect }) => rect.bottom > visibleTop);
      return tvVerticalNeighbor(origin.rect, visible, 1) || tvCatalogLaneTarget(origin.rect, available, 1);
    }
    if (!view.contains(current)) return null;
    if (vertical > 0 && current.matches("#watch-chapters-body")) {
      // The independently scrolling Episode list is a named keyboard target.
      // Down enters its first episode rather than jumping out of the rail.
      const first = tvCatalogLaneTarget(origin.rect, entries(current, true), 1);
      if (first) return first;
    }
    // Prefer the nearest scrollable ancestor and logical settings group, then
    // widen toward the containing view. Don't enter a sibling column on Up.
    for (let box = current.parentElement; box && box !== view; box = box.parentElement) {
      const scrolls = /^(auto|scroll|overlay)$/.test(win.getComputedStyle(box).overflowY) &&
        box.scrollHeight > box.clientHeight + 2;
      if (scrolls || box.matches(verticalGroup) || box === lane) {
        const next = nextIn(box, true);
        if (next) return next;
      }
    }
    const local = nextIn(view, true);
    if (local || vertical > 0) return local;
    // Intentional Up from the first reachable content row can leave for the
    // active top bar. Its position is fixed, so choose column, not y-distance.
    return header ? tvCatalogLaneTarget(origin.rect, entries(header).filter(({ node }) => !node.closest(localOverlay)), 1) : null;
  };
  const anchorFor = (node) => {
    const view = node.closest(".view.is-active");
    if (!view || !node.matches(selector) || node.closest(localOverlay)) return null;
    const identity = node.closest(stableItem);
    const attr = identity && ["data-anime-id", "data-title-id", "data-series-key", "data-watch-episode-code"]
      .find(name => identity.hasAttribute(name));
    const lane = node.closest(catalogSurfaces)?.closest(".ui-shelf[id]") || node.closest(catalogSurfaces)
      || node.closest("#watch-chapters-body");
    return { view, node, id: node.id, lane: lane?.id, attr, value: attr ? identity.getAttribute(attr) : null,
      action: node.getAttribute("data-ui-action") };
  };
  const recoverLocal = (view) => {
    const previous = lastLocalAnchor;
    if (!previous || previous.view !== view || !view?.classList.contains("is-active")) return null;
    if (view.contains(previous.node) && pick(previous.node)) return previous.node;
    const exact = previous.id && doc.getElementById(previous.id);
    if (exact && view.contains(exact) && pick(exact)) return exact;
    if (!previous.attr || !previous.value) return null;
    const lane = previous.lane && doc.getElementById(previous.lane);
    const root = lane && view.contains(lane) ? lane : view;
    const item = root.querySelector(`[${previous.attr}="${win.CSS.escape(previous.value)}"]`);
    if (!item) return null;
    const sameAction = previous.action &&
      item.querySelector(`[data-ui-action="${win.CSS.escape(previous.action)}"]`);
    return (pick(sameAction) || pick(item) || [...item.querySelectorAll(selector)].map(pick).find(Boolean))?.node || null;
  };
  const start = (enteringLibrary = false) => {
    const region = scope();
    const view = doc.querySelector(".view.is-active");
    const current = doc.activeElement;
    if (route === "watch" && parkedChrome && current === playerFrame) return true;
    if (enteringLibrary && region === doc && view?.id === "view-library") {
      const tab = view.querySelector('[role="tab"][aria-selected="true"]') || doc.getElementById("library-filter-all");
      if (pick(tab)) return focus(tab);
    }
    if (region.contains(current) && pick(current) &&
        (region !== doc || !view || view.contains(current) || !current.closest(".view"))) return true;
    if (region === doc && !enteringLibrary) {
      const recovered = recoverLocal(view);
      if (recovered) return focus(recovered);
    }
    const prev = remembered.get(route);
    if (prev && !prev.matches(textEntry) && region.contains(prev) && pick(prev)) return focus(prev);
    const initial = region === playerFrame ? [lastPlayerControl, doc.getElementById("compat-play"), timeline] : region === doc ? [
      view?.querySelector('[role="tab"][aria-selected="true"]'),
      route === "watch" ? doc.querySelector("#compat-play") : null,
      view?.querySelector(".ui-btn--primary"),
      doc.querySelector(".nav-btn.is-active"),
    ] : [];
    const next = initial.find((node) => pick(node)) || [...region.querySelectorAll(selector)].find((node) => !node.matches(textEntry) && pick(node));
    return next ? focus(next) : false;
  };
  const refresh = () => {
    if (pending) return;
    pending = true;
    win.requestAnimationFrame(() => {
      pending = false;
      const next = app.dataset.activeView;
      const changed = next !== route;
      if (changed) {
        endEdit(false);
        endRanges();
        parkedChrome = false;
        if (next !== "watch" && playerChrome) playerChrome.inert = false;
        if (lastFocused && lastFocused.closest(".view") && !lastFocused.matches(textEntry)) remembered.set(route, lastFocused);
        route = next;
      }
      start(changed && route === "library");
    });
  };
  doc.addEventListener("focusin", (event) => {
    prepareEntry(event.target);
    lastFocused = event.target;
    const anchor = anchorFor(event.target);
    if (anchor) lastLocalAnchor = anchor;
    if (playerRow?.contains(event.target)) lastPlayerControl = event.target;
  });
  doc.addEventListener("focusout", (event) => {
    if (event.target === editing) endEdit(false);
    if (playerRanges.includes(event.target)) endRanges();
    refresh();
  });
  doc.addEventListener("pointerdown", (event) => {
    if (event.button === 0 && prepareEntry(event.target)) beginEdit(event.target);
  }, { capture: true });
  win.addEventListener("popstate", refresh);
  win.addEventListener("focus", refresh);
  doc.addEventListener("fullscreenchange", refresh);
  new win.MutationObserver(refresh).observe(app, { attributes: true, attributeFilter: ["data-active-view"] });
  let wasNativeFullscreen = nativeFullscreen();
  new win.MutationObserver(() => {
    const fullscreen = nativeFullscreen();
    if (fullscreen === wasNativeFullscreen) return;
    wasNativeFullscreen = fullscreen;
    endRanges();
    if (route === "watch") wakeChrome();
    refresh();
  }).observe(doc.documentElement, { attributes: true, attributeFilter: ["class"] });
  new win.MutationObserver((records) => {
    for (const record of records) for (const node of record.addedNodes) {
      if (node.nodeType === 1) prepareEntries(node);
    }
  }).observe(doc.body, { childList: true, subtree: true });

  win.addEventListener("keydown", (event) => {
    if (event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
    if (playerRanges.some((range) => range.hasAttribute("data-tv-adjusting")) && (event.key === "Escape" || event.key === "BrowserBack")) {
      endRanges();
      wakeChrome();
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    if (editing && (event.key === "Escape" || event.key === "BrowserBack")) {
      endEdit();
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    const direction = Object.hasOwn(arrows, event.key) ? arrows[event.key] : null;
    const ok = event.key === "Enter" || event.key === "Select" || event.keyCode === 23;
    if (!direction && !ok) return;
    const current = doc.activeElement;
    if (route === "watch" && playerFrame?.classList.contains("has-video") &&
        (nativeFullscreen() || playerFrame.contains(current) || current === doc.body)) {
      const idle = playerFrame.classList.contains("controls-hidden");
      if (idle) {
        event.preventDefault();
        event.stopImmediatePropagation();
        wakeChrome(); // First press only wakes the pinned targets; never acts on a hidden button.
        if (doc.activeElement === playerFrame || doc.activeElement === doc.body) {
          const saved = pick(lastChromeFocus) || pick(lastPlayerControl) || pick(doc.getElementById("compat-play"));
          saved?.node.focus({ preventScroll: true });
        }
        return;
      }
      wakeChrome(); // Every in-player remote gesture renews the idle deadline.
    }
    // Enter opens WebView's native picker. While closed, D-pad directions
    // navigate between LVL controls instead of using WebView spatial focus.
    // An open native picker owns its own keys outside the document.
    if (current?.isContentEditable || (ok && current?.matches("select"))) return;
    if (current === editing) return;
    if (playerRanges.includes(current)) {
      // Directional navigation never changes playback by default. OK arms a
      // player range deliberately; moving away returns it to navigation mode.
      if (ok) {
        if (!event.repeat) current.toggleAttribute("data-tv-adjusting");
        wakeChrome();
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
      if (current.hasAttribute("data-tv-adjusting") && direction?.[0]) return;
    } else if (current?.matches('input[type="range"]') && (ok || direction?.[0])) return;

    const region = scope();
    const origin = region.contains(current) && pick(current);
    if (!origin) {
      if (start()) { event.preventDefault(); event.stopImmediatePropagation(); }
      return;
    }
    if (ok) {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!event.repeat && !beginEdit(origin.node)) {
        origin.node.click();
        if (origin.node.matches(searchOpener)) beginEdit(doc.getElementById("catalog-search-input"));
      }
      refresh();
      return;
    }
    const seekAdvisory = playerFrame?.querySelector(".video-loading.is-seek-advisory:not([hidden]) .video-loading-actions:not([hidden])");
    const inSeekAdvisory = seekAdvisory?.contains(current);
    if (current === timeline && direction[1] < 0 && seekAdvisory) {
      const action = [...seekAdvisory.querySelectorAll(selector)].find(pick);
      if (action) { event.preventDefault(); event.stopImmediatePropagation(); focus(action); return; }
    }
    if (inSeekAdvisory && direction[1] > 0 && pick(timeline)) {
      event.preventDefault(); event.stopImmediatePropagation(); focus(timeline); return;
    }
    const menu = (inSeekAdvisory && direction[0] ? seekAdvisory : null)
      || current.closest(localOverlay);
    const catalog = !menu && catalogMove(current, direction, region);
    if (catalog && !catalog.boundary) {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (catalog.target) focus(catalog.target);
      return;
    }
    const row = !menu && playerRow && (playerRow.contains(current) || current === timeline) ? playerRow : null;
    // Keep horizontal moves in the action row. The wide scrubber is a
    // separate lane; Down returns to the button above which it was entered.
    const from = current === timeline && row ? pick(lastPlayerControl) || pick(doc.getElementById("compat-play")) : null;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (row && current === timeline && direction[1] > 0 && from) { focus(from.node); return; }
    if (row && current !== timeline && direction[1] < 0 && pick(timeline)) { focus(timeline); return; }
    if (direction[1]) {
      const anchor = catalog?.boundary ? { node: current, rect: catalog.rect } : origin;
      const next = verticalMove(anchor, direction[1], region, menu, catalog?.boundary);
      if (next?.node) focus(next.node);
      return;
    }
    const search = menu || (row && direction[0] ? row : region);
    const anchor = from && direction[0] ? from : origin;
    const next = [...search.querySelectorAll(selector)].reduce((best, node) => {
      if (node === anchor.node) return best;
      const entry = pick(node);
      if (!entry) return best;
      const score = directionalScore(anchor.rect, entry.rect, direction);
      return score < best.score ? { node, score } : best;
    }, { node: null, score: Infinity });
    // Don't convert D-pad movement into an accidental playback seek at a spatial boundary.
    if (next.node) focus(next.node);
  }, { capture: true });
  refresh();
}
if (typeof window !== "undefined") installTvRemote(window);

