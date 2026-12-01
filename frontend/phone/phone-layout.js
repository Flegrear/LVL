// Phone layout, registered in frontend/features/registry.js. On touch screens up to 680px
// wide (phones and the Android app) phone.css moves the main navigation to a bar at the
// bottom of the screen; this module slides that bar away while the page scrolls down and
// brings it back when it scrolls up, reaches the top, or a new page opens. Desktop windows
// and tablets keep their layout: everything sits behind PHONE_QUERY.
import { startAndroidBridge } from "./android-bridge.js";
import { createDoubleTapSeekController } from "../player/phone-seek-input.js";
import { startPhoneShell } from "./shell-ui.js";
import { startPhoneCatalogUI } from "./catalog-ui.js";
import { mountCatalogFilterSheet } from "../ui/catalog-filter-sheet.js";

export const PHONE_QUERY = "(max-width: 680px) and (hover: none) and (pointer: coarse)";
// Near the top of a page the bar always shows.
export const SHOW_NEAR_TOP_PX = 72;
// Smaller movements (a finger resting on the screen, momentum jitter) change nothing.
export const MIN_SCROLL_DELTA_PX = 8;
const activePhoneLayouts = new WeakMap();
const activeTouchPlayers = new WeakMap();
const activeAndroidSelectMenus = new WeakMap();

const TEXT_FIELD = 'input:not([type="checkbox"]):not([type="radio"]):not([type="range"]):not([type="button"]):not([type="submit"]):not([type="reset"]):not([type="file"]):not([type="color"]), textarea, [contenteditable=""], [contenteditable="true"]';

// Where the bar should be after the page scrolled to y. state: { hidden, lastY }.
// lastY only moves when a change counts, so slow scrolling still adds up.
export function navAfterScroll(state, y) {
  const top = Math.max(0, Number(y) || 0);
  if (top <= SHOW_NEAR_TOP_PX) return { hidden: false, lastY: top };
  const delta = top - state.lastY;
  if (Math.abs(delta) < MIN_SCROLL_DELTA_PX) return state;
  return { hidden: delta > 0, lastY: top };
}

export function isTextField(element) {
  return Boolean(element?.matches?.(TEXT_FIELD));
}

// A Chromium WebView with customizable selects paints its own in-app black
// picker via phone.css. Older WebViews paint OS choice sheets regardless of
// option CSS, so give only those WebViews one lightweight, delegated listbox.
// The real select stays in place as the sole form/value/change-event owner.
export function startAndroidSelectMenus(win = globalThis.window) {
  const doc = win?.document;
  if (!/\bLVL-Android\//.test(win?.navigator?.userAgent || "") || !doc?.body) return null;
  if (activeAndroidSelectMenus.has(win)) return activeAndroidSelectMenus.get(win);
  if (win.CSS?.supports?.("appearance: base-select")
    && win.CSS.supports("selector(::picker(select))")) return null;

  const native = new WeakMap();
  const originalAttributes = new WeakMap();
  const panel = doc.createElement("div");
  panel.id = "android-select-listbox";
  panel.className = "android-select-listbox";
  panel.setAttribute("role", "listbox");
  panel.hidden = true;
  let current = null;
  let disposed = false;
  doc.documentElement.classList.add("android-select-fallback");

  const labelFor = (select) => String(select.getAttribute("aria-label")
    || select.labels?.[0]?.querySelector("span")?.textContent
    || select.name || "Choose").trim();
  const sync = (select) => {
    const button = native.get(select);
    if (!button) return;
    const selected = select.selectedOptions?.[0];
    const value = selected?.label || selected?.textContent?.trim() || "Choose";
    const name = labelFor(select);
    button.querySelector(".android-select-trigger-label").textContent = value;
    button.setAttribute("aria-label", `${name}: ${value}`);
    button.disabled = select.disabled;
    button.setAttribute("aria-expanded", String(current?.select === select));
    button.setAttribute("aria-required", String(select.required));
    if (select.hasAttribute("aria-describedby"))
      button.setAttribute("aria-describedby", select.getAttribute("aria-describedby"));
  };
  const enhance = (select) => {
    if (!select || native.has(select) || select.multiple || select.required
      || select.size > 1 || select.closest("template") || select.hasAttribute("data-android-native-select")) return;
    const button = doc.createElement("button");
    button.type = "button";
    button.className = "android-select-trigger";
    button.setAttribute("aria-haspopup", "listbox");
    button.setAttribute("aria-controls", panel.id);
    button.setAttribute("aria-expanded", "false");
    const content = doc.createElement("span");
    content.className = "android-select-trigger-label";
    button.append(content);
    originalAttributes.set(select, {
      tabIndex: select.getAttribute("tabindex"),
      ariaHidden: select.getAttribute("aria-hidden"),
    });
    select.classList.add("android-select-native");
    select.tabIndex = -1;
    select.setAttribute("aria-hidden", "true");
    select.after(button);
    native.set(select, button);
    sync(select);
  };
  const enhanceTree = (node) => {
    if (node?.nodeType !== 1) return;
    if (node.matches?.("select")) enhance(node);
    node.querySelectorAll?.("select").forEach(enhance);
  };
  const close = (focus = false) => {
    const previous = current;
    if (!previous) return;
    current = null;
    if (panel.hasAttribute("popover") && panel.matches?.(":popover-open"))
      panel.hidePopover();
    panel.hidden = true;
    previous.button.setAttribute("aria-expanded", "false");
    if (focus && previous.button.isConnected) previous.button.focus({ preventScroll: true });
  };
  const optionButton = (option, groupDisabled = false) => {
    const button = doc.createElement("button");
    button.type = "button";
    button.setAttribute("role", "option");
    button.className = "android-select-option";
    button.dataset.androidSelectIndex = String(option.index);
    button.textContent = option.label || option.textContent || option.value;
    button.disabled = option.disabled || groupDisabled;
    button.setAttribute("aria-disabled", String(button.disabled));
    button.setAttribute("aria-selected", String(option.selected));
    return button;
  };
  const paintOptions = (select) => {
    const previousIndex = Number(doc.activeElement?.dataset?.androidSelectIndex);
    panel.replaceChildren();
    panel.setAttribute("aria-label", labelFor(select));
    for (const child of select.children) {
      if (child.tagName === "OPTION") panel.append(optionButton(child));
      else if (child.tagName === "OPTGROUP") {
        const group = doc.createElement("div");
        group.setAttribute("role", "group");
        group.setAttribute("aria-label", child.label || "Options");
        const title = doc.createElement("div");
        title.className = "android-select-group";
        title.textContent = child.label || "Options";
        group.append(title);
        for (const option of child.children)
          if (option.tagName === "OPTION") group.append(optionButton(option, child.disabled));
        panel.append(group);
      }
    }
    if (current?.select === select && panel.contains(doc.activeElement) === false) {
      (panel.querySelector(`[data-android-select-index="${previousIndex}"]:not(:disabled)`)
        || panel.querySelector('[role="option"][aria-selected="true"]:not(:disabled)')
        || panel.querySelector('[role="option"]:not(:disabled)'))?.focus({ preventScroll: true });
    }
  };
  const open = (select) => {
    const button = native.get(select);
    if (!button || button.disabled || !button.isConnected) return;
    if (current?.select === select) { close(true); return; }
    close();
    sync(select); // Programmatic .value and dynamic option writes stay authoritative.
    paintOptions(select);
    current = { select, button };
    const host = select.closest("dialog[open]") || doc.body;
    if (panel.parentElement !== host) host.append(panel);
    panel.hidden = false;
    if (typeof panel.showPopover === "function") {
      panel.setAttribute("popover", "manual");
      try { panel.showPopover(); }
      catch { panel.removeAttribute("popover"); }
    }
    // Only measure on open; neither scroll nor DOM updates run a layout loop.
    const rect = button.getBoundingClientRect();
    const vw = win.visualViewport?.width || win.innerWidth;
    const vh = win.visualViewport?.height || win.innerHeight;
    const width = Math.min(Math.max(184, rect.width), 300, vw - 24);
    panel.style.width = `${Math.round(width)}px`;
    panel.style.maxHeight = `${Math.max(120, Math.min(360, Math.floor(vh * 0.55)))}px`;
    const height = panel.getBoundingClientRect().height;
    panel.style.left = `${Math.round(Math.max(12, Math.min(rect.left, vw - width - 12)))}px`;
    panel.style.top = `${Math.round(rect.bottom + 5 + height <= vh - 12
      ? rect.bottom + 5 : Math.max(12, rect.top - height - 5))}px`;
    button.setAttribute("aria-expanded", "true");
    (panel.querySelector('[role="option"][aria-selected="true"]:not(:disabled)')
      || panel.querySelector('[role="option"]:not(:disabled)'))?.focus({ preventScroll: true });
  };

  const onClick = (event) => {
    const option = event.target.closest?.("#android-select-listbox [data-android-select-index]");
    if (option && current) {
      if (option.disabled) return;
      const { select } = current;
      const index = Number(option.dataset.androidSelectIndex);
      const chosen = select.options[index];
      if (!Number.isSafeInteger(index) || index < 0 || !chosen
        || chosen.disabled || chosen.parentElement?.disabled) return;
      if (select.selectedIndex !== index) {
        select.selectedIndex = index;
        select.dispatchEvent(new win.Event("input", { bubbles: true }));
        select.dispatchEvent(new win.Event("change", { bubbles: true }));
      }
      sync(select);
      close(true);
      return;
    }
    const trigger = event.target.closest?.(".android-select-trigger");
    if (trigger) {
      const select = trigger.previousElementSibling;
      if (select?.matches("select.android-select-native")) open(select);
    } else if (current && !panel.contains(event.target)) {
      close(); // Also handles synthetic route button clicks without pointerdown.
    }
  };
  const onKey = (event) => {
    if (!current) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopImmediatePropagation();
      close(true);
      return;
    }
    if (!panel.contains(event.target) || !["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const rows = [...panel.querySelectorAll('[role="option"]:not(:disabled)')];
    if (!rows.length) return;
    event.preventDefault();
    const at = rows.indexOf(doc.activeElement);
    const to = event.key === "Home" ? 0 : event.key === "End" ? rows.length - 1
      : (at + (event.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length;
    rows[to]?.focus({ preventScroll: true });
  };
  const onOutside = (event) => {
    if (current && !panel.contains(event.target) && !current.button.contains(event.target)) close();
  };
  const onFocus = (event) => {
    if (current && !panel.contains(event.target) && event.target !== current.button) close();
    const select = event.target.closest?.(".android-select-trigger")?.previousElementSibling;
    if (select?.matches?.("select.android-select-native")) sync(select);
  };
  const onChange = (event) => {
    if (event.target?.matches?.("select.android-select-native")) sync(event.target);
  };
  const onDialogClose = (event) => {
    if (current?.select.closest("dialog") === event.target) close();
  };
  const onRoute = () => close();
  // A single observer catches newly mounted Discover/Sources controls and their
  // changing option lists. No per-select observer, interval or frame polling.
  const observer = typeof win.MutationObserver === "function" ? new win.MutationObserver((changes) => {
    if (disposed) return;
    const changed = new Set();
    for (const change of changes) {
      const fromSelect = change.target.closest?.("select");
      if (fromSelect) { changed.add(fromSelect); continue; }
      if (change.type === "attributes") {
        if (change.target.matches?.("select")) changed.add(change.target);
        continue;
      }
      for (const node of change.addedNodes) enhanceTree(node);
    }
    for (const select of changed) {
      sync(select);
      if (current?.select === select) {
        if (!select.isConnected || select.disabled) close();
        else paintOptions(select); // Regenerate live option/group/disabled states once.
      }
    }
    if (current && !current.select.isConnected) close();
  }) : null;
  doc.querySelectorAll("select").forEach(enhance);
  observer?.observe(doc.body, { subtree: true, childList: true,
    attributes: true, attributeFilter: ["disabled", "selected"] });
  doc.addEventListener("click", onClick);
  doc.addEventListener("keydown", onKey, true);
  doc.addEventListener("pointerdown", onOutside, true);
  doc.addEventListener("focusin", onFocus, true);
  doc.addEventListener("change", onChange);
  doc.addEventListener("close", onDialogClose, true);
  win.addEventListener("pagehide", onRoute);
  win.addEventListener("popstate", onRoute);
  const owner = { dispose() {
    if (disposed) return;
    disposed = true;
    close();
    observer?.disconnect();
    doc.removeEventListener("click", onClick);
    doc.removeEventListener("keydown", onKey, true);
    doc.removeEventListener("pointerdown", onOutside, true);
    doc.removeEventListener("focusin", onFocus, true);
    doc.removeEventListener("change", onChange);
    doc.removeEventListener("close", onDialogClose, true);
    win.removeEventListener("pagehide", onRoute);
    win.removeEventListener("popstate", onRoute);
    doc.querySelectorAll("select.android-select-native").forEach((select) => {
      native.get(select)?.remove();
      select.classList.remove("android-select-native");
      const before = originalAttributes.get(select);
      for (const [name, value] of [["aria-hidden", before?.ariaHidden], ["tabindex", before?.tabIndex]]) {
        if (value === null || value === undefined) select.removeAttribute(name);
        else select.setAttribute(name, value);
      }
    });
    panel.remove();
    doc.documentElement.classList.remove("android-select-fallback");
    if (activeAndroidSelectMenus.get(win) === owner) activeAndroidSelectMenus.delete(win);
  } };
  activeAndroidSelectMenus.set(win, owner);
  return owner;
}

// WebView has no browser refresh gesture. Only engage a deliberate downward
// pull at the top of a browsing page; playback and reading keep their gestures.
export function startPullToRefresh(win = globalThis.window) {
  const doc = win?.document;
  if (!/\bLVL-Android\//.test(win?.navigator?.userAgent || "") || !doc?.body) return null;
  const notice = doc.createElement("div");
  notice.className = "phone-pull-refresh";
  notice.setAttribute("role", "status");
  notice.setAttribute("aria-live", "polite");
  notice.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9" /></svg><span class="ui-visually-hidden" data-refresh-label>Pull to update</span>';
  const label = notice.querySelector("[data-refresh-label]");
  notice.hidden = true;
  doc.body.append(notice);
  let start = null, distance = 0, refreshing = false, retractTimer = null, reloadTimer = null;
  let trackingMove = false;
  // A cancelable document touchmove can delay ordinary WebView scrolling. Keep
  // it registered only while a top-of-page browsing gesture may refresh.
  const disarm = () => {
    if (!trackingMove) return;
    trackingMove = false;
    doc.removeEventListener("touchmove", move);
    doc.removeEventListener("focusin", interrupt);
    doc.removeEventListener("visibilitychange", interrupt);
    win.removeEventListener("popstate", interrupt);
    win.removeEventListener("hashchange", interrupt);
    win.removeEventListener("blur", interrupt);
    win.removeEventListener("pagehide", interrupt);
  };
  const setState = (state, message) => {
    notice.dataset.state = state;
    if (label && label.textContent !== message) label.textContent = message;
  };
  const reset = () => {
    disarm();
    start = null;
    distance = 0;
    if (retractTimer !== null) win.clearTimeout(retractTimer);
    retractTimer = null;
    notice.hidden = true;
    setState("pulling", "Pull to update");
  };
  const retract = () => {
    disarm();
    if (refreshing) return;
    start = null;
    distance = 0;
    if (notice.hidden) return;
    setState("retracting", "Pull to update");
    notice.style.transform = "translate3d(-50%, -12px, 0)";
    retractTimer = win.setTimeout(() => { notice.hidden = true; retractTimer = null; }, 180);
  };
  const atTop = (target) => {
    if ((win.scrollY || 0) > 1 || (doc.scrollingElement?.scrollTop || 0) > 1) return false;
    for (let node = target; node && node !== doc; node = node.parentElement)
      if ((node.scrollTop || 0) > 1) return false;
    return true;
  };
  const blocked = () => doc.querySelector("dialog[open], #view-watch.is-active, #view-comic.is-active");
  const route = () => `${win.location?.pathname || ""}${win.location?.search || ""}`;
  const stillOnPage = () => start?.route === route()
    && (!start.view || start.view.classList.contains("is-active"));
  const interrupt = () => { if (start) retract(); };
  const begin = (event) => {
    if (refreshing) return;
    reset();
    if (event.touches.length !== 1 || blocked() || !atTop(event.target) ||
        event.target?.closest?.("input, textarea, select, button, a, [contenteditable], [role=slider], [role=tablist]")) return;
    const point = event.touches[0];
    start = {
      x: point.clientX, y: point.clientY, target: event.target,
      route: route(), view: doc.querySelector(".view.is-active"),
    };
    // Install before the first touchmove so that a single movement beyond
    // 14px can still cancel native scrolling and show the refresh affordance.
    trackingMove = true;
    doc.addEventListener("touchmove", move, { passive: false });
    doc.addEventListener("focusin", interrupt);
    doc.addEventListener("visibilitychange", interrupt);
    win.addEventListener("popstate", interrupt);
    win.addEventListener("hashchange", interrupt);
    win.addEventListener("blur", interrupt);
    win.addEventListener("pagehide", interrupt);
  };
  const move = (event) => {
    if (!start) return;
    if (event.touches.length !== 1 || !stillOnPage() || blocked() || !atTop(start.target)) { reset(); return; }
    const point = event.touches[0];
    const dy = point.clientY - start.y, dx = Math.abs(point.clientX - start.x);
    if (dx > 12 && dx >= Math.abs(dy)) { reset(); return; }
    if (dy <= 0) { reset(); return; }
    if (dy < 14) return;
    distance = dy;
    if (event.cancelable) event.preventDefault();
    const progress = Math.min(1, Math.max(0, (dy - 14) / 82));
    setState(progress >= 1 ? "ready" : "pulling", progress >= 1 ? "Release to update" : "Pull to update");
    notice.style.setProperty("--pull-angle", `${Math.round(progress * 270)}deg`);
    notice.style.transform = `translate3d(-50%, ${Math.min(54, 8 + dy * .28)}px, 0)`;
    notice.hidden = false;
  };
  const finish = () => {
    const ready = start && distance >= 96 && stillOnPage() && !blocked() && atTop(start.target);
    disarm();
    if (!ready || refreshing) return retract();
    refreshing = true;
    start = null;
    distance = 0;
    setState("refreshing", "Updating");
    notice.style.transform = "translate3d(-50%, 38px, 0)";
    // Refresh the current SPA route in place. A full WebView navigation can
    // return to its native /home startup URL and discard the current screen.
    reloadTimer = win.setTimeout(() => {
      const done = () => {
        if (!refreshing) return;
        refreshing = false;
        retract();
      };
      const event = typeof win.CustomEvent === "function"
        ? new win.CustomEvent("lvl:pull-refresh", { cancelable: true, detail: { done } }) : null;
      if (event) win.dispatchEvent?.(event);
      // If initialization is incomplete there is no safe refresh yet. Keep
      // the screen in place instead of navigating through the Android host.
      if (!event?.defaultPrevented) done();
    }, 220);
  };
  doc.addEventListener("touchstart", begin, { passive: true });
  doc.addEventListener("touchend", finish);
  doc.addEventListener("touchcancel", retract);
  return { dispose() {
    doc.removeEventListener("touchstart", begin);
    doc.removeEventListener("touchend", finish);
    doc.removeEventListener("touchcancel", retract);
    if (reloadTimer !== null) win.clearTimeout(reloadTimer);
    reset(); notice.remove();
  } };
}

export function startPhoneLayout(win = globalThis.window) {
  const doc = win?.document;
  if (!doc?.documentElement || typeof win.matchMedia !== "function") return null;
  if (activePhoneLayouts.has(win)) return activePhoneLayouts.get(win);
  const root = doc.documentElement;
  if (/\bLVL-Android\//.test(win.navigator?.userAgent || "")) root.classList.add("lvl-android");
  const query = win.matchMedia(PHONE_QUERY);
  let state = { hidden: false, lastY: win.scrollY || 0 };
  let typing = false;
  let pending = false, disposed = false, scrollFrame = null;
  // While a text field has focus the on-screen keyboard shrinks the page, and the bar
  // would sit on top of it, so it steps aside until typing ends.
  const apply = () => root.classList.toggle("phone-nav-hidden", query.matches && (state.hidden || typing));
  // Off the phone layout there is nothing to show again, so a desktop click
  // never reads the scroll position (that would force a layout mid-navigation).
  const show = () => {
    if (!query.matches && !state.hidden) return;
    state = { hidden: false, lastY: win.scrollY || 0 }; apply();
  };
  const onScroll = () => {
    if (pending || disposed || !query.matches) return;
    pending = true;
    scrollFrame = win.requestAnimationFrame(() => {
      scrollFrame = null;
      if (disposed) return;
      pending = false;
      state = navAfterScroll(state, win.scrollY || 0);
      apply();
    });
  };
  const onFocusIn = (event) => { typing = isTextField(event.target); apply(); };
  const onFocusOut = () => { typing = false; apply(); };
  // A tap on the bar or Back opens another page; it starts with the bar showing.
  const onClick = (event) => { if (event.target?.closest?.(".side-nav")) show(); };
  win.addEventListener("scroll", onScroll, { passive: true });
  doc.addEventListener("focusin", onFocusIn);
  doc.addEventListener("focusout", onFocusOut);
  doc.addEventListener("click", onClick);
  win.addEventListener("popstate", show);
  query.addEventListener?.("change", show);
  apply();
  const owner = { show, state: () => ({ ...state, typing }),
    dispose() {
      if (disposed) return;
      disposed = true;
      if (scrollFrame !== null) win.cancelAnimationFrame?.(scrollFrame);
      scrollFrame = null;
      pending = false;
      win.removeEventListener("scroll", onScroll);
      doc.removeEventListener("focusin", onFocusIn);
      doc.removeEventListener("focusout", onFocusOut);
      doc.removeEventListener("click", onClick);
      win.removeEventListener("popstate", show);
      query.removeEventListener?.("change", show);
      root.classList.remove("phone-nav-hidden");
      if (activePhoneLayouts.get(win) === owner) activePhoneLayouts.delete(win);
    },
  };
  activePhoneLayouts.set(win, owner);
  return owner;
}

// Anime's existing phone disclosure is still the authority for form visibility,
// active summary, defaults and Reset. Only replace its visual expansion with a
// modal, retaining the same form for all delegated Home handlers.
export function startPhoneAnimeFilterSheet(win = globalThis.window) {
  const doc = win?.document;
  const rows = doc?.getElementById?.("home-rows");
  if (!rows || !win?.MutationObserver) return null;
  let current = null;
  const scan = () => {
    const form = rows.querySelector("#anime-browser-form");
    const bar = rows.querySelector('.phone-catalog-disclosure[data-phone-catalog-kind="anime"]');
    const trigger = bar?.querySelector(".phone-catalog-disclosure__toggle");
    if (current?.form === form && current.trigger === trigger) return;
    current?.sheet.dispose();
    current = null;
    if (!form || !trigger || form.dataset.phoneCatalogEnhanced !== "true") return;
    const sheet = mountCatalogFilterSheet({
      form, trigger, content: form, kind: "anime", title: "Anime filters",
      managedTrigger: true,
      onReset: () => bar.querySelector(".phone-catalog-disclosure__reset")
        ?.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true })),
    });
    current = { form, trigger, sheet };
  };
  const observer = new win.MutationObserver(scan);
  observer.observe(rows, { subtree: true, childList: true });
  scan();
  return { dispose() {
    observer.disconnect();
    current?.sheet.dispose();
    current = null;
  } };
}

const activePhoneFeatures = new WeakMap();
export const phoneLayoutFeature = Object.freeze({
  id: "phone",
  styles: ["/frontend/phone/phone.css"],
  start: () => {
    const win = globalThis.window;
    if (!win) return null;
    if (activePhoneFeatures.has(win)) return activePhoneFeatures.get(win);
    const layout = startPhoneLayout(win);
    const pull = startPullToRefresh(win);
    // Phone stylesheet order is intentional: base phone -> shell/player ->
    // catalog presentation. The discovery controls reuse production forms and
    // the topbar's existing search; they do not register another search input.
    for (const href of ["/frontend/phone/shell.css", "/frontend/phone/player-controls.css",
      "/frontend/phone/catalog-ui.css", "/frontend/ui/catalog-filter-sheet.css"]) {
      if (!document.head?.querySelector?.(`link[href="${href}"]`)) {
        const sheet = document.createElement("link");
        sheet.rel = "stylesheet";
        sheet.href = href;
        document.head?.append(sheet);
      }
    }
    const shell = startPhoneShell(win);
    const catalog = startPhoneCatalogUI(win);
    const animeSheet = startPhoneAnimeFilterSheet(win);
    const selects = startAndroidSelectMenus(win);
    const touch = startTouchPlayer(win);
    if (win?.LvlAndroid) startAndroidBridge(win);
    let disposed = false;
    const owner = { dispose() {
      if (disposed) return;
      disposed = true;
      touch?.dispose?.();
      selects?.dispose?.();
      animeSheet?.dispose?.();
      catalog?.destroy?.();
      shell?.destroy?.();
      pull?.dispose?.();
      layout?.dispose?.();
      if (activePhoneFeatures.get(win) === owner) activePhoneFeatures.delete(win);
    } };
    activePhoneFeatures.set(win, owner);
    return owner;
  },
});

// Touch screens (the Android app, phone browsers) of any width.
export const TOUCH_QUERY = "(hover: none) and (pointer: coarse)";

// The player's controls appear while a mouse moves over the video and hide when it leaves,
// and a click on the video plays or pauses (app.js). A finger doesn't hover: it "enters" and
// "leaves" with every tap, so on a touch screen the controls never stayed up and each tap
// paused or played. Here a tap on the video shows the controls, or hides them when they're
// up, as in video apps; the play button among them plays and pauses.
export function startTouchPlayer(win = globalThis.window) {
  const doc = win?.document;
  const frame = doc?.getElementById?.("video-frame");
  const video = doc?.getElementById?.("video");
  if (!frame || !video || typeof win.matchMedia !== "function") return null;
  if (activeTouchPlayers.has(win)) return activeTouchPlayers.get(win);
  const touch = win.matchMedia(TOUCH_QUERY);
  const byFinger = (event) => touch.matches && (event.pointerType === "touch" || event.pointerType === "pen");
  let hiddenAtDown = true;
  const Pointer = win.PointerEvent || win.Event;
  // As a mouse would: moving shows the controls (and starts their 3 s timer), leaving hides them.
  const show = () => frame.dispatchEvent(new Pointer("pointermove", { bubbles: true, pointerType: "mouse" }));
  const hide = () => frame.dispatchEvent(new Pointer("pointerleave", { pointerType: "mouse" }));
  const suppressTouchHover = (event) => { if (byFinger(event)) event.stopImmediatePropagation(); };
  const onDown = (event) => { if (byFinger(event)) hiddenAtDown = frame.classList.contains("controls-hidden"); };
  for (const type of ["pointerenter", "pointerleave"]) frame.addEventListener(type, suppressTouchHover, true);
  frame.addEventListener("pointerdown", onDown, true);
  const onSingleTap = () => { if (hiddenAtDown) show(); else hide(); };
  const seekBack = doc.getElementById?.("player-seek-back");
  const seekForward = doc.getElementById?.("player-seek-forward");
  const doubleTap = touch.matches && seekBack && seekForward
    ? createDoubleTapSeekController({ surface: video, frame: win, backButton: seekBack,
      forwardButton: seekForward, onSingleTap }) : null;
  const onClick = (event) => {
    if (event.target !== video || !byFinger(event)) return;
    event.stopImmediatePropagation();
    onSingleTap();
  };
  // A pending 280ms single-tap timer belongs to the video surface, not to a
  // later route or title. Cancel it when navigation replaces the active view.
  const onNavigation = (event) => {
    if (event.target?.closest?.(".nav-btn, .side-nav a, [data-view], [data-watch-chapter], [data-watch-source]"))
      doubleTap?.cancel();
  };
  if (!doubleTap) frame.addEventListener("click", onClick, true);
  doc.addEventListener("click", onNavigation, true);
  const lift = startSubtitleLift(win, frame);
  let disposed = false;
  const owner = { show, hide, doubleTap, dispose() {
    if (disposed) return;
    disposed = true;
    doubleTap?.dispose();
    for (const type of ["pointerenter", "pointerleave"]) frame.removeEventListener(type, suppressTouchHover, true);
    frame.removeEventListener("pointerdown", onDown, true);
    if (!doubleTap) frame.removeEventListener("click", onClick, true);
    doc.removeEventListener("click", onNavigation, true);
    lift?.dispose?.();
    if (activeTouchPlayers.get(win) === owner) activeTouchPlayers.delete(win);
  } };
  activeTouchPlayers.set(win, owner);
  return owner;
}

// On a phone the controls cover a large part of the video (a third in landscape fullscreen,
// half of the small upright player), and the subtitle line sat under them. While they're shown
// the line moves just above them, as in video apps (phone.css uses --touch-controls-lift); the
// position chosen in the subtitle settings still applies when it's higher.
export function controlsLift(frame, controls, row) {
  const height = Number(frame?.clientHeight) || 0;
  if (!height || !controls) return 0;
  // offsetTop ignores the controls' slide-in transform, so it's the same shown or hidden.
  const top = (Number(controls.offsetTop) || 0) + (row ? Number(row.offsetTop) || 0 : 0);
  return Math.max(0, Math.min(height, Math.round(height - top + 6)));
}

function startSubtitleLift(win, frame) {
  const doc = win.document;
  const controls = doc.getElementById?.("compat-controls");
  if (!controls || typeof win.ResizeObserver !== "function") return null;
  const update = () => {
    const row = controls.querySelector?.(".player-timeline-row") || null;
    const lift = `${controlsLift(frame, controls, row)}px`;
    if (frame.style.getPropertyValue("--touch-controls-lift") !== lift
      || frame.style.getPropertyPriority("--touch-controls-lift") !== "")
      frame.style.setProperty("--touch-controls-lift", lift);
  };
  const observer = new win.ResizeObserver(update);
  observer.observe(controls);
  observer.observe(frame);
  update();
  return { dispose() { observer.disconnect(); frame.style.removeProperty("--touch-controls-lift"); } };
}

const SEARCH_ICON = '<span class="nav-icon" aria-hidden="true"><svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="6.5"/><path d="m16 16 4.5 4.5"/></svg></span><span class="nav-label">SEARCH</span>';

// On phones the bell sits in the top bar, where the search icon was, and Search takes the
// bell's place at the end of the bottom bar; it opens the same search box in the top bar.
// Home and the other pages have their own top bar, so the bell follows the one that shows.
// Home's tabs scroll sideways (phone.css), and a chosen tab scrolls fully into view.
export function startPhoneHeader(win = globalThis.window) {
  const doc = win?.document;
  const bell = doc?.getElementById?.("sidebar-notifications");
  const homeView = doc?.getElementById?.("view-home");
  if (!bell || !homeView || typeof win.matchMedia !== "function") return null;
  const query = win.matchMedia(PHONE_QUERY);
  const origin = { parent: bell.parentElement, next: bell.nextElementSibling };
  const onHome = () => homeView.classList.contains("is-active");

  const search = doc.createElement("button");
  search.type = "button";
  search.id = "phone-nav-search";
  search.className = "phone-nav-search";
  search.setAttribute("aria-label", "Search titles");
  search.setAttribute("data-i18n-aria-label", "Search titles");
  search.innerHTML = SEARCH_ICON;
  search.addEventListener("click", () => doc.getElementById(onHome() ? "home-search-title" : "section-search-title")?.click());

  function place() {
    if (!query.matches) {
      search.remove();
      if (bell.parentElement !== origin.parent) origin.parent.insertBefore(bell, origin.next?.parentElement === origin.parent ? origin.next : null);
      return;
    }
    const actions = doc.getElementById(onHome() ? "home-topbar" : "section-topbar")?.querySelector(".ui-topbar__actions");
    if (actions && bell.parentElement !== actions) actions.insertBefore(bell, actions.querySelector(".random-pick-trigger"));
    if (search.parentElement !== origin.parent) origin.parent.insertBefore(search, origin.next?.parentElement === origin.parent ? origin.next : null);
  }

  new win.MutationObserver(place).observe(homeView, { attributes: true, attributeFilter: ["class"] });
  query.addEventListener?.("change", place);
  doc.addEventListener("click", (event) => {
    const tab = event.target?.closest?.(".ui-tabs .ui-tab");
    if (tab && query.matches) tab.scrollIntoView?.({ block: "nearest", inline: "nearest", behavior: "smooth" });
  });
  place();
  return { place, search };
}
