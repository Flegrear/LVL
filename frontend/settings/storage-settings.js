// Settings › Storage: usage, limits and leftover downloads.
import { bindTabs, confirmDialog } from "../ui/ui.js";
import { clientFeatures, learningEnabled, settingsView, state, video } from "../../app.js";
import { $, setToolStatus } from "../app/dom.js";
import { fetchJson, postJson } from "../app/http.js";
import { renderSettingsTabs } from "./settings-page.js";
import {
  absolutePlaybackSeconds, closeProgressiveEventStream, playerFastSeekAvailability, playerIsPlaying,
  cacheDisableNeedsNativeTakeover, restartTranscodeForCacheDisable, cacheDisableNativeTakeoverStillCurrent,
  captureRemuxPreferenceIntent, remuxPreferenceIntentStillCurrent, restoreIndexedAfterRejectedRemuxPreference,
} from "../player/player-core.js";
import { evaluateFastSeekState } from "../player/fast-seek-state.js";
import { playerBudgetControl, validPlayerBudgetGB } from "./storage-budget-control.js";
import { playbackLoadRequestId, stopTorrentForStorageClear } from "../player/torrent-playback.js";

let settingsStorageLoading = false;
let currentPlayerBudget = { min: 0, max: 0, value: 0, disabled: true };
let pendingStorageClearLease = null;

function formatStorage(bytes) {
  const value = Math.max(0, Number(bytes) || 0);
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(value >= 100 * 1024 ** 3 ? 0 : 1)} GB`;
  if (value >= 1024 ** 2) return `${Math.round(value / 1024 ** 2)} MB`;
  if (value > 0) return `${Math.max(1, Math.round(value / 1024))} KB`;
  return "0 MB";
}

function setStorageMeter(meter, usedBytes, limitBytes) {
  if (!meter) return;
  const percent = limitBytes > 0 ? Math.min(100, (usedBytes / limitBytes) * 100) : 0;
  meter.style.setProperty("--ui-progress", `${percent.toFixed(1)}%`);
  meter.setAttribute("aria-valuenow", String(Math.round(percent)));
  meter.classList.toggle("is-full", percent >= 95);
}

function updateStorageLimitSlider(slider) {
  if (!slider) return;
  const min = Number(slider.min);
  const max = Number(slider.max);
  const value = Math.max(min, Math.min(max, Number(slider.value) || min));
  slider.style.setProperty("--storage-cap-percent", ((value - min) / Math.max(1, max - min) * 100).toFixed(2) + "%");
  slider.setAttribute("aria-valuetext", value + " GB maximum");
}

function paintStorageReport(report) {
  // Storage reports often arrive after Settings was removed/replaced. A late
  // response may update the cache but must never dereference a retired panel.
  remuxMseCacheAllowed = report?.limits?.remuxCacheEnabled === true;
  if (!remuxMseCacheAllowed && typeof closeProgressiveEventStream === "function")
    closeProgressiveEventStream();
  if (!$("#settings-panel-storage")?.isConnected || !$("#storage-player-gb")?.isConnected) return;
  const toGB = (bytes) => String(Math.round((Number(bytes) / 1024 ** 3) * 100) / 100);
  const playerInput = $("#storage-player-gb");
  const playerSlider = $("#storage-player-slider");
  const clipInput = $("#storage-clip-gb");
  const remuxCacheSwitch = $("#storage-remux-cache-enabled");
  if (remuxCacheSwitch) remuxCacheSwitch.checked = report?.limits?.remuxCacheEnabled === true;
  if (remuxCacheSwitch) remuxCacheSwitch.disabled = report?.remuxCacheAvailable === false;
  // Android cannot infer ready seek ranges from a persisted preference. Show
  // the currently verified full index or exact segment status for this source.
  const fastSeekNote = $("#storage-remux-cache-effective");
  if (fastSeekNote) {
    const androidPhone = /\bLVL-Android\//.test(navigator.userAgent || "") || Boolean(window.LvlAndroid);
    fastSeekNote.hidden = !androidPhone;
    if (androidPhone) {
      const { fullIndexed, exactRange, ranges, targetSeconds, sourceMatches, audioMatches } = playerFastSeekAvailability();
      const fastSeek = evaluateFastSeekState({
        configuredEnabled: report?.limits?.remuxCacheEnabled === true,
        serverEnabled: report?.remuxCacheAvailable !== false && remuxMseCacheAllowed,
        sourceMatches, audioMatches,
        mode: fullIndexed ? "indexed" : video.dataset.mode === "transcode" ? "remux" : "direct",
        verifiedSource: fullIndexed || exactRange,
        canCopyVideo: fullIndexed || exactRange,
        fullIndexAvailable: fullIndexed,
        sectionIndexAvailable: false,
        remuxWindowAvailable: exactRange,
        readyRanges: ranges,
        targetSeconds,
      });
      fastSeekNote.dataset.reason = fastSeek.reason;
      fastSeekNote.textContent = !fastSeek.configured
        ? "Fast seek preference is off."
        : fastSeek.readyAtTarget
          ? "Fast seek is ready for the current verified playback range."
          : "Fast seek is enabled, but this episode has no verified ready range at the current position. Ordinary seeking still works; Android cache space and source readiness may limit preparation.";
    }
  }
  currentPlayerBudget = playerBudgetControl(report);
  const cap = currentPlayerBudget;
  if (playerInput && (document.activeElement !== playerInput || !validPlayerBudgetGB(Number(playerInput.value), cap))) playerInput.value = String(cap.value);
  if (clipInput && document.activeElement !== clipInput) clipInput.value = toGB(report.limits.clipBytes);
  if (playerInput) { playerInput.min = String(cap.min); playerInput.max = String(cap.max); playerInput.disabled = cap.disabled; }
  if (playerSlider) {
    playerSlider.min = String(cap.min);
    playerSlider.max = String(cap.max);
    playerSlider.disabled = cap.disabled;
    if (document.activeElement !== playerSlider || !validPlayerBudgetGB(Number(playerSlider.value), cap)) playerSlider.value = String(cap.value);
    updateStorageLimitSlider(playerSlider);
  }
  const budgetNote = $("#storage-player-budget-note");
  if (budgetNote) budgetNote.textContent = cap.disabled
    ? "Not enough available storage. Free space before increasing the player budget."
    : `Maximum available budget: ${cap.max} GB (up to 90% of available player storage). Torrent downloads and playback cache share this limit.`;
  if (clipInput) { clipInput.min = toGB(report.ranges.clipBytes.min); clipInput.max = toGB(report.ranges.clipBytes.max); }
  const videos = Number(report.player.videos) || 0;
  const playerUsage = $("#storage-player-usage");
  if (playerUsage) playerUsage.textContent = `${formatStorage(report.player.usedBytes)} of ${formatStorage(report.limits.playerBytes)} used${videos ? ` by ${videos} video${videos === 1 ? "" : "s"}` : ""}`;
  setStorageMeter($("#storage-player-meter"), report.player.usedBytes, report.limits.playerBytes);
  const clips = report.clips;
  const lines = [clips.cardCount ? `${clips.cardCount.toLocaleString()} for cards` : "", clips.dictationCount ? `${clips.dictationCount.toLocaleString()} for dictation` : ""].filter(Boolean).join(" and ");
  const clipUsage = $("#storage-clip-usage");
  if (clipUsage) clipUsage.textContent = `${formatStorage(clips.usedBytes)} of ${formatStorage(report.limits.clipBytes)} used${lines ? `, ${lines}` : ""}`;
  setStorageMeter($("#storage-clip-meter"), clips.usedBytes, report.limits.clipBytes);
  const deckUsage = $("#storage-deck-usage");
  if (deckUsage?.isConnected) deckUsage.textContent = report.decks.count
    ? `${formatStorage(report.decks.mediaBytes)} in ${report.decks.count} deck${report.decks.count === 1 ? "" : "s"}`
    : "No decks with media";
  const leftovers = $("#storage-leftovers");
  if (leftovers) {
    leftovers.hidden = !(Number(report.player.leftoverBytes) > 0 || Number(report.player.leftoverFolders) > 0);
    const title = $("#storage-leftovers-title");
    if (title) title.textContent = `${formatStorage(report.player.leftoverBytes)} of leftover downloads`;
  }
  paintStorageRecommendations(report);
}

// "Recommended: 20 GB" under each budget, a Use button when the budget differs, and the same
// figures in the "?" tips.
function paintStorageRecommendations(report) {
  const recommended = report.recommended;
  if (!recommended) return;
  const sizeText = (bytes) => `${Math.round((Number(bytes) / 1024 ** 3) * 100) / 100} GB`;
  const rows = [
    ["player", recommended.playerBytes, report.limits.playerBytes, report.disk?.playerFreeBytes],
    ["clip", recommended.clipBytes, report.limits.clipBytes, report.disk?.dataFreeBytes],
  ];
  for (const [key, bytes, current, free] of rows) {
    const label = $(`#storage-${key}-rec`);
    const use = document.querySelector(`[data-storage-use="${key}"]`);
    const safeBytes = key === "player" ? Math.min(Number(bytes), currentPlayerBudget.max * 1024 ** 3) : Number(bytes);
    const same = Math.abs(safeBytes - Number(current)) < 0.01 * 1024 ** 3;
    const freeText = Number.isFinite(free) && free !== null ? `, ${formatStorage(free)} free on this drive` : "";
    if (label) label.textContent = same ? `This is the recommended size${freeText}` : `Recommended: ${sizeText(safeBytes)}${freeText}`;
    if (use) {
      use.hidden = same || (key === "player" && currentPlayerBudget.disabled);
      use.textContent = `Use ${sizeText(safeBytes)}`;
      use.dataset.bytes = String(safeBytes);
    }
    document.querySelectorAll(`[data-storage-rec="${key}"]`).forEach((node) => { node.textContent = sizeText(safeBytes); });
  }
  const lines = Math.round((Number(recommended.linesPerGB) * Number(recommended.clipBytes)) / 1024 ** 3 / 1000) * 1000;
  document.querySelectorAll('[data-storage-rec="clip-lines"]').forEach((node) => { node.textContent = lines.toLocaleString("en-US"); });
}

export async function renderSettingsStorage({ report = null, mediaIntent = null } = {}) {
  const panel = $("#settings-panel-storage");
  if (!panel?.isConnected || !$("#storage-player-gb")?.isConnected) return;
  if (!report) {
    if (settingsStorageLoading) return;
    settingsStorageLoading = true;
    try {
      report = await fetchJson("/api/storage");
    } catch (error) {
      if (!mediaIntent || remuxPreferenceIntentStillCurrent(mediaIntent))
        setToolStatus("#storage-status", error.message || "Couldn't read the storage figures", true);
      return;
    } finally {
      settingsStorageLoading = false;
    }
  }
  if (!panel.isConnected || panel !== $("#settings-panel-storage")
    || (mediaIntent && !remuxPreferenceIntentStillCurrent(mediaIntent))) return;
  paintStorageReport(report);
  clientFeatures.run("storage:render", { report, panel });
}

async function saveStorageLimits(changes, { mediaIntent = null, ownsChange = () => true } = {}) {
  const ownsResponse = () => ownsChange()
    && (!mediaIntent || remuxPreferenceIntentStillCurrent(mediaIntent));
  if (changes.playerGB !== undefined && !validPlayerBudgetGB(changes.playerGB, currentPlayerBudget)) {
    if (ownsResponse()) setToolStatus("#storage-status", "Player storage budget exceeds available space. Refresh Storage or free cached videos.", true);
    return false;
  }
  try {
    let report;
    try {
      report = await postJson("/api/storage/limits", changes);
    } catch (error) {
      if (error?.status !== 409 || error?.data?.error !== "clip_budget_confirmation_required") throw error;
      const affected = Number(error.data.clipCount) || 0;
      const used = formatStorage(Number(error.data.usedBytes) || 0);
      const requested = formatStorage(Number(error.data.requestedBytes) || 0);
      if (!(await confirmDialog({ title: "Reduce the storage limit?", confirmLabel: "Reduce the limit",
        text: `Your ${affected} saved learning clips use ${used}, more than the new ${requested} limit. Some clips may be deleted.` }))) {
        if (ownsResponse()) setToolStatus("#storage-status", "Storage limit unchanged; clips preserved.");
        return false;
      }
      report = await postJson("/api/storage/limits", { ...changes, confirmClipEviction: true });
    }
    playerStorageLimitCache = { value: report.limits.playerBytes, at: Date.now() };
    if (ownsResponse()) {
      paintStorageReport(report);
      setToolStatus("#storage-status", "Saved");
    }
    return true;
  } catch (error) {
    if (ownsResponse()) setToolStatus("#storage-status", error.message || "Couldn't save the limit", true);
    if (changes.playerGB !== undefined && ownsResponse()) void renderSettingsStorage();
    return false;
  }
}

// The player storage limit, for checking a video's size before playing it (kept for a minute).
let playerStorageLimitCache = { value: 0, at: 0 };
// Only use the optional single-fetch MSE consumer after a successful read of
// the same Storage setting that controls the server's remux cache.
export let remuxMseCacheAllowed = false;

export async function playerStorageLimit() {
  if (Date.now() - playerStorageLimitCache.at < 60_000 && playerStorageLimitCache.value) return playerStorageLimitCache.value;
  try {
    // Reading only limits avoids scanning every downloaded torrent on startup.
    let report;
    try {
      report = await fetchJson("/api/storage/limits");
    } catch (error) {
      const status = Number(error?.httpStatus ?? error?.status);
      const transientHttp = [429, 502, 503, 504].includes(status);
      const networkFailure = error?.httpStatus == null && error?.status == null
        && error?.name === "TypeError";
      const android = typeof window !== "undefined"
        && (Boolean(window.LvlAndroid) || /\bLVL-Android\//.test(window.navigator?.userAgent || ""));
      // A transient cold-start failure must not leave an otherwise eligible
      // Android remux on native HTTP for the entire playback. Try once more
      // before selecting the source; an explicit server false is authoritative.
      if (!android || (!transientHttp && !networkFailure)) throw error;
      report = await fetchJson("/api/storage/limits", { signal: AbortSignal.timeout(2500) });
    }
    // Missing/malformed Settings responses cannot authorize disk-backed
    // conversion or falsely paint any progressive section as seek-ready.
    remuxMseCacheAllowed = report?.limits?.remuxCacheEnabled === true;
    playerStorageLimitCache = { value: Number(report.limits?.playerBytes) || 0, at: Date.now() };
  } catch {}
  return playerStorageLimitCache.value;
}

export function wireStorageSettings() {
  let remuxCacheChangeSequence = 0;
  bindTabs($("#settings-tabs"), {
    onChange: (value) => {
      if (!learningEnabled && value === "coach") return;
      settingsView.tab = value;
      localStorage.setItem("blackline-settings-tab", value);
      renderSettingsTabs();
    },
  });
  const limitChange = (input, key) => input?.addEventListener("change", () => {
    const value = Number(input.value);
    if (!Number.isFinite(value) || (key === "playerGB" ? !validPlayerBudgetGB(value, currentPlayerBudget) : value <= 0)) {
      setToolStatus("#storage-status", key === "playerGB" ? "Enter a size within the available player storage limit." : "Enter a size in GB", true);
      return;
    }
    void saveStorageLimits({ [key]: value });
  });
  limitChange($("#storage-player-gb"), "playerGB");
  limitChange($("#storage-clip-gb"), "clipGB");
  $("#storage-remux-cache-enabled")?.addEventListener("change", async (event) => {
    const toggle = event.currentTarget;
    const changeSequence = ++remuxCacheChangeSequence;
    const ownsChange = () => changeSequence === remuxCacheChangeSequence;
    const requested = toggle.checked;
    const beforeRestart = captureRemuxPreferenceIntent();
    let switchedFromIndexed = false;
    toggle.disabled = true;
    try {
      if (!requested && beforeRestart.pendingSeek && video.dataset.mode === "transcode") {
        toggle.checked = true;
        setToolStatus("#storage-status", "Playback is still switching sources; cache remains enabled. Try again when playback settles.");
        return;
      }
      if (!requested && cacheDisableNeedsNativeTakeover()) {
        // Switch the active reader away before the server purges optional
        // indexed cache bytes. Do not leave a playing video pointing to a
        // file that may disappear underneath its next HTTP Range request.
        const position = absolutePlaybackSeconds(), playing = playerIsPlaying();
        // Purging the cache can delete the active MP4 before its pending
        // byte-range requests finish. Wait until the native replacement has
        // been accepted and installed before committing the destructive
        // settings change. On failure keep the cache enabled and playing.
        const switched = await restartTranscodeForCacheDisable(position, { wasPlaying: playing });
        // An episode/source replacement during the native restart owns the
        // player now. The old request must not restore that new source's UI.
        if (!ownsChange()
          || (beforeRestart.source && !remuxPreferenceIntentStillCurrent(beforeRestart, { allowNativeRestart: true }))) return;
        if (!cacheDisableNativeTakeoverStillCurrent(switched)) {
          toggle.checked = true;
          setToolStatus("#storage-status", "Could not switch playback source; cache remains enabled.");
          return;
        }
        switchedFromIndexed = true;
      }
      // The deliberate restart above changes the video URL/frame owner, not
      // the source-load generation. Capture the installed native owner for the
      // PUT; later seeks, loads, source, audio and language choices invalidate
      // its right to roll back or repaint the current controls.
      const mediaIntent = captureRemuxPreferenceIntent();
      const saved = await saveStorageLimits({ remuxCacheEnabled: requested }, {
        mediaIntent: mediaIntent.source ? mediaIntent : null,
        ownsChange,
      });
      if (!ownsChange() || (mediaIntent.source && !remuxPreferenceIntentStillCurrent(mediaIntent))) return;
      if (!saved) {
        toggle.checked = !requested;
        if (switchedFromIndexed && ownsChange()
          && remuxPreferenceIntentStillCurrent(mediaIntent))
          restoreIndexedAfterRejectedRemuxPreference(beforeRestart, mediaIntent);
        await renderSettingsStorage({ mediaIntent: mediaIntent.source ? mediaIntent : null });
      }
    } finally {
      if (toggle.isConnected && ownsChange()) toggle.disabled = false;
    }
  });
  const playerSlider = $("#storage-player-slider");
  playerSlider?.addEventListener("input", () => {
    const playerInput = $("#storage-player-gb");
    if (playerInput) playerInput.value = playerSlider.value;
    updateStorageLimitSlider(playerSlider);
  });
  playerSlider?.addEventListener("change", () => {
    void saveStorageLimits({ playerGB: Number(playerSlider.value) });
  });
  document.querySelectorAll("[data-storage-use]").forEach((button) => button.addEventListener("click", () => {
    const gb = Math.floor((Number(button.dataset.bytes) / 1024 ** 3) * 100) / 100;
    if (gb > 0) void saveStorageLimits({ [button.dataset.storageUse === "player" ? "playerGB" : "clipGB"]: gb });
  }));
  $("#storage-refresh")?.addEventListener("click", () => { void renderSettingsStorage(); });
  $("#storage-player-clear")?.addEventListener("click", async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    let ownerLease = null;
    try {
      const reviewedSource = state.currentSource;
      const reviewedLoad = playbackLoadRequestId;
      if (!(await confirmDialog({ title: "Clear downloaded videos?", text: "Stop the current torrent playback and remove its downloaded video and unused playback cache. Library entries and saved clips are kept. Downloads used by another playback remain protected.", confirmLabel: "Clear downloaded videos" }))) return;
      if (reviewedSource !== state.currentSource || reviewedLoad !== playbackLoadRequestId) {
        setToolStatus("#storage-status", "Playback changed. Confirm the clear again for the current selection.", true);
        return;
      }
      ownerLease = stopTorrentForStorageClear() || pendingStorageClearLease;
      pendingStorageClearLease = ownerLease;
      const payload = { confirmClearDownloads: true, ownerLease };
      const result = await postJson("/api/storage/clear-player", payload);
      const freed = Number(result.freedBytes) || 0;
      paintStorageReport(result.report);
      const remaining = Number(result.remainingBytes ?? result.report?.player?.usedBytes) || 0;
      if (remaining === 0) pendingStorageClearLease = null;
      setToolStatus("#storage-status", remaining > 0
        ? "Cleared " + formatStorage(freed) + ". " + formatStorage(remaining) + " remains in use or could not be deleted."
        : freed > 0 ? "Cleared " + formatStorage(freed) + " of downloaded videos." : "No downloaded videos remain.");
    } catch (error) {
      setToolStatus("#storage-status", error.message || "Couldn't clear downloaded videos", true);
    } finally {
      if (button.isConnected) button.disabled = false;
    }
  });
  $("#storage-leftovers-clear")?.addEventListener("click", async (event) => {
    const size = $("#storage-leftovers-title")?.textContent || "the leftover downloads";
    const button = event.currentTarget;
    if (!(await confirmDialog({ title: `Delete ${size}?`, text: "These are downloads from earlier runs; nothing uses them.", confirmLabel: "Delete" }))) return;
    button.disabled = true;
    try {
      const result = await postJson("/api/storage/clear-leftovers", {});
      paintStorageReport(result.report);
      setToolStatus("#storage-status", result.freedBytes > 0
        ? "Cleared " + formatStorage(result.freedBytes) + " of leftover downloads."
        : "Nothing to clear.");
    } catch (error) {
      setToolStatus("#storage-status", error.message || "Couldn't delete the leftovers", true);
    } finally {
      if (button.isConnected) button.disabled = false;
    }
  });
}
