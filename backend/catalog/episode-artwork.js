// Secondary episode artwork only. The ordinary catalog and playback paths never
// wait on this lookup. A whole series shares one bounded, admitted producer.
import { fetchUpstreamJson, json, methodNotAllowed, pruneTimedCache } from "../app/http-helpers.js";
import { catalogProviderAdmission } from "./cold-provider-admission.js";

const ORIGIN = "https://api.tvmaze.com";
const CACHE_LIMIT = 32;
const MAX_EPISODES = 10000;
const MAX_CACHED_IMAGE_CHARS = 512 * 1024;
const SUCCESS_TTL = 60 * 60_000;
const ABSENT_TTL = 10 * 60_000;
const FAILURE_TTL = 60_000;
const validId = (id) => typeof id === "string" && /^tt\d{5,12}$/.test(id);
const validNumber = (n, max) => Number.isSafeInteger(n) && n > 0 && n <= max;
const episodeKey = (season, episode) => `${season}:${episode}`;

function imageUrl(image) {
  for (const value of [image?.medium, image?.original]) {
    if (typeof value !== "string" || value.length > 2048) continue;
    try {
      const url = new URL(value);
      // A provider response cannot turn this endpoint into an arbitrary
      // redirect or local-resource request. Use the provider's known CDN.
      if (url.origin === "https://static.tvmaze.com" && !url.username && !url.password &&
        /^\/uploads\/images\//.test(url.pathname) && !url.hash) return url.href;
    } catch {}
  }
  return "";
}

export function createEpisodeArtwork({ fetchJson = fetchUpstreamJson, admission = catalogProviderAdmission, now = Date.now } = {}) {
  const cache = new Map();
  let active = 0;
  function remember(id, images, ttl) {
    pruneTimedCache(cache, CACHE_LIMIT - 1);
    cache.delete(id);
    cache.set(id, { images, expiresAt: now() + ttl });
    return images;
  }
  async function seriesImages(id) {
    const cached = cache.get(id);
    if (cached?.expiresAt > now()) return cached.images;
    return admission.run(`episode-artwork:${id}`, async () => {
      const warm = cache.get(id);
      if (warm?.expiresAt > now()) return warm.images;
      // Keep optional artwork from occupying all shared cold catalog slots.
      if (active >= 4) return null;
      active++;
      try {
        const show = await fetchJson(`${ORIGIN}/lookup/shows?imdb=${id}`, 4000, { maxBytes: 128 * 1024 });
        if (show?.externals?.imdb !== id || !validNumber(show.id, Number.MAX_SAFE_INTEGER))
          return remember(id, new Map(), ABSENT_TTL);
        const episodes = await fetchJson(`${ORIGIN}/shows/${show.id}/episodes`, 4000, { maxBytes: 4 * 1024 * 1024 });
        if (!Array.isArray(episodes) || episodes.length > MAX_EPISODES) throw new Error("Invalid episode artwork list");
        const images = new Map(), seen = new Set();
        let retainedChars = 0;
        for (const row of episodes) {
          // TVmaze specials can have nonstandard/null numbering. Do not
          // guess their correspondence with Cinemeta season zero.
          if (!validNumber(row?.season, 999) || !validNumber(row?.number, 9999)) continue;
          const key = episodeKey(row.season, row.number);
          if (seen.has(key)) { retainedChars -= images.get(key)?.length || 0; images.delete(key); continue; }
          seen.add(key);
          const image = imageUrl(row.image);
          if (image && retainedChars + image.length <= MAX_CACHED_IMAGE_CHARS) {
            images.set(key, image);
            retainedChars += image.length;
          }
        }
        return remember(id, images, images.size ? SUCCESS_TTL : ABSENT_TTL);
      } catch {
        // Network/HTTP/malformed response: short negative cache, never
        // overwrite catalog metadata or delay the primary rendering path.
        return remember(id, new Map(), FAILURE_TTL);
      } finally { active--; }
    }).catch(() => null);
  }
  return async function resolveEpisodeArtwork(id, season, episode) {
    if (!validId(id) || !validNumber(season, 999) || !validNumber(episode, 9999)) return "";
    return (await seriesImages(id))?.get(episodeKey(season, episode)) || "";
  };
}

const resolveEpisodeArtwork = createEpisodeArtwork();
export async function episodeArtwork(req, res, url) {
  if (req.method !== "GET") return methodNotAllowed(res, ["GET"]);
  const id = url.searchParams.get("id");
  const seasonRaw = url.searchParams.get("season") || "";
  const episodeRaw = url.searchParams.get("episode") || "";
  const season = Number(seasonRaw), episode = Number(episodeRaw);
  if (!validId(id) || !/^\d{1,3}$/.test(seasonRaw) || !/^\d{1,4}$/.test(episodeRaw) ||
    !validNumber(season, 999) || !validNumber(episode, 9999)) {
    json(res, 400, { error: "A valid series id, season and episode are required" });
    return true;
  }
  const image = await resolveEpisodeArtwork(id, season, episode);
  if (res.destroyed || res.writableEnded) return true;
  // No image proxy, transcoding, disk storage or additional media work.
  if (image) res.writeHead(302, { Location: image, "Cache-Control": "private, max-age=3600" });
  else res.writeHead(404, { "Cache-Control": "private, max-age=60", "Content-Length": 0 });
  res.end();
  return true;
}
