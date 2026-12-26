import { verifiedCopiedAvcOrigin } from './copied-mse-preroll-jump.js';
import { observedEncoder } from "../support/report-media.js";

// Injected into remux-mse.js by exact-anchor overlay generator.
// Volatile one-shot debug arm; no persistent preference or prototype hooks.
let appendDiagnosticArmed = null;
export function armRemuxAppendDiagnostic(loadRequestId) {
  if (appendDiagnosticArmed !== null || !Number.isSafeInteger(loadRequestId) || loadRequestId <= 0) return false;
  appendDiagnosticArmed = loadRequestId;
  return true;
}
export function discardRemuxAppendDiagnosticArm(loadRequestId) {
  if (appendDiagnosticArmed === loadRequestId) appendDiagnosticArmed = null;
}

const APPEND_DIAG_CAP = 4096;
const APPEND_DIAG_KINDS = ['init','live','restore','queue','throttle','quota'];
const APPEND_DIAG_OUTCOMES = ['updateend','error','abort','throw','censored','done'];
// Numeric columns only: kind, bytes, start, return, terminal, outcome, cost.
// Capture holds no source objects, URLs, payloads or raw producer tokens.
function createAppendDiagnostic(loadRequestId, current, generation, clock = () => performance.now(), limit = APPEND_DIAG_CAP) {
  if (!Number.isSafeInteger(loadRequestId) || loadRequestId <= 0) return null;
  const data = new Float64Array(limit * 2 * 7);
  data.fill(NaN);
  let used = 0, appendCount = 0, schedulerCount = 0, boundGeneration = null, start = null, end = null, retired = false, overflow = false, fault = false, taken = false;
  const retire = () => {
    if (retired) return;
    retired = true;
    try { end = clock(); } catch { fault = true; }
  };
  const valid = () => {
    if (retired) return false;
    try {
      if (!current()) { retire(); return false; }
      const g = generation();
      if (!Number.isSafeInteger(g) || g <= 0) { fault = true; retire(); return false; }
      if (boundGeneration === null) boundGeneration = g;
      if (g !== boundGeneration) { fault = true; retire(); return false; }
      return true;
    } catch { fault = true; retire(); return false; }
  };
  const begin = (kind, bytes = 0) => {
    try {
      if (retired) return -1;
      const entered = clock();
      if (!valid()) return -1;
      const kindId = APPEND_DIAG_KINDS.indexOf(kind);
      if (kindId < 0 || !Number.isSafeInteger(bytes) || bytes < 0) { fault = true; retire(); return -1; }
      if ((kindId < 3 ? appendCount : schedulerCount) >= limit) { overflow = true; retire(); return -1; }
      if (kindId < 3) appendCount++; else schedulerCount++;
      const i = used++ * 7;
      data[i] = kindId; data[i+1] = bytes; data[i+6] = 0;
      const at = clock();
      data[i+2] = at; data[i+6] = at-entered;
      if (start === null) start = at;
      return i;
    } catch { fault = true; retire(); return -1; }
  };
  const returned = i => {
    if (i < 0 || retired) return;
    try {
      const at = clock();
      if (!valid()) return;
      if (Number.isNaN(data[i+3])) data[i+3] = at;
      data[i+6] += clock()-at;
    } catch { fault = true; retire(); }
  };
  const finish = (i, outcome) => {
    if (i < 0 || retired) return;
    try {
      const at = clock();
      if (!valid() || !Number.isNaN(data[i+4])) return;
      const o = APPEND_DIAG_OUTCOMES.indexOf(outcome);
      if (o < 0) { fault = true; retire(); return; }
      data[i+4] = at; data[i+5] = o;
      data[i+6] += clock()-at;
    } catch { fault = true; retire(); }
  };
  const take = () => {
    // Refuse to claim a retired/replaced owner as current. Snapshot only once.
    if (taken) return null;
    taken = true;
    const ownerCurrent = valid();
    retire();
    const operations = [], scheduler = [];
    for (let row = 0; row < used; row++) {
      const i = row*7, kind = APPEND_DIAG_KINDS[data[i]], terminal = data[i+4];
      const returnedAt = Number.isFinite(data[i+3]) ? data[i+3] : null;
      const outcome = Number.isFinite(terminal) ? APPEND_DIAG_OUTCOMES[data[i+5]] : 'censored';
      const record = {kind, start:data[i+2], returned:returnedAt, end:Number.isFinite(terminal)?terminal:null,
        outcome, costMs:data[i+6]};
      if (data[i] < 3) operations.push({...record, ordinal:operations.length+1, bytes:data[i+1]});
      else scheduler.push({...record, ordinal:scheduler.length+1});
    }
    return {schema:'lvl-remux-append-diagnostic-v1',loadRequestId,mediaGeneration:boundGeneration,
      ownerCurrent, start,end,overflow,fault,operations,scheduler};
  };
  return {begin,returned,finish,retire,take};
}
function safeDiagBegin(diag, kind, bytes) { try { return diag?.begin(kind,bytes) ?? -1; } catch { return -1; } }
function safeDiagReturned(diag, row) { try { if(row>=0) diag.returned(row); } catch {} }
function safeDiagFinish(diag,row,outcome) { try { if(row>=0) diag.finish(row,outcome); } catch {} }

// Optional browser MSE consumer for the existing ONE FFmpeg remux response.
// Default: copied H.264 SDR + AAC, exact avcC, one active SourceBuffer and
// verified disk cache. Experimental original HEVC is a separate OFF-by-default
// Android-only hvcC-admitted copy path without H.264 warm-cache privileges.
const MAX_INIT_BYTES = 4 * 1024 * 1024;
const MAX_ATOM_BYTES = 128 * 1024 * 1024;
const MAX_AHEAD_SECONDS = 45;
const PAUSED_THROTTLE_RECHECK_MS = 5000;
const PLAYING_THROTTLE_RECHECK_MS = 600;

// A paused, fully buffered decoder does not consume its producer lead.
// Wake on playback/buffer/owner changes, with a bounded fallback for
// unexpected range eviction or ownership changes without an event.
export function waitForRemuxThrottleWake(video, buffer, signal, isActive, {
  setTimer = setTimeout, clearTimer = clearTimeout,
} = {}) {
  return new Promise(resolve => {
    const events = ['timeupdate', 'seeking', 'play', 'pause'];
    let timer = null, settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimer(timer);
      for (const event of events) video.removeEventListener(event, settle);
      buffer?.removeEventListener?.('updateend', settle);
      signal.removeEventListener('abort', settle);
      resolve();
    };
    for (const event of events) video.addEventListener(event, settle, { once: true });
    buffer?.addEventListener?.('updateend', settle, { once: true });
    signal.addEventListener('abort', settle, { once: true });
    timer = setTimer(settle, video.paused === true
      ? PAUSED_THROTTLE_RECHECK_MS : PLAYING_THROTTLE_RECHECK_MS);
    if (signal.aborted || !isActive()) settle();
  });
}
const MAX_FRAGMENT_BYTES = 16 * 1024 * 1024;
const LIVE_APPEND_CHUNK_BYTES = 256 * 1024;
const MAX_LIVE_MOOF_BYTES = 1024 * 1024;
const RESTORED_GAP_CHECK_MS = 250;
const RESTORED_GAP_APPROACH_SECONDS = 0.5;
const RESTORED_STALL_MS = 5000;
const QUOTA_RETRY_MS = 250;
const QUOTA_NO_PROGRESS_MS = 8000;
const TOKEN = /^[0-9a-f]{48}$/;

// The cache endpoint serializes its verified numeric metadata with String().
// In particular, a missing header must not become a valid zero movie clock.
export function verifiedWarmWindowHeaders(headers, target, base, initBytes) {
  const number = name => {
    const raw = headers.get(name);
    if (typeof raw !== 'string' || !raw.length) return NaN;
    const value = Number(raw);
    return Number.isFinite(value) && value >= 0 && String(value) === raw ? value : NaN;
  };
  const start = number('X-LVL-Window-Start-Seconds');
  const end = number('X-LVL-Window-End-Seconds');
  const origin = number('X-LVL-Window-Base-Seconds');
  const length = number('Content-Length');
  if (!Number.isFinite(target) || !Number.isFinite(base) || base < 0 || target < base ||
    !Number.isSafeInteger(initBytes) || initBytes <= 0 ||
    ![start,end,origin,length].every(Number.isFinite) ||
    Math.abs(origin - base) > 0.003 || start < origin || start > target + 0.001 ||
    end < target + 0.28 || end <= start || length < initBytes + 16 ||
    !Number.isSafeInteger(length) || length > MAX_FRAGMENT_BYTES) return null;
  return {start, end, length};
}

function combine(parts) {
  const total = parts.reduce((count, bytes) => count + bytes.length, 0);
  if (total > MAX_FRAGMENT_BYTES) throw Error('MP4 fragment exceeds MSE budget');
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const bytes of parts) { joined.set(bytes, offset); offset += bytes.length; }
  return joined;
}

// Keep the live SourceBuffer between complete MP4 boxes. A warm disk window
// may only be appended while the parser is at an atom boundary, otherwise a
// replayed moof can be mistaken for bytes belonging to the live mdat.
function createAtomAssembler() {
  let header = new Uint8Array(16), headerBytes = 0, box = null, written = 0;
  return {
    push(input) {
      const ready = [];
      for (let at = 0; at < input.length;) {
        if (!box) {
          const needed = headerBytes >= 8 && new DataView(header.buffer).getUint32(0) === 1
            ? 16 : 8;
          const take = Math.min(needed - headerBytes, input.length - at);
          header.set(input.subarray(at, at + take), headerBytes);
          headerBytes += take;
          at += take;
          if (headerBytes < 8 || (new DataView(header.buffer).getUint32(0) === 1 && headerBytes < 16))
            continue;
          const meta = boxedLength(header.subarray(0, headerBytes), 0);
          if (!meta || meta.size > MAX_FRAGMENT_BYTES) throw Error('Oversized MP4 media atom');
          box = { type: meta.type, bytes: new Uint8Array(meta.size) };
          box.bytes.set(header.subarray(0, headerBytes));
          written = headerBytes;
          headerBytes = 0;
          if (written === meta.size) { ready.push(box); box = null; written = 0; }
          continue;
        }
        const take = Math.min(box.bytes.length - written, input.length - at);
        box.bytes.set(input.subarray(at, at + take), written);
        written += take;
        at += take;
        if (written === box.bytes.length) {
          ready.push(box); box = null; written = 0;
        }
      }
      return ready;
    },
    get complete() { return !box && headerBytes === 0; },
  };
}

function createFragmentAssembler() {
  const atoms = createAtomAssembler();
  let moof = null, prefix = [];
  return {
    push(bytes) {
      const segments = [];
      for (const atom of atoms.push(bytes)) {
        if (atom.type === 'styp' && !moof) prefix.push(atom.bytes);
        else if (atom.type === 'moof' && !moof) moof = atom.bytes;
        else if (atom.type === 'mdat' && moof) {
          segments.push(combine([...prefix, moof, atom.bytes]));
          prefix = []; moof = null;
        } else if (['mfra', 'sidx', 'free', 'skip'].includes(atom.type) && !moof) {
          // These atoms do not carry media samples.
        } else throw Error('Unpaired or unsupported MP4 media atom');
      }
      return segments;
    },
    get complete() { return atoms.complete && !moof && !prefix.length; },
  };
}

// Playback consumes a byte stream, not whole GOP allocations. An individual
// mdat can legitimately exceed the 16 MiB cap used for a *cached read window*.
// Track complete atom boundaries without retaining the large media payload in
// JavaScript; SourceBuffer accepts partial mdat data in ordered append calls.
function createLiveAtomTracker() {
  const header = new Uint8Array(16);
  let headerBytes = 0, remaining = 0, kind = null, pendingMoof = false;
  const headerView = new DataView(header.buffer);
  return {
    push(bytes) {
      for (let at = 0; at < bytes.length;) {
        if (kind === null) {
          const wide = headerBytes >= 8 && headerView.getUint32(0) === 1;
          const needed = wide ? 16 : 8;
          const take = Math.min(needed - headerBytes, bytes.length - at);
          header.set(bytes.subarray(at, at + take), headerBytes);
          headerBytes += take;
          at += take;
          if (headerBytes < 8 || (headerView.getUint32(0) === 1 && headerBytes < 16))
            continue;
          const meta = boxedLength(header.subarray(0, headerBytes), 0);
          if (!meta || meta.type === 'moof' && meta.size > MAX_LIVE_MOOF_BYTES)
            throw Error('Invalid MP4 fragment metadata');
          if (meta.type === 'moof' && !pendingMoof) pendingMoof = true;
          else if (meta.type === 'mdat' && pendingMoof) {}
          else if (!pendingMoof && ['free', 'skip', 'sidx', 'mfra', 'styp'].includes(meta.type)) {}
          else throw Error('Unpaired MP4 fragment atom');
          kind = meta.type;
          remaining = meta.size - meta.header;
          headerBytes = 0;
          if (remaining === 0) {
            if (kind === 'mdat') pendingMoof = false;
            kind = null;
            if (!pendingMoof) return at;
          }
          continue;
        }
        const take = Math.min(bytes.length - at, remaining);
        at += take;
        remaining -= take;
        if (remaining === 0) {
          if (kind === 'mdat') pendingMoof = false;
          kind = null;
          if (!pendingMoof) return at;
        }
      }
      return bytes.length;
    },
    get boundary() { return kind === null && !pendingMoof && !headerBytes; },
  };
}

function boxedLength(bytes, at) {
  if (bytes.length < at + 8) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset + at);
  let size = view.getUint32(0);
  const type = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
  let header = 8;
  if (size === 1) {
    if (bytes.length < at + 16) return null;
    const wide = view.getBigUint64(8);
    if (wide > BigInt(Number.MAX_SAFE_INTEGER)) throw Error('Unbounded MP4 box');
    size = Number(wide);
    header = 16;
  }
  if (size < header || size > MAX_ATOM_BYTES) throw Error('Invalid MP4 box');
  return { size, type, header };
}

function initialMp4Bytes(bytes) {
  let at = 0, ftyp = false, moov = false;
  while (at < bytes.length) {
    const box = boxedLength(bytes, at);
    if (!box) return null;
    if (box.type === 'moof') {
      if (!ftyp || !moov) throw Error('Missing MP4 init');
      return { init: bytes.subarray(0, at), remainder: bytes.subarray(at) };
    }
    if (box.type === 'ftyp' && !ftyp && !moov) ftyp = true;
    else if (box.type === 'moov' && ftyp && !moov) moov = true;
    else if (!['free', 'skip', 'sidx', 'styp'].includes(box.type))
      throw Error('Unexpected MP4 initialization atom');
    if (box.type === 'moov' && box.size > MAX_INIT_BYTES) throw Error('Oversized MP4 init');
    if (at + box.size > bytes.length) return null;
    at += box.size;
  }
  return null;
}

export function copiedAvcMime(init) {
  // A byte string in free/metadata/audio data is not the video sample entry.
  // Bind MIME to the actual single AVC/AAC tracks before opening a decoder.
  if (!(init instanceof Uint8Array) || init.length < 32 || init.length > MAX_INIT_BYTES)
    throw Error('Invalid AVC MP4 init');
  const root = mp4Children(init, 0, init.length);
  onlyBox(root, 'ftyp');
  const moov = onlyBox(root, 'moov');
  const tracks = mp4Children(init, moov.body, moov.end)
    .filter(box => box.type === 'trak').map(track => sampleEntryFromTrack(init, track, ['avc1']));
  const video = tracks.filter(track => track.kind === 'vide');
  const audio = tracks.filter(track => track.kind === 'soun');
  if (video.length !== 1 || audio.length !== 1)
    throw Error('Unverified AVC/AAC track identity');
  const entry = video[0].entry;
  if (entry.body + 78 > entry.end) throw Error('Truncated AVC sample entry');
  const avc = onlyBox(mp4Children(init, entry.body + 78, entry.end), 'avcC');
  const config = init.subarray(avc.body, avc.end);
  if (config.length < 7 || config[0] !== 1 || (config[4] & 0xfc) !== 0xfc ||
    (config[4] & 3) === 2 || (config[5] & 0xe0) !== 0xe0)
    throw Error('Unverified H.264 decoder config');
  // AVC1 must carry the sequence/picture parameter sets out of band.
  // Bound each length to the avcC box, not the following MP4 child.
  let at = 6;
  const readSets = (count, type) => {
    if (!count) throw Error('Missing AVC parameter sets');
    for (let i = 0; i < count; i++) {
      if (at + 2 > config.length) throw Error('Truncated AVC parameter length');
      const length = (config[at] << 8) | config[at + 1];
      at += 2;
      if (!length || at + length > config.length || (config[at] & 0x9f) !== type)
        throw Error('Invalid AVC parameter NAL');
      at += length;
    }
  };
  readSets(config[5] & 31, 7);
  if (at >= config.length) throw Error('Missing AVC PPS count');
  readSets(config[at++], 8);
  // High-profile avcC may additionally carry standardized extension fields.
  // They are left to the decoder; this is track identity, not full SPS proof.
  const codec = Array.from(config.subarray(1, 4),
    value => value.toString(16).padStart(2, '0')).join('');
  return `video/mp4; codecs="avc1.${codec}, mp4a.40.2"`;
}

// Experimental ORIGINAL HEVC admission derives its codec string from the
// exact MP4 video sample entry. Never turn a generic ffprobe Main/Main10
// claim into a MediaSource codec, or mistake a detached hvcC byte sequence for
// the stsd sample that FFmpeg actually emitted.
function mp4Children(bytes, from, to) {
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) ||
    from < 0 || to > bytes.length || from > to) throw Error('Invalid MP4 child region');
  const children = [];
  for (let at = from; at < to;) {
    const box = boxedLength(bytes, at);
    if (!box || box.size > to - at) throw Error('Truncated MP4 child');
    children.push({type: box.type, body: at + box.header, end: at + box.size});
    at += box.size;
  }
  return children;
}
function onlyBox(children, name) {
  const found = children.filter(box => box.type === name);
  if (found.length !== 1) throw Error('Ambiguous MP4 ' + name);
  return found[0];
}
function sampleEntryFromTrack(bytes, track, videoEntries = ['hvc1', 'hev1']) {
  const mdia = onlyBox(mp4Children(bytes, track.body, track.end), 'mdia');
  const mdiaBoxes = mp4Children(bytes, mdia.body, mdia.end);
  const handler = onlyBox(mdiaBoxes, 'hdlr');
  if (handler.body + 12 > handler.end) throw Error('Invalid MP4 handler');
  const kind = String.fromCharCode(...bytes.subarray(handler.body + 8, handler.body + 12));
  const minf = onlyBox(mdiaBoxes, 'minf');
  const stbl = onlyBox(mp4Children(bytes, minf.body, minf.end), 'stbl');
  const stsd = onlyBox(mp4Children(bytes, stbl.body, stbl.end), 'stsd');
  if (stsd.body + 8 > stsd.end) throw Error('Incomplete MP4 stsd');
  const view = new DataView(bytes.buffer, bytes.byteOffset);
  if (view.getUint32(stsd.body + 4) !== 1) throw Error('Ambiguous MP4 sample entries');
  const entries = mp4Children(bytes, stsd.body + 8, stsd.end);
  if (entries.length !== 1) throw Error('Ambiguous MP4 sample entries');
  const entry = entries[0];
  if (kind === 'vide' && !videoEntries.includes(entry.type) ||
    kind === 'soun' && entry.type !== 'mp4a')
    throw Error('Unexpected MP4 track sample entry');
  return {kind, entry};
}
function reversedProfileCompatibility(bytes) {
  let source = new DataView(bytes.buffer, bytes.byteOffset + 2, 4).getUint32(0);
  let reversed = 0;
  for (let bit = 0; bit < 32; bit++) {
    reversed = reversed * 2 + (source & 1);
    source >>>= 1;
  }
  return reversed.toString(16).toUpperCase();
}
export function originalHevcMimeFromInit(init) {
  if (!(init instanceof Uint8Array) || init.length < 32 || init.length > MAX_INIT_BYTES)
    throw Error('Invalid original HEVC MP4 init');
  const root = mp4Children(init, 0, init.length);
  onlyBox(root, 'ftyp');
  const moov = onlyBox(root, 'moov');
  const tracks = mp4Children(init, moov.body, moov.end)
    .filter(box => box.type === 'trak').map(track => sampleEntryFromTrack(init, track));
  const videoTracks = tracks.filter(track => track.kind === 'vide');
  const audioTracks = tracks.filter(track => track.kind === 'soun');
  if (videoTracks.length !== 1 || audioTracks.length !== 1)
    throw Error('Unverified HEVC/AAC track identity');
  const entry = videoTracks[0].entry;
  if (!['hvc1', 'hev1'].includes(entry.type) || entry.body + 78 > entry.end)
    throw Error('Not an HEVC video sample entry');
  const hvc = onlyBox(mp4Children(init, entry.body + 78, entry.end), 'hvcC');
  const config = init.subarray(hvc.body, hvc.end);
  if (config.length < 23 || config[0] !== 1) throw Error('Invalid hvcC configuration');
  const space = config[1] >>> 6, tier = (config[1] & 0x20) ? 'H' : 'L';
  const profile = config[1] & 0x1f;
  const depth = 8 + (config[17] & 7);
  if (![1, 2].includes(profile) || ![8, 10].includes(depth)
    || profile === 1 && depth !== 8
    || (config[16] & 3) !== 1 || (config[18] & 7) !== depth - 8
    || (config[21] & 3) !== 3) throw Error('Unsupported original HEVC profile');
  const numArrays = config[22];
  if (numArrays < 3 || numArrays > 64) throw Error('Unverified HEVC parameter sets');
  const parameterSets = new Set();
  let at = 23;
  for (let i = 0; i < numArrays; i++) {
    if (at + 3 > config.length) throw Error('Truncated HEVC NAL array');
    const type = config[at] & 0x3f;
    const count = (config[at + 1] << 8) | config[at + 2];
    at += 3;
    if (!count || count > 64) throw Error('Invalid HEVC parameter array');
    for (let j = 0; j < count; j++) {
      if (at + 2 > config.length) throw Error('Truncated HEVC NAL length');
      const size = (config[at] << 8) | config[at + 1];
      at += 2;
      if (size < 2 || at + size > config.length) throw Error('Truncated HEVC NAL payload');
      // The NAL's own type must agree with its array selector.
      if (((config[at] >>> 1) & 0x3f) !== type) throw Error('HEVC parameter NAL mismatch');
      at += size;
    }
    parameterSets.add(type);
  }
  if (at !== config.length || ![32, 33, 34].every(type => parameterSets.has(type)))
    throw Error('Incomplete HEVC VPS/SPS/PPS');
  const spacePrefix = ['', 'A', 'B', 'C'][space];
  const constraints = [...config.subarray(6, 12)];
  while (constraints.length && constraints[constraints.length - 1] === 0) constraints.pop();
  const constraintSuffix = constraints.length
    ? '.' + constraints.map(value => value.toString(16).toUpperCase()).join('.') : '';
  const codec = entry.type + '.' + spacePrefix + profile + '.' +
    reversedProfileCompatibility(config) + '.' + tier + config[12] + constraintSuffix;
  return {sampleEntry: entry.type, depth, profile, codec,
    mime: 'video/mp4; codecs="' + codec + ', mp4a.40.2"'};
}

// Original-copy HEVC through MSE is the Android default. Emulator measurement
// 2026-12-01 (The Odyssey, Main8): 0 drops in 1849 frames, against a worst of
// 31 per 300 for the native-copy element. Windows keeps its existing native
// decoder. `optIn` is false only when a comparison run turns the route off.
// Actual MIME support is verified AFTER reading the original hvcC bytes,
// before creating a SourceBuffer; an unsupported device falls back once.
export function canUseExperimentalOriginalHevcMse({
  video, media, context, android = false, optIn = false,
} = {}) {
  if (optIn !== true || android !== true || !context?.baseUrl ||
    !context.copyVideo || context.forceH264 || !media?.video) return false;
  const v = media.video;
  if (!['hevc', 'h265'].includes(String(v.codec || '').toLowerCase()) ||
    v.hdrKind || v.dolbyVision || media.compatibility?.video?.hdr ||
    media.compatibility?.video?.hdrKind) return false;
  const known = value => Boolean(value) && !/^(?:unknown|unspecified|n\/a|reserved)$/i.test(String(value).trim());
  if (known(v.colorTransfer) && !/^(?:bt709|iec61966-2-1)$/i.test(v.colorTransfer) ||
    known(v.colorPrimaries) && !/^(?:bt709|smpte170m|bt470bg)$/i.test(v.colorPrimaries) ||
    /^bt2020/i.test(String(v.colorSpace || ''))) return false;
  const pixels = String(v.pixelFormat || '').toLowerCase();
  const depth = Number(v.bitDepth || v.bitsPerRawSample) ||
    (/p10|10le|10be/.test(pixels) ? 10 : 8);
  if (![8, 10].includes(depth) ||
    depth === 8 && !/^(?:yuvj?420p|nv12)$/.test(pixels) ||
    depth === 10 && !/^(?:yuv420p10le|yuv420p10be|p010le)$/.test(pixels) ||
    // 10-bit without any colour description is SDR, as decoders and players
    // treat it. HDR has to declare itself: PQ/HLG transfer, BT.2020 primaries
    // or matrix (and the ambiguous Main10 BT.2020 case) are refused above.
    v.profile && !/^Main(?: ?10)?$/i.test(String(v.profile).trim()) ||
    String(v.profile || '').toLowerCase() === 'main' && depth !== 8 ||
    /^main ?10$/i.test(String(v.profile || '')) && depth !== 10)
    return false;
  return Boolean(globalThis.MediaSource?.isTypeSupported &&
    video?.requestVideoFrameCallback && globalThis.fetch && globalThis.AbortController);
}

function appendBuffer(sourceBuffer, bytes, signal, diag = null, kind = "live",
  onUnsafe = null) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason || Error('MSE closed'));
    let settled = false, diagnosticRow = -1, timer = null;
    const done = () => {
      if (timer !== null) clearTimeout(timer);
      sourceBuffer.removeEventListener('updateend', succeed);
      sourceBuffer.removeEventListener('error', failed);
      sourceBuffer.removeEventListener('abort', nativeAborted);
      signal.removeEventListener('abort', aborted);
    };
    const settle = (error, outcome) => {
      if (settled) return false;
      settled = true;
      if (diag) safeDiagFinish(diag, diagnosticRow, outcome);
      done();
      if (error) reject(error);
      else resolve();
      return true;
    };
    // Native abort is followed by updateend even though no append succeeded.
    // A stuck or interrupted parser must never acknowledge that updateend as
    // usable media, nor remain attached while a replacement owns playback.
    const unsafe = (error, outcome) => {
      if (!settle(error, outcome)) return;
      try { onUnsafe?.(error); } catch {}
      // The listener has been retired. Release only this old buffer, even
      // if the fallback did not synchronously install its replacement.
      if (sourceBuffer.updating && typeof sourceBuffer.abort === 'function') {
        try { sourceBuffer.abort(); } catch {}
      }
    };
    const succeed = () => {
      if (sourceBuffer.updating)
        return unsafe(Error('MSE unexpected updateend'), 'error');
      const error = signal.aborted ? Error('MSE append interrupted') : null;
      settle(error, error ? 'abort' : 'updateend');
    };
    const failed = () => unsafe(Error('MSE append interrupted'), 'error');
    const nativeAborted = () => unsafe(Error('MSE native append abort'), 'abort');
    const aborted = () => {
      // Abort only the buffer operation whose listener is still attached.
      // A stale updateend must never complete a successor append. The
      // abort() call releases an in-flight SourceBuffer update if supported.
      if (settle(Error('MSE append interrupted'), 'abort') &&
        sourceBuffer.updating && typeof sourceBuffer.abort === 'function') {
        try { sourceBuffer.abort(); } catch {}
      }
    };
    if (sourceBuffer.updating) {
      unsafe(Error('MSE buffer already updating'), 'error');
      return;
    }
    sourceBuffer.addEventListener('updateend', succeed, { once: true });
    sourceBuffer.addEventListener('error', failed, { once: true });
    sourceBuffer.addEventListener('abort', nativeAborted, { once: true });
    signal.addEventListener('abort', aborted, { once: true });
    timer = setTimeout(() => unsafe(Error('MSE append stalled'), 'error'), 12_000);
    if (diag) diagnosticRow = safeDiagBegin(diag, kind, bytes.byteLength);
    try { sourceBuffer.appendBuffer(bytes); }
    catch (error) {
      if (diag) safeDiagReturned(diag, diagnosticRow);
      if (sourceBuffer.updating) unsafe(error, 'throw');
      else settle(error, 'throw');
      return;
    }
    if (diag) safeDiagReturned(diag, diagnosticRow);
  });
}

// A copied AVC session reuses its SourceBuffer across cached seeks. The
// native abort()/error/updateend events are queued, not operation-tagged.
// Keep the queue occupied until the submitted append's updateend arrives.
// A cancelled cached seek may finish that one submitted append, but may not
// submit another fragment or reset the live parser underneath its successor.
const COPIED_H264_APPEND_DEADLINE_MS = 12_000;
function appendCopiedH264(sourceBuffer, bytes, operationSignal, sessionSignal,
  isActive, onUnsafe, diag = null, kind = "live") {
  return new Promise((resolve, reject) => {
    if (sessionSignal.aborted || operationSignal.aborted || !isActive())
      return reject(Error('MSE append interrupted'));
    let settled = false, diagnosticRow = -1, timer = null;
    const cleanup = () => {
      if (timer !== null) clearTimeout(timer);
      sourceBuffer.removeEventListener('updateend', completed);
      sourceBuffer.removeEventListener('error', failed);
      sourceBuffer.removeEventListener('abort', nativeAborted);
      sessionSignal.removeEventListener('abort', sessionAborted);
    };
    const settle = (error, outcome) => {
      if (settled) return false;
      settled = true;
      if (diag) safeDiagFinish(diag, diagnosticRow, outcome);
      cleanup();
      if (error) reject(error);
      else resolve();
      return true;
    };
    const unsafe = (error, outcome) => {
      // No updateend attribution is possible after an unowned/broken
      // native update. Retire this session before any queued continuation.
      if (!settle(error, outcome)) return;
      try { onUnsafe(error); } catch {}
      // The owner is now poisoned; no successor may reuse this buffer.
      if (sourceBuffer.updating && typeof sourceBuffer.abort === 'function') {
        try { sourceBuffer.abort(); } catch {}
      }
    };
    const completed = () => {
      if (sourceBuffer.updating) {
        unsafe(Error('Copied H.264 MSE unexpected updateend'), 'error');
        return;
      }
      const interrupted = sessionSignal.aborted || operationSignal.aborted || !isActive();
      settle(interrupted ? Error('MSE append interrupted') : null,
        interrupted ? 'abort' : 'updateend');
    };
    const failed = () => unsafe(Error('Copied H.264 MSE append error'), 'error');
    const nativeAborted = () => unsafe(Error('Copied H.264 MSE native abort'), 'abort');
    const sessionAborted = () => {
      // Whole-session cancellation is different: this buffer will never be
      // reused. It is safe to release its update and ignore its queued events.
      if (settle(Error('MSE append interrupted'), 'abort') &&
        sourceBuffer.updating && typeof sourceBuffer.abort === 'function') {
        try { sourceBuffer.abort(); } catch {}
      }
    };
    if (sourceBuffer.updating) {
      unsafe(Error('Copied H.264 MSE buffer already updating'), 'error');
      return;
    }
    sourceBuffer.addEventListener('updateend', completed);
    sourceBuffer.addEventListener('error', failed);
    sourceBuffer.addEventListener('abort', nativeAborted);
    sessionSignal.addEventListener('abort', sessionAborted, {once:true});
    // No operationSignal listener: cached-seek cancellation must NOT
    // release the serialization slot while this append owns native events.
    timer = setTimeout(() => unsafe(Error('Copied H.264 MSE append stalled'), 'error'),
      COPIED_H264_APPEND_DEADLINE_MS);
    if (diag) diagnosticRow = safeDiagBegin(diag, kind, bytes.byteLength);
    if (sessionSignal.aborted || operationSignal.aborted || !isActive()) {
      settle(Error('MSE append interrupted'), 'abort');
      return;
    }
    try { sourceBuffer.appendBuffer(bytes); }
    catch (error) {
      if (diag) safeDiagReturned(diag, diagnosticRow);
      // QuotaExceededError before any update remains retryable with the
      // same bytes. An unexpected active update is never safe to retry.
      if (sourceBuffer.updating) unsafe(error, 'throw');
      else settle(error, 'throw');
      return;
    }
    if (diag) safeDiagReturned(diag, diagnosticRow);
  });
}

function bufferedAt(ranges, time, lookAhead = 0.18) {
  try {
    for (let i = 0; i < ranges.length; i += 1) {
      if (time >= ranges.start(i) - 0.02 && time + lookAhead <= ranges.end(i))
        return true;
    }
  } catch {}
  return false;
}

// A historical cached GOP can render the requested frame without connecting
// to the live producer. Do not confuse that finite island with a playable
// continuation when Android AVC can instead reopen the original copy route.
export function copiedAvcSeekHasContinuation(ranges, time, historical = null) {
  if (!bufferedAt(ranges, time)) return false;
  try {
    let end = null;
    for (let i = 0; i < ranges.length; i++) {
      const start = ranges.start(i), nextEnd = ranges.end(i);
      if (end === null) {
        if (time >= start - 0.02 && time + 0.18 <= nextEnd) end = nextEnd;
      } else if (start <= end + 0.08) end = Math.max(end, nextEnd);
      else return false;
    }
    if (end === null) return false;
    if (historical && time >= historical.start - 0.02 && time <= historical.end
      && end < historical.end + 0.3) return false;
    return true;
  } catch { return false; }
}

export function canUseRemuxMse({ video, media, context } = {}) {
  if (!context?.copyVideo || context.forceH264 || !media?.video) return false;
  const source = media.video;
  if (!['h264', 'avc'].includes(String(source.codec || '').toLowerCase())) return false;
  if (source.dolbyVision || source.hdrKind || source.colorTransfer &&
    !/^(?:bt709|iec61966-2-1)$/i.test(source.colorTransfer)) return false;
  if (source.colorPrimaries && !/^(?:bt709|smpte170m|bt470bg)$/i.test(source.colorPrimaries))
    return false;
  const pixels = String(source.pixelFormat || '').toLowerCase();
  const depth = Number(source.bitDepth || source.bitsPerRawSample) ||
    (/p10|10le|10be|p12|12le|12be/.test(pixels) ? 10 : 8);
  if (depth > 8 || !/^(?:yuvj?420p|nv12)$/.test(pixels))
    return false;
  if (!globalThis.MediaSource?.isTypeSupported ||
    !MediaSource.isTypeSupported('video/mp4; codecs="avc1.640028, mp4a.40.2"')) return false;
  return Boolean(video?.requestVideoFrameCallback && globalThis.fetch && globalThis.AbortController);
}

// Separate opt-in path for video that the backend has actually encoded to
// browser-compatible H.264. Unlike an HEVC copy it needs no original-HEVC
// decoder, but it still must not inherit the H.264-copy disk GOP-cache lease.
// The HTTP response independently confirms the output codec and rejects HDR.
export function canUseEncodedH264Mse({ video, media, context, query } = {}) {
  if (!context?.baseUrl || !media?.video || !query ||
    query.get('video') !== 'h264') return false;
  const source = media.video;
  if (String(source.codec || '').toLowerCase() !== 'hevc'
    || source.dolbyVision || source.hdrKind
    || media.compatibility?.video?.hdr || media.compatibility?.video?.hdrKind
    || ['smpte2084','arib-std-b67'].includes(String(source.colorTransfer || '').toLowerCase())
    || ['bt2020','bt2020nc','bt2020ncl','bt2020c','bt2020cl'].includes(String(source.colorPrimaries || '').toLowerCase())
    || /^bt2020/i.test(String(source.colorSpace || ''))) return false;
  const depth = Number(source.bitDepth || media.compatibility?.video?.bitDepth)
    || (/p10|10le|10be/i.test(String(source.pixelFormat || '')) ? 10 : 8);
  if (depth !== 10) return false;
  if (!globalThis.MediaSource?.isTypeSupported ||
    !MediaSource.isTypeSupported('video/mp4; codecs="avc1.640028, mp4a.40.2"')) return false;
  return Boolean(video?.requestVideoFrameCallback && globalThis.fetch && globalThis.AbortController);
}

export function createRemuxMseSession({video, url, windowUrl, onFailure, isCurrent, fetchImpl = fetch,
  allowEncodedH264 = false, allowOriginalHevc = false, expectedHevcDepth = null,
  expectedStartSeconds = null, expectedEffectiveStartSeconds = null,
  expectedAudioIndex = null, diagnosticLoadId = null} = {}) {
  if (!globalThis.MediaSource || !video || !url) return null;
  const mediaSource = new MediaSource();
  const objectUrl = URL.createObjectURL(mediaSource);
  const controller = new AbortController();
  const signal = controller.signal;
  let buffer = null, reader = null, failed = false, ended = false, producerToken = '';
  let liveInit = null, liveTracker = null, liveAppendPending = false, windowSerial = 0, windowRequest = null;
  let restoreBlock = null, releaseRestore = null, parkedFailure = null;
  let historicalWindow = null, gapTimer = null;
  let hevcFrameTimer = null, hevcFrameId = null, hevcFrameVerified = false;
  let hevcInitTimer = null;
  let operations = Promise.resolve();
  let copiedH264 = false, copiedAppendFault = false;
  let reportEncoder = null;
  let copiedAvcOriginVerified = false;
  let originalHevcOriginVerified = false;
  const isActive = () => !signal.aborted && isCurrent();
  let diag = null;
  if (appendDiagnosticArmed !== null && diagnosticLoadId === appendDiagnosticArmed) {
    appendDiagnosticArmed = null;
    try { diag = createAppendDiagnostic(diagnosticLoadId, isActive, () => video.__lvlLoadGeneration); } catch {}
  }
  const clearHevcFrameProof = () => {
    if (hevcFrameTimer !== null) { clearTimeout(hevcFrameTimer); hevcFrameTimer = null; }
    if (hevcFrameId !== null) {
      try { video.cancelVideoFrameCallback?.(hevcFrameId); } catch {}
      hevcFrameId = null;
    }
  };
  const clearHevcInitDeadline = () => {
    if (hevcInitTimer !== null) { clearTimeout(hevcInitTimer); hevcInitTimer = null; }
  };
  const clearGapTimer = () => {
    if (gapTimer !== null) { clearTimeout(gapTimer); gapTimer = null; }
  };
  const clearHistoricalWindow = () => {
    clearGapTimer();
    historicalWindow = null;
  };
  const serialize = work => {
    const queued = diag ? safeDiagBegin(diag, 'queue', 0) : -1;
    const running = operations.then(() => {
      if (!isActive() || copiedAppendFault) throw Error('Old remux playback session');
      if (diag) safeDiagFinish(diag, queued, 'done');
      return work();
    });
    operations = running.catch(() => {});
    return running;
  };
  const waitForPlayback = () => new Promise(resolve => {
    const waiting = diag ? safeDiagBegin(diag, "quota", 0) : -1;
    const done = () => {
      if (diag) safeDiagFinish(diag, waiting, "done");
      clearTimeout(timer);
      for (const event of ['timeupdate', 'play', 'seeking']) video.removeEventListener(event, done);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, QUOTA_RETRY_MS);
    for (const event of ['timeupdate', 'play', 'seeking']) video.addEventListener(event, done, {once:true});
    signal.addEventListener('abort', done, {once:true});
    if (signal.aborted) done();
  });
  const appendForSession = (bytes, kind = "live") => {
    if (copiedH264) return appendCopiedH264(buffer, bytes, signal, signal,
      isActive, poisonCopiedAppend, diag, kind);
    return appendBuffer(buffer, bytes, signal, diag, kind, fail);
  };
  async function appendLiveBytes(bytes) {
    let position = Number(video.currentTime) || 0, motionAt = Date.now();
    while (isActive()) {
      try {
        await serialize(() => appendForSession(bytes));
        return;
      } catch (error) {
        if (error?.name !== 'QuotaExceededError' ||
          !bufferedAt(buffer?.buffered, Number(video.currentTime) || 0, 0.15)) throw error;
        // The browser accepted none of these bytes. Keep this exact chunk and
        // backpressure the existing reader. Retrying after playback advances
        // lets its coded-frame eviction retain the current GOP dependencies.
        // Do not hold the append queue while waiting: cached seeks still need it.
        do {
          const suspended = video.paused || video.seeking;
          await waitForPlayback();
          const next = Number(video.currentTime) || 0;
          if (suspended || video.paused || video.seeking || Math.abs(next - position) >= 0.05) {
            motionAt = Date.now();
            position = next;
          } else if (Date.now() - motionAt >= QUOTA_NO_PROGRESS_MS) throw error;
        } while (isActive() && (video.paused || video.seeking));
      }
    }
    throw Error('MSE closed');
  }
  const close = () => {
    if (signal.aborted) return;
    diag?.retire();
    clearHevcInitDeadline();
    clearHevcFrameProof();
    clearHistoricalWindow();
    windowSerial++;
    windowRequest?.abort();
    releaseRestore?.();
    for (const event of ['timeupdate', 'waiting', 'playing', 'seeked', 'seeking', 'pause'])
      video.removeEventListener(event, checkPlaybackGap);
    controller.abort('remux source replaced');
    try { reader?.cancel('remux source replaced').catch(() => {}); } catch {}
    URL.revokeObjectURL(objectUrl);
  };
  const fail = (error, failureContext) => {
    if (failed || !isActive()) return;
    failed = true;
    diag?.retire();
    clearHevcInitDeadline();
    clearHevcFrameProof();
    clearHistoricalWindow();
    // Fallback is owner checked by the caller. Independently retire this
    // session even if that callback is stale, missing or throws.
    try {
      if (failureContext === undefined) onFailure?.(error);
      else onFailure?.(error, failureContext);
    } finally { close(); }
  };
  const poisonCopiedAppend = error => {
    copiedAppendFault = true;
    // Preserve the existing owner-checked native fallback. Even if the
    // callback changes owner or throws, this old buffer is never reused.
    try { fail(error, {copiedH264AppendFault: true}); } finally { close(); }
  };
  const armHevcFirstFrameProof = () => {
    // The exact bytes and browser MIME claim are not proof of a decoded frame.
    // An abandoned experimental MSE must fall back once to the original
    // native copy even if SourceBuffer accepts init + a few media fragments.
    const next = () => {
      if (!isActive() || failed || hevcFrameVerified) return;
      try {
        hevcFrameId = video.requestVideoFrameCallback((_time, frame) => {
          hevcFrameId = null;
          if (!isActive() || failed) return;
          if (video.src === objectUrl && video.currentSrc === objectUrl &&
            video.readyState >= 2 && Number.isFinite(frame?.mediaTime) &&
            frame.mediaTime >= -0.05 &&
            Math.abs(frame.mediaTime - (Number(video.currentTime) || 0)) <= 1.5) {
            hevcFrameVerified = true;
            clearHevcFrameProof();
            return;
          }
          next();
        });
      } catch { fail(Error('HEVC frame proof unavailable')); }
    };
    hevcFrameTimer = setTimeout(() => {
      hevcFrameTimer = null;
      if (!hevcFrameVerified && isActive())
        fail(Error('Original HEVC MSE did not present a verified frame'));
    }, 15_000);
    next();
  };
  const checkPlaybackGap = (event) => {
    if (!isActive() || failed) { clearGapTimer(); return; }
    // Verified copied-video sessions have no gap to inspect without restore
    // or a parked producer failure. Avoid native media getters on that idle path.
    if ((copiedH264 || originalHevcOriginVerified) && !parkedFailure && !historicalWindow && gapTimer === null) return;
    if (video.paused || video.seeking) { clearGapTimer(); return; }
    const now = Number(video.currentTime) || 0;
    if (parkedFailure) {
      if (!bufferedAt(buffer?.buffered, now, 0.6)) fail(parkedFailure);
      return;
    }
    const historical = historicalWindow;
    if (!historical) return;
    // A restored historical RAP is a finite, verified interval. The live
    // producer might be far ahead, or the only buffered interval may be the
    // restored one. Neither case promises the next decode sample at its end.
    if (now < historical.start - 0.1 || now > historical.end + 0.3) {
      if (historical.entered || event?.type === 'seeked') clearHistoricalWindow();
      return;
    }
    if (!historical.entered) {
      // A restored append alone is not evidence that the new media has played.
      // Gate recovery on an actual playing event (or measurable playback
      // movement) once the browser has data and finished seeking.
      if (Number(video.readyState) < 2) return;
      if (event?.type === 'playing' || event?.type === 'timeupdate' &&
        Number.isFinite(historical.lastTime) && now > historical.lastTime + 0.04) {
        historical.entered = true;
        historical.lastTime = now;
        historical.lastAdvanceAt = Date.now();
      } else {
        historical.lastTime = now;
        return;
      }
    }
    if (now > historical.lastTime + 0.04) {
      historical.lastTime = now;
      historical.lastAdvanceAt = Date.now();
    }
    // Contiguous buffered intervals, even if exposed as separate TimeRanges,
    // are safe to play through. A distant [190,200] cannot extend [30,32].
    let continuousEnd = null;
    try {
      for (let i = 0; i < (buffer?.buffered?.length || 0); i++) {
        const start = buffer.buffered.start(i), end = buffer.buffered.end(i);
        if (continuousEnd === null) {
          if (start <= now + 0.08 && end >= now - 0.08) continuousEnd = end;
        } else if (start <= continuousEnd + 0.08) continuousEnd = Math.max(continuousEnd, end);
        else break;
      }
    } catch {}
    if (continuousEnd !== null && continuousEnd >= historical.end + 0.3) {
      clearHistoricalWindow();
      return;
    }
    // One-way existing native fallback. The bounded poll covers browsers that
    // stop emitting timeupdate/waiting when their last cached GOP runs out.
    const nearGap = historical.end - now <= RESTORED_GAP_APPROACH_SECONDS;
    const stalled = Date.now() - historical.lastAdvanceAt >= RESTORED_STALL_MS;
    if ((nearGap || stalled) && event?.type === 'restored-gap-check') {
      // A known finite cached window is a transport discontinuity, not
      // evidence that the Android original AVC MSE decoder is broken.
      fail(Error('Cached GOP ended before next live GOP'),
        copiedH264 && nearGap ? {cachedH264Gap: true} : undefined);
      return;
    }
    if (gapTimer === null) gapTimer = setTimeout(() => {
      gapTimer = null;
      checkPlaybackGap({type: 'restored-gap-check'});
    }, RESTORED_GAP_CHECK_MS);
  };
  for (const event of ['timeupdate', 'waiting', 'playing', 'seeked', 'seeking', 'pause'])
    video.addEventListener(event, checkPlaybackGap);
  async function waitUntilOpen() {
    if (!isActive()) throw Error('MSE closed');
    if (mediaSource.readyState === 'open') return;
    await new Promise((resolve, reject) => {
      const cleanup = () => {
        mediaSource.removeEventListener('sourceopen', ready);
        signal.removeEventListener('abort', aborted);
      };
      const ready = () => { cleanup(); if (isActive()) resolve(); else reject(Error('MSE closed')); };
      const aborted = () => { cleanup(); reject(Error('MSE closed')); };
      mediaSource.addEventListener('sourceopen', ready, { once: true });
      signal.addEventListener('abort', aborted, { once: true });
      if (!isActive()) aborted();
    });
  }
  async function throttle() {
    while (isActive()) {
      const now = Number(video.currentTime || 0);
      // The last extent measures producer lead for bounded memory. It might
      // be disjoint from a restored old GOP; checkPlaybackGap handles that
      // separate decode discontinuity without endlessly appending far ahead.
      const snapshotLead = copiedH264 || originalHevcOriginVerified;
      const ranges = snapshotLead ? buffer?.buffered : null;
      const ahead = snapshotLead
        ? (ranges?.length ? ranges.end(ranges.length - 1) - now : 0)
        : (buffer?.buffered?.length
          ? buffer.buffered.end(buffer.buffered.length - 1) - now : 0);
      // SourceBuffer.remove() can extend an arbitrary cutoff to the next RAP
      // and erase the GOP still being decoded. Let browser coded-frame
      // eviction enforce its byte quota; appendLiveBytes applies backpressure
      // when no safe space is available yet. Keep producer lead bounded here.
      if (ahead <= MAX_AHEAD_SECONDS) return;
      const waiting = diag ? safeDiagBegin(diag, "throttle", 0) : -1;
      await waitForRemuxThrottleWake(video, buffer, signal, isActive);
      if (diag) safeDiagFinish(diag, waiting, "done");
    }
  }
  async function restoreWindow(absoluteSeconds, baseSeconds) {
    // A distinct GET reads already recorded disk bytes. It never creates a
    // second remux/transcode producer and never alters torrent source state.
    if (!copiedH264 || !isActive() || failed || !buffer || !liveInit || !windowUrl ||
      !TOKEN.test(producerToken) || !Number.isFinite(absoluteSeconds) ||
      !Number.isFinite(baseSeconds) || absoluteSeconds < baseSeconds || restoreBlock) return false;
    clearHistoricalWindow();
    const serial = ++windowSerial;
    let response = null;
    let releaseThisRestore;
    const thisBlock = new Promise(resolve => { releaseThisRestore = resolve; });
    restoreBlock = thisBlock;
    releaseRestore = releaseThisRestore;
    try {
      windowRequest?.abort();
      const restoreRequest = new AbortController();
      windowRequest = restoreRequest;
      const query = new URLSearchParams({
        producer: producerToken, start: absoluteSeconds.toFixed(3),
      });
      const restoreSignal = AbortSignal.any([signal, restoreRequest.signal]);
      const requestSignal = AbortSignal.any([restoreSignal, AbortSignal.timeout(8000)]);
      response = await fetchImpl(`${windowUrl}${windowUrl.includes("?") ? "&" : "?"}${query}`,
        { signal: requestSignal, cache: 'no-store' });
      if (!isActive() || serial !== windowSerial || !response.ok ||
        response.headers.get('X-LVL-Window-Producer') !== producerToken ||
        response.headers.get('X-LVL-Window-Source-Generation') !== producerToken ||
        !/^video\/mp4(?:;|$)/i.test(response.headers.get('Content-Type') || '')) return false;
      const verified = verifiedWarmWindowHeaders(response.headers, absoluteSeconds, baseSeconds, liveInit.length);
      if (!verified || !response.body) return false;
      const {start, end, length} = verified;
      const parts = [], windowReader = response.body.getReader();
      let received = 0;
      try {
        for (;;) {
          const part = await windowReader.read();
          if (part.done) break;
          received += part.value.length;
          if (received > length) return false;
          parts.push(part.value);
        }
      } finally { windowReader.releaseLock(); }
      if (received !== length || !isActive() || serial !== windowSerial) return false;
      const bytes = combine(parts);
      const parsed = initialMp4Bytes(bytes);
      if (!parsed || parsed.init.length !== liveInit.length) return false;
      for (let i = 0; i < liveInit.length; i++) {
        if (parsed.init[i] !== liveInit[i]) return false;
      }
      const complete = createFragmentAssembler();
      const fragments = complete.push(parsed.remainder);
      if (!complete.complete || !fragments.length) return false;
      // Do not splice a cached moof into a live mdat. Wait briefly for the
      // ongoing atom to finish, then the producer parks at that boundary.
      const deadline = Date.now() + 2000;
      while ((!liveTracker?.boundary || liveAppendPending) && isActive() && serial === windowSerial &&
        Date.now() < deadline)
        await new Promise(resolve => setTimeout(resolve, 30));
      if (!liveTracker?.boundary || liveAppendPending || !isActive() || serial !== windowSerial) return false;
      await serialize(async () => {
        if (serial !== windowSerial || !isActive() || restoreSignal.aborted
          || !liveTracker?.boundary || liveAppendPending)
          throw Error('Stale cached window');
        for (const fragment of fragments) {
          if (serial !== windowSerial || !isActive() || restoreSignal.aborted)
            throw Error('Cancelled cached window append');
          // Cancel on THIS exact cached seek, not only full-session close.
          // Reusing one live SourceBuffer must not permit cancelled A fragments
          // to append after a newer B window/seek has claimed the same session.
          if (copiedH264) await appendCopiedH264(buffer, fragment, restoreSignal, signal,
            isActive, poisonCopiedAppend, diag, "restore");
          else await appendBuffer(buffer, fragment, restoreSignal, diag, "restore");
        }
      });
      const restored = isActive() && serial === windowSerial &&
        bufferedAt(buffer.buffered, absoluteSeconds - baseSeconds);
      if (restored) historicalWindow = {
        start: start - baseSeconds, end: end - baseSeconds,
        entered: false, lastTime: NaN, lastAdvanceAt: 0,
      };
      return restored;
    } catch { return false; }
    finally {
      if (response?.body && !response.body.locked)
        void response.body.cancel().catch(() => {});
      releaseThisRestore();
      if (restoreBlock === thisBlock) {
        releaseRestore = null;
        restoreBlock = null;
      }
      if (serial === windowSerial) windowRequest = null;
    }
  }
  async function feed() {
    let response = null;
    let responseBodyRetired = false;
    try {
      // The native video element never requests /transcode; this is the one
      // actual remux producer, with normal HTTP backpressure into FFmpeg.
      if (allowOriginalHevc) {
        // Cover the HTTP handshake as well as MP4 initialization. A stalled
        // fetch that ignores abort must not strand the experimental decoder.
        hevcInitTimer = setTimeout(() => {
          hevcInitTimer = null;
          if (isActive()) fail(Error('Original HEVC MSE init exceeded deadline'));
        }, 12_000);
      }
      response = await fetchImpl(url, {signal, cache:'no-store'});
      if (!isActive()) {
        // An already-resolved fetch can outlive close()/source replacement,
        // even when its signal was aborted. Retire the unread response body
        // rather than leaving the old remux producer/HTTP reader open while a
        // new video (possibly on a different codec) claims the decoder slot.
        // Cancellation belongs ONLY to the obsolete generation.
        responseBodyRetired = true;
        try { void response.body?.cancel('stale remux owner').catch(() => {}); } catch {}
        return;
      }
      // Android's local server can briefly return 503 before admitting FFmpeg.
      // Retry that initial HTTP response once, before reading any MP4 bytes or
      // appending to SourceBuffer. Retire its body first so the two requests
      // never own simultaneous stream producers. Decoder/header failures and
      // every other status retain the existing one-way native fallback.
      if (!response.ok && response.status === 503 &&
        (Boolean(globalThis.LvlAndroid) || /\bLVL-Android\//.test(globalThis.navigator?.userAgent || ''))) {
        responseBodyRetired = true;
        await response.body?.cancel();
        if (!isActive()) return;
        await new Promise(resolve => {
          let timer;
          const done = () => {
            clearTimeout(timer);
            signal.removeEventListener('abort', done);
            resolve();
          };
          timer = setTimeout(done, 200);
          signal.addEventListener('abort', done, {once:true});
          if (signal.aborted) done();
        });
        if (!isActive()) return;
        response = await fetchImpl(url, {signal, cache:'no-store'});
        responseBodyRetired = false;
        if (!isActive()) {
          responseBodyRetired = true;
          try { await response.body?.cancel(); } catch {}
          return;
        }
        // An exhausted retry must also retire its error body before the
        // existing failure handler switches this same owner to native.
        if (!response.ok && response.status === 503) {
          responseBodyRetired = true;
          await response.body?.cancel();
        }
      }
      const isH264Copy = response.headers.get('X-Media-Video-Mode') === 'copy'
        && response.headers.get('X-Media-Video-Source-Codec') === 'h264'
        && response.headers.get('X-Media-Video-Output-Codec') === 'h264'
        && response.headers.get('X-Media-Video-Encoder') === 'copy'
        && /^video\/mp4(?:;|$)/i.test(response.headers.get('Content-Type') || '');
      const isH264Encode = allowEncodedH264 && response.headers.get('X-Media-Video-Mode') === 'h264'
        && response.headers.get('X-Media-Video-Output-Codec') === 'h264'
        && Boolean(response.headers.get('X-Media-Video-Encoder'))
        && response.headers.get('X-Media-Video-Encoder') !== 'copy'
        && /^video\/mp4(?:;|$)/i.test(response.headers.get('Content-Type') || '');
      const isOriginalHevcCopy = allowOriginalHevc
        && response.headers.get('X-Media-Video-Mode') === 'copy'
        && response.headers.get('X-Media-Video-Source-Codec') === 'hevc'
        && response.headers.get('X-Media-Video-Output-Codec') === 'hevc'
        && response.headers.get('X-Media-Video-Encoder') === 'copy'
        && /^video\/mp4(?:;|$)/i.test(response.headers.get('Content-Type') || '');
      if (!response.ok || !response.body ||
        !(allowOriginalHevc ? isOriginalHevcCopy : (allowEncodedH264 ? isH264Encode : isH264Copy)) ||
        response.headers.get('X-Media-Audio-Output-Codec') !== 'aac' ||
        response.headers.has('X-Media-HDR-Source')) throw Error('Unsupported remux output');
      if (isOriginalHevcCopy) {
        // Transcode-start already proved the source-owned preceding keyframe.
        // The actual FFmpeg response must confirm that exact absolute movie
        // timestamp and selected audio, not a different seek/selection.
        // Empty, hexadecimal and negative values must not coerce to an
        // apparently valid zero-origin clock or selected audio track.
        const clockHeader = name => {
          const raw = response.headers.get(name);
          return typeof raw === 'string' && /^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(raw) ? Number(raw) : NaN;
        };
        const reportedStart = clockHeader('X-Media-Start-Seconds');
        const reportedBase = clockHeader('X-Media-Effective-Start-Seconds');
        const audioHeader = response.headers.get('X-Audio-Track-Index');
        const reportedAudio = typeof audioHeader === 'string' && /^(?:0|[1-9]\d*)$/.test(audioHeader) ? Number(audioHeader) : NaN;
        if (!['X-Media-Start-Seconds', 'X-Media-Effective-Start-Seconds',
          'X-Audio-Track-Index'].every(name => response.headers.has(name)) ||
          !Number.isFinite(expectedStartSeconds) || expectedStartSeconds < 0 ||
          !Number.isFinite(expectedEffectiveStartSeconds) || expectedEffectiveStartSeconds < 0 ||
          !Number.isSafeInteger(expectedAudioIndex) || expectedAudioIndex < 0 ||
          !Number.isFinite(reportedStart) || !Number.isFinite(reportedBase) ||
          Math.abs(reportedStart - expectedStartSeconds) > 0.003 ||
          Math.abs(reportedBase - expectedEffectiveStartSeconds) > 0.003 ||
          reportedBase > reportedStart + 0.001 ||
          reportedAudio !== expectedAudioIndex ||
          (expectedStartSeconds > 0 &&
            response.headers.get('X-Media-Video-Keyframe-Seek') !== '1'))
          throw Error('Original HEVC seek/audio/source origin mismatch');
        // A silent/unfinished producer cannot outlive the bounded handshake,
        // init and first SourceBuffer append deadline armed before fetch().
      }
      copiedH264 = isH264Copy && !allowEncodedH264 && !allowOriginalHevc;
      // This is an additional admission for the experimental local seek,
      // not a change to ordinary copied-AVC response compatibility.
      copiedAvcOriginVerified = copiedH264 && verifiedCopiedAvcOrigin(response.headers, {
        start: expectedStartSeconds, base: expectedEffectiveStartSeconds, audio: expectedAudioIndex,
      });
      producerToken = response.headers.get('X-LVL-Remux-Producer') || '';
      reader = response.body.getReader();
      let prefix = new Uint8Array(0), init = null, remainder = null;
      while (!init) {
        const {done, value} = await reader.read();
        if (!isActive()) return;
        if (done) throw Error('No complete MP4 initialization');
        // A single fetch read may contain both a tiny init and megabytes of
        // media. Bound only the actual initialization, not the whole read.
        for (let at = 0; at < value.length && !init;) {
          const take = Math.min(16 * 1024, value.length - at);
          if (prefix.length + take > MAX_INIT_BYTES) throw Error('Oversized MP4 initialization');
          const joined = new Uint8Array(prefix.length + take);
          joined.set(prefix);
          joined.set(value.subarray(at, at + take), prefix.length);
          prefix = joined;
          at += take;
          const parsed = initialMp4Bytes(prefix);
          if (parsed) {
            init = parsed.init;
            remainder = [parsed.remainder, value.subarray(at)];
          }
        }
      }
      const hevcConfig = isOriginalHevcCopy ? originalHevcMimeFromInit(init) : null;
      if (hevcConfig && (hevcConfig.depth !== expectedHevcDepth ||
        !['hvc1', 'hev1'].includes(hevcConfig.sampleEntry)))
        throw Error('Original HEVC sample entry/profile disagrees with source');
      const mime = hevcConfig?.mime || copiedAvcMime(init);
      if (!MediaSource.isTypeSupported(mime))
        throw Error('Browser rejects exact original copied-video codec for MSE');
      await waitUntilOpen();
      if (!isActive()) return;
      buffer = mediaSource.addSourceBuffer(mime);
      buffer.mode = 'segments';
      reportEncoder = observedEncoder(response.headers);
      liveInit = new Uint8Array(init);
      liveTracker = createLiveAtomTracker();
      await serialize(() => appendForSession(init, "init"));
      if (isOriginalHevcCopy) {
        // Publish origin proof only after the exact HEVC headers, hvcC,
        // supported MIME and this producer's initialization append all pass.
        // The separate first-frame proof below is still required before jump.
        originalHevcOriginVerified = true;
        clearHevcInitDeadline();
        armHevcFirstFrameProof();
      }
      const appendLive = async data => {
        for (let at = 0; at < data.length && isActive();) {
          if (restoreBlock && liveTracker.boundary) await restoreBlock;
          if (!isActive()) return;
          const end = Math.min(data.length, at + LIVE_APPEND_CHUNK_BYTES);
          const available = (copiedH264 || originalHevcOriginVerified) && at === 0 && end === data.length
            ? data : data.subarray(at, end);
          const consumed = liveTracker.push(available);
          const part = consumed === available.length ? available : available.subarray(0, consumed);
          liveAppendPending = true;
          try { await appendLiveBytes(part); }
          finally {
            // Quota, abort and decoder errors must release the producer's
            // boundary flag; an abandoned A may not keep a later cached
            // window permanently gated behind a failed live append.
            liveAppendPending = false;
          }
          at += consumed;
          // Network reads need not end at MP4 atom boundaries. Enforce lead
          // inside a coalesced read before starting its next complete fragment.
          if (liveTracker.boundary) await throttle();
        }
      };
      for (const part of remainder) if (part.length) await appendLive(part);
      while (isActive()) {
        if (restoreBlock && liveTracker.boundary) await restoreBlock;
        if (liveTracker.boundary) await throttle();
        if (!isActive()) return;
        const {done, value} = await reader.read();
        if (done) { ended = true; break; }
        if (value.length > MAX_ATOM_BYTES) throw Error('Unbounded remux response');
        await appendLive(value);
      }
      if (ended && !liveTracker.boundary) throw Error('Incomplete final MP4 fragment');
      await operations;
      if (ended && isActive() && mediaSource.readyState === 'open' && !buffer.updating)
        mediaSource.endOfStream();
    } catch (error) {
      if (isActive()) {
        if (video.paused && buffer?.buffered &&
          bufferedAt(buffer.buffered, Number(video.currentTime) || 0, 0.1)) {
          parkedFailure = error;
          // No new producer while intentionally paused with valid frames.
          // Recover only when resumed playback approaches the real end.
        } else fail(error);
      }
    } finally {
      clearHevcInitDeadline();
      try { reader?.releaseLock(); } catch {}
      // A rejected HTTP header or invalid exact hvcC must not leave the
      // unconsumed FFmpeg response holding a producer slot. This also covers
      // a source replacement after a Response was obtained but before read().
      if (!responseBodyRetired && response?.body && !response.body.locked &&
        (!ended || failed || signal.aborted))
        try { void response.body.cancel('retired remux response').catch(() => {}); } catch {}
    }
  }
  void feed();
  return {objectUrl, close, restoreWindow,
    get reportEncoder() { return reportEncoder; },
    async takeAppendDiagnostic() {
      if (!diag) return null;
      const capture = diag.take();
      diag = null;
      // Commit the actual producer already used by this session; never export it.
      const producerCommitment = TOKEN.test(producerToken) ? Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(producerToken))), x => x.toString(16).padStart(2,"0")).join("") : null;
      return {...capture, pageTimeOrigin:performance.timeOrigin, producerCommitment};
    },
    cancelRestore() {
      windowSerial++; windowRequest?.abort(); windowRequest = null;
      releaseRestore?.();
      clearHistoricalWindow();
    },
    cancelCopiedH264RestoreForBufferedSeek() {
      // Direct warm seeks can replace the player's queued restore without
      // going through scheduleTranscodeSeek. Cancel only a still-active copied
      // AVC restore; a successful handoff has already cleared restoreBlock
      // and must preserve its historical GOP gap guard.
      if (!copiedH264 || !restoreBlock) return false;
      windowSerial++; windowRequest?.abort(); windowRequest = null;
      releaseRestore?.();
      clearHistoricalWindow();
      return true;
    },
    get producerToken(){return producerToken;},
    get copiedAvcOriginVerified(){return isActive() && !failed && copiedAvcOriginVerified;},
    get originalHevcPrerollJumpVerified(){
      return allowOriginalHevc && isActive() && !failed && !parkedFailure && !ended
        && originalHevcOriginVerified && hevcFrameVerified;
    },
    // Browser TimeRanges may outlive the underlying HTTP/FFmpeg producer
    // after a very long pause. Expose transport liveness separately from the
    // presence of one cached frame so resuming can make forward progress.
    get needsResumeRefresh(){return failed || Boolean(parkedFailure) || ended;},
    requiresFreshCopySeek(localTime) {
      return copiedH264 && isActive() &&
        Boolean(globalThis.LvlAndroid || /\bLVL-Android\//.test(globalThis.navigator?.userAgent || '')) &&
        bufferedAt(buffer?.buffered, localTime) &&
        !copiedAvcSeekHasContinuation(buffer.buffered, localTime, historicalWindow);
    },
    contains(localTime) {
      return isActive() && Boolean(buffer?.buffered) &&
        bufferedAt(buffer.buffered, localTime);
    },
    get buffered(){ return buffer?.buffered || null; },
    get ended(){return ended;},
  };
}
