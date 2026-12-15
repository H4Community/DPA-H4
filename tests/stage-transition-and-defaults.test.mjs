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
const FILMSTRIP_DIR = process.env.H4_FILMSTRIP_DIR
  ? path.resolve(process.env.H4_FILMSTRIP_DIR)
  : null;

const CHROME_CANDIDATES = [
  process.env.H4_CHROME_BIN,
  "/usr/bin/chromium",
  "/usr/bin/google-chrome",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
];

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".mp4": "video/mp4",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
};

function findChromeBinary() {
  for (const p of CHROME_CANDIDATES) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

function startAssetServer() {
  let mp4DelayMs = 0;
  let blockAssets = new Set();
  const requestedMp4s = [];

  const server = http.createServer((req, res) => {
    const urlPath = decodeURIComponent((req.url || "/").split("?")[0]);
    const rel = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "");
    if (blockAssets.has(rel)) {
      res.writeHead(404);
      res.end("Blocked for test");
      return;
    }
    const abs = path.resolve(REPO_ROOT, rel);
    if (!abs.startsWith(REPO_ROOT) || !fs.existsSync(abs) || fs.statSync(abs).isDirectory()) {
      res.writeHead(404);
      res.end("Not Found");
      return;
    }
    const ext = path.extname(abs).toLowerCase();
    if (ext === ".mp4") requestedMp4s.push(rel);

    const send = () => {
      const stat = fs.statSync(abs);
      const range = req.headers.range;
      if (range && (ext === ".mp4" || ext === ".mp3" || ext === ".m4a")) {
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
    };

    if (ext === ".mp4" && mp4DelayMs > 0) {
      setTimeout(send, mp4DelayMs);
    } else {
      send();
    }
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${server.address().port}`,
        requestedMp4s,
        setMp4Delay(ms) { mp4DelayMs = ms; },
        setBlockedAssets(list) { blockAssets = new Set(list); },
      });
    });
  });
}

async function waitForDevToolsJson(port, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const resp = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (resp.ok) {
        const list = await resp.json();
        const page = list.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
        if (page) return page.webSocketDebuggerUrl;
      }
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error("Timed out waiting for Chrome DevTools endpoint");
}

function createCdpClient(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let nextId = 1;
  const pending = new Map();
  const ready = new Promise((resolve, reject) => {
    ws.addEventListener("open", () => resolve());
    ws.addEventListener("error", (e) => reject(e));
  });
  ws.addEventListener("message", (event) => {
    const msg = JSON.parse(event.data.toString());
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
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params }));
      });
    },
    close() { ws.close(); },
  };
}

async function withStageBrowser(t, run) {
  const chromeBin = findChromeBinary();
  if (!chromeBin) {
    t.skip("Chrome/Edge binary not found");
    return;
  }

  if (FILMSTRIP_DIR) fs.mkdirSync(FILMSTRIP_DIR, { recursive: true });
  const srv = await startAssetServer();
  const port = 10700 + Math.floor(Math.random() * 400);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "h4-stage-test-"));
  const chrome = spawn(chromeBin, [
    "--headless=new",
    "--disable-gpu",
    "--no-sandbox",
    "--autoplay-policy=no-user-gesture-required",
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${userDataDir}`,
    "--window-size=1280,900",
    "about:blank",
  ], { stdio: "ignore" });

  let cdp = null;
  try {
    const wsUrl = await waitForDevToolsJson(port);
    cdp = createCdpClient(wsUrl);
    await cdp.ready;
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Network.enable");
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 1280, height: 900, deviceScaleFactor: 1, mobile: false,
    });

    const evalJs = async (expression) => {
      const r = await cdp.send("Runtime.evaluate", {
        expression,
        returnByValue: true,
        awaitPromise: true,
      });
      if (r.exceptionDetails) {
        throw new Error(`Page JS error: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`);
      }
      return r.result?.value;
    };

    const waitForCondition = async (expr, timeoutMs = 6000) => {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        if (await evalJs(expr)) return true;
        await new Promise((r) => setTimeout(r, 40));
      }
      return false;
    };

    const saveStageShot = async (filename) => {
      if (!FILMSTRIP_DIR) return;
      const clip = await evalJs(`(() => {
        const r = document.getElementById("stageDancerWrap").getBoundingClientRect();
        return { x: Math.max(0, r.x - 10), y: Math.max(0, r.y - 10), width: r.width + 20, height: r.height + 20, scale: 1 };
      })()`);
      const shot = await cdp.send("Page.captureScreenshot", { format: "png", clip });
      fs.writeFileSync(path.join(FILMSTRIP_DIR, filename), Buffer.from(shot.data, "base64"));
    };

    await run({ cdp, evalJs, waitForCondition, saveStageShot, srv });
  } finally {
    if (cdp) cdp.close();
    chrome.kill();
    srv.server.close();
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch (_) {}
  }
}

test("Stage transitions avoid poster zoom flash and new DPA sessions restore 100 BPM defaults in real Chrome", (t) =>
  withStageBrowser(t, async ({ cdp, evalJs, waitForCondition, saveStageShot, srv }) => {
    // -----------------------------------------------------------------------
    // 1. Homepage must NOT preload all 10 videos
    // -----------------------------------------------------------------------
    await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
    await cdp.send("Page.navigate", { url: srv.baseUrl });
    await waitForCondition(`document.readyState === "complete" && !!document.getElementById("startRandomDpaBtn")`);
    await new Promise((r) => setTimeout(r, 300));
    const uniqueHomeMp4s = new Set(srv.requestedMp4s);
    assert.ok(uniqueHomeMp4s.size < 10, `Homepage should not preload all 10 videos, got ${uniqueHomeMp4s.size}`);

    // -----------------------------------------------------------------------
    // 2. Cold cache + delayed video decoding: verify frame 0 poster vs settled video
    // -----------------------------------------------------------------------
    srv.setMp4Delay(1200);
    await evalJs(`document.getElementById("startRandomDpaBtn").click()`);
    await new Promise((r) => setTimeout(r, 80));

    const frame0 = await evalJs(`(() => {
      const wrap = document.getElementById("stageDancerWrap");
      const v = wrap.querySelector("video.move-video");
      const fb = wrap.querySelector(".move-fallback");
      const img = wrap.querySelector(".groove-char-img");
      const wrapRect = wrap.getBoundingClientRect();
      const imgRect = img ? img.getBoundingClientRect() : null;
      return {
        move: v?.getAttribute("data-move"),
        hasPosterAttr: v ? v.hasAttribute("poster") : false,
        videoOpacity: v ? getComputedStyle(v).opacity : null,
        videoReady: v ? v.classList.contains("is-ready") : false,
        fallbackHidden: fb ? fb.hidden : null,
        imgHeightRatio: imgRect ? +(imgRect.height / wrapRect.height).toFixed(3) : null,
        imgTopAboveWrap: imgRect ? imgRect.top < wrapRect.top - 2 : null,
      };
    })()`);
    await saveStageShot("01-after-bounce-frame0-poster.png");
    assert.equal(frame0.move, "bounce");
    assert.equal(frame0.hasPosterAttr, false, "Stage video must NOT use poster attribute under video scale transform");
    assert.equal(frame0.videoOpacity, "0", "Unready stage video must remain hidden until first frame decodes");
    assert.equal(frame0.fallbackHidden, false, "Calibrated poster layer must be visible before first video frame");
    assert.ok(frame0.imgHeightRatio >= 0.65 && frame0.imgHeightRatio <= 0.85, `Poster height ratio should match settled dancer (~0.77), got ${frame0.imgHeightRatio}`);
    assert.equal(frame0.imgTopAboveWrap, false, "Poster head must NOT be cropped above stage container");

    // Clear artificial delay before Bounce finishes so the next-groove preloader runs at normal speed
    srv.setMp4Delay(0);
    // Wait for Bounce video to decode and settle
    const bounceReady = await waitForCondition(`(() => {
      const v = document.getElementById("stageDancerWrap").querySelector("video.move-video");
      return Boolean(v && v.classList.contains("is-ready") && v.readyState >= 2);
    })()`, 8000);
    assert.equal(bounceReady, true, "Bounce video should reach readyState >= 2 and reveal");
    await saveStageShot("02-after-bounce-settled-video.png");

    const settled = await evalJs(`(() => {
      const wrap = document.getElementById("stageDancerWrap");
      const v = wrap.querySelector("video.move-video");
      const fb = wrap.querySelector(".move-fallback");
      return {
        videoOpacity: v ? getComputedStyle(v).opacity : null,
        fallbackHidden: fb ? fb.hidden : null,
        videoWidth: v?.videoWidth,
        videoHeight: v?.videoHeight,
      };
    })()`);
    assert.equal(settled.videoOpacity, "1");
    assert.equal(settled.fallbackHidden, true);
    assert.equal(settled.videoWidth, 720);

    // -----------------------------------------------------------------------
    // 3. Preloaded next-move transition: instant readyState >= 2 on frame 0!
    // -----------------------------------------------------------------------
    // Give the single next-groove preloader a moment to finish decoding the upcoming groove
    await new Promise((r) => setTimeout(r, 900));
    const instantTransition = await evalJs(`(() => {
      document.getElementById("nextMoveBtn").click();
      const wrap = document.getElementById("stageDancerWrap");
      const v = wrap.querySelector("video.move-video");
      const fb = wrap.querySelector(".move-fallback");
      return {
        move: v?.getAttribute("data-move"),
        readyState: v?.readyState,
        isReady: v?.classList.contains("is-ready"),
        opacity: v ? getComputedStyle(v).opacity : null,
        fallbackHidden: fb ? fb.hidden : null,
      };
    })()`);
    await saveStageShot("03-after-preloaded-next-frame0.png");
    assert.notEqual(instantTransition.move, "bounce");
    assert.equal(instantTransition.isReady, true, "Preloaded upcoming groove must reveal synchronously on frame 0");
    assert.equal(instantTransition.opacity, "1");
    assert.equal(instantTransition.fallbackHidden, true);

    // -----------------------------------------------------------------------
    // 4. Rapid manual switching across all 10 grooves (including Rock, Roll, Twist, Wave)
    // -----------------------------------------------------------------------
    await evalJs(`document.getElementById("closeModalBtn").click()`);
    const seenMoves = [];
    for (let idx = 0; idx < 10; idx++) {
      await evalJs(`document.querySelector('[data-solo-idx="${idx}"]').click()`);
      const ok = await waitForCondition(`(() => {
        const v = document.getElementById("stageDancerWrap").querySelector("video.move-video");
        return Boolean(v && v.classList.contains("is-ready") && v.readyState >= 2);
      })()`, 5000);
      assert.equal(ok, true, `Groove index ${idx} should decode and reveal cleanly`);
      const moveId = await evalJs(`document.getElementById("stageDancerWrap").querySelector("video.move-video")?.getAttribute("data-move")`);
      seenMoves.push(moveId);
      if (["rock", "roll", "twist", "wave"].includes(moveId)) {
        await saveStageShot(`04-after-groove-${moveId}.png`);
      }
      await evalJs(`document.getElementById("closeModalBtn").click()`);
    }
    assert.deepEqual(seenMoves, ["bounce", "rock", "hop", "slide", "shift", "shake", "twist", "tick", "roll", "wave"]);

    // Rapid manual next clicks with slow video delay (stale callbacks must not corrupt final move)
    srv.setMp4Delay(300);
    await evalJs(`document.getElementById("startRandomDpaBtn").click()`);
    for (let i = 0; i < 4; i++) {
      await evalJs(`document.getElementById("nextMoveBtn").click()`);
      await new Promise((r) => setTimeout(r, 35));
    }
    const finalMove = await evalJs(`document.getElementById("stageDancerWrap").querySelector("video.move-video")?.getAttribute("data-move")`);
    const finalReady = await waitForCondition(`(() => {
      const v = document.getElementById("stageDancerWrap").querySelector("video.move-video");
      return Boolean(v && v.getAttribute("data-move") === ${JSON.stringify(finalMove)} && v.classList.contains("is-ready"));
    })()`, 5000);
    assert.equal(finalReady, true, "Final rapidly-switched move must settle cleanly");
    srv.setMp4Delay(0);

    // Pause/Resume and Calm Motion preserve dancer cleanly
    await evalJs(`document.getElementById("playPauseBtn").click()`);
    const pausedVideo = await evalJs(`document.getElementById("stageDancerWrap").querySelector("video.move-video")?.paused`);
    assert.equal(pausedVideo, true);
    await evalJs(`document.getElementById("playPauseBtn").click()`);
    await evalJs(`document.getElementById("calmMotionBtn").click()`);
    const calmPaused = await evalJs(`document.getElementById("stageDancerWrap").querySelector("video.move-video")?.paused`);
    assert.equal(calmPaused, true, "Calm Motion must pause stage video");
    await evalJs(`document.getElementById("calmMotionBtn").click()`);
    await evalJs(`document.getElementById("closeModalBtn").click()`);

    // Reduced-motion preference pauses stage video cleanly while keeping normal-sized dancer visible
    await cdp.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "reduce" }],
    });
    await evalJs(`document.getElementById("startRandomDpaBtn").click()`);
    const reducedReady = await waitForCondition(`(() => {
      const v = document.getElementById("stageDancerWrap").querySelector("video.move-video");
      return Boolean(v && v.classList.contains("is-ready") && v.paused);
    })()`, 5000);
    assert.equal(reducedReady, true, "Reduced-motion must display ready frame 0 without playing video");
    await evalJs(`document.getElementById("closeModalBtn").click()`);
    await cdp.send("Emulation.setEmulatedMedia", { features: [] });

    // Missing video + missing poster asset fallback (reload first to clear Blink MemoryCache)
    srv.setBlockedAssets(["Characters/Videos/Bounce.mp4", "images/characters/ace.png"]);
    await cdp.send("Page.reload", { ignoreCache: true });
    await waitForCondition(`document.readyState === "complete" && !!document.getElementById("startRandomDpaBtn")`);
    await evalJs(`document.getElementById("startRandomDpaBtn").click()`);
    const noteVisible = await waitForCondition(`(() => {
      const note = document.getElementById("stageDancerWrap").querySelector(".stage-media-note");
      return Boolean(note && !note.hidden);
    })()`, 4000);
    assert.equal(noteVisible, true, "Missing video + poster must show accessible text fallback");
    srv.setBlockedAssets([]);
    await evalJs(`document.getElementById("closeModalBtn").click()`);

    // -----------------------------------------------------------------------
    // 5. Legacy 115 BPM returning-user localStorage -> beginner defaults + in-session choices
    // -----------------------------------------------------------------------
    await evalJs(`
      localStorage.setItem("h4_dpa_bpm", "115");
      localStorage.setItem("h4_dpa_song_id", "115-block-party-brass");
      localStorage.setItem("h4_dpa_audio_mode", "songs");
      localStorage.setItem("h4_dpa_stars", "9");
      localStorage.setItem("h4_dpa_audio_tips_dismissed_v1", "1");
      localStorage.setItem("h4_dpa_music_vol", "0.55");
    `);
    await cdp.send("Page.reload", { ignoreCache: true });
    await waitForCondition(`document.readyState === "complete" && !!document.getElementById("startRandomDpaBtn")`);

    await evalJs(`document.getElementById("startRandomDpaBtn").click()`);
    await new Promise((r) => setTimeout(r, 150));
    const legacyStart = await evalJs(`(() => ({
      moveTitle: document.getElementById("playerMoveTitle").textContent,
      bpmText: document.getElementById("bpmDisplay").textContent,
      activeMode: document.querySelector("[data-audio-mode].is-active")?.getAttribute("data-audio-mode"),
      activeTier: document.querySelector("[data-bpm-tier].is-active")?.getAttribute("data-bpm-tier"),
      stars: document.getElementById("starCount").textContent,
      tipsHidden: document.getElementById("audioOnboardingStrip").hidden,
      vol: document.getElementById("musicVolSlider").value,
    }))()`);
    assert.equal(legacyStart.moveTitle, "01 · THE BOUNCE");
    assert.equal(legacyStart.bpmText, "100 BPM");
    assert.equal(legacyStart.activeMode, "beat");
    assert.equal(legacyStart.activeTier, "100");
    assert.equal(legacyStart.stars, "9");
    assert.equal(legacyStart.tipsHidden, true);
    assert.equal(legacyStart.vol, "0.55");

    // First click on H4 Songs -> 100 · Classic — Robot Factory (Mix 1)
    await evalJs(`document.querySelector('[data-audio-mode="songs"]').click()`);
    await new Promise((r) => setTimeout(r, 150));
    const firstSongs = await evalJs(`(() => ({
      bpmText: document.getElementById("bpmDisplay").textContent,
      activeTier: document.querySelector("[data-bpm-tier].is-active")?.getAttribute("data-bpm-tier"),
      songVal: document.getElementById("songSelect").value,
    }))()`);
    assert.equal(firstSongs.bpmText, "100 BPM");
    assert.equal(firstSongs.activeTier, "100");
    assert.equal(firstSongs.songVal, "100-robot-factory-1");

    // Deliberately choose 115 BPM tier, switch to Beat Only and back -> preserved
    await evalJs(`document.querySelector('[data-bpm-tier="115"]').click()`);
    await new Promise((r) => setTimeout(r, 100));
    await evalJs(`document.querySelector('[data-audio-mode="beat"]').click()`);
    await evalJs(`document.querySelector('[data-audio-mode="songs"]').click()`);
    await new Promise((r) => setTimeout(r, 100));
    const preservedInSession = await evalJs(`({
      bpmText: document.getElementById("bpmDisplay").textContent,
      songVal: document.getElementById("songSelect").value,
    })`);
    assert.equal(preservedInSession.bpmText, "115 BPM");
    assert.equal(preservedInSession.songVal, "115-block-party-brass");

    // Close and start a new session via second DPA START button -> defaults restored
    await evalJs(`document.getElementById("closeModalBtn").click()`);
    await evalJs(`document.getElementById("startRandomDpaBtn2").click()`);
    await new Promise((r) => setTimeout(r, 100));
    await evalJs(`document.querySelector('[data-audio-mode="songs"]').click()`);
    await new Promise((r) => setTimeout(r, 100));
    const secondSession = await evalJs(`({
      moveTitle: document.getElementById("playerMoveTitle").textContent,
      bpmText: document.getElementById("bpmDisplay").textContent,
      songVal: document.getElementById("songSelect").value,
    })`);
    assert.equal(secondSession.moveTitle, "01 · THE BOUNCE");
    assert.equal(secondSession.bpmText, "100 BPM");
    const valid100Ids = ["100-robot-factory-1", "100-robot-factory-2", "100-boom-bap-backpack", "100-sunday-sneakers"];
    assert.ok(valid100Ids.includes(secondSession.songVal), `Expected an eligible 100 BPM track, got ${secondSession.songVal}`);
  })
);

test("Presentation modes preserve live and paused playback, focus, and fullscreen fallback in real Chrome", (t) =>
  withStageBrowser(t, async ({ cdp, evalJs, waitForCondition, srv }) => {
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: `
      window.fullscreenRequests = 0;
      Element.prototype.requestFullscreen = () => {
        window.fullscreenRequests++;
        return Promise.reject(new DOMException("Denied in test", "NotAllowedError"));
      };
      window.audioInstances = 0;
      window.addedListeners = 0;
      const nativeAddListener = EventTarget.prototype.addEventListener;
      EventTarget.prototype.addEventListener = function (...args) {
        window.addedListeners++;
        return nativeAddListener.apply(this, args);
      };
      window.Audio = new Proxy(window.Audio, {
        construct(target, args) {
          window.audioInstances++;
          return Reflect.construct(target, args);
        }
      });
    ` });
    await cdp.send("Page.navigate", { url: srv.baseUrl });
    assert.ok(await waitForCondition("Boolean(window.__h4DpaSync)"), "Player must initialize");

    await evalJs(`
      window.control = id => document.getElementById(id);
      window.visible = id => control(id).getClientRects().length > 0;
      window.sync = window.__h4DpaSync;
      window.audio = sync.getAudioElement();
      control("startRandomDpaBtn").click();
      document.querySelector('[data-audio-mode="songs"]').click();
      control("interval3x8Btn").click();
      control("bpmUpBtn").click();
    `);
    assert.ok(await waitForCondition("audio.currentTime > .2 && !audio.paused && sync.getState().sessionSongStarted"));
    await evalJs("audio.currentTime = sync.getSongFirstCountOneSec(sync.getCurrentSong()) + 1.1");
    assert.ok(await waitForCondition("sync.getState().hasActiveBeat && !audio.seeking"));
    const snapshotToggles = `(async () => {
      const tracks = () => ({ ...sync.getState(), paused: audio.paused, src: audio.currentSrc });
      const player = control("playerModal"), projection = control("projectionModeBtn");
      const expert = control("expertModeBtn"), stage = control("stageDancerWrap").firstElementChild;
      const expertDialog = control("expertConfirmDialog"), confirmExpert = control("expertConfirmEnableBtn");
      const before = tracks(), listeners = addedListeners;
      const steps = [];
      for (let i = 0; i < 4; i++) {
        projection.click();
        expert.click();
        const confirmed = expertDialog.open;
        confirmExpert.click();
        for (let t = 0; t < 20 && !player.classList.contains("is-expert"); t++) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        steps.push({
          confirmed,
          projected: player.classList.contains("is-projection"),
          expert: expert.getAttribute("aria-pressed"),
          title: visible("playerMoveTitle"),
          tracker: visible("eightCountGrid"),
          timer: visible("totalTimerDisplay"),
          controls: visible("playPauseBtn") && visible("nextMoveBtn") && visible("closeModalBtn"),
          coach: visible("playerCoachCue"),
          audioPanel: visible("musicBar"),
          description: visible("playerMoveDesc"),
          exitLabel: projection.textContent.includes("Exit Projection"),
          switchingCount: visible("switchTimerDisplay")
        });
        projection.click();
        expert.click();
      }
      return {
        before, after: tracks(), steps,
        sameMedia: stage === control("stageDancerWrap").firstElementChild && audio === sync.getAudioElement(),
        audioInstances, listenersAdded: addedListeners - listeners, requests: fullscreenRequests,
        restored: visible("playerCoachCue") && visible("playerMoveDesc"),
        expertOff: expert.getAttribute("aria-pressed") === "false" && !expertDialog.open,
      };
    })()`;
    assert.equal(await evalJs('control("expertModeBtn").getAttribute("aria-pressed")'), "false");

    for (const paused of [false, true]) {
      if (paused) await evalJs('control("playPauseBtn").click()');
      const result = await evalJs(snapshotToggles);
      const { before, after } = result;
      // The media clock can advance naturally even across a short confirmation tick.
      assert.ok(after.currentTime >= before.currentTime && after.currentTime - before.currentTime < .5);
      assert.deepEqual(
        { ...after, currentTime: 0, activeElapsedSec: 0, lastRenderedBeatIndex: 0, currentBeatInEight: 0 },
        { ...before, currentTime: 0, activeElapsedSec: 0, lastRenderedBeatIndex: 0, currentBeatInEight: 0 }
      );
      assert.equal(after.paused, paused);
      assert.equal(after.audioMode, "songs");
      assert.equal(after.currentBpm, 105);
      assert.equal(after.countsPerMove, 3);
      assert.equal(result.audioInstances, 1);
      assert.equal(result.listenersAdded, 0);
      assert.ok(result.sameMedia && result.restored && result.expertOff);
      assert.equal(result.requests, paused ? 8 : 4);
      for (const step of result.steps) {
        assert.deepEqual(step, {
          confirmed: true, projected: true, expert: "true", title: true, tracker: false, timer: false, controls: true,
          coach: false, audioPanel: false, description: false, exitLabel: true, switchingCount: false
        });
      }
    }

    const press = async (key, code, windowsVirtualKeyCode, modifiers = 0) => {
      const event = { key, code, windowsVirtualKeyCode, modifiers };
      await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", ...event });
      await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...event });
    };
    await evalJs('control("projectionModeBtn").click()');
    assert.equal(await evalJs(`visible("playerCoachCue") && visible("eightCountGrid") && visible("totalTimerDisplay") &&
      !visible("playerMoveDesc") && !document.fullscreenElement`), true);
    await press("Tab", "Tab", 9);
    assert.equal(await evalJs("document.activeElement.id"), "closeModalBtn");
    await press("Tab", "Tab", 9, 8);
    assert.equal(await evalJs("document.activeElement.id"), "projectionModeBtn");
    await press("Escape", "Escape", 27);
    assert.equal(await evalJs('control("playerModal").classList.contains("is-open") && visible("musicBar") && document.activeElement.id === "projectionModeBtn"'), true);

    // Simulate browser-owned fullscreen changes in a way that works under Chromium viewport emulation.
    await evalJs(`
      let fullscreenElement = null;
      Object.defineProperty(document, "fullscreenElement", { get: () => fullscreenElement });
      Element.prototype.requestFullscreen = function () {
        fullscreenElement = this;
        document.dispatchEvent(new Event("fullscreenchange"));
        return Promise.resolve();
      };
      document.exitFullscreen = () => {
        fullscreenElement = null;
        document.dispatchEvent(new Event("fullscreenchange"));
        return Promise.resolve();
      };
      control("projectionModeBtn").click();
    `);
    assert.equal(await evalJs('document.fullscreenElement === control("playerModal")'), true);
    await evalJs("document.exitFullscreen()");
    assert.equal(await evalJs('control("playerModal").classList.contains("is-projection")'), false);
    assert.equal(await evalJs('control("playerModal").classList.contains("is-open") && audio.paused'), true);
    await evalJs('control("playerModal").focus()');
    await press(" ", "Space", 32);
    assert.ok(await waitForCondition("!audio.paused && sync.getState().isPlaying"), "Space should resume playback");
    const nextMove = await evalJs("sync.getState().nextGrooveId");
    await press("n", "KeyN", 78);
    assert.equal(await evalJs("sync.getState().currentGrooveId"), nextMove);
    const songBefore = await evalJs("sync.getState().currentSongId");
    await press("m", "KeyM", 77);
    assert.notEqual(await evalJs("sync.getState().currentSongId"), songBefore);
    await press("Escape", "Escape", 27);
    assert.equal(await evalJs('!control("playerModal").classList.contains("is-open") && audio.paused'), true);
  })
);

test("Projection fits the visible dancer and all essential controls at classroom and mobile sizes", (t) =>
  withStageBrowser(t, async ({ cdp, evalJs, waitForCondition, srv }) => {
    await cdp.send("Page.navigate", { url: srv.baseUrl });
    assert.ok(await waitForCondition("Boolean(window.__h4DpaSync)"));
    await evalJs(`
      window.fullscreenRequests = 0;
      Element.prototype.requestFullscreen = () => {
        fullscreenRequests++;
        return Promise.reject(new Error("Fullscreen denied"));
      };
      document.querySelector("#startRandomDpaBtn").click();
    `);
    assert.ok(await waitForCondition('Boolean(document.querySelector("#stageDancerWrap video.is-ready"))'));
    await evalJs(`(async () => {
      document.querySelector("#playPauseBtn").click();
      const video = document.querySelector("#stageDancerWrap video");
      await new Promise(resolve => {
        video.addEventListener("seeked", resolve, { once: true });
        video.currentTime = 1;
      });
    })()`);
    // In the selected frame, detect the colored or dark pixels that form the dancer.
    const frame = `(() => {
      const video = document.querySelector("#stageDancerWrap video");
      const canvas = document.createElement("canvas");
      canvas.width = 180;
      canvas.height = 320;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(video, 0, 0, 180, 320);
      const pixels = ctx.getImageData(0, 0, 180, 320).data;
      let left = 180, top = 320, right = 0, bottom = 0;
      for (let y = 0; y < 320; y++) {
        for (let x = 0; x < 180; x++) {
          const i = (y * 180 + x) * 4;
          const channels = [pixels[i], pixels[i + 1], pixels[i + 2]];
          const max = Math.max(...channels);
          if (max >= 203 && max - Math.min(...channels) <= 35) continue;
          left = Math.min(left, x);
          top = Math.min(top, y);
          right = Math.max(right, x + 1);
          bottom = Math.max(bottom, y + 1);
        }
      }
      const rect = video.getBoundingClientRect();
      const stage = document.querySelector("#stageDancerWrap").getBoundingClientRect();
      const scale = Math.min(rect.width / 180, rect.height / 320);
      const x = rect.x + (rect.width - scale * 180) / 2;
      const y = rect.y + (rect.height - scale * 320) / 2;
      const shell = document.querySelector(".player-shell");
      const essential = ["projectionModeBtn", "expertModeBtn", "playPauseBtn", "nextMoveBtn",
        "closeModalBtn", "playerMoveTitle", "eightCountGrid", "totalTimerDisplay"];
      return {
        dancerHeight: (bottom - top) * scale,
        subjectFits: x + left * scale >= stage.left && x + right * scale <= stage.right &&
          y + top * scale >= stage.top && y + bottom * scale <= stage.bottom,
        noScroll: shell.scrollHeight <= shell.clientHeight + 1 && shell.scrollWidth <= shell.clientWidth + 1,
        controlsFit: essential.every(id => {
          const r = document.getElementById(id).getBoundingClientRect();
          return r.width > 0 && r.x >= 0 && r.y >= 0 && r.right <= innerWidth && r.bottom <= innerHeight;
        })
      };
    })()`;
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1366, height: 768, deviceScaleFactor: 1, mobile: false });
    const standard = await evalJs(frame);
    await evalJs('document.querySelector("#projectionModeBtn").click()');
    const projected = await evalJs(frame);
    assert.ok(projected.dancerHeight >= standard.dancerHeight * 2.8, "Rendered Bounce should be much larger");
    assert.ok(projected.dancerHeight >= 768 * .65 && projected.dancerHeight <= 768 * .8);
    for (const [width, height] of [[1920, 1080], [1366, 768], [1280, 720], [1024, 768], [1024, 600], [844, 390], [390, 844], [320, 568]]) {
      await cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width <= 820 });
      const layout = await evalJs(frame);
      assert.ok(layout.subjectFits && layout.noScroll && layout.controlsFit, `${width}×${height}: ${JSON.stringify(layout)}`);
    }
    await evalJs('document.querySelector("#projectionModeBtn").click(); document.querySelector("#projectionModeBtn").click()');
    assert.equal(await evalJs("fullscreenRequests"), 1, "Mobile uses expanded layout without requesting browser fullscreen");
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false });
    await evalJs('document.querySelector("#projectionModeBtn").click(); Element.prototype.requestFullscreen = undefined; document.querySelector("#projectionModeBtn").click()');
    assert.equal(await evalJs('document.querySelector("#playerModal").classList.contains("is-projection")'), true);
  })
);

test("Expert Mode reveals controls on demand, keeps the stage fixed, and preserves session completion", (t) =>
  withStageBrowser(t, async ({ cdp, evalJs, waitForCondition, srv }) => {
    await cdp.send("Page.navigate", { url: srv.baseUrl });
    assert.ok(await waitForCondition("Boolean(window.__h4DpaSync)"));
    await evalJs(`
      window.expertControl = id => document.getElementById(id);
      window.toolbar = document.querySelector(".presentation-session");
      window.playerState = () => window.__h4DpaSync.getState();
      window.toolbarVisible = () => getComputedStyle(toolbar).opacity === "1";
      window.dancerRect = () => expertControl("stageDancerWrap").getBoundingClientRect().toJSON();
      expertControl("startRandomDpaBtn").click();
      expertControl("expertModeBtn").click();
      expertControl("expertConfirmEnableBtn").click();
    `);
    assert.ok(await waitForCondition('expertControl("playerModal").classList.contains("is-expert")'));
    await evalJs('expertControl("playerModal").focus()');
    assert.equal(await evalJs("document.fullscreenElement"), null);
    const initial = await evalJs(`({
      title: expertControl("playerMoveTitle").textContent,
      panelsHidden: ["#totalTimerDisplay", "#switchTimerDisplay", ".eight-count-label", "#eightCountGrid",
        "#playerCoachCue", "#playerMoveNumber", "#playerMoveDesc", "#upNextBanner", ".player-header", "#musicBar"]
        .every(selector => document.querySelector(selector).getClientRects().length === 0),
      stage: dancerRect(), state: playerState(), toolbar: toolbarVisible(),
    })`);
    assert.equal(initial.title, "THE BOUNCE");
    assert.ok(initial.panelsHidden && initial.toolbar);
    assert.equal(await evalJs(`getComputedStyle(document.querySelector(".player-session-controls")).backgroundColor`),
      "rgba(0, 0, 0, 0)", "The full-viewport control layer must not paint over the dancer or title.");
    assert.ok(await waitForCondition("!toolbarVisible()", 5000), "Controls should hide after three idle seconds");
    const afterIdle = await evalJs("playerState()");
    assert.ok(afterIdle.totalSecondsLeft < initial.state.totalSecondsLeft);
    assert.ok(afterIdle.lastRenderedBeatIndex > initial.state.lastRenderedBeatIndex);
    assert.deepEqual(await evalJs("dancerRect()"), initial.stage);

    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 450, y: 280 });
    assert.equal(await evalJs("toolbarVisible()"), true);
    assert.deepEqual(await evalJs("dancerRect()"), initial.stage);

    async function key(key, code, windowsVirtualKeyCode) {
      const event = { key, code, windowsVirtualKeyCode };
      await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", ...event });
      await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...event });
    }
    assert.ok(await waitForCondition("!toolbarVisible()", 5000));
    await key("Tab", "Tab", 9);
    assert.equal(await evalJs("document.activeElement.dataset.audioMode"), "songs");
    for (let i = 0; i < 4; i++) await key("Tab", "Tab", 9);
    assert.equal(await evalJs("document.activeElement.id"), "restartSessionBtn");
    assert.ok(await waitForCondition('expertControl("playerModal").classList.contains("expert-controls-idle")', 5000));
    assert.equal(await evalJs("toolbarVisible()"), true, "Keyboard-focused controls must stay visible");

    await evalJs('expertControl("playPauseBtn").click(); expertControl("playerModal").focus()');
    assert.equal(await evalJs("playerState().isPlaying"), false);
    assert.ok(await waitForCondition('expertControl("playerModal").classList.contains("expert-controls-idle")', 5000));
    assert.equal(await evalJs("toolbarVisible()"), true, "Paused playback must keep controls visible");
    await key(" ", "Space", 32);
    assert.equal(await evalJs("playerState().isPlaying"), true);

    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true });
    assert.ok(await waitForCondition("!toolbarVisible()", 5000));
    const mobileStage = await evalJs("dancerRect()");
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: 195, y: 285 }] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    assert.equal(await evalJs("toolbarVisible()"), true, "Touch on the dancer should reveal controls");
    assert.deepEqual(await evalJs("dancerRect()"), mobileStage);

    const originalStars = await evalJs("playerState().stars");
    await evalJs(`
      const realNow = performance.now.bind(performance);
      performance.now = () => realNow() + 301000;
    `);
    assert.ok(await waitForCondition("playerState().totalSecondsLeft === 0 && !playerState().isPlaying"));
    assert.equal(await evalJs("playerState().stars"), originalStars + 1);
    assert.equal(await evalJs(`toolbarVisible() && expertControl("upNextBanner").getClientRects().length > 0 &&
      expertControl("upNextBanner").textContent.includes("Classroom Star")`), true);
  })
);

test("Presentation audio stays shared and accessible through active, paused, and idle sessions", (t) =>
  withStageBrowser(t, async ({ cdp, evalJs, waitForCondition, srv }) => {
    await cdp.send("Page.navigate", { url: srv.baseUrl });
    assert.ok(await waitForCondition("Boolean(window.__h4DpaSync)"));
    await evalJs(`
      Element.prototype.requestFullscreen = undefined;
      window.audioButton = mode => document.querySelector('[data-audio-mode="' + mode + '"]');
      window.audioState = window.__h4DpaSync.getState;
      window.sessionAudio = window.__h4DpaSync.getAudioElement();
      window.control = id => document.getElementById(id);
      window.visible = element => element.getClientRects().length > 0 &&
        getComputedStyle(element).visibility !== "hidden";
      control("startRandomDpaBtn").click();
      control("projectionModeBtn").click();
    `);
    const startingState = await evalJs("audioState()");
    const modes = ["songs", "beat", "own"];
    for (const expert of [false, true]) {
      if (expert) {
        await evalJs('control("expertModeBtn").click(); control("expertConfirmEnableBtn").click()');
        assert.ok(await waitForCondition('control("playerModal").classList.contains("is-expert")'));
      }
      for (const mode of modes) {
        assert.equal(await evalJs(`visible(audioButton("${mode}"))`), true);
        await evalJs(`audioButton("${mode}").click()`);
        assert.equal(await evalJs("audioState().audioMode"), mode);
        assert.deepEqual(await evalJs(`[...document.querySelectorAll(".audio-mode-btn:is(.is-active,[aria-pressed=true])")]
          .map(button => button.dataset.audioMode)`), [mode]);
        const playing = mode === "songs"
          ? "!sessionAudio.paused && sessionAudio.currentTime > .15"
          : "sessionAudio.paused && audioState().hasActiveBeat";
        assert.ok(await waitForCondition(playing), mode);
      }
    }
    const afterSwitches = await evalJs("audioState()");
    assert.equal(afterSwitches.currentGrooveId, startingState.currentGrooveId);
    assert.equal(afterSwitches.nextGrooveId, startingState.nextGrooveId);
    assert.ok(afterSwitches.totalSecondsLeft <= startingState.totalSecondsLeft);
    await evalJs('control("playerModal").focus()');
    assert.ok(await waitForCondition(`getComputedStyle(document.querySelector(".presentation-session")).opacity === "0"`));
    assert.equal(await evalJs(`["songs","beat","own"].every(mode => visible(audioButton(mode)) &&
      getComputedStyle(audioButton(mode).closest(".presentation-music")).opacity === "1") &&
      visible(control("projectionModeBtn")) && visible(control("closeModalBtn")) &&
      !visible(control("eightCountGrid")) && !visible(control("totalTimerDisplay"))`), true);

    await evalJs('control("playPauseBtn").click()');
    const pausedTime = await evalJs("audioState().totalSecondsLeft");
    for (const mode of modes) {
      await evalJs(`audioButton("${mode}").click()`);
      assert.equal(await evalJs(`audioState().audioMode === "${mode}" && !audioState().isPlaying && sessionAudio.paused &&
        audioState().totalSecondsLeft === ${pausedTime}`), true);
    }
    await evalJs(`
      audioButton("songs").click();
      control("displayAudioSettingsBtn").click();
    `);
    assert.equal(await evalJs(`visible(control("songSelect")) && visible(control("bpmTierGroup")) &&
      visible(control("bpmUpBtn")) && control("displayAudioSettingsBtn").getAttribute("aria-expanded") === "true"`), true);
    const firstSong = await evalJs("audioState().currentSongId");
    await evalJs('control("nextSongBtn").click()');
    assert.notEqual(await evalJs("audioState().currentSongId"), firstSong);
    const firstBpm = await evalJs("audioState().currentBpm");
    await evalJs('control("bpmUpBtn").click()');
    assert.equal(await evalJs("audioState().currentBpm"), firstBpm + 5);
    await evalJs('audioButton("own").click()');
    assert.equal(await evalJs('!visible(control("songSelect")) && !visible(control("bpmTierGroup")) && visible(control("tapBpmBtn"))'), true);

    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 320, height: 568, deviceScaleFactor: 1, mobile: true });
    await evalJs('audioButton("songs").click()');
    assert.equal(await evalJs(`(() => {
      const panel = control("presentationSettings").getBoundingClientRect();
      const dancer = control("stageDancerWrap").getBoundingClientRect();
      const shell = document.querySelector(".player-shell");
      return panel.right <= innerWidth && panel.bottom <= dancer.top && dancer.height > 30 &&
        shell.scrollWidth <= shell.clientWidth + 1;
    })()`), true);
    await evalJs('audioButton("own").click()');

    const escape = { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 };
    await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", ...escape });
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...escape });
    assert.equal(await evalJs('control("presentationSettings").hidden && control("playerModal").classList.contains("is-projection")'), true);
    await evalJs('control("projectionModeBtn").click()');
    assert.equal(await evalJs(`!control("playerModal").classList.contains("is-projection") &&
      control("playerModal").classList.contains("is-expert") && visible(audioButton("own")) &&
      audioButton("own").getAttribute("aria-pressed") === "true"`), true);
    for (const mode of modes) {
      await evalJs(`audioButton("${mode}").click()`);
      assert.equal(await evalJs(`audioState().audioMode === "${mode}" && sessionAudio.paused`), true);
    }
    await evalJs('control("expertModeBtn").click()');
    assert.equal(await evalJs(`!control("expertConfirmDialog").open && !control("playerModal").classList.contains("is-expert") &&
      Boolean(control("audioModeGroup").closest(".player-header")) &&
      document.querySelectorAll(".audio-mode-group").length === 1 &&
      control("musicBar").contains(control("songSelect")) && audioState().totalSecondsLeft === ${pausedTime} &&
      audioState().audioMode === "own" && sessionAudio === window.__h4DpaSync.getAudioElement()`), true);
    await evalJs('control("closeModalBtn").click()');
    assert.equal(await evalJs('!control("playerModal").classList.contains("is-open") && sessionAudio.paused'), true);
  })
);

test("Expert Mode defaults OFF across all sessions, Projection keeps counter and tips, and Expert confirmation works", (t) =>
  withStageBrowser(t, async ({ cdp, evalJs, waitForCondition, srv }) => {
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `
        try { localStorage.setItem("h4_dpa_expert_mode", "1"); } catch (_) {}
        Element.prototype.requestFullscreen = () => Promise.reject(new DOMException("Denied in test", "NotAllowedError"));
      `,
    });
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1366, height: 768, deviceScaleFactor: 1, mobile: false });
    await cdp.send("Page.navigate", { url: srv.baseUrl });
    assert.ok(await waitForCondition("Boolean(window.__h4DpaSync)"), "Player must initialize");

    await evalJs(`
      window.el = (id) => document.getElementById(id);
      window.isShown = (id) => {
        const node = el(id);
        return Boolean(node && !node.hidden && node.getClientRects().length > 0 && getComputedStyle(node).visibility !== "hidden");
      };
    `);

    const pressEsc = async () => {
      await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
      await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    };

    // Even with stale localStorage value, every entry point opens with Expert Mode OFF and help visible.
    for (const selector of ["#startRandomDpaBtn", '[data-solo-idx="0"]', '[data-vocab-idx="0"]']) {
      await evalJs(`document.querySelector(${JSON.stringify(selector)}).click()`);
      const opened = await evalJs(`({
        open: el("playerModal").classList.contains("is-open"),
        expertClass: el("playerModal").classList.contains("is-expert"),
        expertPressed: el("expertModeBtn").getAttribute("aria-pressed"),
        projectionClass: el("playerModal").classList.contains("is-projection"),
        tracker: isShown("eightCountGrid"),
        coach: isShown("playerCoachCue"),
        focusId: document.activeElement?.id || null,
      })`);
      assert.deepEqual(opened, {
        open: true,
        expertClass: false,
        expertPressed: "false",
        projectionClass: false,
        tracker: true,
        coach: true,
        focusId: "playPauseBtn",
      }, `Default state mismatch for ${selector}`);
      await evalJs('el("closeModalBtn").click()');
    }

    // Open 5-Min Randomizer and click Expert Mode from the main control screen -> friendly confirmation pop-up.
    await evalJs('el("startRandomDpaBtn").click(); el("expertModeBtn").focus(); el("expertModeBtn").click()');
    const mainDialog = await evalJs(`({
      open: el("expertConfirmDialog").open,
      title: el("expertConfirmTitle").textContent.trim(),
      desc: el("expertConfirmDesc").textContent.trim(),
      keepText: el("expertKeepHelpBtn").textContent.trim(),
      confirmText: el("expertConfirmEnableBtn").textContent.trim(),
      projectionNoteShown: isShown("expertConfirmProjectionNote"),
      projectionBtnShown: isShown("expertUseProjectionBtn"),
      activeId: document.activeElement?.id || null,
      expertStillOff: !el("playerModal").classList.contains("is-expert") && el("expertModeBtn").getAttribute("aria-pressed") === "false",
      trackerStillVisible: isShown("eightCountGrid"),
      coachStillVisible: isShown("playerCoachCue"),
    })`);
    assert.deepEqual(mainDialog, {
      open: true,
      title: "Switch to Expert Mode?",
      desc: "Expert Mode hides the 8-count tracker and Coach Tips. Do your kids still need the counter to stay on beat?",
      keepText: "Keep Counter & Tips",
      confirmText: "Yes, Turn On Expert Mode",
      projectionNoteShown: true,
      projectionBtnShown: true,
      activeId: "expertKeepHelpBtn",
      expertStillOff: true,
      trackerStillVisible: true,
      coachStillVisible: true,
    });

    // Primary button closes pop-up, keeps Expert Mode OFF, and returns focus to Expert Mode button.
    await evalJs('el("expertKeepHelpBtn").click()');
    assert.ok(await waitForCondition('!el("expertConfirmDialog").open'));
    assert.deepEqual(await evalJs(`({
      expertClass: el("playerModal").classList.contains("is-expert"),
      expertPressed: el("expertModeBtn").getAttribute("aria-pressed"),
      tracker: isShown("eightCountGrid"),
      coach: isShown("playerCoachCue"),
      activeId: document.activeElement?.id || null,
    })`), {
      expertClass: false,
      expertPressed: "false",
      tracker: true,
      coach: true,
      activeId: "expertModeBtn",
    });

    // Escape closes pop-up without closing the player modal.
    await evalJs('el("expertModeBtn").click()');
    assert.equal(await evalJs('el("expertConfirmDialog").open'), true);
    await pressEsc();
    assert.ok(await waitForCondition('!el("expertConfirmDialog").open'));
    assert.equal(await evalJs('el("playerModal").classList.contains("is-open") && !el("playerModal").classList.contains("is-expert")'), true);

    // Secondary Projection Mode button switches cleanly to Projection Mode with counter & tips still visible.
    await evalJs('el("expertModeBtn").click()');
    await evalJs('el("expertUseProjectionBtn").click()');
    assert.ok(await waitForCondition('!el("expertConfirmDialog").open && el("playerModal").classList.contains("is-projection")'));
    const projectionLayout = await evalJs(`(() => {
      const visual = el("stageVisual").getBoundingClientRect();
      const info = document.querySelector(".stage-info").getBoundingClientRect();
      return {
        expertClass: el("playerModal").classList.contains("is-expert"),
        expertPressed: el("expertModeBtn").getAttribute("aria-pressed"),
        dancerOnLeft: visual.width > info.width && visual.right <= info.left + 1,
        titleVisible: isShown("playerMoveTitle"),
        trackerVisible: isShown("eightCountGrid"),
        coachVisible: isShown("playerCoachCue"),
      };
    })()`);
    assert.deepEqual(projectionLayout, {
      expertClass: false,
      expertPressed: "false",
      dancerOnLeft: true,
      titleVisible: true,
      trackerVisible: true,
      coachVisible: true,
    });

    // Inside Projection Mode, clicking Expert Mode opens pop-up WITHOUT the redundant Projection Mode tip/button.
    await evalJs('el("expertModeBtn").click()');
    const projectionDialog = await evalJs(`({
      open: el("expertConfirmDialog").open,
      projectionNoteHidden: el("expertConfirmProjectionNote").hidden,
      projectionBtnHidden: el("expertUseProjectionBtn").hidden,
      activeId: document.activeElement?.id || null,
      trackerStillVisible: isShown("eightCountGrid"),
      coachStillVisible: isShown("playerCoachCue"),
    })`);
    assert.deepEqual(projectionDialog, {
      open: true,
      projectionNoteHidden: true,
      projectionBtnHidden: true,
      activeId: "expertKeepHelpBtn",
      trackerStillVisible: true,
      coachStillVisible: true,
    });

    // Escape closes the pop-up without exiting Projection Mode or closing the player.
    await pressEsc();
    assert.ok(await waitForCondition('!el("expertConfirmDialog").open'));
    assert.equal(await evalJs(`el("playerModal").classList.contains("is-open") &&
      el("playerModal").classList.contains("is-projection") &&
      !el("playerModal").classList.contains("is-expert") &&
      isShown("eightCountGrid") && isShown("playerCoachCue")`), true);

    // Confirming turns Expert Mode ON and hides counter & tips.
    await evalJs('el("expertModeBtn").click(); el("expertConfirmEnableBtn").click()');
    assert.ok(await waitForCondition('!el("expertConfirmDialog").open && el("playerModal").classList.contains("is-expert")'));
    assert.deepEqual(await evalJs(`({
      expertPressed: el("expertModeBtn").getAttribute("aria-pressed"),
      trackerVisible: isShown("eightCountGrid"),
      coachVisible: isShown("playerCoachCue"),
    })`), {
      expertPressed: "true",
      trackerVisible: false,
      coachVisible: false,
    });

    // Turning Expert Mode OFF toggles immediately with NO pop-up and restores counter & tips.
    await evalJs('el("expertModeBtn").click()');
    assert.deepEqual(await evalJs(`({
      dialogOpen: el("expertConfirmDialog").open,
      expertClass: el("playerModal").classList.contains("is-expert"),
      expertPressed: el("expertModeBtn").getAttribute("aria-pressed"),
      trackerVisible: isShown("eightCountGrid"),
      coachVisible: isShown("playerCoachCue"),
    })`), {
      dialogOpen: false,
      expertClass: false,
      expertPressed: "false",
      trackerVisible: true,
      coachVisible: true,
    });

    // Re-confirm Expert Mode ON, close player, and reopen -> Expert Mode resets to OFF on new session.
    await evalJs('el("expertModeBtn").click(); el("expertConfirmEnableBtn").click()');
    assert.ok(await waitForCondition('el("playerModal").classList.contains("is-expert")'));
    await evalJs('el("closeModalBtn").click(); el("startRandomDpaBtn").click()');
    assert.deepEqual(await evalJs(`({
      expertClass: el("playerModal").classList.contains("is-expert"),
      expertPressed: el("expertModeBtn").getAttribute("aria-pressed"),
      trackerVisible: isShown("eightCountGrid"),
      coachVisible: isShown("playerCoachCue"),
    })`), {
      expertClass: false,
      expertPressed: "false",
      trackerVisible: true,
      coachVisible: true,
    });
  })
);
