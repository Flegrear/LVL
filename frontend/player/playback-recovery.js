/**
 * @typedef {number | string | null} SourceGeneration
 * @typedef {{sameSourceRetries: number, maxSourceSwitches: number, progressResetSeconds: number, stallAfterMs: number}} RecoveryPolicy
 * @typedef {{sourceKey: string, sourceGeneration: SourceGeneration, pendingSourceKey: string, startupReadRetries: number, retryCount: number, sourceSwitches: number, attemptedSourceKeys: string[], progressAnchorSeconds: number | null, lastProgressSeconds: number | null, cancelled: boolean, exhausted: boolean}} RecoveryState
 * @typedef {{sourceGeneration?: SourceGeneration}} GenerationOptions
 * @typedef {{type: "none" | "give-up", reason: string, sourceKey: string} | {type: "retry-source", reason: string, sourceKey: string, attempt: number, startupRead?: boolean} | {type: "switch-source", reason: string, sourceKey: string, fromSourceKey: string, switchAttempt: number}} RecoveryAction
 * @typedef {{state: RecoveryState, action: RecoveryAction}} RecoveryDecision
 */
export const DEFAULT_PLAYBACK_RECOVERY_POLICY = Object.freeze({
  sameSourceRetries: 1,
  maxSourceSwitches: 2,
  progressResetSeconds: 5,
  stallAfterMs: 8_000,
});

// Browser MEDIA_ERR_DECODE (3) and MEDIA_ERR_SRC_NOT_SUPPORTED (4) suggest a
// format problem. Network stalls alone should not convert a playable HDR/4K
// stream into SDR H.264, because conversion cannot create missing torrent data.
// canConvert: false (LVL's Android app, for now) has no conversion to switch to.
/** @param {string | undefined} mode @param {string} reason @param {unknown} [mediaErrorCode] */
export function playbackRetryStrategy(mode, reason, mediaErrorCode = null, { canConvert = true } = {}) {
  if (mode === "torrent-direct") {
    return canConvert && reason === "error" && [3, 4].includes(Number(mediaErrorCode))
      ? "compatibility" : "restart-direct";
  }
  return "restart-transcode";
}

// Only completed requests made by this media element for this attachment
// count. A cache hit may deliver a full body with transferSize=0. Mixed
// ranges, missing timings and redacted fields are never proof of a codec.
export function directStartupReadEvidence(entries, url, assignedAt, mediaMessage = "") {
  // Chromium can give an explicit demuxer result before Resource Timing is
  // published. "Format error" by itself is NOT such a result.
  const fallback = /\bDEMUXER_ERROR_NO_SUPPORTED_STREAMS\b/.test(mediaMessage) ? "unsupported" : "unknown";
  if (!Number.isFinite(assignedAt) || !Array.isArray(entries)) return fallback;
  const reads = entries.filter(e => e.name === url && e.initiatorType === "video"
    && Number.isFinite(e.startTime) && e.startTime >= assignedAt
    && Number.isFinite(e.responseEnd) && e.responseEnd >= e.startTime);
  const success = e => e.responseStatus === 200 || e.responseStatus === 206;
  const unavailable = e => (success(e) && e.encodedBodySize === 0 && e.transferSize > 0)
    || e.responseStatus >= 500 && e.responseStatus <= 599;
  // A partial 206 followed by a reset also has a positive body size.
  if (reads.length && reads.every(unavailable)) return "unavailable";
  return fallback;
}

/** @param {unknown} value */
function sourceKey(value) {
  return String(value ?? "").trim();
}

/** @param {unknown} value @returns {SourceGeneration} */
function sourceGeneration(value) {
  if (typeof value === "number") return Number.isSafeInteger(value) && value >= 0 ? value : null;
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** @param {GenerationOptions | undefined} options */
function hasGeneration(options) {
  return options?.sourceGeneration !== undefined;
}

/** @param {RecoveryState} state @param {GenerationOptions} options */
function isStaleGeneration(state, options) {
  return hasGeneration(options) && sourceGeneration(options.sourceGeneration) !== state.sourceGeneration;
}

/** @param {unknown} value @param {number} fallback */
function finiteNonNegative(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : fallback;
}

/** @param {Partial<RecoveryPolicy>} [policy] @returns {RecoveryPolicy} */
function normalizePolicy(policy = {}) {
  return {
    sameSourceRetries: Math.floor(finiteNonNegative(policy.sameSourceRetries, DEFAULT_PLAYBACK_RECOVERY_POLICY.sameSourceRetries)),
    maxSourceSwitches: Math.floor(finiteNonNegative(policy.maxSourceSwitches, DEFAULT_PLAYBACK_RECOVERY_POLICY.maxSourceSwitches)),
    progressResetSeconds: finiteNonNegative(policy.progressResetSeconds, DEFAULT_PLAYBACK_RECOVERY_POLICY.progressResetSeconds),
    stallAfterMs: finiteNonNegative(policy.stallAfterMs, DEFAULT_PLAYBACK_RECOVERY_POLICY.stallAfterMs),
  };
}

/** @param {readonly unknown[]} [values] @returns {string[]} */
function uniqueSourceKeys(values = []) {
  const seen = new Set();
  const keys = [];
  for (const value of values || []) {
    const key = sourceKey(value);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    keys.push(key);
  }
  return keys;
}

/** @param {unknown} libraryId @param {unknown} fileIndex */
export function playbackRecoverySourceKey(libraryId, fileIndex) {
  const id = sourceKey(libraryId);
  // Number(null) and Number("") are both zero, but only an explicit index 0
  // identifies the first file in a torrent.
  if (fileIndex === null || fileIndex === undefined || (typeof fileIndex === "string" && !fileIndex.trim())) return "";
  const index = Number(fileIndex);
  if (!id || !Number.isSafeInteger(index) || index < 0) return "";
  return `${id}:${index}`;
}

/** @param {string} [currentSourceKey] @param {SourceGeneration} [currentSourceGeneration] @returns {RecoveryState} */
export function createPlaybackRecoveryState(currentSourceKey = "", currentSourceGeneration = null) {
  const key = sourceKey(currentSourceKey);
  return {
    sourceKey: key,
    sourceGeneration: sourceGeneration(currentSourceGeneration),
    pendingSourceKey: "",
    retryCount: 0,
    startupReadRetries: 0,
    sourceSwitches: 0,
    attemptedSourceKeys: key ? [key] : [],
    progressAnchorSeconds: null,
    lastProgressSeconds: null,
    cancelled: false,
    exhausted: false,
  };
}

/** @param {RecoveryState | null | undefined} state @param {string} [currentSourceKey] @param {GenerationOptions} [options] */
export function resetPlaybackRecovery(state, currentSourceKey = state?.sourceKey || "", options = {}) {
  return createPlaybackRecoveryState(currentSourceKey,
    hasGeneration(options) ? options.sourceGeneration : state?.sourceGeneration);
}

// A route departure invalidates callbacks, not the adopted source's recovery
// incident. A cancelled alternate still consumes its switch budget; only
// sustained newly observed playback can replenish it.
/** @param {RecoveryState} state @param {string} currentSourceKey @param {number} previous @param {number} next @returns {RecoveryState} */
export function rebindPlaybackRecoveryGeneration(state, currentSourceKey, previous, next) {
  if (!state || !currentSourceKey || state.sourceKey !== currentSourceKey
    || state.sourceGeneration !== previous || !Number.isSafeInteger(previous) || previous < 0
    || !Number.isSafeInteger(next) || next !== previous + 1) return state;
  return { ...state, sourceGeneration: next, pendingSourceKey: "",
    progressAnchorSeconds: null, lastProgressSeconds: null };
}

// A requested recovery switch is remembered in pendingSourceKey. Confirming that exact source
// preserves the incident history so a bad pair of sources cannot bounce back and forth forever.
// Any other source change is treated as an explicit/new playback choice and starts fresh.
/** @param {RecoveryState | null | undefined} state @param {string} currentSourceKey @param {GenerationOptions} [options] @returns {RecoveryState} */
export function changePlaybackRecoverySource(state, currentSourceKey, options = {}) {
  const current = state || createPlaybackRecoveryState();
  const key = sourceKey(currentSourceKey);
  const generation = hasGeneration(options) ? sourceGeneration(options.sourceGeneration) : current.sourceGeneration;
  if (key === current.sourceKey && !current.pendingSourceKey
    && generation === current.sourceGeneration) return current;
  if (key && key === current.pendingSourceKey) {
    return {
      ...current,
      sourceKey: key,
      sourceGeneration: generation,
      pendingSourceKey: "",
      retryCount: 0,
      startupReadRetries: 0,
      progressAnchorSeconds: null,
      lastProgressSeconds: null,
      cancelled: false,
      exhausted: false,
    };
  }
  // Without an explicit load generation, an unrelated source starts unbound.
  // The previous episode's generation must not identify this new episode.
  return createPlaybackRecoveryState(key, hasGeneration(options) ? generation : null);
}

// A recovery-selected alternate can fail before it ever becomes the active source (for example,
// magnet resolution or startup returns false). Keep the failed target in attemptedSourceKeys and
// keep the switch budget consumed, but release the pending guard so recovery can choose the next
// untried alternate while the old source remains current.
/** @param {RecoveryState | null | undefined} state @param {GenerationOptions} [options] @returns {RecoveryState} */
export function failPlaybackRecoverySwitch(state, { sourceGeneration: failedAttemptGeneration } = {}) {
  const current = state || createPlaybackRecoveryState();
  if (!current.pendingSourceKey) return current;
  return { ...current, pendingSourceKey: "",
    sourceGeneration: failedAttemptGeneration === undefined ? current.sourceGeneration
      : sourceGeneration(failedAttemptGeneration) };
}

/** @param {RecoveryState | null | undefined} state @returns {RecoveryState} */
export function cancelPlaybackRecovery(state) {
  const current = state || createPlaybackRecoveryState();
  return { ...current, pendingSourceKey: "", cancelled: true };
}

/** @param {RecoveryState | null | undefined} state @param {GenerationOptions & {sourceKey?: string, currentTimeSeconds?: unknown, seeking?: boolean, reanchor?: boolean, policy?: Partial<RecoveryPolicy>}} [options] @returns {RecoveryState} */
export function recordPlaybackProgress(state, {
  sourceKey: currentSourceKey = state?.sourceKey || "",
  sourceGeneration: currentSourceGeneration,
  currentTimeSeconds,
  seeking = false,
  reanchor = false,
  policy,
} = {}) {
  let current = state || createPlaybackRecoveryState();
  if (isStaleGeneration(current, { sourceGeneration: currentSourceGeneration })) return current;
  const key = sourceKey(currentSourceKey);
  if (key !== current.sourceKey) current = changePlaybackRecoverySource(current, key);
  const seconds = Number(currentTimeSeconds);
  if (!key || seeking || !Number.isFinite(seconds) || seconds < 0) return current;

  const normalized = normalizePolicy(policy);
  const previous = current.lastProgressSeconds === null ? Number.NaN : Number(current.lastProgressSeconds);
  const movedBackward = Number.isFinite(previous) && seconds + 0.25 < previous;
  // A discontinuity can arrive outside a `seeking` event, especially after a
  // source reload. One timestamp jump is not sustained decoded playback and
  // must not replenish a bounded recovery budget.
  const jumpedForward = Number.isFinite(previous)
    && seconds - previous > Math.max(15, normalized.progressResetSeconds * 3);
  const anchor = current.progressAnchorSeconds === null ? Number.NaN : Number(current.progressAnchorSeconds);
  if (reanchor || !Number.isFinite(anchor) || movedBackward || jumpedForward) {
    return { ...current, progressAnchorSeconds: seconds, lastProgressSeconds: seconds };
  }

  if (seconds - anchor >= normalized.progressResetSeconds) {
    return {
      ...createPlaybackRecoveryState(key, current.sourceGeneration),
      cancelled: current.cancelled,
      progressAnchorSeconds: seconds,
      lastProgressSeconds: seconds,
    };
  }
  return { ...current, lastProgressSeconds: Math.max(previous || 0, seconds) };
}

/** @param {RecoveryState | null | undefined} state @param {GenerationOptions & {sourceKey?: string, alternateSourceKeys?: readonly string[], startupRead?: string, reason?: string, policy?: Partial<RecoveryPolicy>}} [options] @returns {RecoveryDecision} */
export function requestPlaybackRecovery(state, {
  sourceKey: currentSourceKey = state?.sourceKey || "",
  sourceGeneration: currentSourceGeneration,
  alternateSourceKeys = [],
  startupRead,
  reason = "error",
  policy,
} = {}) {
  let current = state || createPlaybackRecoveryState();
  if (isStaleGeneration(current, { sourceGeneration: currentSourceGeneration })) {
    return { state: current, action: { type: "none", reason: "stale-source-generation", sourceKey: current.sourceKey } };
  }
  const key = sourceKey(currentSourceKey);
  if (key !== current.sourceKey) current = changePlaybackRecoverySource(current, key);
  if (!key) return { state: { ...current, exhausted: true }, action: { type: "give-up", reason, sourceKey: "" } };
  if (current.cancelled) return { state: current, action: { type: "none", reason: "cancelled", sourceKey: key } };
  if (current.exhausted) return { state: current, action: { type: "none", reason: "exhausted", sourceKey: key } };
  if (current.pendingSourceKey) return { state: current, action: { type: "none", reason: "source-switch-pending", sourceKey: key } };

  const normalized = normalizePolicy(policy);
  // A pre-frame error cannot distinguish an unsupported file from a short
  // response. Two fresh reads for observed transport failure, one if unknown.
  // Neither spends the ordinary decoder/compatibility recovery budget.
  const readBudget = startupRead === "unavailable" ? 2 : startupRead === "unknown" ? 1 : 0;
  if (current.startupReadRetries < readBudget) {
    const attempt = current.startupReadRetries + 1;
    return { state: { ...current, startupReadRetries: attempt },
      action: { type: "retry-source", reason, sourceKey: key, attempt, startupRead: true } };
  }
  if (startupRead !== "unavailable" && current.retryCount < normalized.sameSourceRetries) {
    const next = { ...current, retryCount: current.retryCount + 1 };
    return {
      state: next,
      action: { type: "retry-source", reason, sourceKey: key, attempt: next.retryCount },
    };
  }

  if (current.sourceSwitches < normalized.maxSourceSwitches) {
    const attempted = new Set(uniqueSourceKeys(current.attemptedSourceKeys));
    attempted.add(key);
    const nextSourceKey = uniqueSourceKeys(alternateSourceKeys).find((candidate) => candidate !== key && !attempted.has(candidate));
    if (nextSourceKey) {
      return {
        state: {
          ...current,
          pendingSourceKey: nextSourceKey,
          sourceSwitches: current.sourceSwitches + 1,
          attemptedSourceKeys: [...attempted, nextSourceKey],
        },
        action: {
          type: "switch-source",
          reason,
          sourceKey: nextSourceKey,
          fromSourceKey: key,
          switchAttempt: current.sourceSwitches + 1,
        },
      };
    }
  }

  const exhausted = { ...current, exhausted: true };
  return { state: exhausted, action: { type: "give-up", reason, sourceKey: key } };
}

/** @param {{waitingSinceMs?: unknown, nowMs?: unknown, paused?: boolean, seeking?: boolean, ended?: boolean, readyState?: number, haveFutureData?: number, stallAfterMs?: number}} [options] */
export function isPlaybackStallExpired({
  waitingSinceMs,
  nowMs,
  paused = false,
  seeking = false,
  ended = false,
  readyState = 0,
  haveFutureData = 3,
  stallAfterMs = DEFAULT_PLAYBACK_RECOVERY_POLICY.stallAfterMs,
} = {}) {
  if (paused || seeking || ended || Number(readyState) >= Number(haveFutureData)) return false;
  const started = waitingSinceMs === null || waitingSinceMs === undefined ? Number.NaN : Number(waitingSinceMs);
  const now = Number(nowMs);
  const threshold = finiteNonNegative(stallAfterMs, DEFAULT_PLAYBACK_RECOVERY_POLICY.stallAfterMs);
  return Number.isFinite(started) && Number.isFinite(now) && now >= started && now - started >= threshold;
}
