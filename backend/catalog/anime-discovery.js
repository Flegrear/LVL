// Public anime discovery for the Home Anime grid: AniList (the default), Kitsu or
// MyAnimeList, read-only and account-independent. One filtered page per user
// request, bounded cache and in-flight deduplication.
import {
  ANIME_SOURCE_NAMES, animeDiscoveryArgsFor, animeDiscoverySource, KITSU_ENDPOINT, kitsuDiscoveryPage, kitsuDiscoveryUrls,
  MAL_ENDPOINT, MAL_SEARCH_MIN, malDiscoveryLists, malDiscoveryPage, malListRows,
} from "./anime-discovery-sources.js";

export const ANIME_GENRES = Object.freeze([
  "Action", "Adventure", "Comedy", "Drama", "Fantasy", "Horror", "Mahou Shoujo",
  "Mecha", "Music", "Mystery", "Psychological", "Romance", "Sci-Fi",
  "Slice of Life", "Sports", "Supernatural", "Thriller",
]);
export const ANIME_SEASONS = Object.freeze(["WINTER", "SPRING", "SUMMER", "FALL"]);
export const ANIME_FORMATS = Object.freeze(["TV", "TV_SHORT", "MOVIE", "OVA", "ONA", "SPECIAL"]);
export const ANIME_STATUSES = Object.freeze(["RELEASING", "FINISHED", "NOT_YET_RELEASED", "HIATUS"]);
export const ANIME_SORTS = Object.freeze(["POPULARITY_DESC", "SCORE_DESC", "TRENDING_DESC", "START_DATE_DESC"]);

export function animeDiscoveryFilters(input = {}, currentYear = new Date().getFullYear()) {
  const text = (name) => String(input.get?.(name) ?? input[name] ?? "").trim();
  const enumValue = (name, allowed, fallback = null) => allowed.includes(text(name).toUpperCase()) ? text(name).toUpperCase() : fallback;
  const year = Number(text("year"));
  const page = Number(text("page"));
  return {
    year: text("year") === "all" ? null : Number.isInteger(year) && year >= 1940 && year <= currentYear + 2 ? year : currentYear,
    season: enumValue("season", ANIME_SEASONS),
    format: enumValue("format", ANIME_FORMATS),
    status: enumValue("status", ANIME_STATUSES),
    sort: enumValue("sort", ANIME_SORTS, "POPULARITY_DESC"),
    genre: ANIME_GENRES.find((genre) => genre.toLowerCase() === text("genre").toLowerCase()) || null,
    search: text("search").slice(0, 90),
    page: Number.isInteger(page) && page >= 1 && page <= 12 ? page : 1,
  };
}

// AniList rejects date comparison operators when their argument is null. Build
// one of three fixed query shapes rather than sending a null date comparison.
export function animeDiscoveryQuery(args = {}) {
  const declarations = ["$page: Int!"];
  const filters = ["type: ANIME", "isAdult: false"];
  const add = (key, type) => {
    if (args[key] === null || args[key] === undefined || args[key] === "") return;
    declarations.push(`$${key}: ${type}`);
    filters.push(`${({ year: "seasonYear", after: "startDate_greater", before: "startDate_lesser" })[key] || key}: $${key}`);
  };
  if (args.season) {
    add("year", "Int");
    add("season", "MediaSeason");
  } else if (args.after && args.before) {
    add("after", "FuzzyDateInt");
    add("before", "FuzzyDateInt");
  }
  add("format", "MediaFormat");
  add("status", "MediaStatus");
  add("genre", "String");
  add("sort", "[MediaSort]");
  add("search", "String");
  return `query (${declarations.join(", ")}) {
  Page(page: $page, perPage: 24) {
    pageInfo { currentPage hasNextPage }
    media(${filters.join(", ")}) {
      id format season seasonYear episodes status averageScore popularity genres
      title { english romaji }
      coverImage { extraLarge large }
    }
  }
}`;
}

// Saved answers: the last good page for each source and filter combination, kept
// for a month and shown when the source fails or rate-limits LVL. About 11 KB a
// page, so the 1200 pages (about 400 for each source) take at most about 13 MB.
export const ANIME_DISCOVERY_KEEP_MS = 30 * 24 * 60 * 60_000;
export const ANIME_DISCOVERY_MAX_SAVED = 1200;
export function createAnimeDiscoveryStore(db, { now = Date.now, keepMs = ANIME_DISCOVERY_KEEP_MS, maxEntries = ANIME_DISCOVERY_MAX_SAVED } = {}) {
  db.exec(`CREATE TABLE IF NOT EXISTS anime_discovery_cache
    (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, saved_at INTEGER NOT NULL)`);
  const read = db.prepare("SELECT value_json, saved_at FROM anime_discovery_cache WHERE key = ?");
  const write = db.prepare(`INSERT INTO anime_discovery_cache (key, value_json, saved_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, saved_at = excluded.saved_at`);
  const dropOld = db.prepare("DELETE FROM anime_discovery_cache WHERE saved_at < ?");
  const dropExtra = db.prepare(`DELETE FROM anime_discovery_cache WHERE key NOT IN
    (SELECT key FROM anime_discovery_cache ORDER BY saved_at DESC LIMIT ?)`);
  let writes = 0;
  return {
    get(key) {
      const row = read.get(String(key));
      if (!row || now() - row.saved_at > keepMs) return null;
      try { return { value: JSON.parse(row.value_json), savedAt: row.saved_at }; } catch { return null; }
    },
    put(key, value) {
      write.run(String(key), JSON.stringify(value), now());
      if (writes++ % 25 === 0) { dropOld.run(now() - keepMs); dropExtra.run(maxEntries); }
    },
  };
}

// savedFreshMs: a saved page this recent answers without asking the source.
// minGapMs: the shortest time between this service's requests to one source.
export function createAnimeDiscoveryService({ fetchImpl = fetch, endpoint = "https://graphql.anilist.co", kitsuEndpoint = KITSU_ENDPOINT,
  malEndpoint = MAL_ENDPOINT, now = Date.now, ttlMs = 10 * 60_000, savedFreshMs = 60 * 60_000, minGapMs = 0,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) {
  const cache = new Map();
  const malLists = new Map(); // MyAnimeList lists, reused by every page and filter for an hour
  let store = null;
  let malClientId = null; // { get(), set(value) }: the client ID the user saved for MyAnimeList
  // Each source has its own request queue and its own pause after a 429.
  const lanes = new Map();
  const lane = (source) => {
    if (!lanes.has(source)) lanes.set(source, { lastRequestAt: 0, cooldownUntil: 0, gate: Promise.resolve() });
    return lanes.get(source);
  };
  const rateLimited = (source) => new Error(`${ANIME_SOURCE_NAMES[source]} is rate-limiting requests. Try again shortly.`);
  const spaced = (source, task) => {
    const state = lane(source);
    const run = state.gate.then(async () => {
      if (state.cooldownUntil > now()) throw rateLimited(source);
      const wait = state.lastRequestAt + minGapMs - now();
      if (wait > 0) await sleep(wait);
      state.lastRequestAt = now();
      return task();
    });
    state.gate = run.catch(() => {});
    return run;
  };
  const throwUnlessOk = (source, response) => {
    if (response.ok) return;
    if (response.status === 429) {
      // Asked to wait: no request to this source until then (at most 5 minutes).
      const seconds = Number(response.headers?.get?.("retry-after"));
      if (Number.isFinite(seconds) && seconds > 0) lane(source).cooldownUntil = now() + Math.min(300, seconds) * 1000;
      throw rateLimited(source);
    }
    throw new Error(`${ANIME_SOURCE_NAMES[source]} returned HTTP ${response.status}`);
  };
  // `status` marks an error the user can fix; it is shown instead of a saved page.
  const userError = (message, status, code = "") => Object.assign(new Error(message), { status, ...(code ? { code } : {}) });
  const savedClientId = () => { try { return String(malClientId?.get() || ""); } catch { return ""; } };
  async function discover(filters) {
    const source = animeDiscoverySource(filters);
    const args = animeDiscoveryArgsFor(source, animeDiscoveryFilters(filters, new Date(now()).getFullYear()));
    // AniList keeps its earlier keys, so the pages it already saved stay valid.
    const key = source === "anilist" ? JSON.stringify(args) : JSON.stringify({ source, ...args });
    // MyAnimeList answers only with the user's client ID: the grid asks for one.
    if (source === "mal" && !savedClientId()) return { source, filters: args, items: [], hasNextPage: false, setup: "mal-client-id" };
    const previous = cache.get(key);
    if (previous && previous.expires > now()) return previous.promise;
    if (cache.size > 100) {
      for (const [cacheKey, entry] of cache) if (entry.expires <= now()) cache.delete(cacheKey);
      if (cache.size > 100) cache.delete(cache.keys().next().value);
    }
    const saved = store?.get(key) || null;
    const promise = (async () => {
      if (saved && now() - saved.savedAt < savedFreshMs) return saved.value;
      try {
        const value = source === "kitsu" ? await kitsuPage(args)
          : source === "mal" ? await malPage(args) : await spaced(source, () => fetchPage(args));
        try { store?.put(key, value); } catch (error) { console.warn(`Could not save ${ANIME_SOURCE_NAMES[source]} discovery:`, error.message); }
        return value;
      } catch (error) {
        // The last good answer beats an error; the page says it is saved.
        if (saved && !error.status) return { ...saved.value, stale: true, savedAt: saved.savedAt };
        throw error;
      }
    })();
    cache.set(key, { promise, expires: now() + ttlMs });
    try {
      const value = await promise;
      // A saved fallback is asked about again after a minute, not ten.
      if (value?.stale && cache.get(key)?.promise === promise) cache.set(key, { promise, expires: now() + 60_000 });
      return value;
    } catch (error) { cache.delete(key); throw error; }
  }
  async function kitsuPage(args) {
    const payloads = await Promise.all(kitsuDiscoveryUrls(args, kitsuEndpoint).map((url) => spaced("kitsu", async () => {
      const response = await fetchImpl(url, { headers: { Accept: "application/vnd.api+json" }, signal: AbortSignal.timeout(15_000) });
      throwUnlessOk("kitsu", response);
      return response.json();
    })));
    return kitsuDiscoveryPage(payloads, args);
  }
  async function malRequest(clientId, path, params) {
    const response = await fetchImpl(`${malEndpoint}${path}?${new URLSearchParams(params)}`, {
      headers: { Accept: "application/json", "X-MAL-CLIENT-ID": clientId }, signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok && response.status !== 429) {
      // MyAnimeList answers 400 "Invalid client id" to an ID it doesn't know, and 403 without one.
      const detail = response.text ? await response.text().catch(() => "") : "";
      if (response.status === 401 || response.status === 403 || /client id/i.test(detail))
        throw userError("MyAnimeList didn't accept the client ID. Paste the Client ID from your MyAnimeList API page.", 409, "mal-client-id");
    }
    throwUnlessOk("mal", response);
    return response.json();
  }
  async function malPage(args) {
    if (args.search && args.search.length < MAL_SEARCH_MIN) throw userError("Type at least 3 letters to search MyAnimeList.", 400);
    const clientId = savedClientId();
    const lists = await Promise.all(malDiscoveryLists(args).map(({ path, params }) => {
      const key = `${path}?${new URLSearchParams(params)}`;
      const cached = malLists.get(key);
      if (cached && cached.expires > now()) return cached.promise;
      const promise = spaced("mal", () => malRequest(clientId, path, params)).then(malListRows);
      malLists.set(key, { promise, expires: now() + 60 * 60_000 });
      promise.catch(() => { if (malLists.get(key)?.promise === promise) malLists.delete(key); });
      if (malLists.size > 12) malLists.delete(malLists.keys().next().value);
      return promise;
    }));
    return malDiscoveryPage(lists, args);
  }
  // Saves the client ID after one small request shows MyAnimeList accepts it;
  // an empty value removes it.
  async function setMalClientId(value) {
    if (!malClientId) throw new Error("LVL is still starting. Try again shortly.");
    const clientId = String(value ?? "").trim();
    if (clientId && !/^[A-Za-z0-9_-]{16,128}$/.test(clientId))
      throw userError("That isn't a MyAnimeList client ID. Copy the Client ID from your MyAnimeList API page.", 422, "mal-client-id");
    if (clientId) {
      try { await spaced("mal", () => malRequest(clientId, "/anime/ranking", { ranking_type: "all", limit: "1" })); }
      catch (error) {
        if (error.code === "mal-client-id") throw userError("MyAnimeList didn't accept this client ID.", 422, "mal-client-id");
        throw error;
      }
    }
    malClientId.set(clientId);
    // Pages and lists asked for with another ID are asked for again.
    for (const cacheKey of [...cache.keys()]) if (cacheKey.startsWith('{"source":"mal"')) cache.delete(cacheKey);
    malLists.clear();
    return { saved: Boolean(clientId) };
  }
  async function fetchPage(args) {
    const seasonYear = args.season ? args.year : null;
    const variables = {
      page: args.page, year: seasonYear, season: args.season,
      after: args.season || !args.year ? null : args.year * 10000 + 100,
      before: args.season || !args.year ? null : args.year * 10000 + 1232,
      format: args.format, status: args.status, genre: args.genre,
      sort: [args.sort], search: args.search || null,
    };
    const response = await fetchImpl(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ query: animeDiscoveryQuery(variables), variables }),
      signal: AbortSignal.timeout(15_000),
    });
    throwUnlessOk("anilist", response);
    const payload = await response.json();
    if (payload?.errors?.length) throw new Error(String(payload.errors[0].message || "AniList search failed").slice(0, 200));
    if (!Array.isArray(payload?.data?.Page?.media)) throw new Error("AniList returned an invalid search response");
    const pageInfo = payload.data.Page.pageInfo || {};
    return {
      source: "anilist",
      filters: args,
      items: payload.data.Page.media.filter((m) => m?.id && !m.isAdult).map((m) => ({
        id: m.id, title: m.title?.english || m.title?.romaji || `Anime ${m.id}`,
        titleAlt: m.title?.romaji && m.title.romaji !== m.title?.english ? m.title.romaji : "",
        cover: m.coverImage?.extraLarge || m.coverImage?.large || "",
        // ExtraLarge art for newly published entries is occasionally absent
        // on the CDN despite a valid large version. Keep that distinct URL
        // as a browser error fallback instead of giving up on real artwork.
        coverFallback: m.coverImage?.extraLarge && m.coverImage?.large
          && m.coverImage.extraLarge !== m.coverImage.large ? m.coverImage.large : "",
        format: m.format || "", season: m.season || "", year: m.seasonYear || null,
        episodes: m.episodes || null, score: m.averageScore || null,
        popularity: m.popularity || 0, genres: m.genres || [], status: m.status || "",
      })),
      hasNextPage: Boolean(pageInfo.hasNextPage) && args.page < 12,
    };
  }
  // store: createAnimeDiscoveryStore(db), once the app database is open.
  // malClientId: { get(), set(value) } for the MyAnimeList client ID the user saves.
  return {
    discover, setMalClientId,
    attach({ store: next = null, malClientId: clientId = null } = {}) { store = next; malClientId = clientId; },
  };
}
