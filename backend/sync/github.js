// GitHub for sync: sign-in with GitHub's device flow (the user approves a short code at
// github.com/login/device; no secret is needed), the repositories LVL may use, and one
// repository (kept private) as sync storage (shared/sync/log.js):
//   list  -> one request (the branch's file tree), read -> the file's blob, write -> a commit.
// Renewal (the user's choice at setup): asking for "offline_access" gives a token that lasts
// 8 hours and renews itself with a refresh token (unused for 6 months, it ends); without it
// the token lasts until the user disconnects or revokes it.
import { syncCommitMessage } from "./presentation.js";
import { readBoundedResponse, discardResponseBody } from "../comics/response-body.js";
import { MAX_SYNC_FILE_BYTES } from "../../shared/sync/log.js";

const API = "https://api.github.com";
const LOGIN = "https://github.com/login";
const TIMEOUT_MS = 20_000;
const META_BYTES = 1024 * 1024;
const LIST_BYTES = 16 * 1024 * 1024;
// Base64, line breaks (including JSON escapes) and the small GitHub envelope.
const BLOB_RESPONSE_BYTES = 96 * 1024 * 1024;
const MAX_REPOSITORY_PAGES = 200;
const TOO_LARGE = "GitHub response exceeds its byte budget";
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"; // git's tree with no files

// status: GitHub's HTTP status. github: true tells LVL's own routes it was GitHub that answered.
export function githubError(message, status, code = "") {
  return Object.assign(new Error(message), { status, code, github: true });
}

export function createGitHub({ fetchImpl = fetch, api = API, login = LOGIN, userAgent = "LVL", maxBlobResponseBytes = BLOB_RESPONSE_BYTES, maxRepositoryPages = MAX_REPOSITORY_PAGES } = {}) {
  if (!Number.isSafeInteger(maxBlobResponseBytes) || maxBlobResponseBytes < 1 || maxBlobResponseBytes > BLOB_RESPONSE_BYTES)
    throw new RangeError("Invalid GitHub blob response budget");
  if (!Number.isSafeInteger(maxRepositoryPages) || maxRepositoryPages < 1 || maxRepositoryPages > MAX_REPOSITORY_PAGES)
    throw new RangeError("Invalid GitHub discovery page budget");
  async function readJson(response, maxBytes) {
    let bytes;
    try { bytes = await readBoundedResponse(response, maxBytes, TOO_LARGE); }
    catch (error) {
      if (error.message === TOO_LARGE) throw githubError(TOO_LARGE, 413, "too-large");
      throw error;
    }
    try {
      const data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
      if (!data || typeof data !== "object") throw new Error("Invalid JSON envelope");
      return data;
    }
    catch {
      if (!response.ok) return {};
      throw githubError("GitHub returned unreadable JSON", 502, "invalid-response");
    }
  }
  async function form(url, body) {
    const response = await fetchImpl(url, {
      method: "POST", signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { Accept: "application/json", "Content-Type": "application/json", "User-Agent": userAgent },
      body: JSON.stringify(body),
    });
    const data = await readJson(response, META_BYTES);
    if (!response.ok) throw githubError(data.error_description || `GitHub answered HTTP ${response.status}`, response.status, data.error || "");
    return data;
  }

  async function call(token, method, path, { body, etag } = {}) {
    const response = await fetchImpl(`${api}${path}`, {
      method, signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": userAgent,
        Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}), ...(etag ? { "If-None-Match": etag } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (response.status === 304) return { notModified: true, etag };
    const remaining = response.headers.get("x-ratelimit-remaining");
    if ((response.status === 403 || response.status === 429) && (remaining === "0" || response.headers.get("retry-after") || response.status === 429)) {
      await discardResponseBody(response);
      const retry = response.headers.get("retry-after");
      const seconds = retry && /^\d+$/.test(retry) ? Number(retry) * 1000
        : retry ? Date.parse(retry) - Date.now() : NaN;
      const reset = Number(response.headers.get("x-ratelimit-reset")) * 1000 - Date.now();
      const error = githubError("GitHub's request limit is reached; LVL tries again later", response.status, "rate-limited");
      error.retryAfterMs = Math.max(30_000, Math.min(15 * 60_000,
        Number.isFinite(seconds) && seconds > 0 ? seconds : Number.isFinite(reset) && reset > 0 ? reset : 5 * 60_000));
      throw error;
    }
    if (response.status === 401) {
      await discardResponseBody(response);
      throw githubError("The GitHub sign-in ended", 401, "signed-out");
    }
    const maxBytes = !response.ok ? META_BYTES : path.includes("/git/blobs/") ? maxBlobResponseBytes
      : path.includes("/git/trees/") || path.includes("per_page=") ? LIST_BYTES : META_BYTES;
    const data = await readJson(response, maxBytes);
    if (response.ok) return { data, etag: response.headers.get("etag") || "", link: response.headers.get("link") || "" };
    throw githubError(data.message || `GitHub answered HTTP ${response.status}`, response.status, response.status === 404 ? "not-found" : "");
  }

  const encodePath = (path) => path.split("/").map(encodeURIComponent).join("/");

  async function allPages(token, path, field, project, budget) {
    const entries = [];
    for (let page = 1; page <= 100; page += 1) {
      if (budget.remaining-- <= 0)
        throw githubError("GitHub repository discovery exceeds its total page budget; narrow repository access and retry", 502, "too-many-pages");
      const { data, link } = await call(token, "GET", `${path}${page > 1 ? `&page=${page}` : ""}`);
      const items = field ? data?.[field] : data;
      if (!Array.isArray(items) || items.length > 100)
        throw githubError("GitHub returned an unreadable repository list", 502, "invalid-list");
      // Retain only bounded fields needed by selection, not provider objects
      // with arbitrary metadata on every page.
      entries.push(...items.map(project));
      if (!/rel="next"/.test(link)) return entries;
    }
    throw githubError("GitHub's repository list is too long to search", 502, "too-many-pages");
  }

  return {
    // Step 1 of the device flow: a code for the user to enter at github.com/login/device.
    startDevice: ({ clientId, renew }) => form(`${login}/device/code`, { client_id: clientId, ...(renew ? { scope: "offline_access" } : {}) }),
    // Step 2, every `interval` seconds: { access_token, refresh_token?, expires_in? } or { error }.
    pollDevice: ({ clientId, deviceCode }) => form(`${login}/oauth/access_token`,
      { client_id: clientId, device_code: deviceCode, grant_type: "urn:ietf:params:oauth:grant-type:device_code" }),
    refresh: ({ clientId, refreshToken }) => form(`${login}/oauth/access_token`,
      { client_id: clientId, grant_type: "refresh_token", refresh_token: refreshToken }),
    user: async (token) => (await call(token, "GET", "/user")).data,
    // The repositories this sign-in may use: through LVL's GitHub App installations, or, for
    // a personal access token, the ones the token can see.
    async repositories(token, { app = true } = {}) {
      const budget = { remaining: maxRepositoryPages };
      if (!app) {
        return allPages(token, "/user/repos?per_page=100&sort=updated", null, repoOf, budget);
      }
      const installations = await allPages(token, "/user/installations?per_page=100", "installations", item => {
        if (!Number.isSafeInteger(item?.id) || item.id < 1)
          throw githubError("GitHub returned an unreadable installation ID", 502, "invalid-list");
        return item.id;
      }, budget);
      const repos = [];
      for (const id of new Set(installations)) {
        const page = await allPages(token, `/user/installations/${id}/repositories?per_page=100`, "repositories", repoOf, budget);
        if (repos.length + page.length > 10_000)
          throw githubError("GitHub's repository list is too long to search", 502, "too-many-pages");
        repos.push(...page);
      }
      return repos;
    },
    // A repository as sync storage. token(): the current token (it may renew between calls).
    storage({ token, owner, repo, destination = null, accountId = null, login = "", repositoryId = null }) {
      const base = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
      let branch = "";
      let bound = destination;
      let verified = null;
      let verifiedToken = null;
      let repositoryEtag = "";
      let headTag = "";
      let headSeen = null;
      const refuse = (message) => Object.assign(new Error(message), { status: 409, code: "sync_destination_changed" });
      const branchName = async (refresh = false) => {
        const currentToken = token();
        if (currentToken !== verifiedToken) {
          verified = null;
          verifiedToken = null;
          repositoryEtag = ""; headTag = ""; headSeen = null;
          const { data: user } = await call(currentToken, "GET", "/user");
          if (!Number.isSafeInteger(user?.id) || user.id < 1
            || (accountId != null ? user.id !== accountId : login && user.login?.toLowerCase() !== login.toLowerCase())
            || (bound && user.id !== bound.accountId))
            throw refuse("The GitHub account cannot be verified as the original sync account");
          verifiedToken = currentToken;
          verified = { accountId: user.id };
        }
        if (branch && !refresh && verified?.repositoryId) return branch;
        const answer = await call(currentToken, "GET", base, repositoryEtag ? { etag: repositoryEtag } : {});
        if (token() !== currentToken) throw refuse("The GitHub credentials changed during destination verification");
        if (answer.notModified) {
          if (!repositoryEtag || !verified?.repositoryId || !branch)
            throw refuse("GitHub did not return verifiable repository metadata");
          return branch;
        }
        // A same-name replacement, changed default branch, or public repo
        // must never inherit the previous destination's durable outbox.
        const meta = answer.data;
        if (meta?.private !== true || !Number.isSafeInteger(meta.id) || meta.id < 1
          || typeof meta.default_branch !== "string" || !meta.default_branch
          || meta.permissions?.push === false)
          throw refuse("The sync repository is public, unwritable, or its identity cannot be verified");
        const next = { accountId: verified.accountId, repositoryId: meta.id, branch: meta.default_branch };
        if ((repositoryId != null && next.repositoryId !== repositoryId)
          || (bound && (next.accountId !== bound.accountId || next.repositoryId !== bound.repositoryId || next.branch !== bound.branch)))
          throw refuse("The sync repository or its default branch changed; reconnect or migrate explicitly");
        bound = next;
        verified = next;
        repositoryEtag = answer.etag || "";
        branch = next.branch;
        return branch;
      };
      // After every file is deleted the branch points at git's empty tree, which the trees API answers with 404.
      const emptyBranch = async () => {
        try { return (await call(token(), "GET", `${base}/branches/${encodeURIComponent(await branchName())}`)).data?.commit?.commit?.tree?.sha === EMPTY_TREE; } catch { return false; }
      };
      const filesOf = tree => {
        if (tree?.truncated) throw githubError("The sync repository has too many files to list", 500, "too-large");
        if (!Array.isArray(tree?.tree) || tree.tree.length > 100_000)
          throw githubError("GitHub returned an unreadable file tree", 502, "invalid-list");
        const paths = new Set();
        if (tree.tree.some(item => {
          if (!["blob", "tree", "commit"].includes(item?.type)
            || typeof item.path !== "string" || !item.path || typeof item.sha !== "string" || !item.sha
            || paths.has(item.path)) return true;
          paths.add(item.path);
          return false;
        }))
          throw githubError("GitHub returned an incomplete file tree", 502, "invalid-list");
        return tree.tree.filter(item => item.type === "blob").map(item => ({ path: item.path, version: item.sha }));
      };
      return {
        async verifyDestination() {
          await branchName(true);
          return { ...verified };
        },
        // The branch's newest commit, as the storage's version: one small request, and when it
        // didn't change since the last call GitHub answers 304, which costs no request quota.
        async head() {
          let answer;
          let currentBranch = await branchName(true);
          try { answer = await call(token(), "GET", `${base}/git/ref/heads/${encodeURIComponent(currentBranch)}`, { etag: headTag }); }
          catch (error) {
            if (error.status !== 404 && error.status !== 409) throw error;
            const refreshed = await branchName(true);
            if (refreshed === currentBranch) return { version: "" };
            currentBranch = refreshed;
            answer = await call(token(), "GET", `${base}/git/ref/heads/${encodeURIComponent(currentBranch)}`);
          }
          if (answer.notModified && headTag && headSeen !== null) return { version: headSeen };
          if (typeof answer.data?.object?.sha !== "string" || !answer.data.object.sha)
            throw githubError("GitHub returned an unverifiable branch head", 502, "invalid-response");
          headTag = answer.etag || "";
          headSeen = String(answer.data?.object?.sha || "");
          return { version: headSeen };
        },
        async list() {
          let tree;
          let currentBranch = await branchName(true);
          try { tree = (await call(token(), "GET", `${base}/git/trees/${encodeURIComponent(currentBranch)}?recursive=1`)).data; } catch (error) {
            if (error.status === 404) {
              const refreshed = await branchName(true);
              if (refreshed !== currentBranch) {
                currentBranch = refreshed;
                tree = (await call(token(), "GET", `${base}/git/trees/${encodeURIComponent(currentBranch)}?recursive=1`)).data;
              }
            }
            if (tree) return filesOf(tree);
            // A new, empty repository has no tree yet.
            if (error.status === 409 && error.message === "Git Repository is empty.") return [];
            if (error.status === 404 && (await emptyBranch())) return [];
            if (error.status === 404) throw githubError(`LVL can't see ${owner}/${repo} on GitHub any more (removed, renamed, or no longer shared with LVL)`, 404, "not-found");
            throw error;
          }
          return filesOf(tree);
        },
        async read(path, version) {
          let data;
          try { ({ data } = await call(token(), "GET", `${base}/git/blobs/${encodeURIComponent(version)}`)); }
          catch (error) {
            if (error.code === "too-large") throw githubError("Sync blob exceeds its byte budget", 413, "not-sync-file");
            throw error;
          }
          if (typeof data?.content !== "string" || data.encoding !== "base64")
            throw githubError("GitHub returned an unreadable blob", 502, "invalid-response");
          if (data.size != null && (!Number.isSafeInteger(data.size) || data.size < 0))
            throw githubError("GitHub returned an unreadable blob size", 502, "invalid-response");
          if (data.size > MAX_SYNC_FILE_BYTES)
            throw githubError("Sync blob exceeds its byte budget", 413, "not-sync-file");
          const encoded = data.content.replace(/\s/g, "");
          const padding = encoded.endsWith("==") ? 2 : encoded.endsWith("=") ? 1 : 0;
          if (encoded.length % 4 || /[^A-Za-z0-9+/=]/.test(encoded)
            || (padding && encoded.indexOf("=") !== encoded.length - padding)
            || (!padding && encoded.includes("=")))
            throw githubError("GitHub returned malformed base64", 502, "invalid-response");
          if (Math.floor(encoded.length * 3 / 4) - padding > MAX_SYNC_FILE_BYTES)
            throw githubError("Sync blob exceeds its byte budget", 413, "not-sync-file");
          const bytes = Buffer.from(encoded, "base64");
          if (bytes.length > MAX_SYNC_FILE_BYTES)
            throw githubError("Sync blob exceeds its byte budget", 413, "not-sync-file");
          if (data.size != null && data.size !== bytes.length)
            throw githubError("GitHub returned an incomplete blob", 502, "invalid-response");
          try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
          catch { throw githubError("Sync blob is not readable UTF-8", 422, "not-sync-file"); }
        },
        async write(path, text, { version, beforeWrite } = {}) {
          if (typeof text !== "string" || Buffer.byteLength(text, "utf8") > MAX_SYNC_FILE_BYTES)
            throw githubError("Sync file exceeds its byte budget; local changes were retained", 413, "sync_record_too_large");
          const currentToken = token();
          const approvedBranch = await branchName(true);
          if (token() !== currentToken) throw refuse("The GitHub credentials changed before publication");
          beforeWrite?.();
          try {
            const { data } = await call(currentToken, "PUT", `${base}/contents/${encodePath(path)}`, {
              body: { message: syncCommitMessage(path, text), content: Buffer.from(text, "utf8").toString("base64"), branch: approvedBranch, ...(version ? { sha: version } : {}) },
            });
            if (typeof data?.content?.sha !== "string" || !data.content.sha)
              throw githubError("GitHub did not acknowledge the written file version", 502, "invalid-write");
            return data.content.sha;
          } catch (error) {
            if (error.status === 413 && error.code !== "too-large")
              throw githubError("GitHub refused the sync file size; local changes were retained", 413, "sync_record_too_large");
            if (error.status === 409 || error.status === 422) throw githubError(`${path} changed on GitHub`, error.status, "conflict");
            throw error;
          }
        },
      };
    },
  };
}

const repoOf = (repo) => {
  const owner = repo?.owner?.login, name = repo?.name, fullName = repo?.full_name ?? "";
  if (typeof owner !== "string" || !owner || owner.length > 256
    || typeof name !== "string" || !name || name.length > 256
    || typeof fullName !== "string" || fullName.length > 512
    || (repo.id != null && (!Number.isSafeInteger(repo.id) || repo.id < 1)))
    throw githubError("GitHub returned an unreadable repository entry", 502, "invalid-list");
  return { owner, name, private: repo.private === true, fullName, id: repo.id };
};
