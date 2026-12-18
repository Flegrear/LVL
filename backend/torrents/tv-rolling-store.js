import { Readable } from "node:stream";

const MiB = 1024 * 1024;
export const TV_EPHEMERAL_TORRENTS = process.platform === "android" && process.env.LVL_TV_EPHEMERAL_TORRENTS === "1";
export const TV_TORRENT_BUFFER_BYTES = 64 * MiB;
export const TV_TORRENT_MAX_PIECE_BYTES = 16 * MiB;
export const TV_TORRENT_ACTIVE_READERS = 3;
const WAIT_MS = 45_000;
const CHUNK = 64 * 1024;
const stores = new WeakMap();

const error = (message, code) => Object.assign(new Error(message), { code });
export const tvRollingStore = torrent => stores.get(torrent);

export class TvRollingStore {
  constructor(chunkLength, { torrent, length, maxBytes = TV_TORRENT_BUFFER_BYTES,
    maxReaders = TV_TORRENT_ACTIVE_READERS } = {}) {
    this.chunkLength = chunkLength;
    this.torrent = torrent;
    this.length = length;
    this.maxBytes = maxBytes;
    this.maxReaders = maxReaders;
    this.items = new Map();
    this.demands = new Map();
    this.readers = new Set();
    this.bytes = 0;
    this.evicted = 0;
    this.closed = false;
    if (torrent) stores.set(torrent, this);
  }

  prepare() {
    const t = this.torrent;
    if (!Number.isSafeInteger(this.chunkLength) || this.chunkLength <= 0
        || this.chunkLength > TV_TORRENT_MAX_PIECE_BYTES
        || this.chunkLength * (this.maxReaders + 1) > this.maxBytes) {
      throw error("The torrent's pieces are too large for the TV streaming buffer.", "tv_piece_size_unsupported");
    }
    if (!Number.isSafeInteger(this.length) || this.length <= 0 || !Array.isArray(t?.pieces)
        || !Array.isArray(t._reservations) || typeof t.bitfield?.get !== "function"
        || typeof t._markUnverified !== "function" || typeof t._request !== "function"
        || !/this\.bitfield\.set\(index, false\)/.test(String(t._markUnverified))
        || !/self\._reservations\[index\]/.test(String(t._request))) {
      throw error("This torrent engine does not support bounded TV streaming.", "tv_piece_store_unsupported");
    }
    const request = t._request;
    const store = this;
    // BEP6 allowed-fast can request pieces outside WebTorrent's selections.
    // A streaming-only session never lets those unsolicited requests pin data.
    t._request = function (wire, index, hotswap) {
      if (store.closed || !store.demands.has(index)) return false;
      return request.call(this, wire, index, hotswap);
    };
  }

  invalidate(index) {
    const t = this.torrent;
    if (t.destroyed) return;
    t._markUnverified(index);
    t._reservations[index] = [];
  }

  put(index, value, callback = () => {}) {
    const base = index * this.chunkLength;
    const size = Math.min(this.chunkLength, this.length - base);
    if (this.closed || !Number.isSafeInteger(index) || index < 0 || size <= 0
        || !(value instanceof Uint8Array) || value.byteLength !== size || size > this.maxBytes) {
      return queueMicrotask(() => callback(error("Invalid TV torrent piece.", "tv_piece_invalid")));
    }
    const old = this.items.get(index);
    const delta = size - (old?.data.byteLength || 0);
    while (this.bytes + delta > this.maxBytes) {
      const victim = [...this.items].find(([i, item]) => i !== index && !item.pending && !this.demands.has(i));
      if (!victim) return queueMicrotask(() => callback(error("TV torrent buffer is busy.", "tv_buffer_full")));
      const [i, item] = victim;
      // Readers enter via the same pinned store. Invalidate the bitfield before
      // dropping bytes so future seeks request the exact piece again.
      this.invalidate(i);
      this.items.delete(i);
      this.bytes -= item.data.byteLength;
      this.evicted++;
    }
    const item = { data: Buffer.from(value), pending: true };
    this.items.delete(index);
    this.items.set(index, item);
    this.bytes += delta;
    queueMicrotask(() => {
      if (this.closed) return callback(error("TV torrent buffer is closed.", "tv_buffer_closed"));
      item.pending = false;
      callback(null); // WebTorrent publishes the verified bit synchronously here.
    });
  }

  get(index, options, callback) {
    if (typeof options === "function") return this.get(index, {}, options);
    const item = this.items.get(index);
    if (!item || this.closed) {
      const missing = Object.assign(error("Piece is not in the TV buffer.", "tv_piece_missing"), { notFound: true });
      return queueMicrotask(() => callback(missing));
    }
    const offset = options?.offset ?? 0;
    const length = options?.length ?? item.data.byteLength - offset;
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0
        || offset + length > item.data.byteLength)
      return queueMicrotask(() => callback(error("Invalid TV torrent piece range.", "tv_piece_invalid")));
    this.items.delete(index);
    this.items.set(index, item);
    queueMicrotask(() => callback(null, item.data.subarray(offset, offset + length)));
  }

  async piece(index, signal) {
    if (signal.aborted) throw signal.reason;
    if (this.closed || this.torrent.destroyed) throw error("TV torrent is closed.", "tv_buffer_closed");
    if (!this.torrent.bitfield.get(index)) await new Promise((resolve, reject) => {
      const finish = problem => {
        clearTimeout(timer);
        signal.removeEventListener("abort", aborted);
        t.removeListener("verified", verified);
        t.removeListener("close", closed);
        if (problem) reject(problem); else resolve();
      };
      const t = this.torrent;
      const verified = i => { if (i === index) finish(); };
      const aborted = () => finish(signal.reason);
      const closed = () => finish(error("TV torrent is closed.", "tv_buffer_closed"));
      const timer = setTimeout(() => finish(error("The torrent peers did not supply this part in time.", "tv_piece_timeout")), WAIT_MS);
      timer.unref?.();
      signal.addEventListener("abort", aborted, { once: true });
      t.on("verified", verified);
      t.once("close", closed);
      if (signal.aborted) aborted();
      else if (t.destroyed) closed();
      else if (t.bitfield.get(index)) finish();
    });
    if (signal.aborted) throw signal.reason;
    return new Promise((resolve, reject) => this.get(index, (failure, data) => failure ? reject(failure) : resolve(data)));
  }

  pin(index) {
    const t = this.torrent;
    const prior = this.demands.get(index) || 0;
    this.demands.set(index, prior + 1);
    if (!prior && !t.bitfield.get(index)) t.select(index, index, 10);
    return () => {
      const next = (this.demands.get(index) || 1) - 1;
      if (next) { this.demands.set(index, next); return; }
      this.demands.delete(index);
      if (this.closed || t.destroyed) return;
      t.deselect(index, index, 10);
      if (t.bitfield.get(index)) return;
      // Partial pieces after a cancelled seek must not accumulate outside
      // the retained-piece budget. An already-completed hash can still commit.
      for (const wire of t.wires || []) for (const request of [...(wire.requests || [])]) {
        if (request.piece === index) wire.cancel(index, request.offset, request.length);
      }
      this.invalidate(index);
    };
  }

  open(file, { start = 0, end = file.length - 1 } = {}) {
    if (this.closed || this.readers.size >= this.maxReaders)
      throw error("Too many active TV torrent readers.", "tv_readers_busy");
    const abort = new AbortController();
    this.readers.add(abort);
    const store = this;
    async function* read() {
      let cursor = Number(file.offset) + start;
      const finish = Number(file.offset) + end + 1;
      try {
        while (cursor < finish) {
          if (abort.signal.aborted) throw abort.signal.reason;
          const index = Math.floor(cursor / store.chunkLength);
          const release = store.pin(index);
          try {
            const data = await store.piece(index, abort.signal);
            const base = index * store.chunkLength;
            const next = Math.min(finish, base + data.byteLength);
            if (next <= cursor) throw error("TV torrent range is truncated.", "tv_piece_invalid");
            while (cursor < next) {
              if (abort.signal.aborted) throw abort.signal.reason;
              const stop = Math.min(next, cursor + CHUNK);
              yield data.subarray(cursor - base, stop - base);
              cursor = stop;
            }
          } finally { release(); }
        }
      } finally { store.readers.delete(abort); }
    }
    const stream = Readable.from(read(), { objectMode: false, highWaterMark: CHUNK });
    const destroy = stream.destroy.bind(stream);
    stream.destroy = failure => {
      abort.abort(failure || error("TV torrent reader closed.", "tv_reader_closed"));
      return destroy(failure);
    };
    stream.once("close", () => this.readers.delete(abort)); // includes destroy before first read
    return stream;
  }

  close(callback = () => {}) {
    if (!this.closed) {
      this.closed = true;
      for (const reader of this.readers) reader.abort(error("TV torrent buffer is closed.", "tv_buffer_closed"));
      this.items.clear();
      this.demands.clear();
      this.readers.clear();
      this.bytes = 0;
      stores.delete(this.torrent);
    }
    queueMicrotask(() => callback(null));
  }

  destroy(callback) { this.close(callback); }
}
