// Torrent video quality is an explicit user policy, not a decoder-route flag.
// Same-tab session storage only; each playback owner retains its captured mode.
const modes = new Set(["auto", "original", "h264"]);
export const VIDEO_QUALITY_SESSION_KEY = "lvl-video-quality-intent-session-v1";
export function createSessionQualityPreference(getStorage) {
  let mode = "original", state = "unavailable";
  try {
    const saved = getStorage().getItem(VIDEO_QUALITY_SESSION_KEY);
    if (saved === null || modes.has(saved)) {
      // The public Original video choice uses the established automatic
      // route. Migrate the former strict UI preference to this new meaning.
      if (saved === "original") {
        const storage = getStorage();
        storage.setItem(VIDEO_QUALITY_SESSION_KEY, "auto");
        if (storage.getItem(VIDEO_QUALITY_SESSION_KEY) !== "auto") throw Error("readback");
      }
      mode = saved === "h264" ? "h264" : "auto"; state = "stored";
    } else state = "invalid";
  } catch {}
  return {
    get: () => mode,
    status: () => state,
    set(value) {
      if (!modes.has(value)) return false;
      try {
        const storage = getStorage();
        storage.setItem(VIDEO_QUALITY_SESSION_KEY, value);
        if (storage.getItem(VIDEO_QUALITY_SESSION_KEY) !== value) throw Error("readback");
        mode = value; state = "stored"; return true;
      } catch {
        // Never authorize conversion on a failed save. Current-page safety
        // is not a claim of persistence across a later reload.
        mode = "original"; state = "write-failed"; return false;
      }
    },
  };
}
const preference = createSessionQualityPreference(() => globalThis.sessionStorage);
const captured = new WeakMap();
export const isVideoQualityIntent = value => modes.has(value);
export function setVideoQualityPreference(value) {
  if (!modes.has(value)) return false;
  return preference.set(value);
}
export const videoQualityPreference = () => preference.get();
export const videoQualityPersistenceStatus = () => preference.status();
export function sourceVideoQuality(source) {
  if (!source || source.kind !== "torrent") return "auto";
  return source.videoQualityIntent === undefined ? "auto"
    : modes.has(source.videoQualityIntent) ? source.videoQualityIntent : "original";
}
export const continuationVideoQuality = source => source?.kind === "torrent" ? sourceVideoQuality(source) : null;
export function bindVideoQualityIntent(token, parent = null, requested = null) {
  if (!token || typeof token !== "object") return false;
  if (parent !== null) {
    // Nested catalog/Library calls must inherit, not replace, the root.
    return token === parent && captured.has(parent);
  }
  if (captured.has(token) || (requested !== null && !modes.has(requested))) return false;
  captured.set(token, requested ?? preference.get());
  return true;
}
export const capturedVideoQuality = token => captured.get(token) ?? null;
export const allowCompatibilityFallback = source => sourceVideoQuality(source) !== "original";
// An explicit late refusal applies to Auto as well. Undefined preserves the
// legacy/local and unprobed automatic paths, not a known denied route.
export const sourceQualityAdmitted = source => sourceVideoQuality(source) === "auto"
  ? source?.videoQualityAdmitted !== false : source?.videoQualityAdmitted === true;
export function explicitQualityContextMatches(source, context) {
  if (source?.kind !== "torrent" || typeof source.sessionId !== "string" || !source.sessionId ||
      !Number.isInteger(source.fileIndex) || source.fileIndex < 0) return false;
  return context?.sessionId === source.sessionId && context.fileIndex === source.fileIndex
    && context.baseUrl === `/api/torrents/${encodeURIComponent(source.sessionId)}/files/${source.fileIndex}/transcode`;
}
export const allowPreparedVideo = source => sourceVideoQuality(source) === "auto" && sourceQualityAdmitted(source);
export const qualityLabel = mode => ({auto:"Original video",original:"Original video only",h264:"H.264 compatibility"})[mode] || "Original video only";
const wiredSelects = new WeakSet();
export function wireVideoQualityPreference(select, status, retry, notify = () => {}) {
  if (!select || wiredSelects.has(select)) return;
  wiredSelects.add(select);
  const refresh = () => {
    // Strict original remains an internal fail-closed policy, not a third
    // public choice. The visible warning explains any storage failure.
    select.value = preference.get() === "h264" ? "h264" : "auto";
    const persisted = preference.status() === "stored";
    if (status) {
      status.hidden = persisted;
      status.textContent = persisted ? "" : "Quality preference not saved. Video conversion is disabled until you save again.";
    }
    if (retry) retry.hidden = persisted;
    select.setAttribute?.("aria-invalid", String(!persisted));
  };
  const change = value => {
    const saved = setVideoQualityPreference(value);
    refresh();
    if (!saved && preference.status() === "write-failed")
      notify("Video quality was not saved. Original video only is active on this page. Retry saving before reloading.");
  };
  refresh();
  if (preference.status() !== "stored")
    notify("Video quality storage is unavailable or invalid. Original video only is active on this page.");
  select.addEventListener("change", () => change(select.value));
  retry?.addEventListener("click", () => change(select.value));
}
import { resolveVideoBitDepth, strictVideoEvidence, originalSourceStreamEvidence } from "../../shared/media/source-video-evidence.js";
export { resolveVideoBitDepth };
export function originalDirectStreamUrl(source,token) {
  if (source?.kind!=="torrent" || typeof source.sessionId!=="string" || !source.sessionId
    || !Number.isSafeInteger(source.fileIndex) || source.fileIndex<0
    || typeof token!=="string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(token)) return null;
  return `/api/torrents/${encodeURIComponent(source.sessionId)}/files/${source.fileIndex}/stream?video=copy&originalDirect=${encodeURIComponent(token)}`;
}
export function originalCopyQueryAllowed(query, media) {
  const {codec,mp4Copy} = strictVideoEvidence(media);
  if (!mp4Copy || !originalSourceStreamEvidence(media,Number(query.get("audio")??0))) return false;
  return query.get("video") === "copy" && (
    ["h264", "avc", "avc1"].includes(codec)
    || (["hevc", "h265", "hvc1", "hev1"].includes(codec) && query.get("hevc") === "1")
    || (["av1", "av01"].includes(codec) && query.get("av1") === "1"));
}
export function originalCopyQuery(params, media, canPlay) {
  params.set("video", "copy");
  params.delete("hevc"); params.delete("av1");
  const {codec,depth:bitDepth,mp4Copy} = strictVideoEvidence(media);
  if (!mp4Copy) return params;
  if (["hevc","h265","hvc1","hev1"].includes(codec)
      && canPlay(bitDepth > 8 ? 'video/mp4; codecs="hvc1.2.4.L153.B0"' : 'video/mp4; codecs="hvc1.1.6.L120.B0"')) params.set("hevc","1");
  if (["av1","av01"].includes(codec)
      && canPlay(bitDepth > 8 ? 'video/mp4; codecs="av01.0.12M.10"' : 'video/mp4; codecs="av01.0.12M.08"')) params.set("av1","1");
  return params;
}
