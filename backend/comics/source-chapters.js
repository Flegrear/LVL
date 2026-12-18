// Pure projections of linked chapter lists, independent of provider and storage state.
import { normalizeUnitNumber, unitKey } from "../../shared/reading/units.js";

// Candidates for one chapter number across local files and chosen sources.
// chapterLists: [{ link, chapters: [{ id, chapter, volume, language, group, externalUrl, title }] }]
export function chapterCandidates({ chapter, volume = null, files = [], chapterLists = [] }) {
  const wanted = normalizeUnitNumber(chapter);
  const requestedVolume = normalizeUnitNumber(volume);
  const out = [];
  const inRange = (from, to, value) => from && Number(value) >= Number(from) && Number(value) <= Number(to || from);
  for (const file of files) {
    // A file explicitly belonging to V1 cannot satisfy V2C1 even when its
    // chapter number matches. Unlabelled files retain the legacy fallback.
    const fileVolumeMatches = !requestedVolume || !file.volume || inRange(file.volume, file.volumeEnd, requestedVolume);
    const hit = fileVolumeMatches && (file.chapter ? inRange(file.chapter, file.chapterEnd, wanted)
      : requestedVolume && inRange(file.volume, file.volumeEnd, requestedVolume));
    if (hit) out.push({ readerId: file.id, kind: "local", sourceId: "local", name: file.name, detail: file.chapter ? "" : `Volume ${file.volume}`, lang: "", page: file.progress && !file.progress.finished ? file.progress.page : 0 });
  }
  for (const { link, chapters } of chapterLists) {
    const matches = chapters.filter((item) => normalizeUnitNumber(item.chapter) === wanted && !item.externalUrl);
    const exact = requestedVolume ? matches.filter((item) => normalizeUnitNumber(item.volume) === requestedVolume) : [];
    // No silent fallback from V2C1 to V1C1. Unlabelled chapters are usable
    // only when the source supplies no competing, explicitly-labelled volume.
    const chosen = !requestedVolume ? matches : exact.length ? exact
      : matches.every((item) => !normalizeUnitNumber(item.volume)) ? matches : [];
    for (const item of chosen) {
      out.push({ readerId: item.id, kind: link.kind, sourceId: link.sourceId, name: link.name, detail: [item.group, item.title].filter(Boolean).join(" · "), lang: item.language || link.lang || "", page: 0 });
    }
  }
  return out;
}

// Count each chapter at most once per source, even if it has several releases.
function countSources(chapterLists, keyOf) {
  const counts = {};
  for (const { chapters } of chapterLists) {
    const seen = new Set();
    for (const item of chapters) {
      const key = keyOf(item);
      if (!key || item.externalUrl || seen.has(key)) continue;
      seen.add(key);
      counts[key] = (counts[key] || 0) + 1;
    }
  }
  return counts;
}

// Keep the legacy number counts alongside the exact keys required by the
// current UI when chapters restart at one in each volume.
export function availability(chapterLists) {
  return countSources(chapterLists, item => normalizeUnitNumber(item.chapter));
}

export function availabilityByUnit(chapterLists) {
  return countSources(chapterLists, unitKey);
}

// A source's chapter name without the number it already shows ("Vol.06 Ch.048 - Ki" -> "Ki").
export function sourceChapterTitle(name) {
  const text = String(name || "").replace(/\s+/g, " ").trim();
  const rest = text.replace(/^(?:vol(?:ume)?\.?\s*\d+(?:\.\d+)?\s*[,:-]?\s*)?(?:ch(?:apter)?\.?|cap[ií]tulo|cap\.?|episode|ep\.?|#)\s*\d+(?:[.-]\d+)?\s*(?:[:\-–—]\s*)?/i, "").trim();
  return rest === text && /^\d+(?:\.\d+)?$/.test(text) ? "" : rest.slice(0, 160);
}

function fillChapterMetadata(entry, title, date) {
  if (!entry.title && title) entry.title = title;
  if (entry.date == null && date != null) entry.date = date;
}

// The chosen sources' chapters, one per volume/number (first title wins):
// the list shows those the chapter index doesn't have (a manga with no index, or newer chapters).
export function sourceChapters(chapterLists, { limit = 3000 } = {}) {
  const byUnit = new Map();
  const uniqueVolume = new Map();
  for (const { chapters } of chapterLists) {
    for (const item of chapters) {
      const chapter = normalizeUnitNumber(item.chapter);
      if (!chapter || item.externalUrl) continue;
      const volume = normalizeUnitNumber(item.volume);
      const key = unitKey({ volume, chapter });
      const title = sourceChapterTitle(item.title);
      const value = item.publishedAt ?? item.date;
      const date = typeof value === "number" || /^\d{9,10}$|^\d{12,13}$|^\d{4}-\d{2}-\d{2}(?:[T ].*)?$/.test(String(value ?? ""))
        ? value : null;
      const known = byUnit.get(key);
      if (known) {
        fillChapterMetadata(known, title, date);
        continue;
      }
      const entry = { chapter, volume, title, ...(date !== null ? { date } : {}) };
      byUnit.set(key, entry);
      // Only distinct units reach here. A second volume makes this chapter
      // ambiguous forever, even if a later source repeats the first volume.
      if (volume !== null) uniqueVolume.set(chapter, uniqueVolume.has(chapter) ? null : entry);
    }
  }
  // Only the transient list can borrow unlabelled metadata. Never rekey a
  // source chapter, reader choice or saved progress.
  for (const [key, entry] of byUnit) {
    if (entry.volume !== null) continue;
    const labelled = uniqueVolume.get(entry.chapter);
    if (!labelled) continue;
    fillChapterMetadata(labelled, entry.title, entry.date);
    byUnit.delete(key);
  }
  return [...byUnit.values()].sort((a, b) => Number(a.chapter) - Number(b.chapter)
    || (a.volume === null ? 1 : 0) - (b.volume === null ? 1 : 0)
    || Number(a.volume ?? 0) - Number(b.volume ?? 0)).slice(0, limit);
}
