// "See more…" for text that doesn't fit. Any element with data-see-more shows
// up to --see-more-lines lines (CSS, default 3). When there is more, the text
// is cut at a word on its last line and a See more… button follows it; See less
// folds it again. Templates only add the attribute; this module does the rest.
import { t } from "./ui-i18n.js";

const fullText = new WeakMap(); // element -> its complete text
const expanded = new WeakSet();
const seen = new WeakSet(); // painted once it was on screen
const measuredWidth = new WeakMap();
let resizeObserver = null;
let visibleObserver = null;

function lines(element) {
  const value = parseFloat(getComputedStyle(element).getPropertyValue("--see-more-lines"));
  return Number.isFinite(value) && value > 0 ? Math.round(value) : 3;
}

function toggleButton(open) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "see-more";
  button.dataset.seeMoreToggle = "";
  button.setAttribute("aria-expanded", String(open));
  button.textContent = t(open ? "See less" : "See more…");
  return button;
}

function show(element, text, button) {
  element.textContent = text;
  if (button) element.append(" ", button);
}

// The cut is searched in a hidden copy with the same text styles and width,
// inside a size-contained box, so each try lays out only that copy, never the
// page around the real element.
const COPIED = ["fontFamily", "fontSize", "fontWeight", "fontStyle", "fontStretch", "fontVariant", "fontFeatureSettings",
  "lineHeight", "letterSpacing", "wordSpacing", "textTransform", "textIndent", "whiteSpace", "overflowWrap", "wordBreak", "hyphens", "direction"];
let ruler = null;
function measuringCopy(style, width) {
  if (!ruler) {
    ruler = document.createElement("div");
    ruler.setAttribute("aria-hidden", "true");
    Object.assign(ruler.style, { position: "absolute", top: "0", left: "-10000px", width: "1px", height: "1px",
      overflow: "hidden", visibility: "hidden", pointerEvents: "none", contain: "strict" });
    ruler.append(document.createElement("div"));
  }
  const copy = ruler.firstChild;
  for (const name of COPIED) copy.style[name] = style[name];
  copy.style.width = `${width}px`;
  if (!ruler.isConnected) document.body.append(ruler);
  return copy;
}

export function paintSeeMore(element) {
  const text = fullText.get(element);
  if (text === undefined) return;
  if (!element.isConnected) { forget(element); return; }
  const width = element.clientWidth;
  if (!width) return; // Not displayed; painted when it appears.
  measuredWidth.set(element, width);
  element.setAttribute("data-see-more-ready", "");
  const style = getComputedStyle(element);
  const lineHeight = parseFloat(style.lineHeight) || (parseFloat(style.fontSize) || 16) * 1.3;
  const limit = lines(element) * lineHeight + 1;
  const copy = measuringCopy(style, width - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0));
  const fits = (end, button) => {
    show(copy, end === undefined ? text : text.slice(0, end).trimEnd(), button ? toggleButton(false) : null);
    return copy.clientHeight <= limit;
  };
  let result = null; // [end, open]: no cut and no button when the text fits.
  if (!fits()) {
    if (expanded.has(element)) result = [undefined, true];
    else {
      // The longest start of the text, cut at a space, that fits with the button.
      let cuts = [...text.matchAll(/\s+/g)].map((match) => match.index).filter((index) => index > 0);
      if (!cuts.length) cuts = Array.from({ length: text.length - 1 }, (_value, index) => index + 1);
      let low = 0, high = cuts.length - 1, best = -1;
      while (low <= high) {
        const middle = (low + high) >> 1;
        if (fits(cuts[middle], true)) { best = middle; low = middle + 1; } else high = middle - 1;
      }
      result = [best >= 0 ? cuts[best] : 0, false];
    }
  }
  copy.textContent = "";
  if (!result) show(element, text);
  else show(element, result[0] === undefined ? text : text.slice(0, result[0]).trimEnd(), toggleButton(result[1]));
}

function forget(element) {
  resizeObserver?.unobserve(element);
  visibleObserver?.unobserve(element);
}

function adopt(element) {
  if (fullText.has(element)) return;
  fullText.set(element, element.textContent);
  resizeObserver.observe(element);
  visibleObserver.observe(element);
}

function adoptWithin(node) {
  if (node.nodeType !== 1) return;
  if (node.matches("[data-see-more]")) adopt(node);
  for (const element of node.querySelectorAll("[data-see-more]")) adopt(element);
}

export function installSeeMore(root = globalThis.document) {
  if (!root?.body || typeof ResizeObserver !== "function" || typeof IntersectionObserver !== "function") return;
  if (resizeObserver) return;
  resizeObserver = new ResizeObserver((entries) => {
    for (const { target } of entries) {
      if (!target.isConnected) { forget(target); continue; }
      // Only a new width changes where the text wraps; painting changes the height.
      if (seen.has(target) && measuredWidth.get(target) !== target.clientWidth) paintSeeMore(target);
    }
  });
  visibleObserver = new IntersectionObserver((entries) => {
    for (const { target, isIntersecting } of entries) {
      if (!target.isConnected) { forget(target); continue; }
      if (!isIntersecting || seen.has(target)) continue;
      seen.add(target);
      paintSeeMore(target);
    }
  }, { rootMargin: "300px 0px" });
  new MutationObserver((records) => {
    for (const record of records) for (const node of record.addedNodes) adoptWithin(node);
  }).observe(root.body, { childList: true, subtree: true });
  adoptWithin(root.body);
  // Capture first: a See more inside a clickable row or card only toggles its text.
  root.addEventListener("click", (event) => {
    const button = event.target.closest?.("[data-see-more-toggle]");
    const element = button?.closest("[data-see-more]");
    if (!element) return;
    event.preventDefault();
    event.stopPropagation();
    if (expanded.has(element)) expanded.delete(element); else expanded.add(element);
    paintSeeMore(element);
    element.querySelector("[data-see-more-toggle]")?.focus({ preventScroll: true });
  }, true);
  root.addEventListener("keydown", (event) => {
    if ((event.key === "Enter" || event.key === " ") && event.target.closest?.("[data-see-more-toggle]")) event.stopPropagation();
  }, true);
  root.fonts?.ready?.then(() => {
    for (const element of root.querySelectorAll("[data-see-more-ready]")) if (seen.has(element)) paintSeeMore(element);
  }).catch(() => {});
}
