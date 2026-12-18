// Presentation policy for the native Android TV shell, not a persistence or
// server permission. Phone and desktop still see the original data/features.
export function tvWatchOnly(doc = globalThis.document) {
  return doc?.documentElement?.classList.contains("lvl-tv") === true;
}

const videoKinds = new Set(["movie", "series", "tv", "anime", "tv-show", "tv-series", "tv-short", "ona", "ova", "special"]);
const readingKinds = new Set(["books", "book", "ebook", "light-novel", "novel", "comics", "comic", "manga", "manhua", "manhwa", "doujinshi", "webtoon", "one-shot", "reading", "learning", "learn", "study", "course"]);
const nonvideoViews = new Set(["comic", "comics", "reader", "books", "learning", "study", "review", "test", "tests"]);
const kind = (s) => typeof s === "string" ? s.trim().toLowerCase().replace(/[\s_]+/g, "-") : "";
const typesOf = (item) => [item.type, item.catalogType, item.mediaKind, item.mediaType, item.kind, item.format].map(kind);

export function isTvCatalogVideo(item) {
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  const types = typesOf(item);
  return !types.some((type) => readingKinds.has(type)) && types.some((type) => videoKinds.has(type));
}

export function isTvLibraryVideoEntry(entry) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
  const types = typesOf(entry);
  if (types.some((type) => readingKinds.has(type))) return false;
  // Old local/torrent watches predate the catalog fields. The video-specific
  // library can still show them using its existing file-index/episode contract.
  return types.some((type) => videoKinds.has(type))
    || /^tt\d{5,12}$/.test(String(entry.catalogId || ""))
    || Array.isArray(entry.episodes) && entry.episodes.some((episode) => Number.isInteger(episode?.fileIndex) && episode.fileIndex >= 0);
}

export function tvVideoItems(items, doc = globalThis.document) {
  const list = Array.isArray(items) ? items : [];
  return tvWatchOnly(doc) ? list.filter(isTvCatalogVideo) : list;
}

export function tvHiddenView(view) { return nonvideoViews.has(kind(view)); }

export function tvTitleTarget({ feature = "", section = "", type = "" } = {}) {
  return !feature && !readingKinds.has(kind(section)) && !readingKinds.has(kind(type));
}

export function tvHiddenLocation(pathname, search) {
  const segments = pathname.toLowerCase().split("/").filter(Boolean);
  if (tvHiddenView(segments[0])) return true;
  if (segments.length !== 1 || segments[0] !== "title") return false;
  const params = new URLSearchParams(search);
  return !tvTitleTarget({ feature: params.get("f"), section: params.get("section"), type: params.get("type") });
}
