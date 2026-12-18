// Fit the real player column, not the viewport. Move the original controls
// into an accessible disclosure; the player still has one listener per action.
const priorities = new Map([
  ["player-sync-status", 0], ["transfer-status", 1], ["player-float", 2], ["player-pip", 2], ["player-theater", 3],
  ["player-loop-line", 4], ["player-swap-languages", 4], ["player-prev-chapter", 5], ["player-next-chapter", 5],
  ["speed", 6], ["player-source-switcher", 7], ["player-audio-switcher", 8], ["volume", 9], ["player-mute", 10],
  ["player-toggle-subs", 11], ["player-fullscreen", 12], ["player-seek-back", 13], ["player-seek-forward", 13],
]);
const names = new Map([
  ["player-float", "Floating player"], ["player-theater", "Theater mode"], ["player-pip", "Picture-in-picture"],
  ["player-loop-line", "Loop subtitle line"], ["player-swap-languages", "Swap subtitle languages"],
  ["player-prev-chapter", "Previous chapter"], ["player-next-chapter", "Next chapter"],
  ["speed", "Playback speed"], ["player-source-switcher", "Video sources"], ["player-audio-switcher", "Audio track"],
  ["volume", "Volume"], ["player-mute", "Mute"], ["player-toggle-subs", "Captions"],
  ["player-fullscreen", "Fullscreen"], ["player-seek-back", "Back 10 seconds"], ["player-seek-forward", "Forward 10 seconds"],
]);
const actionId = (node) => node.id || (node.matches(".player-speed") ? "speed" : node.matches(".player-volume") ? "volume" : "");

export function chooseToolbarOverflow(items, available, { gap = 0, moreWidth = 36 } = {}) {
  const shown = items.filter((item) => item.width > 0);
  const measure = (row) => row.reduce((n, item) => n + item.width, 0) + Math.max(0, row.length - 1) * gap;
  if (measure(shown) <= available + .25) return [];
  const overflow = new Set();
  const adjustable = shown.filter((item) => Number.isFinite(item.priority)).sort((a, b) => a.priority - b.priority);
  let width = measure(shown) + moreWidth + gap;
  for (const item of adjustable) {
    overflow.add(item.id);
    width -= item.width + gap;
    if (width <= available + .25) break;
  }
  return shown.filter((item) => overflow.has(item.id)).map((item) => item.id);
}

export function installResponsivePlayerBar({ win = window, closePopovers, revealControls, onClose } = {}) {
  const doc = win.document;
  const controls = doc.getElementById("compat-controls");
  const frame = controls?.closest("#video-frame");
  const row = controls?.querySelector(".player-control-row");
  if (!row || !frame || !win.ResizeObserver) return null;
  controls.dataset.responsiveToolbar = "";
  const tv = doc.documentElement.classList.contains("lvl-tv");
  const rewind = tv ? row.querySelector("#player-seek-back") : null;
  const fullscreen = tv ? row.querySelector("#player-fullscreen") : null;
  if (rewind) row.prepend(rewind);
  if (fullscreen) row.append(fullscreen);
  const button = doc.createElement("button");
  button.id = "responsive-player-more";
  button.type = "button";
  button.className = "player-tool player-icon";
  button.hidden = true;
  button.setAttribute("aria-expanded", "false");
  button.setAttribute("aria-controls", "responsive-player-more-panel");
  button.setAttribute("aria-label", "More playback controls");
  button.dataset.tooltip = "More controls";
  button.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/></svg>';
  const panel = doc.createElement("div");
  panel.id = "responsive-player-more-panel";
  panel.className = "player-popover responsive-player-more-panel";
  panel.setAttribute("role", "group");
  panel.setAttribute("aria-label", "More playback controls");
  panel.hidden = true;
  const transfer = row.querySelector("#player-transfer-stats");
  const records = new Map();
  const register = (node, id) => {
    const anchor = doc.createComment("responsive-player-control");
    node.before(anchor);
    const item = doc.createElement("div");
    item.className = "responsive-player-more-item";
    const label = doc.createElement("span");
    label.setAttribute("aria-hidden", "true");
    label.textContent = names.get(id) || "";
    if (label.textContent) item.append(label);
    records.set(id, { node, anchor, item });
  };
  for (const node of [...row.children]) {
    const id = actionId(node);
    if (priorities.has(id)) register(node, id);
  }
  if (transfer) register(transfer, "transfer-status");
  const metrics = row.querySelector(".player-playback-metrics");
  row.insertBefore(button, fullscreen ? records.get("player-fullscreen")?.anchor ?? fullscreen : null);
  controls.append(panel);

  let pending = false;
  let applied = [];
  const restore = () => {
    for (const { node, anchor } of records.values()) if (node.previousSibling !== anchor) anchor.after(node);
  };
  const close = ({ restoreFocus = false } = {}) => {
    if (panel.hidden) return false;
    panel.hidden = true;
    button.setAttribute("aria-expanded", "false");
    if (restoreFocus && !button.hidden) button.focus({ preventScroll: true });
    onClose?.();
    return true;
  };
  const measure = () => {
    pending = false;
    if (frame.ownerDocument !== doc || controls.hidden || !row.clientWidth) return;
    const active = doc.activeElement;
    const wasInToolbar = row.contains(active) || panel.contains(active);
    restore();
    // A zero-basis title takes whatever space remains; it never displaces an
    // action. Measure transfer separately from the time so only stats can fold.
    const width = (node) => node?.getBoundingClientRect().width || 0;
    const clock = metrics?.querySelector("#compat-time");
    const timeWidth = clock && win.getComputedStyle(clock).position !== "absolute" ? width(clock) : 0;
    const gap = parseFloat(win.getComputedStyle(row).columnGap) || 0;
    const metricsGap = parseFloat(win.getComputedStyle(metrics || row).columnGap) || gap;
    const items = [];
    for (const child of row.children) {
      if (child === button || child.matches(".player-control-spacer")) continue;
      if (child.matches(".player-now-playing")) { items.push({ id: "title", width: .01 }); continue; }
      const id = actionId(child);
      if (child === metrics) {
        items.push({ id: "clock", width: timeWidth });
        if (transfer && width(transfer)) items.push({ id: "transfer-status", width: width(transfer) + metricsGap - gap, priority: priorities.get("transfer-status") });
      } else items.push({ id, width: width(child),
        priority: child === rewind || child === fullscreen ? undefined : priorities.get(id) });
    }
    const moreWidth = parseFloat(win.getComputedStyle(button).width) || 34;
    const result = chooseToolbarOverflow(items, row.clientWidth, { gap, moreWidth });
    for (const id of result) {
      const { node, item } = records.get(id);
      item.append(node);
      panel.append(item);
    }
    for (const [id, { item }] of records) if (!result.includes(id)) item.remove();
    button.hidden = !result.length;
    applied = result;
    if (button.hidden) close();
    if (wasInToolbar && doc.activeElement !== active) {
      const visibleTarget = active?.isConnected && active.getClientRects().length ? active : null;
      const fallback = button.hidden ? doc.getElementById("compat-play") : button;
      (visibleTarget || fallback)?.focus({ preventScroll: true });
    }
  };
  const schedule = () => {
    if (!pending) { pending = true; win.requestAnimationFrame(measure); }
  };
  button.addEventListener("click", () => {
    if (close()) return;
    if (!applied.length) return;
    closePopovers?.();
    panel.hidden = false;
    button.setAttribute("aria-expanded", "true");
    revealControls?.();
    [...panel.querySelectorAll("button:not(:disabled),input:not(:disabled),[tabindex='0']")]
      .find((target) => target.getClientRects().length)?.focus();
  });
  doc.addEventListener("pointerdown", (event) => {
    if (event.target instanceof win.Element && !event.target.closest("#responsive-player-more,.player-popover,.player-speed")) close();
  }, { capture: true });
  new win.ResizeObserver(schedule).observe(row);
  const mutation = new win.MutationObserver(schedule);
  mutation.observe(controls, { attributes: true, attributeFilter: ["hidden"] });
  for (const { node } of records.values()) mutation.observe(node, { attributes: true, attributeFilter: ["hidden"] });
  // The timer label changes frequently; its digits use tabular numerals. A
  // ResizeObserver rereads width only when the actual text-width changes.
  const clock = metrics?.querySelector("#compat-time");
  const metricsObserver = new win.ResizeObserver(schedule);
  if (clock) metricsObserver.observe(clock);
  if (transfer) metricsObserver.observe(transfer);
  schedule();
  return { close };
}
