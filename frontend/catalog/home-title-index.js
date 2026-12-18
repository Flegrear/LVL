// Catalog identity snapshot. Consumers that only need metadata need not load
// Home's rendering or lifecycle code. Publish a complete replacement at once.
export let homeTitleIndex = new Map();

export function replaceHomeTitleIndex(catalog) {
  const next = new Map();
  for (const list of [catalog.series, catalog.movies, catalog.anime]) {
    for (const meta of Array.isArray(list) ? list : []) {
      if (meta?.id && !next.has(meta.id)) next.set(meta.id, meta);
    }
  }
  homeTitleIndex = next;
}
