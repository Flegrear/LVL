// Torrent metadata can need distant pieces or slow peer discovery. Give the
// foreground player a bounded chance to obtain it, then use conservative
// playback until the same request resolves for the post-start refinement.
export async function waitForStartupMediaProbe(request, {
  timeoutMs = 2000, schedule = setTimeout, cancel = clearTimeout,
} = {}) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve(request),
      new Promise((resolve) => { timer = schedule(() => resolve(null), timeoutMs); }),
    ]);
  } finally {
    if (timer !== undefined) cancel(timer);
  }
}

// Filename hints affect the foreground budget ONLY. They never establish
// codec, profile, source stream identity or permission to copy video.
export function startupMediaProbeBudget({ file, qualityIntent, canConvert, canPlayType } = {}) {
  if (qualityIntent === "original") return 45_000;
  if (qualityIntent === "h264") return canConvert ? 2000 : 15_000;
  const name = String(file?.name || "");
  const canPlay = mime => {
    try { const v = canPlayType?.(mime); return v === true || /^(?:maybe|probably)$/i.test(String(v || "")); }
    catch { return false; }
  };
  // The server can spend two bounded 20s FFprobe attempts obtaining the
  // metadata from a cold torrent. Give likely native HEVC a chance before
  // installing a conversion, rather than competing for the same pieces.
  if (/\b(?:hevc|h[. -]?265|x265)\b/i.test(name)
    && (canPlay('video/mp4; codecs="hvc1.1.6.L120.B0"')
      || canPlay('video/mp4; codecs="hvc1.2.4.L153.B0"'))) return 45_000;
  return canConvert ? 2000 : 15_000;
}

// One shared request chain for foreground and late metadata. Retry only a
// transient failure and only while this exact selection still owns playback.
// A foreground timeout must not create a second independent request chain.
export async function requestStartupMediaProbe(request, {
  isCurrent, delay = ms => new Promise(resolve => setTimeout(resolve, ms)),
  timeoutSignal = () => AbortSignal.timeout(45_000),
} = {}) {
  if (!isCurrent?.()) return null;
  try { return await request(timeoutSignal()); }
  catch (error) {
    if (!isCurrent()) return null;
    if (![425, 429, 502, 503, 504].includes(Number(error?.httpStatus ?? error?.status))
      && !["TimeoutError", "TypeError"].includes(error?.name)) throw error;
    await delay(500);
    if (!isCurrent()) return null;
    return request(timeoutSignal());
  }
}
