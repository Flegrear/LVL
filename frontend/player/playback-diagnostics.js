// Recovery-only, bounded, memory-only display history. Never accept raw
// exceptions, URLs, magnet links, titles, provider replies or session IDs.
const LABELS = Object.freeze({
  problem: "Playback interrupted",
  retry: "Retrying current source",
  switch: "Trying another source",
  failed: "Recovery attempt failed",
  restored: "Playback restored",
  stopped: "Playback stopped safely",
  cancelled: "Playback cancelled",
});
const REASONS = Object.freeze({
  stall: "Playback stalled",
  error: "Stream error",
  decode: "Decoder error",
  "first-read": "Stream unavailable before first frame",
  "first-frame": "Error before first frame",
  "conversion-start": "Starting converted stream",
  "conversion-timeout": "No first frame before deadline",
  "early-eof": "Stream ended early",
  "alternate-failed": "Alternate source unavailable",
});
const PLANS = Object.freeze({
  direct: "Direct",
  remux: "Remux",
  transcode: "Transcode",
  other: "Other",
});

// TV startup comparisons survive Back/reselect, but never a WebView restart.
// Retain only enums/numbers from the routing receipt, not source identity,
// filenames, locations, owner fields, raw probe responses, or wall-clock time.
const recentTvAdmissions = [];
const codecs = new Set(["h264", "hevc", "av1", "vp8", "vp9", "mpeg2video", "mpeg4", "vc1", "theora"]);
const profiles = new Set(["main", "main 10", "main still picture", "baseline", "constrained baseline", "high", "high 10", "high 4:2:2", "high 4:4:4 predictive", "profile 0", "profile 1", "profile 2", "profile 3", "professional"]);
const pixels = new Set(["yuv420p", "yuvj420p", "yuv420p10le", "nv12", "p010le", "yuv422p", "yuv422p10le", "yuv444p", "yuv444p10le"]);
const reasons = new Set(["audio", "audio-selection", "audio-output", "container", "hevc", "av1", "h264", "vp8", "vp9", "codec", "unsupported-decoder", "device-decoding-unsupported", "unsupported-profile", "unsupported-hevc-profile", "unsupported-avc-profile", "unsupported-av1-profile", "unsupported-vpx-profile", "dolby-vision-profile", "contradictory-video-depth", "h264-encoder-unavailable", "copy-unverified-encoder-unavailable", "native-route-unverified-encoder-unavailable", "hdr-original-route-unavailable", "hdr-color-metadata-unverified", "no-conversion", "extension-hint", "unprobed-high-efficiency", "explicit-h264", "auto-h264-codec", "copy-unverified", "original-route-unavailable", "original-stream-identity-unverified", "original-metadata-unavailable", "original-video-profile-unverified"]);
const selectEnum = (value, values) => typeof value === "string" && values.has(value.toLowerCase()) ? value.toLowerCase() : null;
const positive = (value, cap) => Number.isFinite(value) && value > 0 && value <= cap ? value : null;
const decoderFamily = (mime) => {
  const id = /(?:^|[" ,])((?:hvc1|hev1|avc1|av01)\.|vp[89][" ,])/i.exec(mime || "")?.[1];
  return id ? id.slice(0, id.length - 1).toLowerCase() : null;
};
let tvAttempt = 0;

export function rememberTvVideoAdmission(stage, receipt) {
  if (!["startup", "lateDirect", "lateTranscode"].includes(stage) || !receipt?.decision || !receipt.input) return;
  if (stage === "startup") tvAttempt += 1;
  const i = receipt.input, d = receipt.decision;
  recentTvAdmissions.push({ attempt: tvAttempt, stage,
    input: { codec: selectEnum(i.codec, codecs), profile: selectEnum(i.profile, profiles),
      pixels: selectEnum(i.pixelFormat || i.pix_fmt, pixels),
      depth: positive(i.bitDepth ?? i.strictVideo?.depth ?? i.reportedCompatibilityDepth, 16),
      width: positive(i.width, 16_384), height: positive(i.height, 16_384), hdr: i.hdrRisk === true },
    quality: ["auto", "original", "h264"].includes(receipt.qualityIntent) ? receipt.qualityIntent : null,
    canConvert: receipt.canConvert === true,
    mimeChecks: (receipt.canPlayType || []).slice(0, 8).map((x) => ({ family: decoderFamily(x.mime),
      answer: ["maybe", "probably", ""].includes(x.result) ? x.result : typeof x.result === "boolean" ? x.result : null,
      threw: x.threw === true })),
    deviceChecks: (receipt.decodingInfo || []).slice(0, 8).map((x) => ({ family: decoderFamily(x.mime),
      outcome: ["resolved", "timeout", "rejected"].includes(x.outcome) ? x.outcome : null,
      supported: typeof x.supported === "boolean" ? x.supported : null })),
    mode: ["direct", "remux", "transcode", "blocked"].includes(d.mode) ? d.mode : null,
    reason: selectEnum(d.reason, reasons), sourceReason: selectEnum(d.sourceReason, reasons) });
  if (recentTvAdmissions.length > 16) recentTvAdmissions.shift();
}

export function readTvVideoAdmissions() { return structuredClone(recentTvAdmissions); }

export function addRecoveryEvent(events, { type, reason, plan, attempt, seconds, now = Date.now() } = {}) {
  if (!Object.hasOwn(LABELS, type)) return events;
  const time = Number(now);
  const position = Number(seconds);
  const count = Number(attempt);
  const next = {
    at: Number.isFinite(time) ? time : 0,
    label: LABELS[type],
    reason: Object.hasOwn(REASONS, reason) ? REASONS[reason] : "",
    plan: Object.hasOwn(PLANS, plan) ? PLANS[plan] : PLANS.other,
    attempt: Number.isSafeInteger(count) && count >= 1 && count <= 20 ? count : 0,
    seconds: Number.isFinite(position) && position >= 0 ? Math.round(position) : 0,
  };
  return [...(Array.isArray(events) ? events : []).slice(-39), next];
}

export function recoveryEpisodeCode(sourceTag) {
  return String(sourceTag || "").match(/\bS\d{1,2}E\d{1,3}\b/i)?.[0]?.toUpperCase() || "Current video";
}
