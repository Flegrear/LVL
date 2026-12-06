// Subtitle files from the web: provider keys, safe download addresses and the downloads kept for a while.
import crypto from "node:crypto";
import { remoteSubtitleDownloads } from "../../server.js";
import { isPrivateOrReservedIp } from "../app/http-helpers.js";
import { createPinnedFetch } from "../network/pinned-fetch.js";
import { isPublicAddress } from "../comics/remote-fetch.js";
import { normalizeSubtitleLanguage } from "./subtitle-search.js";

export function getSubdlApiKey(req, body = {}) {
  const headerKey = req.headers["x-subdl-api-key"];
  const auth = req.headers.authorization;
  const bearerKey = typeof auth === "string" && auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  const bodyKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
  const environmentKey = typeof process.env.SUBDL_API_KEY === "string" ? process.env.SUBDL_API_KEY.trim() : "";
  const key = (Array.isArray(headerKey) ? headerKey[0] : headerKey) || bearerKey || bodyKey || environmentKey;
  if (!key || key.length > 512) {
    const error = new Error("A SubDL API key is required in the app or SUBDL_API_KEY environment variable");
    error.statusCode = 401;
    throw error;
  }
  return key;
}

export function optionalProviderKey(body, bodyField, environmentField) {
  const bodyKey = typeof body?.[bodyField] === "string" ? body[bodyField].trim() : "";
  const environmentKey = typeof process.env[environmentField] === "string" ? process.env[environmentField].trim() : "";
  const key = bodyKey || environmentKey;
  return key && key.length <= 512 ? key : "";
}

export function pruneRemoteSubtitleDownloads() {
  const now = Date.now();
  for (const [token, record] of remoteSubtitleDownloads) {
    if (!record || record.expiresAt <= now) remoteSubtitleDownloads.delete(token);
  }
  // A single search can register 100 Wyzie + 100 SubSource hits. Several
  // searches should not immediately expire an otherwise valid 20-minute
  // user-selected result. Retain a bounded 1,200-token pool with LRU reads.
  while (remoteSubtitleDownloads.size > 1200)
    remoteSubtitleDownloads.delete(remoteSubtitleDownloads.keys().next().value);
}

function parseRemoteSubtitleUrl(value) {
  let parsed;
  try { parsed = new URL(String(value || "")); } catch { return null; }
  if (parsed.protocol !== "https:" || parsed.port || parsed.username || parsed.password || String(value).length > 2048) return null;
  const hostname = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!hostname || hostname === "localhost" || hostname.endsWith(".localhost") || isPrivateOrReservedIp(hostname)) return null;
  return parsed;
}

function assertPublicRemoteSubtitleTarget(url) {
  const parsed = parseRemoteSubtitleUrl(url);
  if (!parsed) throw Object.assign(new Error("Subtitle provider returned an unsafe download URL"), { statusCode: 502 });
  // The actual HTTP socket uses safeLookup; no separate DNS precheck can
  // authorize a subsequent connection to a different DNS answer.
  return parsed;
}

const pinnedSubtitleFetch = createPinnedFetch({
  // Subtitle downloads keep their existing stricter reserved-range policy.
  // The same predicate runs at each real socket lookup, including redirects.
  isAllowedAddress: (address) => isPublicAddress(address) && !isPrivateOrReservedIp(address),
});

export async function fetchRemoteSubtitleDownload(remote, { fetchImpl = pinnedSubtitleFetch } = {}) {
  const original = assertPublicRemoteSubtitleTarget(remote.url);
  const originalOrigin = original.origin;
  // SubX documents a direct authenticated download endpoint, not arbitrary
  // CDN destinations. Refuse an unexpected origin rather than following it.
  const isSubdivx = remote.provider === "Subdivx";
  if (isSubdivx && originalOrigin !== "https://subx-api.duckdns.org")
    throw Object.assign(new Error("Unapproved Subdivx download host"), { statusCode: 502 });
  let current = original;
  const visited = new Set();
  const signal = AbortSignal.timeout(15_000);
  for (let redirects = 0; redirects <= 3; redirects += 1) {
    current = assertPublicRemoteSubtitleTarget(current);
    if (isSubdivx && current.origin !== originalOrigin)
      throw Object.assign(new Error("Subdivx download redirected outside its approved host"), { statusCode: 502 });
    current.hash = "";
    if (visited.has(current.href))
      throw Object.assign(new Error("Subtitle download redirect loop"), { statusCode: 502 });
    visited.add(current.href);
    let response;
    try {
      response = await fetchImpl(current, {
        headers: current.origin === originalOrigin ? remote.headers : {},
        redirect: "manual",
        signal,
      });
    } catch (error) {
      if (error?.code === "EPRIVATE" || error?.status === 400)
        throw Object.assign(new Error("Subtitle download host resolved to a private or reserved address"), { statusCode: 502, cause: error });
      throw error;
    }
    if (![301, 302, 303, 307, 308].includes(response.status)) return { response, finalUrl: current };
    const location = response.headers.get("location");
    if (!location) return { response, finalUrl: current };
    if (redirects >= 3) {
      await response.body?.cancel().catch(() => {});
      throw Object.assign(new Error("Subtitle download redirected too many times"), { statusCode: 502 });
    }
    let next;
    try { next = new URL(location, current); } catch {
      await response.body?.cancel().catch(() => {});
      throw Object.assign(new Error("Subtitle provider returned an invalid redirect URL"), { statusCode: 502 });
    }
    await response.body?.cancel().catch(() => {});
    current = next;
  }
  throw Object.assign(new Error("Subtitle download redirected too many times"), { statusCode: 502 });
}

export function boundedSubtitleHeaders(input) {
  const headers = {};
  if (!input || typeof input !== "object" || Array.isArray(input)) return headers;
  // Current supported providers need at most one of these credentials.
  // Never cache arbitrary provider-controlled headers in a 1,200-token pool.
  for (const [key, value] of Object.entries(input)) {
    if (!/^(?:authorization|x-api-key)$/i.test(key) || typeof value !== "string"
      || !value || value.length > 512 || /[\r\n\0]/.test(value)) continue;
    headers[key] = value;
  }
  return headers;
}

export function registerRemoteSubtitleDownload({ url, headers = {}, label = "subtitle.srt", language = "", provider = "REMOTE" }) {
  const parsed = parseRemoteSubtitleUrl(url);
  if (!parsed) return null;
  pruneRemoteSubtitleDownloads();
  const token = crypto.randomBytes(18).toString("hex");
  remoteSubtitleDownloads.set(token, {
    url: parsed.toString(),
    headers: boundedSubtitleHeaders(headers),
    label: String(label || "subtitle.srt").slice(0, 500),
    language: normalizeSubtitleLanguage(language),
    provider: String(provider || "REMOTE").slice(0, 80),
    expiresAt: Date.now() + 20 * 60 * 1000,
  });
  return `remote:${token}`;
}
