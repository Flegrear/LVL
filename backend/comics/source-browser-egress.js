// HTTPS egress component for a *separately OS-confined* source browser.
// The gateway listens only when explicitly started by a confinement owner.
// A proxy alone is NOT a sandbox: the caller must enforce that every browser
// process can reach only its private proxy, with no direct TCP/UDP or DNS.
import dns from "node:dns";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { Transform } from "node:stream";
import { checkUrl, safeLookup, sourceAddressPolicy } from "./remote-fetch.js";

const refusal = (message) => Object.assign(new Error(message), { code: "source-egress-denied", status: 403 });

function addressKey(value) {
  const text = String(value || "");
  if (net.isIP(text) === 4) return text;
  if (net.isIP(text) !== 6 || text.includes("%")) return "";
  // WHATWG canonicalizes IPv6 (including IPv4-mapped dotted literals).
  const canonical = new URL(`http://[${text}]/`).hostname.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]+):([0-9a-f]+)$/i.exec(canonical);
  if (mapped) {
    const a = parseInt(mapped[1], 16), b = parseInt(mapped[2], 16);
    return [a >> 8, a & 255, b >> 8, b & 255].join(".");
  }
  return canonical;
}

// CONNECT is authority-form, not a URL or arbitrary path. HTTPS only for
// this initial boundary: all current favorite providers use HTTPS.
export function browserTunnelAuthority(value) {
  if (typeof value !== "string" || value.length > 320
      || !/^(?:\[[0-9a-f:.]+\]|[a-z0-9.-]+):443$/i.test(value))
    throw refusal("Only HTTPS source tunnels on port 443 are allowed");
  const parsed = checkUrl(`https://${value}/`);
  const hostname = parsed.hostname.replace(/^\[|\]$/g, "");
  return { hostname, port: 443 };
}

// The resolver's result is the exact numeric endpoint handed to net.connect.
// No second DNS lookup, including for an attacker-controlled redirect host.
async function resolveBrowserEndpoints(authority, {
  lookup = dns.lookup, interfaces = os.networkInterfaces,
} = {}) {
  const { hostname, port } = browserTunnelAuthority(authority);
  const allowed = sourceAddressPolicy(interfaces);
  const literalFamily = net.isIP(hostname);
  if (literalFamily) {
    if (!allowed(hostname)) throw refusal("Local source endpoint refused");
    return [{ address: hostname, family: literalFamily, port }];
  }
  const answers = await new Promise((resolve, reject) =>
    safeLookup(lookup, allowed)(hostname, { all: true }, (error, values) =>
      error ? reject(refusal("Source hostname has no allowed public endpoint")) : resolve(values)));
  if (!answers.length) throw refusal("Source hostname has no allowed public endpoint");
  const unique = new Map(answers.map(({ address, family }) => [addressKey(address), { address, family, port }]));
  return [...unique.values()].slice(0, 8);
}

export async function resolveBrowserTunnel(authority, options) {
  return (await resolveBrowserEndpoints(authority, options))[0];
}

// One bounded tunnel connection. A caller may pipe browser bytes only after
// this promise resolves; TLS remains end-to-end between the browser and site.
// For tests, resolver and connector are injectable by trusted application code.
export async function openBrowserTunnel(authority, {
  lookup = dns.lookup, interfaces = os.networkInterfaces, connect = net.connect,
  timeoutMs = 10_000, signal,
} = {}) {
  const budget = Math.max(1, Math.min(Number(timeoutMs) || 10_000, 30_000));
  const deadline = AbortSignal.timeout(budget);
  const cancellation = signal ? AbortSignal.any([signal, deadline]) : deadline;
  cancellation.throwIfAborted();
  const endpoints = await new Promise((resolve, reject) => {
    const abort = () => reject(cancellation.reason);
    cancellation.addEventListener("abort", abort, { once: true });
    resolveBrowserEndpoints(authority, { lookup, interfaces }).then(resolve, reject)
      .finally(() => cancellation.removeEventListener("abort", abort));
    if (cancellation.aborted) abort();
  });
  cancellation.throwIfAborted();
  // Re-evaluate local interfaces just before connecting (e.g. VPN changed).
  const allowed = sourceAddressPolicy(interfaces);
  const candidates = endpoints.filter(endpoint => allowed(endpoint.address));
  if (!candidates.length)
    throw refusal("Local source endpoint refused");
  const endpoint = candidates[0];
  const admitted = new Set(candidates.map(item => addressKey(item.address)));
  return new Promise((resolve, reject) => {
    let socket;
    let settled = false;
    const cleanup = () => {
      cancellation.removeEventListener("abort", abort);
      socket?.removeListener("connect", connected);
      socket?.removeListener("error", failed);
      socket?.removeListener("close", closed);
    };
    const failed = error => {
      if (settled) return;
      settled = true;
      cleanup();
      socket?.destroy();
      reject(error);
    };
    const abort = () => failed(cancellation.reason);
    const closed = () => failed(refusal("Source connection closed before admission"));
    const connected = () => {
      if (settled) return;
      if (cancellation.aborted) return abort();
      const actual = socket.remoteAddress;
      if (!admitted.has(addressKey(actual)) || socket.remotePort !== endpoint.port
          || !sourceAddressPolicy(interfaces)(actual))
        return failed(refusal("Connected source endpoint did not match its admission"));
      settled = true;
      cleanup();
      resolve(socket);
    };
    try {
      // One DNS answer set, one bounded Happy Eyeballs connection. The
      // custom lookup returns only already-admitted numeric addresses.
      // A broken IPv6 route must not hide a working IPv4 source.
      socket = candidates.length === 1
        ? connect({ host: endpoint.address, family: endpoint.family, port: endpoint.port, autoSelectFamily: false })
        : connect({ host: browserTunnelAuthority(authority).hostname, port:endpoint.port,
          autoSelectFamily:true, autoSelectFamilyAttemptTimeout:250,
          lookup: (_host, opts, cb) => {
            const current = sourceAddressPolicy(interfaces);
            const list = candidates.filter(item => current(item.address) && (!opts.family || opts.family === item.family))
              .map(({address,family}) => ({address,family}));
            if (!list.length) return cb(refusal("No admitted source endpoints remain"));
            if (opts.all) cb(null,list);
            else cb(null,list[0].address,list[0].family);
          } });
      socket.once("connect", connected);
      socket.once("error", failed);
      socket.once("close", closed);
      cancellation.addEventListener("abort", abort, { once: true });
      if (cancellation.aborted) abort();
    } catch (error) { failed(error); }
  });
}

// Authenticated, bounded CONNECT gateway for the future native browser
// confinement owner. It is intentionally NOT started by createSourceBrowser.
// The private credential is passed only to trusted proxy authentication code,
// never to page scripts or a website's HTTP authentication challenge.
export function createBrowserEgressGateway({
  connectTunnel = openBrowserTunnel, maxTunnels = 12,
  maxBytes = 128 * 1024 * 1024, maxSessionBytes = 256 * 1024 * 1024,
  lifetimeMs = 120_000, idleMs = 20_000, sessionMs = 300_000,
} = {}) {
  const limit = Math.max(1, Math.min(Number(maxTunnels) || 12, 24));
  const byteLimit = Math.max(1024, Math.min(Number(maxBytes) || 128 * 1024 * 1024, 256 * 1024 * 1024));
  const lifetime = Math.max(1000, Math.min(Number(lifetimeMs) || 120_000, 180_000));
  const idle = Math.max(1000, Math.min(Number(idleMs) || 20_000, 60_000));
  const sessionLimit = Math.max(byteLimit, Math.min(Number(maxSessionBytes) || 256 * 1024 * 1024, 512 * 1024 * 1024));
  const sessionLifetime = Math.max(1000, Math.min(Number(sessionMs) || 300_000, 600_000));
  const password = randomBytes(32).toString("hex");
  const expected = Buffer.from("Basic " + Buffer.from("lvl:" + password).toString("base64"));
  const clients = new Set();
  const owners = new Set();
  let stopping = false;
  let started = false;
  let startup = null, closing = null, sessionTimer = null, sessionBytes = 0;
  const server = http.createServer({ maxHeaderSize:8192, headersTimeout:5000, requestTimeout:5000, connectionsCheckingInterval:1000 },
    (_req, res) => { res.writeHead(405, { Connection:"close" }); res.end(); });
  server.maxConnections = limit * 2;
  const headerTimeout = function() { this.destroy(); };
  server.on("connection", socket => {
    clients.add(socket);
    socket.once("close", () => clients.delete(socket));
    socket.on("error", () => socket.destroy());
    socket.setTimeout(5000, headerTimeout);
    if (stopping || socket.remoteAddress !== "127.0.0.1") socket.destroy();
  });
  server.on("upgrade", (_req, socket) => socket.destroy());
  server.on("clientError", (_error, socket) => socket.destroy());
  function reject(socket, status, extra = "") {
    if (!socket.destroyed) socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n${extra}\r\n`, () => socket.destroy());
  }
  server.on("connect", (req, client, head) => {
    client.pause();
    if (stopping || client.remoteAddress !== "127.0.0.1") return client.destroy();
    const supplied = Buffer.from(String(req.headers["proxy-authorization"] || ""));
    const authCount = req.rawHeaders.filter((_, i) => i % 2 === 0)
      .filter(name => name.toLowerCase() === "proxy-authorization").length;
    if (authCount !== 1 || supplied.length !== expected.length || !timingSafeEqual(supplied, expected))
      return reject(client, "407 Proxy Authentication Required", 'Proxy-Authenticate: Basic realm="LVL source browser"\r\n');
    try { browserTunnelAuthority(req.url); }
    catch { return reject(client, "403 Forbidden"); }
    if (owners.size >= limit || head.length > 16384) return reject(client, "503 Service Unavailable");
    if (sessionBytes >= sessionLimit) return reject(client, "429 Too Many Requests");
    const owner = { client, upstream:null, abort:new AbortController(), timer:null };
    owners.add(owner);
    let finished = false, bytes = 0;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(owner.timer);
      owners.delete(owner);
      owner.abort.abort();
      client.destroy();
      owner.upstream?.destroy();
    };
    client.once("close", finish);
    client.once("error", finish);
    client.removeListener("timeout", headerTimeout);
    client.setTimeout(idle, finish);
    owner.timer = setTimeout(finish, lifetime);
    owner.timer.unref?.();
    void (async () => {
      try {
        const upstream = await connectTunnel(req.url, { signal:owner.abort.signal });
        owner.upstream = upstream;
        if (finished || stopping || client.destroyed) { upstream.destroy(); return finish(); }
        upstream.once("error", finish);
        upstream.once("close", finish);
        upstream.setTimeout?.(idle, finish);
        const meter = () => {
          const stream = new Transform({
            transform(chunk, _encoding, callback) {
              bytes += chunk.length;
              sessionBytes += chunk.length;
              if (bytes > byteLimit || sessionBytes > sessionLimit) callback(refusal("Source tunnel byte limit exceeded"));
              else callback(null, chunk);
            },
          });
          stream.once("error", finish);
          return stream;
        };
        if (head.length > byteLimit || sessionBytes + head.length > sessionLimit) return finish();
        bytes += head.length;
        sessionBytes += head.length;
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) upstream.write(head);
        client.pipe(meter()).pipe(upstream);
        upstream.pipe(meter()).pipe(client);
        client.resume();
      } catch {
        if (!finished && !client.destroyed) {
          // No upstream response or proxy credentials are reflected to the page.
          reject(client, "502 Bad Gateway");
          // Release only after the rejection closes; the lifetime still bounds it.
        } else finish();
      }
    })();
  });
  const stop = () => {
    if (closing) return closing;
    stopping = true;
    clearTimeout(sessionTimer);
    for (const owner of owners) {
      owner.abort.abort();
      owner.upstream?.destroy();
    }
    for (const client of clients) client.destroy();
    closing = (async () => {
      await startup?.catch(() => {});
      if (server.listening) await new Promise(resolve => server.close(resolve));
    })();
    return closing;
  };
  return Object.freeze({
    async start() {
      if (started || stopping) throw Error("Source gateway is single-use");
      started = true;
      startup = new Promise((resolve,reject) => {
        server.once("error", reject);
        server.listen(0,"127.0.0.1",() => { server.removeListener("error",reject); resolve(); });
      });
      await startup;
      if (stopping) throw refusal("Source gateway stopped before admission");
      sessionTimer = setTimeout(() => void stop(), sessionLifetime);
      sessionTimer.unref?.();
      return { host:"127.0.0.1", port:server.address().port, username:"lvl", password };
    },
    stop,
  });
}
