// Tracking: volume ratings (overall = mean of rated
// volumes, or a manual override), AniList manga list import, and new chapters
// for titles being read. AniList writes happen in the browser with the user's token.
import { normalizeComic } from "./anilist-manga.js";
import { COMIC_STATUSES } from "./comics-store.js";
import { mangadexLanguages } from "./remote-reading.js";

const SCORE = (value) => (value === null ? null : Number.isFinite(Number(value)) && Number(value) >= 1 && Number(value) <= 10 ? Math.round(Number(value) * 100) / 100 : undefined);

export function createTracking({ db, now = Date.now } = {}) {
  db.exec("CREATE TABLE IF NOT EXISTS comic_ratings (work_id TEXT NOT NULL, volume TEXT NOT NULL, score REAL NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (work_id, volume))");
  const read = db.prepare("SELECT volume, score FROM comic_ratings WHERE work_id = ?");
  const write = db.prepare("INSERT INTO comic_ratings (work_id, volume, score, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(work_id, volume) DO UPDATE SET score = excluded.score, updated_at = excluded.updated_at");
  const clear = db.prepare("DELETE FROM comic_ratings WHERE work_id = ? AND volume = ?");
  function ratings(workId) {
    const volumes = {};
    let override = null;
    for (const row of read.all(String(workId))) {
      if (row.volume === "") override = row.score;
      else volumes[row.volume] = row.score;
    }
    const values = Object.values(volumes);
    const average = values.length ? Math.round((values.reduce((sum, value) => sum + value, 0) / values.length) * 100) / 100 : null;
    return { volumes, override, average, overall: override ?? average };
  }
  return {
    ratings,
    // volume "" sets the overall override; score null removes the rating.
    rate(workId, volume, score) {
      const key = volume === "" ? "" : String(volume ?? "");
      if (key !== "" && !/^\d{1,5}(?:\.\d{1,2})?$/.test(key)) throw new Error("Invalid volume");
      const value = SCORE(score);
      if (value === undefined) throw new Error("Scores go from 1 to 10");
      if (value === null) clear.run(String(workId), key);
      else write.run(String(workId), key, value, now());
      return ratings(workId);
    },
  };
}

// AniList list entries (MediaListCollection, type MANGA) → Library entries.
export function importEntries(lists) {
  const out = [];
  for (const list of lists || []) {
    for (const item of list?.entries || []) {
      const comic = normalizeComic({ ...item.media, description: "" });
      if (!comic || !["MANGA", "ONE_SHOT"].includes(item.media?.format)) continue;
      const status = COMIC_STATUSES.includes(item.status) ? item.status : "PLANNING";
      out.push({ anilistId: comic.anilistId, status, progress: Number(item.progress) || 0, progressVolumes: Number(item.progressVolumes) || 0, comic });
    }
  }
  return out.slice(0, 3000);
}

// Newest chapters on MangaDex for titles being read, beyond what was finished.
export async function newChapters({ entries, unitsFor, readSummary, fetchLatest, languages }) {
  const out = [];
  for (const entry of entries.filter((item) => ["CURRENT", "REPEATING"].includes(item.status) && item.anilistId).slice(0, 20)) {
    let mangadexId = null;
    try { mangadexId = (await unitsFor(entry.anilistId))?.mangadexId || null; } catch {}
    if (!mangadexId) continue;
    let latest;
    try { latest = await fetchLatest(mangadexId, mangadexLanguages(languages)); } catch { continue; }
    const read = readSummary(entry.id).chapters;
    const fresh = latest.filter((chapter) => Number(chapter.chapter) > read && !chapter.externalUrl);
    if (fresh.length) out.push({ entry, chapter: fresh[0], count: fresh.length });
  }
  return out.sort((a, b) => Date.parse(b.chapter.publishedAt || 0) - Date.parse(a.chapter.publishedAt || 0));
}

// Opt-in chronological feed for the Comics Updates views (desktop and Android). The legacy Home shelf above is
// deliberately unchanged: it filters CURRENT/REPEATING and unread releases.
// Here the caller supplies one bounded lookup per saved work; the shared
// three-worker pool never fans out one request per title simultaneously.
export function releasedAtMillis(value) {
  if (value === null || value === undefined || value === "") return null;
  let date;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return null;
    // Source engines and extensions may report epoch seconds or milliseconds.
    date = value >= 1e12 ? value : value >= 1e9 && value < 1e11 ? value * 1000 : NaN;
  } else if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d{10,13}$/.test(trimmed)) return releasedAtMillis(Number(trimmed));
    // A bare chapter number/year or an impossible calendar day is not a
    // release timestamp. Avoid Date.parse's implicit month/day defaults.
    const calendar = /^(\d{4})-(\d{2})-(\d{2})(?:[T ].+)?$/.exec(trimmed);
    if (!calendar) return null;
    const day = new Date(Date.UTC(Number(calendar[1]), Number(calendar[2]) - 1, Number(calendar[3])));
    if (day.getUTCFullYear() !== Number(calendar[1]) || day.getUTCMonth() + 1 !== Number(calendar[2])
      || day.getUTCDate() !== Number(calendar[3])) return null;
    date = Date.parse(trimmed);
  }
  return Number.isFinite(date) && date > 0 ? date : null;
}

export async function chapterTimeline({ entries = [], loadFor, concurrency = 3,
  maxWorks = 120, latestPerWork = 5, admissionBudgetMs = 25_000,
  now = Date.now } = {}) {
  if (typeof loadFor !== "function") throw new TypeError("A chapter release provider is required");
  const eligible = entries.filter((entry) => entry?.id && entry?.work?.title);
  // This admission cap bounds source work and API latency. Never imply the
  // whole Library was scanned when it exceeds this cap.
  const admitted = eligible.slice(0, Math.max(1, Math.min(120, maxWorks)));
  const rows = [];
  let scanned = 0;
  let failures = 0;
  let unsupported = 0;
  let cursor = 0;
  const admissionDeadline = now() + Math.max(1000, Math.min(25_000, admissionBudgetMs));
  const run = async () => {
    // Slow/offline sources must not admit a multi-minute scan. Already-started
    // calls complete under their normal engine deadlines; no detached worker.
    while (cursor < admitted.length && now() < admissionDeadline) {
      const entry = admitted[cursor++];
      try {
        const result = await loadFor(entry);
        if (result?.unsupported) unsupported++;
        for (const chapter of (Array.isArray(result?.chapters) ? result.chapters : []).slice(0, Math.max(1, Math.min(10, latestPerWork)))) {
          const id = String(chapter?.id || "");
          if (!id || chapter.externalUrl) continue;
          rows.push({ entry, chapter: { id,
            chapter: chapter.chapter ?? null, volume: chapter.volume ?? null,
            title: String(chapter.title || "").slice(0, 160),
            publishedAt: releasedAtMillis(chapter.publishedAt),
            source: String(chapter.source || "").slice(0, 80),
          }, readerId: /^ex-[0-9a-f]{20}$/.test(id) ? id : null });
        }
      } catch { failures++; }
      scanned++;
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, concurrency), admitted.length || 1, 3) }, run));
  const seen = new Set();
  const sorted = rows.filter((row) => {
    // A release ID includes its provider identity; do not collapse different
    // translations or releases just because chapter numbers match.
    const key = `${row.entry.id}\n${row.chapter.id}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).sort((a, b) => (b.chapter.publishedAt ?? -1) - (a.chapter.publishedAt ?? -1)
    || a.entry.id.localeCompare(b.entry.id) || a.chapter.id.localeCompare(b.chapter.id));
  return { items: sorted, scanned, eligible: eligible.length,
    incomplete: eligible.length > scanned, failures, unsupported };
}
