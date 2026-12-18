// Explicit, volatile, single-element pause diagnostics. No native or prototype
// changes while disabled; no polling, frame callbacks, network, storage or content.
// An observation is a diagnostic, not an instruction to resume playback.
const active = new WeakMap();
const reasons = new Set([
  "source-frame-clear", "torrent-seek-wait", "media-source-replace",
  "indexed-seek-open", "indexed-frame-paused-intent", "indexed-gap-lookup",
  "progressive-seek-open", "progressive-frame-paused-intent", "warm-frame-paused-intent",
  "retained-copy-paused-intent", "transcode-open", "copy-preflight-failed",
  "transcode-frame-paused-intent", "muted-autoplay-failed", "gesture-play-failed",
  "exact-start-watchdog", "paused-start-play-failed", "exact-start-play-failed",
  "preroll-watchdog", "queued-transcode-seek", "alternate-toggle-pause", "toggle-pause",
  "popup-suspend", "alternate-late-play-rejected", "unadmitted-play-rejected",
  "priming-media-error", "priming-ended", "pending-toggle-intent", "pending-resume-intent",
  "alternate-resume-intent", "resume-request", "preroll-pause-event-intent",
  "pause-grace-cleared-intent", "subtitle-cue-auto-pause",
  "video-route-refused", "video-route-changed", "unadmitted-playing-rejected",
  "storage-recovery-pause", "settings-watch-suspend", "settings-watch-hidden-play",
]);
const MAX_ROWS = 512;
const safeNumber = v => typeof v === "number" && Number.isFinite(v) ? v : null;
const safeInt = v => Number.isSafeInteger(v) && v >= 0 ? v : null;
const bool = v => typeof v === "boolean" ? v : null;

function stackSites() {
  // Only fixed, audited source filenames and numeric coordinates may leave
  // this function. Never retain the stack, URL, query or dynamic function name.
  const stack = String(new Error().stack || "");
  const sites = [];
  for (const line of stack.split("\n")) {
    const m = /\/frontend\/(player\/(?:floating-player|torrent-playback|subtitle-display|player-core)|phone\/(?:android-bridge|player-controls))\.js:(\d{1,8}):(\d{1,8})(?:\)|\s|$)/.exec(line);
    if (m) sites.push({ module: m[1], line: Number(m[2]), column: Number(m[3]) });
    const root = /\/app\.js:(\d{1,8}):(\d{1,8})(?:\)|\s|$)/.exec(line);
    if (root) sites.push({ module: "app", line: Number(root[1]), column: Number(root[2]) });
    if (sites.length >= 6) break;
  }
  return sites;
}

export function pauseWithReason(video, reason) {
  video.__lvlTorrentPauseReason?.(reason);
  const trace = active.get(video);
  if (!trace) return video.pause();
  return trace.withReason(reason, () => video.pause());
}

export function notePauseIntent(video, reason) {
  active.get(video)?.note(reason);
}

// getContext returns *live references* and numeric state. References and raw
// media URLs are used solely to compare the current owner in memory; rows
// contain only ephemeral ordinals. The comparison tuple is replaced whenever
// ownership changes. There is no history of source URLs.
export function armPauseProvenance({ video, getContext, doc = video?.ownerDocument,
  clock = () => performance.now() } = {}) {
  if (!video || typeof video.pause !== "function" || typeof getContext !== "function"
    || active.has(video)) return false;
  const original = video.pause;
  const own = Object.getOwnPropertyDescriptor(video, "pause");
  if (own && !own.configurable) return false;
  let rows = [], lost = 0, seq = 0, failed = false, retired = false, reason = null;
  let owner = null, ownerId = 0, nextRef = 0, candidate = null;
  const refs = new WeakMap(), listeners = [];
  const ref = value => {
    if (!value || (typeof value !== "object" && typeof value !== "function")) return null;
    if (!refs.has(value)) refs.set(value, ++nextRef);
    return refs.get(value);
  };
  function sample() {
    const c = getContext();
    const tuple = [c.source, c.context, c.remux, c.loadId, video.__lvlLoadGeneration,
      video.src, video.currentSrc, c.audioIndex, c.selectedAudio, c.audioMode,
      c.source?.sessionId, c.source?.fileIndex, c.source?.libraryId,
      c.context?.sessionId, c.context?.fileIndex, c.context?.baseUrl, c.base];
    if (!owner || tuple.some((v,i) => v !== owner[i])) { owner = tuple; ownerId++; }
    const actualDoc = video.ownerDocument || doc;
    const mode = video.dataset?.mode;
    return {
      at: safeNumber(clock()), owner: ownerId, source: ref(c.source), context: ref(c.context),
      remux: ref(c.remux), loadId: safeInt(c.loadId), generation: safeInt(video.__lvlLoadGeneration),
      srcCurrent: !!video.src && video.src === video.currentSrc,
      mode: ["transcode","torrent-direct","local","direct"].includes(mode) ? mode : null,
      indexed: video.dataset?.indexed === "1", progressive: video.dataset?.progressive === "1",
      copyVideo: c.context?.copyVideo === true && !c.context?.forceH264,
      audioIndex: safeInt(c.audioIndex), selectedAudio: safeInt(c.selectedAudio),
      pending: ref(c.pending), wantsPlay: bool(c.pending?.wasPlaying),
      priming: bool(c.pending?.priming), recoveryWantsPlay: bool(c.recoveryWantsPlay),
      sourceFramePending: bool(c.sourceFramePending), pauseSerial: safeInt(c.pauseSerial),
      cuePauseEnabled: bool(c.cuePauseEnabled), hadCue: bool(c.hadCue),
      paused: bool(video.paused), seeking: bool(video.seeking), ended: bool(video.ended),
      ready: safeInt(video.readyState), error: safeInt(video.error?.code),
      muted: bool(video.muted), localTime: safeNumber(video.currentTime),
      base: safeNumber(c.base), visible: actualDoc?.visibilityState === "visible",
      focused: typeof actualDoc?.hasFocus === "function" ? !!actualDoc.hasFocus() : null,
    };
  }
  function add(kind, snapshot, detail = {}) {
    const id = ++seq;
    if (rows.length < MAX_ROWS) rows.push({ id, kind, ...snapshot, ...detail });
    else lost++;
    return id;
  }
  function observe(fn) {
    if (retired) return;
    try { return fn(); } catch { failed = true; candidate = null; }
  }
  function wrapper(...args) {
    if (this !== video || retired) return Reflect.apply(original, this, args);
    let before, call;
    observe(() => {
      before = sample();
      // For the shared toggle, retain the short allowlisted caller chain so
      // a native bridge click and an ordinary Watch click can be separated.
      const sites = !reason || reason === "toggle-pause" || reason === "alternate-toggle-pause"
        ? stackSites() : [];
      const site = sites[0] ?? null;
      const label = reason || (site?.module === "player/floating-player" ? "floating-player-direct"
        : site?.module === "phone/android-bridge" ? "android-media-command-direct"
        : site?.module === "player/torrent-playback" ? "torrent-playback-direct"
        : site?.module === "player/subtitle-display" ? "subtitle-display-direct" : "unlabelled-js-pause");
      call = add("pause-call", before, {
        reason: label, ...(!reason || sites.length ? { site, sites } : {}),
      });
    });
    // Preserve the exact receiver, arguments, return and exception of native
    // pause. Diagnostics must never block or retry an actual control.
    let result;
    try { result = Reflect.apply(original, this, args); }
    catch (error) {
      observe(() => { candidate = null; add("pause-call-threw", sample(), { call: call ?? null }); });
      throw error;
    }
    observe(() => {
      const after = sample();
      const transitioned = before?.paused === false && after.paused === true;
      add("pause-return", after, { call: call ?? null, transitioned });
      if (transitioned) {
        // A second transition before a queued pause event is delivered is
        // ambiguous, even when both occur under the same installed source.
        candidate = candidate || before.owner !== after.owner
          ? { ambiguous: true } : { call, owner: after.owner };
      } else if (candidate && after.paused === false) candidate = null;
    });
    return result;
  }
  function onMedia(type, event) {
    observe(() => {
      const s = sample();
      if (type === "pause") {
        const trusted = event?.isTrusted === true;
        let attribution = "unattributed", call = null;
        if (!trusted) attribution = "untrusted-event";
        else if (candidate?.ambiguous) attribution = "ambiguous-transition";
        else if (candidate && candidate.owner !== s.owner) attribution = "owner-changed";
        else if (candidate && s.paused === true) {
          attribution = "same-owner-js-transition";
          call = candidate.call ?? null;
        } else if (candidate) attribution = "state-changed";
        add("pause-event", s, { trusted, attribution, call });
        if (trusted) candidate = null;
        return;
      }
      // Media transitions can predate their asynchronously delivered events.
      // Censor attribution conservatively instead of linking a stale call.
      if (["play","playing","loadstart","emptied","ended","error"].includes(type))
        candidate = null;
      add("media-event", s, { event: type, trusted: event?.isTrusted === true });
    });
  }
  function listen(target, name, listener) {
    if (!target?.addEventListener) return;
    target.addEventListener(name, listener, true);
    listeners.push([target,name,listener]);
  }
  function retire() {
    retired = true;
    if (active.get(video) === trace) active.delete(video);
    for (const [target,name,listener] of listeners) {
      try { target.removeEventListener(name, listener, true); } catch { failed = true; }
    }
    listeners.length = 0;
    // Don't overwrite a replacement installed by another owner.
    try {
      if (Object.getOwnPropertyDescriptor(video, "pause")?.value === wrapper) {
        if (own) Object.defineProperty(video, "pause", own);
        else delete video.pause;
      } else failed = true;
    } catch { failed = true; }
    candidate = null; owner = null;
  }
  const trace = {
    withReason(label, invoke) {
      const previous = reason;
      reason = reasons.has(label) ? label : "unlabelled-js-pause";
      try { return invoke(); } finally { reason = previous; }
    },
    note(label) { observe(() => add("intent", sample(), { reason: reasons.has(label) ? label : "unknown-intent" })); },
    take() {
      observe(() => add("trace-end", sample()));
      retire();
      const result = { schema: "lvl-pause-provenance-v1", rows, lost, failed };
      rows = [];
      return result;
    },
  };
  try {
    Object.defineProperty(video, "pause", { configurable: true, writable: true, value: wrapper });
    active.set(video, trace);
    for (const type of ["pause","play","playing","loadstart","emptied","ended","error","seeking","seeked","waiting","stalled"])
      listen(video, type, event => onMedia(type, event));
    for (const [target,type] of [[doc,"visibilitychange"],[doc?.defaultView,"focus"],[doc?.defaultView,"blur"],[doc?.defaultView,"pagehide"]])
      listen(target, type, () => observe(() => add("document-event", sample(), { event: type })));
    observe(() => add("trace-start", sample()));
    if (failed) { retire(); return false; }
    return true;
  } catch { retire(); return false; }
}

export function takePauseProvenance(video) {
  return active.get(video)?.take() ?? null;
}
