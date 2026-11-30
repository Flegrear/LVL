// The exact copied-AVC response must agree with the preceding-keyframe
// preflight before a buffered local-time shortcut may be considered.
export function verifiedCopiedAvcOrigin(headers, { start, base, audio } = {}) {
  if (!headers || !Number.isFinite(start) || start <= 0
    || !Number.isFinite(base) || base < 0 || base > start + 0.001
    || !Number.isSafeInteger(audio) || audio < 0) return false;
  const decimal = name => {
    const raw = headers.get(name);
    return typeof raw === 'string' && /^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(raw) ? Number(raw) : NaN;
  };
  const track = headers.get('X-Audio-Track-Index');
  const reportedStart = decimal('X-Media-Start-Seconds');
  const reportedBase = decimal('X-Media-Effective-Start-Seconds');
  return headers.get('X-Media-Video-Mode') === 'copy'
    && headers.get('X-Media-Video-Source-Codec') === 'h264'
    && headers.get('X-Media-Video-Output-Codec') === 'h264'
    && headers.get('X-Media-Video-Encoder') === 'copy'
    && /^video\/mp4(?:;|$)/i.test(headers.get('Content-Type') || '')
    && headers.get('X-Media-Audio-Output-Codec') === 'aac'
    && !headers.has('X-Media-HDR-Source')
    && headers.get('X-Media-Video-Keyframe-Seek') === '1'
    && Number.isFinite(reportedStart) && Number.isFinite(reportedBase)
    && reportedBase <= reportedStart + 0.001
    && Math.abs(reportedStart - start) <= 0.003
    && Math.abs(reportedBase - base) <= 0.003
    && typeof track === 'string' && /^(?:0|[1-9]\d*)$/.test(track)
    && Number(track) === audio;
}

// The caller fences the installed attempt, source, audio, blob, media
// generation and pending request. This helper never changes playback intent.
export function createCopiedMsePrerollJump({ video, mse, localTarget, isCurrent }) {
  let attempted = false;
  let jumped = false;
  function tryJump() {
    if (attempted || !isCurrent() || video.error || video.paused
      || video.seeking || video.readyState < 3
      || !Number.isFinite(localTarget) || mse.copiedAvcOriginVerified !== true) return false;
    const clock = Number(video.currentTime);
    if (!Number.isFinite(clock) || localTarget - clock < 0.25) return false;
    // HTMLMediaElement buffered is the playable intersection; do not jump
    // over a gap or into the last instant of a SourceBuffer range.
    try {
      if (!mse.contains(localTarget)) return false;
      const ranges = video.buffered;
      let supported = false;
      for (let i = 0; i < ranges.length; i += 1) {
        if (clock >= ranges.start(i) - 0.02
          && localTarget >= ranges.start(i) + 0.02
          && localTarget + 0.25 <= ranges.end(i)) {
          supported = true;
          break;
        }
      }
      if (!supported) return false;
    } catch { return false; }
    if (!isCurrent()) return false;
    attempted = true;
    try {
      video.currentTime = localTarget;
      jumped = true;
      return true;
    } catch {
      // Keep natural hidden preroll. A rejected assignment is never retried.
      return false;
    }
  }
  function accepts(mediaTime) {
    if (!isCurrent() || video.seeking || video.error
      || video.readyState < 2 || !Number.isFinite(mediaTime)
      || mediaTime + 0.012 < localTarget) return false;
    const clock = Number(video.currentTime);
    if (!Number.isFinite(clock) || Math.abs(mediaTime - clock) > 0.25) return false;
    // A queued higher old-position frame cannot certify the jump even if
    // the media clock has also moved. The watchdog owns an unresolved seek.
    return !jumped || mediaTime <= localTarget + 0.25;
  }
  return { tryJump, accepts, get attempted() { return attempted; },
    get jumped() { return jumped; } };
}

// Original HEVC has its own proof: the response and hvcC must match the
// requested source/audio/origin, and this exact live MSE producer must already
// have presented a decoded frame. It never consumes the AVC disk-window proof.
export function createOriginalHevcMsePrerollJump({ video, mse, localTarget, isCurrent }) {
  let attempted = false;
  let jumped = false;
  const proofCurrent = () => mse.originalHevcPrerollJumpVerified === true;
  function tryJump() {
    if (attempted || !isCurrent() || !proofCurrent() || video.error || video.paused
      || video.seeking || video.readyState < 3
      || !Number.isFinite(localTarget)) return false;
    const clock = Number(video.currentTime);
    if (!Number.isFinite(clock) || localTarget - clock < 0.25) return false;
    // Both TimeRanges must cover one playable interval with lookahead. This
    // target belongs to the current HTTP producer, never a restored disk GOP.
    try {
      if (!mse.contains(localTarget)) return false;
      const ranges = video.buffered;
      let supported = false;
      for (let i = 0; i < ranges.length; i += 1) {
        if (clock >= ranges.start(i) - 0.02
          && localTarget >= ranges.start(i) + 0.02
          && localTarget + 0.25 <= ranges.end(i)) {
          supported = true;
          break;
        }
      }
      if (!supported) return false;
    } catch { return false; }
    if (!isCurrent() || !proofCurrent()) return false;
    attempted = true;
    try {
      video.currentTime = localTarget;
      jumped = true;
      return true;
    } catch {
      // Keep natural hidden preroll. A rejected assignment is never retried.
      return false;
    }
  }
  function accepts(mediaTime) {
    if (!isCurrent() || (jumped && !proofCurrent()) || video.seeking || video.error
      || video.readyState < 2 || !Number.isFinite(mediaTime)
      || mediaTime + 0.012 < localTarget) return false;
    const clock = Number(video.currentTime);
    if (!Number.isFinite(clock) || Math.abs(mediaTime - clock) > 0.25) return false;
    // A queued old-position frame cannot certify the HEVC jump. The watchdog
    // retains ownership if no fresh target frame arrives from this producer.
    return !jumped || mediaTime <= localTarget + 0.25;
  }
  return { tryJump, accepts, get attempted() { return attempted; },
    get jumped() { return jumped; } };
}
