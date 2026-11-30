// Metadata admission only. This is not decoder, encoded-byte or display proof.
import { browserVideoProfileSafe } from "./video-profile.js";
export function normalizeSourceCodec(value) {
  const c = String(value ?? "").trim().toLowerCase();
  return ({avc:"h264",avc1:"h264",h265:"hevc",hvc1:"hevc",hev1:"hevc",av01:"av1"})[c] || c;
}
export function resolveVideoBitDepth(media) {
  const v = media?.video || {}, values = [], pixels = [];
  for (const raw of [media?.compatibility?.video?.bitDepth, v.bitDepth, v.bitsPerRawSample, v.bits_per_raw_sample]) {
    if (raw == null || /^(?:\s*|0|n\/a|unknown|unspecified)$/i.test(String(raw).trim())) continue;
    if (!/^(?:8|9|10|12|14|16)$/.test(String(raw).trim())) return {depth:null, conflict:true};
    values.push(Number(raw));
  }
  for (const raw of [v.pixelFormat,v.pix_fmt]) {
    const pix=String(raw ?? "").trim().toLowerCase();
    if (!pix || /^(?:unknown|unspecified|n\/a)$/.test(pix)) continue;
    pixels.push(pix);
    if (/^(?:yuvj?(?:420|422|444)p|nv12|nv21)$/.test(pix)) values.push(8);
    const planar = pix.match(/^(?:yuv(?:420|422|444)p|gbrp)(9|10|12|14|16)(?:le|be)$/);
    const semi = pix.match(/^p0(10|12|16)(?:le|be)$/);
    if (planar || semi) values.push(Number((planar || semi)[1]));
  }
  return new Set(values).size > 1 || new Set(pixels).size > 1
    ? {depth:null,conflict:true} : {depth:values[0] ?? null,conflict:false};
}
// Native metadata admission only; never encoded parity or decoder proof.
export function originalSourceStreamEvidence(media, audioOrder = 0) {
  const v=media?.video, audio=media?.audioTracks;
  const index=n=>Number.isSafeInteger(n)&&n>=0&&n<=100000;
  if (!v || !index(v.streamIndex) || media.videoStreamCount!==1
    || v.attachedPic!==0 || typeof media.nativeFormat!=="string" || !media.nativeFormat.trim()
    || !Array.isArray(audio) || audio.length>64 || !Number.isSafeInteger(audioOrder)
    || audioOrder<0 || audioOrder>=Math.max(1,audio.length)) return false;
  const indices=[v.streamIndex,...audio.map(t=>t?.streamIndex)];
  return indices.every(index)&&new Set(indices).size===indices.length
    && audio.every((t,i)=>t.order===i);
}
export function originalDirectContainerEvidence(file,media) {
  const ext=String(file?.name||"").toLowerCase().match(/\.[^.]+$/)?.[0];
  const names=String(media?.nativeFormat||"").toLowerCase().split(",").map(s=>s.trim());
  return [".mp4",".m4v"].includes(ext)?names.includes("mp4")||names.includes("mov")
    :ext===".webm"?names.includes("webm"):false;
}
export function strictVideoEvidence(media) {
  const v=media?.video || {}, codec=normalizeSourceCodec(v.codec), d=resolveVideoBitDepth(media);
  const profile=String(v.profile ?? "").trim().toLowerCase();
  const pixel=String(v.pixelFormat ?? v.pix_fmt ?? "").trim().toLowerCase();
  const pix8=/^(?:yuvj?420p|nv12)$/.test(pixel);
  const pix10=/^(?:yuv420p10le|yuv420p10be|p010le)$/.test(pixel);
  const compatibleCodec=normalizeSourceCodec(media?.compatibility?.video?.codec);
  const ok=!d.conflict && (!compatibleCodec || compatibleCodec===codec)
    && browserVideoProfileSafe(v,codec) && ((d.depth===8&&pix8)||(d.depth===10&&pix10));
  const mp4Copy=Boolean(ok && (
    codec==="h264" && d.depth===8 && ["baseline","constrained baseline","main","high"].includes(profile)
    || codec==="hevc" && (profile==="main"&&d.depth===8 || profile==="main 10"&&d.depth===10)
    || codec==="av1" && ["main","0"].includes(profile)));
  const webmDirect=Boolean(ok && (codec==="av1"&&["main","0"].includes(profile)
    || codec==="vp9"&&d.depth===8&&["0","profile 0"].includes(profile)
    || codec==="vp8"&&d.depth===8&&["0","profile 0"].includes(profile)));
  return {codec,depth:d.depth,conflict:d.conflict,mp4Copy,webmDirect};
}
