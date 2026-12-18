// The player outside the Watch page: the floating player, the desktop window and the borderless pop-up.
import { formatTime } from "../../shared/subtitles/subtitle-text.js";
import { toast } from "../ui/ui.js";
import { floatingPrefs, frame, POPUP_HANDOFF, popupPlayer, state, video } from "../../app.js";
import { APP_DB_MIGRATION_KEY } from "../app/saved-state.js";
import { $ as app$ } from "../app/dom.js";
import { fetchJson, postJson } from "../app/http.js";
import { switchView, viewActive } from "../app/navigation.js";
import {
  absolutePlaybackSeconds, playerDisplaySeconds, playerDurationMs, playerIsPlaying, playerWantsMuted,
  resetRecoveryDisplay, resumePlayback,
  setPlayerMutePreference, stopPlayerLoadingAnimation, suspendPlayerForPopup, togglePlayback,
  setVolumeFromControls, updateCompatControls,
} from "./player-core.js";
import { closePlayerPopovers } from "./player-menus.js";
import { createOverlayEscapeCoordinator } from "./overlay-escape.js";
import { renderPlayerVolume } from "./browser-media.js";
import { seekTo } from "./subtitle-display.js";
import { sourceVideoQuality } from "./video-quality-intent.js";
import { playbackLoadRequestId, playLibraryEpisode } from "./torrent-playback.js";
import { recordWatchProgress } from "../watch/watched-status.js";

// The existing frame is reparented into Document PiP. All floating controls
// and attached caption menus retain listeners but leave the opener Document.
const $ = selector => frame?.querySelector?.(selector) || app$(selector);

// A single live video/subtitle DOM is shared by the normal, site-floating and
// browser-managed always-on-top Document PiP surfaces. No playback recreation.
export const FLOAT_AUTO_KEY = "lvl-floating-auto-v1";

let floatingManual = false;
let floatingSiteBounds = null;
export let floatingDesktopWindow = null;
export let floatingDesktopPending = false;
let floatingSeekScrubbing = false;
let floatingFrameAnchor = null;
let floatingDesiredDesktop = false;
// Every deferred desktop handoff and status read owns one source and serial.
// A new file selection can retire a pending open before it returns.
let popupOperationSerial = 0;
let popupSourceOwner = null;
let popupSourceLoadId = null;
let popupHandoffRate = null;
let floatingControlsIdleTimer = null;
let floatingControlHeld = false;
let floatingControlsLastActivityAt = 0;
let documentPipListeners = null;
let documentPipOverlay = null;

// The adopted video frame and its menus receive events in PiP's Document, not
// in the opener's document. Keep one abortable listener group for that exact
// window and use the existing player-menu owner; never create a second menu.
function routeDocumentPipControls(pip) {
  documentPipListeners?.abort();
  documentPipOverlay?.dispose();
  const controller = new AbortController();
  documentPipListeners = controller;
  const contained = (target) => target?.closest?.(
    ".player-popover, .player-speed, #player-source-switcher, #player-audio-switcher, #player-toggle-subs, #floating-player-captions");
  pip.document.addEventListener("click", (event) => {
    if (!contained(event.target)) closePlayerPopovers();
  }, { signal: controller.signal });
  // PiP's window is a separate ownerDocument. Share the exact same typed
  // overlay registry/keyboard consumer rather than installing a second,
  // competing keydown handler on the adopted document.
  documentPipOverlay = createOverlayEscapeCoordinator({
    window: pip, document: pip.document,
    candidates: () => ["#player-speed-menu", "#player-source-menu",
      "#player-audio-menu", "#player-subtitle-menu"].map((selector) => {
      const node = $(selector);
      return {
        node, active: node?.ownerDocument === pip.document && !node.hidden,
        dismiss: () => {
          closePlayerPopovers();
          const invoker = node?.id === "player-speed-menu" ? $("#speed-select")
            : node?.id === "player-audio-menu" ? $("#player-audio-switcher")
              : node?.id === "player-source-menu" ? $("#player-source-switcher")
                : $("#floating-player-captions") || $("#player-toggle-subs");
          invoker?.focus?.({ preventScroll: true });
        },
      };
    }),
  });
}

function scheduleFloatingControlsIdle(delayMs) {
  floatingControlsIdleTimer = window.setTimeout(() => {
    floatingControlsIdleTimer = null;
    const actions = $("#floating-player-actions");
    if (!actions || actions.hidden) return;
    if (floatingControlHeld || floatingSeekScrubbing || $("#player-subtitle-menu")?.hidden === false) {
      floatingControlsLastActivityAt = Date.now();
      scheduleFloatingControlsIdle(2000);
      return;
    }
    const remaining = 2000 - (Date.now() - floatingControlsLastActivityAt);
    if (remaining > 0) {
      scheduleFloatingControlsIdle(remaining);
      return;
    }
    actions.classList.add("is-idle");
  }, delayMs);
}

function revealFloatingControls() {
  const actions = $("#floating-player-actions");
  if (!actions || actions.hidden) return;
  actions.classList.remove("is-idle");
  floatingControlsLastActivityAt = Date.now();
  // Pointermove may fire dozens of times a second. One pending timer is enough:
  // when it fires, it checks the last actual activity before fading controls.
  if (floatingControlsIdleTimer === null) scheduleFloatingControlsIdle(2000);
}

function floatMayDisplay() {
  return frame.classList.contains("has-video") && !video.ended;
}

export function updateFloatingControls() {
  const actions = $("#floating-player-actions");
  if (actions) {
    const wasHidden = actions.hidden;
    actions.hidden = !$("#view-watch")?.classList.contains("is-floating") && !floatingDesktopWindow
      && !frame.classList.contains("is-popup-window");
    if (!actions.hidden && wasHidden) revealFloatingControls();
    if (actions.hidden) {
      window.clearTimeout(floatingControlsIdleTimer);
      floatingControlsIdleTimer = null;
      floatingControlHeld = false;
      actions.classList.remove("is-idle");
    }
  }
  const pause = $("#floating-player-pause");
  if (pause) {
    pause.classList.toggle("is-playing", playerIsPlaying());
    pause.setAttribute("aria-label", playerIsPlaying() ? "Pause video" : "Play video");
  }
  const mute = $("#floating-player-mute");
  if (mute) {
    mute.classList.toggle("is-muted", playerWantsMuted() || video.volume === 0);
    mute.setAttribute("aria-label", playerWantsMuted() || video.volume === 0 ? "Unmute" : "Mute");
  }
  renderPlayerVolume($("#floating-player-volume"), video, playerWantsMuted());
  const progress = $("#floating-player-progress");
  const durationMs = playerDurationMs();
  const elapsed = playerDisplaySeconds();
  const durationKnown = durationMs > 0;
  if (progress) {
    const max = String(durationKnown ? durationMs / 1000 : 1);
    if (progress.max !== max) progress.max = max;
    if (progress.disabled !== !durationKnown) progress.disabled = !durationKnown;
    if (!durationKnown) floatingSeekScrubbing = false;
    const value = String(durationKnown ? Math.min(elapsed, durationMs / 1000) : 0);
    if (!floatingSeekScrubbing && progress.value !== value) progress.value = value;
  }
  const time = $("#floating-player-time");
  if (time) time.textContent = `${formatTime((floatingSeekScrubbing ? Number(progress?.value) || 0 : elapsed) * 1000)} / ${durationMs ? formatTime(durationMs) : "--:--"}`;
}

function phoneSizedSiteFloat() {
  return typeof window.matchMedia === "function"
    && window.matchMedia("(hover: none) and (pointer: coarse)").matches
    && Math.min(window.innerWidth, window.innerHeight) <= 600;
}

// The Android floating button requests *system* PiP, whose size Android owns.
// This applies only if the separate in-app/site-float fallback is displayed.
function androidPhoneSiteFloat() {
  return Boolean(globalThis.LvlAndroid) && phoneSizedSiteFloat() && window.innerWidth <= 680;
}

function androidPortraitSiteFloat() {
  return androidPhoneSiteFloat() && window.innerWidth <= window.innerHeight;
}

function siteFloatVerticalLimits() {
  if (!androidPhoneSiteFloat()) return { top: 8, bottom: window.innerHeight - 8 };
  // Several routes have their own topbar. Ignore hidden/offscreen ones rather
  // than reserving space for the first, possibly inactive, Watch/Home header.
  let headerBottom = 0;
  for (const bar of document.querySelectorAll(".app-topbar")) {
    const rect = bar.getBoundingClientRect();
    if (rect.height > 0 && rect.bottom > 0 && rect.top < window.innerHeight)
      headerBottom = Math.max(headerBottom, rect.bottom);
  }
  const nav = document.querySelector(".app-sidebar");
  const navigation = nav?.getBoundingClientRect();
  const safeBottom = nav ? Number.parseFloat(window.getComputedStyle(nav).paddingBottom) || 0 : 0;
  const top = Math.max(8, headerBottom + 8);
  const bottom = navigation?.height > 0 && navigation.top >= top && navigation.top < window.innerHeight
    ? navigation.top - 8 : window.innerHeight - safeBottom - 8;
  return { top, bottom: Math.max(top, bottom) };
}

function siteFloatDefaultWidth() {
  if (!phoneSizedSiteFloat()) return 380;
  if (androidPortraitSiteFloat()) {
    // The old 46vw initial frame is hard to control on a portrait phone.
    // Grow only the first in-app frame; user dragging/resizing retains priority.
    return Math.round(Math.min(300, window.innerWidth * 0.68));
  }
  return Math.round(Math.min(300, window.innerWidth * 0.46, window.innerHeight * 0.4 * 16 / 9));
}

function clampSiteFloatBounds(bounds) {
  const vertical = siteFloatVerticalLimits();
  const availableHeight = Math.max(90, vertical.bottom - vertical.top);
  const maxWidth = Math.max(180, Math.min(window.innerWidth - 16,
    (window.innerHeight - 16) * 16 / 9,
    androidPhoneSiteFloat() ? availableHeight * 16 / 9 : Infinity));
  const minimum = phoneSizedSiteFloat() ? 160 : 260;
  const width = Math.min(maxWidth, Math.max(Math.min(minimum, maxWidth), Number(bounds?.width) || siteFloatDefaultWidth()));
  const height = width * 9 / 16;
  return {
    width,
    x: Math.min(Math.max(8, Number(bounds?.x) || 8), Math.max(8, window.innerWidth - width - 8)),
    y: Math.min(Math.max(vertical.top, Number(bounds?.y) || vertical.top),
      Math.max(vertical.top, vertical.bottom - height)),
  };
}

function positionSiteFloating() {
  const watch = $("#view-watch");
  if (!watch) return;
  if (!floatingSiteBounds) {
    const width = Math.min(siteFloatDefaultWidth(), Math.max(180, window.innerWidth - 16));
    const vertical = siteFloatVerticalLimits();
    floatingSiteBounds = {
      width,
      x: Math.max(8, window.innerWidth - width - 16),
      y: androidPhoneSiteFloat() ? Math.max(vertical.top, vertical.bottom - width * 9 / 16)
        : Math.max(8, window.innerHeight - width * 9 / 16 - 16),
    };
  }
  floatingSiteBounds = clampSiteFloatBounds(floatingSiteBounds);
  watch.style.left = `${floatingSiteBounds.x}px`;
  watch.style.top = `${floatingSiteBounds.y}px`;
  watch.style.width = `${floatingSiteBounds.width}px`;
}

function showSiteFloating(show) {
  const watch = $("#view-watch");
  document.documentElement.classList.toggle("android-site-floating", Boolean(show) && Boolean(globalThis.LvlAndroid));
  watch?.classList.toggle("is-floating", Boolean(show));
  frame.style.cursor = show ? "grab" : "";
  if (show) positionSiteFloating();
  else if (watch) {
    // Fixed-position popup geometry must not constrain the normal Watch layout.
    watch.style.left = "";
    watch.style.top = "";
    watch.style.width = "";
    closePlayerPopovers();
  }
  updateFloatingControls();
}

function restoreDocumentFloating({ closeWindow = false } = {}) {
  const pip = floatingDesktopWindow;
  documentPipListeners?.abort();
  documentPipListeners = null;
  documentPipOverlay?.dispose();
  documentPipOverlay = null;
  closePlayerPopovers();
  const restoreFocus = Boolean(pip?.document?.activeElement
    && frame.contains?.(pip.document.activeElement));
  floatingDesktopWindow = null;
  frame.classList.remove("is-document-pip");
  if (floatingFrameAnchor?.parentNode) {
    floatingFrameAnchor.parentNode.insertBefore(frame, floatingFrameAnchor);
    floatingFrameAnchor.remove();
  }
  floatingFrameAnchor = null;
  if (restoreFocus) ($("#floating-player-desktop") || $("#floating-player-return"))?.focus?.({ preventScroll: true });
  const placeholder = $("#floating-player-placeholder");
  if (placeholder) placeholder.hidden = true;
  if (closeWindow && pip && !pip.closed) pip.close();
  updateFloatingControls();
}

function closeDesktopFloating() {
  floatingDesiredDesktop = false;
  if (floatingDesktopPending && !popupPlayer.open) {
    ++popupOperationSerial;
    floatingDesktopPending = false;
  }
  if (typeof popupPlayer !== "undefined" && popupPlayer.open) void takeBackPopupPlayer();
  if (floatingDesktopWindow) restoreDocumentFloating({ closeWindow: true });
  if (document.pictureInPictureElement === video) {
    void document.exitPictureInPicture().catch(() => {});
  }
}

// Going to Watch ends a float the user asked for.
export function clearManualFloating() {
  floatingManual = false;
}

function popupPlayableSource() {
  const source = state.currentSource;
  // The separate native popup starts a fresh app without an intent token.
  // Explicit modes stay in the existing document or browser PiP instead.
  return sourceVideoQuality(source) === "auto" && source?.kind === "torrent" && /^[0-9a-f]{40}$/.test(String(source.libraryId || ""))
    && Number.isInteger(Number(source.fileIndex)) && Number(source.fileIndex) >= 0;
}

export async function refreshPopupAvailability() {
  if (POPUP_HANDOFF) return;
  try { popupPlayer.available = Boolean((await fetchJson("/api/popup/status")).available); } catch { popupPlayer.available = false; }
}

// Starts the pop-up program hidden, so the first pop-out only loads the page. After an
// update, an installed LVL downloads the program first; until then the browser's pop-up is used.
export function warmPopupPlayer() {
  if (POPUP_HANDOFF || popupPlayer.warmed) return;
  popupPlayer.warmed = true;
  void postJson("/api/popup/warm", {}).then((answer) => {
    popupPlayer.available = Boolean(answer?.available);
    // Still downloading: ask again on the next play.
    if (!popupPlayer.available && answer?.downloading) popupPlayer.warmed = false;
  }).catch(() => { popupPlayer.warmed = false; });
}

function popupStorageSnapshot() {
  const out = {};
  try {
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (key && (/^lvl[-_]/i.test(key) || key === APP_DB_MIGRATION_KEY || key === "blackline-db-preferences-v2")) out[key] = localStorage.getItem(key);
    }
  } catch {}
  return out;
}

const popupClientId = globalThis.crypto?.randomUUID?.()
  || "00000000-0000-4000-8000-" + Math.floor(Math.random() * 0xffffffffffff).toString(16).padStart(12, "0");

async function closeExactPopup(id) {
  if (!id) return null;
  try { return await postJson("/api/popup/close", { expectedId: id }); }
  catch { return null; }
}

async function openPopupPlayer() {
  // Native popup wire format has no captured explicit-quality owner.
  if (!popupPlayableSource()) return null;
  const source = state.currentSource;
  const sourceLoadId = playbackLoadRequestId;
  const serial = ++popupOperationSerial;
  const playback = {
    libraryId: source.libraryId, fileIndex: Number(source.fileIndex), title: source.title || "",
    positionSeconds: Math.max(0, absolutePlaybackSeconds()), paused: !playerIsPlaying(),
    volume: video.volume, muted: playerWantsMuted(), rate: video.playbackRate || 1,
  };
  floatingDesiredDesktop = true;
  floatingDesktopPending = true;
  try {
    const opened = await postJson("/api/popup/open", {
      playback, storage: popupStorageSnapshot(), clientId: popupClientId, clientSequence: serial,
    });
    if (!floatingDesiredDesktop || serial !== popupOperationSerial
      || state.currentSource !== source || playbackLoadRequestId !== sourceLoadId) {
      // The backend compares this exact returned ID at the mutation point.
      // An A response arriving after B opened cannot close or hide B.
      void closeExactPopup(opened?.id);
      return false;
    }
    popupPlayer.open = true;
    popupPlayer.id = opened.id;
    popupSourceOwner = source;
    popupSourceLoadId = sourceLoadId;
    popupHandoffRate = playback.rate;
    suspendPlayerForPopup();
    frame.classList.add("is-popped-out");
    const placeholder = $("#floating-player-placeholder");
    if (placeholder) placeholder.hidden = false;
    showSiteFloating(false);
    updateFloatingControls();
    schedulePopupPoll();
    return true;
  } catch (error) {
    if (serial !== popupOperationSerial || state.currentSource !== source
      || playbackLoadRequestId !== sourceLoadId) return false;
    console.warn("Pop-up player unavailable:", error);
    popupPlayer.available = false;
    return null;
  } finally {
    if (serial === popupOperationSerial) floatingDesktopPending = false;
  }
}

function schedulePopupPoll() {
  window.clearTimeout(popupPlayer.pollTimer);
  popupPlayer.pollTimer = window.setTimeout(() => { void pollPopupPlayer(); }, 1000);
}

// The video comes back to LVL's window: drop a loading or error panel left from before.
function clearPlayerPanelForPopupReturn() {
  resetRecoveryDisplay();
  const overlay = $("#video-loading");
  if (overlay && !overlay.hidden) {
    overlay.classList.remove("is-error");
    overlay.hidden = true;
    stopPlayerLoadingAnimation();
  }
}

async function pollPopupPlayer() {
  if (!popupPlayer.open) return;
  const expectedId = popupPlayer.id;
  const serial = popupOperationSerial;
  const source = popupSourceOwner;
  const sourceLoadId = popupSourceLoadId;
  let status = null;
  try { status = await fetchJson("/api/popup/status"); } catch {}
  if (!popupPlayer.open || popupPlayer.id !== expectedId || serial !== popupOperationSerial
    || state.currentSource !== source || playbackLoadRequestId !== sourceLoadId) return;
  if (status && (status.id !== expectedId
    || status.result && status.result.id !== expectedId)) {
    // A response for another backend handoff (including a deferred poll of
    // A) cannot close, seek, or resume the still-owned B. Re-read the exact
    // current handoff rather than treating mismatched status as B's close.
    schedulePopupPoll();
    return;
  }
  if (status?.result) {
    finishPopupPlayer(status.result);
    return;
  }
  // The pop-up plays; this window keeps Continue Watching current.
  if (Number.isFinite(status?.position)) recordWatchProgress({ positionSeconds: status.position, playing: true });
  schedulePopupPoll();
}

// The pop-up ended (Return, ✕, the video ended, or LVL's window took it back): continue here
// from where it was. Return continues playing on Watch; ✕ leaves it paused, as before.
function finishPopupPlayer(result = {}) {
  if (!popupPlayer.open) return;
  // Polls and explicit take-back are both asynchronous. Never seek the current
  // video using a returned position from another episode or replaced load.
  if (state.currentSource !== popupSourceOwner || playbackLoadRequestId !== popupSourceLoadId) {
    dismissPopupPlayer();
    return;
  }
  const handedOffRate = popupHandoffRate;
  ++popupOperationSerial;
  popupPlayer.open = false;
  popupPlayer.id = null;
  popupSourceOwner = null;
  popupSourceLoadId = null;
  popupHandoffRate = null;
  window.clearTimeout(popupPlayer.pollTimer);
  floatingDesiredDesktop = false;
  frame.classList.remove("is-popped-out");
  const placeholder = $("#floating-player-placeholder");
  if (placeholder) placeholder.hidden = true;
  clearPlayerPanelForPopupReturn();
  // Older pop-up hosts do not report rate; retain the exact rate sent on
  // handoff. Newer reports may supply it; keep default/current rate in sync.
  const reportedRate = Number(result.rate);
  const rate = Number.isFinite(reportedRate) && reportedRate >= 0.25 && reportedRate <= 4
    ? reportedRate : handedOffRate;
  if (Number.isFinite(rate) && rate >= 0.25 && rate <= 4) {
    video.defaultPlaybackRate = rate;
    video.playbackRate = rate;
  }
  const seconds = Number(result.positionSeconds);
  if (Number.isFinite(seconds) && seconds > 0) {
    recordWatchProgress({ force: true, positionSeconds: seconds, playing: false });
    seekTo(seconds * 1000);
  }
  floatingManual = false;
  if (result.action === "return") {
    if (!viewActive("watch")) switchView("watch");
    if (!result.paused) resumePlayback();
  }
  updateFloatingControls();
}

async function takeBackPopupPlayer() {
  if (!popupPlayer.open) return;
  const expectedId = popupPlayer.id;
  const serial = popupOperationSerial;
  const source = popupSourceOwner;
  const sourceLoadId = popupSourceLoadId;
  const reply = await closeExactPopup(expectedId);
  if (!popupPlayer.open || popupPlayer.id !== expectedId || serial !== popupOperationSerial
    || state.currentSource !== source || playbackLoadRequestId !== sourceLoadId) return;
  // A newer B may already own the backend handoff. Its close comparison
  // rejects our stale A ID; never resume A as if the native popup returned.
  if (reply?.matched === false) {
    finishPopupPlayer({ action: "close" });
    return;
  }
  if (reply?.matched !== true || reply.result?.id !== expectedId) {
    schedulePopupPoll();
    return;
  }
  finishPopupPlayer({ ...reply.result, action: "return" });
}

// Another video started in LVL's window: the pop-up closes without moving this one.
export function dismissPopupPlayer() {
  ++popupOperationSerial;
  floatingDesiredDesktop = false;
  floatingDesktopPending = false;
  popupHandoffRate = null;
  popupSourceLoadId = null;
  if (!popupPlayer.open) return;
  const expectedId = popupPlayer.id;
  popupPlayer.open = false;
  popupPlayer.id = null;
  popupSourceOwner = null;
  window.clearTimeout(popupPlayer.pollTimer);
  frame.classList.remove("is-popped-out");
  const placeholder = $("#floating-player-placeholder");
  if (placeholder) placeholder.hidden = true;
  void closeExactPopup(expectedId);
}

// In the pop-up window.
let popupReportTimer = null;

export function popupHost(message) {
  try { window.chrome?.webview?.postMessage(message); } catch {}
}

function popupReport(action = "") {
  if (!POPUP_HANDOFF) return;
  const body = { token: POPUP_HANDOFF.token, positionSeconds: Math.max(0, absolutePlaybackSeconds()),
    paused: !playerIsPlaying(), rate: video.playbackRate || 1, ...(action ? { action } : {}) };
  void fetch("/api/popup/report", { method: "POST", keepalive: true, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).catch(() => {});
}

export function finishPopupWindow(action) {
  window.clearInterval(popupReportTimer);
  popupReportTimer = null;
  popupReport(action);
  video.__lvlRetireTorrentPause?.();
  video.pause();
}

export async function startPopupPlayback() {
  const playback = POPUP_HANDOFF?.playback;
  if (!playback) return;
  document.body.append(frame);
  frame.classList.add("is-document-pip", "is-popup-window");
  updateFloatingControls();
  video.volume = playback.volume;
  setPlayerMutePreference(playback.muted);
  // Only Auto is admitted to the separate native handoff.
  const started = await playLibraryEpisode(playback.libraryId, playback.fileIndex, { resumeAtSeconds: playback.positionSeconds, qualityIntent: "auto" });
  if (!started) {
    finishPopupWindow("close");
    return;
  }
  video.playbackRate = playback.rate;
  video.defaultPlaybackRate = playback.rate;
  if (playback.paused) {
    video.__lvlTorrentPauseReason?.("popup-handoff-paused");
    video.pause();
  }
  popupReportTimer = window.setInterval(() => { if (frame.classList.contains("has-video")) popupReport(); }, 1000);
  window.addEventListener("pagehide", () => popupReport("close"), { once: true });
}

// This function MUST be called synchronously during a click/keypress when
// requesting PiP: browsers require transient user activation.
async function openDesktopFloating() {
  const popupReady = typeof popupPlayer !== "undefined";
  if (floatingDesktopPending || floatingDesktopWindow || (popupReady && popupPlayer.open) || document.pictureInPictureElement === video) return true;
  if (!floatMayDisplay()) return false;
  if (popupReady && popupPlayer.available && popupPlayableSource()) {
    const opened = await openPopupPlayer();
    if (opened !== null) return opened;
    // The pop-up program failed: the browser's own pop-up below.
  }
  floatingDesiredDesktop = true;
  floatingDesktopPending = true;
  try {
    if (window.documentPictureInPicture?.requestWindow) {
      // Chromium owns the PiP origin/title strip. We cannot hide that native
      // chrome, but its redundant "back to tab" button can be suppressed: LVL
      // already provides its own Return control inside the floating player.
      const pip = await window.documentPictureInPicture.requestWindow({ width: 460, height: 302, disallowReturnToOpener: true });
      if (!floatingDesiredDesktop) { pip.close(); return false; }
      floatingDesktopWindow = pip;
      const styles = [...document.querySelectorAll('link[rel="stylesheet"],style')];
      styles.forEach((node) => {
        const clone = node.cloneNode(true);
        if (node.tagName === "LINK") clone.href = node.href;
        pip.document.head.append(clone);
      });
      const base = pip.document.createElement("style");
      base.textContent = `html,body{height:100%;width:100%;margin:0;overflow:hidden;background:#000}
        body{display:block;padding:0} #video-frame{position:relative;display:block!important;width:100%!important;
        height:100dvh!important;min-height:0!important;aspect-ratio:auto!important;margin:0!important;
        border:0!important;border-radius:0!important;box-shadow:none!important}
        #compat-controls{display:none!important} #floating-player-actions{display:flex!important}`;
      pip.document.head.append(base);
      if (!floatingFrameAnchor) {
        floatingFrameAnchor = document.createComment("LVL live video home");
        frame.parentNode.insertBefore(floatingFrameAnchor, frame);
      }
      frame.classList.add("is-document-pip");
      pip.document.body.append(frame);
      routeDocumentPipControls(pip);
      const placeholder = $("#floating-player-placeholder");
      if (placeholder) placeholder.hidden = false;
      pip.addEventListener("pagehide", () => {
        if (floatingDesktopWindow !== pip) return;
        restoreDocumentFloating();
        // The browser's own window close must not leave invisible audio playing
        // on a hidden Watch route.
        floatingManual = false;
        if (!viewActive("watch")) {
          video.__lvlRetireTorrentPause?.();
          video.pause();
        }
      }, { once: true });
      showSiteFloating(false);
      updateFloatingControls();
      return true;
    }
    // Classic video PiP remains a fallback on Chromium versions without
    // Document PiP; its browser-provided controls cannot show LVL subtitles.
    if (document.pictureInPictureEnabled && typeof video.requestPictureInPicture === "function") {
      await video.requestPictureInPicture();
      if (!floatingDesiredDesktop) { await document.exitPictureInPicture().catch(() => {}); return false; }
      showSiteFloating(false);
      return true;
    }
    throw new Error("This browser does not support a desktop picture-in-picture window.");
  } catch (error) {
    console.warn("Floating desktop player unavailable:", error);
    if (floatMayDisplay()) showSiteFloating(true);
    toast(sourceVideoQuality(state.currentSource) !== "auto"
      ? "Separate desktop playback cannot preserve the selected video quality yet. Keeping the current player inside LVL."
      : "Desktop popup unavailable; showing the player inside LVL instead.", { tone: "error" });
    return false;
  } finally {
    floatingDesktopPending = false;
  }
}

export function updateFloatingPlayback(destination) {
  const leaving = destination !== "watch";
  const shouldFloat = floatMayDisplay() && (floatingManual || (leaving && floatingPrefs.auto && !video.paused));
  if (!leaving && !floatingManual) {
    closeDesktopFloating();
    showSiteFloating(false);
    return;
  }
  if (!shouldFloat) {
    showSiteFloating(false);
    return;
  }
  // Android's WebView has no pop-up window or picture-in-picture API (its float
  // button opens Android's own picture-in-picture instead), so a desktop attempt
  // there can only fail with an error toast. Show the player inside LVL directly.
  if (floatingPrefs.scope === "desktop" && !globalThis.LvlAndroid) {
    showSiteFloating(false);
    if (!floatingDesktopWindow && !floatingDesktopPending && !(typeof popupPlayer !== "undefined" && popupPlayer.open) && document.pictureInPictureElement !== video) void openDesktopFloating();
  } else {
    closeDesktopFloating();
    showSiteFloating(true);
  }
}

export function wireFloatingPlayer() {
  $("#settings-float-auto")?.addEventListener("change", (event) => {
    floatingPrefs.auto = event.target.checked;
    localStorage.setItem(FLOAT_AUTO_KEY, floatingPrefs.auto ? "1" : "0");
  });
  $("#settings-float-auto").checked = floatingPrefs.auto;

  $("#player-float")?.addEventListener("click", () => {
    if (!floatMayDisplay()) return;
    floatingManual = true;
    void openDesktopFloating();
  });
  $("#floating-player-return")?.addEventListener("click", () => {
    if (typeof POPUP_HANDOFF !== "undefined" && POPUP_HANDOFF) {
      finishPopupWindow("return");
      return;
    }
    floatingManual = false;
    closeDesktopFloating();
    switchView("watch");
  });
  $("#floating-player-placeholder-return")?.addEventListener("click", () => {
    floatingManual = false;
    closeDesktopFloating();
    switchView("watch");
  });
  $("#floating-player-pause")?.addEventListener("click", () => {
    togglePlayback();
    updateFloatingControls();
  });
  $("#floating-player-back")?.addEventListener("click", () => seekTo(Math.max(0, absolutePlaybackSeconds() - 10) * 1000));
  $("#floating-player-forward")?.addEventListener("click", () => seekTo((absolutePlaybackSeconds() + 10) * 1000));
  $("#floating-player-mute")?.addEventListener("click", () => {
    setPlayerMutePreference(!playerWantsMuted());
    updateCompatControls();
    updateFloatingControls();
  });
  $("#floating-player-volume")?.addEventListener("input", (event) => {
    void setVolumeFromControls(event.target.value);
  });
  const floatingProgress = $("#floating-player-progress");
  floatingProgress?.addEventListener("pointerdown", () => { floatingSeekScrubbing = true; });
  floatingProgress?.addEventListener("input", () => {
    floatingSeekScrubbing = true;
    updateFloatingControls();
  });
  floatingProgress?.addEventListener("change", (event) => {
    const seconds = Number(event.target.value);
    floatingSeekScrubbing = false;
    if (playerDurationMs() > 0 && Number.isFinite(seconds)) seekTo(Math.max(0, seconds) * 1000);
    updateFloatingControls();
  });
  floatingProgress?.addEventListener("pointercancel", () => { floatingSeekScrubbing = false; updateFloatingControls(); });
  $("#floating-player-close")?.addEventListener("click", () => {
    if (typeof POPUP_HANDOFF !== "undefined" && POPUP_HANDOFF) {
      finishPopupWindow("close");
      return;
    }
    floatingManual = false;
    video.__lvlRetireTorrentPause?.();
    video.pause();
    closeDesktopFloating();
    showSiteFloating(false);
  });
  video.addEventListener("ended", () => {
    floatingManual = false;
    closeDesktopFloating();
    showSiteFloating(false);
  });
  video.addEventListener("play", updateFloatingControls);
  video.addEventListener("pause", updateFloatingControls);
  video.addEventListener("volumechange", updateFloatingControls);
  video.addEventListener("timeupdate", updateFloatingControls);
}

// The in-app window moves from any non-control interior point, and resizes from
// each edge/corner. Keep its 16:9 shape and the opposite edge anchored.
// Native desktop PiP uses the browser's own window movement and resizing.
export function siteFloatEdge(rect, x, y) {
  const border = 12;
  const vertical = y - rect.top <= border ? "n" : rect.bottom - y <= border ? "s" : "";
  const horizontal = x - rect.left <= border ? "w" : rect.right - x <= border ? "e" : "";
  return vertical + horizontal;
}

function resizedSiteFloatBounds(original, edge, dx, dy) {
  const ratio = 16 / 9;
  const horizontal = edge.includes("e") ? dx : edge.includes("w") ? -dx : 0;
  const vertical = edge.includes("s") ? dy * ratio : edge.includes("n") ? -dy * ratio : 0;
  const delta = !horizontal ? vertical : !vertical ? horizontal
    : Math.abs(horizontal) >= Math.abs(vertical) ? horizontal : vertical;
  const height = original.width / ratio;
  const right = original.x + original.width;
  const bottom = original.y + height;
  const maxHorizontal = edge.includes("w") ? right - 8 : window.innerWidth - original.x - 8;
  const maxVertical = (edge.includes("n") ? bottom - 8 : window.innerHeight - original.y - 8) * ratio;
  const maxWidth = Math.max(180, Math.min(window.innerWidth - 16, (window.innerHeight - 16) * ratio, maxHorizontal, maxVertical));
  const minimum = phoneSizedSiteFloat() ? 160 : 260;
  const width = Math.max(Math.min(minimum, maxWidth), Math.min(maxWidth, original.width + delta));
  return {
    width,
    x: edge.includes("w") ? right - width : original.x,
    y: edge.includes("n") ? bottom - width / ratio : original.y,
  };
}

let suppressFloatingClick = false;
let activeSiteFloatGesture = false;
function beginSiteFloatGesture(event) {
  if (event.button !== 0 || activeSiteFloatGesture || !$("#view-watch")?.classList.contains("is-floating")) return;
  // Player buttons and sliders must win over the resize band, even near a corner.
  if (event.target.closest?.("button,input,select,textarea,a,label,[role='button'],[contenteditable],.player-popover")) return;
  const handle = event.currentTarget;
  const edge = siteFloatEdge(handle.getBoundingClientRect(), event.clientX, event.clientY);
  if (!floatingSiteBounds) positionSiteFloating();
  const original = { ...floatingSiteBounds };
  const startX = event.clientX;
  const startY = event.clientY;
  let moved = false;
  activeSiteFloatGesture = true;
  const move = (pointer) => {
    if (pointer.pointerId !== event.pointerId) return;
    // Edge can lose capture while the window is being resized. A move with no
    // held mouse button must never continue resizing after release.
    if (pointer.buttons === 0) { stop(pointer); return; }
    const dx = pointer.clientX - startX;
    const dy = pointer.clientY - startY;
    if (!moved && Math.hypot(dx, dy) < 4) return;
    moved = true;
    suppressFloatingClick = true;
    if (!edge) {
      floatingSiteBounds = { ...original, x: original.x + dx, y: original.y + dy };
    } else {
      floatingSiteBounds = resizedSiteFloatBounds(original, edge, dx, dy);
    }
    positionSiteFloating();
  };
  const stop = (pointer) => {
    if (pointer.type !== "blur" && pointer.pointerId !== event.pointerId) return;
    if (!activeSiteFloatGesture) return;
    activeSiteFloatGesture = false;
    handle.removeEventListener("pointermove", move);
    handle.removeEventListener("pointerup", stop);
    handle.removeEventListener("pointercancel", stop);
    handle.removeEventListener("lostpointercapture", stop);
    window.removeEventListener("pointerup", stop);
    window.removeEventListener("pointercancel", stop);
    window.removeEventListener("blur", stop);
    if (pointer.type !== "lostpointercapture") {
      try { handle.releasePointerCapture?.(event.pointerId); } catch {}
    }
    if (moved) window.setTimeout(() => { suppressFloatingClick = false; }, 0);
  };
  handle.addEventListener("pointermove", move);
  handle.addEventListener("pointerup", stop);
  handle.addEventListener("pointercancel", stop);
  handle.addEventListener("lostpointercapture", stop);
  window.addEventListener("pointerup", stop);
  window.addEventListener("pointercancel", stop);
  window.addEventListener("blur", stop);
  // Capture from mouse-down, not after the 4px threshold. Otherwise releasing
  // outside a corner may never dispatch pointerup to the resizing frame.
  try { handle.setPointerCapture?.(event.pointerId); } catch {}
  if (edge) event.preventDefault();
}
export function wireFloatingFrame() {
  frame.addEventListener("pointerenter", revealFloatingControls);
  frame.addEventListener("pointermove", revealFloatingControls);
  frame.addEventListener("pointerdown", (event) => {
    if ($("#floating-player-actions")?.hidden) return;
    floatingControlHeld = Boolean(event.target.closest?.(".floating-player-bottom"));
    revealFloatingControls();
  });
  window.addEventListener("pointerup", () => { floatingControlHeld = false; });
  window.addEventListener("pointercancel", () => { floatingControlHeld = false; });
  frame.addEventListener("keydown", revealFloatingControls);
  frame.addEventListener("focusin", revealFloatingControls);
  frame.addEventListener("pointerdown", beginSiteFloatGesture);
  frame.addEventListener("pointermove", (event) => {
    if (!$("#view-watch")?.classList.contains("is-floating") || event.buttons) return;
    const edge = siteFloatEdge(frame.getBoundingClientRect(), event.clientX, event.clientY);
    frame.style.cursor = edge === "n" || edge === "s" ? "ns-resize"
      : edge === "e" || edge === "w" ? "ew-resize"
      : edge === "nw" || edge === "se" ? "nwse-resize"
      : edge ? "nesw-resize" : "grab";
  });
  frame.addEventListener("click", (event) => {
    if (!suppressFloatingClick) return;
    suppressFloatingClick = false;
    event.preventDefault();
    event.stopImmediatePropagation();
  }, true);
  frame.addEventListener("pointerleave", () => {
    if ($("#view-watch")?.classList.contains("is-floating")) frame.style.cursor = "grab";
  });
  window.addEventListener("resize", () => {
    if ($("#view-watch")?.classList.contains("is-floating")) positionSiteFloating();
  });
}
