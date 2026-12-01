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
const CHROME = process.env.H4_CHROME_BIN || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const REF_DATA = JSON.parse(fs.readFileSync(path.join(__dirname, "beat-reference-timestamps.json"), "utf8"));

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".m4a": "audio/mp4",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
};

function startServer() {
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
    const stat = fs.statSync(abs);
    const range = req.headers.range;
    if (range && (ext === ".mp4" || ext === ".m4a" || ext === ".webm")) {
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
      resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}` });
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
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("Timed out waiting for Chrome DevTools endpoint");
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

function percentile(arr, p) {
  const sorted = [...arr].sort((a, b) => a - b);
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

test("Real Chrome: Classic <-> Hype switching, 115 <-> 115, BPM changes, 2x8/3x8, and independent audio transient sync", async (t) => {
  if (!fs.existsSync(CHROME)) {
    t.skip(`Chrome binary not found at ${CHROME}`);
    return;
  }

  const srv = await startServer();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "h4-sync-real-"));
  const proc = spawn(CHROME, [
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

    for (let i = 0; i < 60; i++) {
      try {
        if (await evalJs("Boolean(window.__h4DpaSync)")) break;
      } catch (_) {}
      await new Promise((r) => setTimeout(r, 100));
    }

    const result = await evalJs(`(async () => {
      const sync = window.__h4DpaSync;
      const audio = sync.getAudioElement();
      const refs = ${JSON.stringify(REF_DATA)};

      const waitFor = async (cond, msg, timeoutMs = 8000) => {
        const dl = performance.now() + timeoutMs;
        while (!cond()) {
          if (performance.now() > dl) throw new Error(msg);
          await new Promise((r) => setTimeout(r, 15));
        }
      };

      const getActiveCount = () => {
        const boxes = [...document.querySelectorAll(".beat-box")];
        const idx = boxes.findIndex((b) => b.classList.contains("is-active"));
        return idx === -1 ? 0 : idx + 1;
      };

      // Observe real DOM counter transitions for a live playback window around independent reference transients
      const observeWindow = async (startAudioSec, endAudioSec) => {
        audio.currentTime = Math.max(0, startAudioSec);
        await waitFor(() => !audio.seeking && !audio.paused, "Seek failed");
        const events = [];
        let last = getActiveCount();
        return await new Promise((resolve) => {
          function frame() {
            const cur = getActiveCount();
            const ct = audio.currentTime;
            if (cur !== last && cur > 0) {
              events.push({ count: cur, audioSec: ct, rate: audio.playbackRate });
              last = cur;
            }
            if (ct >= endAudioSec || audio.paused) {
              resolve(events);
              return;
            }
            requestAnimationFrame(frame);
          }
          requestAnimationFrame(frame);
        });
      };

      // 1. Start 5-min DPA -> H4 Songs -> Classic 100 BPM (Robot Factory Mix 1)
      document.getElementById("startRandomDpaBtn").click();
      document.querySelector('[data-audio-mode="songs"]').click();
      await waitFor(() => audio.currentSrc.endsWith("100-robot-factory-mix-1.m4a") && !audio.paused && audio.currentTime > 0.4, "Classic didn't play");
      const classicState = sync.getState();

      // 2. Live switch Classic (100) -> Hype (115) -> Block Party Brass!
      document.querySelector('[data-bpm-tier="115"]').click();
      await waitFor(() => audio.currentSrc.endsWith("115-block-party-brass.m4a") && !audio.paused && audio.currentTime > 0.1, "Hype didn't play");
      const bpIntroState = sync.getState();

      // Let Block Party Brass play naturally through its short intro to Count 1 (~3.77s) and through 1 full 8-count!
      const bpIntroEvents = await observeWindow(3.10, 8.20);

      // Observe Block Party Brass across early (full drop @ 20.43s), middle, and late independent audio reference windows!
      const bpRefs = refs["115-block-party-brass"].referenceTransients;
      const bpMatches = [];
      for (const zone of ["early", "middle", "late"]) {
        const zRefs = bpRefs.filter((r) => r.zone === zone);
        const tStart = zRefs[0].audioTransientSec - 0.35;
        const tEnd = zRefs[zRefs.length - 1].audioTransientSec + 0.25;
        const evs = await observeWindow(tStart, tEnd);
        for (const r of zRefs) {
          // Find nearest observed DOM transition
          let best = null;
          for (const e of evs) {
            const d = Math.abs(e.audioSec - r.audioTransientSec);
            if (!best || d < best.dist) best = { dist: d, ev: e };
          }
          bpMatches.push({
            zone,
            expectedCount: r.expectedCount,
            observedCount: best ? best.ev.count : 0,
            refSec: r.audioTransientSec,
            obsSec: best ? best.ev.audioSec : -1,
            errMs: best ? Number(((best.ev.audioSec - r.audioTransientSec) / best.ev.rate * 1000).toFixed(1)) : 999,
          });
        }
      }

      // 3. Verify BPM adjustment (+10 BPM -> 125 BPM) preserves sync against independent transients!
      document.getElementById("bpmUpBtn").click();
      document.getElementById("bpmUpBtn").click();
      const bpm125State = sync.getState();
      const midRefs = bpRefs.filter((r) => r.zone === "middle");
      const bpm125Evs = await observeWindow(midRefs[0].audioTransientSec - 0.35, midRefs[midRefs.length - 1].audioTransientSec + 0.25);
      const bpm125Matches = midRefs.map((r) => {
        let best = null;
        for (const e of bpm125Evs) {
          const d = Math.abs(e.audioSec - r.audioTransientSec);
          if (!best || d < best.dist) best = { dist: d, ev: e };
        }
        return {
          expectedCount: r.expectedCount,
          observedCount: best ? best.ev.count : 0,
          errMs: best ? Number(((best.ev.audioSec - r.audioTransientSec) / best.ev.rate * 1000).toFixed(1)) : 999,
        };
      });
      // Reset to 115 tier
      document.querySelector('[data-bpm-tier="115"]').click();

      // 4. Verify Pause & Resume keeps exact beat position
      document.getElementById("playPauseBtn").click();
      const pausedCt = audio.currentTime;
      const pausedActive = getActiveCount();
      await new Promise((r) => setTimeout(r, 250));
      const pausedCtAfter = audio.currentTime;
      document.getElementById("playPauseBtn").click();
      await waitFor(() => !audio.paused && audio.currentTime > pausedCt + 0.1, "Resume failed");

      // 5. Switch 115 -> 115 (Block Party Brass -> Recess Breakbeat) and verify against Recess Breakbeat independent transients!
      document.getElementById("nextSongBtn").click();
      await waitFor(() => audio.currentSrc.endsWith("115-recess-breakbeat.m4a") && !audio.paused && audio.currentTime > 0.1, "Recess didn't play");
      const rbRefs = refs["115-recess-breakbeat"].referenceTransients.filter((r) => r.zone === "early");
      const rbEvs = await observeWindow(rbRefs[0].audioTransientSec - 0.35, rbRefs[rbRefs.length - 1].audioTransientSec + 0.25);
      const rbMatches = rbRefs.map((r) => {
        let best = null;
        for (const e of rbEvs) {
          const d = Math.abs(e.audioSec - r.audioTransientSec);
          if (!best || d < best.dist) best = { dist: d, ev: e };
        }
        return {
          expectedCount: r.expectedCount,
          observedCount: best ? best.ev.count : 0,
          errMs: best ? Number(((best.ev.audioSec - r.audioTransientSec) / best.ev.rate * 1000).toFixed(1)) : 999,
        };
      });

      // 6. Switch Hype (115) -> Classic (100) and verify 3x8 interval toggle
      document.getElementById("interval3x8Btn").click();
      document.querySelector('[data-bpm-tier="100"]').click();
      await waitFor(() => audio.currentSrc.endsWith("100-robot-factory-mix-1.m4a") && !audio.paused && audio.currentTime > 0.2, "Hype->Classic failed");
      const backToClassicState = sync.getState();
      const cycleText3x8 = document.getElementById("eightCountCycleLabel").textContent;

      document.getElementById("closeModalBtn").click();
      return {
        classicState,
        bpIntroState,
        bpIntroEvents,
        bpMatches,
        bpm125State,
        bpm125Matches,
        pausedCt,
        pausedCtAfter,
        pausedActive,
        rbMatches,
        backToClassicState,
        cycleText3x8,
      };
    })()`);

    // Assertions!
    assert.equal(result.classicState.currentSongId, "100-robot-factory-1");
    assert.equal(result.bpIntroState.currentSongId, "115-block-party-brass");
    assert.equal(result.bpIntroState.currentBpm, 115);
    assert.equal(result.bpIntroState.isWaitingForIntro, true);
    assert.equal(result.bpIntroState.hasActiveBeat, false);

    // Block Party Brass intro Count 1 must activate right at ~3.77s and count 1->2->3->4->5->6->7->8->1 cleanly
    assert.ok(result.bpIntroEvents.length >= 8, `Expected >= 8 beat transitions from 3.1s..8.2s, got ${result.bpIntroEvents.length}`);
    assert.equal(result.bpIntroEvents[0].count, 1, "First beat after intro must be Count 1");
    assert.ok(Math.abs(result.bpIntroEvents[0].audioSec - 3.77) < 0.06, `Count 1 activated at ${result.bpIntroEvents[0].audioSec}s instead of ~3.77s`);
    for (let i = 1; i < result.bpIntroEvents.length; i++) {
      const expected = (result.bpIntroEvents[i - 1].count % 8) + 1;
      assert.equal(result.bpIntroEvents[i].count, expected, `Intro sequence error at step ${i}: ${result.bpIntroEvents[i - 1].count} -> ${result.bpIntroEvents[i].count}`);
    }

    // Block Party Brass independent transient alignment across early, middle, late!
    for (const m of result.bpMatches) {
      assert.equal(m.observedCount, m.expectedCount, `Block Party Brass phase mismatch in ${m.zone} at ${m.refSec}s: expected ${m.expectedCount}, got ${m.observedCount}`);
    }
    const bpAbsErrs = result.bpMatches.map((m) => Math.abs(m.errMs));
    const bpMed = percentile(bpAbsErrs, 50);
    const bpP95 = percentile(bpAbsErrs, 95);
    console.log(`[Chrome Real-Browser] Block Party Brass (115 BPM) vs independent transients: med=${bpMed.toFixed(1)}ms, P95=${bpP95.toFixed(1)}ms (n=${bpAbsErrs.length})`);
    assert.ok(bpMed < 30, `Block Party Brass median browser error ${bpMed}ms >= 30ms`);
    assert.ok(bpP95 < 60, `Block Party Brass P95 browser error ${bpP95}ms >= 60ms`);

    // 125 BPM playback-rate adjustment alignment!
    assert.equal(result.bpm125State.currentBpm, 125);
    for (const m of result.bpm125Matches) {
      assert.equal(m.observedCount, m.expectedCount, `125 BPM phase mismatch: expected ${m.expectedCount}, got ${m.observedCount}`);
    }
    const bpm125Med = percentile(result.bpm125Matches.map((m) => Math.abs(m.errMs)), 50);
    console.log(`[Chrome Real-Browser] Block Party Brass (125 BPM adjusted): med=${bpm125Med.toFixed(1)}ms`);
    assert.ok(bpm125Med < 30, `125 BPM median browser error ${bpm125Med}ms >= 30ms`);

    // Pause/Resume check
    assert.ok(Math.abs(result.pausedCtAfter - result.pausedCt) < 0.02, "Paused audio must not drift");

    // Recess Breakbeat 115 <-> 115 check
    for (const m of result.rbMatches) {
      assert.equal(m.observedCount, m.expectedCount, `Recess Breakbeat phase mismatch: expected ${m.expectedCount}, got ${m.observedCount}`);
    }
    const rbMed = percentile(result.rbMatches.map((m) => Math.abs(m.errMs)), 50);
    console.log(`[Chrome Real-Browser] Recess Breakbeat (115 BPM) vs independent transients: med=${rbMed.toFixed(1)}ms`);
    assert.ok(rbMed < 30, `Recess Breakbeat median browser error ${rbMed}ms >= 30ms`);

    // Hype -> Classic + 3x8 check
    assert.equal(result.backToClassicState.currentSongId, "100-robot-factory-1");
    assert.equal(result.backToClassicState.currentBpm, 100);
    assert.match(result.cycleText3x8, /of 3/);
  } finally {
    if (cdp) cdp.close();
    proc.kill();
    srv.server.close();
    setTimeout(() => { try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch (_) {} }, 300);
  }
});
