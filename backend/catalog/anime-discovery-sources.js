// Kitsu and MyAnimeList pages for the Home Anime grid. Both become the grid's
// AniList-shaped items (AniList format and status names, a 0-100 score), so the
// cards and the catalog match work the same for every source. An item's `id` is
// always an AniList ID, or null when the source doesn't know it; `key` is unique.
export const ANIME_SOURCE_NAMES = Object.freeze({ anilist: "AniList", kitsu: "Kitsu", mal: "MyAnimeList" });
export const KITSU_ENDPOINT = "https://kitsu.app/api/edge";
export const MAL_ENDPOINT = "https://api.myanimelist.net/v2";
const SEASONS = ["WINTER", "SPRING", "SUMMER", "FALL"];
const LAST_PAGE = 12;

export function animeDiscoverySource(input = {}) {
  const value = String(input.get?.("source") ?? input.source ?? "").trim().toLowerCase();
  return Object.hasOwn(ANIME_SOURCE_NAMES, value) ? value : "anilist";
}

// The filters a source can use. The grid sends Season to Kitsu too (hidden, so it
// is kept for the other sources); dropping it here avoids a second copy of the
// same page in the caches. Kitsu and MyAnimeList have no trending order, TV Short
// format or Hiatus status.
export function animeDiscoveryArgsFor(source, args) {
  if (source === "anilist") return args;
  return { ...args, season: source === "kitsu" ? null : args.season,
    sort: args.sort === "TRENDING_DESC" ? "POPULARITY_DESC" : args.sort,
    format: args.format === "TV_SHORT" ? null : args.format,
    status: args.status === "HIATUS" ? null : args.status };
}

const positiveId = (value) => { const id = Number(value); return Number.isSafeInteger(id) && id > 0 ? id : null; };
const seasonOfDate = (date) => { const month = Number(String(date || "").slice(5, 7)); return month >= 1 && month <= 12 ? SEASONS[Math.floor((month - 1) / 3)] : ""; };
// Newest first compares dates as text ("2026-10-03", "2026-10", "2026"); no date goes last.
function sortRows(rows, sort) {
  const byPopularity = (a, b) => b.item.popularity - a.item.popularity;
  const order = sort === "SCORE_DESC" ? (a, b) => (b.item.score ?? -1) - (a.item.score ?? -1) || byPopularity(a, b)
    : sort === "START_DATE_DESC" ? (a, b) => (b.startDate > a.startDate) - (b.startDate < a.startDate) || byPopularity(a, b)
      : byPopularity;
  return rows.sort(order).map((row) => row.item);
}

/* ---------------------------------------------------------------- Kitsu */
// Kitsu has no season filter and no trending order; the grid hides both for it.
const KITSU_PAGE_SIZE = 20; // Kitsu's largest page
const KITSU_SUBTYPES = { TV: "TV", MOVIE: "movie", OVA: "OVA", ONA: "ONA", SPECIAL: "special" };
const KITSU_STATUSES = { RELEASING: ["current"], FINISHED: ["finished"], NOT_YET_RELEASED: ["upcoming", "unreleased"] };
const KITSU_SORTS = { POPULARITY_DESC: "-userCount", TRENDING_DESC: "-userCount", SCORE_DESC: "-averageRating", START_DATE_DESC: "-startDate" };
const KITSU_CATEGORIES = { "Mahou Shoujo": "magical-girl", "Sci-Fi": "science-fiction", "Slice of Life": "slice-of-life" };
const FROM_KITSU_SUBTYPE = { TV: "TV", movie: "MOVIE", OVA: "OVA", ONA: "ONA", special: "SPECIAL", music: "MUSIC" };
const FROM_KITSU_STATUS = { current: "RELEASING", finished: "FINISHED", upcoming: "NOT_YET_RELEASED", unreleased: "NOT_YET_RELEASED", tba: "NOT_YET_RELEASED" };

export function kitsuDiscoveryUrl(args, endpoint = KITSU_ENDPOINT, { statuses = KITSU_STATUSES[args.status], limit = KITSU_PAGE_SIZE } = {}) {
  const params = new URLSearchParams({ "page[limit]": String(limit), "page[offset]": String((args.page - 1) * limit) });
  if (args.year) params.set("filter[year]", String(args.year));
  if (KITSU_SUBTYPES[args.format]) params.set("filter[subtype]", KITSU_SUBTYPES[args.format]);
  if (statuses) params.set("filter[status]", statuses.join(","));
  if (args.genre) params.set("filter[categories]", KITSU_CATEGORIES[args.genre] || args.genre.toLowerCase());
  if (args.search) params.set("filter[text]", args.search);
  params.set("sort", KITSU_SORTS[args.sort] || KITSU_SORTS.POPULARITY_DESC);
  params.set("fields[anime]", "canonicalTitle,titles,posterImage,averageRating,userCount,startDate,subtype,status,episodeCount,nsfw,ageRating,mappings");
  params.set("include", "mappings");
  params.set("fields[mappings]", "externalSite,externalId");
  return `${endpoint}/anime?${params}`;
}

// Kitsu reads a status list next to a format as "(format and the first status) or
// any title with the other status" (1 December 2026: movies + upcoming,unreleased
// gave 9 upcoming movies plus all 53 unreleased titles). With a format, each status
// is asked for on its own, half a page each.
export function kitsuDiscoveryUrls(args, endpoint = KITSU_ENDPOINT) {
  const statuses = KITSU_STATUSES[args.status];
  if (!KITSU_SUBTYPES[args.format] || !(statuses?.length > 1)) return [kitsuDiscoveryUrl(args, endpoint)];
  return statuses.map((status) => kitsuDiscoveryUrl(args, endpoint, { statuses: [status], limit: KITSU_PAGE_SIZE / statuses.length }));
}

// payloads: one Kitsu answer, or the answers for each status (kitsuDiscoveryUrls).
export function kitsuDiscoveryPage(payloads, args) {
  const answers = Array.isArray(payloads) ? payloads : [payloads];
  if (!answers.length || answers.some((payload) => !Array.isArray(payload?.data))) throw new Error("Kitsu returned an invalid search response");
  const mappings = new Map();
  for (const entry of answers.flatMap((payload) => payload.included || [])) if (entry?.type === "mappings") mappings.set(String(entry.id), entry.attributes || {});
  const wanted = KITSU_STATUSES[args.status] || null;
  const seen = new Set();
  const rows = [];
  for (const entry of answers.flatMap((payload) => payload.data)) {
    const a = entry?.attributes;
    if (!entry?.id || !a || a.nsfw || a.ageRating === "R18" || seen.has(String(entry.id))) continue;
    seen.add(String(entry.id));
    // Kitsu filters on a search index that lags behind its titles: leave out a
    // title whose status has moved on since (a "current" show that has finished).
    if (wanted && !wanted.includes(a.status)) continue;
    if (KITSU_SUBTYPES[args.format] && a.subtype !== KITSU_SUBTYPES[args.format]) continue;
    const linked = (entry.relationships?.mappings?.data || []).map((ref) => mappings.get(String(ref?.id))).filter(Boolean);
    const external = (site) => positiveId(linked.find((link) => link.externalSite === site)?.externalId);
    const title = a.titles?.en || a.canonicalTitle || a.titles?.en_jp || `Anime ${entry.id}`;
    const romaji = a.titles?.en_jp || a.canonicalTitle || "";
    const poster = a.posterImage || {};
    const cover = poster.large || poster.medium || poster.original || "";
    const startDate = String(a.startDate || "");
    rows.push({ startDate, item: {
      id: external("anilist/anime"), key: `kitsu:${entry.id}`, source: "kitsu", malId: external("myanimelist/anime"),
      title, titleAlt: romaji && romaji !== title ? romaji : "",
      cover, coverFallback: poster.medium && poster.medium !== cover ? poster.medium : "",
      format: FROM_KITSU_SUBTYPE[a.subtype] || "", season: seasonOfDate(startDate), year: Number(startDate.slice(0, 4)) || null,
      episodes: a.episodeCount || null, score: Number(a.averageRating) > 0 ? Math.round(Number(a.averageRating)) : null,
      popularity: Number(a.userCount) || 0, genres: [], status: FROM_KITSU_STATUS[a.status] || "",
    } });
  }
  // The index's order uses its older counts and ratings; order the page by the current ones.
  return { source: "kitsu", filters: args, items: sortRows(rows, args.sort),
    hasNextPage: answers.some((payload) => Boolean(payload.links?.next)) && args.page < LAST_PAGE };
}

/* ---------------------------------------------------------------- MyAnimeList */
// MyAnimeList lists anime only by name, by season or as a ranking, with no genre,
// format or status filter. LVL asks for the whole list (at most 500 titles, or
// 100 for a name) and filters, orders and pages it itself, 24 titles a page.
const MAL_PAGE_SIZE = 24;
const MAL_FIELDS = "alternative_titles,main_picture,media_type,status,start_date,start_season,num_episodes,mean,num_list_users,genres,nsfw,rating";
const FROM_MAL_FORMAT = { tv: "TV", movie: "MOVIE", ova: "OVA", ona: "ONA", special: "SPECIAL", tv_special: "SPECIAL", music: "MUSIC" };
const FROM_MAL_STATUS = { currently_airing: "RELEASING", finished_airing: "FINISHED", not_yet_aired: "NOT_YET_RELEASED" };
// MyAnimeList's genre IDs for the grid's genres. Thriller is MyAnimeList's Suspense.
const MAL_GENRE_IDS = { Action: 1, Adventure: 2, Comedy: 4, Mystery: 7, Drama: 8, Fantasy: 10, Horror: 14, Mecha: 18, Music: 19,
  Romance: 22, "Sci-Fi": 24, Sports: 30, "Slice of Life": 36, Supernatural: 37, Psychological: 40, Thriller: 41, "Mahou Shoujo": 66 };
const MAL_SCORE_RANKINGS = { TV: "tv", MOVIE: "movie", OVA: "ova", SPECIAL: "special" };
export const MAL_SEARCH_MIN = 3; // MyAnimeList's shortest name search

export function malDiscoveryLists(args) {
  const list = (path, params) => ({ path, params: { ...params, fields: MAL_FIELDS } });
  if (args.search) return [list("/anime", { q: args.search.slice(0, 64), limit: "100" })];
  if (args.year) return (args.season ? [args.season] : SEASONS).map((season) =>
    list(`/anime/season/${args.year}/${season.toLowerCase()}`, { sort: "anime_num_list_users", limit: "500" }));
  // All years: the ranking closest to the filters, then filtered like the others.
  const ranking = args.status === "RELEASING" ? "airing" : args.status === "NOT_YET_RELEASED" ? "upcoming"
    : args.sort === "SCORE_DESC" ? MAL_SCORE_RANKINGS[args.format] || "all" : "bypopularity";
  return [list("/anime/ranking", { ranking_type: ranking, limit: "500" })];
}

// One list's titles, trimmed once and reused by every page and filter.
export function malListRows(payload) {
  if (!Array.isArray(payload?.data)) throw new Error("MyAnimeList returned an invalid list");
  const rows = [];
  for (const entry of payload.data) {
    const node = entry?.node;
    if (!positiveId(node?.id) || node.rating === "rx" || node.nsfw === "black") continue;
    const startDate = String(node.start_date || "");
    const season = String(node.start_season?.season || "").toUpperCase();
    const seasonYear = positiveId(node.start_season?.year);
    const title = node.alternative_titles?.en || node.title || `Anime ${node.id}`;
    const picture = node.main_picture || {};
    const cover = picture.large || picture.medium || "";
    rows.push({ startDate, season, seasonYear, dateYear: Number(startDate.slice(0, 4)) || seasonYear,
      genreIds: (node.genres || []).map((genre) => Number(genre?.id)), item: {
        id: null, key: `mal:${node.id}`, source: "mal", malId: node.id,
        title, titleAlt: node.title && node.title !== title ? node.title : "",
        cover, coverFallback: picture.medium && picture.medium !== cover ? picture.medium : "",
        format: FROM_MAL_FORMAT[node.media_type] || "", season: SEASONS.includes(season) ? season : seasonOfDate(startDate),
        year: seasonYear || Number(startDate.slice(0, 4)) || null, episodes: node.num_episodes || null,
        score: Number(node.mean) > 0 ? Math.round(Number(node.mean) * 10) : null, popularity: Number(node.num_list_users) || 0,
        genres: (node.genres || []).map((genre) => String(genre?.name || "")).filter(Boolean), status: FROM_MAL_STATUS[node.status] || "",
      } });
  }
  return rows;
}

export function malDiscoveryPage(lists, args) {
  const genreId = MAL_GENRE_IDS[args.genre] || null;
  const seen = new Set();
  const rows = [];
  for (const row of lists.flat()) {
    if (seen.has(row.item.key)) continue;
    seen.add(row.item.key);
    // As AniList filters: a season is that season of the year; a year alone is
    // the year the anime started.
    if (args.season && (row.season !== args.season || (args.year && row.seasonYear !== args.year))) continue;
    if (!args.season && args.year && row.dateYear !== args.year) continue;
    if (args.format && row.item.format !== args.format) continue;
    if (args.status && row.item.status !== args.status) continue;
    if (genreId && !row.genreIds.includes(genreId)) continue;
    rows.push(row);
  }
  const items = sortRows(rows, args.sort);
  const start = (args.page - 1) * MAL_PAGE_SIZE;
  return { source: "mal", filters: args, items: items.slice(start, start + MAL_PAGE_SIZE),
    hasNextPage: items.length > start + MAL_PAGE_SIZE && args.page < LAST_PAGE };
}
