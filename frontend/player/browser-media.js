import { normalizeAudioMode } from "../../shared/media/audio-policy.js";
import { browserVideoProfileSafe, ambiguousHevcHdrColor } from "../../shared/media/video-profile.js";
import { resolveVideoBitDepth, strictVideoEvidence, normalizeSourceCodec, originalSourceStreamEvidence, originalDirectContainerEvidence } from "../../shared/media/source-video-evidence.js";

// Browser capabilities are device-dependent (Edge's HEVC support depends on
// installed OS codecs and GPU). Probe the actual video element, never assume
// an extension means that decoding will succeed.
const HEVC_8_BIT = 'video/mp4; codecs="hvc1.1.6.L120.B0"';
const HEVC_10_BIT = 'video/mp4; codecs="hvc1.2.4.L153.B0"';
// Keep remux capability on the existing hvc1 delivery contract. A known
// direct hev1 sample entry must be checked against its own MIME instead.
function hevcDeliveryMime(depth, directHev1 = false) {
  const mime = depth > 8 ? HEVC_10_BIT : HEVC_8_BIT;
  return directHev1 ? mime.replace("hvc1.", "hev1.") : mime;
}
const AV1_8_BIT = 'video/mp4; codecs="av01.0.12M.08"';
const AV1_10_BIT = 'video/mp4; codecs="av01.0.12M.10"';

export function browserCanPlay(codec, canPlayType) {
  try {
    const result = canPlayType?.(codec);
    return result === true || ["maybe", "probably"].includes(String(result || "").toLowerCase());
  } catch { return false; }
}

const MP4_EXTENSIONS = new Set([".mp4", ".m4v", ".mov"]);
const DIRECT_MP4_EXTENSIONS = new Set([".mp4", ".m4v"]);
const WEB_EXTENSIONS = new Set([".webm", ".ogv", ".ogg"]);
const VIDEO_CONTAINERS = new Set([...MP4_EXTENSIONS, ...WEB_EXTENSIONS, ".mkv", ".avi", ".ts", ".m2ts"]);

function audioFriendlyForContainer(codec, extension) {
  if (!codec) return true;
  if (MP4_EXTENSIONS.has(extension)) return ["aac", "mp3"].includes(codec);
  if (extension === ".webm") return ["opus", "vorbis"].includes(codec);
  if (extension === ".ogv" || extension === ".ogg") return codec === "vorbis";
  return false;
}

// A video-only capability answer does not establish that the browser accepts
// the selected WebM audio. Unknown audio metadata is not proof of silence.
function webmAudioSupported(videoMime, track, codec, canPlayType) {
  return !track || (["opus", "vorbis"].includes(codec)
    && Number.isSafeInteger(Number(track.channels)) && Number(track.channels) > 0
    && browserCanPlay(videoMime.replace(/"$/, ', ' + codec + '"'), canPlayType));
}

// The fixed MIME strings below identify Main/Main10 4:2:0 decoders. A browser
// that says it supports Main10 has not advertised 12-bit or 4:2:2/4:4:4 support.
function mainProfilePixelsSupported(pixelFormat, depth) {
  return depth <= 10 && (!pixelFormat || /^(?:yuvj?420p(?:10le|10be)?|nv12|p010le)$/.test(pixelFormat));
}

// The browser and FFmpeg do different jobs: decide whether the *video* is
// decodable before deciding whether the original *container/audio* is usable.
// A supported HEVC video in MKV should be remuxed, not re-encoded to H.264.
export function selectBrowserPlayback({ file = {}, media = null, canPlayType = () => "", audioTrackOrder = 0, audioMode = "auto", canConvert = true, exactOriginalAudio = false, directAllowed = true, requireWebmAudio = exactOriginalAudio } = {}) {
  const name = String(file.name || "").toLowerCase();
  const extension = name.match(/\.[^.]+$/)?.[0] || "";
  if (!VIDEO_CONTAINERS.has(extension)) {
    return { mode: "transcode", direct: false, reason: "container", copyVideo: false };
  }
  const video = media?.video || {};
  const codec = normalizeSourceCodec(video.codec);
  if (!browserVideoProfileSafe(video, codec)) {
    return { mode: "transcode", direct: false, copyVideo: false, reason: video.dolbyVision ? "dolby-vision-profile" : "unsupported-profile" };
  }
  const pixFmt = String(video.pixelFormat ?? video.pix_fmt ?? "").trim().toLowerCase();
  const depthEvidence = resolveVideoBitDepth(media);
  if (depthEvidence.conflict) return { mode: "transcode", direct: false, copyVideo: false, reason: "contradictory-video-depth" };
  const depth = depthEvidence.depth ?? 8;
  const selectedTrack = media?.audioTracks?.[audioTrackOrder] || media?.audioTracks?.[0] || media?.audio || null;
  const audio = String(selectedTrack?.codec || "").toLowerCase();
  // Original audio remains untouched by native browser playback (including
  // WebM Opus/Vorbis). Only an explicit downmix or >5.1 layout forces conversion.
  const inputChannels = Number(selectedTrack?.channels) || 2;
  const audioNeedsConversion = Boolean(selectedTrack && inputChannels > (normalizeAudioMode(audioMode) === "stereo" ? 2 : 6));
  // HTMLMediaElement cannot reliably choose a different embedded audio track.
  // Even order zero is ambiguous with multiple tracks: the browser may choose
  // a different default. Original requires FFmpeg's exact selected-track map.
  const audioNeedsSelection = audioTrackOrder > 0
    || (exactOriginalAudio && media?.audioTracks?.length > 1);
  const mp4 = DIRECT_MP4_EXTENSIONS.has(extension);
  const result = (mode, reason) => ({
    mode, direct: mode === "direct", copyVideo: mode !== "transcode", reason,
  });
  let canDecodeMp4 = false;
  let directMp4Matches = true;
  let directWebm = false;
  let webmMime = "";
  if (codec === "hevc" || codec === "h265") {
    if (!mainProfilePixelsSupported(pixFmt, depth)) return result("transcode", "unsupported-hevc-profile");
    if (mp4 && Object.hasOwn(video, "hevcSampleEntry") && video.hevcSampleEntry !== "hvc1") {
      // The source and generated fMP4 have different sample-entry contracts.
      // A positive hvc1 answer does not certify direct hev1.
      directMp4Matches = false;
      if (video.hevcSampleEntry === "hev1" && directAllowed && audioFriendlyForContainer(audio, extension) && !audioNeedsConversion && !audioNeedsSelection
        && browserCanPlay(hevcDeliveryMime(depth, true), canPlayType)) return result("direct", codec);
    }
    canDecodeMp4 = browserCanPlay(hevcDeliveryMime(depth), canPlayType);
  }
  else if (codec === "av1") {
    if (!mainProfilePixelsSupported(pixFmt, depth)) return result("transcode", "unsupported-av1-profile");
    canDecodeMp4 = browserCanPlay(depth > 8 ? AV1_10_BIT : AV1_8_BIT, canPlayType);
    webmMime = (depth > 8 ? AV1_10_BIT : AV1_8_BIT).replace("video/mp4", "video/webm");
    directWebm = browserCanPlay(webmMime, canPlayType);
  }
  else if (codec === "h264" || codec === "avc") {
    if (depth > 8 || (pixFmt && !/^(?:yuvj?420p|nv12)$/.test(pixFmt))) return result("transcode", "unsupported-avc-profile");
    canDecodeMp4 = browserCanPlay('video/mp4; codecs="avc1.640028"', canPlayType);
  }
  else if (codec === "vp9" || codec === "vp8") {
    // 'vp9' without a profile suffix only checks the 8-bit baseline profile.
    const profile = String(video.profile ?? "").trim().toLowerCase();
    const vp9ProfileKnownUnsupported = codec === "vp9" && profile
      && !["profile 0", "0", "unknown"].includes(profile);
    if (depth > 8 || (pixFmt && !/^(?:yuvj?420p|nv12)$/.test(pixFmt))
      || vp9ProfileKnownUnsupported) return result("transcode", "unsupported-vpx-profile");
    webmMime = 'video/webm; codecs="' + codec + '"';
    directWebm = browserCanPlay(webmMime, canPlayType);
    if (directAllowed && extension === ".webm" && directWebm && audioFriendlyForContainer(audio, extension) && !audioNeedsConversion && !audioNeedsSelection) {
      if ((codec === "vp9" || requireWebmAudio) && !webmAudioSupported(webmMime, selectedTrack, audio, canPlayType))
        return result("transcode", codec + "-audio-capability-unverified");
      return result("direct", codec);
    }
    return result("transcode", codec);
  }
  else if (codec) return result("transcode", "codec");
  // Avoid a needless FFmpeg producer and container switch for playable AV1 WebM.
  if (directAllowed && extension === ".webm" && directWebm && audioFriendlyForContainer(audio, extension) && !audioNeedsConversion && !audioNeedsSelection
    && (!requireWebmAudio || webmAudioSupported(webmMime, selectedTrack, audio, canPlayType))) return result("direct", codec);
  if (canDecodeMp4) {
    if (directAllowed && directMp4Matches && mp4 && audioFriendlyForContainer(audio, extension) && !audioNeedsConversion && !audioNeedsSelection) return result("direct", codec);
    return result("remux", audioNeedsSelection ? "audio-selection" : audioNeedsConversion ? "audio-output" : audioFriendlyForContainer(audio, extension) ? "container" : "audio");
  }
  if (codec) return result("transcode", "unsupported-decoder");
  // Without video conversion (LVL's Android app, for now), video details that couldn't be
  // read in time leave one way to play: copy the video and let the browser decode it.
  if (!canConvert) return result(mp4 && !file.needsTranscode ? "direct" : "remux", "no-conversion");
  // If FFprobe fails, defer to the conservative server hint. Never guess
  // that a named HEVC/HDR source can run on this machine.
  if (/\b(?:hevc|h[. -]?265|x265|av1|1[026]bit|1[026]-bit|hdr|dovi|dolby.?vision)\b/i.test(name)) {
    return result("transcode", "unprobed-high-efficiency");
  }
  return result(mp4 && !file.needsTranscode ? "direct" : "transcode", "extension-hint");
}

export function directVideoDecision(options = {}) {
  return selectBrowserPlayback(options);
}

// Shared with callers that reopen an already selected decoder. Neither an
// encoder advertisement nor a missing compatibility summary authorizes an
// automatic HDR-to-SDR fallback. Conflicting aliases must not hide HDR.
export function automaticVideoHdrRisk(media, { ambiguousColorOnly = false } = {}) {
  const video = media?.video || {};
  const ambiguousColor = ambiguousHevcHdrColor(video, resolveVideoBitDepth({video}).depth);
  if (ambiguousColorOnly) return ambiguousColor;
  const normalized = value => String(value ?? "").trim().toLowerCase();
  const transfers = [video.colorTransfer, video.color_transfer].map(normalized);
  const primaries = [video.colorPrimaries, video.color_primaries].map(normalized);
  const { depth } = resolveVideoBitDepth(media);
  return Boolean(media?.compatibility?.video?.hdr || media?.compatibility?.video?.hdrKind
    || transfers.some(t => ["smpte2084", "smpte-2084", "smpte-st-2084", "arib-std-b67"].includes(t))
    || video.dolbyVision || (primaries.includes("bt2020") && (depth === null || depth >= 10))
    || ambiguousColor);
}

// Route preference is distinct from the requested user video-quality policy.
export async function selectBrowserPlaybackWithCapabilities(options = {}) {
  const { qualityIntent = "auto", media = null, canConvert = false } = options;
  const blocked = reason => ({ mode: "blocked", direct: false, copyVideo: false, reason });
  const convertAvailable = canConvert === true;
  const ambiguousColor = automaticVideoHdrRisk(media, { ambiguousColorOnly: true });
  if (qualityIntent === "h264") {
    if (ambiguousColor) return blocked("hdr-color-metadata-unverified");
    return convertAvailable
      ? { mode: "transcode", direct: false, copyVideo: false, reason: "explicit-h264" }
      : blocked("h264-encoder-unavailable");
  }
  if (qualityIntent === "original") {
    if (!String(media?.video?.codec || "").trim()) return blocked("original-metadata-unavailable");
    if (!originalSourceStreamEvidence(media,options.audioTrackOrder??0)) return blocked("original-stream-identity-unverified");
    const evidence = strictVideoEvidence(media);
    if (!evidence.mp4Copy && !evidence.webmDirect) return blocked("original-video-profile-unverified");
    // Existing capability check may skip advisory refusal on encoderless
    // hosts. With known metadata we can evaluate the same route without
    // ever authorizing the conversion result.
    const selected = await selectAutomaticPlaybackWithCapabilities({ ...options, canConvert: true, exactOriginalAudio: true,
      checkDevice: true, requireWebmAudio: true, directAllowed: options.originalDirectAvailable !== false });
    return selected.copyVideo && (selected.mode === "direct" && originalDirectContainerEvidence(options.file,media) || selected.mode === "remux" && evidence.mp4Copy)
      ? selected : blocked("original-route-unavailable");
  }
  if (qualityIntent !== "auto") return blocked("invalid-video-quality-intent");
  const evidence = strictVideoEvidence(media);
  const hdr = automaticVideoHdrRisk(media);
  const otherCodec = Boolean(evidence.codec && !["h264", "hevc"].includes(evidence.codec));
  // Public Original video is native-first for AVC/HEVC, not strict Original.
  // For other known SDR codecs prefer the supported H.264 delivery path even
  // when the browser can decode them. Filename hints never establish a codec.
  if (convertAvailable && otherCodec && !hdr && !evidence.conflict) {
    return { mode: "transcode", direct: false, copyVideo: false, reason: "auto-h264-codec" };
  }
  const selected = await selectAutomaticPlaybackWithCapabilities({ ...options, canConvert: convertAvailable,
    checkDevice: convertAvailable || hdr || otherCodec, exactOriginalAudio: false, directAllowed: true,
    requireWebmAudio: hdr || (!convertAvailable && otherCodec) });
  // Explicit video=copy is rejected by the server without strict
  // profile/pixel/depth proof. Do not knowingly send that doomed MP4 request
  // when there is no compatibility encoder. Unknown metadata remains on the
  // existing bounded late-probe route; a positive codec label is not proof.
  if (hdr && (!selected.copyVideo || (selected.mode === "remux" && !evidence.mp4Copy)
      || (selected.mode === "direct" && ((!evidence.mp4Copy && !evidence.webmDirect)
        || !originalDirectContainerEvidence(options.file, media))))) {
    return ambiguousColor ? { ...blocked("hdr-original-route-unavailable"), sourceReason: "hdr-color-metadata-unverified" }
      : blocked("hdr-original-route-unavailable");
  }
  // A known alternate codec on an encoderless host may use the real native
  // path, but never invent a supported profile or original container.
  if (!convertAvailable && otherCodec && selected.direct
      && ((!evidence.mp4Copy && !evidence.webmDirect) || !originalDirectContainerEvidence(options.file, media))) {
    return blocked("native-route-unverified-encoder-unavailable");
  }
  if (!convertAvailable && selected.mode === "remux" && ["h264", "hevc", "av1"].includes(evidence.codec)
      && !evidence.mp4Copy) return blocked("copy-unverified-encoder-unavailable");
  // Match the actual SDR encoder plan instead of advertising copy and then
  // committing a sticky H.264 decoder fallback in transcodeQuery().
  if (convertAvailable && selected.mode === "remux" && ["h264", "hevc", "av1"].includes(evidence.codec)
      && !evidence.mp4Copy && !hdr) {
    return { mode: "transcode", direct: false, copyVideo: false, reason: "copy-unverified" };
  }
  if (!convertAvailable && selected.mode === "transcode") {
    // Preserve the reason native playback was refused. Encoder availability
    // alone does not tell the operator whether the input or device is at fault.
    return { ...blocked("h264-encoder-unavailable"), sourceReason: selected.reason };
  }
  return selected;
}

export function browserPlaybackBlockDetail(decision, { qualityIntent = "auto", canConvert = false } = {}) {
  if (qualityIntent === "original") return "This source cannot be opened without converting video, or its format is not yet verified. Choose another source or change video quality in Settings before starting a new selection.";
  if (decision.reason === "copy-unverified-encoder-unavailable")
    return "The original video format could not be verified for this device, and H.264 conversion is unavailable. Retry or choose another source.";
  if (decision.reason === "native-route-unverified-encoder-unavailable")
    return "The original playback route could not be verified, and H.264 conversion is unavailable. Retry or choose another source.";
  if (decision.reason === "hdr-color-metadata-unverified" || decision.sourceReason === "hdr-color-metadata-unverified")
    return "The original HDR transfer and primaries are unverified. Video conversion is unavailable for this source; choose another source.";
  if (decision.reason === "hdr-original-route-unavailable")
    return canConvert === true
      ? "The original HDR format is unavailable on this device. Choose another source or explicitly select compatibility video."
      : "The original HDR format is unavailable on this device. Choose another source; H.264 conversion is unavailable.";
  if (decision.reason === "h264-encoder-unavailable" && qualityIntent === "auto") {
    if (["unsupported-decoder", "device-decoding-unsupported"].includes(decision.sourceReason))
      return "This device does not report support for the original video decoder, and H.264 conversion is unavailable. Choose another source.";
    if (["unsupported-profile", "unsupported-hevc-profile", "unsupported-avc-profile", "unsupported-av1-profile", "unsupported-vpx-profile", "dolby-vision-profile", "contradictory-video-depth"].includes(decision.sourceReason))
      return "The original video profile or bit depth is unsupported or could not be verified, and H.264 conversion is unavailable. Retry or choose another source.";
  }
  return "H.264 conversion is not available on this device.";
}

// Bounded per-selection receipt: records only the calls the existing route policy
// actually makes. No additional decoder query, fetch, or media acquisition.
export function createPlaybackAdmissionObservation(options = {}) {
  const v = options.media?.video, m = options.media;
  const label = x => typeof x === "string" ? x.slice(0, 128) : null;
  const number = x => typeof x === "number" && Number.isFinite(x) ? x : null;
  const bool = x => typeof x === "boolean" ? x : null;
  const input = {
    available: Boolean(v),
    codec: label(v?.codec), profile: label(v?.profile), pixelFormat: label(v?.pixelFormat),
    hevcSampleEntry: label(v?.hevcSampleEntry),
    pix_fmt: label(v?.pix_fmt), bitsPerRawSample: number(v?.bitsPerRawSample),
    bitDepth: number(v?.bitDepth), reportedCompatibilityDepth: number(m?.compatibility?.video?.bitDepth),
    width: number(v?.width), height: number(v?.height), frameRate: number(v?.frameRate),
    colorRange: label(v?.colorRange), colorSpace: label(v?.colorSpace),
    colorTransfer: label(v?.colorTransfer), colorPrimaries: label(v?.colorPrimaries),
    color_range: label(v?.color_range), color_space: label(v?.color_space),
    color_transfer: label(v?.color_transfer), color_primaries: label(v?.color_primaries),
    dolbyVision: v?.dolbyVision ? { profile: number(v.dolbyVision.profile), baseLayerCompatibilityId: number(v.dolbyVision.baseLayerCompatibilityId) } : null,
    nativeFormat: label(m?.nativeFormat), videoStreamCount: number(m?.videoStreamCount),
    streamIndex: number(v?.streamIndex), attachedPic: number(v?.attachedPic),
    audioTrackCount: Array.isArray(m?.audioTracks) ? m.audioTracks.length : null,
    selectedAudioOrder: number(options.audioTrackOrder),
    selectedAudioStream: number(m?.audioTracks?.[options.audioTrackOrder]?.streamIndex),
    sourceStreamIdentity: originalSourceStreamEvidence(m, options.audioTrackOrder ?? 0),
    strictVideo: strictVideoEvidence(m), hdrRisk: automaticVideoHdrRisk(m)
  };
  const calls = [], advisory = [];
  let sealed = false;
  const append = (list, entry) => { if (!sealed && list.length < 8) list.push(entry); };
  const wrapped = {
    ...options,
    canPlayType(mime) {
      try {
        const value = options.canPlayType?.(mime);
        append(calls, { mime: label(mime), result: typeof value === "boolean" ? value : label(value), threw: false });
        return value;
      } catch (error) {
        append(calls, { mime: label(mime), result: null, threw: true });
        throw error;
      }
    },
    admissionObserve(mime, outcome, value) {
      append(advisory, { mime: label(mime), outcome, supported: bool(value?.supported),
        smooth: bool(value?.smooth), powerEfficient: bool(value?.powerEfficient) });
    }
  };
  return { options: wrapped, receipt(decision) {
    sealed = true;
    return { schema: "video-admission-observation-v1", input,
      canConvert: options.canConvert === true, qualityIntent: label(options.qualityIntent),
      originalDirectAvailable: options.originalDirectAvailable === true,
      canPlayType: calls.slice(), decodingInfoAvailable: typeof options.decodingInfo === "function",
      decodingInfo: advisory.slice(), decision: { mode: label(decision?.mode), reason: label(decision?.reason),
        sourceReason: label(decision?.sourceReason), copyVideo: bool(decision?.copyVideo), direct: bool(decision?.direct) } };
  } };
}

async function selectAutomaticPlaybackWithCapabilities({
  file = {}, media = null, canPlayType = () => "", decodingInfo = null, audioTrackOrder = 0, audioMode = "auto", canConvert = true, checkDevice = canConvert, exactOriginalAudio = false, directAllowed = true, requireWebmAudio = exactOriginalAudio, admissionObserve = null,
} = {}) {
  const selected = selectBrowserPlayback({ file, media, canPlayType, audioTrackOrder, audioMode, canConvert, exactOriginalAudio, directAllowed, requireWebmAudio });
  // The native AVC/HEVC encoderless startup path retains its established
  // canPlayType behavior; other known codecs and HDR honor device refusal.
  if (!selected.copyVideo || typeof decodingInfo !== "function" || !checkDevice) return selected;
  const video = media?.video;
  const codec = normalizeSourceCodec(video?.codec);
  // Use the same resolved source depth for advisory MIME as route selection.
  const depthEvidence = resolveVideoBitDepth(media);
  if (depthEvidence.conflict) return { mode: "transcode", direct: false, copyVideo: false, reason: "contradictory-video-depth" };
  const depth = depthEvidence.depth ?? 8;
  // Match the delivery container, not simply the video codec. A direct AV1
  // WebM can be supported even when the same browser rejects AV1 in MP4.
  const directWebm = selected.direct && /\.webm$/i.test(String(file.name || ""));
  const directHev1 = codec === "hevc" && selected.direct && video?.hevcSampleEntry === "hev1";
  const contentType = codec === "hevc" || codec === "h265" ? hevcDeliveryMime(depth, directHev1)
    : codec === "av1" ? (depth > 8 ? AV1_10_BIT : AV1_8_BIT).replace("video/mp4", directWebm ? "video/webm" : "video/mp4")
    : codec === "h264" || codec === "avc" ? 'video/mp4; codecs="avc1.640028"'
    : directWebm && ["vp8", "vp9"].includes(codec) ? 'video/webm; codecs="' + codec + '"' : "";
  const width = Number(video?.width);
  const height = Number(video?.height);
  if (!contentType || !width || !height) return selected;
  let capabilityTimer;
  const capabilityTimedOut = Symbol("capability-timeout");
  const deadline = new Promise(resolve => { capabilityTimer = setTimeout(() => resolve(capabilityTimedOut), 1000); });
  const query = mime => Promise.race([
    Promise.resolve().then(() => decodingInfo({
      type: "file",
      video: {
        contentType: mime, width, height,
        bitrate: Math.max(100_000, Number(media?.bitRate) || 8_000_000),
        framerate: Math.max(1, Number(video?.frameRate) || 24),
      },
    })),
    deadline,
  ]);
  try {
    // A driver/API stall must not indefinitely block starting otherwise
    // compatible video. The query is advisory; an expired result is ignored.
    const capabilities = await query(contentType);
    admissionObserve?.(contentType, capabilities === capabilityTimedOut ? "timeout" : "resolved", capabilities);
    if (capabilities === capabilityTimedOut) return selected;
    if (capabilities?.supported === false) {
      if ((codec === "av1" && directWebm) || directHev1) {
        const mp4Mime = directHev1 ? hevcDeliveryMime(depth) : contentType.replace("video/webm", "video/mp4");
        if (browserCanPlay(mp4Mime, canPlayType)) {
          // Direct WebM/hev1 was explicitly refused. Preserve encoded video
          // through existing MP4 remux only with positive advisory support.
          let alternative;
          try { alternative = await query(mp4Mime); admissionObserve?.(mp4Mime, alternative === capabilityTimedOut ? "timeout" : "resolved", alternative); }
          catch { admissionObserve?.(mp4Mime, "rejected", null); }
          if (alternative?.supported === true) {
            return { mode: "remux", direct: false, copyVideo: true, reason: "container",
              deviceInfo: { smooth: Boolean(alternative.smooth), powerEfficient: Boolean(alternative.powerEfficient) } };
          }
        }
      }
      return { mode: "transcode", direct: false, copyVideo: false, reason: "device-decoding-unsupported" };
    }
    return { ...selected, deviceInfo: capabilities?.supported
      ? { smooth: Boolean(capabilities.smooth), powerEfficient: Boolean(capabilities.powerEfficient) }
      : null };
  } catch {
    admissionObserve?.(contentType, "rejected", null);
    return selected;
  } finally {
    clearTimeout(capabilityTimer);
  }
}
const playerVolumeStates = new WeakMap();
let volumeBoostCurve;

function boostCurve() {
  volumeBoostCurve ??= Float32Array.from({ length: 8193 }, (_, index) => {
    const sample = 4 * index / 8192 - 2;
    const level = Math.abs(sample);
    return Math.sign(sample) * (level <= 0.7 ? level : 0.7 + 0.25 * Math.tanh((level - 0.7) / 0.25));
  });
  return volumeBoostCurve;
}

function applyPlayerBoost(graph, percent) {
  const boosted = percent > 100;
  // The shaper sees half-scale input so it can soft-limit the full +/-2 range.
  // A null curve passes standard playback through without peak processing.
  graph.gain.gain.value = boosted ? percent / 200 : 1;
  if (graph.boosted !== boosted) {
    graph.shaper.curve = boosted ? boostCurve() : null;
    graph.boosted = boosted;
  }
}

async function startPlayerBoost(media, state) {
  const view = media.ownerDocument?.defaultView;
  const Context = view?.AudioContext || view?.webkitAudioContext;
  if (!Context) return null;
  let context;
  try {
    const src = media.src || media.currentSrc;
    const base = media.ownerDocument.baseURI;
    if (src && new URL(src, base).origin !== new URL(base).origin) return null;
    context = new Context();
    await context.resume();
    // Keep the native audio path if the browser declined to start Web Audio
    // or the slider moved back before the context became ready.
    if (context.state !== "running" || state.requested <= 100) {
      void context.close().catch(() => {});
      return null;
    }
    const graph = { gain: context.createGain(), shaper: context.createWaveShaper(), boosted: false };
    applyPlayerBoost(graph, state.requested);
    graph.gain.connect(graph.shaper);
    graph.shaper.connect(context.destination);
    context.createMediaElementSource(media).connect(graph.gain);
    return graph;
  } catch {
    if (context) void context.close().catch(() => {});
    return null;
  }
}

export function getPlayerVolumePercent(media) {
  const native = Math.round(media.volume * 100);
  return native === 100 ? Math.max(native, playerVolumeStates.get(media)?.requested ?? native) : native;
}

export async function setPlayerVolumePercent(media, value) {
  const percent = Math.max(0, Math.min(200, Math.round(Number(value) || 0)));
  let state = playerVolumeStates.get(media);
  if (!state && percent > 100) {
    state = { requested: percent, graph: null, pending: null };
    playerVolumeStates.set(media, state);
  }
  if (state) state.requested = percent;
  media.volume = Math.min(percent, 100) / 100;
  if (state?.graph) applyPlayerBoost(state.graph, percent);
  if (percent <= 100 || state.graph) return true;

  state.pending ??= startPlayerBoost(media, state).then(graph => {
    state.graph = graph;
    state.pending = null;
    return graph;
  });
  const graph = await state.pending;
  if (state.requested <= 100) return true;
  if (!graph) {
    state.requested = 100;
    return false;
  }
  applyPlayerBoost(graph, state.requested);
  return true;
}

export function renderPlayerVolume(input, media, muted) {
  // The Android phone slider represents the native stream, not video.volume.
  if (!input || Object.hasOwn(input.dataset || {}, "phoneAttenuation")) return;
  const percent = muted ? 0 : getPlayerVolumePercent(media);
  const value = String(percent);
  if (input.value !== value) input.value = value;
  const valueText = percent > 100 ? `${value}% boost` : `${value}%`;
  if (input.getAttribute("aria-valuetext") !== valueText) {
    input.setAttribute("aria-valuetext", valueText);
    input.style.setProperty("--volume-fill", `${percent / 2}%`);
  }
}

// Transient, non-interactive meter. Both Android layouts use the same fixed
// 0-200 scale; a normal volume of 100 always meets the center without orange.
export function playerVolumeRailLevels(normal, boosted, muted = false) {
  const clamp = (n) => Math.max(0, Math.min(100, Math.round(Number(n) || 0)));
  const base = muted ? 0 : clamp(normal);
  const extra = base === 100 ? clamp(Number(boosted) - 100) : 0;
  return { base, extra, total: base + extra };
}

export function createPlayerVolumeRail(win, frame, { id, label }) {
  const doc = frame.ownerDocument;
  const meter = doc.createElement("div");
  meter.id = id;
  meter.className = "player-volume-rail";
  meter.hidden = true;
  meter.setAttribute("role", "meter");
  meter.setAttribute("aria-label", label);
  meter.setAttribute("aria-valuemin", "0");
  meter.setAttribute("aria-valuemax", "200");
  frame.append(meter);

  let timer = null;
  const hide = () => {
    if (timer !== null) win.clearTimeout(timer);
    timer = null;
    meter.hidden = true;
  };
  return {
    hide,
    show(normal, boosted, { muted = false, description = "" } = {}) {
      const { base, extra, total } = playerVolumeRailLevels(normal, boosted, muted);
      const text = description || `${total}%`;
      meter.style.setProperty("--rail-base", `${base / 2}%`);
      meter.style.setProperty("--rail-boost", `${50 + extra / 2}%`);
      meter.setAttribute("aria-valuenow", String(total));
      meter.setAttribute("aria-valuetext", text);
      meter.hidden = false;
      if (timer !== null) win.clearTimeout(timer);
      timer = win.setTimeout(hide, 1250);
    },
  };
}
