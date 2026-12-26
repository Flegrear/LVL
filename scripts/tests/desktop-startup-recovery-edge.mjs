// Opt-in: node scripts/tests/desktop-startup-recovery-edge.mjs
// Add --slow for missing-piece and 145 s conversion-deadline cases. Requires
// Edge (or EDGE_PATH), puppeteer-core and ffmpeg-static. No external media.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fork, execFileSync } from "node:child_process";
import { Readable } from "node:stream";
import { once } from "node:events";
import { fileURLToPath, pathToFileURL } from "node:url";
import puppeteer from "puppeteer-core";
import ffmpeg from "ffmpeg-static";

const self = fileURLToPath(import.meta.url), root = path.resolve(path.dirname(self), "../..");
const id = "23456789-abcd-4234-8234-123456789abc";
const hash = id.replaceAll("-", "").padEnd(40, "a"), magnet = "magnet:?xt=urn:btih:" + hash;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function startFixture(scenario) {
  // Inject only the torrent file and its availability. HTTP range streaming,
  // session adoption, source recovery, the browser decoder and FFmpeg are real.
  const nativeFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => ["127.0.0.1", "localhost", "[::1]"].includes(new URL(input).hostname)
    ? nativeFetch(input, init) : Promise.resolve(new Response(null, { status: 503 }));
  const { torrentSessions } = await import(pathToFileURL(path.join(root, "server.js")));
  const data = await fs.readFile(process.env.LVL_FIXTURE_VIDEO), piece = 16384;
  let started = 0, reads = 0, released = false;
  const waitMs = scenario === "delay" ? 12_500 : scenario === "deadline" ? 145_000 : 0;
  const available = () => released || (waitMs ? started > 0 && Date.now() - started >= waitMs
    : scenario === "exhaust" ? false : reads > 2 || scenario === "codec");
  const file = { name: "Synthetic.mp4", path: "Synthetic.mp4", length: data.length, offset: 0, done: false,
    get downloaded() { return available() ? data.length : data.length - piece; },
    get progress() { return this.downloaded / data.length; },
    createReadStream({ start = 0, end = data.length - 1 } = {}) {
      started ||= Date.now(); ++reads;
      let timer;
      const stream = new Readable({ read() {}, destroy(error, callback) { clearTimeout(timer); callback(error); } });
      if (!waitMs && !available()) {
        if (scenario === "partial") stream.push(data.subarray(start, Math.min(end + 1, start + 512)));
        timer = setTimeout(() => stream.destroy(new Error("Synthetic source read ended")), 80);
      } else {
        timer = setTimeout(() => { stream.push(data.subarray(start, end + 1)); stream.push(null); },
          !released && start < piece ? Math.max(0, waitMs - (Date.now() - started)) : 0);
      }
      return stream;
    } };
  const torrent = { name: "Synthetic", infoHash: hash, files: [file], length: data.length, pieceLength: piece,
    numPeers: 4, wires: [], downloadSpeed: 0, uploadSpeed: 0,
    get downloaded() { return file.downloaded; }, bitfield: { get: i => i !== 0 || available() } };
  torrentSessions.set(id, { id, state: "ready", infoHash: hash, torrent, incarnation: id,
    leases: new Map([["fixture-owner", Date.now() + 600_000]]), createdAt: Date.now(),
    lastUsedAt: Date.now(), preferredFileIndex: 0, openStreams: 0 });
  process.on("message", msg => { if (msg === "release") { released = true; process.send("released"); } });
  process.send("ready");
}

async function run(scenario, tmp, browser) {
  const socket = net.createServer(); socket.listen(0, "127.0.0.1"); await once(socket, "listening");
  const port = socket.address().port; await new Promise(r => socket.close(r));
  const origin = "http://127.0.0.1:" + port, session = "/api/torrents/" + id;
  const env = { ...process.env, PORT: String(port), LANGUAGE_VIDEO_LEARNER_DATA_ROOT: path.join(tmp, scenario),
    LVL_FIXTURE_VIDEO: path.join(tmp, scenario === "codec" || scenario === "deadline" ? "mpeg4.mp4" : "h264.mp4") };
  for (const k of ["SUBDL_API_KEY","WYZIE_API_KEY","SUBSOURCE_API_KEY","SUBX_API_KEY","LANGUAGE_VIDEO_LEARNER_UPDATE_BRIDGE"]) delete env[k];
  const child = fork(self, ["--fixture", scenario], { cwd: root, env, silent: true, windowsHide: true });
  // Do not persist private diagnostic URLs or authentication material.
  child.stdout.resume(); child.stderr.resume();
  const page = await browser.newPage(), routes = [];
  try {
    await Promise.race([once(child, "message"), once(child, "exit").then(() => { throw Error("Fixture exited"); }),
      sleep(8000).then(() => { throw Error("Fixture not ready"); })]);
    await page.setCacheEnabled(false); await page.setRequestInterception(true);
    page.on("request", async req => {
      try {
        const u = new URL(req.url()), route = u.pathname.replace(session, "");
        if (["about:", "data:", "blob:"].includes(u.protocol)) return void await req.continue();
        if (u.origin !== origin) return void await req.abort();
        if (u.pathname === "/api/torrents") {
          // Never submit anything to discovery: only an already resident,
          // fixture-owned session of the exact synthetic source may be reused.
          const existing = await (await fetch(origin + session)).json();
          if (req.method() !== "POST" || JSON.parse(req.postData()).magnet !== magnet
              || existing.infoHash !== hash || existing.state !== "ready") return void await req.abort();
        } else if (route === "/files/0/metadata") {
          // Pre-populated metadata isolates the selected stream read. For the
          // codec case, deliberately start direct despite the real mp4v bytes.
          const codec = scenario === "deadline" ? "mpeg4" : "h264";
          return void await req.respond({ status: 200, contentType: "application/json",
            body: JSON.stringify({ durationMs: 8000, video: { codec, profile: "High", pixelFormat: "yuv420p",
              width: 320, height: 180 }, audios: [], subtitles: [] }) });
        } else if (u.pathname.startsWith("/api/") && !u.pathname.startsWith(session)) {
          return void await req.respond({ status: 200, contentType: "application/json", body: "{}" });
        }
        if (route === "/files/0/stream" || route === "/files/0/transcode") routes.push(route.split("/").at(-1));
        await req.continue();
      } catch { await req.abort().catch(() => {}); }
    });
    await page.goto(origin, { waitUntil: "domcontentloaded" });
    await page.evaluate(async ({ session, magnet, forced }) => {
      const { video } = await import("/app.js");
      const { upsertLibrarySession } = await import("/frontend/library/library-data.js");
      const { playLibraryEpisode } = await import("/frontend/player/torrent-playback.js");
      const saved = upsertLibrarySession(await (await fetch(session)).json(), magnet, { render: false });
      video.muted = true;
      void playLibraryEpisode(saved.id, 0, { qualityIntent: forced ? "h264" : "auto" });
    }, { session, magnet, forced: scenario === "deadline" });
    const playing = () => page.waitForFunction(() => {
      const v = document.querySelector("#video");
      return !v.paused && !v.error && v.currentTime > 0.3 && v.readyState >= 2 && document.querySelector("#video-loading").hidden;
    }, { timeout: 22_000 });
    if (scenario === "pause" || scenario === "home") {
      await page.waitForFunction(() => document.querySelector("#video-loading-title").textContent === "Restoring playback");
      if (scenario === "pause") await page.$eval("#compat-play", button => button.click());
      else await page.evaluate(async () => (await import("/frontend/app/navigation.js")).switchView("home"));
      await sleep(2400); assert.deepEqual(routes, ["stream"]); return;
    }
    if (scenario === "exhaust" || scenario === "deadline") {
      await page.waitForFunction(() => document.querySelector("#video-loading").classList.contains("is-error"),
        { timeout: scenario === "deadline" ? 155_000 : 8000 });
      assert.deepEqual(routes, Array(3).fill(scenario === "deadline" ? "transcode" : "stream"));
      assert.match(await page.$eval("#video-recovery-meta", el => el.innerText), /1 source attempted, 2 retries/);
      assert.ok(await page.$eval("#video-recovery-details", el => !el.hidden));
      if (await page.$("#player-report-issue")) {
        const report = await page.evaluate(async () => (await import("/frontend/support/problem-report.js")).reportAt("playback"));
        assert.equal(report.stage, "startup"); assert.equal(report.code, "recovery-exhausted");
        assert.equal(report.retries, 2); assert.equal(report.sourcesTried, 1);
      }
      const ack = once(child, "message"); child.send("release"); await ack;
      await page.click("#player-retry-source"); await playing();
    } else {
      await playing();
      if (scenario === "reset") assert.deepEqual(routes, ["stream","stream","stream"]);
      if (scenario === "delay") assert.deepEqual(routes, ["stream"]);
      if (scenario === "partial") assert.deepEqual(routes, ["stream","stream","transcode"]);
      if (scenario === "codec") assert.deepEqual(routes, ["stream","transcode"]);
    }
  } finally {
    await page.close().catch(() => {});
    if (child.exitCode === null && !child.signalCode) { const done = once(child,"exit"); child.kill(); await done; }
  }
}

if (process.argv[2] === "--fixture") await startFixture(process.argv[3]);
else {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "lvl-startup-edge-"));
  const executablePath = process.env.EDGE_PATH || (process.platform === "win32"
    ? path.join(process.env["ProgramFiles(x86)"] || "C:/Program Files (x86)", "Microsoft/Edge/Application/msedge.exe") : undefined);
  let browser;
  try {
    for (const codec of ["h264", "mpeg4"]) execFileSync(ffmpeg, ["-hide_banner","-loglevel","error",
      "-f","lavfi","-i","testsrc2=size=320x180:rate=15","-t","8","-an","-c:v",codec === "h264" ? "libx264" : "mpeg4",
      "-pix_fmt","yuv420p","-movflags","+faststart",path.join(tmp, codec + ".mp4")], { windowsHide: true });
    browser = await puppeteer.launch({ executablePath, headless: true, args: ["--no-first-run",
      "--disable-background-networking","--disable-extensions","--disable-sync","--autoplay-policy=no-user-gesture-required","--mute-audio"] });
    const explicit = process.argv.find(arg => arg.startsWith("--case="))?.slice(7);
    const cases = explicit ? [explicit] : ["reset", "partial", "codec", "exhaust", "pause", "home",
      ...(process.argv.includes("--slow") ? ["delay","deadline"] : [])];
    for (const scenario of cases) { await run(scenario, tmp, browser); console.log("PASS", scenario); }
  } finally {
    await browser?.close();
    // Only the fresh, randomly named scratch directory allocated by this run.
    if (path.dirname(tmp) === path.resolve(os.tmpdir()) && path.basename(tmp).startsWith("lvl-startup-edge-"))
      await fs.rm(tmp, { recursive: true, force: true, maxRetries: 3 });
  }
}
