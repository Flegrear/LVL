// Seek, append, timeline and storage must agree on the current owner.
// This only selects a previously normalized snapshot; it does not replace
// the segment, response or playback checks at the point of use.
export function currentProgressiveSnapshot(selection, expected, { currentSource, transcodeContext }) {
  if (!expected || !selection?.snapshot
    || selection.context !== transcodeContext
    || selection.source !== currentSource
    || selection.generation !== expected.generation
    || selection.audioIndex !== expected.audioIndex
    || selection.audioMode !== expected.audioMode) return null;
  return selection.snapshot;
}

// Validate the actual pinned window response, rather than filling its
// identity and clock fields from the earlier status snapshot.
export function progressiveWindowProof(headers, section, owner) {
  const read = name => {
    const raw = headers.get(name);
    if (typeof raw !== "string" || !raw.length) return NaN;
    const value = Number(raw);
    return Number.isFinite(value) && value >= 0 && String(value) === raw ? value : NaN;
  };
  const length = read("Content-Length");
  const startSeconds = read("X-LVL-Progressive-Start-Seconds");
  const endSeconds = read("X-LVL-Progressive-End-Seconds");
  const mediaStartSeconds = read("X-LVL-Progressive-Media-Start-Seconds");
  const timelineOffsetSeconds = read("X-LVL-Progressive-Timeline-Offset-Seconds");
  const initHash = headers.get("X-LVL-Progressive-Init-Hash");
  const close = (a,b) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a-b) <= 0.00001;
  if (headers.get("Content-Type") !== "video/mp4"
    || headers.get("X-LVL-Progressive-Source") !== owner.sessionId
    || headers.get("X-LVL-Progressive-File") !== String(owner.fileIndex)
    || headers.get("X-LVL-Progressive-Audio") !== String(owner.audioIndex)
    || headers.get("X-LVL-Progressive-Audio-Mode") !== owner.audioMode
    || headers.get("X-LVL-Progressive-Window") !== section.id
    || !/^[a-f0-9]{64}$/.test(initHash || "") || initHash !== section.initHash
    || !Number.isSafeInteger(length) || length < 1024 || length > 64 * 1024 * 1024
    || length !== section.bytes
    || !close(startSeconds, section.startSeconds) || !close(endSeconds, section.endSeconds)
    || !close(mediaStartSeconds, section.mediaStartSeconds)
    || !close(timelineOffsetSeconds, section.timelineOffsetSeconds)
    || endSeconds <= startSeconds || mediaStartSeconds + timelineOffsetSeconds > endSeconds
    || Math.abs(mediaStartSeconds + timelineOffsetSeconds - startSeconds) > 0.25)
    return null;
  return {length,startSeconds,endSeconds,mediaStartSeconds,timelineOffsetSeconds,initHash};
}
