// What the bundled FFmpeg can decode for an H.264 compatibility conversion,
// and whether a failed conversion was the encoder's fault.
import { spawn } from "node:child_process";
import { normalizeMediaCodec } from "../../shared/media/media-compat.js";

const CODEC_QUERY_TIMEOUT_MS = 5000;
const FAILED_QUERY_RETRY_MS = 60_000;
const MAX_CODEC_LIST_BYTES = 1024 * 1024;
const CODEC_RETIREMENT_TIMEOUT_MS = 1000;

// `ffmpeg -codecs` marks a codec "D" when at least one decoder is compiled in.
// Android's LGPL build has no AV1, VC-1 or WMV decoder, so converting those
// sources could only fail after FFmpeg started.
export function parseFfmpegDecodableVideoCodecs(output) {
  const codecs = new Set();
  let table = false;
  for (const line of String(output || "").split(/\r?\n/)) {
    if (!table) {
      table = /^\s*-{4,}\s*$/.test(line);
      continue;
    }
    const match = /^\s([D.])[E.]V[I.][L.][S.]\s+(\S+)/.exec(line);
    if (match?.[1] === "D") codecs.add(match[2].toLowerCase());
  }
  return codecs;
}

function queryDecodableVideoCodecs(binary, timeoutMs, spawnFn, onRetired) {
  return new Promise((resolve) => {
    let settled = false;
    let failed = false;
    let retired = false;
    let size = 0;
    const output = [];
    let child;
    let timer, retirementTimer;
    const done = (codecs) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(retirementTimer);
      resolve(codecs);
    };
    const retire = () => {
      if (retired) return;
      retired = true;
      onRetired();
    };
    const fail = () => {
      if (failed || retired) return;
      failed = true;
      output.length = 0;
      clearTimeout(timer);
      // A killed or errored child is not a closed child. Bound the caller's
      // wait, but leave its cache slot reserved until close is observed.
      retirementTimer = setTimeout(() => done(null), CODEC_RETIREMENT_TIMEOUT_MS);
      try { child.kill("SIGKILL"); } catch {}
    };
    try {
      child = spawnFn(binary, ["-hide_banner", "-codecs"], { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      retire();
      done(null);
      return;
    }
    timer = setTimeout(fail, Math.max(1, timeoutMs));
    child.stdout?.on("data", (chunk) => {
      if (failed || retired) return;
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (size + bytes.length > MAX_CODEC_LIST_BYTES) { fail(); return; }
      output.push(bytes);
      size += bytes.length;
    });
    child.stdout?.on("error", fail);
    child.on("error", fail);
    child.once("close", (code) => {
      retire();
      const codecs = !failed && code === 0 ? parseFfmpegDecodableVideoCodecs(Buffer.concat(output, size).toString("utf8")) : null;
      output.length = 0;
      // An unreadable list must not block conversion; keep the old behavior.
      done(codecs?.size ? codecs : null);
    });
  });
}

const inventories = new Map();

/** Resolves to the decodable video codec names, or null when unknown. */
export function ffmpegDecodableVideoCodecs(binary, {
  timeoutMs = CODEC_QUERY_TIMEOUT_MS, spawnFn = spawn, now = Date.now,
} = {}) {
  if (!binary) return Promise.resolve(null);
  const cached = inventories.get(binary);
  if (cached && (cached.pending || cached.known || now() - cached.at < FAILED_QUERY_RETRY_MS)) return cached.promise;
  const entry = { at: now(), known: false, pending: true, promise: null };
  entry.promise = queryDecodableVideoCodecs(binary, timeoutMs, spawnFn, () => {
    entry.pending = false;
    entry.at = now();
  }).then((codecs) => {
    entry.known = Boolean(codecs);
    entry.at = now();
    return codecs;
  });
  inventories.set(binary, entry);
  return entry.promise;
}

export function resetDecodableVideoCodecCache() {
  inventories.clear();
}

/**
 * True only when the probed source codec is positively absent from the
 * bundled FFmpeg. An unknown codec or an unreadable decoder list keeps the
 * previous behavior of attempting the conversion.
 */
export async function conversionDecoderMissing(binary, probedCodec, options) {
  const codec = normalizeMediaCodec(probedCodec);
  if (!codec) return false;
  const decodable = await ffmpegDecodableVideoCodecs(binary, options);
  return Boolean(decodable && !decodable.has(codec));
}

export function conversionDecoderMissingMessage(probedCodec) {
  const codec = normalizeMediaCodec(probedCodec).toUpperCase();
  return `This ${codec} video cannot be converted to H.264: this build has no ${codec} decoder`;
}

// Hardware encoder blame must not follow a failure on the input side. A
// retired torrent stream, missing decoder or damaged source would otherwise
// switch every later Windows conversion to software, or report Android
// conversion unavailable, for five minutes.
const INPUT_FAILURES = [
  /Decoder \(codec [^)]+\) not found/i, // FFmpeg 6
  /no decoder found for/i, // FFmpeg 7
  /Server returned (?:\d{3}|[45]XX)/i,
  /HTTP error \d{3}/i,
  /Connection (?:refused|reset by peer|timed out)/i,
  /Invalid data found when processing input/i,
  /Error opening input/i,
  /Error while decoding stream/i,
  /partial file/i,
  /Stream map '[^']*' matches no streams/i,
  /Input\/output error/i,
];

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const ENCODER_EVIDENCE = /encod|\bh264_(?:amf|qsv|nvenc|mf|mediacodec)\b|\blibx264\b/i;

/** "encoder", "input" or "unknown". Ambiguous failures stay "unknown". */
export function classifyFfmpegFailure(stderr, encoder) {
  const text = String(stderr || "");
  if (!text.trim()) return "unknown";
  const encoderName = encoder ? new RegExp(`\\b${escapeRegExp(encoder)}\\b`, "i") : null;
  if (ENCODER_EVIDENCE.test(text) || encoderName?.test(text)) return "encoder";
  return INPUT_FAILURES.some((pattern) => pattern.test(text)) ? "input" : "unknown";
}
