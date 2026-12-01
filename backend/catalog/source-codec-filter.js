// LVL lists H.264 and HEVC sources. A release name that states only another
// video codec is not listed; a name that states no codec stays listed, since
// most such releases (SubsPlease, for example) are H.264.
const OTHER_VIDEO_CODEC = /\b(?:av0?1|vp0?9|vp8|xvid|divx\d*|vc-?1|wvc1|wmv[1-3]?|mpeg[-. ]?2(?![-. ]?ts\b)|h\.?266|x266|vvc)\b/i;
const H264_OR_HEVC = /\b(?:x264|h\.?264|avc|x265|h\.?265|hevc)\b/i;

export function statesOnlyOtherVideoCodec(text) {
  const value = String(text || "");
  return OTHER_VIDEO_CODEC.test(value) && !H264_OR_HEVC.test(value);
}
