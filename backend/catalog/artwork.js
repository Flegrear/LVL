// Posters and artwork: checked image addresses, optimized posters and Library artwork search.
import { spawn } from "node:child_process";
import ffmpegPath from "ffmpeg-static";
import { json, methodNotAllowed, pruneTimedCache, readBoundedResponse, fetchUpstreamJson } from "../app/http-helpers.js";
import { discardResponseBody } from "../comics/response-body.js";
import { createColdProviderAdmission, catalogProviderAdmission } from "./cold-provider-admission.js";

const MAX_ARTWORK_QUERY_LENGTH = 180;
const MAX_ARTWORK_RESULTS = 12;
const ARTWORK_CACHE_TTL_MS = 30 * 60 * 1000;

const TVMAZE_API_ORIGIN = "https://api.tvmaze.com";
const TVMAZE_IMAGE_ORIGIN = "https://static.tvmaze.com";

const artworkSearchCache = new Map();

function validateArtworkImageUrl(value) {
  if (typeof value !== "string" || value.length > 2048) return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.origin !== TVMAZE_IMAGE_ORIGIN) return null;
  return url.toString();
}

const MAX_POSTER_SOURCE_BYTES = 4 * 1024 * 1024;
const MAX_POSTER_WEBP_BYTES = 360 * 1024;
export const MAX_POSTER_CONVERSIONS = 2;
const POSTER_WAIT_MS = 21_000;

export function createOptimizedPosterService({ convert = optimizedTvMazePoster, maxDistinct = MAX_POSTER_CONVERSIONS } = {}) {
  const admission = createColdProviderAdmission({ maxDistinct });
  const cache = new Map();
  const controllers = new Set();
  let stopped = false;
  let stopping = null;
  return {
    get(source) {
      if (stopped) return Promise.reject(Object.assign(new Error("Poster service is stopping"), { statusCode: 503, retryAfterSeconds: 2 }));
      if (cache.has(source)) return Promise.resolve(cache.get(source));
      return admission.run(source, async () => {
        if (stopped) throw new Error("Poster service is stopping");
        const controller = new AbortController();
        controllers.add(controller);
        try {
          const image = await convert(source, { signal: controller.signal });
          controller.signal.throwIfAborted();
          cache.set(source, image);
          while (cache.size > 24) cache.delete(cache.keys().next().value);
          return image;
        } finally { controllers.delete(controller); }
      });
    },
    pendingCount: () => admission.pendingCount(),
    stop() {
      if (stopping) return stopping;
      stopped = true;
      for (const controller of controllers) controller.abort();
      stopping = Promise.allSettled(admission.pendingWork()).then(() => ({ drained: true }));
      return stopping;
    },
  };
}
const optimizedPosters = createOptimizedPosterService();
export const stopOptimizedPosters = () => optimizedPosters.stop();

function validatedOptimizedPosterSource(value) {
  const validated = validateArtworkImageUrl(value);
  if (!validated) return null;
  const url = new URL(validated);
  return !url.search && !url.hash && /^\/uploads\/images\/original_untouched\/\d+\/\d+\.(?:jpe?g|png|webp)$/i.test(url.pathname)
    ? validated : null;
}

export async function optimizedTvMazePoster(source, { signal, fetchImpl = fetch, spawnImpl = spawn,
  executable = ffmpegPath, conversionTimeoutMs = 12_000, terminateGraceMs = 500 } = {}) {
  if (!executable) throw new Error("Poster conversion unavailable");
  const fetchDeadline = AbortSignal.timeout(8_000);
  const upstream = await fetchImpl(source, { redirect: "error", signal: signal ? AbortSignal.any([signal, fetchDeadline]) : fetchDeadline,
    headers: { Accept: "image/webp,image/jpeg,image/png", "User-Agent": "LVL/0.1" } });
  if (!upstream.ok || !/^image\/(?:jpe?g|png|webp)\b/i.test(upstream.headers.get("content-type") || "")) {
    await discardResponseBody(upstream);
    throw new Error("Artwork provider did not return a supported image");
  }
  const input = await readBoundedResponse(upstream, MAX_POSTER_SOURCE_BYTES);
  signal?.throwIfAborted();
  return await new Promise((resolve, reject) => {
    const job = spawnImpl(executable, ["-hide_banner", "-loglevel", "error", "-threads", "1", "-i", "pipe:0",
      "-vf", "scale='min(760,iw)':-2:flags=lanczos", "-frames:v", "1", "-c:v", "libwebp",
      "-quality", "75", "-compression_level", "4", "-f", "webp", "pipe:1"],
    { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
    let size = 0;
    const output = [];
    let failure = null;
    let escalation;
    const timeout = setTimeout(() => terminate(new Error("Poster conversion timed out")), conversionTimeoutMs);
    const terminate = error => {
      if (failure) return;
      failure = error;
      output.length = 0;
      // Keep the admission slot until close confirms the child retired.
      escalation = setTimeout(() => { try { job.kill("SIGKILL"); } catch {} }, terminateGraceMs);
      try { job.kill(); } catch {}
    };
    const abort = () => terminate(new Error("Poster conversion stopped"));
    signal?.addEventListener("abort", abort, { once: true });
    job.stdin.on("error", () => {});
    job.stdout.on("data", (chunk) => {
      if (failure) return;
      size += chunk.length;
      if (size > MAX_POSTER_WEBP_BYTES) terminate(new Error("Converted poster exceeds the size limit"));
      else output.push(chunk);
    });
    job.once("error", error => { failure ||= error; });
    job.once("close", (code) => {
      clearTimeout(timeout);
      clearTimeout(escalation);
      signal?.removeEventListener("abort", abort);
      if (failure || code !== 0 || !size) reject(failure || new Error("Could not convert poster"));
      else resolve(Buffer.concat(output));
    });
    if (signal?.aborted) abort();
    job.stdin.end(input);
  });
}

export async function serveOptimizedPoster(req, res, url, posters = optimizedPosters, { waitMs = POSTER_WAIT_MS } = {}) {
  if (req.method !== "GET") return methodNotAllowed(res, ["GET"]);
  const source = validatedOptimizedPosterSource(url.searchParams.get("src"));
  if (!source) { json(res, 400, { error: "Unsupported poster source" }); return true; }
  if (req.aborted || res.destroyed || res.writableEnded) return true;
  let deadline;
  try {
    // A waiter may time out, but must never release the producer's slot
    // before the underlying fetch/FFmpeg child has actually settled.
    const image = await Promise.race([
      posters.get(source),
      new Promise((_, reject) => { deadline = setTimeout(() => reject(Object.assign(new Error("Poster request timed out"), { statusCode: 504 })), waitMs); }),
    ]);
    if (res.destroyed || res.writableEnded) return true;
    res.writeHead(200, { "Content-Type": "image/webp", "Content-Length": image.length,
      "Cache-Control": "public, max-age=86400", "X-Content-Type-Options": "nosniff" });
    res.end(image);
  } catch (error) {
    if (res.destroyed || res.writableEnded) return true;
    if (error.statusCode === 503) json(res, 503, { error: error.message }, { "Retry-After": String(error.retryAfterSeconds) });
    else if (error.statusCode === 504) json(res, 504, { error: error.message });
    else json(res, 502, { error: "Could not optimize poster" });
  } finally { clearTimeout(deadline); }
  return true;
}

export async function searchLibraryArtwork(req, res, url) {
  if (req.method !== "GET") return methodNotAllowed(res, ["GET"]);
  const query = String(url.searchParams.get("q") || "").trim();
  if (!query || query.length > MAX_ARTWORK_QUERY_LENGTH) {
    json(res, 400, { error: "A short series title is required for artwork search" });
    return true;
  }

  pruneTimedCache(artworkSearchCache, 40);
  const cacheKey = query.toLowerCase();
  const cached = artworkSearchCache.get(cacheKey);
  if (cached) {
    json(res, 200, { query, results: cached.results, cached: true });
    return true;
  }

  const payload = await catalogProviderAdmission.run(`artwork:${cacheKey}`, () =>
    fetchUpstreamJson(`${TVMAZE_API_ORIGIN}/search/shows?q=${encodeURIComponent(query)}`, 8_000));
  if (!Array.isArray(payload)) {
    json(res, 502, { error: "Artwork provider returned an invalid response" });
    return true;
  }

  const seen = new Set();
  const results = [];
  for (const record of payload) {
    if (results.length >= MAX_ARTWORK_RESULTS) break;
    const show = record?.show || {};
    const imageUrl = validateArtworkImageUrl(show.image?.original || show.image?.medium || "");
    if (!imageUrl || seen.has(imageUrl)) continue;
    seen.add(imageUrl);
    results.push({
      url: imageUrl,
      title: String(show.name || query).slice(0, 240),
      source: "TVMAZE",
      pageUrl: typeof show.url === "string" && /^https:\/\/www\.tvmaze\.com\//.test(show.url) ? show.url : null,
    });
  }

  artworkSearchCache.set(cacheKey, { results, expiresAt: Date.now() + ARTWORK_CACHE_TTL_MS });
  if (!res.destroyed && !res.writableEnded) json(res, 200, { query, results, cached: false });
  return true;
}
