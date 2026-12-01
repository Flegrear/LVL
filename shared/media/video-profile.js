// MediaCapabilities/canPlayType only certify mainstream bitstreams, not every
// HEVC/AV1 profile or a Dolby Vision decoder. Shared by browser and server.
export function dolbyVisionFromProbe(stream) {
  const sideData = stream?.side_data_list?.find((item) => /\b(?:dovi|dolby vision)\b/i.test(String(item.side_data_type || "")));
  if (!sideData) return null;
  const numeric = (value) => value !== null && value !== undefined && value !== "" && Number.isInteger(Number(value)) ? Number(value) : null;
  return {
    profile: numeric(sideData.dv_profile),
    baseLayerCompatibilityId: numeric(sideData.dv_bl_signal_compatibility_id),
  };
}

// A BT.2020 matrix is not a transfer function. Protect the observed Main10
// incomplete-signaling case without inventing PQ/HLG or decoder support.
// depth must be resolved from raw video evidence, not a cached summary.
export function ambiguousHevcHdrColor(video, depth) {
  const norm = value => String(value ?? "").trim().toLowerCase();
  const missing = value => ["", "unknown", "unspecified", "n/a"].includes(norm(value));
  return ["hevc", "h265", "hvc1", "hev1"].includes(norm(video?.codec))
    && norm(video?.profile) === "main 10" && depth === 10 && !video?.dolbyVision
    && [video?.pixelFormat, video?.pix_fmt].some(value => /^(?:yuv420p10le|yuv420p10be|p010le)$/.test(norm(value)))
    && [video?.colorSpace, video?.color_space].some(value => ["bt2020nc", "bt2020c"].includes(norm(value)))
    && [video?.colorTransfer, video?.color_transfer, video?.colorPrimaries, video?.color_primaries].every(missing);
}

export function browserVideoProfileSafe(video, codec) {
  codec = ({ avc: "h264", avc1: "h264", h265: "hevc", hvc1: "hevc", hev1: "hevc", av01: "av1" })[codec] || codec;
  const profile = String(video?.profile || "").trim().toLowerCase();
  if (codec === "hevc" && profile && !["main", "main 10"].includes(profile)) return false;
  if (codec === "av1" && profile && !["main", "0"].includes(profile)) return false;
  if (codec === "h264" && /high\s*10|4:?[24]:?[24]|scalable|stereo high|multiview/i.test(profile)) return false;
  const dv = video?.dolbyVision;
  if (!dv) return true;
  // P7 has an HDR10 base layer; P8 can have HDR10/SDR/HLG base layers.
  // Other DV variants (notably P5) require a Dolby Vision-specific decoder.
  const p = Number(dv.profile);
  const compatible = Number(dv.baseLayerCompatibilityId);
  return p === 7 ? [1, 6].includes(compatible)
    : p === 8 && [1, 2, 4].includes(compatible);
}
