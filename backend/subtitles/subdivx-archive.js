// Subdivx may return RAR as well as ZIP or plain text. Keep RAR's WASM decoder
// off the playback/server thread and never extract provider filenames to disk.
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";

const MAX_ARCHIVE = 12 * 1024 * 1024;
const MAX_FILE = 2 * 1024 * 1024;
const MAX_ENTRIES = 256;
const MAX_FILES = 20;
const MAX_WASM_MEMORY = 96 * 1024 * 1024;
const SUPPORTED = /\.(?:srt|vtt|ass|ssa)$/i;

export function subdivxArchiveKind(data) {
  if (data[0] === 0x50 && data[1] === 0x4b && ((data[2] === 3 && data[3] === 4) || (data[2] === 5 && data[3] === 6))) return "zip";
  if (data[0] === 0x52 && data[1] === 0x61 && data[2] === 0x72 && data[3] === 0x21 && data[4] === 0x1a && data[5] === 0x07 &&
      ((data[6] === 0) || (data[6] === 1 && data[7] === 0))) return "rar";
  return "text";
}

// Spanish releases commonly use Windows-1252 instead of UTF-8. Only accept
// plausible timed subtitle text, rather than HTML/JSON/error bodies or binaries.
export function decodeSubdivxSubtitle(data) {
  if (!data.length || data.length > MAX_FILE) return null;
  let text;
  if (data[0] === 0xff && data[1] === 0xfe) text = new TextDecoder("utf-16le").decode(data);
  else if (data[0] === 0xfe && data[1] === 0xff) text = new TextDecoder("utf-16be").decode(data);
  else {
    try { text = new TextDecoder("utf-8", { fatal: true }).decode(data); }
    catch {
      // ISO-8859-1 fallback is available even on Android's small-ICU Node.
      try { text = new TextDecoder("windows-1252").decode(data); }
      catch { text = Buffer.from(data).toString("latin1"); }
    }
  }
  if (/\0|^\s*(?:<!doctype|<html|\{)/i.test(text)) return null;
  let extension;
  if (/^\s*WEBVTT(?:\s|$)/i.test(text) && /-->/m.test(text)) extension = "vtt";
  else if (/^\s*\[Script Info\]/im.test(text) && /^Dialogue\s*:/im.test(text)) extension = "ass";
  else if (/^\s*\d{1,3}:\d{2}:\d{2}[,.]\d{3}\s+-->\s+\d{1,3}:\d{2}:\d{2}[,.]\d{3}/m.test(text)) extension = "srt";
  else return null;
  return { extension, bytes: Buffer.from(text, "utf8") };
}

let activeRar = false;
export async function extractSubdivxRar(data) {
  if (!isMainThread || activeRar || data.length > MAX_ARCHIVE || subdivxArchiveKind(data) !== "rar") throw new Error("RAR extractor unavailable or invalid input");
  activeRar = true;
  try {
    return await new Promise((resolve, reject) => {
      const worker = new Worker(new URL(import.meta.url), {
        workerData: Uint8Array.from(data), execArgv: [],
        resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 },
      });
      let settled = false;
      const finish = (error, files) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        void worker.terminate().then(() => error ? reject(error) : resolve(files), reject);
      };
      const timer = setTimeout(() => finish(new Error("RAR extraction timed out")), 6000);
      worker.once("message", result => result?.ok ? finish(null, result.files) : finish(new Error("Invalid or unsafe RAR archive")));
      worker.once("error", () => finish(new Error("RAR extraction failed")));
      worker.once("exit", () => finish(new Error("RAR worker exited")));
    });
  } finally { activeRar = false; }
}

async function unpackRar(data) {
  if (data.length > MAX_ARCHIVE || subdivxArchiveKind(data) !== "rar") throw new Error("Invalid RAR input");
  // The pinned Emscripten decoder requests WASM heap growth through this
  // method. Restrict it in the disposable worker, independently of JS limits.
  const grow = WebAssembly.Memory.prototype.grow;
  WebAssembly.Memory.prototype.grow = function (pages) {
    if (!Number.isInteger(pages) || pages < 0 || this.buffer.byteLength + pages * 65536 > MAX_WASM_MEMORY) throw new RangeError("RAR heap limit");
    return grow.call(this, pages);
  };
  const { createExtractorFromData } = await import("node-unrar-js");
  const extractor = await createExtractorFromData({ data: Uint8Array.from(data).buffer });
  const { arcHeader, fileHeaders } = extractor.getFileList();
  if (arcHeader.flags.volume || arcHeader.flags.headerEncrypted) throw new Error("Unsupported RAR archive");
  const selected = new Map(), names = new Set();
  let count = 0, total = 0;
  for (const entry of fileHeaders) {
    const index = count++;
    if (count > MAX_ENTRIES || !Number.isSafeInteger(entry.unpSize) || entry.unpSize < 0 ||
        entry.unpSize > MAX_FILE || (total += entry.unpSize) > MAX_ARCHIVE || entry.flags.encrypted) throw new Error("RAR entry limit");
    if (entry.flags.directory || !SUPPORTED.test(entry.name)) continue;
    if (names.has(entry.name) || entry.name.length > 255 || /[\0-\x1f]/.test(entry.name)) throw new Error("Ambiguous RAR filename");
    names.add(entry.name);
    if (selected.size < MAX_FILES) selected.set(entry.name, { index, bytes: entry.unpSize });
  }
  if (!selected.size) return [];
  // node-unrar-js 2.0.2 exposes its in-memory writer as an instance method.
  // Enforce actual writes, not just sizes from untrusted archive headers.
  const write = extractor.write.bind(extractor);
  const create = extractor.create.bind(extractor);
  const written = new Map();
  let actual = 0;
  extractor.create = name => {
    if (!selected.has(name)) throw new Error("Unexpected RAR output");
    const fd = create(name);
    written.set(fd, { bytes: 0, limit: selected.get(name).bytes });
    return fd;
  };
  extractor.write = (fd, offset, size) => {
    const file = written.get(fd);
    if (!file || !Number.isSafeInteger(size) || size < 0 || (file.bytes += size) > file.limit || (actual += size) > MAX_ARCHIVE) throw new Error("RAR output limit");
    return write(fd, offset, size);
  };
  const results = [];
  for (const file of extractor.extract({ files: [...selected.keys()] }).files) {
    const expected = selected.get(file.fileHeader.name);
    if (!expected || file.extraction?.length !== expected.bytes) throw new Error("RAR output size mismatch");
    results.push({ name: file.fileHeader.name, index: expected.index, data: file.extraction });
  }
  if (results.length !== selected.size) throw new Error("Incomplete RAR extraction");
  return results;
}

if (!isMainThread && parentPort && workerData instanceof Uint8Array) {
  try { parentPort.postMessage({ ok: true, files: await unpackRar(workerData) }); }
  catch { parentPort.postMessage({ ok: false }); }
}
