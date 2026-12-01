import { verifyTorrentFileByteRange } from "./verified-torrent-range.js";

const MAX_HEADER_BYTES = 4096;
const MAX_HEADER_PIECES = 16;
const MAX_HEADER_READS = 4;
const HEADER_TIMEOUT_MS = 1500;
let activeReads = 0;

// A finite EBML element inside an explicitly bounded byte region. Do not
// scan arbitrary payloads for the DocType string or accept unknown sizes.
function element(bytes, start, limit) {
  if (start >= limit) return null;
  let width = 1, mask = 0x80;
  while (width <= 4 && !(bytes[start] & mask)) { width++; mask >>= 1; }
  if (width > 4 || start + width >= limit) return null;
  let id = 0;
  for (let i = start; i < start + width; i++) id = id * 256 + bytes[i];
  const sizeAt = start + width;
  width = 1; mask = 0x80;
  while (width <= 8 && !(bytes[sizeAt] & mask)) { width++; mask >>= 1; }
  if (width > 8 || sizeAt + width > limit) return null;
  let size = BigInt(bytes[sizeAt] & (mask - 1));
  for (let i = 1; i < width; i++) size = size * 256n + BigInt(bytes[sizeAt + i]);
  const data = sizeAt + width;
  if (size === (1n << BigInt(7 * width)) - 1n || size > BigInt(limit - data)) return null;
  return { id, data, end: data + Number(size) };
}

// Only the EBML identifier and size VINT are needed to calculate the exact
// required header extent. Never require unrelated following torrent pieces.
function headerExtent(prefix) {
  if (prefix.length < 12 || prefix[0] !== 0x1a || prefix[1] !== 0x45
    || prefix[2] !== 0xdf || prefix[3] !== 0xa3) return null;
  let width = 1, mask = 0x80;
  while (width <= 8 && !(prefix[4] & mask)) { width++; mask >>= 1; }
  if (width > 8) return null;
  let size = BigInt(prefix[4] & (mask - 1));
  for (let i = 1; i < width; i++) size = size * 256n + BigInt(prefix[4 + i]);
  if (size === (1n << BigInt(7 * width)) - 1n || size > BigInt(MAX_HEADER_BYTES - 8 - width)) return null;
  return 8 + width + Number(size); // EBML ID, size, payload and Segment ID
}

export function webmDocTypeHeaderLength(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length > MAX_HEADER_BYTES) return null;
  const header = element(bytes, 0, bytes.length);
  if (header?.id !== 0x1a45dfa3 || header.end + 4 > bytes.length) return null;
  let found = false;
  for (let at = header.data; at < header.end;) {
    const child = element(bytes, at, header.end);
    if (!child || child.end <= at) return null;
    if (child.id === 0x4282) {
      if (found || child.end - child.data !== 4
        || bytes[child.data] !== 0x77 || bytes[child.data + 1] !== 0x65
        || bytes[child.data + 2] !== 0x62 || bytes[child.data + 3] !== 0x6d) return null;
      found = true;
    }
    at = child.end;
  }
  const end = header.end;
  // The EBML header must be followed by the actual top-level Segment ID.
  return found && bytes[end] === 0x18 && bytes[end + 1] === 0x53
    && bytes[end + 2] === 0x80 && bytes[end + 3] === 0x67 ? end + 4 : null;
}

// WebTorrent's pinned FileIterator uses this same local store.get contract
// after a verified bitfield check. Unlike FileIterator, this calls no select,
// critical, file stream or other peer-demand API. A timed-out physical read
// retains its slot until its callback actually arrives.
function readSlice(store, piece, offset, length, deadline, physicalDone = null) {
  const remaining = physicalDone === null ? deadline - Date.now() : deadline;
  if (activeReads >= MAX_HEADER_READS || remaining <= 0) { physicalDone?.(); return Promise.resolve(null); }
  activeReads++;
  return new Promise(resolve => {
    let returned = false, expired = false;
    const timer = setTimeout(() => { expired = true; resolve(null); }, remaining);
    if (physicalDone === null) timer.unref?.();
    const finish = (error, bytes) => {
      if (returned) return;
      returned = true;
      activeReads--;
      clearTimeout(timer);
      physicalDone?.();
      if (!expired) resolve(!error && bytes instanceof Uint8Array && bytes.length === length
        ? Uint8Array.from(bytes) : null);
    };
    try { store.get(piece, { offset, length }, finish); }
    catch (error) { finish(error); }
  });
}

// Same existing physical slot pool. HEVC caller owns range/lease/generation
// before and after this bounded slice; this helper grants no media authority.
export function readVerifiedHevcHeaderSlice(store,piece,offset,length,remaining,physicalDone) {
  if (typeof physicalDone !== "function") throw new TypeError("Missing physical close callback");
  if (!Number.isSafeInteger(piece)||piece<0||!Number.isSafeInteger(offset)||offset<0
      ||!Number.isSafeInteger(length)||length<1||length>MAX_HEADER_BYTES
      ||!Number.isFinite(remaining)||remaining<=0||remaining>HEADER_TIMEOUT_MS) {
    physicalDone(); return Promise.resolve(null);
  }
  return readSlice(store,piece,offset,length,remaining,physicalDone);
}

// Proof is a bounded, file-relative header read from the exact live store.
// It establishes DocType only, never decoded media or encoded parity.
export async function readVerifiedWebmHeader(torrent, fileIndex, ownerCurrent) {
  try {
    const file = torrent?.files?.[fileIndex], store = torrent?.store, bitfield = torrent?.bitfield;
    const offset = file?.offset, length = file?.length, pieceLength = torrent?.pieceLength;
    if (!file || typeof store?.get !== "function" || !Number.isSafeInteger(offset) || offset < 0
      || !Number.isSafeInteger(length) || length < 12 || !Number.isSafeInteger(pieceLength) || pieceLength <= 0
      || !Number.isSafeInteger(offset + length)) return null;
    const first = Math.floor(offset / pieceLength);
    const sourceCurrent = () => ownerCurrent() && !torrent.destroyed && torrent.files?.[fileIndex] === file
      && torrent.store === store && torrent.bitfield === bitfield && torrent.pieceLength === pieceLength
      && file.offset === offset && file.length === length;
    const rangeCurrent = end => {
      if (!sourceCurrent()) return false;
      const finalPiece = Math.floor((offset + end - 1) / pieceLength);
      if (finalPiece - first + 1 > MAX_HEADER_PIECES) return false;
      for (let i = first; i <= finalPiece; i++) {
        const present = bitfield.get(i);
        if (present !== true && present !== 1) return false;
      }
      return sourceCurrent();
    };
    const deadline = Date.now() + HEADER_TIMEOUT_MS;
    const readRange = async (bytes, start, end) => {
      if (!rangeCurrent(end) || !verifyTorrentFileByteRange(torrent,fileIndex,{start,end:end-1}).verified) return false;
      for (let copied = start; copied < end;) {
        if (!rangeCurrent(end)) return false;
        const absolute = offset + copied, piece = Math.floor(absolute / pieceLength), within = absolute % pieceLength;
        const size = Math.min(end - copied, pieceLength - within);
        const part = await readSlice(store, piece, within, size, deadline);
        if (!part || !rangeCurrent(end)) return false;
        bytes.set(part, copied); copied += size;
      }
      return true;
    };
    const prefix = new Uint8Array(12);
    if (!await readRange(prefix,0,prefix.length)) return null;
    const count = headerExtent(prefix);
    if (!count || count < prefix.length || count > length) return null;
    const bytes = new Uint8Array(count);
    bytes.set(prefix);
    if (count > prefix.length && !await readRange(bytes,prefix.length,count)) return null;
    const headerLength = webmDocTypeHeaderLength(bytes);
    if (!headerLength || !rangeCurrent(headerLength)) return null;
    return Object.freeze({ current() {
      try { return rangeCurrent(headerLength); } catch { return false; }
    } });
  } catch { return null; }
}
