// Android app bridge, started by phone-layout.js only inside LVL's Android app, where
// MainActivity provides window.LvlAndroid. It connects the web player to Android:
// - Back closes whatever is open (fullscreen, a dialog, a popover) before leaving the page.
// - Playback state goes to the app, which keeps the screen on while a video plays, shows
//   media controls on the lock screen and in notifications, and offers picture-in-picture.
// - The app sends play, pause and seek from those controls, and switches the page to a
//   video-only layout while it is in picture-in-picture.
// - On a phone a new video starts in fullscreen.
// - Downloads the page makes from blob or data URLs are saved to Downloads by the app,
//   because the WebView can't read those URLs once the page has revoked them.
import * as sharedOverlayHost from "../ui/overlay-host.js";
import { t } from "../ui/ui-i18n.js";
import { createPlayerVolumeRail, setPlayerVolumePercent } from "../player/browser-media.js";

const MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024;
const activeBridges = new WeakMap();
const settingsBackHandlers = new WeakMap();

export function registerAndroidSettingsBackHandler(win, handler) {
  if (typeof handler === "function") settingsBackHandlers.set(win, handler);
  else settingsBackHandlers.delete(win);
}

export function handleAndroidBack(win, doc, options) {
  // The old native shell already consumes a literal true from this callback.
  // Preserve fullscreen/dialog/menu precedence; only then ask the router.
  if (closeTopmost(doc, options)) return true;
  return settingsBackHandlers.get(win)?.() === true;
}
const PLAYBACK_EVENTS = ["play", "playing", "pause", "ended", "emptied", "loadedmetadata", "seeking", "seeked", "ratechange", "durationchange", "waiting", "volumechange", "error"];
// A phone held either way (tablets keep the page around the player).
export const AUTO_FULLSCREEN_QUERY = "(hover: none) and (pointer: coarse) and (max-width: 680px), (hover: none) and (pointer: coarse) and (max-height: 680px)";

// Reader requests are allowed only on the comic route with an actually mounted reader.
// Turning it off remains permitted after closing the reader or navigating away.
export function requestReaderImmersive(win, on) {
  const native = win?.LvlAndroid;
  const doc = win?.document;
  if (!native?.setReaderImmersive || !doc) return false;
  if (on && (win.location?.pathname !== "/comic" || !doc.querySelector?.(".reader") ||
      doc.documentElement.classList.contains("android-fullscreen") ||
      doc.documentElement.classList.contains("android-pip"))) return false;
  try { native.setReaderImmersive(Boolean(on)); return true; } catch { return false; }
}

const visible = (element) => Boolean(element && !element.hidden && element.getClientRects().length);

// Closes the topmost open thing; true when something was closed.
export function closeTopmost(doc, { registry = sharedOverlayHost } = {}) {
  if (doc.fullscreenElement) {
    doc.exitFullscreen?.().catch(() => {});
    return true;
  }
  const dialogs = [...doc.querySelectorAll("dialog[open]")];
  const modals = dialogs.filter(node => node.matches?.(":modal"));
  const registered = typeof registry?.getTopOverlayOwner === "function"
    ? registry.getTopOverlayOwner(doc) : null;
  const registeredNode = registered?.element || registered?.node;
  const registeredNativeModal = Boolean(registered && (registered.kind === "modal"
    || registered.kind === "native-dialog" || registered.kind === "dialog"
    || registeredNode?.matches?.(":modal")));
  // Native :modal top-layer order is not DOM sibling order. The shared
  // registry can order ONLY the modal elements that actually registered.
  // An unknown native modal may be above its latest registered predecessor:
  // do not synthesize Escape or close a background popup/dialog on Back.
  if (modals.length > 1) {
    const known = typeof registry?.listOverlayOwners === "function"
      ? registry.listOverlayOwners(doc).map(owner => owner?.element || owner?.node)
      : [];
    if (!registered || modals.some(modal => !known.includes(modal)))
      return true; // The modal stack owns Back even when its order is unresolved.
  }
  // Typed shared ownership has priority when installed. Never dismiss a
  // background menu behind an active native top-layer dialog; its native Back
  // fallback stays below. This path runs instead of, not in addition to,
  // dispatching a synthetic Escape.
  if (registered && !registeredNativeModal && typeof registry?.dismissTopOverlay === "function"
    && (!modals.length || registeredNode && modals.some(node => node.contains?.(registeredNode)))) {
    return registry.dismissTopOverlay(doc, { reason: "android-back" }) === true;
  }
  // A newer menu/search/notification can be above an older native dialog.
  // Deliver one real cancellable Escape to the app's LIFO overlay owner first,
  // exactly as the Back key would. It consumes the event only for the top
  // transient layer; the fallback below retains native dialog semantics.
  const target = doc.activeElement && doc.activeElement !== doc.body ? doc.activeElement : doc;
  const escape = new (doc.defaultView?.KeyboardEvent || KeyboardEvent)("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true });
  target.dispatchEvent(escape);
  if (escape.defaultPrevented) return true;
  const focusedDialog = doc.activeElement?.closest?.("dialog[open]");
  // When the typed owner is an actual native modal, its recorded opening
  // order outranks DOM sibling order. With multiple unregistered modals and
  // no focused top-layer proof, fail closed rather than dismissing behind it.
  const dialog = registeredNativeModal && dialogs.includes(registeredNode)
    ? registeredNode
    : dialogs.includes(focusedDialog) ? focusedDialog
      : dialogs.length === 1 ? dialogs[0] : null;
  if (dialogs.length && !dialog) return true; // Never leave the page behind an unresolved dialog.
  if (dialog) {
    const close = dialog.querySelector(":scope > .dialog-close, [data-close-dialog]");
    if (close) close.click();
    else dialog.close();
    return true;
  }
  const notifications = doc.getElementById("app-notifications-popover");
  if (visible(notifications)) {
    doc.getElementById("app-notifications-close")?.click();
    return true;
  }
  return false;
}

// Native has already proved that the preceding history entry is local.
// Recheck the current document route before the second JS dispatch; a
// different route means the user's newer navigation superseded this Back.
export function navigateAndroidBack(win, expectedHref) {
  if (!win?.location || win.location.href !== expectedHref ||
      typeof win.history?.back !== "function") return false;
  win.history.back();
  return true;
}

// Put all hardware gain behind the foreground Watch owner. This is separate
// from Android's media stream and does not change the user's player mute.
export function createNativePhoneVolume(win, doc, video, onChange) {
  const frame = doc.getElementById("video-frame");
  const watch = doc.getElementById("view-watch");
  if (!frame || !watch || !video || /\bLVL-Android-TV\//i.test(win.navigator?.userAgent || "")
      || doc.documentElement.classList.contains("lvl-tv")) return null;
  const root = doc.documentElement;
  const hud = createPlayerVolumeRail(win, frame, { id: "phone-volume-hud", label: t("Volume") });
  const range = doc.getElementById("player-volume");
  let key = "";
  let owner = 0;
  let serial = 0;
  let value = 100;
  let request = false;
  let failedOwner = 0;
  let level = null;
  let adjustable = false;
  let nativeMuted = false;
  let sliderTimer = null;
  let requestedStep = null;

  const open = () => !doc.hidden && watch.classList.contains("is-active")
    && !watch.classList.contains("is-floating") && !root.classList.contains("android-pip")
    && !root.classList.contains("lvl-tv") && frame.classList.contains("has-video");
  const currentKey = () => open() ? video.__lvlSourceOwner || video.currentSrc || "open-watch" : "";
  const active = () => open() && Boolean(video.currentSrc)
    && video.readyState >= 2 && video.videoWidth > 0
    && !video.paused && !video.ended && !video.error && !video.seeking;
  const local = () => {
    try {
      const source = video.currentSrc;
      return source === video.src && !!source
        && new URL(source, doc.baseURI).origin === new URL(doc.baseURI).origin;
    } catch { return false; }
  };
  const muted = () => video.muted || video.volume === 0;
  const available = () => active() && !muted() && local() && video.volume === 1
    && !!(win.AudioContext || win.webkitAudioContext) && failedOwner !== owner;
  const measured = () => {
    const silence = muted() || nativeMuted;
    const base = silence ? 0 : level ?? 0;
    const boost = base === 100 ? value : 100;
    return { base, boost, total: base === 100 ? boost : base, silence };
  };
  const paint = () => {
    if (range?.dataset?.phoneAttenuation === undefined) return;
    const { base, boost, total, silence } = measured();
    range.disabled = !open() || !adjustable || level === null || silence;
    if (range.value !== String(base)) range.value = String(base);
    range.style.setProperty("--volume-fill", `${base}%`);
    range.parentElement?.style.setProperty("--phone-boost-display", `${boost - 100}%`);
    range.setAttribute("aria-valuetext", silence ? t("Muted") : level === null ? t("Use Android volume buttons") : `${total}%`);
  };
  const stopSlider = () => {
    requestedStep = null;
    if (sliderTimer !== null) win.clearTimeout(sliderTimer);
    sliderTimer = null;
  };
  const clearBoost = () => {
    serial += 1;
    if (value !== 100 || request) {
      // Reset gain without ever raising any pre-existing media attenuation.
      void setPlayerVolumePercent(video, Math.round(video.volume * 100));
    }
    value = 100;
    request = false;
  };
  const sync = () => {
    const next = currentKey();
    if (next !== key) {
      clearBoost();
      stopSlider();
      hud.hide();
      level = null;
      adjustable = false;
      nativeMuted = false;
      key = next;
      owner = owner >= 2_000_000_000 ? 1 : owner + 1;
      failedOwner = 0;
    }
    if (!available() && (value !== 100 || request)) {
      clearBoost();
      hud.hide();
    }
    if (!open()) hud.hide();
    paint();
  };
  const snapshot = () => {
    sync();
    return { volumeWatch: Boolean(key) && owner > 0 && open(), volumeOwner: owner,
      volumeBoost: value, volumeMuted: muted(), volumeCanBoost: available() };
  };
  const show = (unavailable = false) => {
    const { base, boost, silence } = measured();
    hud.show(base, boost, { muted: silence, description: silence ? t("Muted")
      : unavailable ? `${base}% · ${t("Audio boost unavailable")}` : "" });
  };
  const command = (message) => {
    if (!message || typeof message !== "object") return false;
    sync();
    if (!message.owner || message.owner !== owner || !open()) return false;
    if (message.reset === true) {
      clearBoost();
      hud.hide();
      paint();
      onChange();
      return true;
    }
    const percent = message.mediaPercent;
    if (percent !== null && (!Number.isInteger(percent) || percent < 0 || percent > 100)) return false;
    level = percent;
    adjustable = message.adjustable === true;
    nativeMuted = message.nativeMuted === true;
    if (message.clearBoost === true || nativeMuted || (level !== 100 && (value !== 100 || request))) clearBoost();
    paint();
    if (message.dismiss === true) hud.hide();
    else if (message.show !== false && level !== null) show();
    if (message.target === null) return true;
    const target = message.target;
    if (!Number.isInteger(target) || target < 100 || target > 200 || target % 5 !== 0
        || muted() || nativeMuted || (target > 100 && (!available() || level < 100))) {
      onChange();
      return false;
    }
    const attempt = ++serial;
    const fixedOwner = owner;
    request = true;
    void setPlayerVolumePercent(video, target).then((ok) => {
      sync();
      if (attempt !== serial || fixedOwner !== owner) return;
      request = false;
      if (!ok) {
        value = 100;
        failedOwner = owner;
      } else value = target;
      paint();
      show(!ok);
      onChange();
    }, () => {
      if (attempt !== serial || fixedOwner !== owner) return;
      clearBoost();
      failedOwner = owner;
      paint();
      show(true);
      onChange();
    });
    return true;
  };
  const requestNative = (percent) => {
    try { win.LvlAndroid?.phoneMediaVolume?.(owner, percent); } catch {}
  };
  range?.addEventListener?.("input", () => {
    if (range.dataset?.phoneAttenuation === undefined || range.disabled || !adjustable || !open() || currentKey() !== key) return;
    requestedStep = Math.round(Math.max(0, Math.min(100, Number(range.value) || 0)));
    if (sliderTimer !== null) return;
    const forOwner = owner;
    sliderTimer = win.setTimeout(() => {
      sliderTimer = null;
      const step = requestedStep;
      requestedStep = null;
      if (step !== null && forOwner === owner && adjustable && open() && currentKey() === key) requestNative(step);
    }, 65);
  });
  doc.addEventListener("visibilitychange", onChange);
  win.addEventListener?.("focus", () => { onChange(); if (open() && owner > 0) requestNative(-1); });
  return { command, snapshot };
}

export function playbackSnapshot(doc) {
  const video = doc.getElementById("video");
  if (!video) return { hasVideo: false, playing: false };
  return {
    hasVideo: Boolean(video.currentSrc) && video.readyState > 0,
    playing: !video.paused && !video.ended,
    width: video.videoWidth || 0,
    height: video.videoHeight || 0,
    position: Number.isFinite(video.__lvlAbsoluteTime?.())
      ? video.__lvlAbsoluteTime() : Number.isFinite(video.currentTime) ? video.currentTime : 0,
    duration: Number.isFinite(video.__lvlDurationSeconds?.())
      ? video.__lvlDurationSeconds() : Number.isFinite(video.duration) ? video.duration : 0,
    rate: video.playbackRate || 1,
    title: (doc.getElementById("player-now-title")?.textContent || "").trim().slice(0, 200),
    // The Watch page shows a video (also while it's loading): turning the phone opens fullscreen.
    videoOpen: Boolean(doc.getElementById("view-watch")?.classList?.contains("is-active") && doc.getElementById("video-frame")?.classList?.contains("has-video")),
  };
}

export function runMediaCommand(doc, command, value) {
  const video = doc.getElementById("video");
  if (!video) return false;
  const click = (id, fallback) => { const button = doc.getElementById(id); if (button) button.click(); else fallback?.(); };
  const toggle = () => click("compat-play", () => (video.paused ? video.play().catch(() => {}) : video.pause()));
  // During a transcode seek, the old decoder can be paused while the control
  // still represents the user's latest intent (or playing during muted preroll).
  // Direct/local media and a missing control retain the native paused fallback.
  const wantsPlay = () => video.dataset?.mode && video.dataset.mode !== "transcode"
    ? !video.paused
    : (doc.getElementById("compat-play")?.classList?.contains?.("is-playing") ?? !video.paused);
  switch (command) {
    case "toggle": toggle(); return true;
    case "play": if (!wantsPlay()) toggle(); return true;
    case "pause": if (wantsPlay()) toggle(); return true;
    case "forward": {
      // The existing button owns seekPlayerBy() on the absolute movie clock.
      // Without its owner, changing decoder currentTime would seek within a
      // transcode window, not by ten seconds of the movie. Fail closed.
      const button = doc.getElementById("player-seek-forward");
      if (!button) return false;
      button.click();
      return true;
    }
    case "rewind": {
      const button = doc.getElementById("player-seek-back");
      if (!button) return false;
      button.click();
      return true;
    }
    case "seek": {
      if (!Number.isFinite(value) || value < 0 || !doc.dispatchEvent) return false;
      // The controller resolves absolute movie time through the active media
      // source (transcode offset, verified GOP, indexed seek or native MP4).
      // Decoder currentTime is a window clock and cannot accept movie seconds.
      const EventType = doc.defaultView?.CustomEvent || globalThis.CustomEvent;
      if (!EventType) return false;
      const event = new EventType("lvl:media-session-seek", { cancelable: true, detail: { seconds: value } });
      doc.dispatchEvent(event);
      return event.defaultPrevented;
    }
    default: return false;
  }
}

function blobToBase64(blob, win) {
  return new Promise((resolve, reject) => {
    const reader = new win.FileReader();
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ""));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

/** Incremental limit before allocating a Blob or invoking FileReader. */
export async function limitedResponseBlob(response, win, limit = MAX_DOWNLOAD_BYTES) {
  if (!response.ok) throw new Error("The download couldn't be read");
  const advertised = response.headers?.get?.("content-length");
  if (advertised != null && advertised !== "" && Number(advertised) > limit)
    throw new Error("The file is too large to save (50 MiB limit)");
  const reader = response.body?.getReader?.();
  if (!reader) throw new Error("This WebView can't stream downloads");
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) throw new Error("The file is too large to save (50 MiB limit)");
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel?.().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock?.();
  }
  return new win.Blob(chunks, { type: response.headers?.get?.("content-type") || "application/octet-stream" });
}

export function startAndroidBridge(win = globalThis.window) {
  if (win && activeBridges.has(win)) return activeBridges.get(win);
  const native = win?.LvlAndroid;
  const doc = win?.document;
  if (!native || !doc) return null;
  const root = doc.documentElement;
  // A passive native acknowledgement keeps CSS in sync without echoing requests.
  // E's reader owns scroll/page/chrome state; this class must never hide its content.
  const acknowledgeReaderImmersive = (on) => root.classList.toggle("android-reader-immersive", Boolean(on));

  // Playback + volume authority are sent on relevant events, not every video frame.
  let lastSent = "";
  let handsetVolume = null;
  const report = () => {
    const snapshot = playbackSnapshot(doc);
    const text = JSON.stringify(handsetVolume ? { ...snapshot, ...handsetVolume.snapshot() } : snapshot);
    if (text === lastSent) return;
    lastSent = text;
    try { native.playbackState(text); } catch {}
  };
  const video = doc.getElementById("video");
  handsetVolume = createNativePhoneVolume(win, doc, video, report);
  for (const type of PLAYBACK_EVENTS) video?.addEventListener(type, report);
  const title = doc.getElementById("player-now-title");
  if (title && win.MutationObserver) new win.MutationObserver(report).observe(title, { childList: true, characterData: true, subtree: true });

  // Fullscreen in the app is the app's own (MainActivity.setAppFullscreen): the page lays the
  // video frame over the window (html.android-fullscreen, phone.css) and the app hides the
  // system bars and turns the screen. The web Fullscreen API needs a tap at that moment, which
  // a torrent that takes a while to start no longer has.
  const setFullscreen = (on) => { try { native.setFullscreen(Boolean(on)); } catch {} };
  // On a phone a new video plays fullscreen right away, as video apps do. Once per video:
  // after the user leaves fullscreen it stays that way until another video starts or the
  // player is left.
  const tv = root.classList.contains("lvl-tv") || /\bLVL-Android-TV\//i.test(win.navigator?.userAgent || "");
  const phone = !tv && win.matchMedia?.(AUTO_FULLSCREEN_QUERY);
  const watch = doc.getElementById("view-watch");
  const settings = doc.getElementById("view-settings");
  const frame = doc.getElementById("video-frame");
  let fullscreenOffered = null;
  const sameWatchSettingsOwner = () => {
    const history = win.history?.state;
    return settings?.classList.contains("is-active") && history?.view === "settings"
      && Number.isSafeInteger(history.lvlAndroidSettingsBack) && history.lvlAndroidSettingsBack > 0
      && Boolean(video?.__lvlSourceOwner) && video.__lvlSourceOwner === fullscreenOffered;
  };
  const offerFullscreen = () => {
    if (tv && (doc.hidden || !watch?.classList.contains("is-active") || watch.classList.contains("is-floating") ||
        !frame?.classList.contains("has-video") || frame.classList.contains("is-sync-preroll") ||
        frame.classList.contains("source-transition") || !video?.currentSrc ||
        video.paused || video.ended || video.seeking || video.readyState < 2 || video.videoWidth < 1)) return;
    // One stable file owner, even when a seek later recreates its decoder.
    const key = video.__lvlSourceOwner || `${video.currentSrc || video.src || ""}|${(title?.textContent || "").trim()}`;
    if (!key || key === fullscreenOffered) return;
    fullscreenOffered = key;
    if ((!tv && !phone?.matches) || doc.fullscreenElement || root.classList.contains("android-pip") || root.classList.contains("android-fullscreen")) return;
    report();
    setFullscreen(true);
  };
  // Phone keeps the existing Play/rotation behavior. TV waits for real,
  // viewable playback instead of fullscreening a paused or preroll decoder.
  video?.addEventListener(tv ? "playing" : "play", offerFullscreen);
  const observe = (element) => {
    if (element && win.MutationObserver) new win.MutationObserver(() => {
      // The router suspends an owned Watch player during its Settings detour.
      // Keep the prior offer so resuming that same file does not rotate again.
      if (watch && !watch.classList.contains("is-active") && !sameWatchSettingsOwner()) fullscreenOffered = null;
      if (tv && element === frame) offerFullscreen();
      report();
    }).observe(element, { attributes: true, attributeFilter: ["class"] });
  };
  observe(watch);
  observe(settings); // Also retire an offer when leaving Settings for a non-Watch view.
  observe(frame);
  // The player's fullscreen button toggles the app's fullscreen.
  doc.addEventListener("click", (event) => {
    if (!event.target?.closest?.("#player-fullscreen")) return;
    event.preventDefault();
    event.stopPropagation();
    if (doc.fullscreenElement) { doc.exitFullscreen?.().catch(() => {}); return; }
    report();
    setFullscreen(!root.classList.contains("android-fullscreen"));
  }, true);

  // The floating-player button opens Android's picture-in-picture instead.
  doc.addEventListener("click", (event) => {
    if (!event.target?.closest?.("#player-float")) return;
    event.preventDefault();
    event.stopPropagation();
    try { native.enterPictureInPicture(); } catch {}
  }, true);

  // Downloads from blob: and data: URLs. The page creates a detached link and clicks it,
  // and may revoke the URL right after, so the Blob is kept from createObjectURL on.
  const blobs = new Map();
  const create = win.URL.createObjectURL.bind(win.URL);
  const revoke = win.URL.revokeObjectURL.bind(win.URL);
  win.URL.createObjectURL = (object) => { const url = create(object); if (object instanceof win.Blob) blobs.set(url, object); return url; };
  win.URL.revokeObjectURL = (url) => { blobs.delete(url); revoke(url); };
  const click = win.HTMLAnchorElement.prototype.click;
  win.HTMLAnchorElement.prototype.click = function lvlAndroidClick(...args) {
    const href = this.href || "";
    const blob = this.hasAttribute("download") ? blobs.get(href) : null;
    if (!blob && !(this.hasAttribute("download") && href.startsWith("data:"))) return click.apply(this, args);
    const name = this.getAttribute("download") || "download";
    // Large data: URLs are already materialized strings. Reject before fetch()
    // can decode them into another unbounded object; allow regular small data URLs.
    if (!blob && href.length > Math.ceil(MAX_DOWNLOAD_BYTES / 3) * 4 + 1024) {
      try { native.downloadFailed(name, "The file is too large to save (50 MiB limit)"); } catch {}
      return undefined;
    }
    const source = blob ? Promise.resolve(blob) : win.fetch(href).then((response) => limitedResponseBlob(response, win));
    source.then((file) => {
      if (file.size > MAX_DOWNLOAD_BYTES) throw new Error("The file is too large to save");
      return blobToBase64(file, win).then((data) => native.saveDownload(name, file.type || "application/octet-stream", data));
    }).catch((error) => { try { native.downloadFailed(name, String(error?.message || error)); } catch {} });
    return undefined;
  };

  win.lvlAndroid = Object.freeze({
    back: () => handleAndroidBack(win, doc),
    navigateBack: (expectedHref) => navigateAndroidBack(win, expectedHref),
    pip: (on) => { root.classList.toggle("android-pip", Boolean(on)); report(); },
    fullscreen: (on) => { root.classList.toggle("android-fullscreen", Boolean(on)); report(); },
    requestReaderImmersive: (on) => requestReaderImmersive(win, on),
    readerImmersive: acknowledgeReaderImmersive,
    phoneVolume: (message) => handsetVolume?.command(message) === true,
    media: (command, value) => {
      const handled = runMediaCommand(doc, String(command), Number(value));
      if (handled && command === "seek") report();
      return handled;
    },
    playback: () => playbackSnapshot(doc),
  });
  activeBridges.set(win, win.lvlAndroid);
  report();
  return win.lvlAndroid;
}
