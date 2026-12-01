// The player's subtitle, source and audio menus.
import { escapeHtml } from "../ui/ui.js";
import { normalizeAudioMode, planCompatibleAudio } from "../../shared/media/audio-policy.js";
import { frame, state, video } from "../../app.js";
import { $ as app$ } from "../app/dom.js";
import {
  absolutePlaybackSeconds, capturePlayerDecoderRollbackReceipt, clearPlayerControlsHideTimer,
  openTranscodeAt, playerDecoderRollbackReceiptCurrent, playerIsPlaying,
  restartTranscodeAt, resumePlayback, revealPlayerControls, schedulePlayerControlsHide,
  setPlayerLoading, stopPlayerLoadingAnimation, usesDesktopPlayerControls,
} from "./player-core.js";
import {
  currentSourceTracks, normalizeTrackLanguage, preferredSourceTracks, rememberSeriesAudioTrack,
} from "./player-tracks.js";
import { renderSubtitles, renderTracks, subtitleRenderMemo, trackLanguageName } from "./subtitle-display.js";
import {
  embeddedSubtitleImportKey, embeddedSubtitleImports, embeddedSubtitleLabel,
  renderEmbeddedSubtitleControls,
} from "./embedded-subtitles.js";
import { resetAudioSync, scheduleAudioSync, updatePlayerSyncStatus } from "./audio-sync.js";
import { floatingDesktopWindow } from "./floating-player.js";
import { cancelPhoneTimelineScrub } from "./phone-seek-lifecycle.js";
import { sourceVideoQuality, sourceQualityAdmitted, qualityLabel } from "./video-quality-intent.js";
import { playLibraryEpisode, playbackLoadRequestId } from "./torrent-playback.js";
import { currentChapterSources, librarySourceDetails } from "../library/library-data.js";

// Document PiP moves the live #video-frame into a different Document. The
// original event listeners travel with that DOM, but document.querySelector
// from the opener cannot find its menus. Resolve the live frame first; only
// dialogs and Watch-only nodes live outside it.
const $ = selector => frame?.querySelector?.(selector) || app$(selector);

const storedAudioMode = localStorage.getItem("lvl-audio-output-mode");
const legacySurroundMode = localStorage.getItem("lvl-surround-output");
export let audioOutputMode = ["auto", "stereo", "surround"].includes(storedAudioMode) ? storedAudioMode
  : legacySurroundMode === "0" ? "stereo" : legacySurroundMode === "1" ? "surround" : "auto";
// Session-only language intent; never rewrite a user's saved Language/Learning preferences.
export let preferredAudioLanguage = "";

// One live menu per element, including adoption into document PiP.
// Owner changes retire every old node and action.
const menuViews = new WeakMap();
const objectIds = new WeakMap();
let objectSerial = 0;
function objectKey(value) {
  if (!value || typeof value !== "object") return JSON.stringify([typeof value, String(value)]);
  if (!objectIds.has(value)) objectIds.set(value, ++objectSerial);
  return String(objectIds.get(value));
}
function menuOwner() {
  return { source: state.currentSource, probe: state.currentMediaProbe, loadId: playbackLoadRequestId };
}
function sameMenuOwner(a, b) {
  return !!a && a.source === b.source && a.probe === b.probe && a.loadId === b.loadId;
}
function ownedMenuView(menu) {
  const view = menuViews.get(menu);
  return view && !menu.hidden && sameMenuOwner(view.owner, menuOwner()) ? view : null;
}
function menuRow(key, html, action = null, revision = null) { return { key, html, action, revision }; }
function newMenuNode(menu, html) {
  const template = menu.ownerDocument.createElement("template");
  template.innerHTML = html.trim();
  if (template.content.children.length !== 1) throw new Error("Player menu row must have one root");
  return template.content.firstElementChild;
}
function reconcileMenu(menu, owner, rows) {
  const prior = menuViews.get(menu);
  const reusable = sameMenuOwner(prior?.owner, owner);
  const previous = reusable ? prior.rows : new Map();
  const counts = new Map();
  rows = rows.map(row => {
    const n = counts.get(row.key) || 0;
    counts.set(row.key, n + 1);
    return { ...row, key: JSON.stringify([row.key, n]) };
  });
  if (reusable && rows.length === previous.size && rows.length === menu.children.length) {
    let index = 0, unchanged = true;
    for (const [key, old] of previous) {
      const row = rows[index];
      if (key !== row.key || old.html !== row.html || old.revision !== row.revision || menu.children[index] !== old.node) {
        unchanged = false;
        break;
      }
      index++;
    }
    if (unchanged) return false;
  }
  const next = new Map(), actions = new WeakMap();
  const active = reusable ? menu.ownerDocument.activeElement : null;
  let focusKey = null;
  if (active) for (const [key, row] of previous) {
    if (row.node === active || row.node.contains(active)) { focusKey = key; break; }
  }
  let changed = !reusable;
  for (const row of rows) {
    const old = previous.get(row.key);
    const node = old?.html === row.html && old.revision === row.revision && old.node.parentNode === menu
      ? old.node : newMenuNode(menu, row.html);
    if (old?.node !== node) changed = true;
    next.set(row.key, { ...row, node });
    if (row.action) actions.set(node, row.action);
  }
  const wanted = new Set([...next.values()].map(r => r.node));
  for (const node of [...menu.children]) if (!wanted.has(node)) { node.remove(); changed = true; }
  let cursor = menu.firstElementChild;
  for (const row of next.values()) {
    if (cursor === row.node) cursor = cursor.nextElementSibling;
    else { menu.insertBefore(row.node, cursor); changed = true; }
  }
  menuViews.set(menu, { owner, rows: next, actions });
  // Restore focus only to the same logical action within the same owner.
  if (focusKey && !menu.hidden && menu.ownerDocument.activeElement !== active &&
      (!menu.ownerDocument.activeElement || menu.ownerDocument.activeElement === menu.ownerDocument.body)) {
    const row = next.get(focusKey)?.node;
    const replacement = row && (row.matches("button,select,summary") ? row : row.querySelector("button,select,summary"));
    if (replacement && !replacement.disabled) replacement.focus({ preventScroll: true });
  }
  return changed;
}
function setMenuTooltip(node, value) {
  if (node && node.getAttribute("data-tooltip") !== value) node.setAttribute("data-tooltip", value);
}
const menuLanguageLabels = new Map();
function menuLanguageName(language) {
  const code = normalizeTrackLanguage(language);
  if (menuLanguageLabels.has(code)) return menuLanguageLabels.get(code);
  const label = trackLanguageName(code);
  if (menuLanguageLabels.size >= 128) menuLanguageLabels.delete(menuLanguageLabels.keys().next().value);
  menuLanguageLabels.set(code, label);
  return label;
}
// Cache only the visible label inputs, not whole library grouping or episode data.
const sourceMenuLabels = new WeakMap();
function sourceMenuLabel(entry, episode) {
  const meta = entry.sourceMeta;
  const fields = [entry.rawName, episode.name, meta?.releaseName, meta?.provider, meta?.quality, meta?.peers];
  const arrays = [meta?.providers, meta?.audioLanguages];
  const scalar = value => value == null || ["string","number","boolean"].includes(typeof value);
  const safe = (meta == null || typeof meta === "object") && fields.every(scalar) &&
    arrays.every(a => a == null || Array.isArray(a) && a.every(scalar));
  const key = safe ? JSON.stringify([fields.map(v => [typeof v, String(v)]),
    arrays.map(a => Array.isArray(a) ? a.map(v => [typeof v, String(v)]) : [typeof a, String(a)])]) : null;
  let episodes = sourceMenuLabels.get(entry);
  if (!episodes) { episodes = new WeakMap(); sourceMenuLabels.set(entry, episodes); }
  const old = episodes.get(episode);
  if (key !== null && old?.key === key) return old.label;
  const details = librarySourceDetails(entry, episode);
  const label = { title: details.releaseName,
    meta: [details.providers, details.quality !== "UNKNOWN" ? details.quality : "", details.voices,
      details.peers ? details.peers + " peers" : null].filter(Boolean).join(", ") };
  if (key !== null) episodes.set(episode, { key, label });
  else episodes.delete(episode);
  return label;
}

export function closePlayerPopovers(except = null) {
  let closed = false;
  const speedMenu = $("#player-speed-menu");
  if (speedMenu && speedMenu !== except) {
    closed ||= !speedMenu.hidden;
    speedMenu.hidden = true;
    $("#speed-select")?.setAttribute("aria-expanded", "false");
  }
  ["#player-source-menu", "#player-audio-menu", "#player-subtitle-menu"].forEach((selector) => {
    const node = $(selector);
    if (node && node !== except) {
      closed ||= !node.hidden;
      node.hidden = true;
      if (selector === "#player-subtitle-menu") {
        $("#player-toggle-subs")?.setAttribute("aria-expanded", "false");
        $("#floating-player-captions")?.setAttribute("aria-expanded", "false");
      }
    }
  });
  // Outside clicks and Escape must release the idle hold. Do not reset
  // the timer on unrelated document clicks when no menu was open.
  if (closed && usesDesktopPlayerControls()) schedulePlayerControlsHide();
}

export function renderPlayerSubtitleMenu() {
  const menu = $("#player-subtitle-menu");
  if (!menu) return false;
  const owner = menuOwner();
  const embedded = (owner.probe?.subtitleTracks || []).filter(track =>
    track?.textBased && Number.isInteger(Number(track.streamIndex)));
  const attached = preferredSourceTracks();
  const importedByStream = new Map();
  for (const item of attached) {
    const stream = Number(item.embeddedStreamIndex);
    if (!importedByStream.has(stream)) importedByStream.set(stream, item);
  }
  const renderRow = (label, description, active, attrs, action) =>
    '<button type="button" role="menuitem" class="player-popover-row' + (active ? ' is-active' : '') + '" ' + attrs +
      '><div><strong>' + escapeHtml(label) + '</strong><small>' + escapeHtml(description) + '</small></div><span>' + escapeHtml(action) + '</span></button>';
  const rows = [
    menuRow("caption-head", '<div class="player-popover-head"><span>Captions</span><button type="button" class="player-caption-customize" role="menuitem" data-caption-customize>Customize</button></div>'),
    menuRow("caption-off", renderRow("All captions", "Hide every subtitle overlay", !state.subtitlesVisible, "data-caption-off", state.subtitlesVisible ? "Hide all" : "Hidden")),
  ];
  if (embedded.length) {
    rows.push(menuRow("embedded-head", '<div class="player-popover-head"><span>Embedded in video</span></div>'));
    for (const [index, track] of embedded.entries()) {
      const stream = Number(track.streamIndex);
      const imported = importedByStream.get(stream);
      const active = state.subtitlesVisible && Boolean(imported?.visible);
      const loading = embeddedSubtitleImports.has(embeddedSubtitleImportKey(owner.source, stream));
      rows.push(menuRow("embedded:" + objectKey(track) + ":" + objectKey(track.streamIndex),
        renderRow(embeddedSubtitleLabel(track, index), menuLanguageName(track.language),
          active, 'data-caption-embedded="' + stream + '"', active ? "Hide" : loading ? "Loading…" : "Show"),
        null, objectKey(imported)));
    }
  }
  const added = attached.filter(track => track.origin !== "embedded");
  if (added.length) {
    rows.push(menuRow("added-head", '<div class="player-popover-head"><span>Added tracks</span></div>'));
    for (const track of added) {
      const active = state.subtitlesVisible && track.visible;
      rows.push(menuRow("track:" + objectKey(track), renderRow(track.label, menuLanguageName(track.language), active,
        'data-caption-track="' + escapeHtml(track.id) + '" aria-pressed="' + active + '"', active ? "Hide" : "Show")));
    }
  }
  return reconcileMenu(menu, owner, rows);
}
// The existing app.js caption action validator remains authoritative.
export function refreshOpenPlayerSubtitleMenu() {
  const menu = $("#player-subtitle-menu");
  if (!menu || menu.hidden) return;
  if (!ownedMenuView(menu)) { closePlayerPopovers(); return; }
  // Identical markup can acquire a new valid action after duplicate/invalid metadata is repaired.
  renderPlayerSubtitleMenu();
  const EventType = menu.ownerDocument.defaultView?.Event;
  if (EventType) menu.dispatchEvent(new EventType("lvl:caption-menu-rows"));
}

export function openPlayerSubtitleManager() {
  closePlayerPopovers();
  renderTracks();
  renderEmbeddedSubtitleControls();
  $("#player-subtitle-dialog")?.showModal();
}

const sourceMenuWired = new WeakSet();
function wireSourceMenu(menu) {
  if (sourceMenuWired.has(menu)) return;
  sourceMenuWired.add(menu);
  menu.addEventListener("click", event => {
    const view = ownedMenuView(menu);
    const button = event.target?.closest?.("[data-source-index]");
    const action = button && view?.actions.get(button);
    if (!action || !menu.contains(button) || button.disabled) return;
    // A removed/replaced/reindexed entry cannot be selected from an old menu.
    const matches = currentChapterSources().filter(({ entry, episode }) =>
      entry.id === action.id && Number(episode.fileIndex) === action.index);
    if (matches.length !== 1 || matches[0].entry !== action.entry || matches[0].episode !== action.episode
      || !sameMenuOwner(view.owner, menuOwner())) return;
    const resumeAtSeconds = absolutePlaybackSeconds();
    menu.hidden = true;
    if (usesDesktopPlayerControls()) schedulePlayerControlsHide();
    void playLibraryEpisode(action.id, action.index, { resumeAtSeconds, qualityIntent: sourceVideoQuality(view.owner.source) });
  });
}
export function renderPlayerSourceMenu() {
  const menu = $("#player-source-menu");
  if (!menu) return;
  const owner = menuOwner();
  const sources = currentChapterSources();
  const modeLabel = qualityLabel(sourceVideoQuality(owner.source));
  setMenuTooltip($("#player-source-switcher"), sources.length > 1 ? "Video sources (" + sources.length + ")" : "Video source");
  const rows = [menuRow("source-head", '<div class="player-popover-head"><span>Video sources · ' + escapeHtml(modeLabel) + '</span><span>' + (sources.length || 1) + '</span></div>')];
  if (!sources.length) {
    rows.push(menuRow("source-empty", '<div class="player-popover-row is-active"><div><strong>' + escapeHtml(owner.source?.title || "Current source") + '</strong><small>No other sources are saved for this chapter.</small></div><span>Playing</span></div>'));
  } else for (const [index, { entry, episode }] of sources.entries()) {
    const label = sourceMenuLabel(entry, episode);
    const fileIndex = Number(episode.fileIndex);
    const active = entry.id === owner.source?.libraryId && fileIndex === Number(owner.source?.fileIndex);
    const key = JSON.stringify(["source", objectKey(entry), objectKey(episode), entry.id, fileIndex]);
    rows.push(menuRow(key, '<button class="player-popover-row' + (active ? ' is-active' : '') + '" type="button" data-source-index="' + index + '">' +
      '<div><strong>' + escapeHtml(label.title) + '</strong><small>' + escapeHtml(label.meta) + '</small></div><span>' +
      (active ? "Playing" : "Switch") + '</span></button>', { entry, episode, id: entry.id, index: fileIndex }));
  }
  if (!sameMenuOwner(owner, menuOwner())) return;
  reconcileMenu(menu, owner, rows);
  wireSourceMenu(menu);
}

function audioTrackLabel(track, index) {
  const language = String(track?.language || "").toUpperCase();
  const title = String(track?.title || "").trim();
  const codec = String(track?.codec || "audio").toUpperCase();
  const channels = Number(track?.channels) > 0 ? `${track.channels}ch` : "";
  return {
    title: title || (language ? `${language} audio` : `Audio ${index + 1}`),
    meta: [language, codec, channels].filter(Boolean).join(", "),
  };
}

function renderAudioPlaybackDetails() {
  const media = state.currentMediaProbe;
  const track = media?.audioTracks?.[state.selectedAudioTrack] || media?.audioTracks?.[0] || media?.audio;
  if (!media || !track) return '<p class="player-audio-info-note">Audio details are not available for this source.</p>';
  const converted = video.dataset.mode === "transcode";
  const audio = converted ? planCompatibleAudio(track, {
    audioMode: audioOutputMode, startSeconds: state.transcodeRequestedStartSeconds,
  }) : null;
  const bitrate = (value) => Number(value) > 0 ? `${Math.round(Number(value) / 1000)} kbps` : "Unknown";
  const channels = (value) => Number(value) > 0 ? `${value} channels` : "Unknown";
  const originalCodec = String(track.codec || "Unknown").toUpperCase();
  const outputCodec = converted ? String(audio.outputCodec || "Unknown").toUpperCase() : originalCodec;
  const source = [track.language?.toUpperCase(), originalCodec, channels(track.channels), bitrate(track.bitRate)].filter(Boolean).join(" - ");
  const output = [outputCodec, channels(converted ? audio.channels : track.channels), converted && audio.codec !== "copy" ? `${audio.bitRate.replace("k", " kbps")} target` : "Original encoded stream"].join(" - ");
  const videoMode = converted ? (state.transcodeContext?.forceH264 ? "Video conversion" : state.transcodeContext?.copyVideo ? "Video remux (planned)" : "Video conversion (planned)") : "Direct playback";
  const resolution = media.video?.width && media.video?.height ? `${media.video.width}×${media.video.height}` : "Unknown resolution";
  const hdr = media.video?.colorTransfer ? ` - ${String(media.video.colorTransfer).toUpperCase()} source transfer` : "";
  const dvProfile = media.video?.dolbyVision?.profile;
  const dvNote = Number.isInteger(dvProfile) ? ` - Dolby Vision P${dvProfile} source (DV enhancements not verified)` : "";
  const originalVideo = String(media.video?.codec || "Unknown").toUpperCase();
  const videoCopied = !converted || (state.transcodeContext?.copyVideo && !state.transcodeContext?.forceH264);
  const outputVideo = videoCopied ? `${originalVideo} encoded video retained (planned)`
    : `H.264 conversion (planned)${hdr ? " - SDR BT.709 target" : ""}`;
  return `<dl class="player-audio-info-grid">
    <dt>Source</dt><dd>${escapeHtml(String(media.format || "Unknown container"))} - ${escapeHtml(originalVideo)} - ${escapeHtml(resolution)}${escapeHtml(hdr)}${escapeHtml(dvNote)}</dd>
    <dt>Audio track</dt><dd>${escapeHtml(source)}</dd>
    <dt>Playback path</dt><dd>${escapeHtml(videoMode)}</dd>
    <dt>Video output</dt><dd>${escapeHtml(outputVideo)}</dd>
    <dt>Audio output</dt><dd>${escapeHtml(output)}</dd>
  </dl>`;
}

const audioMenuWired = new WeakSet();
function audioRowIdentity(track) {
  // The stream ordinal/identity can change in place on a refreshed probe.
  return JSON.stringify([objectKey(track), objectKey(track?.streamIndex), objectKey(track?.index)]);
}
function wireAudioMenu(menu) {
  if (audioMenuWired.has(menu)) return;
  audioMenuWired.add(menu);
  menu.addEventListener("click", event => {
    const view = ownedMenuView(menu);
    const button = event.target?.closest?.("[data-audio-index]");
    const action = button && view?.actions.get(button);
    if (!action || !menu.contains(button) || button.disabled) return;
    const { source, probe } = view.owner;
    const { index, track } = action;
    if (!track || !Number.isInteger(index) || probe?.audioTracks?.[index] !== track
      || audioRowIdentity(track) !== action.identity) return;
    menu.hidden = true;
    if (usesDesktopPlayerControls()) schedulePlayerControlsHide();
    // A click on the currently playing Original/Dub track is still an explicit
    // preference. Store it even when no transcode/switch is necessary.
    if (index === state.selectedAudioTrack) {
      const pending = activeAudioSwitch;
      if (pending?.source === source && pending.probe === probe
        && pending.requestedContext === state.transcodeContext && pending.index === index)
        pending.remember = true;
      else rememberSeriesAudioTrack(track, index);
      return;
    }
    void switchAudioTrack(index, { remember: true });
  });
  menu.addEventListener("change", event => {
    const view = ownedMenuView(menu), select = event.target;
    if (!view || select !== menu.querySelector("#player-audio-output-mode")) return;
    const { source, probe } = view.owner;
    const tracks = probe?.audioTracks;
    const mode = view.actions.get(select.closest(".player-audio-mode"));
    if (!mode || !Array.isArray(tracks) || tracks.length !== mode.tracks.length ||
      !tracks.every((track, index) => index in mode.tracks && mode.tracks[index] === track) ||
      !mode.tracks.every((track, index) => index in tracks && tracks[index] === track) ||
      JSON.stringify(tracks.map(audioRowIdentity)) !== mode.identity) return;
    const selected = tracks[state.selectedAudioTrack];
    const next = normalizeAudioMode(select.value);
    if (next === audioOutputMode) return;
    audioOutputMode = next;
    localStorage.setItem("lvl-audio-output-mode", next);
    const at = absolutePlaybackSeconds();
    const pending = activeAudioSwitch;
    if (pending?.source === source && pending.probe === probe
      && pending.requestedContext === state.transcodeContext && pending.index === state.selectedAudioTrack) {
      void switchAudioTrack(pending.index, { force: true, remember: pending.remember });
    } else if (video.dataset.mode === "transcode") void restartTranscodeAt(at, { wasPlaying: playerIsPlaying() });
    else if (video.dataset.mode === "torrent-direct" && source?.sessionId && source.fileIndex != null && next === "stereo" && Number(selected?.channels) > 2) {
      void switchAudioTrack(state.selectedAudioTrack, { force: true });
    }
    renderPlayerAudioMenu();
  });
}
const audioDetailsMarkup = new WeakMap();
export function renderPlayerAudioMenu() {
  const menu = $("#player-audio-menu");
  if (!menu) return;
  const owner = menuOwner();
  const tracks = Array.isArray(owner.probe?.audioTracks) ? owner.probe.audioTracks : [];
  const rows = [menuRow("audio-head", '<div class="player-popover-head"><span>Audio tracks</span><span>' + tracks.length + '</span></div>')];
  if (!tracks.length) {
    setMenuTooltip($("#player-audio-switcher"), "Audio track");
    rows.push(menuRow("audio-empty", '<div class="player-popover-row"><div><strong>No audio track found</strong><small>This video may be silent, or its details couldn&#39;t be read.</small></div><span>—</span></div>'));
  } else {
    const activeAudioLabel = audioTrackLabel(tracks[state.selectedAudioTrack] || tracks[0], state.selectedAudioTrack || 0);
    setMenuTooltip($("#player-audio-switcher"), "Audio: " + activeAudioLabel.title);
    const identity = JSON.stringify(tracks.map(audioRowIdentity));
    rows.push(menuRow("audio-mode", '<label class="player-audio-mode">Audio output <select id="player-audio-output-mode" aria-label="Audio output mode">' +
      '<option value="auto">Auto - best compatible</option><option value="stereo">Stereo</option><option value="surround">Up to 5.1</option></select></label>',
      { tracks: tracks.slice(), identity }, identity));
    for (const [index, track] of tracks.entries()) {
      if (!(index in tracks)) continue;
      const label = audioTrackLabel(track, index);
      const active = index === state.selectedAudioTrack;
      rows.push(menuRow(JSON.stringify(["audio", objectKey(track), index]), '<button class="player-popover-row' + (active ? ' is-active' : '') + '" type="button" data-audio-index="' + index + '">' +
        '<div><strong>' + escapeHtml(label.title) + '</strong><small>' + escapeHtml(label.meta) + '</small></div><span>' + (active ? "Playing" : "Use") + '</span></button>',
        { index, track, identity: audioRowIdentity(track) }, audioRowIdentity(track)));
    }
    rows.push(menuRow("audio-info", '<details class="player-audio-info"><summary>Playback information</summary></details>'));
  }
  const oldDetailsOpen = Boolean(menu.querySelector(".player-audio-info")?.open);
  reconcileMenu(menu, owner, rows);
  if (tracks.length) {
    const select = menu.querySelector("#player-audio-output-mode");
    if (select.value !== audioOutputMode) select.value = audioOutputMode;
    const details = menu.querySelector(".player-audio-info");
    if (details.open !== oldDetailsOpen) details.open = oldDetailsOpen;
    const html = renderAudioPlaybackDetails();
    if (audioDetailsMarkup.get(details) !== html) {
      const old = details.firstElementChild?.nextElementSibling;
      const node = newMenuNode(menu, html);
      if (old) old.replaceWith(node); else details.append(node);
      audioDetailsMarkup.set(details, html);
    }
  }
  wireAudioMenu(menu);
}

let audioTrackSwitchGeneration = 0;
let activeAudioSwitch = null;
export async function switchAudioTrack(index, { force = false, remember = false, forceCompatibilityVideo = false, refineVideoRoute = false } = {}) {
  const source = state.currentSource;
  if (!source?.sessionId || source.fileIndex === null || source.fileIndex === undefined
    || !sourceQualityAdmitted(source)) return;
  const probe = state.currentMediaProbe;
  const tracks = Array.isArray(probe?.audioTracks) ? probe.audioTracks : [];
  // Late verified video routing also applies to genuinely silent sources.
  const silentRefinement = refineVideoRoute && force && Array.isArray(probe?.audioTracks)
    && tracks.length === 0 && index === 0;
  if (!tracks[index] && !silentRefinement) return;
  if (!force && index === state.selectedAudioTrack && video.dataset.mode === "transcode") return;
  cancelPhoneTimelineScrub();
  const wasPlaying = playerIsPlaying();
  const target = absolutePlaybackSeconds();
  // While a prior audio preflight is outstanding, its track/context describe
  // an intention. Inherit its rollback baseline only while the exact decoder
  // assignment is unchanged. A newly installed source needs a fresh baseline.
  const predecessor = activeAudioSwitch;
  const inherits = predecessor?.source === source && predecessor.probe === probe
    && predecessor.requestedContext === state.transcodeContext
    && predecessor.previous.src === video.src
    && predecessor.previous.loadGeneration === video.__lvlLoadGeneration;
  const previous = inherits ? predecessor.previous : {
    track: state.selectedAudioTrack,
    language: preferredAudioLanguage,
    context: state.transcodeContext,
    mode: video.dataset.mode,
    src: video.src,
    loadGeneration: video.__lvlLoadGeneration,
    decoderReceipt: capturePlayerDecoderRollbackReceipt(),
    // Native fallback remains independently fenced. Blob rollback requires
    // the exact producer attachment receipt returned by the core preflight.
    retained: !state.pendingSeek && Boolean(video.src) && !video.src.startsWith("blob:")
      && video.currentSrc === video.src && video.readyState >= 2 && !video.error,
  };
  // The new transcode can fail its keyframe preflight without replacing the
  // existing video. resetAudioSync() invalidates the old dub's timing while
  // switching, so retain it until the new stream is actually accepted.
  const previousSubtitleSync = inherits ? predecessor.previousSubtitleSync : currentSourceTracks().filter((track) => !track.exactMedia).map((track) => ({
    track,
    syncMode: track.syncMode,
    syncSource: track.syncSource,
    syncAnchors: (track.syncAnchors || []).map((anchor) => ({ ...anchor })),
    audioSync: track.audioSync ? { ...track.audioSync } : undefined,
    syncFollowsId: track.syncFollowsId,
    syncFollowing: track.syncFollowing,
    syncRejected: track.syncRejected,
  }));
  const generation = ++audioTrackSwitchGeneration;
  let rollbackPlayIntent = null;
  let rollbackDecoder = null;
  state.selectedAudioTrack = index;
  if (tracks[index]) preferredAudioLanguage = String(tracks[index].language || "").trim().toLowerCase();
  const baseUrl = `/api/torrents/${encodeURIComponent(source.sessionId)}/files/${source.fileIndex}/transcode`;
  const autoCompatibility = sourceVideoQuality(source) === "auto" && forceCompatibilityVideo === true;
  const requestedContext = { baseUrl, sessionId: source.sessionId, fileIndex: source.fileIndex, audioIndex: index,
    copyVideo: sourceVideoQuality(source) === "original" || (sourceVideoQuality(source) === "auto"
      && !autoCompatibility && (video.dataset.mode === "torrent-direct" || Boolean(state.transcodeContext?.copyVideo))),
    forceH264: sourceVideoQuality(source) === "h264" || (sourceVideoQuality(source) === "auto" && (autoCompatibility || Boolean(state.transcodeContext?.forceH264))) };
  const transaction = { source, probe, index, requestedContext, previous, previousSubtitleSync, remember };
  activeAudioSwitch = transaction;
  state.transcodeContext = requestedContext;
  video.dataset.mode = "transcode";
  setPlayerLoading(22, refineVideoRoute ? "Updating video format" : "Switching audio",
    tracks[index] ? audioTrackLabel(tracks[index], index).title : "");
  resetAudioSync();
  const opened = await openTranscodeAt(target, {
    wasPlaying,
    rollbackDecoder: previous.decoderReceipt,
    onPreflightFailure: (failure) => {
      rollbackPlayIntent = failure.wasPlaying;
      rollbackDecoder = failure.retainedDecoder;
    },
  });
  // Verification can fail before the old media URL changes (for example a
  // copied HDR seek whose source clock cannot be proven). Keep the actual
  // audible dub in the menu and the next-seek transcode context. A stale
  // request must never roll back a later audio selection or active seek.
  const owns = activeAudioSwitch === transaction && generation === audioTrackSwitchGeneration
    && state.currentSource === source && state.currentMediaProbe === probe
    && state.transcodeContext === requestedContext && state.selectedAudioTrack === index;
  if (activeAudioSwitch === transaction) activeAudioSwitch = null;
  if (!owns) return;
  let rolledBack = false;
  const retainedMse = !opened && previous.decoderReceipt && rollbackDecoder === previous.decoderReceipt
    && playerDecoderRollbackReceiptCurrent(previous.decoderReceipt);
  if (!opened && rollbackPlayIntent !== null && (previous.retained || retainedMse)
    && !state.pendingSeek && video.src === previous.src && video.currentSrc === previous.src
    && video.__lvlLoadGeneration === previous.loadGeneration && video.readyState >= 2 && !video.error) {
    rolledBack = true;
    state.selectedAudioTrack = previous.track;
    preferredAudioLanguage = previous.language;
    state.transcodeContext = previous.context;
    video.dataset.mode = previous.mode;
    resetAudioSync();
    for (const saved of previousSubtitleSync) {
      if (!currentSourceTracks().includes(saved.track)) continue;
      Object.assign(saved.track, {
        syncMode: saved.syncMode, syncSource: saved.syncSource,
        syncAnchors: saved.syncAnchors, audioSync: saved.audioSync,
        syncFollowing: saved.syncFollowing, syncRejected: saved.syncRejected,
      });
      if (saved.syncFollowsId === undefined) delete saved.track.syncFollowsId;
      else saved.track.syncFollowsId = saved.syncFollowsId;
    }
    subtitleRenderMemo.key = "";
    renderSubtitles();
    updatePlayerSyncStatus();
    // The attempted stream was never installed: drop its fatal loader and
    // restore the original stream only if the user still wants it playing.
    const overlay = $("#video-loading");
    if (overlay) {
      overlay.classList.remove("is-error");
      overlay.hidden = true;
    }
    stopPlayerLoadingAnimation();
    state.loadingProgress = 100;
    if (rollbackPlayIntent === true && video.paused) resumePlayback();
  }
  const installed = opened && video.__lvlLoadGeneration !== previous.loadGeneration;
  if (installed && transaction.remember && tracks[index])
    rememberSeriesAudioTrack(tracks[index], index, source);
  // An old async audio preflight can finish after B selects another track or
  // playback source. Never let A schedule a fresh audio-sync job or redraw
  // B's menu after its exact switch owner has retired.
  renderPlayerAudioMenu();
  if (installed || rolledBack) scheduleAudioSync(3000);
  return Boolean(installed);
}

export function togglePlayerSubtitleMenu(event) {
  event.stopPropagation();
  if (!$("#view-watch")?.classList.contains("is-floating") && !floatingDesktopWindow) revealPlayerControls();
  const menu = $("#player-subtitle-menu");
  const opening = menu.hidden;
  closePlayerPopovers(opening ? menu : null);
  menu.hidden = !opening;
  $("#player-toggle-subs").setAttribute("aria-expanded", String(opening));
  $("#floating-player-captions")?.setAttribute("aria-expanded", String(opening));
  if (opening) {
    renderPlayerSubtitleMenu();
    clearPlayerControlsHideTimer();
  } else schedulePlayerControlsHide();
}
