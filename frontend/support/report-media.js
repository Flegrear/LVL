// An accepted MSE response supplies the actual selected FFmpeg implementation.
// The browser doesn't expose its actual hardware-vs-software decoder here.
const encoderChoices={copy:"copy",libx264:"software",h264_amf:"hardware-api",h264_qsv:"hardware-api",h264_nvenc:"hardware-api",h264_mediacodec:"unknown"};
const codecs=["h264","hevc","av1","vp8","vp9","mpeg2video","mpeg4","vc1","theora"];
export function observedEncoder(headers) {
  const raw=headers.get("X-Media-Video-Encoder"), output=headers.get("X-Media-Video-Output-Codec");
  const implementation=Object.hasOwn(encoderChoices,raw)?raw:"unknown";
  return Object.freeze({encoderImplementation:implementation,encoderClass:encoderChoices[implementation]||"unknown",
    outputCodec:codecs.includes(output)?output:undefined});
}
export function playbackReportDetails({video,session,acquiring}={}) {
  if(acquiring || !video || !(video.src || video.currentSrc)) return {};
  const activeSession=session && video.src===session.objectUrl && video.dataset.mode==="transcode";
  return {mediaPath:activeSession || video.dataset.progressive==="1" ? "browser-mse" : "browser-native",decoderClass:"unknown",
    ...(activeSession ? {encoderClass:"unknown",encoderImplementation:"unknown",...session.reportEncoder} : {})};
}
