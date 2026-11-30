// PERF-02. Diagnostic-only, kept out of the normal playback path unless
// explicitly enabled for this browser tab. The trace contains no media names,
// torrent identities, source URLs, subtitle content or user preferences.
const LIMIT = 180;

export function createBrowserPlaybackTrace(video, { clock = () => performance.now(), request = fetch } = {}) {
  const started = clock();
  const events = [];
  let session = null;
  let backendTransition = Promise.resolve();
  let generation = 0;
  let mode = "unknown";
  let reason = null;
  let loadAt = null;
  let seek = null;
  let firstFrameMs = null;
  let frameRequest = null;
  let frameDeadline = 0;
  let frameChecks = 0;
  let traceSrc = "";
  const frameWindows = [];
  let activeFrameWindow = null;

  function record(type, fields = {}) {
    events.push({ elapsedMs: Math.round(clock() - started), type, ...fields });
    if (events.length > LIMIT) events.shift();
  }
  const safeLabel = (value) => /^[a-z0-9][a-z0-9-]{0,70}$/i.test(String(value || "")) ? value : null;
  const quality = () => {
    const q = video.getVideoPlaybackQuality?.();
    return {
      decodedFrames: Number.isFinite(q?.totalVideoFrames) ? q.totalVideoFrames : null,
      droppedFrames: Number.isFinite(q?.droppedVideoFrames) ? q.droppedVideoFrames : null,
    };
  };
  const sourceRoute = () => {
    const src = String(video.currentSrc || video.src || "");
    return !src ? "unassigned" : src.startsWith("blob:") ? "mse" : "native";
  };
  const frozenBackdrop = () => {
    if (typeof document === "undefined") return null;
    const canvas = document.getElementById("video-seek-freeze");
    return canvas ? !canvas.hidden : null;
  };
  const bufferedAhead = () => {
    try {
      const at = Number(video.currentTime);
      for (let i = 0; Number.isFinite(at) && i < video.buffered.length; i += 1) {
        if (at >= video.buffered.start(i) && at <= video.buffered.end(i))
          return Math.max(0, video.buffered.end(i) - at);
      }
    } catch {}
    return null;
  };
  const frameDelta = (before, after) => Number.isFinite(before) && Number.isFinite(after) && after >= before
    ? after - before : null;
  function finishFrameWindow(windowSample, reason) {
    if (activeFrameWindow !== windowSample) return;
    activeFrameWindow = null;
    clearTimeout(windowSample.timer);
    if (windowSample.frameRequest !== null) video.cancelVideoFrameCallback?.(windowSample.frameRequest);
    const endQuality = quality();
    const decoded = frameDelta(windowSample.quality.decodedFrames, endQuality.decodedFrames);
    const dropped = frameDelta(windowSample.quality.droppedFrames, endQuality.droppedFrames);
    const elapsedMs = Math.max(0, Math.round(clock() - windowSample.at));
    const sameSource = generation === windowSample.generation
      && (video.currentSrc || video.src || "") === windowSample.src;
    const endBackdrop = frozenBackdrop();
    const valid = sameSource && reason === "completed" && windowSample.readyAtStart
      && endBackdrop !== true && elapsedMs >= 5_000
      && decoded !== null && dropped !== null && dropped <= decoded;
    const result = {
      elapsedMs, reason: !sameSource ? "source-changed"
        : reason !== "completed" ? reason
        : !windowSample.readyAtStart ? "not-ready-at-start"
        : endBackdrop === true ? "freeze-backdrop-still-visible" : reason,
      valid,
      generation: windowSample.generation, mode: windowSample.mode, route: windowSample.route,
      width: windowSample.width, height: windowSample.height,
      startSeconds: windowSample.startSeconds, endSeconds: Number(video.currentTime) || 0,
      decodedFrameDelta: decoded, droppedFrameDelta: dropped,
      droppedRatio: decoded > 0 && dropped !== null ? dropped / decoded : null,
      presentedFrameDelta: frameDelta(windowSample.firstPresented, windowSample.lastPresented),
      observedFrameCallbacks: windowSample.frames,
      firstPresentedMediaSeconds: windowSample.firstMediaTime,
      lastPresentedMediaSeconds: windowSample.lastMediaTime,
      bufferedAheadStartSeconds: windowSample.bufferedAhead,
      bufferedAheadEndSeconds: bufferedAhead(),
      freezeBackdropAtStart: windowSample.freezeBackdrop,
      freezeBackdropAtEnd: endBackdrop,
      readyStateEnd: video.readyState, mediaErrorCode: video.error?.code ?? null,
    };
    frameWindows.push(result);
    if (frameWindows.length > 8) frameWindows.shift();
    record("frame-window", result);
    windowSample.resolve(result);
  }
  function observeWindowFrame(windowSample) {
    if (activeFrameWindow !== windowSample || windowSample.frames >= 600
      || typeof video.requestVideoFrameCallback !== "function") return;
    windowSample.frameRequest = video.requestVideoFrameCallback((_at, metadata) => {
      windowSample.frameRequest = null;
      if (activeFrameWindow !== windowSample || generation !== windowSample.generation) return;
      windowSample.frames++;
      const mediaTime = metadata?.mediaTime == null ? NaN : Number(metadata.mediaTime);
      const presented = metadata?.presentedFrames == null ? NaN : Number(metadata.presentedFrames);
      if (Number.isFinite(mediaTime)) {
        if (windowSample.firstMediaTime === null) windowSample.firstMediaTime = mediaTime;
        windowSample.lastMediaTime = mediaTime;
      }
      if (Number.isFinite(presented)) {
        if (windowSample.firstPresented === null) windowSample.firstPresented = presented;
        windowSample.lastPresented = presented;
      }
      observeWindowFrame(windowSample);
    });
  }
  // On-demand only: the ordinary player never runs a persistent per-frame
  // diagnostic loop. Sample the SAME installed decoder for 5-10 seconds;
  // cancellation on seek/source replacement prevents mixed-generation FPS.
  function sampleFrameWindow(durationMs = 7500) {
    if (activeFrameWindow) finishFrameWindow(activeFrameWindow, "superseded");
    const requested = Number(durationMs);
    const duration = Math.max(5000, Math.min(10000, Number.isFinite(requested) ? requested : 7500));
    const windowSample = {
      at: clock(), generation, src: video.currentSrc || video.src || "",
      mode, route: sourceRoute(), width: video.videoWidth, height: video.videoHeight,
      startSeconds: Number(video.currentTime) || 0, quality: quality(),
      bufferedAhead: bufferedAhead(), freezeBackdrop: frozenBackdrop(),
      readyAtStart: Boolean((video.currentSrc || video.src) && video.readyState >= 2
        && !video.paused && !video.seeking && video.videoWidth > 0 && video.videoHeight > 0
        && (!traceSrc || video.currentSrc === traceSrc)
        && frozenBackdrop() !== true),
      frames: 0, firstPresented: null, lastPresented: null,
      firstMediaTime: null, lastMediaTime: null,
      frameRequest: null, timer: null, resolve: null,
    };
    const completion = new Promise(resolve => { windowSample.resolve = resolve; });
    activeFrameWindow = windowSample;
    windowSample.timer = setTimeout(() => {
      finishFrameWindow(windowSample, video.paused ? "paused" : video.seeking ? "seeking" : "completed");
    }, duration);
    observeWindowFrame(windowSample);
    return completion;
  }
  function cancelFrame() {
    if (frameRequest !== null) video.cancelVideoFrameCallback?.(frameRequest);
    frameRequest = null;
  }
  function watchFrame() {
    if (typeof video.requestVideoFrameCallback !== "function") return;
    cancelFrame();
    const token = generation;
    frameChecks = 0;
    frameDeadline = clock() + 10_000;
    const next = () => {
      if (token !== generation || clock() > frameDeadline || frameChecks++ >= 240) return;
      frameRequest = video.requestVideoFrameCallback((_at, data) => {
        frameRequest = null;
        if (token !== generation) return;
        // The outgoing decoder can still emit one old frame after the new
        // URL is assigned. Do not credit it to this new source/seek.
        if (traceSrc && video.currentSrc !== traceSrc) { next(); return; }
        const mediaTime = data?.mediaTime == null ? NaN : Number(data.mediaTime);
        if (video.seeking || !Number.isFinite(mediaTime)) { next(); return; }
        if (firstFrameMs === null && loadAt !== null) {
          firstFrameMs = Math.round(clock() - loadAt);
          record("first-presented-frame", { ms: firstFrameMs, mediaTimeSeconds: mediaTime, ...quality() });
        }
        if (seek) {
          // Discard frames still displaying the old position. Native seeks and
          // transcode reopening both require a frame at the target position.
          if (mediaTime >= seek.expectedLocalSeconds - 0.05
            && mediaTime <= seek.expectedLocalSeconds + 1.5) {
            record("seek-presented-frame", { ms: Math.round(clock() - seek.at), targetSeconds: seek.targetSeconds,
              displayedLocalSeconds: mediaTime, ...quality() });
            seek = null;
          }
        }
        if (seek) next();
      });
    };
    next();
  }
  function newSource({ playbackMode = "unknown", startSeconds = 0, seekReopen = false,
    sourceClockBaseSeconds = 0, installedSrc = null } = {}) {
    if (activeFrameWindow) finishFrameWindow(activeFrameWindow, "source-replaced");
    generation += 1;
    cancelFrame();
    traceSrc = String(installedSrc || video.src || "");
    mode = playbackMode === "torrent-direct" ? "direct"
      : playbackMode === "transcode" ? (["remux", "transcode"].includes(mode) ? mode : "unknown-conversion") : "local";
    loadAt = clock();
    firstFrameMs = null;
    record("source-load", { mode, startSeconds, seekReopen });
    // A remux/transcode seek reopens the video src without a `seeking` event.
    const expectedLocalSeconds = Math.max(0, (Number(startSeconds) || 0) - (Number(sourceClockBaseSeconds) || 0));
    // Each reopen is a new attempt, not a continuation of the previous
    // seek's elapsed time. A new episode must never inherit a stale seek.
    seek = seekReopen ? { at: clock(), targetSeconds: startSeconds, expectedLocalSeconds } : null;
    // The previous video's frame may still be queued until the new src loads.
    // Start observing at loadeddata, after the source generation has changed.
  }
  function selection({ playbackMode, playbackReason } = {}) {
    const selected = safeLabel(playbackMode);
    if (selected) mode = selected;
    reason = safeLabel(playbackReason);
    record("playback-decision", { mode, reason });
  }
  function trackTorrent(sessionId, fileIndex) {
    if (!/^[0-9a-f-]{36}$/i.test(String(sessionId)) || !Number.isInteger(Number(fileIndex))) return;
    if (session?.id === sessionId && session.fileIndex === Number(fileIndex)) return backendTransition;
    const previous = session;
    const next = { id: sessionId, fileIndex: Number(fileIndex) };
    session = next;
    const post = (action, source) => request("/api/diagnostics/playback", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action, session: source.id, ...(action === "start" ? { fileIndex: source.fileIndex } : {}) }),
    });
    // A slow stop request must never overtake the following start for the
    // same session. Skip obsolete starts when the user switches again.
    backendTransition = backendTransition.catch(() => {}).then(async () => {
      if (previous) {
        try { await post("stop", previous); } catch { record("backend-trace-unavailable"); }
      }
      if (session !== next) return;
      try {
        const response = await post("start", next);
        if (!response.ok) record("backend-trace-unavailable", { status: response.status });
      } catch { record("backend-trace-unavailable"); }
    });
    return backendTransition;
  }
  video.addEventListener("seeking", () => {
    if (activeFrameWindow) finishFrameWindow(activeFrameWindow, "seek-started");
    seek = { at: clock(), targetSeconds: Number(video.currentTime) || 0, expectedLocalSeconds: Number(video.currentTime) || 0 };
    record("seeking", { targetSeconds: seek.targetSeconds });
    watchFrame();
  });
  for (const type of ["loadstart", "loadeddata", "canplay", "play", "playing", "waiting", "stalled", "pause", "seeked", "error", "ended"]) {
    video.addEventListener(type, () => {
      if (activeFrameWindow && ["loadstart", "pause", "error", "ended"].includes(type))
        finishFrameWindow(activeFrameWindow, type);
      record(type, { playbackSeconds: Number(video.currentTime) || 0, readyState: video.readyState,
        route: sourceRoute(), videoMode: video.dataset?.mode || null,
        bufferedAheadSeconds: bufferedAhead(), freezeBackdropVisible: frozenBackdrop(),
        ...(type === "error" ? { mediaErrorCode: video.error?.code ?? null, ...quality() } : {}) });
      if (type === "loadeddata" || type === "playing" || type === "seeked") watchFrame();
    });
  }
  async function snapshot() {
    let backend = null;
    if (session) {
      try {
        const response = await request(`/api/diagnostics/playback?session=${encodeURIComponent(session.id)}`);
        if (response.ok) backend = await response.json();
      } catch {}
    }
    return {
      kind: "LVL opt-in PERF-02", startedAt: new Date(Date.now() - (clock() - started)).toISOString(),
      mode, reason, firstPresentedFrameMs: firstFrameMs, ...quality(),
      firstAudibleOutputMs: null, audibleOutputNote: "Not observable through HTMLMediaElement",
      subtitleTimingNote: "Cue offset / audio onset require a separate synchronized probe",
      backend, frameWindows: [...frameWindows], events: [...events],
    };
  }
  async function download() {
    const content = await snapshot();
    const url = URL.createObjectURL(new Blob([JSON.stringify(content, null, 2)], { type: "application/json" }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = "lvl-playback-trace.json";
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
    return content;
  }
  record("trace-enabled");
  return { newSource, selection, trackTorrent, record, sampleFrameWindow, snapshot, download };
}

export function installPlaybackTrace(video, options = {}) {
  try {
    if (window.sessionStorage.getItem("lvl-performance-trace") !== "1") return null;
  } catch { return null; }
  const trace = createBrowserPlaybackTrace(video, options);
  window.lvlPlaybackTrace = trace;
  return trace;
}
