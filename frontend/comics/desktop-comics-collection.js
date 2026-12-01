// Desktop Collection: one added-order saved grid; category labels stay device-local.
// All work actions reuse the canonical Comics Library and reader handlers.
import { buttonMarkup, confirmDialog, emptyMarkup, escapeHtml, refreshImages } from "../ui/ui.js";
import { closePopupMenu, contextMenuPosition, isNativeTextMenuTarget, openMenuState, openPopupMenu, wirePopupMenu } from "../ui/popup-menu.js";
import { t } from "../ui/ui-i18n.js";
import { comicsApi } from "./comics-api.js";
import { cachedEntries, comicKey, errorMarkup, libraryCard, loadLibrary, rememberEntry, sortEntries } from "./comics-render.js";
import { WORK_ID } from "../../shared/reading/ids.js";
import { unitKey } from "../../shared/reading/units.js";
import { flattenIndex, mergeSourceChapters } from "./comics-chapters.js";
import { sourceLanguages } from "./comics-sources.js";

const STORE_KEY = "lvl-desktop-comics-categories-v1";
const TAB_KEY = "lvl-desktop-comics-category-tab-v1";
const STYLESHEET = "/frontend/comics/desktop-comics-collection.css";
const CATEGORY_ID = /^cat-[0-9a-f]{32}$/;
const MAX_CATEGORIES = 30;
const MAX_NAME = 40;
const emptyState = () => ({ version: 1, categories: [], assignments: {} });
const label = (key, params) => t(key, params);
const esc = (value) => escapeHtml(String(value ?? ""));
const cleanName = (value) => String(value ?? "").trim().replace(/\s+/g, " ").slice(0, MAX_NAME);
const sameName = (a, b) => a.toLocaleLowerCase() === b.toLocaleLowerCase();

function ensureStyle(doc) {
  if (doc.querySelector('link[rel="stylesheet"][href="' + STYLESHEET + '"]')) return;
  const style = doc.createElement("link");
  style.rel = "stylesheet";
  style.href = STYLESHEET;
  style.dataset.desktopComicsCollection = "true";
  doc.head?.append(style);
}

export function readOrganization(win) {
  let storage;
  try {
    storage = win?.localStorage;
    if (!storage) throw Error("Local storage is unavailable");
    const raw = storage.getItem(STORE_KEY);
    if (!raw) return { storage, value: emptyState(), error: "" };
    if (raw.length > 100_000) throw Error("Category data is too large");
    const parsed = JSON.parse(raw);
    if (parsed?.version !== 1 || !Array.isArray(parsed.categories)
      || !parsed.assignments || typeof parsed.assignments !== "object" || Array.isArray(parsed.assignments))
      throw Error("Category data has an unknown format");
    const categories = [];
    const names = new Set(), ids = new Set();
    for (const item of parsed.categories) {
      const name = cleanName(item?.name);
      const id = String(item?.id || "");
      if (!CATEGORY_ID.test(id) || !name || ids.has(id) || names.has(name.toLocaleLowerCase()))
        throw Error("Category data contains invalid or duplicate categories");
      ids.add(id); names.add(name.toLocaleLowerCase());
      categories.push({ id, name });
    }
    if (categories.length > MAX_CATEGORIES) throw Error("Too many stored categories");
    const assignments = {};
    for (const [workId, id] of Object.entries(parsed.assignments))
      if (WORK_ID.test(workId) && ids.has(id)) assignments[workId] = id;
    // The v1 record is kept verbatim at rest. Removed/offline works retain their
    // valid assignments; no category metadata is uploaded or placed on entries.
    return { storage, value: { version: 1, categories, assignments }, error: "" };
  } catch {
    return { storage: null, value: emptyState(), error: label("Categories can't be changed on this device.") };
  }
}

function freshCategoryId(win) {
  if (!win?.crypto?.getRandomValues) return "";
  const bytes = new Uint8Array(16);
  win.crypto.getRandomValues(bytes);
  return "cat-" + [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

// Pure organization updates: no Library mutation, and never assign an
// arbitrary work identifier or an unknown category.
export function assignCollectionCategory(state, workIds, categoryId) {
  if (categoryId && !state.categories.some((category) => category.id === categoryId)) return null;
  if (!workIds.length || workIds.some((work) => !WORK_ID.test(work))) return null;
  const assignments = { ...state.assignments };
  for (const work of workIds) {
    if (categoryId) assignments[work] = categoryId;
    else delete assignments[work];
  }
  return { version: 1, categories: [...state.categories], assignments };
}

export function deleteCollectionCategory(state, categoryId) {
  if (!state.categories.some((category) => category.id === categoryId)) return null;
  return { version: 1, categories: state.categories.filter((category) => category.id !== categoryId),
    assignments: Object.fromEntries(Object.entries(state.assignments).filter(([, id]) => id !== categoryId)) };
}

export function createCollectionCategory(state, id, name, workIds = []) {
  name = cleanName(name);
  if (!CATEGORY_ID.test(id) || !name || state.categories.length >= MAX_CATEGORIES
    || state.categories.some(cat => cat.id === id || sameName(cat.name, name))) return null;
  const next = { version: 1, categories: [...state.categories, { id, name }], assignments: { ...state.assignments } };
  return workIds.length ? assignCollectionCategory(next, workIds, id) : next;
}

const savedWorkId = (entry) => {
  const key = comicKey(entry?.id || entry);
  return WORK_ID.test(key) ? key : "";
};

export function entriesInCollectionCategory(entries, organization, categoryId = "") {
  return entries.filter(entry => {
    const id = savedWorkId(entry);
    return id && (organization.assignments[id] || "") === categoryId;
  });
}

// Keep the side menu beside its parent, preferring the right edge and
// flipping left near the viewport boundary. Narrow screens may overlap.
export function categorySubmenuPosition(parent, trigger, width, height, viewportWidth, viewportHeight) {
  const margin = 8;
  const right = viewportWidth - margin - parent.right;
  const left = parent.left - margin;
  const opensLeft = right < width && left > right;
  return {
    left: Math.max(margin, Math.min(opensLeft ? parent.left - width : parent.right, viewportWidth - width - margin)),
    top: Math.max(margin, Math.min(trigger.top, viewportHeight - height - margin)),
    opensLeft,
  };
}

function categoryTabs(categories, active) {
  if (!categories.length) return "";
  const buttons = [{ id: "", name: label("Main") }, ...categories].map(({ id, name }, index) => {
    const selected = id === active;
    return '<button type="button" role="tab" class="ui-tab desktop-comics-category-tab"'
      + ' id="desktop-comics-category-tab-' + index + '"'
      + ' data-comics-collection-tab="' + esc(id) + '"'
      + ' aria-selected="' + String(selected) + '" aria-controls="desktop-comics-saved-grid"'
      + ' tabindex="' + (selected ? "0" : "-1") + '">'
      + esc(name) + "</button>";
  }).join("");
  return '<div class="desktop-comics-category-tabs ui-tabs" role="tablist" aria-label="'
    + esc(label("Categories")) + '">' + buttons + "</div>";
}

// The old Library readChapters value is the highest chapter number, not the
// number of chapters read. Count distinct marked numbered chapters instead.
// Unknown catalog totals stay unknown rather than displaying a false zero.
export function unreadNumberedChapters(total, summary) {
  if (total === null || total === undefined || total === "") return null;
  const count = Number(total);
  if (!Number.isSafeInteger(count) || count <= 0 || !Array.isArray(summary?.readChapters)) return null;
  const read = new Set(summary.readChapters
    .filter(value => typeof value === "number" || (typeof value === "string" && /^\d+(?:\.0+)?$/.test(value)))
    .map(Number).filter(value => Number.isSafeInteger(value) && value >= 1 && value <= count));
  return count - read.size;
}

// For works without an AniList total, count actual chapter rows from the
// same index + chosen-source union that the title page presents. Respect
// volume-specific chapters and exact read/unread marks; do not count mirrors
// or assume skipped chapters were finished.
export function unreadListedChapters(index, availability, summary) {
  if (!Array.isArray(summary?.readChapters)) return null;
  const rows = new Map();
  for (const row of mergeSourceChapters(flattenIndex(index), availability?.chapters || [])) {
    if (row.chapter === null || row.chapter === undefined || row.chapter === "") continue;
    const key = unitKey(row);
    if (key) rows.set(key, row);
  }
  if (!rows.size) return null;
  const chapterCounts = new Map();
  for (const row of rows.values()) {
    const chapter = String(row.chapter);
    chapterCounts.set(chapter, (chapterCounts.get(chapter) || 0) + 1);
  }
  const exact = Array.isArray(summary.unitStates);
  const states = new Map((summary.unitStates || []).map(row => [row.id, row.read === true]));
  const read = new Set(summary.readChapters.map(String));
  const volumesRead = new Set((summary.readVolumes || []).map(String));
  let unread = 0;
  for (const row of rows.values()) {
    const chapter = String(row.chapter), volume = String(row.volume ?? "");
    const ambiguous = chapterCounts.get(chapter) > 1;
    const units = (availability?.units || []).filter(unit => String(unit.chapter) === chapter);
    const matching = units.filter(unit => String(unit.volume ?? "") === volume);
    const candidates = matching.length ? matching : ambiguous ? [] : units;
    const finished = exact && candidates.length ? candidates.some(unit => states.get(unit.id) === true)
      : !ambiguous && (read.has(chapter) || Boolean(volume && volumesRead.has(volume)));
    if (!finished) unread++;
  }
  return unread;
}

function savedCard(entry, ctx, selected) {
  const id = savedWorkId(entry);
  if (!id) return "";
  const title = entry?.work?.title || label("Comic");
  return '<div class="desktop-comics-collection-item' + (selected.has(id) ? ' is-selected' : '')
    + '" data-comics-select-id="' + esc(id) + '" data-selected="' + String(selected.has(id))
    + '" role="group" aria-label="' + esc(title) + '">'
    + '<span class="desktop-comics-unread" id="desktop-comics-unread-' + esc(id) + '" hidden></span>'
    + libraryCard(entry, ctx, { progress: true, collectionCard: true }) + "</div>";
}

function actionBarMarkup() {
  const action = (name, text) => buttonMarkup({
    label: text, variant: "secondary", size: "sm",
    attrs: { "data-comics-selection-action": name },
  });
  return '<div class="desktop-comics-selection-bar" hidden role="group" aria-label="'
    + esc(label("Collection actions")) + '">'
    + action("select", "Select")
    + action("all", "Select all")
    + action("category", "Categories")
    + action("remove", "Remove from Collection")
    + action("cancel", "Cancel")
    + '<span data-comics-selected-count role="status"></span></div>';
}

/**
 * The feature's existing four-tab shell owns this mount. It must return a
 * synchronous disposer and never create another route, search or Library cache.
 */
export function mountDesktopComicsCollection(holder, ctx, { isCurrent = () => true } = {}) {
  if (!holder) return () => {};
  const doc = holder.ownerDocument;
  const win = doc.defaultView;
  ensureStyle(doc);
  const controller = new AbortController();
  const organization = readOrganization(win);
  let state = { ...organization.value, readOnly: !organization.storage };
  let entries = null, message = "", request = 0, disposed = false;
  let activeCategory = "", selecting = false;
  const selectedIds = new Set();
  let busy = false;
  let contextMenu = null;
  let unreadGeneration = 0;
  const unreadByWork = new Map();
  try { activeCategory = win.sessionStorage?.getItem(TAB_KEY) || ""; } catch {}
  const isActive = () => !disposed && holder.isConnected && isCurrent();
  const hasWork = (id) => WORK_ID.test(id) && entries?.some((entry) => savedWorkId(entry) === id);
  const saveTab = () => { try { win.sessionStorage?.setItem(TAB_KEY, activeCategory); } catch {} };

  function closeCollectionMenu({ restoreFocus = false } = {}) {
    if (openMenuState?.menu === contextMenu) closePopupMenu({ restoreFocus });
    contextMenu?.remove();
    contextMenu = null;
  }
  function paintUnreadBadges(id = "") {
    const cards = id ? holder.querySelectorAll('[data-comics-select-id="' + id + '"]')
      : holder.querySelectorAll("[data-comics-select-id]");
    cards.forEach(card => {
      const result = unreadByWork.get(card.dataset.comicsSelectId);
      const count = result?.count;
      const badge = card.querySelector(".desktop-comics-unread");
      const hit = card.querySelector(".ui-card__hit");
      if (!badge) return;
      badge.hidden = !result;
      badge.textContent = badge.hidden ? "" : Number.isSafeInteger(count) ? String(count) : "–";
      if (badge.hidden) hit?.removeAttribute("aria-describedby");
      else {
        const description = Number.isSafeInteger(count)
          ? label(result.listed ? "{count} unread listed chapters" : "{count} unread chapters", { count })
          : label("Unread chapter count unavailable");
        badge.setAttribute("aria-label", description);
        badge.title = description;
        hit?.setAttribute("aria-describedby", badge.id);
      }
    });
  }
  async function refreshUnreadBadges() {
    const generation = ++unreadGeneration;
    unreadByWork.clear();
    paintUnreadBadges();
    // Known totals use the cheap read-summary route. Unknown totals fall
    // back to the ordinary chapter index and chosen sources, two at a time.
    const pending = (entries || []).filter(entry => savedWorkId(entry));
    let next = 0;
    const current = () => isActive() && generation === unreadGeneration && !controller.signal.aborted;
    const worker = async () => {
      while (current() && next < pending.length) {
        const entry = pending[next++], id = savedWorkId(entry);
        try {
          const summary = await comicsApi.read(id, { signal: controller.signal });
          if (!current()) return;
          if (!hasWork(id)) continue;
          let count = unreadNumberedChapters(entry.work?.chapters, summary);
          let listed = false;
          if (count === null) {
            const signal = controller.signal;
            const langs = sourceLanguages(ctx.preferences?.() || {}, entry.work || {});
            const [index, availability] = await Promise.all([
              comicsApi.units(id, { signal }).catch(() => null),
              comicsApi.availability(id, langs, { signal }).catch(() => null),
            ]);
            if (!current()) return;
            if (!hasWork(id)) continue;
            count = unreadListedChapters(index, availability, summary);
            listed = true;
          }
          unreadByWork.set(id, { count, listed });
          paintUnreadBadges(id);
        } catch {
          if (current() && hasWork(id)) {
            unreadByWork.set(id, { count: null });
            paintUnreadBadges(id);
          }
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(2, pending.length) }, worker));
  }

  function syncSelection() {
    for (const id of selectedIds) if (!hasWork(id)) selectedIds.delete(id);
    holder.classList.toggle("is-selecting", selecting);
    holder.querySelectorAll("[data-comics-select-id]").forEach((node) => {
      const selected = selectedIds.has(node.dataset.comicsSelectId);
      node.classList.toggle("is-selected", selected);
      node.dataset.selected = String(selected);
      const hit = node.querySelector(".ui-card__hit");
      if (hit) {
        if (selecting) hit.setAttribute("aria-pressed", String(selected));
        else hit.removeAttribute("aria-pressed");
      }
    });
    const bar = holder.querySelector(".desktop-comics-selection-bar");
    if (!bar) return;
    bar.hidden = !selecting;
    for (const action of ["all", "category", "remove", "cancel"]) {
      const button = bar.querySelector('[data-comics-selection-action="' + action + '"]');
      button.hidden = !selecting;
      button.disabled = busy || (["category", "remove"].includes(action) && !selectedIds.size);
    }
    bar.querySelector('[data-comics-selection-action="select"]').hidden = selecting;
    bar.querySelector("[data-comics-selected-count]").textContent = selecting ? selectedIds.size + " " + label("selected") : "";
  }
  function selectWork(id, focusAction = false) {
    if (busy || !isActive() || !hasWork(id)) return;
    selecting = true;
    if (selectedIds.has(id)) selectedIds.delete(id); else selectedIds.add(id);
    syncSelection();
    if (focusAction) holder.querySelector('[data-comics-selection-action="category"]')?.focus({ preventScroll: true });
  }
  function clearSelection(restoreFocus = false) {
    const id = selectedIds.values().next().value;
    selectedIds.clear();
    selecting = false;
    syncSelection();
    if (restoreFocus) {
      const card = [...holder.querySelectorAll("[data-comics-select-id]")]
        .find((node) => node.dataset.comicsSelectId === id);
      (card?.querySelector(".ui-card__hit")
        || holder.querySelector('[data-comics-collection-tab][aria-selected="true"]')
        || holder)?.focus({ preventScroll: true });
    }
  }
  function paint(focusTab = false) {
    if (!isActive() || !entries) return;
    closeCollectionMenu();
    if (activeCategory && !state.categories.some((category) => category.id === activeCategory)) {
      activeCategory = "";
      saveTab();
    }
    const sorted = sortEntries(entries.filter((entry) => savedWorkId(entry)), "added");
    const visible = entriesInCollectionCategory(sorted, state, activeCategory);
    const tabs = categoryTabs(state.categories, activeCategory);
    const notice = message || organization.error;
    const content = visible.length
      ? visible.map((entry) => savedCard(entry, ctx, selectedIds)).join("")
      : emptyMarkup({
        icon: "library", title: sorted.length ? "No comics in this category" : "No comics yet",
        action: sorted.length ? "" : '<button type="button" class="ui-btn ui-btn--primary" data-comics-action="browse">'
          + esc(label("Browse comics")) + "</button>",
      });
    const activeTabIndex = activeCategory ? state.categories.findIndex((cat) => cat.id === activeCategory) + 1 : 0;
    holder.innerHTML = tabs + actionBarMarkup()
      + (notice ? '<p class="desktop-comics-category-notice" role="status">' + esc(notice) + "</p>" : "")
      + '<div class="desktop-comics-collection-grid" id="desktop-comics-saved-grid"'
      + ' role="tabpanel"' + (tabs ? ' aria-labelledby="desktop-comics-category-tab-' + activeTabIndex + '"' : "")
      + ' aria-label="' + esc(activeCategory
        ? state.categories.find((category) => category.id === activeCategory)?.name || label("Collection")
        : label("Main")) + '">' + content + "</div>";
    refreshImages(holder);
    paintUnreadBadges();
    syncSelection();
    if (focusTab) {
      const tab = [...holder.querySelectorAll("[data-comics-collection-tab]")]
        .find((node) => node.dataset.comicsCollectionTab === activeCategory);
      tab?.focus({ preventScroll: true });
    }
  }
  function persist(value) {
    if (!organization.storage || state.readOnly) return false;
    try {
      organization.storage.setItem(STORE_KEY, JSON.stringify(value));
      state = { ...value, readOnly: false };
      message = "";
      paint();
      return true;
    } catch {
      message = label("Couldn't save categories on this device.");
      paint();
      return false;
    }
  }
  async function removeSelected() {
    const ids = [...selectedIds].filter(hasWork);
    if (busy || !isActive() || !ids.length) return;
    busy = true;
    syncSelection();
    const failures = [];
    try {
      const confirmed = await confirmDialog({
        title: label("Remove from Collection"),
        text: label("Remove") + " " + ids.length + " " + label("comics from your Comics Library? Local files are kept."),
        confirmLabel: label("Remove"),
        cancelLabel: label("Cancel"),
      });
      if (!confirmed || !isActive()) return;
      for (const id of ids) {
        if (!isActive()) break;
        try {
          const response = await comicsApi.remove(id);
          if (response?.removed !== true) throw Error(label("The comic was not removed."));
          rememberEntry(id, null);
          selectedIds.delete(id);
          entries = entries.filter((item) => savedWorkId(item) !== id);
        } catch (error) { failures.push(id + ": " + String(error?.message || label("Couldn't remove comic."))); }
      }
      if (isActive()) {
        message = failures.join("; ");
        if (!selectedIds.size) clearSelection();
        paint();
        try {
          await loadLibrary({ force: true });
          if (isActive()) { entries = cachedEntries(); paint(); void refreshUnreadBadges(); }
        } catch {
          if (isActive()) { message += " " + label("Couldn't refresh comics yet."); paint(); }
        }
      }
      ctx.refreshLibrary?.();
    } catch (error) {
      if (isActive()) { message = String(error?.message || label("Couldn't remove comic.")); paint(); }
    } finally {
      busy = false;
      if (isActive()) syncSelection();
    }
  }

  function openCollectionMenu(event, { keyboard = false, categories = false } = {}) {
    if (!isActive() || busy || !entries || isNativeTextMenuTarget(event)) return;
    const card = event.target.closest("[data-comics-select-id]");
    const id = card?.dataset.comicsSelectId || "";
    if (id && !hasWork(id)) return;
    const tab = event.target.closest("[data-comics-collection-tab]");
    const categoryId = tab?.dataset.comicsCollectionTab || "";
    const anchor = card?.querySelector(".ui-card__hit") || tab
      || event.target.closest("[data-comics-selection-action]") || holder;
    event.preventDefault();
    event.stopPropagation();
    closeCollectionMenu();
    const menu = doc.createElement("div");
    menu.className = "ui-menu library-context-menu desktop-comics-context-menu";
    menu.setAttribute("role", "menu");
    menu.setAttribute("aria-label", label("Collection actions"));
    menu.hidden = true;
    const group = selecting && (!id || selectedIds.has(id)) && selectedIds.size > 0;
    const targets = group ? [...selectedIds].filter(hasWork) : id ? [id] : [];
    const item = (action, text, { disabled = false, extra = false, category = "", checked = false, hint = "" } = {}) =>
      '<button type="button" class="ui-menu__item' + (extra ? ' desktop-comics-category-item' : '') + '" role="menuitem" data-comics-context-action="'
      + esc(action) + '" data-category-id="' + esc(category) + '"' + (disabled ? " disabled" : "")
      + (extra ? ' data-category-extra hidden' : '') + (action === "categories" ? ' aria-haspopup="menu" aria-expanded="false"' : '')
      + '><span>' + esc(text) + '</span>' + (hint || checked ? '<span class="ui-menu__hint">' + esc(checked ? "✓" : hint) + '</span>' : '') + '</button>';
    const categoryRows = state.categories.map(cat => item("assign", cat.name, {
      extra: true, category: cat.id, disabled: state.readOnly || !targets.length,
      checked: targets.length > 0 && targets.every(work => state.assignments[work] === cat.id),
    })).join("");
    menu.innerHTML = (id ? item("open", label("View details")) : "")
      + item("categories", label("Categories"), { disabled: state.readOnly, hint: "›" })
      + (targets.length ? '<div class="ui-menu__sep" role="separator"></div>' + item("remove", label("Remove from Collection")) : "")
      + (id ? item("select", label(selectedIds.has(id) ? "Deselect" : "Select")) : "")
      + (holder.querySelector("[data-comics-select-id]") ? item("all", label("Select all")) : "")
      + (selecting ? item("cancel", label("Cancel selection")) : "")
      + '<div class="ui-menu desktop-comics-category-submenu" role="menu" aria-label="' + esc(label("Categories")) + '" hidden>'
      + (targets.length && state.categories.length ? item("assign", label("Main"), {
        extra: true, checked: targets.every(work => !state.assignments[work]),
      }) : "")
      + categoryRows
      + (categoryId ? item("rename", label("Rename category"), { extra: true, category: categoryId })
        + item("delete", label("Delete"), { extra: true, category: categoryId }) : "")
      + item("create", "+ " + label("New category"), { extra: true, disabled: state.categories.length >= MAX_CATEGORIES })
      + '<form class="desktop-comics-category-editor" data-category-extra hidden>'
      + '<input name="name" autocomplete="off" required maxlength="' + MAX_NAME + '" aria-label="' + esc(label("New category")) + '">'
      + '<button type="submit" class="ui-btn ui-btn--secondary ui-btn--sm">' + esc(label("Save")) + '</button></form>'
      + '<p class="desktop-comics-category-menu-notice" role="status" hidden></p></div>';
    contextMenu = menu;
    const owns = () => isActive() && !busy && contextMenu === menu && openMenuState?.menu === menu;
    const trigger = menu.querySelector('[data-comics-context-action="categories"]');
    const submenu = menu.querySelector(".desktop-comics-category-submenu");
    const editor = menu.querySelector("form");
    const input = editor.querySelector("input");
    const notice = menu.querySelector('[role="status"]');
    let expanded = false, editMode = "", editId = "", confirmId = "";
    const fit = () => {
      if (!expanded) return;
      const position = categorySubmenuPosition(menu.getBoundingClientRect(), trigger.getBoundingClientRect(),
        submenu.offsetWidth, submenu.offsetHeight, win.innerWidth, win.innerHeight);
      submenu.style.left = position.left + "px";
      submenu.style.top = position.top + "px";
      const actual = submenu.getBoundingClientRect();
      submenu.style.left = (2 * position.left - actual.left) + "px";
      submenu.style.top = (2 * position.top - actual.top) + "px";
      trigger.querySelector(".ui-menu__hint").textContent = position.opensLeft ? "‹" : "›";
    };
    const showNotice = value => { notice.textContent = value; notice.hidden = !value; fit(); };
    const expand = ({ focus = false } = {}) => {
      if (!owns() || trigger.disabled) return;
      if (!expanded) {
        expanded = true;
        trigger.setAttribute("aria-expanded", "true");
        submenu.hidden = false;
        for (const node of menu.querySelectorAll("button[data-category-extra]")) node.hidden = false;
        fit();
      }
      if (focus) menu.querySelector('button[data-category-extra]:not([disabled])')?.focus({ preventScroll: true });
    };
    const collapse = () => {
      expanded = false;
      trigger.setAttribute("aria-expanded", "false");
      trigger.querySelector(".ui-menu__hint").textContent = "›";
      submenu.hidden = true;
      for (const node of submenu.querySelectorAll("button[data-category-extra]")) node.hidden = true;
      editor.hidden = true;
      editMode = ""; confirmId = "";
      showNotice("");
      trigger.focus({ preventScroll: true });
    };
    const finish = value => {
      if (!owns() || state.readOnly || !value) return;
      if (persist(value)) {
        clearSelection();
        const next = (id && holder.querySelector('[data-comics-select-id="' + id + '"] .ui-card__hit'))
          || holder.querySelector('[data-comics-collection-tab][aria-selected="true"]')
          || holder.querySelector('[data-comics-select-id] .ui-card__hit') || holder;
        next?.focus({ preventScroll: true });
      }
    };
    trigger.addEventListener("pointerenter", () => expand());
    menu.addEventListener("keydown", e => {
      if (e.target === input || editor.contains(e.target)) {
        if (e.key === "Escape") {
          e.preventDefault(); e.stopImmediatePropagation();
          editor.hidden = true; editMode = ""; trigger.focus();
        } else e.stopImmediatePropagation(); // preserve text editing and normal Tab into Save
        return;
      }
      if (e.key === "ArrowRight" && e.target === trigger) {
        e.preventDefault(); e.stopImmediatePropagation(); expand({ focus: true });
      } else if (expanded && submenu.contains(e.target) && ["ArrowLeft", "Escape"].includes(e.key)) {
        e.preventDefault(); e.stopImmediatePropagation(); collapse();
      } else if (submenu.contains(e.target) && ["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) {
        const items = [...submenu.querySelectorAll('button[data-category-extra]:not([hidden]):not([disabled])')];
        if (!items.length) return;
        const index = items.indexOf(e.target);
        const next = e.key === "Home" ? 0 : e.key === "End" ? items.length - 1
          : (index + (e.key === "ArrowDown" ? 1 : items.length - 1)) % items.length;
        e.preventDefault(); e.stopImmediatePropagation(); items[next].focus();
      } else if (expanded && !submenu.contains(e.target) && ["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) {
        const items = [...menu.querySelectorAll(':scope > button[role="menuitem"]:not([disabled])')];
        const index = items.indexOf(e.target);
        if (index < 0 || !items.length) return;
        const next = e.key === "Home" ? 0 : e.key === "End" ? items.length - 1
          : (index + (e.key === "ArrowDown" ? 1 : items.length - 1)) % items.length;
        e.preventDefault(); e.stopImmediatePropagation(); items[next].focus();
      }
    }, { capture: true });
    wirePopupMenu(menu);
    editor.addEventListener("submit", e => {
      e.preventDefault(); e.stopPropagation();
      if (!owns() || state.readOnly || !editMode) return;
      const name = cleanName(input.value);
      if (!name || state.categories.some(cat => sameName(cat.name, name) && cat.id !== editId)) {
        showNotice(label("Choose a unique category name."));
        return;
      }
      if (editMode === "rename") {
        if (!state.categories.some(cat => cat.id === editId)) return;
        finish({ version: 1, categories: state.categories.map(cat => cat.id === editId ? { ...cat, name } : cat), assignments: { ...state.assignments } });
        return;
      }
      if (state.categories.length >= MAX_CATEGORIES || targets.some(work => !hasWork(work))) return;
      const newId = freshCategoryId(win);
      if (!newId) { showNotice(label("Couldn't create a category on this device.")); return; }
      finish(createCollectionCategory(state, newId, name, targets));
    });
    menu.addEventListener("click", e => {
      const node = e.target.closest("[data-comics-context-action]");
      if (!node || node.disabled || !owns()) return;
      const action = node.dataset.comicsContextAction;
      const chosen = node.dataset.categoryId;
      e.preventDefault(); e.stopPropagation();
      if (action === "categories") { expand({ focus: e.detail === 0 }); return; }
      if (action === "assign") {
        if (!targets.length || targets.some(work => !hasWork(work))) return;
        finish(assignCollectionCategory(state, targets, chosen));
        return;
      }
      if (action === "create" || action === "rename") {
        editMode = action; editId = action === "rename" ? chosen : "";
        input.value = state.categories.find(cat => cat.id === editId)?.name || "";
        input.setAttribute("aria-label", label(action === "rename" ? "Rename category" : "New category"));
        input.placeholder = label(action === "rename" ? "Rename category" : "New category");
        editor.hidden = false; showNotice(""); input.focus(); input.select(); fit();
        return;
      }
      if (action === "delete") {
        if (confirmId !== chosen) {
          confirmId = chosen;
          showNotice(label("Deleting a category moves its comics to Main.") + " " + label("Press Delete again to confirm."));
          return;
        }
        finish(deleteCollectionCategory(state, chosen));
        return;
      }
      closeCollectionMenu({ restoreFocus: true });
      if (id && !hasWork(id)) return;
      if (action === "open") { clearSelection(); anchor.click(); }
      else if (action === "select" && id) selectWork(id);
      else if (action === "all") {
        selecting = true;
        holder.querySelectorAll("[data-comics-select-id]").forEach(node => selectedIds.add(node.dataset.comicsSelectId));
        syncSelection();
      } else if (action === "cancel") clearSelection(true);
      else if (action === "remove") {
        selectedIds.clear();
        for (const work of targets.filter(hasWork)) selectedIds.add(work);
        selecting = selectedIds.size > 0;
        syncSelection();
        if (selectedIds.size) void removeSelected();
      }
    });
    openPopupMenu(menu, { anchor, ...(contextMenuPosition(event, { anchor, keyboard }) || {}) });
    if (categories) expand({ focus: true });
  }

  holder.addEventListener("click", (event) => {
    if (!isActive()) return;
    const action = event.target.closest("[data-comics-selection-action]")?.dataset.comicsSelectionAction;
    if (action) {
      if (busy) return;
      event.preventDefault(); event.stopPropagation();
      if (action === "category") openCollectionMenu(event, { categories: true });
      else if (action === "select") { selecting = true; syncSelection(); }
      else if (action === "all") { holder.querySelectorAll("[data-comics-select-id]").forEach(n => selectedIds.add(n.dataset.comicsSelectId)); syncSelection(); }
      else if (action === "remove") void removeSelected();
      else if (action === "cancel") clearSelection(true);
      return;
    }
    const tab = event.target.closest("[data-comics-collection-tab]");
    if (tab && !busy) {
      event.preventDefault();
      activeCategory = tab.dataset.comicsCollectionTab;
      saveTab();
      clearSelection();
      paint(true);
      return;
    }
  }, { signal: controller.signal });

  // Selection is explicit via the context menu; the card itself toggles it
  // when in multi-select mode, without covering the poster with a checkbox.
  holder.addEventListener("click", (event) => {
    if (!isActive() || !selecting) return;
    const card = event.target.closest("[data-comics-select-id]");
    if (!card) return;
    event.preventDefault(); event.stopImmediatePropagation();
    selectWork(card.dataset.comicsSelectId);
  }, { capture: true, signal: controller.signal });
  holder.addEventListener("contextmenu", (event) => {
    openCollectionMenu(event);
  }, { signal: controller.signal });
  holder.addEventListener("keydown", (event) => {
    if (!isActive()) return;
    const tab = event.target.closest("[data-comics-collection-tab]");
    if (tab && ["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) {
      const tabs = [...holder.querySelectorAll("[data-comics-collection-tab]")];
      if (tabs.length) {
        event.preventDefault();
        const current = tabs.indexOf(tab);
        const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1
          : (current + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
        tabs[next]?.click();
      }
      return;
    }
    if (event.key === "Escape" && selecting && !busy) {
      event.preventDefault(); event.stopPropagation();
      clearSelection(true);
      return;
    }
    if (event.key !== "ContextMenu" && !(event.key === "F10" && event.shiftKey)) return;
    openCollectionMenu(event, { keyboard: true });
  }, { signal: controller.signal });

  const reload = async () => {
    const token = ++request;
    closeCollectionMenu();
    clearSelection();
    holder.innerHTML = '<p class="desktop-comics-collection-loading" role="status">' + esc(label("Loading…")) + "</p>";
    try {
      await loadLibrary({ force: true });
      if (token !== request || !isActive()) return;
      entries = cachedEntries();
      paint();
      void refreshUnreadBadges();
    } catch (error) {
      if (token !== request || !isActive()) return;
      entries = null;
      holder.innerHTML = errorMarkup(ctx, String(error?.message || label("Couldn't load comics")));
    }
  };
  holder.addEventListener("click", (event) => {
    if (!event.target.closest('[data-comics-action="retry"]') || !isActive()) return;
    event.preventDefault();
    event.stopPropagation();
    void reload();
  }, { signal: controller.signal });
  void reload();
  return () => {
    disposed = true;
    ++request;
    ++unreadGeneration;
    closeCollectionMenu();
    clearSelection();
    controller.abort();
    holder.replaceChildren();
  };
}
