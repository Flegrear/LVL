// The browser's fMP4 clock begins at zero even when -noaccurate_seek copies
// video from an earlier source keyframe. This probe MUST fail closed: guessing
// the original requested seek timestamp would shift embedded subtitles.
import { spawn } from "node:child_process";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { mediaAdmissionsClosed, registerMediaShutdownChild, stopRegisteredMediaChild } from "./media-shutdown.js";

// HTTP 200 must not announce a playable stream merely because FFmpeg spawned.
// An empty muxer output (or only ftyp/moov without a media fragment) could
// reach Android as video/mp4 200 with zero/tiny bytes and plausibly trigger
// MediaError 4. The historical device failure remains unproven. Bound the
// cold-start bytes until a real fMP4 mdat begins.
// This is structural admission, NOT a decoder/keyframe or codec proof.
const MAX_TRANSCODE_MP4_STARTUP_BYTES = 4 * 1024 * 1024;
function startupMediaError(message = "FFmpeg did not produce an MP4 media fragment") {
  return Object.assign(new Error(message), { statusCode: 502 });
}

// The producer owns immutable stdout chunks until the Transform releases them.
// Consume each top-level header once; skip metadata bodies by their absolute
// end offset. Keep only a 16-byte header scratch besides the existing queue.
function createTranscodeMp4FirstMediaScanner(maxBytes) {
  const bytes = Buffer.allocUnsafe(16);
  let at = 0;
  let filled = 0;
  let header = 8;
  let bodyType = null;
  let bodyEnd = 0;
  let mediaPayloadAt = null;
  let fileType = false;
  let movieHeader = false;
  let fragment = false;

  return (chunk, length) => {
    const chunkStart = length - chunk.length;
    let cursor = 0;
    while (true) {
      if (mediaPayloadAt !== null) return length > mediaPayloadAt;
      if (bodyType !== null) {
        if (length < bodyEnd) return false;
        // Order checks occur only after the whole non-mdat box is available,
        // exactly as in the old prefix scanner (including malformed boxes).
        if (bodyType === "ftyp") {
          if (fileType) throw startupMediaError("Duplicate MP4 file-type header");
          fileType = true;
        } else if (bodyType === "moov") {
          if (!fileType || movieHeader || fragment)
            throw startupMediaError("Unordered MP4 initialization");
          movieHeader = true;
        } else if (bodyType === "moof") {
          if (!movieHeader || fragment) throw startupMediaError("Unordered MP4 fragment");
          fragment = true;
        }
        at = bodyEnd;
        cursor = at - chunkStart;
        bodyType = null;
        filled = 0;
        header = 8;
      }

      const take = Math.min(header - filled, chunk.length - cursor);
      if (take > 0) {
        chunk.copy(bytes, filled, cursor, cursor + take);
        filled += take;
        cursor += take;
      }
      if (filled < header) return false;

      let size = bytes.readUInt32BE(0);
      const type = bytes.toString("ascii", 4, 8);
      if (size === 1) {
        if (header === 8) {
          header = 16;
          continue;
        }
        const large = bytes.readBigUInt64BE(8);
        if (large > BigInt(Number.MAX_SAFE_INTEGER)) throw startupMediaError("Unbounded MP4 atom");
        size = Number(large);
      }
      if (size === 0 && type !== "mdat" || size !== 0 && size < header)
        throw startupMediaError("Invalid MP4 atom size");
      if (!fileType && (at !== 0 || type !== "ftyp" || size < 16))
        throw startupMediaError("MP4 output has no file-type header");
      if (type === "mdat") {
        if (!movieHeader || !fragment || (size !== 0 && size <= header))
          throw startupMediaError("MP4 has no ordered media fragment header");
        // A declared mdat may be much larger than the bounded prefix.
        // Require one actual payload byte; never inspect or copy it here.
        mediaPayloadAt = at + header;
        return length > mediaPayloadAt;
      }
      if (size > maxBytes || size > maxBytes - at)
        throw startupMediaError("MP4 startup metadata exceeds the bounded prefix");
      // Unknown bounded boxes are accepted; do not read any box body.
      bodyType = type;
      bodyEnd = at + size;
    }
  };
}

/** Preserve each original byte and stream backpressure after first-media proof.
 * No output is forwarded and onReady is never called for empty/metadata-only
 * output. Callers own HTTP errors, child teardown and source lease lifetime.
 */
export function createTranscodeMp4StartupGate(onReady, { maxBytes = MAX_TRANSCODE_MP4_STARTUP_BYTES, isCurrent = null, observePrefix = null } = {}) {
  if (typeof onReady !== "function" || !Number.isSafeInteger(maxBytes)
    || maxBytes < 64 || maxBytes > MAX_TRANSCODE_MP4_STARTUP_BYTES || (isCurrent !== null && typeof isCurrent !== "function"))
    throw new TypeError("Invalid bounded transcode MP4 startup gate");
  let ready = false;
  let pending = [];
  let length = 0;
  let scan = createTranscodeMp4FirstMediaScanner(maxBytes);
  const gate = new Transform({
    transform(chunk, _encoding, callback) {
      // Check before forwarding even after startup admission. Already queued
      // network bytes cannot be recalled; retire the producer on first stale chunk.
      try { assertMediaOwnerCurrent(isCurrent); } catch (error) { callback(error); return; }
      if (ready) { callback(null, chunk); return; }
      // FFmpeg stdout is the producer; no disk or second probe is involved.
      if (chunk.length > maxBytes - length) {
        callback(startupMediaError("MP4 first media fragment exceeded startup budget"));
        return;
      }
      pending.push(chunk);
      length += chunk.length;
      try {
        if (!scan(chunk, length)) { callback(); return; }
        const prefix = Buffer.concat(pending, length);
        if (observePrefix !== null) { try { observePrefix(prefix); } catch {} assertMediaOwnerCurrent(isCurrent); }
        onReady();
        assertMediaOwnerCurrent(isCurrent);
        ready = true;
        pending = [];
        length = 0;
        scan = null;
        callback(null, prefix);
      } catch (error) { callback(error); }
    },
    flush(callback) {
      // Exit 0 with ftyp/moov only is still NOT a playable movie.
      pending = [];
      length = 0;
      scan = null;
      try { assertMediaOwnerCurrent(isCurrent); } catch (error) { callback(error); return; }
      callback(ready ? null : startupMediaError());
    },
  });
  Object.defineProperty(gate, "mediaReady", { get: () => ready });
  return fenceReadableOwner(gate, isCurrent);
}

function assertMediaOwnerCurrent(isCurrent) {
  if (isCurrent !== null && isCurrent() !== true)
    throw Object.assign(new Error("Original media response owner retired"), {statusCode:409});
}

/* A Transform may retain bytes in its own readable queue after _transform.
 * Fence the public read boundary as well as new input. Already written HTTP
 * bytes are irrevocable; no claim that this retracts transport buffers. */
function fenceReadableOwner(stream, isCurrent) {
  if (isCurrent === null) return stream;
  const read = stream.read;
  stream.read = function(size) {
    if (this.destroyed) return null;
    try { assertMediaOwnerCurrent(isCurrent); }
    catch (error) { this.destroy(error); return null; }
    return read.call(this, size);
  };
  return stream;
}

// Only the active copied FFmpeg response is watched (bounded by foreground
// admission slots). Retire an idle/backpressured producer without waiting for
// another stdout chunk. The caller retains its lease until actual child close.
export function watchOriginalMediaOwner({ req, res, isCurrent, onRetired }) {
  if (typeof isCurrent !== "function" || typeof onRetired !== "function")
    throw new TypeError("Missing original owner retirement callback");
  let timer = null, disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    if (timer !== null) clearInterval(timer);
    req.off("aborted", dispose);
    res.off("finish", dispose);
    res.off("close", dispose);
  };
  const check = () => {
    if (disposed) return;
    if (res.writableFinished) { dispose(); return; }
    let current = false;
    try { current = !req.aborted && !res.destroyed && isCurrent() === true; } catch {}
    if (!current) { dispose(); onRetired(); }
  };
  req.once("aborted", dispose);
  res.once("finish", dispose);
  res.once("close", dispose);
  timer = setInterval(check, 250);
  timer.unref?.();
  check();
  return dispose;
}

// Pass through bytes without rewriting them, preserving backpressure. The
// caller owns source/response cleanup; no new timers or readers are allocated.
export function createOwnedMediaByteGate(isCurrent) {
  if (typeof isCurrent !== "function") throw new TypeError("Missing media owner");
  return fenceReadableOwner(new Transform({
    transform(chunk, _encoding, callback) {
      try { assertMediaOwnerCurrent(isCurrent); callback(null, chunk); }
      catch (error) { callback(error); }
    },
    flush(callback) {
      try { assertMediaOwnerCurrent(isCurrent); callback(); }
      catch (error) { callback(error); }
    },
  }), isCurrent);
}

// Direct and complete-cache readers have no child-process watchdog. Keep
// the same byte fence, and retire a stalled reader without waiting for data.
// The caller owns its reader lease until this pipeline settles.
export async function pipeOwnedMediaResponse(source, req, res, isCurrent, onAcceptedBytes = null) {
  const gate = createOwnedMediaByteGate(isCurrent);
  const retire = () => gate.destroy(Object.assign(new Error("Original media response owner retired"), {statusCode:409}));
  const done = pipeline(source, gate, res);
  // Register AFTER the pipe's destination listener: only nonempty bytes
  // leaving the fenced gate towards this live response count as progress.
  // This is not a browser receipt or decoded-frame proof.
  const progress = chunk => {
    if (!chunk?.length || req.aborted || res.destroyed || res.writableEnded || gate.destroyed) return;
    try { if (onAcceptedBytes(chunk.length) === false) retire(); }
    catch { retire(); }
  };
  let dispose = () => {};
  try {
    if (typeof onAcceptedBytes === "function") gate.on("data", progress);
    req.once("aborted", retire);
    dispose = watchOriginalMediaOwner({req,res,isCurrent,onRetired:retire});
    if (req.aborted) retire();
    await done;
  } finally {
    dispose();
    req.off("aborted", retire);
    if (typeof onAcceptedBytes === "function") gate.off("data", progress);
  }
}

// LVL's Android app waits longer: a phone's torrent can take several seconds to fetch the
// pieces at a new position, and waiting that long beats reporting a failed seek. It also reads
// 24 video packets from the keyframe instead of everything up to 0.6 s past the target (up to
// a whole GOP, megabytes a phone's torrent may still have to fetch): only the first packet and
// the first decoded frame are used, and 24 packets cover B-frame reordering.
const ON_PHONE = process.platform === "android";
const TIMEOUT_MS = ON_PHONE ? 16_000 : 8_000;
const READ_TIMEOUT_MICROSECONDS = ON_PHONE ? "12000000" : "5000000";
const READ_SPAN = ON_PHONE ? "+#24" : "+0.6";
const OUTPUT_LIMIT = 16 * 1024;
const MAX_PREROLL_SECONDS = 15;
const AV1_DECODER_INVENTORY_TIMEOUT_MS = 2_000;
const AV1_DECODER_INVENTORY_BYTES = 128 * 1024;

function invalid(message, statusCode = 422, code = null) {
  return Object.assign(new Error(message), { statusCode }, code ? { code } : {});
}

// This is a capability check on the exact executable used for the source
// probe, not a decoder or timestamp proof. A complete inventory without an
// AV1 decoder can refuse before touching torrent pieces. An unknown format
// must never be mistaken for a negative inventory.
export function parseAv1SeekDecoderInventory(output) {
  if (typeof output !== "string") return null;
  const lines = output.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (lines[0] !== "Decoders:") return null;
  const separator = lines.findIndex(line => /^-{6,}$/.test(line));
  const legend = lines.slice(1, separator);
  if (separator < 4 || !legend.every(line => /^[.A-Z]{6}\s+=\s+\S/.test(line))
    || !["V.....", "A.....", "S....."].every(flag => legend.some(line => line.startsWith(flag + " "))))
    return null;
  let videoCount = 0, hasAv1 = false;
  const names = new Set();
  for (const line of lines.slice(separator + 1)) {
    const row = /^([VAS])[.A-Z]{5}\s+([a-zA-Z0-9_.-]+)\s+(.+)$/.exec(line);
    if (!row || names.has(row[2])) return null;
    names.add(row[2]);
    if (row[1] !== "V") continue;
    videoCount++;
    // Native AV1, common external decoders, and alternate names annotated
    // with the underlying AV1 codec in FFmpeg's decoder descriptions.
    if (/^(?:av1(?:_|$)|libdav1d$|libaom-av1$)/i.test(row[2])
      || /\bAV1\b/i.test(row[3])) hasAv1 = true;
  }
  return videoCount > 0 ? hasAv1 : null;
}

function av1CapabilityUnverified(reason = "inventory format unrecognized") {
  return invalid(`Original AV1 seek decoder capability could not be verified (${reason}). The video was not downgraded.`, 422, "AV1_SEEK_DECODER_CAPABILITY_UNVERIFIED");
}

// Expose only fixed, reviewed failure codes/messages across the two HTTP
// seek routes. Native process errors and source details are not part of this
// public capability contract.
export function av1SeekPublicFailure(error) {
  if (error?.statusCode !== 422) return null;
  switch (error.code) {
    case "AV1_SEEK_DECODER_UNAVAILABLE":
      return { code: error.code, error: "Original AV1 seek is unavailable on this runtime because its probe has no AV1 decoder. The video was not downgraded." };
    case "AV1_SEEK_DECODER_CAPABILITY_UNVERIFIED":
      return { code: error.code, error: "Original AV1 seek decoder capability could not be verified. The video was not downgraded." };
    case "AV1_SEEK_DECODED_FRAME_UNAVAILABLE":
      return { code: error.code, error: "Original AV1 seek has no verified decoded display frame. The video was not downgraded." };
    default: return null;
  }
}

function requireAv1SeekDecoder(output) {
  const available = parseAv1SeekDecoderInventory(output);
  if (available === false)
    throw invalid("Original AV1 seek is unavailable: the bundled FFprobe has no AV1 decoder. The video was not downgraded.", 422, "AV1_SEEK_DECODER_UNAVAILABLE");
  if (available !== true)
    throw av1CapabilityUnverified();
}

export function parseCopiedSeekOrigin(payload, requestedStartSeconds, expectedVideo = null) {
  const requested = Number(requestedStartSeconds);
  if (!Number.isFinite(requested) || requested <= 0 || requested > 24 * 60 * 60)
    throw invalid("Invalid copied-video seek timestamp", 400);
  const stream = payload?.streams?.[0];
  if (!["h264", "hevc", "av1"].includes(String(stream?.codec_name || "").toLowerCase()))
    throw invalid("Source codec cannot be verified for a copied-video seek");
  const av1 = String(stream.codec_name).toLowerCase() === "av1";
  if (expectedVideo && (payload.streams.length!==1 || stream.index!==expectedVideo.index || stream.codec_name!==expectedVideo.codec))
    throw invalid("Copied-video seek source stream changed");
  // Even a legacy AV1 probe selects exactly v:0. Its packet and decoded
  // frame must belong to that same reported stream, not just share a PTS.
  // A decoder inventory is never a substitute for this source proof.
  if (av1 && (!Array.isArray(payload.streams) || payload.streams.length !== 1
    || !Number.isSafeInteger(stream.index) || stream.index < 0))
    throw invalid("Copied-video AV1 source stream identity cannot be verified");
  const proofIndex = expectedVideo ? expectedVideo.index : av1 ? stream.index : null;
  const strictClock = av1 || expectedVideo!==null;
  // FFprobe normally emits decimal strings; null, empty, booleans and
  // whitespace must never be coerced to a verified AV1 zero timestamp.
  const explicitClock = value => (typeof value === "number" || (typeof value === "string" &&
    /^[+-]?\d+(?:\.\d+)?$/.test(value))) && Number.isFinite(Number(value));
  // Edit lists, negative start times and nonzero stream origins can change how
  // FFmpeg normalizes PTS. Do not offer a guessed clock for these sources.
  const startTimes = [stream?.start_time, payload?.format?.start_time];
  if (strictClock && (!startTimes.every(explicitClock) || !explicitClock(payload?.format?.duration)))
    throw invalid(av1 ? "Missing or ambiguous AV1 source timeline" : "Missing or ambiguous copied-video source timeline");
  if (startTimes.some((value) => value != null && (!Number.isFinite(Number(value)) || Math.abs(Number(value)) > 0.05)))
    throw invalid("Nonzero or ambiguous source timeline cannot be safely copied");
  const duration = Number(payload?.format?.duration);
  if (!Number.isFinite(duration) || duration <= 0 || requested > duration - 0.25)
    throw invalid("Copied-video seek is outside the verified movie duration");
  // FFprobe combines the collections under packets_and_frames when asked to
  // show both in the same invocation (otherwise each has its own array).
  const combined = payload?.packets_and_frames || [];
  const packet = payload?.packets?.[0] || combined.find((entry) => entry.type === "packet");
  const frame = payload?.frames?.[0] || combined.find((entry) => entry.type === "frame");
  if (av1 && !frame) {
    if (proofIndex !== null && packet && packet.stream_index !== proofIndex)
      throw invalid("Copied-video seek packet/frame stream changed");
    throw invalid("Original AV1 seek has no verified decoded display frame. The video was not downgraded.", 422, "AV1_SEEK_DECODED_FRAME_UNAVAILABLE");
  }
  if (proofIndex !== null && (packet?.stream_index !== proofIndex || frame?.stream_index !== proofIndex))
    throw invalid("Copied-video seek packet/frame stream changed");
  if (strictClock && (!explicitClock(packet?.pts_time) || !explicitClock(frame?.best_effort_timestamp_time)
    || !(frame?.key_frame === 1 || frame?.key_frame === "1")))
    throw invalid(av1 ? "Copied-video AV1 keyframe and decoded display timestamp cannot be verified" : "Copied-video keyframe and decoded display timestamp cannot be verified");
  const pts = Number(packet?.pts_time);
  const displayPts = Number(frame?.best_effort_timestamp_time);
  if (!packet || !frame || !String(packet.flags || "").startsWith("K") || Number(frame.key_frame) !== 1
    || !Number.isFinite(pts) || !Number.isFinite(displayPts) || pts < 0 || displayPts < 0
    || Math.abs(pts - displayPts) > 0.02 || displayPts > requested + 0.001
    || requested - displayPts > MAX_PREROLL_SECONDS)
    throw invalid("Copied-video seek keyframe and decoded display timestamp do not agree");
  const effectiveStartSeconds = Math.round(displayPts * 1_000_000) / 1_000_000;
  return { requestedStartSeconds: requested, effectiveStartSeconds,
    prerollSeconds: Math.round((requested - effectiveStartSeconds) * 1_000_000) / 1_000_000, verified: true };
}

export async function probeCopiedSeekOrigin({ source, requestedStartSeconds, executable, signal,
  timeoutMs = TIMEOUT_MS, maxOutputBytes = OUTPUT_LIMIT, onRetired = null, spawnFn = spawn,
  expectedVideo = null, android = ON_PHONE } = {}) {
  // The caller has already reserved its probe slot and torrent source lease.
  // It can detach a timed-out HTTP waiter immediately, but must retain both
  // resources until the exact OS child closes or a no-PID spawn fails.
  let retirementNotified = false;
  const retire = () => {
    if (retirementNotified) return;
    retirementNotified = true;
    onRetired?.();
  };
  const requested = Number(requestedStartSeconds);
  if (!Number.isFinite(requested) || requested < 0 || requested > 24 * 60 * 60) {
    retire();
    throw invalid("start must be a finite nonnegative movie time", 400);
  }
  if (signal?.aborted) { retire(); throw invalid("Copied-video seek probe cancelled", 499); }
  if (!executable) { retire(); throw invalid("Bundled FFprobe is unavailable", 503); }
  if (!source || typeof source !== "string") { retire(); throw invalid("Missing source URL", 400); }
  if (requested === 0) {
    retire();
    return { requestedStartSeconds: 0, effectiveStartSeconds: 0, prerollSeconds: 0, verified: true };
  }
  if (expectedVideo && (!Number.isSafeInteger(expectedVideo.index) || expectedVideo.index<0 || expectedVideo.index>100000
    || !["h264","hevc","av1"].includes(expectedVideo.codec))) { retire(); throw invalid("Invalid copied-video stream identity"); }
  // The Android bundle can demux and copy AV1 without having an AV1 decoder.
  // Query its actual decoder table before an AV1 cold seek reads source bytes.
  // No cache keyed only by path or assumption about a future native bundle.
  // The same caller slot/lease stays reserved across both sequential children;
  // only the final child (or a failed inventory's actual retirement) releases it.
  let sourceTimeoutMs = timeoutMs;
  if (android && expectedVideo?.codec === "av1") {
    const started = performance.now();
    let inventoryRetired = false, inventoryFailed = false;
    try {
      await runOwnedCopiedSeekProbe({
        executable, args: ["-hide_banner", "-v", "error", "-decoders"], signal, spawnFn,
        timeoutMs: Math.min(timeoutMs, AV1_DECODER_INVENTORY_TIMEOUT_MS),
        maxOutputBytes: AV1_DECODER_INVENTORY_BYTES,
        onRetired: () => {
          inventoryRetired = true;
          if (inventoryFailed) retire();
        },
        parseOutput: requireAv1SeekDecoder, inventory: true,
      });
    } catch (error) {
      inventoryFailed = true;
      if (inventoryRetired) retire();
      throw error;
    }
    // Successful output is returned only on exact child close. Recheck
    // cancellation/shutdown in the next child admission before source access.
    sourceTimeoutMs = Math.ceil(timeoutMs - (performance.now() - started));
    if (sourceTimeoutMs <= 0) {
      retire();
      throw invalid("Copied-video seek probe timed out", 504);
    }
  }
  const args = [
    "-v", "error",
    ...(source.startsWith("http://127.0.0.1:") ? ["-rw_timeout", READ_TIMEOUT_MICROSECONDS, "-seekable", "1"] : []),
    "-probesize", "1048576", "-analyzeduration", "1000000",
    // Match FFmpeg's input -ss on the same file. Read a small amount past the
    // demuxer's preceding keyframe, enough to decode even with B-frame reorder.
    "-read_intervals", `${requested}%${READ_SPAN}`, "-select_streams", expectedVideo ? String(expectedVideo.index) : "v:0",
    "-show_packets", "-show_frames",
    // The origin proof only reads the listed clock/identity fields. HEVC HDR
    // frame side data can exhaust the fixed 16 KiB JSON cap before proof.
    // Suppress unneeded side-data fields and whitespace, not the actual
    // packets, decoded frames, timestamps, or existing resource limits.
    "-show_entries", "stream=index,codec_name,start_time:format=duration,start_time:packet=stream_index,pts_time,flags:frame=stream_index,key_frame,best_effort_timestamp_time"
      + (expectedVideo?.codec === "hevc" ? ":side_data=" : ""),
    "-of", expectedVideo?.codec === "hevc" ? "json=compact=1" : "json", source,
  ];
  return runOwnedCopiedSeekProbe({
    executable, args, signal, spawnFn, timeoutMs: sourceTimeoutMs, maxOutputBytes,
    onRetired: retire,
    parseOutput: output => {
      let parsed;
      try { parsed = JSON.parse(output); } catch { throw invalid("Copied-video seek probe returned invalid JSON"); }
      return parseCopiedSeekOrigin(parsed, requested, expectedVideo);
    },
  });
}

function runOwnedCopiedSeekProbe({ executable, args, signal, spawnFn, timeoutMs, maxOutputBytes,
  onRetired, parseOutput, inventory = false }) {
  return new Promise((resolve, reject) => {
    // This gate runs in the same synchronous turn as spawn. The registry
    // separately handles shutdown beginning inside an injected/spawn wrapper
    // before we can register the child.
    if (mediaAdmissionsClosed()) {
      onRetired();
      reject(invalid("Media server is shutting down", 503));
      return;
    }
    if (signal?.aborted) {
      onRetired();
      reject(invalid("Copied-video seek probe cancelled", 499));
      return;
    }
    let probe;
    try { probe = spawnFn(executable, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }); }
    catch (error) {
      onRetired();
      reject(inventory ? av1CapabilityUnverified("inventory launch failed")
        : invalid(error.message || "Could not launch FFprobe", 502));
      return;
    }
    // Register the exact returned ChildProcess before any await or response
    // settlement. Even a racing shutdown rejection remains registered until
    // this child has actually retired.
    const admitted = registerMediaShutdownChild(probe, onRetired);
    const outputChunks = [];
    let outputBytes = 0;
    let diagnostic = "";
    let settled = false;
    let timer = null;
    const stop = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancelled);
      // The registry may retain a cancelled child until physical close.
      // Discard collected output immediately without removing error guards.
      outputChunks.length = 0;
      diagnostic = "";
      if (error) {
        // A successful kill() does not mean the process has exited. This
        // shared helper sends TERM, escalates a still-running PID to KILL and
        // drains exited pipes; the registry retains actual ownership.
        if (admitted && !probe.spawnFailure &&
            Number.isSafeInteger(probe.pid) && probe.pid > 0)
          void stopRegisteredMediaChild(probe, 2500);
        reject(error);
      }
      else resolve(value);
    };
    const cancelled = () => stop(invalid("Copied-video seek probe cancelled", 499));
    timer = setTimeout(() => stop(inventory ? av1CapabilityUnverified("inventory timed out")
      : invalid("Copied-video seek probe timed out", 504)), timeoutMs);
    timer.unref?.();
    signal?.addEventListener("abort", cancelled, { once: true });
    probe.stdout?.on("data", (chunk) => {
      if (settled) return;
      if (chunk.length > maxOutputBytes - outputBytes) {
        stop(inventory ? av1CapabilityUnverified("inventory exceeded output budget")
          : invalid("Copied-video seek probe exceeded output budget", 422));
        return;
      }
      outputBytes += chunk.length;
      outputChunks.push(chunk);
    });
    probe.stderr?.on("data", (chunk) => { if (!settled && diagnostic.length < 1024) diagnostic += chunk.toString("utf8").slice(0, 1024 - diagnostic.length); });
    const pipeFailed = () => stop(inventory ? av1CapabilityUnverified("inventory output failed")
      : invalid("Copied-video seek probe output failed", 502));
    // A readable close before EOF means output is incomplete, even if the
    // child eventually reports exit zero. Retain the exact child until its
    // registry retirement; reject the detached waiter immediately.
    for (const pipe of [probe.stdout, probe.stderr]) {
      pipe?.on("error", pipeFailed);
      pipe?.once("close", () => {
        if (pipe.readableEnded !== true) pipeFailed();
      });
    }
    // Keep error listeners for the lifetime of the exact child and its pipes:
    // a late error during cancellation must not escape as an unhandled event.
    probe.on("error", (error) => stop(inventory ? av1CapabilityUnverified("inventory process failed")
      : invalid(error.message || "FFprobe failed", 502)));
    probe.once("close", (code, childSignal) => {
      if (settled) return;
      if (code !== 0 || childSignal) return stop(inventory
        ? av1CapabilityUnverified("inventory process did not exit successfully")
        : invalid(diagnostic.trim() || "Copied-video seek probe could not read source", 422));
      if (probe.stdout?.readableEnded !== true || probe.stderr?.readableEnded !== true)
        return pipeFailed();
      // Decode once after exact byte accounting. A UTF-8 character may span
      // two stdout chunks; per-chunk conversion can corrupt or inflate it.
      try { stop(null, parseOutput(Buffer.concat(outputChunks, outputBytes).toString("utf8"))); }
      catch (error) { stop(error); }
    });
    if (!admitted) return stop(invalid("Media server is shutting down", 503));
    if (signal?.aborted) cancelled();
  });
}
