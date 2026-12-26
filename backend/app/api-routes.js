// Routes /api/* requests to their handlers.
import fs from "node:fs";
import path from "node:path";
import {
  animeDiscovery, APP_VERSION, handlePopupApi, playbackTrace, recsStore, releaseCalendar, root,
  STARTED_BY_LAUNCHER, streamHealth, torrentSessions,
} from "../../server.js";
import { json, localRequestRejected, methodNotAllowed, readJsonBody } from "./http-helpers.js";
import { appStateBootstrapEndpoint, appStateEndpoint } from "./app-state.js";
import {
  cancelTorrentAcquisition, createTorrentSession, discardReplacedDownload, fileDownloadMap,
  getTorrentSession, releaseTorrentSessionLease, sessionPayload, setTorrentLeasePause, setTorrentMediaOwner,
} from "../torrents/torrent-sessions.js";
import {
  copiedSeekOriginEndpoint, serveIndexedSeek, serveProgressiveSeek, serveRemuxWarmWindow,
  streamTorrentFile,
} from "../streaming/torrent-stream.js";
import { isVideoConversionAvailable, transcodeTorrentFile } from "../streaming/transcode.js";
import { getCachedMediaProbe, probeTorrentFile, isCurrentNativeMediaProbe, admitNativeDirectSource, acquireCurrentHevcSourceConfig } from "../media/torrent-probe.js";
import { originalSourceStreamEvidence } from "../../shared/media/source-video-evidence.js";
import { speechActivityWindow } from "../media/speech-activity.js";
import { extractTorrentSubtitle } from "../subtitles/embedded-subtitles.js";
import { downloadSubtitle, searchSubtitles } from "../subtitles/subtitle-search.js";
import { romanizeSubtitles } from "../subtitles/romanize.js";
import { searchLibraryArtwork, serveOptimizedPoster } from "../catalog/artwork.js";
import { catalogMeta, homeCatalog, searchCatalog } from "../catalog/catalog-api.js";
import { episodeArtwork } from "../catalog/episode-artwork.js";
import { searchStreams } from "../catalog/streams.js";
import { appUpdatesEndpoint } from "../app-updates/updates-api.js";
import { alignSubtitleTracks, processSubtitleTrack } from "../subtitles/subtitle-alignment.js";
import { handleStorageApi } from "../persistence/storage-api.js";
import { handleRecsApi } from "../recommendations/recs-api.js";
import { attachAndroidHealthProof } from "./server-identity.js";
import { hostReportContext } from "./report-host-context.js";

const startsWith = (prefix) => (pathname) => pathname.startsWith(prefix);

// A route that only takes POST; anything else is answered with 405.
const postOnly = (handler) => async (req, res) => {
  if (req.method !== "POST") return methodNotAllowed(res, ["POST"]);
  await handler(req, res);
  return true;
};

async function playbackDiagnosticsEndpoint(req, res, url) {
  if (req.method !== "GET" && req.method !== "POST") return methodNotAllowed(res, ["GET", "POST"]);
  const input = req.method === "POST" ? await readJsonBody(req, 1024) : null;
  const id = req.method === "GET" ? url.searchParams.get("session") : input?.session;
  if (typeof id !== "string" || !/^[0-9a-f-]{36}$/i.test(id) || !torrentSessions.has(id)) {
    json(res, 404, { error: "Playback session unavailable" });
    return true;
  }
  const session = torrentSessions.get(id);
  const fileIndex = req.method === "GET" ? playbackTrace.snapshot(id)?.fileIndex : Number(input?.fileIndex);
  if (req.method === "POST") {
    if (input?.action === "stop") playbackTrace.stop(id);
    else if (input?.action === "start" && Number.isInteger(fileIndex) && fileIndex >= 0 && session.torrent?.files?.[fileIndex]) playbackTrace.start(id, fileIndex);
    else { json(res, 400, { error: "Invalid playback trace request" }); return true; }
  }
  const trace = playbackTrace.snapshot(id, {
    torrent: session.torrent, file: session.torrent?.files?.[fileIndex], fileIndex,
  });
  json(res, 200, trace || { enabled: false });
  return true;
}

// The Windows launcher checks this before starting the app, so it never starts a second copy.
function healthEndpoint(req, res, url) {
  if (req.method !== "GET") return methodNotAllowed(res, ["GET"]);
  // Desktop and legacy callers still receive the same JSON. Only a child with
  // the private per-spawn environment key can sign an explicit Android probe.
  attachAndroidHealthProof(req, res, process.env.LVL_ANDROID_CHILD_SECRET);
  json(res, 200, {
    app: "language-video-learner",
    appId: fs.existsSync(path.join(root, "installed-app.json")) ? "lvl-public" : null,
    version: APP_VERSION, pid: process.pid, launcher: STARTED_BY_LAUNCHER,
    videoConversion: isVideoConversionAvailable(),
    ...(url?.searchParams.get("report")==="detailed" ? {reportContext:hostReportContext()} : {}),
  });
  return true;
}

async function calendarReleasesEndpoint(req, res, url) {
  if (req.method !== "GET") return methodNotAllowed(res, ["GET"]);
  const from = url.searchParams.get("from") || "";
  const to = url.searchParams.get("to") || "";
  const scope = url.searchParams.get("scope") || "list";
  const importedIds = recsStore.ratings()
    .filter((entry) => entry.source === "anilist" && /^anilist:\d+$/.test(String(entry.itemId || "")))
    .map((entry) => Number(entry.itemId.slice("anilist:".length)));
  // Browser Library can also contain manually linked titles absent from the
  // connected account. Both sources identify saved seasons for sequel lookup.
  const listedIds = String(url.searchParams.get("anilistIds") || "").slice(0, 3000)
    .split(",").filter((value) => /^[1-9]\d*$/.test(value)).map(Number);
  const anilistIds = [...importedIds, ...listedIds];
  const payload = await releaseCalendar.releases(from, to, {
    force: url.searchParams.get("refresh") === "1", anilistIds, scope,
  });
  json(res, 200, payload);
  return true;
}

async function animeDiscoverEndpoint(req, res, url) {
  if (req.method !== "GET") return methodNotAllowed(res, ["GET"]);
  try {
    const result = await animeDiscovery.discover(url.searchParams);
    // The client-ID request must not outlive the ID being saved.
    json(res, 200, result, { "Cache-Control": result.setup ? "no-store" : "private, max-age=60" });
  } catch (error) {
    // A status marks something the user can fix (a refused MyAnimeList client ID, a short search).
    json(res, error.status || 503, { error: error.message || "Anime discovery is temporarily unavailable", ...(error.code ? { code: error.code } : {}) });
  }
  return true;
}

// The MyAnimeList client ID for the Anime grid: { clientId } saves it once
// MyAnimeList accepts it, an empty one removes it.
async function animeMalClientIdEndpoint(req, res) {
  try {
    const body = await readJsonBody(req, 4096);
    json(res, 200, await animeDiscovery.setMalClientId(body?.clientId));
  } catch (error) {
    json(res, error.status || error.statusCode || 503, { error: error.message || "Could not save the client ID", ...(error.code ? { code: error.code } : {}) });
  }
}

// Body: { tickets: [discard tickets] }. Each ticket deletes one replaced
// download unless that download is in use again.
async function discardReplacedDownloadsEndpoint(req, res) {
  const body = await readJsonBody(req);
  const tickets = Array.isArray(body?.tickets) ? body.tickets.filter((t) => typeof t === "string").slice(0, 32) : null;
  if (!tickets) { json(res, 400, { error: "tickets must be a list" }); return; }
  const results = [];
  for (const ticket of tickets) results.push((await discardReplacedDownload(ticket)).status);
  json(res, 200, { results });
}

// A foreground adoption is not progress or a lease renewal. Only the opaque
// scoped media owner may subsequently be carried on media requests.
async function torrentMediaOwnerEndpoint(req, res, url, match) {
  if (req.method !== "POST") return methodNotAllowed(res, ["POST"]);
  let body;
  try {
    body = await readJsonBody(req, 1024);
  } catch (error) {
    if (!req.aborted && !res.destroyed && !res.writableEnded)
      json(res, error.statusCode === 413 ? 413 : 400, { error: "invalid_torrent_media_owner" });
    return true;
  }
  if (req.aborted || res.destroyed || res.writableEnded) return true;
  if (url.search || !body || typeof body !== "object" || Array.isArray(body)
      || Object.keys(body).sort().join(",") !== "fileIndex,generation,incarnation,leaseToken") {
    json(res, 400, { error: "invalid_torrent_media_owner" });
    return true;
  }
  const result = setTorrentMediaOwner(match[1], body);
  json(res, result.status, result.status === 200 ? result.payload : { error: result.error });
  return true;
}

// A single explicit owner transition, never a status/heartbeat renewal.
// The lease token stays in the bounded JSON body, not in a new media URL.
async function torrentPauseEndpoint(req, res, url, match) {
  if (req.method !== "POST") return methodNotAllowed(res, ["POST"]);
  let body;
  try {
    body = await readJsonBody(req, 1024);
  } catch (error) {
    if (!req.aborted && !res.destroyed && !res.writableEnded)
      json(res, error.statusCode === 413 ? 413 : 400, { error: "invalid_torrent_pause_transition" });
    return true;
  }
  if (req.aborted || res.destroyed || res.writableEnded) return true;
  if (url.search || !body || typeof body !== "object" || Array.isArray(body)
      || Object.keys(body).sort().join(",") !== "fileIndex,incarnation,leaseToken,paused,sequence") {
    json(res, 400, { error: "invalid_torrent_pause_transition" });
    return true;
  }
  // Revalidate the exact live incarnation and lease after the async body read.
  const result = setTorrentLeasePause(match[1], body);
  json(res, result.status, result.status === 200 ? result.payload : { error: result.error });
  return true;
}

async function torrentEndpoint(req, res, url, torrentMatch) {
  const [, id, fileIndex, fileAction] = torrentMatch;
  const session = getTorrentSession(id);
  if (!session) {
    json(res, 404, { error: "Torrent session not found or expired" });
    return true;
  }
  if (fileIndex !== undefined) {
    if (req.method !== "GET" && req.method !== "HEAD") return methodNotAllowed(res, ["GET", "HEAD"]);
    if (fileAction === "indexed" || fileAction === "indexed/status") {
      await serveIndexedSeek(req, res, session, Number(fileIndex), url, fileAction === "indexed/status");
      return true;
    }
    if (fileAction === "progressive/status" || fileAction === "progressive/events"
      || fileAction?.startsWith("progressive/window/")) {
      await serveProgressiveSeek(req, res, session, Number(fileIndex), url, fileAction === "progressive/status");
      return true;
    }
    if (fileAction === "remux-cache/window") {
      await serveRemuxWarmWindow(req,res,session,Number(fileIndex),url);
      return true;
    }
    if (fileAction === "transcode-start") {
      await copiedSeekOriginEndpoint(req, res, session, Number(fileIndex), url);
      return true;
    }
    if (fileAction === "metadata") {
      const original = url.searchParams.get("video") === "copy";
      if (req.method === "HEAD") {
        let cached = getCachedMediaProbe(session.id, Number(fileIndex));
        if (original && (!isCurrentNativeMediaProbe(session,Number(fileIndex),cached) || !originalSourceStreamEvidence(cached))) cached = null;
        res.writeHead(cached ? 200 : 404, {
          "Cache-Control": "no-store",
          ...(cached?.durationSeconds ? { "X-Media-Duration-Seconds": String(cached.durationSeconds) } : {}),
        });
        res.end();
      } else {
        const media = await probeTorrentFile(session, Number(fileIndex), {requireNative:original});
        if (req.aborted || res.destroyed || res.writableEnded) return true;
        if (original && (!isCurrentNativeMediaProbe(session,Number(fileIndex),media) || !originalSourceStreamEvidence(media))) {
          json(res,422,{error:"Original video stream identity is unavailable"}); return true;
        }
        const directAdmission = original ? await admitNativeDirectSource(session,Number(fileIndex),media,{
          leaseToken: url.searchParams.getAll("lease").length === 1 ? url.searchParams.get("lease") : null,
          incarnation: url.searchParams.getAll("incarnation").length === 1 ? url.searchParams.get("incarnation") : null,
        }) : null;
        if (req.aborted || res.destroyed || res.writableEnded) return true;
        if (original && !isCurrentNativeMediaProbe(session,Number(fileIndex),media)) {
          json(res,409,{error:"Original source owner retired"}); return true;
        }
        // Opt-in evidence only. Default metadata remains byte-for-byte the same;
        // saved/retired probes cannot mint proof or cause another FFprobe.
        const hevcConfigDiagnostic=url.searchParams.getAll("hevcConfig").length===1
          && url.searchParams.get("hevcConfig")==="diagnostic-v1";
        let sourceConfig=null;
        if(hevcConfigDiagnostic) {
          const proof=await acquireCurrentHevcSourceConfig(session,Number(fileIndex),media,{
            leaseToken:url.searchParams.getAll("lease").length===1?url.searchParams.get("lease"):null,
            incarnation:url.searchParams.getAll("incarnation").length===1?url.searchParams.get("incarnation"):null,
            isRequestCurrent:()=>!req.aborted&&!res.destroyed&&!res.writableEnded,
          });
          if(req.aborted||res.destroyed||res.writableEnded)return true;
          if(original&&!isCurrentNativeMediaProbe(session,Number(fileIndex),media)){
            json(res,409,{error:"Original source owner retired"});return true;
          }
          if(proof?.current()){
            const {current,...record}=proof;sourceConfig=record;
          }
        }
        // A null direct token does not invalidate the native metadata required
        // by an independently admitted, exact mapped MP4 copy/remux.
        const response=original ? {...media,originalDirectAdmission:directAdmission} : media;
        json(res, 200, hevcConfigDiagnostic?{...response,hevcSourceConfigDiagnostic:sourceConfig}:response, { "Cache-Control":"no-store", ...(media?.durationSeconds ? { "X-Media-Duration-Seconds": String(media.durationSeconds) } : {}) });
      }
      return true;
    }
    if (fileAction === "subtitle") {
      await extractTorrentSubtitle(req, res, session, Number(fileIndex), url);
      return true;
    }
    if (fileAction === "speech") {
      await speechActivityWindow(req, res, session, Number(fileIndex), url);
      return true;
    }
    if (fileAction === "transcode") {
      if (req.method === "HEAD") {
        const cached = getCachedMediaProbe(session.id, Number(fileIndex));
        res.writeHead(200, {
          "Content-Type": "video/mp4",
          "Accept-Ranges": "none",
          "Cache-Control": "no-store",
          ...(cached?.durationSeconds ? { "X-Media-Duration-Seconds": String(cached.durationSeconds) } : {}),
        });
        res.end();
      } else {
        await transcodeTorrentFile(req, res, session, Number(fileIndex), url);
      }
    } else {
      streamTorrentFile(req, res, session, Number(fileIndex), url);
    }
    return true;
  }
  if (req.method === "GET") {
    const mapFile = url.searchParams.get("file");
    const payload = sessionPayload(session);
    if (mapFile !== null && /^\d{1,4}$/.test(mapFile)) {
      const index = Number(mapFile);
      payload.fileMap = fileDownloadMap(session, index);
      // The client may name a byte offset, but only an actual open Range
      // reader covering that position qualifies for a piece observation.
      const requested = url.searchParams.get("offset");
      const offset = requested !== null && /^\d{1,16}$/.test(requested)
        && Number.isSafeInteger(Number(requested)) ? Number(requested) : null;
      payload.streamHealth = streamHealth.snapshot(session, {
        torrent: session.torrent, fileIndex: index, offset,
      });
    }
    json(res, 200, payload);
    return true;
  }
  if (req.method === "DELETE") {
    const flag = (name) => url.searchParams.get(name) === "1";
    const authority = await releaseTorrentSessionLease(id,
      url.searchParams.get("lease"), url.searchParams.get("incarnation"),
      { replaced: flag("replaced"), discard: flag("discard") });
    if (authority.status === 200) json(res, 200, authority.payload || {});
    else if (authority.status !== 204) json(res, authority.status, { error: authority.error });
    else { res.writeHead(204); res.end(); }
    return true;
  }
  return methodNotAllowed(res, ["GET", "DELETE"]);
}

// The routes, in order. The first one whose path matches answers, and its answer is final,
// except for a route marked `next`: when it doesn't take the request, the routes after it
// still may. A string path is the whole path, a function tests it, and a regular
// expression's match is passed to the handler.
const API_ROUTES = [
  { path: "/api/diagnostics/playback", handle: playbackDiagnosticsEndpoint },
  { path: "/api/health", handle: healthEndpoint },
  { path: startsWith("/api/app-updates/"), handle: appUpdatesEndpoint },
  { path: startsWith("/api/popup/"), handle: (req, res, url) => handlePopupApi(req, res, url) },
  { path: (p) => p === "/api/recs" || p.startsWith("/api/recs/") || p === "/api/ratings", handle: handleRecsApi },
  { path: "/api/calendar/releases", handle: calendarReleasesEndpoint },
  { path: "/api/app-state/bootstrap", handle: appStateBootstrapEndpoint },
  { path: (p) => p === "/api/app-state" || p.startsWith("/api/app-state/"), handle: appStateEndpoint },
  { path: (p) => p === "/api/storage" || p.startsWith("/api/storage/"),
    handle: async (req, res, url) => (await handleStorageApi(req, res, url)) || false },
  { path: "/api/torrents", handle: postOnly(createTorrentSession) },
  // Deletes downloads a client replaced, by the tickets their release returned.
  { path: "/api/torrents/discard", handle: postOnly(discardReplacedDownloadsEndpoint) },
  { path: /^\/api\/torrents\/([0-9a-f-]+)\/pause$/, handle: torrentPauseEndpoint },
  { path: /^\/api\/torrents\/([0-9a-f-]+)\/media-owner$/, handle: torrentMediaOwnerEndpoint },
  { path: /^\/api\/torrent-acquisitions\/([^/]+)$/, handle: async (req, res, _url, match) => {
    if (req.method !== "DELETE") return methodNotAllowed(res, ["DELETE"]);
    const result = await cancelTorrentAcquisition(match[1]);
    if (result.status === 204) { res.writeHead(204); res.end(); }
    else json(res, result.status, { error: result.error });
    return true;
  } },
  { path: /^\/api\/torrents\/([0-9a-f-]+)(?:\/files(?:\/(\d+)\/(stream|transcode|transcode-start|metadata|subtitle|speech|indexed|indexed\/status|progressive\/status|progressive\/events|progressive\/window\/[a-f0-9]{64}|remux-cache\/window))?)?$/,
    handle: torrentEndpoint },
  { path: "/api/subtitles/process", handle: postOnly(processSubtitleTrack) },
  { path: "/api/subtitles/align", handle: postOnly(alignSubtitleTracks) },
  // Older open player windows may still use these subtitle URLs after an update.
  { path: "/api/learning/subtitles/process", handle: postOnly(processSubtitleTrack) },
  { path: "/api/learning/subtitles/align", handle: postOnly(alignSubtitleTracks) },
  { path: "/api/subtitles/search", handle: postOnly(searchSubtitles) },
  { path: "/api/subtitles/download", handle: postOnly(downloadSubtitle) },
  { path: "/api/subtitles/romanize", handle: postOnly(romanizeSubtitles) },
  { path: "/api/images/search", handle: searchLibraryArtwork },
  { path: "/api/images/poster", handle: serveOptimizedPoster },
  { path: "/api/catalog/search", handle: searchCatalog },
  { path: "/api/catalog/home", handle: homeCatalog },
  { path: "/api/catalog/meta", handle: catalogMeta },
  { path: "/api/catalog/episode-artwork", handle: episodeArtwork },
  { path: "/api/streams", handle: searchStreams },
  { path: "/api/anime/discover", handle: animeDiscoverEndpoint },
  { path: "/api/anime/mal-client-id", handle: postOnly(animeMalClientIdEndpoint) },
];

export async function handleApi(req, res, url) {
  // Route ownership must not decide whether a mutation gets a local-origin
  // check. A newly added API endpoint is protected before its handler runs.
  if (localRequestRejected(req, res)) return true;
  for (const route of API_ROUTES) {
    const match = typeof route.path === "string" ? route.path === url.pathname
      : route.path instanceof RegExp ? route.path.exec(url.pathname) : route.path(url.pathname);
    if (!match) continue;
    const answer = await route.handle(req, res, url, match);
    if (!route.next) return answer;
    if (answer) return true;
  }
  return false;
}
