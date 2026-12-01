// Sites behind a browser check (Cloudflare). LVL's own requests always go through
// the hardened Node transport (remote-fetch.js), which checks every redirect and
// the address each socket uses. On Windows, a person can pass a site's check in
// LVL's check window; LVL then adds that window's cookies and user agent to its
// requests to that site (source-check-window.js).

import fs from "node:fs";
import path from "node:path";
import { checkUrl } from "./remote-fetch.js";
import { createSourceCheckController } from "./source-check-controller.js";
import { startWindowsSourceCheck, windowsCheckBundle } from "./source-check-win32.js";
import { checkWindowBundle, createCookieCheckController, startCheckWindow } from "./source-check-window.js";

const isolatedControllers = new WeakSet();
// Check windows whose passed sites LVL reaches with that window's cookies.
const cookieControllers = new WeakSet();

// Retained for callers that imported the previous browser cooldown constant.
export const BLOCKED_MS = 10 * 60_000;

export function findBrowser(env = process.env) {
  const roots = [env["ProgramFiles(x86)"], env.ProgramFiles, env.LOCALAPPDATA].filter(Boolean);
  const candidates = [env.LVL_SOURCE_BROWSER, ...roots.flatMap((root) => [
    path.join(root, "Microsoft", "Edge", "Application", "msedge.exe"),
    path.join(root, "Google", "Chrome", "Application", "chrome.exe"),
    path.join(root, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
  ])].filter(Boolean);
  return candidates.find((file) => { try { return fs.statSync(file).isFile(); } catch { return false; } }) || null;
}

// Client hints for the user agent: the brands a normal Edge/Chrome window sends
// ("HeadlessChrome" is a brand checks look for). null when the version is unknown.
export function userAgentMetadata(userAgent) {
  const full = /Chrome\/(\d+)\.([\d.]+)/.exec(String(userAgent || ""));
  if (!full) return null;
  const major = full[1];
  const fullVersion = `${full[1]}.${full[2]}`;
  const edge = /Edg\/([\d.]+)/.exec(userAgent);
  const brand = edge ? { brand: "Microsoft Edge", major: edge[1].split(".")[0], full: edge[1] } : { brand: "Google Chrome", major, full: fullVersion };
  return {
    brands: [{ brand: "Chromium", version: major }, { brand: brand.brand, version: brand.major }, { brand: "Not?A_Brand", version: "99" }],
    fullVersionList: [{ brand: "Chromium", version: fullVersion }, { brand: brand.brand, version: brand.full }, { brand: "Not?A_Brand", version: "99.0.0.0" }],
    fullVersion: brand.full, platform: /Windows/.test(userAgent) ? "Windows" : /Mac OS/.test(userAgent) ? "macOS" : "Linux", platformVersion: "10.0.0",
    architecture: "x86", bitness: "64", model: "", mobile: false, wow64: false,
  };
}

const protectedSiteError = () => Object.assign(
  new Error("This site requires a browser check that LVL can't complete. Try another source."),
  { status: 502, code: "blocked" },
);

// Only LVL's own check windows are trusted, never an arbitrary executable or
// adapter. On Windows that is the ordinary check window (source-check-window.js);
// the older OS-confined session is used only where that window is missing.
export function createSourceBrowser({ dir, executable, resolveSource, resolveRepo, startWindow, log } = {}) {
  void dir;
  const owners = typeof resolveSource === "function" && typeof resolveRepo === "function";
  const window = executable === undefined && owners && typeof startWindow !== "function" && checkWindowBundle();
  // startWindow: tests pass a stand-in for the window process.
  if (owners && (window || typeof startWindow === "function")) {
    const controller = createCookieCheckController({ resolveSource, resolveRepo, ...(log ? { log } : {}),
      startWindow: window ? (options) => startCheckWindow({ ...options, helper: window }) : startWindow });
    cookieControllers.add(controller);
    return controller;
  }
  // An arbitrary executable or adapter's available flag is not an isolation proof.
  const helper = executable === undefined && windowsCheckBundle();
  if (helper && owners) {
    const controller = createSourceCheckController({ resolveSource, resolveRepo,
      startSession: (options) => startWindowsSourceCheck({ ...options, helper }) });
    isolatedControllers.add(controller);
    return controller;
  }
  const refuse = async (url, options = {}) => {
    options.signal?.throwIfAborted();
    checkUrl(url);
    throw protectedSiteError();
  };
  return Object.freeze({
    available: false,
    request: refuse,
    openVisible: refuse,
    siteCookies: refuse,
    stop() {},
    running: () => false,
    checkOpen: () => false,
    verifyState: () => ({ open: false, passed: false }),
  });
}

// The hardened Node remote transport validates each redirect and the address
// actually used by each socket. Do not swap it for a separately resolving
// browser or silently retry via Chromium after a verification failure.
export function withBrowserFallback(remote, browser, { checkHost, isBotCheck } = {}) {
  void checkHost; // DNS-only prechecks cannot authorize a browser connection.
  const challenged = typeof isBotCheck === "function" ? isBotCheck : () => false;
  const isolated = isolatedControllers.has(browser);
  const passes = cookieControllers.has(browser);
  const refuse = (url, signal) => {
    signal?.throwIfAborted();
    checkUrl(url);
    throw protectedSiteError();
  };
  // A site that still answers with its check: the window for it is open (the
  // person isn't done yet), or it needs one.
  const refuseFor = (source, url, signal) => {
    signal?.throwIfAborted();
    checkUrl(url);
    if (passes && browser.checkOpenFor(source))
      throw Object.assign(new Error("Finish the site's check in its window, then select Done there."), { status: 409, code: "check-open" });
    if (passes && browser.supports(source))
      throw Object.assign(new Error("This site asks for a browser check. Select Verify to complete it."), { status: 502, code: "blocked" });
    throw protectedSiteError();
  };
  return {
    async request(url, options = {}) {
      options.signal?.throwIfAborted();
      checkUrl(url);
      const mode = options.browser || "auto";
      if (passes && mode !== "never") {
        const pass = browser.credentials(options.verificationSource, url);
        if (pass) {
          // Same transport and rules; only the site's own cookies and the
          // check window's user agent are added (same-origin only, as always).
          const response = await remote.request(url, { ...options,
            cookies: [options.cookies, pass.cookie].filter(Boolean).join("; "),
            headers: { ...options.headers, "User-Agent": pass.userAgent } });
          options.signal?.throwIfAborted();
          if (!challenged(response)) return response;
          // The site no longer accepts what the check passed.
          browser.forget(pass.id, response.status);
          refuseFor(options.verificationSource, url, options.signal);
        }
      }
      if (isolated && mode !== "never" && browser.uses(options.verificationSource, url)) {
        const response = await browser.request(url, options);
        if (challenged(response)) refuse(url, options.signal);
        return response;
      }
      if (mode === "always") refuseFor(options.verificationSource, url, options.signal);
      const response = await remote.request(url, options);
      options.signal?.throwIfAborted();
      if (mode === "never" || !challenged(response)) return response;
      // A site blocked the public-socket transport. Do not try an unverified
      // browser with independent DNS/redirect/subresource destinations.
      refuseFor(options.verificationSource, url, options.signal);
    },
    // Requests still go through LVL's transport after a cookie check.
    usesBrowser: (source) => isolated && browser.uses(source, source?.baseUrl),
    sessionKey: (source) => isolated || passes ? browser.sessionKey(source) : "",
    supportsVerification: isolated || passes,
    supportsVerificationFor: (source) => (isolated || passes) && browser.supports(source),
    async openCheck(source, authority = {}) {
      if (isolated || passes) return browser.open(source, authority);
      refuse(typeof source === "string" ? source : source?.baseUrl, authority.signal);
    },
    cancelCheck: (sessionId, sourceId) => isolated || passes ? browser.cancel(sessionId, sourceId) : { open: false, passed: false },
    // A read-only status report does not authorize any browser navigation.
    verifyState: (sessionId) => browser?.verifyState?.(sessionId) || { open: false, passed: false },
    // For the extension runner: what the check window passed for this site.
    async siteCookies(url, options = {}) {
      options.signal?.throwIfAborted();
      checkUrl(url);
      if (passes) return browser.siteCookies(url, options.verificationSource);
      refuse(url, options.signal);
    },
    stop: () => browser?.stop?.(),
  };
}
