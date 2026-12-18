// Transcoding a torrent's video with FFmpeg, and the encoder it uses.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { pipeline } from "node:stream/promises";
import ffmpegPath from "ffmpeg-static";
import { SPEECH_SAMPLE_RATE } from "../../shared/subtitles/subtitle-sync.js";
import { speechTapeWriter } from "../media/speech-tape.js";
import { createTranscodePlan, transcodeVideoFilter } from "../../shared/media/media-compat.js";
import { detectHardwareH264Encoder, hardwareVideoEncodingArgs } from "../media/hardware-transcode.js";
import { classifyFfmpegFailure, conversionDecoderMissing, conversionDecoderMissingMessage } from "../media/conversion-capability.js";
import { pruneExitedTranscodes } from "../media/transcode-slot-lifecycle.js";
import { mediaAdmissionsClosed, stopRegisteredMediaChild } from "../media/media-shutdown.js";
import { pipeRemuxAhead } from "../media/remux-run-ahead.js";
import { isTorrentFileFullyVerified } from "../media/verified-torrent-file.js";
import { evaluateEncodedH264CacheEligibility } from "../media/transcode-cache-eligibility.js";
import {
  activeTranscodes, indexedVideoCache, MAX_TORRENT_VIDEO_BYTES, MAX_TRANSCODE_JOBS, playbackTrace,
  port, progressiveIndexCache, remuxSegmentCache, storage, torrentSessions, VIDEO_EXTENSIONS,
} from "../../server.js";
import { json } from "../app/http-helpers.js";
import {
  internalTorrentSource, rejectOversizeVideo, scheduleSessionExpiry, trackOpenStream, captureTorrentMediaProgress,
} from "../torrents/torrent-sessions.js";
import { copiedSeekOrigin } from "./torrent-stream.js";
import { trackTorrentProducerRetirement } from "../torrents/directory-admission.js";
import { getCachedMediaProbe, probeTorrentFile, isCurrentNativeMediaProbe, nativeCopyProbeGeneration, createActiveNativeHevcCopyOwner, acquireCurrentHevcSourceConfig } from "../media/torrent-probe.js";
import { originalSourceStreamEvidence } from "../../shared/media/source-video-evidence.js";
import {observeHevcOutputConfig,hevcOutputDiagnosticHeaders} from "../media/hevc-output-config-diagnostic.js";
import { createTranscodeMp4StartupGate, createOwnedMediaByteGate, watchOriginalMediaOwner, pipeOwnedMediaResponse, av1SeekPublicFailure } from "../media/transcode-start.js";

// Only the optional, short, verified SDR encoded-output cache needs a precise
// FFmpeg binary identity. Hash real bytes lazily with bounded streaming memory;
// a transient read failure must not poison every later cache attempt, and a
// replaced binary may never inherit the old cached digest.
let ffmpegBinaryFingerprintPromise = null;
let ffmpegBinaryFingerprintStamp = null;
let ffmpegFingerprintRetryAt = 0;
const FAILED_FINGERPRINT_RETRY_MS = 30_000;
function ffmpegBinaryStamp() {
  const stat = fs.statSync(ffmpegPath);
  if (!stat.isFile() || !Number.isSafeInteger(stat.size) || stat.size <= 0)
    throw new Error("Unverified FFmpeg binary");
  return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(":");
}
async function exactFfmpegFingerprint() {
  if (!ffmpegPath) return null;
  let stamp;
  try { stamp = ffmpegBinaryStamp(); }
  catch {
    ffmpegBinaryFingerprintPromise = null;
    ffmpegBinaryFingerprintStamp = null;
    ffmpegFingerprintRetryAt = Date.now() + FAILED_FINGERPRINT_RETRY_MS;
    return null;
  }
  if (stamp !== ffmpegBinaryFingerprintStamp) {
    ffmpegBinaryFingerprintPromise = null;
    ffmpegBinaryFingerprintStamp = stamp;
    ffmpegFingerprintRetryAt = 0;
  }
  if (Date.now() < ffmpegFingerprintRetryAt) return null;
  if (!ffmpegBinaryFingerprintPromise) {
    let pending;
    pending = (async () => {
      const digest = crypto.createHash("sha256");
      for await (const chunk of fs.createReadStream(ffmpegPath, { highWaterMark: 1024 * 1024 })) digest.update(chunk);
      // No mixed-generation bytes may become an encoded-cache authority if
      // the binary changed while its fingerprint was being streamed.
      if (ffmpegBinaryStamp() !== stamp) throw new Error("FFmpeg changed during fingerprinting");
      return digest.digest("hex");
    })().catch(() => {
      if (ffmpegBinaryFingerprintPromise === pending) {
        ffmpegBinaryFingerprintPromise = null;
        ffmpegFingerprintRetryAt = Date.now() + FAILED_FINGERPRINT_RETRY_MS;
      }
      return null;
    });
    ffmpegBinaryFingerprintPromise = pending;
  }
  return ffmpegBinaryFingerprintPromise;
}

let preferredHardwareEncoderPromise = null;
let failedHardwareEncoder = "";
let failedHardwareEncoderAt = 0;
let hardwareProbeRetryAt = 0;
const HARDWARE_PROBE_RETRY_MS = 30_000;
const FAILED_ENCODER_RETRY_MS = 5 * 60_000;
let pendingForegroundAdmissions = 0;
const androidVideoEncoder = process.platform === "android";
// Android's small FFmpeg needs an actual MediaCodec frame encode to succeed
// before the player may advertise H.264 conversion support.
let videoConversionAvailable = !androidVideoEncoder;
async function videoTranscodeEncoder() {
  if (failedHardwareEncoder && Date.now() - failedHardwareEncoderAt >= FAILED_ENCODER_RETRY_MS) {
    failedHardwareEncoder = "";
    preferredHardwareEncoderPromise = null;
  }
  if (!preferredHardwareEncoderPromise && Date.now() >= hardwareProbeRetryAt) {
    hardwareProbeRetryAt = Date.now() + HARDWARE_PROBE_RETRY_MS;
    preferredHardwareEncoderPromise = detectHardwareH264Encoder(ffmpegPath)
      .then((encoder) => {
        if (androidVideoEncoder) videoConversionAvailable = Boolean(encoder && encoder !== failedHardwareEncoder);
        // No suitable encoder may mean a transient driver/media-service
        // failure. Allow a later explicit playback to retry after cooldown.
        if (!encoder) preferredHardwareEncoderPromise = null;
        return encoder;
      }).catch(() => {
        if (androidVideoEncoder) videoConversionAvailable = false;
        preferredHardwareEncoderPromise = null;
        return null;
      });
  }
  const encoder = preferredHardwareEncoderPromise ? await preferredHardwareEncoderPromise : null;
  return encoder && encoder !== failedHardwareEncoder ? encoder : (androidVideoEncoder ? null : "libx264");
}
// Health and optional background-cache admission must reflect a real device
// capability, including a hardware encoder that later fails during playback.
export function isVideoConversionAvailable() { return videoConversionAvailable; }
if (androidVideoEncoder) void videoTranscodeEncoder();

export async function transcodeTorrentFile(req, res, session, fileIndex, requestUrl = null) {
  if (mediaAdmissionsClosed()) {
    json(res, 503, { error: "Media server is shutting down" });
    return;
  }
  const armMediaProgress = requestUrl?.searchParams?.has("mediaOwner")
    ? captureTorrentMediaProgress(session, fileIndex, requestUrl, req, res) : null;
  const traceToken = typeof playbackTrace !== "undefined" ? playbackTrace.captureToken(session.id, fileIndex) : null;
  const tracing = Boolean(traceToken);
  const file = session.torrent.files[fileIndex];
  if (!file) {
    json(res, 404, { error: "Torrent file not found" });
    return;
  }
  if (!VIDEO_EXTENSIONS.has(path.extname(file.name).toLowerCase())) {
    json(res, 415, { error: "Selected torrent file is not a supported video file" });
    return;
  }
  if (Number(file.length) > MAX_TORRENT_VIDEO_BYTES) {
    json(res, 413, { error: `Selected video is too large (max ${Math.round(MAX_TORRENT_VIDEO_BYTES / 1024 / 1024 / 1024)} GB)` });
    return;
  }
  if (rejectOversizeVideo(res, file, session)) return;
  if (!ffmpegPath) {
    json(res, 503, { error: "Bundled FFmpeg binary is unavailable" });
    return;
  }
  let media = getCachedMediaProbe(session.id, fileIndex);
  // Do not block playback startup on FFprobe. Duration is loaded by the client
  // independently and cached for later requests; FFmpeg can start immediately.

  let sourceUrl = `http://127.0.0.1:${port}/api/torrents/${encodeURIComponent(session.id)}/files/${fileIndex}/stream`;
  const requestedStart = Number(requestUrl?.searchParams?.get("start") || 0);
  const audioSelector = requestUrl?.searchParams?.get("audio");
  const requestedAudio = audioSelector == null ? 0 : Number(audioSelector);
  if (audioSelector != null && (!/^(?:0|[1-9][0-9]{0,2})$/.test(audioSelector)
    || !Number.isSafeInteger(requestedAudio) || requestedAudio > 63)) {
    json(res, 400, { error: "A valid audio track index is required" });
    return;
  }
  const clampStart = () => {
    const maximumStart = media?.durationSeconds ? Math.max(0, Number(media.durationSeconds) - 0.25) : requestedStart;
    return Number.isFinite(requestedStart) && requestedStart > 0
      ? Math.max(0, Math.min(requestedStart, maximumStart)) : 0;
  };
  let startSeconds = clampStart();
  const truthyParam = (name) => /^(?:1|true|yes)$/i.test(String(requestUrl?.searchParams?.get(name) || ""));
  const requestedVideoMode = String(requestUrl?.searchParams?.get("video") || "auto").trim().toLowerCase();
  // Explicit copy must never quietly turn a seeked HDR source into SDR just
  // because media metadata is not yet cached when the video is reopened.
  const explicitCopy = requestedVideoMode === "copy";
  let activeHevcCopyOwner = null;
  const strictCopyOwnerCurrent = () => !explicitCopy || (
    session.torrent?.files?.[fileIndex] === file && isCurrentNativeMediaProbe(session,fileIndex,media));
  const copyOwnerCurrent = () => activeHevcCopyOwner ? activeHevcCopyOwner() : strictCopyOwnerCurrent();
  const refuseRetiredCopy = () => {
    if (strictCopyOwnerCurrent()) return false;
    if (!req.aborted && !res.destroyed && !res.writableEnded) {
      if (!res.headersSent) json(res,409,{error:"Original video metadata or source owner changed"});
      else res.destroy();
    }
    return true;
  };
  if (explicitCopy ? !copyOwnerCurrent() : !media && requestedAudio > 0) {
    if (req.aborted || res.destroyed || res.writableEnded) return;
    try { media = await probeTorrentFile(session, fileIndex, {requireNative:explicitCopy}); }
    catch (error) {
      if (!res.destroyed && !res.writableEnded) json(res, error.statusCode || 422, {
        error: "Cannot verify media metadata for the selected video/audio stream",
      });
      return;
    }
    if (res.destroyed || res.writableEnded || req.aborted) return;
    if (torrentSessions.get(session.id) !== session) {
      json(res, 410, { error: "Source session has expired" });
      return;
    }
  }
  if (refuseRetiredCopy()) return;
  if (explicitCopy) startSeconds = clampStart();
  const audioTracks = Array.isArray(media?.audioTracks) ? media.audioTracks : [];
  if (Number.isInteger(requestedAudio) && requestedAudio > 0
    && requestedAudio >= audioTracks.length) {
    json(res, 422, { error: "The selected audio track is unavailable for this source" });
    return;
  }
  const audioTrackOrder = Number.isInteger(requestedAudio) && requestedAudio >= 0 && requestedAudio < Math.max(1, audioTracks.length)
    ? requestedAudio
    : 0;
  if (explicitCopy && !originalSourceStreamEvidence(media,audioTrackOrder)) {
    json(res,422,{error:"Original video or selected audio stream identity is unavailable"}); return;
  }
  const copyProbeGeneration = explicitCopy ? nativeCopyProbeGeneration(session,fileIndex,media) : null;
  if (explicitCopy && !Number.isSafeInteger(copyProbeGeneration)) {
    json(res,409,{error:"Original source probe retired"}); return;
  }
  const plan = createTranscodePlan(media, {
    fileName: file.name,
    startSeconds,
    audioTrackOrder,
    audioMode: requestUrl?.searchParams?.get("audioMode") || (truthyParam("surround") ? "surround" : "stereo"),
    videoMode: requestedVideoMode,
    clientHevc: truthyParam("hevc"),
    clientAv1: truthyParam("av1"),
  });
  if (tracing) playbackTrace.plan(session.id, fileIndex, {
    videoMode: plan.video.mode, videoReason: plan.video.fallbackReason,
    sourceVideoCodec: plan.video.sourceCodec, audioMode: plan.audio.mode,
    audioReason: plan.audio.reason, audioOutputCodec: plan.audio.outputCodec,
    audioOutputChannels: plan.audio.channels, startSeconds,
  }, traceToken);
  // An explicit copy request also defines the client's seek clock. Never
  // serve an encoded window under that request; compatibility playback must
  // ask for auto or H.264 separately.
  if (plan.video.requestedMode === "copy" && plan.video.mode !== "copy") {
    if (startSeconds > 0 && plan.video.hdrKind) {
      json(res, 422, { error: "This HDR video cannot be safely copied with the requested browser codec capabilities" });
    } else {
      json(res, 422, { error: "This video cannot be safely copied with the requested browser codec capabilities" });
    }
    return;
  }
  if (plan.video.conversionBlockedReason) {
    json(res, 422, { error: "HDR transfer and primaries are unverified; video conversion refused" });
    return;
  }
  // Only ordinary HTMLMediaElement HEVC copy (not AVC, AV1, encoding or
  // experimental MSE) may continue an already admitted identical stream.
  // All preflight, seek and cache identity checks still use the latest probe.
  const commitHevcCopyOwner = () => {
    if (explicitCopy && plan.video.mode === "copy" && plan.video.sourceCodec === "hevc" && !truthyParam("mse")) {
      const owner = createActiveNativeHevcCopyOwner(session,fileIndex,media);
      // Missing continuity evidence retains the old strict generation fence.
      if (owner) activeHevcCopyOwner = owner;
    }
  };
  let effectiveStartSeconds = startSeconds;
  if (startSeconds > 0 && plan.video.mode === "copy") {
    const controller = new AbortController();
    const cancel = () => controller.abort();
    req.once("aborted", cancel);
    res.once("close", cancel);
    try {
      const origin = await copiedSeekOrigin(session, fileIndex, startSeconds, controller.signal, explicitCopy ? media : null);
      effectiveStartSeconds = origin.effectiveStartSeconds;
    } catch (error) {
      if (!controller.signal.aborted && !res.destroyed && !res.writableEnded)
        json(res, error.statusCode && error.statusCode !== 499 ? error.statusCode : 422,
          av1SeekPublicFailure(error) ||
          { error: "Copied-video source clock could not be verified; video was not downgraded" });
      return;
    } finally {
      req.off("aborted", cancel);
      res.off("close", cancel);
    }
  }
  // In copied-video mode -noaccurate_seek retains the preceding GOP for both
  // streams. -t must cover that preroll, or audio gets cut before the final
  // video frames near EOF. Keep -ss at the requested time: changing it to the
  // keyframe origin alters FFmpeg's seek and breaks verified A/V alignment.
  if (refuseRetiredCopy()) return;
  const durationOrigin = plan.video.mode === "copy" ? effectiveStartSeconds : startSeconds;
  const remainingDuration = media?.durationSeconds ? Math.max(0.25, Number(media.durationSeconds) - durationOrigin) : null;
  const videoFilter = transcodeVideoFilter(plan);
  // The Android FFmpeg build cannot tone-map HDR. Reject a conversion that
  // would destroy HDR picture information; compatible source-copy stays usable.
  if (androidVideoEncoder && plan.video.toneMapToSdr) {
    json(res, 422, { error: "HDR conversion requires tone mapping, unavailable in this Android build" });
    return;
  }
  // Refuse before FFmpeg starts when the probed source codec has no decoder
  // in this build (Android has none for AV1, VC-1 or WMV). Starting anyway
  // fails after the response begins and is blamed on the encoder.
  const missingDecoder = plan.video.mode === "h264" && media?.video?.codec
    ? conversionDecoderMissing(ffmpegPath, media.video.codec) : false;
  const videoEncoder = plan.video.mode === "copy" ? "copy" : await videoTranscodeEncoder();
  if (res.destroyed || res.writableEnded) return;
  if (await missingDecoder) {
    if (!res.destroyed && !res.writableEnded)
      json(res, 422, { error: conversionDecoderMissingMessage(media.video.codec) });
    return;
  }
  if (!videoEncoder) {
    json(res, 422, { error: "H.264 conversion is unavailable on this Android device" });
    return;
  }
  // Explicit diagnostic only, AFTER existing copy/codec/audio/origin gates.
  // No client string authorizes this copy, no new producer or second probe.
  const hevcDiagnostic=explicitCopy && plan.video.mode==="copy" && plan.video.sourceCodec==="hevc"
    && plan.video.tag==="hvc1" && plan.audio.outputCodec==="aac"
    && requestUrl?.searchParams?.getAll?.("hevcConfig")?.length===1
    && requestUrl.searchParams.get("hevcConfig")==="diagnostic-v1";
  let hevcSourceProof=null,hevcInitObservation=null,hevcDiagnosticConsumed=false,hevcCompleteHit=false;
  // Fragment caches are strictly bound to their exact validated movie clock,
  // source, audio track and FFmpeg plan. Only an EOF-verified complete fMP4 is
  // safe for a native HTMLMediaElement replay. Partial moofs stay internal.
  let remuxIdentity = !session.ephemeral && plan.video.mode === "copy" ? {
    sessionId: session.id, sourceIdentity: session.infoHash, fileIndex,
    sourceLength: Number(file.length), startSeconds, effectiveStartSeconds,
    ...(explicitCopy ? {copyProbeGeneration,videoStreamIndex:media.video.streamIndex,
      audioStreamIndex:media.audioTracks[audioTrackOrder]?.streamIndex ?? null} : {}),
    remainingDuration, videoMode: plan.video.mode,
    videoCodec: plan.video.sourceCodec || "unknown", videoTag: plan.video.tag || null,
    audioTrack: audioTrackOrder, audioMode: plan.audio.mode,
    audioCodec: plan.audio.codec, audioChannels: plan.audio.channels,
    audioBitrate: plan.audio.bitRate || null, audioFilter: plan.audio.codec === "copy" ? null : "aresample=async=1",
  } : null;
  // Only short, fully downloaded, FFprobe-verified 8-bit SDR conversions may
  // save an exact-plan H264/AAC output for replay on a repeat request. The
  // recorder verifies complete EOF and the shared cache enforces a hard
  // per-record 64MiB cap. This never authorizes an HEVC/HDR MSE warm seek.
  let encodedAdmission = null;
  if (!session.ephemeral && !remuxIdentity && startSeconds > 0 && plan.video.mode === "h264"
    && videoEncoder === "libx264" && media?.durationSeconds
    && remainingDuration > 0 && remainingDuration <= 180
    && typeof storage !== "undefined"
    && typeof isTorrentFileFullyVerified === "function"
    && storage.limits().remuxCacheEnabled === true
    && isTorrentFileFullyVerified(session.torrent, fileIndex)) {
    const estimatedOutputBytes = Math.ceil(
      Number(file.length) * remainingDuration / Math.max(1, Number(media.durationSeconds)));
    if (Number.isSafeInteger(estimatedOutputBytes) && estimatedOutputBytes >= 4096
      && estimatedOutputBytes <= 32 * 1024 * 1024) {
      try {
        const allowance = await storage.playerCacheAllowance({
          additionalBytes: 2 * estimatedOutputBytes + 4 * 1024 * 1024,
          reservedSourceBytes: 0,
        });
        if (allowance.allowed && !res.destroyed && !res.writableEnded
          && torrentSessions.get(session.id) === session) {
          const audioFilter = plan.audio.codec === "copy" ? null
            : "asetpts=PTS-STARTPTS,aresample=async=1:first_pts=0";
          const ffmpegFingerprint = await exactFfmpegFingerprint();
          // Fingerprinting is asynchronous. A removed/replaced torrent must
          // not even acquire cache admission under a now-stale source ID.
          if (res.destroyed || res.writableEnded) return;
          if (torrentSessions.get(session.id) !== session) {
            if (!res.headersSent) json(res, 410, { error: "Source session has expired" });
            else res.destroy();
            return;
          }
          const decision = evaluateEncodedH264CacheEligibility({
            sessionId: session.id, sourceIdentity: session.infoHash, fileIndex,
            sourceLength: Number(file.length), media,
            verifiedProbe: getCachedMediaProbe(session.id, fileIndex) === media,
            plan, startSeconds, effectiveStartSeconds, remainingDuration,
            audioTrackOrder, videoEncoder,
            videoEncodingArgs: hardwareVideoEncodingArgs(videoEncoder, media.video?.height),
            videoFilter, audioFilter, ffmpegFingerprint,
            availableCacheBytes: allowance.availableBytes,
            reservedSourceBytes: 0, estimatedOutputBytes,
            activeTranscodes: activeTranscodes.size,
          });
          if (decision.eligible) {
            encodedAdmission = decision;
            remuxIdentity = decision.identity;
          }
        }
      } catch { /* Cache admission is optional; foreground playback proceeds. */ }
    }
  }
  // Computing an optional encoded-cache fingerprint can yield for an entire
  // file read. Never start a cached conversion for a session retired meanwhile.
  // Unchanged legacy non-cached routes do not acquire an extra session guard.
  if (res.destroyed || res.writableEnded) return;
  if (encodedAdmission && typeof torrentSessions !== "undefined"
    && torrentSessions.get(session.id) !== session) {
    // A session can be deleted while the optional FFmpeg binary hash is read.
    // Do not leave a still-connected HTTP request hanging indefinitely.
    if (!res.headersSent) json(res, 410, { error: "Source session has expired" });
    else res.destroy();
    return;
  }
  const outputHeaders = () => ({
    "Content-Type": "video/mp4",
    "Cache-Control": "no-store",
    "Accept-Ranges": "none",
    "X-Blackline-Transcode": `${plan.video.mode}-${plan.audio.codec}`,
    "X-Media-Video-Mode": plan.video.mode,
    "X-Media-Video-Source-Codec": plan.video.sourceCodec || "unknown",
    "X-Media-Video-Output-Codec": plan.video.mode === "copy" ? (plan.video.sourceCodec || "unknown") : "h264",
    "X-Media-Video-Encoder": videoEncoder,
    "X-Media-Video-Keyframe-Seek": plan.video.keyframeSeek ? "1" : "0",
    "X-Media-Audio-Mode": plan.audio.mode,
    "X-Media-Audio-Channels": String(plan.audio.channels),
    "X-Media-Audio-Output-Codec": plan.audio.outputCodec || "none",
    "X-Media-Audio-Output-Bitrate": plan.audio.bitRate || "original",
    "X-Media-Audio-Reason": plan.audio.reason,
    ...(plan.video.hdrKind ? { "X-Media-HDR-Source": plan.video.hdrKind } : {}),
    ...(plan.video.hdrKind ? { "X-Media-HDR-Output": plan.video.mode === "copy" ? plan.video.hdrKind : "sdr-bt709" } : {}),
    ...(plan.video.fallbackReason ? { "X-Media-Video-Fallback": plan.video.fallbackReason } : {}),
    "X-Media-Start-Seconds": String(startSeconds),
    "X-Media-Effective-Start-Seconds": String(effectiveStartSeconds),
    "X-Audio-Track-Index": String(audioTrackOrder),
    ...(media?.durationSeconds ? { "X-Media-Duration-Seconds": String(media.durationSeconds) } : {}),
  });
  if (remuxIdentity && typeof remuxSegmentCache !== "undefined") {
    // A lease pins this exact reader across concurrent session cleanup and
    // option toggles; it is released after EOF or HTTP disconnect.
    const complete = await remuxSegmentCache.openComplete(remuxIdentity);
    // A superseded seek can disconnect while the optional cache lookup
    // waits for an earlier recorder to finish. A MISS is still asynchronous:
    // without this guard the old request spawns an orphan FFmpeg after its
    // abort/close events have already fired, consuming one of only two slots.
    if (res.destroyed || res.writableEnded || req.aborted) {
      await complete?.release();
      return;
    }
    // A delayed disk lookup can resolve after shutdown or after this torrent
    // ID has been reused for another session. Neither a cache HIT nor a MISS
    // is authorized to admit the retired reader after that async boundary.
    const retired = typeof torrentSessions !== "undefined"
      && torrentSessions.get(session.id) !== session;
    if (mediaAdmissionsClosed() || retired) {
      await complete?.release();
      if (!res.headersSent) json(res, mediaAdmissionsClosed() ? 503 : 410, {
        error: mediaAdmissionsClosed() ? "Media server is shutting down" : "Source session has expired",
      });
      else res.destroy();
      return;
    }
    if (refuseRetiredCopy()) { await complete?.release(); return; }
    if (complete) {
      if(hevcDiagnostic)hevcCompleteHit=true;
      let cacheStream = null;
      try {
        if (res.destroyed || res.writableEnded) { await complete.release(); return; }
        cacheStream = complete.handle.createReadStream({ start: 0,
          end: complete.bytes - 1, autoClose: false });
        if (req.aborted || res.destroyed || res.writableEnded || (explicitCopy && !copyOwnerCurrent())) {
          cacheStream.destroy();
          await complete.release();
          if (!req.aborted && !res.destroyed && !res.writableEnded) refuseRetiredCopy();
          return;
        }
        res.writeHead(200, { ...outputHeaders(), "Content-Length": String(complete.bytes),
          "X-LVL-Remux-Cache": "complete-hit",
          ...(hevcDiagnostic?hevcOutputDiagnosticHeaders({status:"complete-cache-unobserved"}):{}) });
        commitHevcCopyOwner();
        trackOpenStream(session, res, fileIndex);
        armMediaProgress?.();
        // Closing the HTTP response also destroys a paused disk source.
        res.once("close", () => cacheStream.destroy());
        const cachePipe = explicitCopy ? pipeOwnedMediaResponse(cacheStream,req,res,copyOwnerCurrent) : pipeline(cacheStream,res);
        void cachePipe.catch(() => {
          if (!res.destroyed) res.destroy();
        }).finally(() => complete.release()).catch(() => { if (!res.destroyed) res.destroy(); });
        return;
      } catch {
        if (cacheStream)cacheStream.destroy();
        await complete.release();
        if (res.headersSent) { res.destroy(); return; }
      }
    }
  }
  // Recheck after ALL async cache/admission work. The client may have moved
  // to another episode or disposed this source before FFmpeg is spawned.
  if (res.destroyed || res.writableEnded || req.aborted) return;
  if (mediaAdmissionsClosed()) { json(res, 503, { error: "Media server is shutting down" }); return; }
  if (typeof torrentSessions !== "undefined" && torrentSessions.get(session.id) !== session) {
    if (!res.headersSent) json(res, 410, { error: "Source session has expired" });
    else res.destroy();
    return;
  }
  if (refuseRetiredCopy()) return;
  // Encoder detection is asynchronous. Two other requests can have claimed
  // slots while this request awaited it; re-check immediately before spawn.
  // A dead encoder can remain in this Set if Windows never completes its
  // ChildProcess "close" event (for example, when an auxiliary pipe stalls).
  // Reclaim only confirmed exited PIDs before rejecting an otherwise valid
  // conversion. Do not kill or unpipe any live FFmpeg.
  // Reserve an admission in the same synchronous turn that checked capacity.
  // Otherwise two foreground calls can both await stopAll(), each see one
  // slot free, then spawn two FFmpeg children into the same slot.
  pendingForegroundAdmissions += 1;
  let tagged;
  let ffmpeg;
  let retirement;
  try {
  pruneExitedTranscodes(activeTranscodes);
  // Foreground seeks outrank offline encoding, but don't throw away a
  // half-built whole-episode rendition while a spare FFmpeg slot exists.
  // Preempt only when admission would otherwise hit the two-slot ceiling;
  // stopAll waits for actual child close before the next admission check.
  if (activeTranscodes.size + pendingForegroundAdmissions - 1 >= MAX_TRANSCODE_JOBS) {
    await progressiveIndexCache.stopAll();
    pruneExitedTranscodes(activeTranscodes);
    if (activeTranscodes.size + pendingForegroundAdmissions - 1 >= MAX_TRANSCODE_JOBS) await indexedVideoCache.stopAll();
    pruneExitedTranscodes(activeTranscodes);
  }
  if (res.destroyed || res.writableEnded || req.aborted) return;
  if (mediaAdmissionsClosed()) { json(res, 503, { error: "Media server is shutting down" }); return; }
  if (torrentSessions.get(session.id) !== session) { json(res, 410, { error: "Source session has expired" }); return; }
  if (activeTranscodes.size + pendingForegroundAdmissions - 1 >= MAX_TRANSCODE_JOBS) {
    json(res, 429, { error: "Too many videos are being transcoded right now" });
    return;
  }
  if (refuseRetiredCopy()) return;
  tagged = typeof internalTorrentSource === "function"
    ? internalTorrentSource(session, fileIndex, "conversion") : null;
  if (tagged) sourceUrl = tagged.url;
  const audioFilter = plan.audio.codec === "copy"
    ? null
    : (plan.video.mode === "copy" ? "aresample=async=1" : "asetpts=PTS-STARTPTS,aresample=async=1:first_pts=0");
  const args = [
    "-hide_banner",
    "-loglevel", "error",
    ...(tracing ? ["-progress", "pipe:2", "-stats_period", "1"] : []),
    "-nostdin",
    // Accurate input seeking discards audio until the exact requested second,
    // but stream-copy video must start at an earlier keyframe. That creates a
    // real A/V timestamp gap (often >1s after a seek/reopened paused stream).
    // Preserve the same preroll on BOTH streams when copying video; re-encoded
    // video can still use accurate seeking because FFmpeg trims both streams.
    ...(startSeconds > 0 && plan.video.mode === "copy" ? ["-noaccurate_seek"] : []),
    ...(startSeconds > 0 ? ["-ss", String(startSeconds)] : []),
    "-i", sourceUrl,
    "-map", explicitCopy ? `0:${media.video.streamIndex}` : "0:v:0",
    ...(explicitCopy && !audioTracks.length ? ["-an"] : ["-map", explicitCopy ? `0:${audioTracks[audioTrackOrder].streamIndex}` : `0:a:${audioTrackOrder}?`]),
    ...(plan.video.mode === "copy" ? ["-c:v", "copy"] : hardwareVideoEncodingArgs(videoEncoder, media?.video?.height, media?.video?.frameRate)),
    ...(plan.video.mode === "copy"
      ? (plan.video.tag ? ["-tag:v", plan.video.tag] : [])
      : [
        "-pix_fmt", "yuv420p",
        ...(videoFilter ? ["-vf", videoFilter] : []),
        // Two-second keyframes also bound the first fragment of an uncached
        // libx264 conversion; hardware encoders get the same GOP from -g.
        ...(encodedAdmission || videoEncoder === "libx264" ? ["-force_key_frames", "expr:gte(t,n_forced*2)"] : []),
        ...(plan.video.toneMapToSdr ? ["-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709"] : []),
      ]),
    "-c:a", plan.audio.codec,
    ...(plan.audio.codec === "copy" ? [] : [
      "-b:a", plan.audio.bitRate,
      "-ac", String(plan.audio.channels),
      ...(audioFilter ? ["-af", audioFilter] : []),
    ]),
    ...(remainingDuration ? ["-t", String(remainingDuration)] : []),
    "-avoid_negative_ts", "make_zero",
    "-movflags", "frag_keyframe+empty_moov+default_base_moof",
    "-f", "mp4",
    "pipe:1",
    // Second output: the same audio as 16 kHz mono speech band, kept as loudness per 10 ms for
    // subtitle sync (no extra download or decode).
    ...(audioTracks.length ? [
      "-map", explicitCopy ? `0:${audioTracks[audioTrackOrder].streamIndex}` : `0:a:${audioTrackOrder}`,
      "-vn", "-sn", "-dn",
      "-ac", "1", "-ar", String(SPEECH_SAMPLE_RATE),
      "-af", "aresample=async=1:first_pts=0,highpass=f=120,lowpass=f=4000",
      "-f", "s16le", "pipe:3",
    ] : []),
  ];

  if (refuseRetiredCopy()) { tagged?.release(); return; }
  try {
    ffmpeg = spawn(ffmpegPath, args, {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe", "pipe"],
    });
  } catch (error) {
    tagged?.release();
    if (!res.destroyed && !res.writableEnded) json(res, 500, { error: "Unable to start FFmpeg transcode" });
    return;
  }
  activeTranscodes.add(ffmpeg);
  if (androidVideoEncoder) retirement = trackTorrentProducerRetirement(session);
  } finally {
    pendingForegroundAdmissions -= 1;
  }
  let setupRecorder = null, setupFirstMedia = null, setupOutputGate = null;
  let recorderCreationStarted = false, recorderCreationFinished = false;
  let tapeEnded = false;
  let endTape = () => {};
  try {
  scheduleSessionExpiry(session);
  trackOpenStream(session, res, fileIndex);
  if (audioTracks.length && ffmpeg.stdio[3]) {
    const tape = speechTapeWriter(session.id, fileIndex, audioTrackOrder, startSeconds);
    endTape = () => { if (!tapeEnded) { tapeEnded = true; tape.end(); } };
    ffmpeg.stdio[3].on("data", (chunk) => {
      if (tapeEnded) return;
      if (!strictCopyOwnerCurrent()) { endTape(); return; }
      tape.push(chunk);
    });
    ffmpeg.stdio[3].once("end", endTape);
    ffmpeg.stdio[3].once("close", endTape);
    ffmpeg.stdio[3].on("error", endTape);
  }

  let stderr = "";
  let progressBuffer = "";
  ffmpeg.stderr.on("data", (chunk) => {
    if (tracing) {
      progressBuffer = (progressBuffer + chunk.toString("utf8")).slice(-4096);
      const lines = progressBuffer.split(/\r?\n/);
      progressBuffer = lines.pop() || "";
      for (const line of lines) playbackTrace.progress(session.id, line.trim(), traceToken);
    }
    if (stderr.length < 8192) stderr += chunk.toString("utf8");
  });

  recorderCreationStarted = true;
  const remuxRecorder = remuxIdentity && typeof remuxSegmentCache !== "undefined"
    ? remuxSegmentCache.begin(remuxIdentity,
      encodedAdmission ? { maxEntryBytes: encodedAdmission.maxOutputBytes } : undefined) : null;
  setupRecorder = remuxRecorder;
  recorderCreationFinished = true;
  // Only verified, already fully downloaded local pieces may run independently
  // of browser HTTP backpressure. This is SAME-FFmpeg, SAME-producer-token
  // buffering, not a second torrent reader or a new conversion job. A client
  // must explicitly opt into the MSE consumer; native streams remain unchanged.
  const runAheadEligible = Boolean(remuxRecorder && truthyParam("mse")
    && plan.video.mode === "copy" && plan.video.sourceCodec === "h264"
    && plan.audio.outputCodec === "aac" && !plan.video.hdrKind
    && isTorrentFileFullyVerified(session.torrent, fileIndex));
  let cancelledByClient = false;
  let startupOutputFailed = false;
  let childClosed = false;
  let stopEscalation = null;
  let postExitDrain = null;
  let exitedAt = null;
  const signalRunningChild = signal => {
    // Node's .killed means a signal was sent, not that the OS process ended.
    // Conversely, once exit has been observed, a PID might be recycled while
    // the child's trailing pipes are still draining. Never signal that PID.
    if (childClosed || exitedAt !== null
        || ffmpeg.exitCode != null || ffmpeg.signalCode != null) return;
    try { ffmpeg.kill(signal); } catch {}
  };
  const escalateUnclosedChild = () => {
    if (childClosed || stopEscalation !== null) return;
    stopEscalation = setTimeout(() => {
      signalRunningChild("SIGKILL");
    }, 2_000);
    stopEscalation.unref?.();
  };
  // Never send 200 video/mp4 for an FFmpeg child that emits zero bytes, an
  // empty_moov only, or a missing first media prefix. The gate retains a
  // bounded prefix, then forwards the ORIGINAL bytes and normal backpressure.
  const firstMedia = createTranscodeMp4StartupGate(() => {
    if (cancelledByClient || req.aborted || res.destroyed || res.writableEnded || !copyOwnerCurrent())
      throw new Error("Transcode response was retired before first media");
    res.writeHead(200, { ...outputHeaders(),
      ...(hevcDiagnostic?hevcOutputDiagnosticHeaders(hevcInitObservation):{}),
      ...(remuxRecorder ? { "X-LVL-Remux-Producer": remuxRecorder.producerToken } : {}),
      ...(runAheadEligible ? { "X-LVL-Remux-Run-Ahead": "verified-local-bounded" } : {}) });
    commitHevcCopyOwner();
    res.flushHeaders?.();
    armMediaProgress?.();
  }, {isCurrent:explicitCopy ? copyOwnerCurrent : null,
    observePrefix:hevcDiagnostic ? prefix=>{
      // Never await, retry or promote a result that arrives after this gate.
      // Keep owner proof current during inspection; retire in finally even
      // when the optional observer throws. Existing first-media gate decides.
      try {
        if(!hevcDiagnosticConsumed)hevcInitObservation=observeHevcOutputConfig(prefix,hevcSourceProof,{
          probeGeneration:copyProbeGeneration,videoStreamIndex:media.video.streamIndex,
          audioStreamIndex:media.audioTracks[audioTrackOrder]?.streamIndex??null,
          sampleEntry:plan.video.tag,width:media.video.width,height:media.video.height,
          startSeconds,effectiveStartSeconds,
        });
      } finally {
        hevcDiagnosticConsumed=true;
        hevcSourceProof=null;
      }
    } : null});
  setupFirstMedia = firstMedia;
  let recorderOutputGate = null;
  const failStartupOutput = (error) => {
    if (startupOutputFailed || cancelledByClient) return;
    startupOutputFailed = true;
    // The source lease and active slot remain owned by the exact FFmpeg child
    // until its actual close (or confirmed exit+drained pipes).
    cancelledByClient = true;
    signalRunningChild("SIGTERM");
    escalateUnclosedChild();
    ffmpeg.stdout.unpipe(firstMedia);
    ffmpeg.stdout.destroy();
    firstMedia.destroy();
    ffmpeg.stdio[3]?.destroy();
    endTape();
    if (!res.destroyed && !res.writableEnded && !res.headersSent) {
      // A recorder's optional run-ahead pipeline can otherwise destroy the
      // response before the 502 JSON body is flushed. It owns no video bytes
      // in this branch; retire that pipeline after HTTP finishes or closes.
      if (remuxRecorder) {
        let retired = false;
        const retireOutput = () => {
          if (retired) return;
          retired = true;
          remuxRecorder.transform.destroy();
          recorderOutputGate?.destroy();
        };
        res.once("finish", retireOutput);
        res.once("close", retireOutput);
      }
      if (error?.statusCode === 409) json(res, 409, {error:"Original media response owner retired"});
      else json(res, 502, { error: "Transcode produced no playable MP4 media bytes" });
    } else {
      remuxRecorder?.transform.destroy();
      recorderOutputGate?.destroy();
      if (!res.destroyed && !res.writableEnded) res.destroy();
    }
  };
  firstMedia.on("error", failStartupOutput);
  ffmpeg.stdout.on("error", failStartupOutput);
  // Recheck at the final recorded-output boundary, not just FFmpeg stdout.
  // A slow recorder/HTTP consumer may hold bytes after the upstream gate.
  recorderOutputGate = explicitCopy && remuxRecorder ? createOwnedMediaByteGate(copyOwnerCurrent) : null;
  setupOutputGate = recorderOutputGate;
  const pipeRecorded = () => {
    const recorded = ffmpeg.stdout.pipe(firstMedia).pipe(remuxRecorder.transform);
    if (recorderOutputGate) recorded.pipe(recorderOutputGate).pipe(res);
    else recorded.pipe(res);
  };
  if (remuxRecorder) {
    remuxRecorder.transform.on("error", failStartupOutput);
    recorderOutputGate?.on("error", failStartupOutput);
    if (runAheadEligible) {
      // The recorder sees verified fragments beyond the browser's +45s MSE
      // read limit. The hard cap is 24 MiB on Android or 96 MiB on desktop;
      // once full, normal backpressure pauses this FFmpeg and cache writer.
      const generation = remuxRecorder.producerToken;
      const current = () => torrentSessions.get(session.id) === session
        && session.torrent?.files?.[fileIndex] === file && copyOwnerCurrent();
      const ahead = pipeRemuxAhead({
        source:remuxRecorder.transform, response:res, outputGate:recorderOutputGate,sourceGeneration:generation,
        getCurrentGeneration:()=>current()?generation:null,
        isVerifiedComplete:()=>current() && file.done === true && Number(file.downloaded) === Number(file.length),
        maxBufferedBytes:(androidVideoEncoder ? 24 : 96)*1024*1024,
        onAbort:()=>{
          signalRunningChild("SIGTERM");
          escalateUnclosedChild();
        },
      });
      if (ahead.started) {
        ffmpeg.stdout.pipe(firstMedia).pipe(remuxRecorder.transform);
        void ahead.done.then((result)=>{
          if(!result.completed && !res.destroyed)res.destroy();
        });
      } else pipeRecorded();
    } else pipeRecorded();
  } else ffmpeg.stdout.pipe(firstMedia).pipe(res);

  let readerReleased = false;
  let recorderSettled = false;
  if (!remuxRecorder) retirement?.recorderDone(true);
  const releaseReader = () => {
    if (readerReleased) return;
    readerReleased = true;
    tagged?.release();
  };
  const settleRecorder = (success) => {
    if (recorderSettled || !remuxRecorder) return;
    recorderSettled = true;
    // Delivery continuity cannot publish an obsolete-generation cache record.
    const finish = () => remuxRecorder.finish({ success: success && strictCopyOwnerCurrent() });
    if (!retirement) { void finish(); return; }
    Promise.resolve().then(finish)
      .then(() => retirement.recorderDone(true), () => retirement.recorderDone(false));
  };
  const releaseExited = () => {
    if (childClosed) return;
    childClosed = true;
    clearTimeout(stopEscalation);
    clearTimeout(postExitDrain);
    ffmpeg.closeConfirmed = true;
    activeTranscodes.delete(ffmpeg);
    releaseReader();
    retirement?.childDone();
    // Exit proves the process is gone; the secondary speech pipe may never
    // emit close, so finish a pending tape after a bounded drain opportunity.
    if (!tapeEnded) {
      const tapeDeadline = setTimeout(endTape, 2000);
      tapeDeadline.unref?.();
    }
  };
  ffmpeg.once("exit", () => {
    // Exit proves the OS process is gone, but the remaining MP4 atoms and
    // speech output may still be sitting in Node's stdio pipes. Preserve the
    // slot and source lease until close; bound a pipe that never reaches EOF.
    exitedAt = Date.now();
    const checkDrain = () => {
      if (childClosed) return;
      // A slow, still-connected HTTP consumer can legitimately take seconds
      // to drain the last MP4 atoms. Give it a bounded opportunity to finish.
      if (!cancelledByClient && !res.destroyed && !res.writableFinished
          && Date.now() - exitedAt < 60_000) {
        postExitDrain = setTimeout(checkDrain, 2_000);
        postExitDrain.unref?.();
        return;
      }
      cancelledByClient = true;
      if (!res.destroyed && !res.writableFinished) res.destroy();
      for (const pipe of [ffmpeg.stdout, ffmpeg.stderr, ffmpeg.stdio[3]]) {
        try { pipe?.destroy(); } catch {}
      }
      releaseExited(); // physical exit + explicitly retired pipes
      settleRecorder(false);
    };
    postExitDrain = setTimeout(checkDrain, 2_000);
    postExitDrain.unref?.();
  });
  const stop = () => {
    if (res.writableFinished || cancelledByClient) return;
    cancelledByClient = true;
    // Node unpipes a closed HTTP response but does not destroy the upstream
    // streams. A paused stdout/recorder can keep ChildProcess "close" pending
    // after FFmpeg has exited, stranding slots and incomplete cache records.
    // This teardown is ONLY for a disconnected client; successful streams
    // must keep their original pipe chain until the final MP4 atom drains.
    signalRunningChild("SIGTERM");
    escalateUnclosedChild();
    ffmpeg.stdout.unpipe();
    ffmpeg.stdout.destroy();
    firstMedia.destroy();
    remuxRecorder?.transform.destroy();
    recorderOutputGate?.destroy();
    if (retirement) settleRecorder(false);
    // The optional speech side-channel is another ChildProcess stdio pipe.
    // Once the movie response is cancelled its output must not pin close.
    ffmpeg.stdio[3]?.destroy();
  };
  req.once("aborted", stop);
  res.once("close", stop);

  ffmpeg.once("error", (error) => {
    settleRecorder(false);
    // ENOENT/EACCES may emit 'error' and never emit 'close'. In that case
    // there is no physical process to reserve a conversion slot for.
    if (!Number.isSafeInteger(ffmpeg.pid) || ffmpeg.pid <= 0) {
      ffmpeg.spawnFailure = true;
      for (const pipe of [ffmpeg.stdout, ffmpeg.stderr, ffmpeg.stdio[3]]) {
        try { pipe?.destroy(); } catch {}
      }
      releaseExited();
      endTape();
    }
    // Node may emit ChildProcess "error" before its stdio and process have
    // actually closed. Releasing the slot here could admit a replacement
    // FFmpeg while this failed child still owns pipes or file handles.
    // The "close" listener below is the sole slot-release owner.
    console.warn(`FFmpeg failed for ${file.name}:`, error.message);
    if (!res.headersSent) json(res, 500, { error: "Unable to start FFmpeg transcode" });
    else res.destroy();
  });
  ffmpeg.once("close", (code) => {
    releaseExited();
    // A failed child can close without stdout EOF (for example a broken pipe).
    // The first-media gate may never receive _flush in that case.
    if (!cancelledByClient && !firstMedia.mediaReady) failStartupOutput();
    if (remuxRecorder) {
      // ChildProcess close does not mean the optional Transform has finished
      // draining FFmpeg's stdout. Finalizing now can drop its final MP4 atom.
      // The recorder is optional, so never let it end the browser's response.
      const finalize = () => settleRecorder(code === 0 && !cancelledByClient
          && ffmpeg.stdout.readableEnded && remuxRecorder.transform.writableFinished);
      // A failed startup can close the recorder before the child closes.
      // Waiting for an already delivered close would strand its cache owner.
      if (remuxRecorder.transform.writableFinished || remuxRecorder.transform.closed
          || (retirement && remuxRecorder.transform.destroyed)
          || !ffmpeg.stdout.readableEnded)
        finalize();
      else {
        remuxRecorder.transform.once("finish", finalize);
        remuxRecorder.transform.once("close", finalize);
      }
    }
    if (code && videoEncoder !== "copy" && videoEncoder !== "libx264" && !cancelledByClient
      && classifyFfmpegFailure(stderr, videoEncoder) !== "input") {
      failedHardwareEncoder = videoEncoder;
      failedHardwareEncoderAt = Date.now();
      hardwareProbeRetryAt = failedHardwareEncoderAt + FAILED_ENCODER_RETRY_MS;
      if (androidVideoEncoder) videoConversionAvailable = false;
      console.warn(`Hardware encoder ${videoEncoder} failed; future streams will ${androidVideoEncoder ? "report conversion unavailable" : "use software H.264"}`);
    }
    req.removeListener("aborted", stop);
    // Keep the response-close listener through the final pipe drain: a client
    // can still disconnect after the child exits while bytes remain queued.
    if (code && stderr.trim()) console.warn(`FFmpeg exited ${code} for ${file.name}: ${stderr.trim().slice(-1200)}`);
    // stdout.pipe(recorder?).pipe(res) (or the bounded run-ahead pipeline)
    // must own end-of-response. Calling res.end() at child close truncates
    // buffered fMP4 output for a slow consumer and causes media decode errors.
  });
  if (explicitCopy) watchOriginalMediaOwner({ req, res, isCurrent:copyOwnerCurrent,
    onRetired:()=>failStartupOutput(Object.assign(new Error("Original media response owner retired"), {statusCode:409})) });
  // Begin only AFTER the existing cold path reserved/spawned, published its
  // recorder, connected pipes and installed retirement handlers. No async
  // boundary in the cache-miss-to-spawn path; default and complete hits do
  // not schedule even a diagnostic microtask. A failed complete-hit fallback
  // also remains unobserved rather than doing extra source I/O.
  if(hevcDiagnostic&&!hevcCompleteHit){
    const diagnosticRequestCurrent=()=>!hevcDiagnosticConsumed&&!firstMedia.mediaReady
      &&!cancelledByClient&&!childClosed&&!req.aborted&&!res.destroyed&&!res.writableEnded
      &&!res.headersSent&&strictCopyOwnerCurrent();
    void Promise.resolve().then(()=>{
      if(!diagnosticRequestCurrent())return null;
      return acquireCurrentHevcSourceConfig(session,fileIndex,media,{
        leaseToken:requestUrl.searchParams.getAll("lease").length===1?requestUrl.searchParams.get("lease"):null,
        incarnation:requestUrl.searchParams.getAll("incarnation").length===1?requestUrl.searchParams.get("incarnation"):null,
        isRequestCurrent:diagnosticRequestCurrent,
      });
    }).then(proof=>{
      if(diagnosticRequestCurrent()&&proof?.current())hevcSourceProof=proof;
    }).catch(()=>{}); // diagnostic failure never affects response or producer
  }
  } catch (error) {
    if (!retirement) throw error;
    // Synchronous setup failure after spawn must not strand an unobserved
    // child, recorder, or role. The exact child remains owned until close.
    let acknowledged = false;
    const acknowledge = () => {
      if (acknowledged) return;
      acknowledged = true;
      ffmpeg.closeConfirmed = true;
      activeTranscodes.delete(ffmpeg);
      try { tagged?.release(); } finally { retirement.childDone(); }
    };
    ffmpeg.once("close", acknowledge);
    ffmpeg.on("error", () => {
      if (!Number.isSafeInteger(ffmpeg.pid) || ffmpeg.pid <= 0) {
        ffmpeg.spawnFailure = true;
        for (const pipe of [ffmpeg.stdout, ffmpeg.stderr, ffmpeg.stdio?.[3]]) {
          try { pipe?.destroy(); } catch {}
        }
        acknowledge();
      }
    });
    for (const stream of [setupFirstMedia, setupRecorder?.transform, setupOutputGate]) {
      try { stream?.destroy(); } catch {}
    }
    try { endTape(); } catch {}
    if (setupRecorder) {
      Promise.resolve().then(() => setupRecorder.finish({ success: false }))
        .then(() => retirement.recorderDone(true), () => retirement.recorderDone(false));
    } else retirement.recorderDone(!recorderCreationStarted || recorderCreationFinished);
    if (res.headersSent && !res.destroyed) res.destroy();
    if (await stopRegisteredMediaChild(ffmpeg)) acknowledge();
    throw error;
  }
}
