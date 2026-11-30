import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

const BROWSERS = [
  { name: "Chrome", path: process.env.H4_CHROME_BIN || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" },
  { name: "Edge", path: "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe" },
];

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".mp4": "video/mp4",
  ".m4a": "audio/mp4",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
};

function startServer() {
  const requestedAudio = [];
  const server = http.createServer((req, res) => {
    const urlPath = decodeURIComponent((req.url || "/").split("?")[0]);
    const rel = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "");
    const abs = path.resolve(REPO_ROOT, rel);
    if (!abs.startsWith(REPO_ROOT) || !fs.existsSync(abs) || fs.statSync(abs).isDirectory()) {
      res.writeHead(404);
      res.end("Not Found");
      return;
    }
    const ext = path.extname(abs).toLowerCase();
    if (ext === ".m4a" || ext === ".mp3") requestedAudio.push(rel);
    const stat = fs.statSync(abs);
    const range = req.headers.range;
    if (range && (ext === ".mp4" || ext === ".m4a")) {
      const parts = range.replace(/bytes=/, "").split("-");
      const start = parseInt(parts[0], 10);
      const end = parts[1] ? parseInt(parts[1], 10) : stat.size - 1;
      res.writeHead(206, {
        "Content-Range": `bytes ${start}-${end}/${stat.size}`,
        "Accept-Ranges": "bytes",
        "Content-Length": end - start + 1,
        "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
      });
      fs.createReadStream(abs, { start, end }).pipe(res);
      return;
    }
    res.writeHead(200, {
      "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
      "Content-Length": stat.size,
      "Accept-Ranges": "bytes",
    });
    fs.createReadStream(abs).pipe(res);
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${server.address().port}`,
        requestedAudio,
      });
    });
  });
}

async function waitForPageWs(profile, baseUrl, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const [port] = fs.readFileSync(path.join(profile, "DevToolsActivePort"), "utf8").split("\n");
      const resp = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (resp.ok) {
        const list = await resp.json();
        const page = list.find((t) => t.type === "page" && t.url.startsWith(baseUrl) && t.webSocketDebuggerUrl);
        if (page) return page.webSocketDebuggerUrl;
      }
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error("Timed out waiting for browser DevTools endpoint");
}

function createCdp(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let id = 1;
  const pending = new Map();
  const ready = new Promise((resolve, reject) => {
    ws.addEventListener("open", () => resolve());
    ws.addEventListener("error", reject);
  });
  ws.addEventListener("message", (ev) => {
    const msg = JSON.parse(ev.data.toString());
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else resolve(msg.result);
    }
  });
  return {
    ready,
    send(method, params = {}) {
      const myId = id++;
      return new Promise((resolve, reject) => {
        pending.set(myId, { resolve, reject });
        ws.send(JSON.stringify({ id: myId, method, params }));
      });
    },
    close() { ws.close(); },
  };
}

for (const browser of BROWSERS) {
  test(`All 13 long-form M4A tracks load, play, sync, and respect metadata preload in real ${browser.name}`, async (t) => {
    if (!fs.existsSync(browser.path)) {
      t.skip(`${browser.name} binary not found at ${browser.path}`);
      return;
    }

    const srv = await startServer();
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), `h4-m4a-e2e-${browser.name.toLowerCase()}-`));
    const proc = spawn(browser.path, [
      "--headless=new",
      "--disable-gpu",
      "--no-first-run",
      "--no-sandbox",
      "--no-default-browser-check",
      "--autoplay-policy=no-user-gesture-required",
      "--remote-debugging-port=0",
      `--user-data-dir=${userDataDir}`,
      srv.baseUrl,
    ], { stdio: "ignore" });

    let cdp = null;
    try {
      const wsUrl = await waitForPageWs(userDataDir, srv.baseUrl);
      cdp = createCdp(wsUrl);
      await cdp.ready;


      const evalJs = async (expression) => {
        const res = await cdp.send("Runtime.evaluate", {
          expression,
          awaitPromise: true,
          returnByValue: true,
        });
        if (res.exceptionDetails) {
          throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
        }
        return res.result?.value;
      };

      let initialized = false;
      const initDeadline = Date.now() + 10000;
      while (!initialized && Date.now() < initDeadline) {
        try {
          initialized = await evalJs("Boolean(window.__h4DpaSync)");
        } catch (error) {
          if (!/Execution context was destroyed|Cannot find context/.test(error.message)) throw error;
        }
        if (!initialized) await new Promise(resolve => setTimeout(resolve, 100));
      }
      assert.equal(initialized, true, "App did not initialize in the browser");

      // 1. Homepage load must NOT fetch any .m4a audio files
      assert.equal(srv.requestedAudio.length, 0, `Homepage loaded audio eagerly: ${srv.requestedAudio.join(", ")}`);

      // 2. Verify all 13 catalogue tracks load metadata in real <audio>, have duration >= 300s, and play smoothly
      const trackResults = await evalJs(`(async () => {
        const sync = window.__h4DpaSync;
        const results = [];
        for (const s of sync.SONGS) {
          const a = new Audio();
          a.preload = "metadata";
          a.src = s.src;
          await new Promise((resolve, reject) => {
            const t = setTimeout(() => reject(new Error("Timeout loading " + s.id)), 8000);
            a.addEventListener("loadedmetadata", () => { clearTimeout(t); resolve(); }, { once: true });
            a.addEventListener("error", () => { clearTimeout(t); reject(new Error("Error loading " + s.id + ": " + a.error?.code)); }, { once: true });
          });
          await a.play();
          await new Promise((resolve, reject) => {
            const deadline = performance.now() + 3000;
            function check() {
              if (a.currentTime > 0.05) resolve();
              else if (performance.now() >= deadline) reject(new Error("No playback progress on " + s.id));
              else setTimeout(check, 30);
            }
            check();
          });
          a.pause();
          results.push({
            id: s.id,
            elDuration: a.duration,
            metaDuration: s.durationSec,
            usableWallSec: sync.getSongUsableDurationSec(s, s.bpm),
            eligible: sync.isSongEligibleForSession(s, s.bpm),
          });
          a.removeAttribute("src");
          a.load();
        }
        return results;
      })()`);

      assert.equal(trackResults.length, 13);
      for (const r of trackResults) {
        assert.ok(r.elDuration >= 300, `${r.id} real browser duration ${r.elDuration}s < 300s`);
        assert.ok(Math.abs(r.elDuration - r.metaDuration) < 0.5, `${r.id} duration mismatch: browser=${r.elDuration}, meta=${r.metaDuration}`);
        assert.equal(r.eligible, true, `${r.id} must be eligible`);
        assert.ok(r.usableWallSec >= 300, `${r.id} usable wall-clock duration ${r.usableWallSec}s < 300s`);
      }

      // 3. Real player flow: DPA START -> H4 Songs -> Block Party Brass -> Get Ready! lead-in -> Count 1 -> Pause/Resume -> Near-300s sync
      const flow = await evalJs(`(async () => {
        document.getElementById("startRandomDpaBtn").click();
        await new Promise((r) => setTimeout(r, 100));
        document.querySelector('[data-audio-mode="songs"]').click();
        await new Promise((r) => setTimeout(r, 150));
        document.querySelector('[data-bpm-tier="115"]').click();
        const deadline = performance.now() + 5000;
        while (performance.now() < deadline) {
          const sync = window.__h4DpaSync;
          const media = sync.getAudioElement();
          if (!media.paused && !media.seeking && media.currentTime >= 17.053) break;
          await new Promise(r => setTimeout(r, 30));
        }

        const sync = window.__h4DpaSync;
        const audio = sync.getAudioElement();
        const bp = sync.getCurrentSong();
        const stateAfterStart = sync.getState();

        // Pause and resume preserves currentTime
        const tBeforePause = audio.currentTime;
        document.getElementById("playPauseBtn").click();
        await new Promise((r) => setTimeout(r, 120));
        const pausedFlag = audio.paused;
        document.getElementById("playPauseBtn").click();
        await new Promise((r) => setTimeout(r, 250));
        const tAfterResume = audio.currentTime;

        // Seek right past Count 1 and verify active beat & timer still locked to single song
        const c1Sec = sync.getSongFirstCountOneSec(bp);
        audio.currentTime = c1Sec + 0.08;
        await new Promise((r) => setTimeout(r, 150));
        const stateAtC1 = sync.getState();

        // Seek near +295s into active session and verify song stays locked & beat sync active
        audio.currentTime = c1Sec + 295.0;
        await new Promise((r) => setTimeout(r, 150));
        const stateNearEnd = sync.getState();

        document.getElementById("closeModalBtn").click();
        return {
          songId: bp.id,
          startOffsetSec: bp.startOffsetSec,
          tBeforePause,
          pausedFlag,
          tAfterResume,
          stateAfterStart,
          stateAtC1,
          stateNearEnd,
        };
      })()`);

      assert.equal(flow.songId, "115-block-party-brass");
      assert.equal(flow.pausedFlag, true);
      assert.ok(flow.tBeforePause >= flow.startOffsetSec - 0.1, `Expected playback near startOffsetSec (${flow.startOffsetSec}), got ${flow.tBeforePause}`);
      assert.ok(flow.tAfterResume >= flow.tBeforePause, "Resume must continue forward from paused time");
      assert.equal(flow.stateAtC1.hasActiveBeat, true, "Beat counter must activate at Count 1");
      assert.equal(flow.stateAtC1.isWaitingForIntro, false);
      assert.equal(flow.stateNearEnd.currentSongId, "115-block-party-brass", "Single track must remain locked at +295s");
      assert.equal(flow.stateNearEnd.hasActiveBeat, true, "Beat sync must remain active at +295s");
    } finally {
      if (cdp) cdp.close();
      proc.kill();
      srv.server.close();
      setTimeout(() => { try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch (_) {} }, 300);
    }
  });
}
