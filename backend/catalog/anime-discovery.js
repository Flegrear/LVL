// Public anime discovery for the Home Anime grid: AniList (the default), Kitsu or
// MyAnimeList, read-only and account-independent. One filtered page per user
// request, bounded cache and in-flight deduplication.
import {
  ANIME_SOURCE_NAMES, animeDiscoveryArgsFor, animeDiscoverySource, KITSU_ENDPOINT, kitsuDiscoveryPage, kitsuDiscoveryUrls,
  MAL_ENDPOINT, MAL_SEARCH_MIN, malDiscoveryLists, malDiscoveryPage, malListRows,
} from "./anime-discovery-sources.js";
import { readBoundedResponse, discardResponseBody } from "../comics/response-body.js";

// Actual decoded fetch bytes, not provider-supplied Content-Length, decide
// admission. A MAL seasonal list may contain up to 500 entries.
const DISCOVERY_RESPONSE_BYTES = 8 * 1024 * 1024;
const DISCOVERY_ERROR_BYTES = 16 * 1024;
const DISCOVERY_PAGE_BYTES = 256 * 1024;
async function discoveryJson(response) {
  const bytes = await readBoundedResponse(response, DISCOVERY_RESPONSE_BYTES, "Anime discovery response is too large");
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}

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
// for a month and shown when the source fails or rate-limits LVL. Typical pages
// are about 11 KB; row count and new normalized page size are bounded separately.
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
    (SELECT key FROM anime_discovery_cache ORDER BY saved_at DESC, rowid DESC LIMIT ?)`);
  let writes = 0;
  return {
    get(key) {
      const row = read.get(String(key));
      if (!row || now() - row.saved_at > keepMs) return null;
      try { return { value: JSON.parse(row.value_json), savedAt: row.saved_at }; } catch { return null; }
    },
    put(key, value) {
      write.run(String(key), JSON.stringify(value), now());
      if (writes++ % 25 === 0) dropOld.run(now() - keepMs);
      dropExtra.run(maxEntries);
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
  let malGeneration = 0;
  let storeGeneration = 0;
  let validationGeneration = 0;
  let validationPending = false;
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
  const busy = () => userError("Anime discovery is busy. Try again shortly.", 503, "catalog-busy");
  const superseded = () => userError("Anime discovery settings changed. Try again.", 409, "catalog-superseded");
  // Retain pending work even after expiry or configuration replacement. A
  // queue entry owns its slot until every underlying request has settled.
  function cachedWork(map, key, limit, lifetime, produce, staleLifetime = lifetime, whenFull = null) {
    const previous = map.get(key);
    if (previous && (previous.pending || previous.expires > now())) return previous.promise;
    for (const [k, entry] of map) if (!entry.pending && entry.expires <= now()) map.delete(k);
    while (map.size >= limit) {
      const settled = [...map].find(([, entry]) => !entry.pending);
      if (!settled) return whenFull ? Promise.resolve().then(whenFull) : Promise.reject(busy());
      map.delete(settled[0]);
    }
    const entry = { pending: true, expires: 0, promise: null };
    entry.promise = Promise.resolve().then(produce).then(value => {
      entry.pending = false;
      entry.expires = now() + (value?.stale ? staleLifetime : lifetime);
      return value;
    }, error => {
      if (map.get(key) === entry) map.delete(key);
      throw error;
    });
    map.set(key, entry);
    return entry.promise;
  }
  async function completeFanout(tasks) {
    const results = await Promise.allSettled(tasks);
    const failure = results.find(result => result.status === "rejected");
    if (failure) throw failure.reason;
    return results.map(result => result.value);
  }
  async function discover(filters) {
    const source = animeDiscoverySource(filters);
    const args = animeDiscoveryArgsFor(source, animeDiscoveryFilters(filters, new Date(now()).getFullYear()));
    // AniList keeps its earlier keys, so the pages it already saved stay valid.
    const key = source === "anilist" ? JSON.stringify(args) : JSON.stringify({ source, ...args });
    // MyAnimeList answers only with the user's client ID: the grid asks for one.
    const clientId = source === "mal" ? savedClientId() : "";
    if (source === "mal" && !clientId) return { source, filters: args, items: [], hasNextPage: false, setup: "mal-client-id" };
    const generation = malGeneration;
    const storage = storeGeneration;
    const storeOwner = store;
    const current = () => storage === storeGeneration && (source !== "mal" || (generation === malGeneration && clientId === savedClientId()));
    const cacheKey = source === "mal" ? `mal:${storage}:${generation}:${key}` : `${source}:${storage}:${key}`;
    return cachedWork(cache, cacheKey, 100, ttlMs, async () => {
      if (!current()) throw superseded();
      const saved = storeOwner?.get(key) || null;
      if (saved && now() - saved.savedAt < savedFreshMs) return saved.value;
      try {
        const value = source === "kitsu" ? await kitsuPage(args)
          : source === "mal" ? await malPage(args, clientId, generation) : await spaced(source, () => fetchPage(args));
        if (!current()) throw superseded();
        if (Buffer.byteLength(JSON.stringify(value)) > DISCOVERY_PAGE_BYTES)
          throw new Error("Anime discovery page is too large");
        try { storeOwner?.put(key, value); } catch (error) { console.warn(`Could not save ${ANIME_SOURCE_NAMES[source]} discovery:`, error.message); }
        return value;
      } catch (error) {
        // The last good answer beats an error; the page says it is saved.
        if (!current()) throw superseded();
        if (saved && !error.status) return { ...saved.value, stale: true, savedAt: saved.savedAt };
        throw error;
      }
    }, 60_000, () => {
      if (!current()) throw superseded();
      const saved = storeOwner?.get(key) || null;
      if (saved && now() - saved.savedAt < savedFreshMs) return saved.value;
      throw busy();
    });
  }
  async function kitsuPage(args) {
    const payloads = await completeFanout(kitsuDiscoveryUrls(args, kitsuEndpoint).map((url) => spaced("kitsu", async () => {
      const response = await fetchImpl(url, { headers: { Accept: "application/vnd.api+json" }, signal: AbortSignal.timeout(15_000) });
      if (!response.ok) await discardResponseBody(response);
      throwUnlessOk("kitsu", response);
      return discoveryJson(response);
    })));
    return kitsuDiscoveryPage(payloads, args);
  }
  async function malRequest(clientId, path, params) {
    const response = await fetchImpl(`${malEndpoint}${path}?${new URLSearchParams(params)}`, {
      headers: { Accept: "application/json", "X-MAL-CLIENT-ID": clientId }, signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok && response.status !== 429) {
      // MyAnimeList answers 400 "Invalid client id" to an ID it doesn't know, and 403 without one.
      const detail = await readBoundedResponse(response, DISCOVERY_ERROR_BYTES, "Anime discovery error body is too large")
        .then(bytes => bytes.toString("utf8"), () => "");
      if (response.status === 401 || response.status === 403 || /client id/i.test(detail))
        throw userError("MyAnimeList didn't accept the client ID. Paste the Client ID from your MyAnimeList API page.", 409, "mal-client-id");
    }
    if (response.status === 429) await discardResponseBody(response);
    throwUnlessOk("mal", response);
    return discoveryJson(response);
  }
  async function malPage(args, clientId, generation) {
    if (args.search && args.search.length < MAL_SEARCH_MIN) throw userError("Type at least 3 letters to search MyAnimeList.", 400);
    const lists = await completeFanout(malDiscoveryLists(args).map(({ path, params }) => {
      const key = `${generation}:${path}?${new URLSearchParams(params)}`;
      return cachedWork(malLists, key, 12, 60 * 60_000, () => spaced("mal", () => {
        if (generation !== malGeneration || clientId !== savedClientId()) throw superseded();
        return malRequest(clientId, path, params);
      }).then(malListRows));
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
    const owner = malClientId;
    if (clientId && validationPending) throw busy();
    const intent = ++validationGeneration;
    if (clientId) {
      validationPending = true;
      try { await spaced("mal", () => {
        if (intent !== validationGeneration || owner !== malClientId) throw superseded();
        return malRequest(clientId, "/anime/ranking", { ranking_type: "all", limit: "1" });
      }); }
      catch (error) {
        if (error.code === "mal-client-id") throw userError("MyAnimeList didn't accept this client ID.", 422, "mal-client-id");
        throw error;
      } finally { validationPending = false; }
    }
    if (intent !== validationGeneration || owner !== malClientId) throw superseded();
    owner.set(clientId);
    malGeneration++;
    // Pages and lists asked for with another ID are asked for again.
    for (const [cacheKey, entry] of cache) if (cacheKey.startsWith("mal:") && !entry.pending) cache.delete(cacheKey);
    for (const [key, entry] of malLists) if (!entry.pending) malLists.delete(key);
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
    if (!response.ok) await discardResponseBody(response);
    throwUnlessOk("anilist", response);
    const payload = await discoveryJson(response);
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
    attach({ store: next = null, malClientId: clientId = null } = {}) {
      if (store !== next || malClientId !== clientId) {
        malGeneration++; storeGeneration++; validationGeneration++;
        for (const [key, entry] of cache) if (!entry.pending) cache.delete(key);
        for (const [key, entry] of malLists) if (!entry.pending) malLists.delete(key);
      }
      store = next; malClientId = clientId;
    },
  };
}
