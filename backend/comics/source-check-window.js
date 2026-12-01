// Sites behind a browser check (Cloudflare), on Windows: when someone selects
// Verify, LVL opens an ordinary WebView2 window (LVL-SourceCheck.exe) on the
// site. The person passes the site's own check there and selects Done. LVL then
// keeps that site's cookies and the window's user agent in memory, and sends
// them with its own requests to the same origin, as Mihon does on Android.
// LVL's requests keep every public-address rule of remote-fetch.js; only the
// check window itself is a normal, unconfined browser.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { randomBytes } from "node:crypto";
import { sourceCheckOrigin } from "./source-check-win32.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const FILES = ["LVL-SourceCheck.exe", "Microsoft.Web.WebView2.Core.dll", "Microsoft.Web.WebView2.WinForms.dll", "WebView2Loader.dll"];
const MAX_COOKIES = 64, MAX_COOKIE_TEXT = 4096, MAX_LINE = 512 * 1024, RECENT = 8;
const failure = (message, status, code) => Object.assign(new Error(message), { status, code });
const unavailable = (message) => failure(message, 503, "source-check-unavailable");
const checkOpen = () => failure("Finish the site's check in its window, then select Done there.", 409, "check-open");
const notVerified = () => failure("This site requires a browser check. Select Verify to complete it.", 502, "blocked");

export function checkWindowBundle(root = ROOT, platform = process.platform) {
  if (platform !== "win32") return null;
  for (const relative of ["runtime/source-browser", "build/source-browser"]) {
    const dir = path.join(root, relative);
    if (FILES.every((name) => { try { return fs.lstatSync(path.join(dir, name)).isFile(); } catch { return false; } }))
      return path.join(dir, FILES[0]);
  }
  return null;
}

// Header-safe text: no control characters, and nothing that ends a cookie.
const plain = (value, max) => typeof value === "string" && value.length <= max && !/[\0-\x1f\x7f;]/.test(value);

// The cookies the window exported, kept only when they belong to the site's
// host (or a parent domain of it) and can't change the header they go into.
export function cleanCookies(list, origin, now = Date.now()) {
  const host = new URL(origin).hostname;
  const cookies = [];
  for (const item of Array.isArray(list) ? list : []) {
    if (cookies.length >= MAX_COOKIES) break;
    if (!item || typeof item !== "object") continue;
    const { name, value, path: cookiePath = "/" } = item;
    const domain = String(item.domain || "").toLowerCase();
    const bare = domain.replace(/^\./, "");
    const expires = Number(item.expires) || 0;
    if (!plain(name, 256) || !name || /[\s=,"]/.test(name) || !plain(value, MAX_COOKIE_TEXT)
      || !plain(cookiePath, 1024) || !cookiePath.startsWith("/")
      || !bare.includes(".") || !(host === bare || host.endsWith(`.${bare}`))
      || !Number.isFinite(expires) || expires < 0 || (expires && expires * 1000 <= now)) continue;
    cookies.push({ name, value, domain, path: cookiePath, expires, secure: item.secure === true, httpOnly: item.httpOnly === true,
      hostOnly: !domain.startsWith(".") });
  }
  return cookies;
}

export function cleanUserAgent(value) {
  return typeof value === "string" && value.length <= 512 && /^Mozilla\/5\.0 [\x20-\x7e]+$/.test(value) ? value : "";
}

// Cookie path matching (RFC 6265 5.1.4).
const pathMatches = (requestPath, cookiePath) => requestPath === cookiePath
  || (requestPath.startsWith(cookiePath) && (cookiePath.endsWith("/") || requestPath[cookiePath.length] === "/"));

export function cookieHeader(cookies, url, now = Date.now()) {
  return cookies.filter((cookie) => (!cookie.expires || cookie.expires * 1000 > now)
    && (!cookie.secure || url.protocol === "https:") && pathMatches(url.pathname || "/", cookie.path))
    .map((cookie) => `${cookie.name}=${cookie.value}`).join("; ");
}

// The extension runner takes Set-Cookie lines (OkHttp's Cookie.parse).
export function setCookieLines(cookies, now = Date.now()) {
  return cookies.filter((cookie) => !cookie.expires || cookie.expires * 1000 > now).map((cookie) => [
    `${cookie.name}=${cookie.value}`, cookie.hostOnly ? "" : `Domain=${cookie.domain.replace(/^\./, "")}`, `Path=${cookie.path}`,
    cookie.secure ? "Secure" : "", cookie.httpOnly ? "HttpOnly" : "",
    cookie.expires ? `Expires=${new Date(cookie.expires * 1000).toUTCString()}` : "",
  ].filter(Boolean).join("; "));
}

// One check window. ready: the window is up; done: { userAgent, cookies } after
// Done; closed: { result, profileRemoved } once the process has gone.
export function startCheckWindow({ origin, helper = checkWindowBundle(), probe = false, spawnImpl = spawn,
  startupMs = 30_000, lifetimeMs = 330_000, retireMs = 12_000, now = Date.now } = {}) {
  origin = sourceCheckOrigin(origin);
  if (probe && origin !== "https://example.com/") throw unavailable("The automatic check only opens example.com");
  if (!helper) throw unavailable("The source check window isn't installed");
  // Not windowsHide: that would hide the window the person has to use.
  const child = spawnImpl(helper, [Buffer.from(origin).toString("base64"), ...(probe ? ["--probe"] : [])],
    { windowsHide: false, stdio: ["pipe", "pipe", "pipe"] });
  let readyResolve, readyReject, doneResolve, doneReject, closedResolve;
  const ready = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
  const done = new Promise((resolve, reject) => { doneResolve = resolve; doneReject = reject; });
  const closed = new Promise((resolve) => { closedResolve = resolve; });
  ready.catch(() => {}); done.catch(() => {});
  let frame = "", receipt = null, problem = "", exited = false, stopping = false, killTimer = null, startTimer = null, lifetimeTimer = null;
  const decoder = new StringDecoder("utf8");
  function stop(reason = "The check window was closed") {
    if (!stopping && !exited) {
      stopping = true; problem ||= reason;
      try { child.stdin.end("STOP\n"); } catch {}
      killTimer = setTimeout(() => { if (!exited) try { child.kill(); } catch {} }, retireMs);
      killTimer.unref?.();
    }
    return closed;
  }
  const fail = (reason) => { problem ||= reason; readyReject(unavailable(problem)); doneReject(unavailable(problem)); void stop(problem); };
  function receive(line) {
    let message;
    try { message = JSON.parse(line); } catch { fail("The check window sent something unreadable"); return; }
    if (message?.native === "ready") { clearTimeout(startTimer); readyResolve(); return; }
    if (message?.native === "done") {
      const userAgent = cleanUserAgent(message.userAgent);
      if (!userAgent || message.origin !== new URL(origin).origin) { fail("The check window's answer doesn't match the site"); return; }
      doneResolve({ userAgent, cookies: cleanCookies(message.cookies, origin, now()) });
      return;
    }
    if (message?.native === "closed" && !receipt) {
      receipt = { result: Number(message.result), profileRemoved: message.profileRemoved === true };
      return;
    }
    fail("The check window sent an unexpected message");
  }
  child.stdout.on("data", (chunk) => {
    frame += decoder.write(chunk);
    let at;
    while ((at = frame.indexOf("\n")) !== -1) {
      const line = frame.slice(0, at).replace(/\r$/, ""); frame = frame.slice(at + 1);
      if (line) receive(line);
    }
    if (frame.length > MAX_LINE) { frame = ""; fail("The check window's answer is too large"); }
  });
  child.stdout.on("error", () => fail("The check window's output failed"));
  child.stderr?.on("data", () => {}); // nothing from the page goes into LVL's logs
  child.stderr?.on("error", () => {});
  child.stdin.on("error", () => {});
  startTimer = setTimeout(() => fail("The check window didn't open in time"), startupMs);
  lifetimeTimer = setTimeout(() => fail("The check window expired"), lifetimeMs);
  startTimer.unref?.(); lifetimeTimer.unref?.();
  const finish = (code) => {
    if (exited) return;
    exited = true;
    clearTimeout(startTimer); clearTimeout(lifetimeTimer); clearTimeout(killTimer);
    const reason = problem || "The check window closed before Done";
    readyReject(unavailable(reason)); doneReject(unavailable(reason));
    closedResolve({ code, result: receipt?.result ?? null, profileRemoved: receipt?.profileRemoved === true, error: problem });
  };
  child.once("error", () => { problem ||= "The check window couldn't start"; finish(null); });
  child.once("close", (code) => finish(code));
  return Object.freeze({ origin, ready, done, closed, stop });
}

// A check is offered for a favorite from an enabled repository, read at that
// repository's own address (not a custom or moved one), whose settings allow
// the browser. Returns the site's origin, or "".
function checkOrigin(source, repo) {
  if (!source || source.readOnlyRepository || source.settings?.browser === "never" || source.settings?.baseUrl
    || source.movedTo || !source.version || !source.baseUrl || source.baseUrl !== source.repoBaseUrl
    || (source.nsfw && !source.adult) || !repo?.enabled || repo.kind !== "mihon-repo") return "";
  try { return new URL(sourceCheckOrigin(`${new URL(source.baseUrl).origin}/`)).origin; } catch { return ""; }
}

// The checks people open, and what each one passed: per site (origin), its
// cookies and the window's user agent, in memory only. One window at a time.
// log: one line per pass and per refused pass (cookie names only, never values).
export function createCookieCheckController({ resolveSource, resolveRepo, startWindow, now = Date.now, log = (line) => console.log(line) }) {
  const passes = new Map(); // origin -> { id, origin, userAgent, cookies, at }
  const recent = new Map(); // check id -> the open check and the last few ended ones
  let open = null;
  const originOf = (source) => checkOrigin(source, resolveRepo(source?.repo));
  const empty = () => ({ open: false, passed: false, active: false, manualCompleted: false });
  const state = (item) => {
    const usable = item.phase === "done" && passes.get(item.origin)?.id === item.id;
    return { sessionId: item.id, sourceId: item.sourceId, open: item.phase === "open",
      manualCompleted: item.phase === "done", active: usable, passed: usable, error: item.error };
  };
  function live(origin) {
    const pass = origin ? passes.get(origin) : null;
    if (!pass) return null;
    const cookies = pass.cookies.filter((cookie) => !cookie.expires || cookie.expires * 1000 > now());
    // Every cookie it got has expired: the site will ask again.
    if (pass.cookies.length && !cookies.length) { passes.delete(origin); return null; }
    pass.cookies = cookies;
    return pass;
  }
  const end = (item, phase, error = "") => {
    if (item.phase !== "open") return;
    item.phase = phase; item.error = error;
    if (open === item) open = null;
  };
  const targetOf = (source, url) => {
    const origin = originOf(source);
    try { return origin && new URL(url).origin === origin ? { origin, url: new URL(url) } : null; } catch { return null; }
  };
  return Object.freeze({
    supports: (source) => Boolean(originOf(source)),
    async open(source, authority = {}) {
      const origin = originOf(source);
      const owner = source ? resolveSource(source.id) : null;
      if (!origin || !owner || originOf(owner) !== origin || authority.repo !== source.repo
        || authority.url !== resolveRepo(source.repo)?.config?.url || !/^[a-f0-9]{64}$/.test(authority.fingerprint || ""))
        throw failure("The source repository is not verified", 503, "blocked");
      if (open) throw failure("Another source check is still open", 409, "check-open");
      const item = { id: randomBytes(16).toString("hex"), sourceId: String(source.id), origin, phase: "open", error: "", window: null };
      open = item;
      recent.set(item.id, item);
      while (recent.size > RECENT) recent.delete(recent.keys().next().value);
      try { item.window = await startWindow({ origin: `${origin}/` }); } catch (error) { end(item, "closed", error.message); throw error; }
      item.window.done.then((pass) => {
        if (item.phase !== "open") return;
        passes.set(origin, { id: item.id, origin, userAgent: pass.userAgent, cookies: pass.cookies, at: now() });
        log(`Source check: ${new URL(origin).host} passed with ${pass.cookies.length} cookie(s)${pass.cookies.length ? ` (${pass.cookies.map((cookie) => cookie.name).join(", ")})` : ""}`);
        end(item, "done");
      }, (error) => end(item, "closed", error?.message || "The check window closed before Done"));
      void item.window.closed.then((receipt) => {
        if (receipt && !receipt.profileRemoved) log("Source check: the check window's temporary profile could not be removed");
        end(item, "closed", receipt?.error || "The check window closed before Done");
      });
      try { await item.window.ready; } catch (error) {
        void item.window.stop();
        end(item, "closed", error.message);
        throw failure(error.message, 503, "source-check-unavailable");
      }
      return state(item);
    },
    verifyState(id) {
      const item = recent.get(String(id || ""));
      return item ? state(item) : empty();
    },
    // Closing the dialog closes an open window. A finished check is left as it
    // is: the site's own answers decide whether its pass still works (forget).
    cancel(id, sourceId) {
      const item = recent.get(String(id || ""));
      if (!item || item.sourceId !== String(sourceId || "")) return empty();
      if (item.phase === "open") { void item.window?.stop("Source check cancelled"); end(item, "cancelled", "Source check cancelled"); }
      return state(item);
    },
    checkOpenFor: (source) => Boolean(open && open.origin === originOf(source)),
    // { id, cookie (the Cookie header for url), userAgent } for a request to a
    // verified site's own origin; null otherwise.
    credentials(source, url) {
      const target = targetOf(source, url);
      const pass = target && live(target.origin);
      return pass ? { id: pass.id, userAgent: pass.userAgent, cookie: cookieHeader(pass.cookies, target.url, now()) } : null;
    },
    // For the extension runner (Set-Cookie lines), which keeps them in its own client.
    siteCookies(url, source) {
      const target = targetOf(source, url);
      if (target && open?.origin === target.origin) throw checkOpen();
      const pass = target && live(target.origin);
      if (!pass) throw notVerified();
      return { cookies: setCookieLines(pass.cookies, now()), userAgent: pass.userAgent };
    },
    // The site answered a request that carried the pass with its check again.
    forget(id, status = 0) {
      for (const [origin, pass] of passes) {
        if (pass.id !== id) continue;
        passes.delete(origin);
        log(`Source check: ${new URL(origin).host} still asks for its check after Done${status ? ` (HTTP ${status})` : ""}; the pass was dropped`);
      }
    },
    sessionKey: (source) => live(originOf(source))?.id || "",
    stop() {
      if (open) { void open.window?.stop("LVL stopped"); end(open, "cancelled", "LVL stopped"); }
      passes.clear();
    },
  });
}
