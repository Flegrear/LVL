// Phone filter presentation only. Keep each existing form and every real
// input/select as the single source of truth; do not copy values or requests.
const PHONE = "(max-width: 680px) and (hover: none) and (pointer: coarse)";

export function mountCatalogFilterSheet({
  form, trigger, content, title = "Filters", kind = "catalog",
  onReset = null, managedTrigger = false,
} = {}) {
  const doc = form?.ownerDocument;
  const win = doc?.defaultView;
  if (!form || !trigger || !content || !win?.matchMedia || !doc?.body) return { dispose() {} };
  const media = win.matchMedia(PHONE);
  const dialog = doc.createElement("dialog");
  dialog.className = "catalog-filter-sheet";
  dialog.dataset.catalogFilterSheet = kind;
  dialog.id = `catalog-filter-sheet-${kind}`;
  dialog.setAttribute("aria-label", title);
  dialog.setAttribute("aria-modal", "true");
  if (media.matches) trigger.setAttribute("aria-haspopup", "dialog");
  if (!managedTrigger && media.matches) {
    trigger.setAttribute("aria-controls", dialog.id);
    trigger.setAttribute("aria-expanded", "false");
  }
  const shell = doc.createElement("div");
  shell.className = "catalog-filter-sheet__panel";
  const heading = doc.createElement("div");
  heading.className = "catalog-filter-sheet__head";
  const handle = doc.createElement("span");
  handle.className = "catalog-filter-sheet__handle";
  handle.setAttribute("aria-hidden", "true");
  const headingText = doc.createElement("strong");
  headingText.textContent = title;
  const closeButton = doc.createElement("button");
  closeButton.type = "button";
  closeButton.className = "catalog-filter-sheet__close";
  closeButton.setAttribute("aria-label", "Close filters");
  closeButton.textContent = "×";
  heading.append(handle, headingText, closeButton);
  const body = doc.createElement("div");
  body.className = "catalog-filter-sheet__body";
  const footer = doc.createElement("div");
  footer.className = "catalog-filter-sheet__footer";
  const done = doc.createElement("button");
  done.type = "button";
  done.className = "catalog-filter-sheet__done";
  done.textContent = "Done";
  if (typeof onReset === "function") {
    const reset = doc.createElement("button");
    reset.type = "button";
    reset.className = "catalog-filter-sheet__reset";
    reset.textContent = "Reset";
    reset.addEventListener("click", () => onReset());
    footer.append(reset);
  }
  footer.append(done);
  shell.append(heading, body, footer);
  dialog.append(shell);

  const originalParent = content.parentNode;
  const originalNext = content.nextSibling;
  const owner = form.closest(".anime-browser") || form;
  // Comics moves its controls into a dialog *inside* its original form.
  // Anime moves the entire form into a dialog inside its original .anime-browser.
  // In both cases native FormData, requestSubmit and delegated events survive.
  owner.append(dialog);
  let active = false;
  let disposed = false;
  let returnFocus = false;

  const restore = () => {
    if (content.parentNode !== body) return;
    if (originalNext?.parentNode === originalParent) originalParent.insertBefore(content, originalNext);
    else originalParent?.append(content);
  };
  const move = () => {
    if (media.matches && content.parentNode !== body) body.append(content);
    if (!media.matches) restore();
  };
  const close = (focus = true) => {
    if (!active) return;
    returnFocus = focus;
    if (dialog.open) dialog.close();
    // Do not rely on the asynchronous native 'close' event for cleanup:
    // route teardown may remove the dialog before that event is delivered.
    onClose();
  };
  const onClose = () => {
    if (!active) return;
    active = false;
    // The existing phone anime disclosure owns its own expanded/hidden state.
    // Close it using its original handler instead of desynchronizing its toggle.
    if (managedTrigger && trigger.isConnected && trigger.getAttribute("aria-expanded") === "true")
      trigger.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true }));
    trigger.setAttribute("aria-expanded", "false");
    if (returnFocus && trigger.isConnected && media.matches)
      trigger.focus({ preventScroll: true });
    returnFocus = false;
  };
  // A previously queued native close event must not retire a newly reopened
  // dialog. Most exits run onClose synchronously; Android Back can close it natively.
  const onNativeClose = () => { if (!dialog.open) onClose(); };
  const open = () => {
    if (disposed || !media.matches || active || !trigger.isConnected || !owner.isConnected) return;
    move();
    active = true;
    returnFocus = true;
    trigger.setAttribute("aria-expanded", "true");
    try { dialog.showModal(); }
    catch {
      active = false;
      if (managedTrigger && trigger.getAttribute("aria-expanded") === "true")
        trigger.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true }));
      trigger.setAttribute("aria-expanded", "false");
      return;
    }
    (dialog.querySelector(".android-select-trigger:not(:disabled), select:not(:disabled):not(.android-select-native), button:not(:disabled)")
      || closeButton).focus({ preventScroll: true });
  };
  const onTrigger = (event) => {
    if (!media.matches) return;
    if (managedTrigger) {
      // The existing disclosure listener runs first, and already expanded or
      // collapsed the actual form. Only provide its new modal presentation.
      if (trigger.getAttribute("aria-expanded") === "true") open();
      else if (active) close(true);
      return;
    }
    event.preventDefault();
    event.stopImmediatePropagation(); // A native <details> may not expand inline.
    if (active) close(true);
    else open();
  };
  const onBackdrop = (event) => {
    if (event.target === dialog) close(true);
  };
  const onCancel = (event) => {
    event.preventDefault();
    close(true);
  };
  const onMedia = () => {
    if (!media.matches) close(false);
    if (media.matches) {
      trigger.setAttribute("aria-haspopup", "dialog");
      if (!managedTrigger) {
        trigger.setAttribute("aria-controls", dialog.id);
        trigger.setAttribute("aria-expanded", "false");
      }
    } else {
      trigger.removeAttribute("aria-haspopup");
      if (!managedTrigger) {
        trigger.removeAttribute("aria-controls");
        trigger.removeAttribute("aria-expanded");
      }
    }
    move();
  };
  const onRoute = () => close(false);
  const onFocus = (event) => {
    // Native Android Back may have closed the dialog already, with its 'close'
    // event still queued. Let that event perform normal focus restoration.
    if (!active || !dialog.open || dialog.contains(event.target)) return;
    // A modal normally traps focus. If an external application control steals
    // it (navigation or Android host), retire without refocusing that page.
    close(false);
  };
  trigger.addEventListener("click", onTrigger, !managedTrigger);
  dialog.addEventListener("close", onNativeClose);
  dialog.addEventListener("cancel", onCancel);
  dialog.addEventListener("click", onBackdrop);
  closeButton.addEventListener("click", () => close(true));
  done.addEventListener("click", () => close(true));
  media.addEventListener?.("change", onMedia);
  win.addEventListener("popstate", onRoute);
  win.addEventListener("pagehide", onRoute);
  doc.addEventListener("focusin", onFocus, true);
  move();
  return {
    dialog, open, close,
    dispose() {
      if (disposed) return;
      close(false);
      disposed = true;
      trigger.removeEventListener("click", onTrigger, !managedTrigger);
      dialog.removeEventListener("close", onNativeClose);
      dialog.removeEventListener("cancel", onCancel);
      dialog.removeEventListener("click", onBackdrop);
      media.removeEventListener?.("change", onMedia);
      win.removeEventListener("popstate", onRoute);
      win.removeEventListener("pagehide", onRoute);
      doc.removeEventListener("focusin", onFocus, true);
      restore();
      dialog.remove();
      trigger.removeAttribute("aria-haspopup");
      if (!managedTrigger) {
        trigger.removeAttribute("aria-controls");
        trigger.removeAttribute("aria-expanded");
      }
    },
  };
}
