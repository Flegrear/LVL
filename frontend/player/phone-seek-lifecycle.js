// Optional phone-player callbacks. Registered once at the app boundary so the
// shared player modules can cancel touch gestures without importing app.js.
let activeCallbacks = null;

// Android touch clicks leave a button focused in Chromium even though no
// keyboard interaction owns the controls. The ordinary hide timer must not
// keep the video covered indefinitely for those transport buttons. Never
// release a menu, dialog, range input, keyboard or accessibility focus.
export function releaseAndroidTransportTouchFocus(event, chrome, doc, isAndroid) {
  if (!isAndroid || event?.isTrusted !== true
    || !["touch", "pen"].includes(event.pointerType) || !(event.detail > 0)) return false;
  const button = event.target?.closest?.("button");
  if (!button || !["compat-play", "player-seek-back", "player-seek-forward", "player-mute"].includes(button.id)
    || !chrome?.contains(button) || doc?.activeElement !== button
    || typeof button.matches !== "function" || typeof button.blur !== "function") return false;
  // Fail closed on WebViews without :focus-visible or a visible focus ring.
  try { if (button.matches(":focus-visible")) return false; }
  catch { return false; }
  button.blur();
  return doc.activeElement !== button;
}

export function registerPhonePlayerLifecycle({ cancelScrub = null, onControlsHidden = null } = {}) {
  const callbacks = {
    cancelScrub: typeof cancelScrub === "function" ? cancelScrub : null,
    onControlsHidden: typeof onControlsHidden === "function" ? onControlsHidden : null,
  };
  activeCallbacks = callbacks;
  // A later registration must not be removed by an older cleanup.
  return () => { if (activeCallbacks === callbacks) activeCallbacks = null; };
}

export function cancelPhoneTimelineScrub() {
  activeCallbacks?.cancelScrub?.();
}

export function notifyPhonePlayerControlsHidden() {
  activeCallbacks?.onControlsHidden?.();
}
