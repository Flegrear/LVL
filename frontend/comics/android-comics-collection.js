// Android Collection: one added-order saved grid; category labels stay device-local.
// All work actions reuse the canonical Comics Library and reader handlers.
import { buttonMarkup, confirmDialog, emptyMarkup, escapeHtml, iconButtonMarkup, refreshImages } from "../ui/ui.js";
import { registerOverlayOwner } from "../ui/overlay-host.js";
import { t } from "../ui/ui-i18n.js";
import { comicsApi } from "./comics-api.js";
import { cachedEntries, comicKey, errorMarkup, libraryCard, loadLibrary, rememberEntry, sortEntries } from "./comics-render.js";
import { WORK_ID } from "../../shared/reading/ids.js";

const STORE_KEY = "lvl-android-comics-categories-v1";
const TAB_KEY = "lvl-android-comics-category-tab-v1";
const STYLESHEET = "/frontend/comics/android-comics-collection.css";
const CATEGORY_ID = /^cat-[0-9a-f]{32}$/;
const MAX_CATEGORIES = 30;
const MAX_NAME = 40;
const HOLD_MS = 520;
const MOVE_PX = 12;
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
  style.dataset.androidComicsCollection = "true";
  doc.head?.append(style);
}

function readOrganization(win) {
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

const savedWorkId = (entry) => {
  const key = comicKey(entry?.id || entry);
  return WORK_ID.test(key) ? key : "";
};

function categoryTabs(categories, active) {
  if (!categories.length) return "";
  const buttons = [{ id: "", name: label("All") }, ...categories].map(({ id, name }, index) => {
    const selected = id === active;
    return '<button type="button" role="tab" class="ui-tab android-comics-category-tab"'
      + ' id="android-comics-category-tab-' + index + '"'
      + ' data-comics-collection-tab="' + esc(id) + '"'
      + ' aria-selected="' + String(selected) + '" aria-controls="android-comics-saved-grid"'
      + ' tabindex="' + (selected ? "0" : "-1") + '">'
      + esc(name) + "</button>";
  }).join("");
  return '<div class="android-comics-category-tabs ui-tabs" role="tablist" aria-label="'
    + esc(label("Categories")) + '">' + buttons + "</div>";
}

function savedCard(entry, ctx, selected) {
  const id = savedWorkId(entry);
  if (!id) return "";
  const title = entry?.work?.title || label("Comic");
  return '<div class="android-comics-collection-item' + (id === selected ? ' is-selected' : '')
    + '" data-comics-select-id="' + esc(id) + '" data-selected="' + String(id === selected)
    + '" role="group" aria-label="' + esc(title) + '">'
    + libraryCard(entry, ctx, { progress: true, collectionCard: true, scoreOnPoster: true }) + "</div>";
}

function actionBarMarkup() {
  const action = (name, text, icon) => iconButtonMarkup({
    icon, label: text, className: "android-comics-selection-action",
    attrs: { "data-comics-selection-action": name, title: text },
    i18n: false,
  });
  return '<div class="android-comics-selection-bar" role="toolbar" aria-label="'
    + esc(label("Collection actions")) + '">'
    + action("category", label("Add to category"), "plus")
    + action("remove", label("Remove from Collection"), "trash")
    + action("cancel", label("Cancel"), "close")
    + "</div>";
}

/**
 * The feature's existing four-tab shell owns this mount. It must return a
 * synchronous disposer and never create another route, search or Library cache.
 */
export function mountAndroidComicsCollection(holder, ctx, { isCurrent = () => true } = {}) {
  if (!holder) return () => {};
  const doc = holder.ownerDocument;
  const win = doc.defaultView;
  ensureStyle(doc);
  const controller = new AbortController();
  const organization = readOrganization(win);
  let state = { ...organization.value, readOnly: !organization.storage };
  let entries = null, message = "", request = 0, disposed = false;
  let activeCategory = "", selectedId = "", gesture = null, suppressId = "", suppressUntil = 0;
  let suppressPointerId = null;
  let actionBar = null, dialog = null, disposeDialogOwner = null, busy = false;
  try { activeCategory = win.sessionStorage?.getItem(TAB_KEY) || ""; } catch {}
  const isActive = () => !disposed && holder.isConnected && isCurrent();
  const hasWork = (id) => WORK_ID.test(id) && entries?.some((entry) => savedWorkId(entry) === id);
  const saveTab = () => { try { win.sessionStorage?.setItem(TAB_KEY, activeCategory); } catch {} };

  function cancelGesture() {
    if (gesture?.timer !== null && gesture?.timer !== undefined) win.clearTimeout(gesture.timer);
    gesture = null;
  }
  function closeDialog() {
    if (dialog?.open) dialog.close();
    disposeDialogOwner?.();
    disposeDialogOwner = null;
    dialog?.remove();
    dialog = null;
  }
  function syncSelection() {
    const valid = selectedId && hasWork(selectedId);
    if (selectedId && !valid) selectedId = "";
    doc.documentElement.classList.toggle("android-comics-selection-active", Boolean(selectedId));
    holder.querySelectorAll("[data-comics-select-id]").forEach((node) => {
      const selected = node.dataset.comicsSelectId === selectedId;
      node.classList.toggle("is-selected", selected);
      node.dataset.selected = String(selected);
      const hit = node.querySelector(".ui-card__hit");
      if (hit) {
        if (selectedId) hit.setAttribute("aria-pressed", String(selected));
        else hit.removeAttribute("aria-pressed");
      }
    });
    if (selectedId) {
      if (!actionBar) {
        actionBar = doc.createElement("div");
        actionBar.innerHTML = actionBarMarkup();
        actionBar = actionBar.firstElementChild;
        doc.body.append(actionBar);
        actionBar.addEventListener("click", (event) => {
          if (!isActive()) return;
          const target = event.target.closest("[data-comics-selection-action]");
          if (!target) return;
          event.preventDefault();
          event.stopPropagation();
          if (target.dataset.comicsSelectionAction === "cancel") clearSelection(true);
          else if (target.dataset.comicsSelectionAction === "category") openCategoryDialog();
          else if (target.dataset.comicsSelectionAction === "remove") void removeSelected();
        }, { signal: controller.signal });
      }
    } else {
      actionBar?.remove();
      actionBar = null;
    }
  }
  function selectWork(id, focusAction = false) {
    if (!isActive() || !hasWork(id)) return;
    selectedId = id;
    syncSelection();
    if (focusAction) actionBar?.querySelector('[data-comics-selection-action="category"]')?.focus({ preventScroll: true });
  }
  function clearSelection(restoreFocus = false) {
    const id = selectedId;
    selectedId = "";
    cancelGesture();
    suppressId = "";
    suppressPointerId = null;
    suppressUntil = 0;
    closeDialog();
    syncSelection();
    if (restoreFocus && id) {
      const card = [...holder.querySelectorAll("[data-comics-select-id]")]
        .find((node) => node.dataset.comicsSelectId === id);
      (card?.querySelector(".ui-card__hit")
        || holder.querySelector('[data-comics-collection-tab][aria-selected="true"]')
        || holder.querySelector(".ui-card__hit"))?.focus({ preventScroll: true });
    }
  }
  function paint(focusTab = false) {
    if (!isActive() || !entries) return;
    if (activeCategory && !state.categories.some((category) => category.id === activeCategory)) {
      activeCategory = "";
      saveTab();
    }
    const sorted = sortEntries(entries.filter((entry) => savedWorkId(entry)), "added");
    const visible = activeCategory ? sorted.filter((entry) => state.assignments[savedWorkId(entry)] === activeCategory) : sorted;
    const tabs = categoryTabs(state.categories, activeCategory);
    const notice = message || organization.error;
    const content = visible.length
      ? visible.map((entry) => savedCard(entry, ctx, selectedId)).join("")
      : emptyMarkup({
        icon: "library", title: sorted.length ? "No comics in this category" : "No comics yet",
        action: sorted.length ? "" : '<button type="button" class="ui-btn ui-btn--primary" data-comics-action="browse">'
          + esc(label("Browse comics")) + "</button>",
      });
    const activeTabIndex = activeCategory ? state.categories.findIndex((cat) => cat.id === activeCategory) + 1 : 0;
    holder.innerHTML = tabs
      + (notice ? '<p class="android-comics-category-notice" role="status">' + esc(notice) + "</p>" : "")
      + '<div class="android-comics-collection-grid" id="android-comics-saved-grid"'
      + ' role="tabpanel"' + (tabs ? ' aria-labelledby="android-comics-category-tab-' + activeTabIndex + '"' : "")
      + ' aria-label="' + esc(activeCategory
        ? state.categories.find((category) => category.id === activeCategory)?.name || label("Collection")
        : label("All")) + '">' + content + "</div>";
    refreshImages(holder);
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
  function setAssignment(id) {
    if (!hasWork(selectedId) || (id && !state.categories.some((cat) => cat.id === id))) return false;
    const assignments = { ...state.assignments };
    if (id) assignments[selectedId] = id;
    else delete assignments[selectedId];
    return persist({ version: 1, categories: [...state.categories], assignments });
  }
  function updateDialogOptions(chosen = null) {
    if (!dialog) return;
    const select = dialog.querySelector("[data-comics-category-choice]");
    if (!select) return;
    const target = chosen === null ? select.value : chosen;
    select.innerHTML = '<option value="">' + esc(label("Uncategorized")) + "</option>"
      + state.categories.map((category) =>
        '<option value="' + esc(category.id) + '">' + esc(category.name) + "</option>").join("");
    select.value = state.categories.some((category) => category.id === target) ? target : "";
    dialog.querySelector('[data-comics-manage="rename"]').disabled = !select.value || state.readOnly;
    dialog.querySelector('[data-comics-manage="delete"]').disabled = !select.value || state.readOnly;
    dialog.querySelector('[data-comics-manage="create"]').disabled = state.readOnly || state.categories.length >= MAX_CATEGORIES;
    const apply = dialog.querySelector('[data-comics-category-apply]');
    apply.disabled = state.readOnly;
  }
  function openCategoryDialog() {
    if (!isActive() || !hasWork(selectedId) || dialog) return;
    const box = doc.createElement("dialog");
    box.className = "detail-dialog app-dialog ui-confirm-dialog android-comics-category-dialog";
    box.setAttribute("aria-label", label("Add to category"));
    box.innerHTML = '<div class="app-dialog__body">'
      + '<h2 class="app-dialog__title">' + esc(label("Add to category")) + "</h2>"
      + '<label class="settings-field"><span>' + esc(label("Category")) + '</span>'
      + '<select data-comics-category-choice aria-label="' + esc(label("Category")) + '"></select></label>'
      + '<div class="android-comics-dialog-management">'
      + '<button type="button" class="ui-btn ui-btn--secondary ui-btn--sm" data-comics-manage="create">'
      + esc(label("New category")) + "</button>"
      + '<button type="button" class="ui-btn ui-btn--secondary ui-btn--sm" data-comics-manage="rename">'
      + esc(label("Rename")) + "</button>"
      + '<button type="button" class="ui-btn ui-btn--secondary ui-btn--sm" data-comics-manage="delete">'
      + esc(label("Delete")) + "</button></div>"
      + '<form data-comics-category-edit hidden><label class="settings-field"><span data-comics-edit-label></span>'
      + '<input name="name" type="text" maxlength="' + MAX_NAME + '" autocomplete="off" required /></label>'
      + '<div class="app-dialog__actions">'
      + buttonMarkup({ label: "Cancel", variant: "ghost", attrs: { "data-comics-edit-cancel": "" } })
      + buttonMarkup({ label: "Save", variant: "primary", type: "submit" })
      + "</div></form>"
      + '<p class="android-comics-category-dialog-notice" role="status" aria-live="polite"></p>'
      + '<div class="app-dialog__actions">'
      + buttonMarkup({ label: "Cancel", variant: "ghost", attrs: { "data-comics-dialog-cancel": "" } })
      + buttonMarkup({ label: "Apply", variant: "primary", attrs: { "data-comics-category-apply": "" } })
      + "</div></div>";
    let mode = "", deleteConfirm = "";
    dialog = box;
    const showNotice = (text) => { box.querySelector(".android-comics-category-dialog-notice").textContent = text || ""; };
    const editing = box.querySelector("[data-comics-category-edit]");
    const input = editing.querySelector('input[name="name"]');
    const choice = box.querySelector("[data-comics-category-choice]");
    const stopEditing = () => {
      mode = "";
      editing.hidden = true;
      deleteConfirm = "";
      showNotice("");
    };
    const startEditing = (next) => {
      mode = next;
      deleteConfirm = "";
      editing.hidden = false;
      input.value = next === "rename"
        ? state.categories.find((cat) => cat.id === choice.value)?.name || "" : "";
      editing.querySelector("[data-comics-edit-label]").textContent =
        label(next === "rename" ? "Rename category" : "New category");
      showNotice("");
      input.focus();
      input.select();
    };
    choice.addEventListener("change", () => { deleteConfirm = ""; showNotice(""); updateDialogOptions(); },
      { signal: controller.signal });
    box.addEventListener("submit", (event) => {
      if (event.target !== editing) return;
      event.preventDefault();
      if (!isActive() || state.readOnly) return;
      const name = cleanName(input.value);
      const target = mode === "rename" ? choice.value : "";
      if (!name || state.categories.some((cat) => sameName(cat.name, name) && cat.id !== target)) {
        input.setCustomValidity(label("Choose a unique category name."));
        input.reportValidity();
        input.addEventListener("input", () => input.setCustomValidity(""), { once: true });
        return;
      }
      if (mode === "create") {
        if (state.categories.length >= MAX_CATEGORIES) return;
        const id = freshCategoryId(win);
        if (!id) { showNotice(label("Couldn't create a category on this device.")); return; }
        if (persist({ version: 1, categories: [...state.categories, { id, name }],
          assignments: { ...state.assignments } })) {
          updateDialogOptions(id);
          stopEditing();
        } else showNotice(message);
      } else if (mode === "rename" && state.categories.some((cat) => cat.id === target)) {
        if (persist({ version: 1,
          categories: state.categories.map((cat) => cat.id === target ? { ...cat, name } : cat),
          assignments: { ...state.assignments } })) {
          updateDialogOptions(target);
          stopEditing();
        } else showNotice(message);
      }
    }, { signal: controller.signal });
    box.addEventListener("click", (event) => {
      const node = event.target.closest("[data-comics-manage], [data-comics-dialog-cancel],"
        + " [data-comics-edit-cancel], [data-comics-category-apply]");
      if (!node) {
        if (event.target === box) box.close();
        return;
      }
      event.preventDefault();
      if (node.hasAttribute("data-comics-dialog-cancel")) { box.close(); return; }
      if (node.hasAttribute("data-comics-edit-cancel")) { stopEditing(); return; }
      if (node.hasAttribute("data-comics-category-apply")) {
        if (setAssignment(choice.value)) {
          box.close();
          clearSelection(true);
        } else showNotice(message || label("Couldn't save categories on this device."));
        return;
      }
      const action = node.dataset.comicsManage;
      if (action === "create") { startEditing("create"); return; }
      if (action === "rename" && choice.value) { startEditing("rename"); return; }
      if (action === "delete" && choice.value) {
        if (deleteConfirm !== choice.value) {
          deleteConfirm = choice.value;
          showNotice(label("Deleting a category moves its comics to Uncategorized.")
            + " " + label("Press Delete again to confirm."));
          return;
        }
        const id = choice.value;
        const assignments = { ...state.assignments };
        for (const [work, category] of Object.entries(assignments))
          if (category === id) delete assignments[work];
        if (persist({ version: 1,
          categories: state.categories.filter((cat) => cat.id !== id), assignments })) {
          updateDialogOptions("");
          stopEditing();
        } else showNotice(message);
      }
    }, { signal: controller.signal });
    box.addEventListener("close", () => {
      disposeDialogOwner?.();
      disposeDialogOwner = null;
      box.remove();
      if (dialog === box) dialog = null;
      if (isActive()) actionBar?.querySelector('[data-comics-selection-action="category"]')?.focus({ preventScroll: true });
    }, { once: true });
    doc.body.append(box);
    updateDialogOptions(state.assignments[selectedId] || "");
    box.showModal();
    disposeDialogOwner = registerOverlayOwner(box, { kind: "modal", dismiss: () => { box.close(); return true; } });
    choice.focus();
  }
  async function removeSelected() {
    const id = selectedId;
    if (busy || !isActive() || !hasWork(id)) return;
    busy = true;
    actionBar?.querySelectorAll("button").forEach((b) => { b.disabled = true; });
    try {
      const entry = entries.find((item) => savedWorkId(item) === id);
      const confirmed = await confirmDialog({
        title: label("Remove from Collection"),
        text: label("Remove") + " " + String(entry?.work?.title || label("Comic"))
          + " from your Comics Library? Local files are kept.",
        confirmLabel: label("Remove"),
        cancelLabel: label("Cancel"),
      });
      if (!confirmed || !isActive() || selectedId !== id) return;
      const response = await comicsApi.remove(id);
      if (response?.removed !== true) throw Error(label("The comic was not removed."));
      // A confirmed removal belongs to the shared cache even if this view
      // retired during the DELETE. Only the UI updates need its live owner.
      rememberEntry(id, null);
      if (!isActive() || selectedId !== id) return;
      // The server changes only Comics Library membership, never the on-disk CBZ
      // or an extension cache. Reload the existing cache; keep local assignments
      // for a work that may be re-added later.
      entries = entries.filter((item) => savedWorkId(item) !== id);
      clearSelection();
      paint();
      try {
        await loadLibrary({ force: true });
        if (isActive()) { entries = cachedEntries(); paint(); }
      } catch {
        if (isActive()) { message = label("Couldn't refresh comics yet."); paint(); }
      }
      ctx.refreshLibrary?.();
    } catch (error) {
      if (isActive()) { message = String(error?.message || label("Couldn't remove comic.")); paint(); }
    } finally {
      busy = false;
      actionBar?.querySelectorAll("button").forEach((b) => { b.disabled = false; });
    }
  }

  holder.addEventListener("click", (event) => {
    if (!isActive()) return;
    const tab = event.target.closest("[data-comics-collection-tab]");
    if (tab) {
      event.preventDefault();
      activeCategory = tab.dataset.comicsCollectionTab;
      saveTab();
      clearSelection();
      paint(true);
      return;
    }
  }, { signal: controller.signal });

  // Capture clicks only while selected or to eat the synthetic click after a
  // completed long press. Normal card taps still reach Comics' one delegated
  // title/reader handler on document.
  holder.addEventListener("click", (event) => {
    if (!isActive()) return;
    const card = event.target.closest("[data-comics-select-id]");
    if (!card) return;
    const id = card.dataset.comicsSelectId;
    if (selectedId || (suppressId === id && Date.now() < suppressUntil)) {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (selectedId && id !== selectedId) selectWork(id);
      suppressId = "";
    }
  }, { capture: true, signal: controller.signal });

  holder.addEventListener("pointerdown", (event) => {
    cancelGesture();
    if (!isActive() || selectedId || event.pointerType !== "touch" || event.button !== 0 || !event.isPrimary) return;
    const card = event.target.closest("[data-comics-select-id]");
    const id = card?.dataset.comicsSelectId;
    if (!hasWork(id)) return;
    const pointerId = event.pointerId, x = event.clientX, y = event.clientY;
    const held = { pointerId, x, y, timer: null };
    gesture = held;
    held.timer = win.setTimeout(() => {
      if (gesture !== held || !isActive()) return;
      gesture = null;
      if (!hasWork(id)) return;
      suppressId = id;
      // The finger may stay down well past the hold threshold. The click
      // suppression window begins on release, not when the timer first fires.
      suppressPointerId = pointerId;
      suppressUntil = Number.POSITIVE_INFINITY;
      selectWork(id);
    }, HOLD_MS);
    // No preventDefault, capturePointer, touch-action override or global move loop:
    // native scrolling is free to cancel this gesture.
  }, { signal: controller.signal });
  // The pointer can leave the card/holder before release; document-level
  // listeners are scoped to this mount and removed by its AbortController.
  doc.addEventListener("pointermove", (event) => {
    if (gesture && event.pointerId === gesture.pointerId
      && Math.hypot(event.clientX - gesture.x, event.clientY - gesture.y) > MOVE_PX) cancelGesture();
  }, { passive: true, signal: controller.signal });
  for (const name of ["pointerup", "pointercancel", "lostpointercapture"])
    doc.addEventListener(name, (event) => {
      if (gesture?.pointerId === event.pointerId) cancelGesture();
      if (suppressPointerId === event.pointerId) {
        suppressUntil = Date.now() + 1000;
        suppressPointerId = null;
      }
    }, { capture: true, signal: controller.signal });
  win.addEventListener("scroll", cancelGesture, { passive: true, capture: true, signal: controller.signal });
  holder.addEventListener("contextmenu", (event) => {
    if (!isActive()) return;
    const card = event.target.closest("[data-comics-select-id]");
    if (!card || !hasWork(card.dataset.comicsSelectId)) return;
    event.preventDefault();
    event.stopPropagation();
    // Android may dispatch contextmenu before or after the touch hold timer.
    // Preserve release-based click suppression even when the finger stays down
    // longer than the context-menu timeout; do not replace Infinity with 1s.
    const pendingTouchId = gesture?.pointerId ?? null;
    cancelGesture();
    selectWork(card.dataset.comicsSelectId, event.pointerType !== "touch");
    suppressId = card.dataset.comicsSelectId;
    if (pendingTouchId !== null) {
      suppressPointerId = pendingTouchId;
      suppressUntil = Number.POSITIVE_INFINITY;
    } else if (suppressPointerId === null) {
      suppressUntil = Date.now() + 1000;
    }
  }, { signal: controller.signal });
  holder.addEventListener("keydown", (event) => {
    if (!isActive() || dialog?.open) return;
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
    if (event.key === "Escape" && selectedId) {
      event.preventDefault(); event.stopPropagation();
      clearSelection(true);
      return;
    }
    if (event.key !== "ContextMenu" && !(event.key === "F10" && event.shiftKey)) return;
    const card = event.target.closest("[data-comics-select-id]");
    if (!card || !hasWork(card.dataset.comicsSelectId)) return;
    event.preventDefault(); event.stopPropagation();
    selectWork(card.dataset.comicsSelectId, true);
  }, { signal: controller.signal });

  const reload = async () => {
    const token = ++request;
    cancelGesture();
    clearSelection();
    holder.innerHTML = '<p class="android-comics-collection-loading" role="status">' + esc(label("Loading…")) + "</p>";
    try {
      await loadLibrary({ force: true });
      if (token !== request || !isActive()) return;
      entries = cachedEntries();
      paint();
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
    cancelGesture();
    clearSelection();
    controller.abort();
    doc.documentElement.classList.remove("android-comics-selection-active");
    actionBar?.remove();
    actionBar = null;
    closeDialog();
    holder.replaceChildren();
  };
}
