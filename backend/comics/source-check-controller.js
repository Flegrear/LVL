import { randomBytes } from "node:crypto";
import { sourceCheckOrigin } from "./source-check-win32.js";

// One explicitly opened provider session per application. Never share browser
// credentials, or allow a provider response to select a different origin.
const error = (message, status = 503) => Object.assign(new Error(message), { status, code: "blocked" });
const origin = (source) => sourceCheckOrigin(new URL(source.baseUrl).href);
function identity(source, repo) {
  if (!source || source.theme !== "kagane" || source.readOnlyRepository
      || source.settings?.browser === "never" || source.settings?.baseUrl || source.movedTo
      || !source.version || source.baseUrl !== source.repoBaseUrl
      || (source.nsfw && !source.adult) || !repo?.enabled || repo.kind !== "mihon-repo") return null;
  // A repository-owned replacement can be opened directly at its current
  // origin, but never follows the previous origin or grants a redirect.
  const migration = source.migration;
  if (migration && (migration.sourceId !== source.id || migration.repositoryId !== source.repo
      || migration.revision !== source.version
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(migration.generation || ""))) return null;
  try {
    return JSON.stringify([source.id, source.repo, source.pkg, source.version, origin(source),
      source.lang, source.adult, source.settings, source.addedAt, repo.config.url, repo.addedAt, migration?.generation || ""]);
  } catch { return null; }
}

export function createSourceCheckController({ resolveSource, resolveRepo, startSession, idleMs = 90000 }) {
  let active = null, previous = null, quarantined = false;
  const key = (source) => identity(source, resolveRepo(source?.repo));
  const state = (item) => ({ sessionId: item.id, sourceId: item.sourceId, open: item.phase === "opening",
    manualCompleted: item.phase === "active", passed: false, active: item.phase === "active", error: item.error || "" });
  const empty = () => ({ open: false, passed: false, active: false, manualCompleted: false });
  function finish(item, receipt) {
    clearTimeout(item.timer);
    if (!receipt?.clean) quarantined = true;
    item.phase = "closed";
    item.error = item.error || (receipt?.clean ? "" : "Source check cleanup was not proven");
    previous = item;
    if (active === item) active = null;
  }
  function retire(item, reason) {
    if (!item || item.phase === "closing" || item.phase === "closed") return;
    item.phase = "closing"; item.error = reason; clearTimeout(item.timer);
    item.abort.abort();
    if (item.session) void item.session.stop(reason);
  }
  function current() {
    if (active && key(resolveSource(active.sourceId)) !== active.key) retire(active, "Source authority changed");
    return active;
  }
  function touch(item) {
    clearTimeout(item.timer);
    item.timer = setTimeout(() => retire(item, "Source check expired while idle"), idleMs);
    item.timer.unref?.();
  }
  function match(source, url) {
    const item = current();
    if (!item || item.phase !== "active" || key(source) !== item.key) return null;
    try { return new URL(url).origin === item.origin ? item : null; } catch { return null; }
  }
  return Object.freeze({
    supports(source) { return !quarantined && Boolean(key(source)); },
    async open(source, authority) {
      const sourceKey = key(source);
      if (!sourceKey || key(resolveSource(source.id)) !== sourceKey || quarantined
        || authority?.repo !== source.repo || authority?.url !== resolveRepo(source.repo)?.config?.url
        || !/^[a-f0-9]{64}$/.test(authority?.fingerprint || "")) throw error("The source repository is not verified");
      if (current()) throw error("Another source check is still open", 409);
      const item = { id: randomBytes(16).toString("hex"), sourceId: source.id,
        key: sourceKey, origin: new URL(source.baseUrl).origin, phase: "opening", abort: new AbortController() };
      active = item; previous = null;
      try {
        item.session = await startSession({ origin: item.origin + "/", transport: true, signal: item.abort.signal });
      } catch (failure) {
        // Launch failures do not authorize another process when ownership is uncertain.
        finish(item, { clean: false }); throw failure;
      }
      void item.session.closed.then((receipt) => finish(item, receipt), () => finish(item, null));
      if (item.phase === "closing") void item.session.stop(item.error);
      void item.session.sessionReady.then(() => {
        if (current() === item && item.phase === "opening") { item.phase = "active"; touch(item); }
      }, () => {});
      try { await item.session.ready; } catch (failure) { retire(item, "Source check could not open"); throw failure; }
      return state(item);
    },
    verifyState(id) {
      const item = current();
      return item && item.id === id ? state(item) : previous && previous.id === id ? state(previous) : empty();
    },
    cancel(id, sourceId) {
      const item = current();
      if (item && item.id === id && item.sourceId === sourceId) retire(item, "Source check cancelled");
      return item && item.id === id && item.sourceId === sourceId ? state(item) : empty();
    },
    uses(source, url) { return Boolean(match(source, url)); },
    sessionKey(source) { return match(source, source?.baseUrl)?.id || ""; },
    async request(url, options) {
      const item = match(options.verificationSource, url);
      if (!item) throw error("There is no active source check");
      touch(item);
      // The current origin and generation already matched the owned session.
      // No migration/redirect authority is transferred into the browser.
      const response = await item.session.request(url, { ...options, migration: null });
      if (current() !== item || item.phase !== "active") throw error("Source check expired or changed");
      touch(item); return response;
    },
    stop() { retire(active, "Source check stopped"); },
  });
}
