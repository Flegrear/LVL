/**
 * Letterboxd has no open API, so two ways in:
 * - the public profile feed (letterboxd.com/<user>/rss/): your latest diary entries, with the
 *   star rating, watched date and TMDB id; read again on every sync, so history builds up
 * - the account export (Settings › Data › Export your data): a .zip (or its ratings.csv,
 *   watched.csv or diary.csv) with your whole history, matched to TMDB by title and year
 * Stars (0.5–5) become 1–10: 4.5 stars is 9.00.
 */
import AdmZip from "adm-zip";
import { createHash } from "node:crypto";
import { crc32, inflateRawSync } from "node:zlib";
import { readBoundedResponse } from "../app/http-helpers.js";
import { discardResponseBody } from "../comics/response-body.js";

export const LETTERBOXD_LIMITS = Object.freeze({
  compressedBytes: 40 * 1024 * 1024,
  expandedBytes: 24 * 1024 * 1024,
  feedBytes: 2 * 1024 * 1024,
  rows: 100_000,
  columns: 64,
  cells: 1_000_000,
  fieldChars: 64 * 1024,
  archiveEntries: 4096,
  feedItems: 5000,
});
const tooLarge = (what) => Object.assign(new Error(`Letterboxd ${what} exceeds the import limit`), { statusCode: 413 });

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", "#39": "'" };
const decode = (value) => String(value || "")
  .replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/, "$1")
  .replace(/&(#\d+|#x[a-f0-9]+|[a-z]+);/gi, (match, entity) => {
    if (Object.hasOwn(ENTITIES, entity)) return ENTITIES[entity];
    if (entity.startsWith("#")) {
      const code = /^#x/i.test(entity) ? Number.parseInt(entity.slice(2), 16) : Number(entity.slice(1));
      if (Number.isInteger(code) && (code === 9 || code === 10 || code === 13 ||
          (code >= 32 && code <= 0xd7ff) || (code >= 0xe000 && code <= 0xfffd) ||
          (code >= 0x10000 && code <= 0x10ffff))) return String.fromCodePoint(code);
      return "\uFFFD";
    }
    return match;
  })
  .trim();

const tag = (block, name) => {
  const match = block.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`));
  return match ? decode(match[1]) : "";
};

/** 0.5–5 stars as 1–10 with two decimals; no rating → null. */
export function starsToScore(value) {
  const stars = Number(value);
  return Number.isFinite(stars) && stars > 0 ? Math.round(Math.min(10, Math.max(1, stars * 2)) * 100) / 100 : null;
}


/** Diary entries from the profile feed (lists and other posts are skipped). */
export function parseLetterboxdRss(xml, { limits = LETTERBOXD_LIMITS } = {}) {
  if (Buffer.byteLength(String(xml || ""), "utf8") > limits.feedBytes) throw tooLarge("feed");
  const entries = [];
  const items = String(xml || "").split("<item>").slice(1);
  if (items.length > limits.feedItems) throw tooLarge("feed items");
  for (const [index, block] of items.entries()) {
    const title = tag(block, "letterboxd:filmTitle");
    if (!title) continue;
    const tmdbId = tag(block, "tmdb:movieId");
    const verifiedId = /^\d+$/.test(tmdbId) && Number(tmdbId) > 0 ? `tmdb:movie:${tmdbId}` : null;
    const uri = tag(block, "link");
    const urlKey = filmUriKey(uri);
    const diaryFilmSlug = urlKey?.match(/^uri:letterboxd\.com\/[^/]+\/film\/([^/]+)/)?.[1];
    const watched = tag(block, "letterboxd:watchedDate");
    const ratedAt = /^\d{4}-\d{2}-\d{2}$/.test(watched) ? Date.parse(`${watched}T12:00:00Z`) : null;
    const year = Number(tag(block, "letterboxd:filmYear")) || null;
    entries.push({
      key: verifiedId || (diaryFilmSlug ? `letterboxd:film:${diaryFilmSlug}` : urlKey)
        || `provisional:rss:${filmKey(title, year)}:entry:${index}`,
      itemId: verifiedId,
      title,
      kind: "movie",
      year,
      score: starsToScore(tag(block, "letterboxd:memberRating")),
      status: "WATCHED",
      ratedAt,
      updatedAt: ratedAt || Date.now(),
      provenance: { channel: "rss", uri, history: [{ channel: "rss", watchedDate: watched || null, score: starsToScore(tag(block, "letterboxd:memberRating")) }] },
    });
  }
  return keepLatest(entries);
}

// The same film more than once (rewatches, feed plus export): an entry with a rating wins,
// then the newest one.
function keepLatest(entries) {
  const channelPriority = { "watched.csv": 0, "diary.csv": 1, csv: 1, "ratings.csv": 2, rss: 3 };
  const better = (entry, current) => {
    const rated = Number.isFinite(entry.score);
    if (rated !== Number.isFinite(current.score)) return rated;
    if ((entry.ratedAt || 0) !== (current.ratedAt || 0)) return (entry.ratedAt || 0) > (current.ratedAt || 0);
    // When watched dates are missing or identical, explicit export-section
    // precedence resolves same-URI rows deterministically, without wall-clock
    // time or the incidental order returned by a provider.
    return (channelPriority[entry.provenance?.channel] || 0) >= (channelPriority[current.provenance?.channel] || 0);
  };
  const byKey = new Map();
  for (const entry of entries) {
    const current = byKey.get(entry.key);
    if (!current) {
      byKey.set(entry.key, { ...entry, provenance: { ...entry.provenance, history: [...(entry.provenance?.history || [])] } });
      continue;
    }
    const selected = better(entry, current) ? entry : current;
    // Keep one owned accumulator per film. Repeated rewatches must not copy
    // the entire preceding history for every row.
    const history = current.provenance.history;
    for (const event of entry.provenance?.history || []) history.push(event);
    byKey.set(entry.key, { ...selected, provenance: { ...selected.provenance, history },
      itemId: selected.itemId || current.itemId || entry.itemId || null });
  }
  return [...byKey.values()];
}

/** Provisional Unicode-aware name/year identity; not proof that two films are the same. */
export function filmKey(title, year) {
  const name = String(title || "").toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "");
  return `film:${name}:${Number(year) || ""}`;
}

const filmUriKey = (uri) => {
  try {
    const parsed = new URL(String(uri || ""));
    if (parsed.protocol !== "https:" || !["letterboxd.com", "www.letterboxd.com", "boxd.it", "www.boxd.it"].includes(parsed.hostname.toLowerCase())) return null;
    const path = parsed.pathname.replace(/\/+$/, "").toLowerCase();
    return path && path !== "/" ? `uri:${parsed.hostname.replace(/^www\./, "")}${path}` : null;
  } catch { return null; }
};

export async function fetchLetterboxdFeed(username, { fetchImpl = globalThis.fetch, timeoutMs = 15_000,
  limits = LETTERBOXD_LIMITS } = {}) {
  const supplied = String(username || "").trim();
  let name = supplied;
  if (/^https?:\/\//i.test(supplied)) {
    let url;
    try { url = new URL(supplied); } catch { /* rejected by username validation below */ }
    if (url && ["letterboxd.com", "www.letterboxd.com"].includes(url.hostname.toLowerCase())
        && /^\/[A-Za-z0-9_]{2,40}\/?$/.test(url.pathname)) name = url.pathname.split("/")[1];
  } else {
    name = supplied.replace(/^@/, "");
  }
  if (!/^[A-Za-z0-9_]{2,40}$/.test(name)) throw Object.assign(new Error("Enter your Letterboxd user name"), { statusCode: 400 });
  const response = await fetchImpl(`https://letterboxd.com/${encodeURIComponent(name)}/rss/`, {
    headers: { Accept: "application/rss+xml, application/xml;q=0.9", "User-Agent": "Mozilla/5.0 (LVL)" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    await discardResponseBody(response);
    if (response.status === 404) throw Object.assign(new Error("That Letterboxd user wasn't found."), { statusCode: 404 });
    throw Object.assign(new Error(`Letterboxd answered HTTP ${response.status}`), { statusCode: 502 });
  }
  const xml = (await readBoundedResponse(response, limits.feedBytes)).toString("utf8");
  if (!/<rss\b/i.test(xml) || !/<channel\b/i.test(xml))
    throw Object.assign(new Error("Letterboxd did not return a public RSS feed. Try again later or import your account export."), { statusCode: 502 });
  const entries = parseLetterboxdRss(xml, { limits });
  if (!entries.length)
    throw Object.assign(new Error("No recent films appeared in this public Letterboxd feed. For all your ratings, import your Letterboxd export (.zip)."), { statusCode: 422 });
  return { username: name, entries };
}

/** RFC 4180 CSV (quoted fields, doubled quotes, line breaks inside quotes). */
export function parseCsv(textValue, { limits = LETTERBOXD_LIMITS, budget = { rows: limits.rows, cells: limits.cells } } = {}) {
  const rows = [];
  let names = null;
  let row = [];
  let field = "";
  let quoted = false;
  const input = String(textValue || "").replace(/^\uFEFF/, "");
  if (Buffer.byteLength(input, "utf8") > limits.expandedBytes) throw tooLarge("CSV bytes");
  const pushField = () => {
    if (row.length >= limits.columns) throw tooLarge("CSV columns");
    if (budget.cells <= 0) throw tooLarge("CSV cells");
    budget.cells--;
    row.push(field);
    field = "";
  };
  const pushRow = () => {
    pushField();
    // Count blank rows and headers too, before retaining them.
    if (budget.rows <= 0) throw tooLarge("CSV rows");
    budget.rows--;
    if (row.some(cell => cell.trim())) {
      if (!names) names = row.map(name => name.trim().toLowerCase());
      else {
        // Missing CSV cells still materialize properties in the output.
        budget.cells -= Math.max(0, names.length - row.length);
        if (budget.cells < 0) throw tooLarge("CSV cells");
        rows.push(Object.fromEntries(names.map((name, index) => [name, (row[index] || "").trim()])));
      }
    }
    row = [];
  };
  for (let index = 0; index < input.length; index += 1) {
    const char = input[index];
    if (quoted) {
      if (char === '"' && input[index + 1] === '"') { field += '"'; index += 1; }
      else if (char === '"') quoted = false;
      else field += char;
    } else if (char === '"') quoted = true;
    else if (char === ",") pushField();
    else if (char === "\n" || char === "\r") {
      if (char === "\r" && input[index + 1] === "\n") index += 1;
      pushRow();
    } else field += char;
    if (field.length > limits.fieldChars) throw tooLarge("CSV field");
  }
  if (field || row.length) pushRow();
  return rows;
}

/** Entries from ratings.csv, diary.csv or watched.csv rows (Name, Year, Rating, Date or Watched Date, Letterboxd URI). */
export function letterboxdCsvEntries(rows = [], { channel = "csv" } = {}) {
  const batchId = createHash("sha256").update(JSON.stringify(rows)).digest("hex").slice(0, 16);
  return keepLatest(rows.filter((row) => row.name).map((row, index) => {
    const day = row["watched date"] || row.date || "";
    const ratedAt = /^\d{4}-\d{2}-\d{2}$/.test(day) ? Date.parse(`${day}T12:00:00Z`) : null;
    const year = Number(row.year) || null;
    const uri = row["letterboxd uri"] || "";
    const score = starsToScore(row.rating);
    return { key: filmUriKey(uri) || `provisional:${channel}:${batchId}:${filmKey(row.name, year)}:row:${index}`, itemId: null,
      title: row.name, kind: "movie", year, score, status: "WATCHED", ratedAt, updatedAt: ratedAt || Date.now(),
      provenance: { channel, uri, history: [{ channel, watchedDate: day || null, score }] } };
  }));
}

/** The export: a .zip (ratings, diary and watched are combined) or one of its CSV files. */
export function readLetterboxdExport(buffer, { limits = LETTERBOXD_LIMITS } = {}) {
  if (buffer.length > limits.compressedBytes) throw tooLarge("upload");
  const budget = { rows: limits.rows, cells: limits.cells };
  const isZip = buffer[0] === 0x50 && buffer[1] === 0x4b;
  if (!isZip) {
    if (buffer.length > limits.expandedBytes) throw tooLarge("CSV bytes");
    return letterboxdCsvEntries(parseCsv(buffer.toString("utf8"), { limits, budget }));
  }
  const zip = new AdmZip(buffer);
  if (zip.getEntryCount() > limits.archiveEntries) throw tooLarge("archive entries");
  const archiveEntries = zip.getEntries();
  if (archiveEntries.length > limits.archiveEntries) throw tooLarge("archive entries");
  let remaining = limits.expandedBytes;
  const read = (name) => {
    const entry = archiveEntries.find((candidate) => !candidate.isDirectory && candidate.entryName.toLowerCase().replace(/^.*\//, "") === name);
    if (!entry) return [];
    const { size, method, encrypted, crc } = entry.header;
    if (!Number.isSafeInteger(size) || size < 0 || size > remaining) throw tooLarge("expanded archive bytes");
    if (encrypted || (method !== 0 && method !== 8)) throw new Error("Unsupported Letterboxd ZIP entry");
    const compressed = entry.getCompressedData();
    let data;
    try {
      // The actual decoded output is capped even if the central size is false.
      data = method === 0 ? compressed : inflateRawSync(compressed, { maxOutputLength: Math.max(1, Math.min(size, remaining)) });
    } catch (error) {
      if (error.code === "ERR_BUFFER_TOO_LARGE") throw tooLarge("expanded archive bytes");
      throw error;
    }
    if (data.length > remaining) throw tooLarge("expanded archive bytes");
    if (data.length !== size || crc32(data) !== (crc >>> 0)) throw new Error("Invalid Letterboxd ZIP entry size or checksum");
    remaining -= data.length;
    return parseCsv(data.toString("utf8"), { limits, budget });
  };
  // Watched first, then diary and ratings, so a rating wins over a plain "watched".
  return keepLatest([...letterboxdCsvEntries(read("watched.csv"), { channel: "watched.csv" }),
    ...letterboxdCsvEntries(read("diary.csv"), { channel: "diary.csv" }),
    ...letterboxdCsvEntries(read("ratings.csv"), { channel: "ratings.csv" })]);
}
