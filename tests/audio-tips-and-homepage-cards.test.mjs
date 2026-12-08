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
const SHOT_DIR = process.env.H4_AUDIT_SHOT_DIR
  ? path.resolve(process.env.H4_AUDIT_SHOT_DIR)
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
  ".webp": "image/webp",
  ".mp4": "video/mp4",
  ".mp3": "audio/mpeg",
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
  let blocked = new Set();
  const requestedMp4s = [];

  const server = http.createServer((req, res) => {
    const urlPath = decodeURIComponent((req.url || "/").split("?")[0]);
    const rel = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "");
    if (blocked.has(rel)) {
      res.writeHead(404);
      res.end("Blocked");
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
      if (range && (ext === ".mp4" || ext === ".mp3")) {
        const [s, e] = range.replace(/bytes=/, "").split("-");
        const start = parseInt(s, 10);
        const end = e ? parseInt(e, 10) : stat.size - 1;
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
    if (ext === ".mp4" && mp4DelayMs > 0) setTimeout(send, mp4DelayMs);
    else send();
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${server.address().port}`,
        requestedMp4s,
        setMp4Delay(ms) { mp4DelayMs = ms; },
        setBlocked(list) { blocked = new Set(list); },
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

test("Audio tips sit below audio controls, switch modes on click/keyboard, and homepage groove cards avoid zoom flash", async (t) => {
  const chromeBin = findChromeBinary();
  if (!chromeBin) {
    t.skip("Chrome/Edge binary not found");
    return;
  }
  if (SHOT_DIR) fs.mkdirSync(SHOT_DIR, { recursive: true });

  const srv = await startAssetServer();
  const port = 10200 + Math.floor(Math.random() * 400);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "h4-tips-home-"));
  const chrome = spawn(chromeBin, [
    "--headless=new",
    "--disable-gpu",
    "--no-sandbox",
    "--autoplay-policy=no-user-gesture-required",
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${userDataDir}`,
    "--window-size=1366,768",
    "about:blank",
  ], { stdio: "ignore" });

  let cdp = null;
  try {
    cdp = createCdpClient(await waitForDevToolsJson(port));
    await cdp.ready;
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Network.enable");
    await cdp.send("Input.setIgnoreInputEvents", { ignore: false });

    const evalJs = async (expression) => {
      const r = await cdp.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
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

    const saveShot = async (filename) => {
      if (!SHOT_DIR) return;
      const shot = await cdp.send("Page.captureScreenshot", { format: "png" });
      fs.writeFileSync(path.join(SHOT_DIR, filename), Buffer.from(shot.data, "base64"));
    };

    // =========================================================================
    // PART A: Homepage Groove Cards (all 10, delayed decode, framing, lazy-load)
    // =========================================================================
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
    srv.setMp4Delay(1500);
    await cdp.send("Page.navigate", { url: srv.baseUrl });
    await waitForCondition(`(document.readyState === "interactive" || document.readyState === "complete") && document.querySelectorAll("#groovesGrid .groove-art").length === 10`);
    await new Promise((r) => setTimeout(r, 250));

    // Lazy-loading preserved: homepage top must NOT preload all 10 MP4s
    assert.ok(new Set(srv.requestedMp4s).size < 10, `Homepage should not preload all 10 videos, got ${new Set(srv.requestedMp4s).size}`);

    // Scroll to grooves grid while MP4s are still delayed -> verify static posters (no zoom, no head crop)
    await evalJs(`document.getElementById("groovesGrid").scrollIntoView({ behavior: "instant", block: "start" })`);
    await new Promise((r) => setTimeout(r, 150));
    await saveShot("01-after-homepage-row1-poster.png");

    const frame0Cards = await evalJs(`(() => {
      return [...document.querySelectorAll("#groovesGrid .groove-art")].map((art) => {
        const v = art.querySelector("video.move-video");
        const p = art.querySelector(".groove-preview-poster");
        const img = p?.querySelector("img.groove-char-img");
        const vr = v ? v.getBoundingClientRect() : null;
        const ir = img ? img.getBoundingClientRect() : null;
        const vcs = v ? getComputedStyle(v) : null;
        const ics = img ? getComputedStyle(img) : null;
        return {
          move: v?.getAttribute("data-move"),
          hasPosterAttr: v ? v.hasAttribute("poster") : false,
          videoOpacity: vcs ? vcs.opacity : null,
          posterHidden: p ? p.hidden : null,
          posterSrc: img ? img.getAttribute("src") : null,
          videoTransform: vcs ? vcs.transform : null,
          imgTransform: ics ? ics.transform : null,
          deltaW: vr && ir ? Math.abs(vr.width - ir.width) : 999,
          deltaH: vr && ir ? Math.abs(vr.height - ir.height) : 999,
          deltaTop: vr && ir ? Math.abs(vr.top - ir.top) : 999,
          deltaLeft: vr && ir ? Math.abs(vr.left - ir.left) : 999,
        };
      });
    })()`);
    assert.equal(frame0Cards.length, 10);
    for (const c of frame0Cards) {
      assert.equal(c.hasPosterAttr, false, `${c.move}: preview video must NOT use poster attribute`);
      assert.equal(c.posterSrc, `images/posters/${c.move}.webp`, `${c.move}: poster must use frame-0 WebP`);
      assert.equal(c.imgTransform, c.videoTransform, `${c.move}: poster transform must match video transform`);
      assert.ok(c.deltaW <= 1 && c.deltaH <= 1, `${c.move}: poster size must match video within 1px (dW=${c.deltaW}, dH=${c.deltaH})`);
      assert.ok(c.deltaTop <= 1 && c.deltaLeft <= 1, `${c.move}: poster position must match video within 1px (dTop=${c.deltaTop}, dLeft=${c.deltaLeft})`);
    }

    // Let visible videos decode and capture settled screenshot
    srv.setMp4Delay(0);
    const firstRowReady = await waitForCondition(`(() => {
      const vids = [...document.querySelectorAll("#groovesGrid .groove-art video.move-video")].slice(0, 4);
      return vids.every((v) => v.classList.contains("is-ready") && v.readyState >= 2);
    })()`, 12000);
    assert.equal(firstRowReady, true, "Visible row 1 groove preview videos should decode and reveal");
    await saveShot("02-after-homepage-row1-settled.png");

    // Verify all 10 cards decode cleanly and hide their poster layer when scrolled into view
    const all10Ok = await evalJs(`(async () => {
      const arts = [...document.querySelectorAll("#groovesGrid .groove-art")];
      const results = [];
      for (const art of arts) {
        art.scrollIntoView({ behavior: "instant", block: "center" });
        const v = art.querySelector("video.move-video");
        const p = art.querySelector(".groove-preview-poster");
        const start = Date.now();
        while ((!v.classList.contains("is-ready") || v.readyState < 2) && Date.now() - start < 4000) {
          await new Promise((r) => setTimeout(r, 40));
        }
        results.push({
          move: v.getAttribute("data-move"),
          isReady: v.classList.contains("is-ready"),
          posterHidden: p.hidden,
          opacity: getComputedStyle(v).opacity,
        });
      }
      return results;
    })()`);
    assert.equal(all10Ok.length, 10);
    for (const r of all10Ok) {
      assert.equal(r.isReady, true, `${r.move} preview should become ready`);
      assert.equal(r.posterHidden, true, `${r.move} poster should hide once video is ready`);
      assert.equal(r.opacity, "1", `${r.move} ready video should have opacity 1`);
    }

    // Calm Motion pauses all homepage previews
    await evalJs(`document.getElementById("calmMotionBtn").click()`);
    const calmAllPaused = await evalJs(`[...document.querySelectorAll("#groovesGrid video.move-video")].every((v) => v.paused)`);
    assert.equal(calmAllPaused, true, "Calm Motion must pause homepage previews");
    await evalJs(`document.getElementById("calmMotionBtn").click()`);

    // Reduced-motion mode keeps clean frame-0 posters visible without playing videos
    await cdp.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "reduce" }],
    });
    await cdp.send("Page.reload", { ignoreCache: true });
    await waitForCondition(`document.readyState === "complete" && document.querySelectorAll("#groovesGrid .groove-art").length === 10`);
    await evalJs(`document.getElementById("groovesGrid").scrollIntoView({ behavior: "instant", block: "start" })`);
    await new Promise((r) => setTimeout(r, 300));
    const reducedCards = await evalJs(`(() => {
      return [...document.querySelectorAll("#groovesGrid .groove-art")].map((art) => {
        const v = art.querySelector("video.move-video");
        const p = art.querySelector(".groove-preview-poster");
        const img = p?.querySelector("img.groove-char-img");
        return {
          move: v?.getAttribute("data-move"),
          paused: v ? v.paused : true,
          isReady: v ? v.classList.contains("is-ready") : false,
          posterHidden: p ? p.hidden : true,
          imgSrc: img ? img.getAttribute("src") : null,
        };
      });
    })()`);
    for (const c of reducedCards) {
      assert.equal(c.paused, true, `${c.move}: reduced-motion must keep video paused`);
      assert.equal(c.isReady, false, `${c.move}: reduced-motion must not swap in video`);
      assert.equal(c.posterHidden, false, `${c.move}: reduced-motion must keep frame-0 poster visible`);
      assert.equal(c.imgSrc, `images/posters/${c.move}.webp`, `${c.move}: reduced-motion must show frame-0 poster`);
    }
    await cdp.send("Emulation.setEmulatedMedia", { features: [] });

    // Failed video request keeps static artwork visible
    srv.setBlocked(["Characters/Videos/bounce.mp4"]);
    await cdp.send("Page.reload", { ignoreCache: true });
    await waitForCondition(`document.readyState === "complete" && !!document.getElementById("groovesGrid")`);
    await evalJs(`document.getElementById("groovesGrid").scrollIntoView({ behavior: "instant", block: "start" })`);
    await new Promise((r) => setTimeout(r, 400));
    const failedBounce = await evalJs(`(() => {
      const art = document.querySelector('#groovesGrid .groove-art');
      const v = art.querySelector('video.move-video');
      const p = art.querySelector('.groove-preview-poster');
      return { isReady: v.classList.contains('is-ready'), posterHidden: p.hidden };
    })()`);
    assert.equal(failedBounce.isReady, false);
    assert.equal(failedBounce.posterHidden, false, "Failed preview video must keep static artwork visible");
    srv.setBlocked([]);

    // =========================================================================
    // PART B: Audio Tips Positioning, Interaction, & Classroom Viewport Checks
    // =========================================================================
    await evalJs(`localStorage.clear()`);
    for (const vp of [
      { name: "1366x768", width: 1366, height: 768, mobile: false },
      { name: "1280x720", width: 1280, height: 720, mobile: false },
    ]) {
      await cdp.send("Emulation.setDeviceMetricsOverride", { width: vp.width, height: vp.height, deviceScaleFactor: 1, mobile: vp.mobile });
      await cdp.send("Page.reload", { ignoreCache: true });
      await waitForCondition(`document.readyState === "complete" && !!document.getElementById("startRandomDpaBtn")`);
      await evalJs(`document.getElementById("startRandomDpaBtn").click()`);
      await new Promise((r) => setTimeout(r, 350));
      await saveShot(`03-audio-tips-${vp.name}.png`);

      const layout = await evalJs(`(() => {
        const header = document.querySelector(".player-header").getBoundingClientRect();
        const tips = document.getElementById("audioOnboardingStrip").getBoundingClientRect();
        const bar = document.getElementById("musicBar").getBoundingClientRect();
        const stage = document.getElementById("playerStage").getBoundingClientRect();
        const playBtn = document.getElementById("playPauseBtn").getBoundingClientRect();
        const nextBtn = document.getElementById("nextMoveBtn").getBoundingClientRect();
        const closeBtn = document.getElementById("closeModalBtn").getBoundingClientRect();
        const dancer = document.getElementById("stageDancerWrap").getBoundingClientRect();
        const cards = [...document.querySelectorAll(".audio-tip-card")].map((c) => ({
          tag: c.tagName,
          tipFor: c.getAttribute("data-tip-for"),
          pressed: c.getAttribute("aria-pressed"),
          text: c.textContent.replace(/\\s+/g, " ").trim(),
        }));
        const homePaused = [...document.querySelectorAll("#groovesGrid video.move-video")].every((v) => v.paused);
        return {
          tipsHidden: document.getElementById("audioOnboardingStrip").hidden,
          headerBottom: Math.round(header.bottom),
          tipsTop: Math.round(tips.top),
          tipsBottom: Math.round(tips.bottom),
          barTop: Math.round(bar.top),
          stageTop: Math.round(stage.top),
          playVisible: playBtn.top >= 0 && playBtn.bottom <= window.innerHeight,
          nextVisible: nextBtn.top >= 0 && nextBtn.bottom <= window.innerHeight,
          closeVisible: closeBtn.top >= 0 && closeBtn.bottom <= window.innerHeight,
          dancerVisible: dancer.top >= 0 && dancer.bottom <= window.innerHeight + 8,
          cards,
          homePaused,
        };
      })()`);

      assert.equal(layout.tipsHidden, false, `${vp.name}: audio tips should show on first visit`);
      assert.ok(layout.tipsTop >= layout.headerBottom - 4, `${vp.name}: tips must appear below audio controls`);
      assert.ok(layout.tipsBottom <= layout.barTop + 4, `${vp.name}: tips must appear above music bar`);
      assert.ok(layout.barTop <= layout.stageTop + 4, `${vp.name}: music bar must appear above stage`);
      assert.equal(layout.playVisible, true, `${vp.name}: Pause button must be visible`);
      assert.equal(layout.nextVisible, true, `${vp.name}: Next Move button must be visible`);
      assert.equal(layout.closeVisible, true, `${vp.name}: Close button must be visible`);
      assert.equal(layout.dancerVisible, true, `${vp.name}: Stage dancer must remain visible`);
      assert.equal(layout.homePaused, true, `${vp.name}: Homepage previews must pause when player opens`);
      assert.deepEqual(layout.cards.map((c) => c.tag), ["BUTTON", "BUTTON", "BUTTON"]);
      assert.deepEqual(layout.cards.map((c) => c.tipFor), ["songs", "beat", "own"]);
      assert.ok(layout.cards[0].text.includes("Try our songs!") && layout.cards[0].text.includes("Explore our hip-hop music."));
      assert.ok(layout.cards[1].text.includes("Start here!") && layout.cards[1].text.includes("Find your groove with just the beat."));
      assert.ok(layout.cards[2].text.includes("Your favourite songs!") && layout.cards[2].text.includes("Go silent and match the BPM."));
      await evalJs(`document.getElementById("closeModalBtn").click()`);
    }

    // Interactive click + keyboard + Got it + Audio Tips toggle (no scroll to bottom)
    await evalJs(`document.getElementById("startRandomDpaBtn").click()`);
    await new Promise((r) => setTimeout(r, 200));
    const initialMove = await evalJs(`document.getElementById("playerMoveTitle").textContent`);

    // Click blue card -> H4 Songs (100 · Classic — Robot Factory Mix 1)
    await evalJs(`document.querySelector('.audio-tip-card[data-tip-for="songs"]').click()`);
    await new Promise((r) => setTimeout(r, 150));
    const afterBlue = await evalJs(`(() => ({
      open: document.getElementById("playerModal").classList.contains("is-open"),
      move: document.getElementById("playerMoveTitle").textContent,
      modeBtn: document.querySelector('[data-audio-mode="songs"]').getAttribute("aria-pressed"),
      tipCard: document.querySelector('[data-tip-for="songs"]').getAttribute("aria-pressed"),
      bpm: document.getElementById("bpmDisplay").textContent,
      song: document.getElementById("songSelect").value,
      scrollTop: document.querySelector(".player-shell").scrollTop,
    }))()`);
    assert.equal(afterBlue.open, true);
    assert.equal(afterBlue.move, initialMove);
    assert.equal(afterBlue.modeBtn, "true");
    assert.equal(afterBlue.tipCard, "true");
    assert.equal(afterBlue.bpm, "100 BPM");
    assert.equal(afterBlue.song, "100-robot-factory-1");
    assert.equal(afterBlue.scrollTop, 0);

    // Click yellow card -> Own Music
    await evalJs(`document.querySelector('.audio-tip-card[data-tip-for="own"]').click()`);
    const afterYellow = await evalJs(`document.querySelector('[data-audio-mode="own"]').getAttribute("aria-pressed")`);
    assert.equal(afterYellow, "true");

    // Keyboard activation (Space/Enter) on green card -> Beat Only
    await evalJs(`document.querySelector('.audio-tip-card[data-tip-for="beat"]').focus()`);
    await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
    await cdp.send("Input.dispatchKeyEvent", { type: "char", text: "\r", unmodifiedText: "\r" });
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
    const afterEnterGreen = await evalJs(`document.querySelector('[data-audio-mode="beat"]').getAttribute("aria-pressed")`);
    assert.equal(afterEnterGreen, "true");

    // Got it! dismisses & persists; Audio Tips reopens WITHOUT scrolling to bottom
    await evalJs(`document.getElementById("dismissAudioTipsBtn").click()`);
    assert.equal(await evalJs(`document.getElementById("audioOnboardingStrip").hidden`), true);
    assert.equal(await evalJs(`localStorage.getItem("h4_dpa_audio_tips_dismissed_v1")`), "1");
    await evalJs(`document.getElementById("audioTipsToggleBtn").click()`);
    const afterReopen = await evalJs(`({
      hidden: document.getElementById("audioOnboardingStrip").hidden,
      scrollTop: document.querySelector(".player-shell").scrollTop,
    })`);
    assert.equal(afterReopen.hidden, false);
    assert.equal(afterReopen.scrollTop, 0, "Reopening Audio Tips must NOT scroll to bottom");
    await evalJs(`document.getElementById("closeModalBtn").click()`);

    // Mobile viewport check (390x844)
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await evalJs(`localStorage.clear()`);
    await cdp.send("Page.reload", { ignoreCache: true });
    await waitForCondition(`document.readyState === "complete" && !!document.getElementById("startRandomDpaBtn")`);
    await evalJs(`document.getElementById("startRandomDpaBtn").click()`);
    await new Promise((r) => setTimeout(r, 250));
    await saveShot("04-audio-tips-mobile-390x844.png");
    const mobileOverflow = await evalJs(`document.querySelector(".player-shell").scrollWidth > window.innerWidth + 2`);
    assert.equal(mobileOverflow, false, "Mobile player with audio tips must not overflow horizontally");
  } finally {
    if (cdp) cdp.close();
    chrome.kill();
    srv.server.close();
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch (_) {}
  }
});
