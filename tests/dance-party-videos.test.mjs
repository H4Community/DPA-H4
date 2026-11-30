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
const SCREENSHOT_DIR = process.env.H4_DP_SCREENSHOT_DIR
  ? path.resolve(process.env.H4_DP_SCREENSHOT_DIR)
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

const DANCE_PARTY_FILES = ["GroupDance1.mp4", "GroupDance2.mp4", "Dance3.mp4"];

function findChromeBinary() {
  for (const p of CHROME_CANDIDATES) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

function startAssetServer() {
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
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${server.address().port}`,
        requestedMp4s,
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

test("Dance Party videos rotate cleanly, stay silent, fit without cropping, and fall back safely in real Chrome", async (t) => {
  const chromeBin = findChromeBinary();
  if (!chromeBin) {
    t.skip("Chrome/Edge binary not found");
    return;
  }

  if (SCREENSHOT_DIR) fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
  const srv = await startAssetServer();
  const port = 10900 + Math.floor(Math.random() * 400);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "h4-dp-video-test-"));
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
    const wsUrl = await waitForDevToolsJson(port);
    cdp = createCdpClient(wsUrl);
    await cdp.ready;
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Network.enable");

    // Lightweight test-only clock offset shim so Own Music mode can step quickly to Dance Party
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `(() => {
        const origNow = performance.now.bind(performance);
        let offsetMs = 0;
        const origSetInterval = window.setInterval.bind(window);
        const origClearInterval = window.clearInterval.bind(window);
        const registered1000 = new Map();
        window.setInterval = (fn, ms, ...args) => {
          const id = origSetInterval(fn, ms, ...args);
          if (ms === 1000 && typeof fn === "function") registered1000.set(id, fn);
          return id;
        };
        window.clearInterval = (id) => {
          registered1000.delete(id);
          return origClearInterval(id);
        };
        performance.now = () => origNow() + offsetMs;
        window.__h4AdvanceMs = (ms) => {
          offsetMs += ms;
          const ticks = Math.max(1, Math.floor(ms / 1000));
          for (let i = 0; i < ticks; i++) {
            for (const fn of Array.from(registered1000.values())) fn();
          }
        };
      })();`,
    });

    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 1366, height: 768, deviceScaleFactor: 1, mobile: false,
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

    const waitForCondition = async (expr, timeoutMs = 8000) => {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        if (await evalJs(expr)) return true;
        await new Promise((r) => setTimeout(r, 40));
      }
      return false;
    };

    const saveShot = async (filename) => {
      if (!SCREENSHOT_DIR) return;
      const shot = await cdp.send("Page.captureScreenshot", { format: "png" });
      fs.writeFileSync(path.join(SCREENSHOT_DIR, filename), Buffer.from(shot.data, "base64"));
    };

    // -----------------------------------------------------------------------
    // 1. Homepage load: ZERO Dance Party MP4 requests
    // -----------------------------------------------------------------------
    await cdp.send("Page.navigate", { url: srv.baseUrl });
    await waitForCondition(`document.readyState === "complete" && !!document.getElementById("startRandomDpaBtn")`);
    await new Promise((r) => setTimeout(r, 350));

    const homeDpRequests = srv.requestedMp4s.filter((f) => DANCE_PARTY_FILES.includes(f));
    assert.deepEqual(homeDpRequests, [], `Homepage must not request any Dance Party MP4s, got ${homeDpRequests}`);

    // Helper: advance Own Music session one interval at a time until Dance Party activates
    const advanceUntilDanceParty = async (maxSteps = 40) => {
      for (let i = 0; i < maxSteps; i++) {
        const st = await evalJs(`window.__h4DpaSync.getState()`);
        if (st.isDancePartyActive) return st;
        // Advance 2x8 = 16 beats at 120 BPM (8000ms) in 2 steps so rAF catches every bar transition cleanly
        await evalJs(`window.__h4AdvanceMs(4000)`);
        await new Promise((r) => setTimeout(r, 45));
        await evalJs(`window.__h4AdvanceMs(4000)`);
        await new Promise((r) => setTimeout(r, 45));
      }
      throw new Error("Timed out waiting to reach Dance Party interval");
    };

    const advancePastCurrentDanceParty = async () => {
      for (let i = 0; i < 6; i++) {
        const st = await evalJs(`window.__h4DpaSync.getState()`);
        if (!st.isDancePartyActive) return st;
        await evalJs(`window.__h4AdvanceMs(4200)`);
        await new Promise((r) => setTimeout(r, 45));
      }
      throw new Error("Timed out leaving Dance Party interval");
    };

    const inspectDancePartyVideo = async () => {
      return evalJs(`(() => {
        const wrap = document.getElementById("stageDancerWrap");
        const media = wrap.querySelector(".dance-party-media");
        const crew = wrap.querySelector(".dance-party-crew");
        const v = wrap.querySelector("video.dance-party-video");
        if (!v) return { present: false, crewHidden: crew ? crew.hidden : null };
        const vr = v.getBoundingClientRect();
        const mr = media ? media.getBoundingClientRect() : wrap.getBoundingClientRect();
        const wr = wrap.getBoundingClientRect();
        const cs = getComputedStyle(v);
        const naturalAspect = v.videoHeight > 0 ? v.videoWidth / v.videoHeight : 0;
        const renderedAspect = vr.height > 0 ? vr.width / vr.height : 0;
        return {
          present: true,
          srcAttr: v.getAttribute("src"),
          readyState: v.readyState,
          videoWidth: v.videoWidth,
          videoHeight: v.videoHeight,
          isReady: v.classList.contains("is-ready"),
          opacity: cs.opacity,
          objectFit: cs.objectFit,
          transform: cs.transform,
          mixBlendMode: cs.mixBlendMode,
          muted: v.muted,
          defaultMuted: v.defaultMuted,
          volume: v.volume,
          controls: v.controls,
          hasControlsAttr: v.hasAttribute("controls"),
          loop: v.loop,
          playsInline: v.playsInline,
          paused: v.paused,
          currentTime: v.currentTime,
          crewHidden: crew ? crew.hidden : null,
          width: Math.round(vr.width),
          height: Math.round(vr.height),
          naturalAspect: +naturalAspect.toFixed(3),
          renderedAspect: +renderedAspect.toFixed(3),
          fitsWithinMedia: vr.left >= mr.left - 2 && vr.right <= mr.right + 2 && vr.top >= mr.top - 2 && vr.bottom <= mr.bottom + 2,
          fitsWithinWrap: vr.left >= wr.left - 2 && vr.right <= wr.right + 2 && vr.top >= wr.top - 2 && vr.bottom <= wr.bottom + 2,
        };
      })()`);
    };

    // Start 5-min random DPA, switch to Own Music at 120 BPM for fast deterministic progression
    await evalJs(`(() => {
      document.getElementById("startRandomDpaBtn").click();
      document.querySelector('.audio-mode-btn[data-audio-mode="own"]').click();
      for (let i = 0; i < 4; i++) document.getElementById("bpmUpBtn").click(); // 100 -> 120 BPM
    })()`);
    await new Promise((r) => setTimeout(r, 100));

    // -----------------------------------------------------------------------
    // 2. Verify all 3 Dance Party videos individually + rotation 1 -> 2 -> 3
    // -----------------------------------------------------------------------
    const expectedOrder = ["GroupDance1.mp4", "GroupDance2.mp4", "Dance3.mp4"];
    for (let idx = 0; idx < expectedOrder.length; idx++) {
      const expectedSrc = expectedOrder[idx];
      const st = await advanceUntilDanceParty();
      assert.equal(st.activeDancePartyVideo, expectedSrc, `Wildcard #${idx + 1} must play ${expectedSrc}`);

      const loaded = await waitForCondition(`(() => {
        const v = document.querySelector("#stageDancerWrap video.dance-party-video");
        return !!(v && v.classList.contains("is-ready") && v.readyState >= 2 && v.videoWidth > 0 && !v.paused);
      })()`, 8000);
      assert.equal(loaded, true, `${expectedSrc} must decode, reveal, and play automatically`);

      const info = await inspectDancePartyVideo();
      assert.equal(info.srcAttr, expectedSrc);
      assert.equal(info.objectFit, "contain");
      assert.equal(info.transform, "none", `${expectedSrc} must not inherit foundational scale transform`);
      assert.equal(info.mixBlendMode, "normal", `${expectedSrc} must not apply multiply blend over opaque background`);
      assert.equal(info.muted, true);
      assert.equal(info.defaultMuted, true);
      assert.equal(info.volume, 0);
      assert.equal(info.controls, false);
      assert.equal(info.hasControlsAttr, false);
      assert.equal(info.loop, true);
      assert.equal(info.playsInline, true);
      assert.equal(info.crewHidden, true, "Static crew fallback must hide once video frame is ready");
      assert.equal(info.fitsWithinMedia, true, `${expectedSrc} must fit completely inside .dance-party-media without cropping`);
      assert.equal(info.fitsWithinWrap, true, `${expectedSrc} must fit completely inside .stage-dancer-wrap without cropping`);
      assert.ok(
        Math.abs(info.renderedAspect - info.naturalAspect) < 0.04,
        `${expectedSrc} aspect ratio must be preserved (natural ${info.naturalAspect}, rendered ${info.renderedAspect})`
      );

      // Verify unmute attempts are immediately neutralized
      const afterUnmuteAttempt = await evalJs(`(() => {
        const v = document.querySelector("#stageDancerWrap video.dance-party-video");
        v.muted = false;
        v.volume = 1;
        v.dispatchEvent(new Event("volumechange"));
        return { muted: v.muted, volume: v.volume };
      })()`);
      assert.equal(afterUnmuteAttempt.muted, true, "Dance Party video must re-mute if unmute is attempted");
      assert.equal(afterUnmuteAttempt.volume, 0, "Dance Party video volume must stay 0");

      // Capture screenshots at 1366x768 for all 3 videos
      await saveShot(`1366x768-dp${idx + 1}-${expectedSrc.replace(".mp4", "")}.png`);

      // On first Dance Party, also verify responsive viewports, audio modes, and pause/resume!
      if (idx === 0) {
        // Test all 3 audio modes while Dance Party is active
        for (const mode of ["beat", "songs", "own"]) {
          await evalJs(`document.querySelector('.audio-mode-btn[data-audio-mode="${mode}"]').click()`);
          await new Promise((r) => setTimeout(r, 80));
          const modeCheck = await evalJs(`(() => {
            const v = document.querySelector("#stageDancerWrap video.dance-party-video");
            const st = window.__h4DpaSync.getState();
            return { audioMode: st.audioMode, isDp: st.isDancePartyActive, muted: v?.muted, volume: v?.volume };
          })()`);
          assert.equal(modeCheck.audioMode, mode);
          assert.equal(modeCheck.isDp, true, `Switching to ${mode} must not exit Dance Party`);
          assert.equal(modeCheck.muted, true, `Video must remain muted in ${mode} mode`);
          assert.equal(modeCheck.volume, 0, `Video volume must remain 0 in ${mode} mode`);
        }

        // Pause and resume from same position
        await new Promise((r) => setTimeout(r, 150));
        await evalJs(`document.getElementById("playPauseBtn").click()`);
        await new Promise((r) => setTimeout(r, 80));
        const pausedInfo = await inspectDancePartyVideo();
        assert.equal(pausedInfo.paused, true, "Pausing session must pause Dance Party video");
        const pausedTime = pausedInfo.currentTime;

        await evalJs(`document.getElementById("playPauseBtn").click()`);
        await new Promise((r) => setTimeout(r, 150));
        const resumedInfo = await inspectDancePartyVideo();
        assert.equal(resumedInfo.paused, false, "Resuming session must resume Dance Party video");
        assert.ok(resumedInfo.currentTime >= pausedTime - 0.05, "Resumed video should continue from paused position");

        // Verify additional viewports: 1280x720, 1920x1080, 390x844 mobile
        for (const vp of [
          { name: "1280x720", width: 1280, height: 720, mobile: false },
          { name: "1920x1080", width: 1920, height: 1080, mobile: false },
          { name: "390x844-mobile", width: 390, height: 844, mobile: true },
        ]) {
          await cdp.send("Emulation.setDeviceMetricsOverride", {
            width: vp.width, height: vp.height, deviceScaleFactor: 1, mobile: vp.mobile,
          });
          if (vp.mobile) {
            await evalJs(`document.getElementById("playerStage").scrollIntoView({ block: "start" })`);
          }
          await new Promise((r) => setTimeout(r, 100));
          const vpInfo = await inspectDancePartyVideo();
          assert.equal(vpInfo.fitsWithinMedia, true, `GroupDance1 must fit without cropping at ${vp.name}`);
          assert.ok(
            Math.abs(vpInfo.renderedAspect - vpInfo.naturalAspect) < 0.04,
            `Aspect ratio preserved at ${vp.name}`
          );
          await saveShot(`${vp.name}-dp1-GroupDance1.png`);
        }

        // Restore 1366x768 desktop
        await cdp.send("Emulation.setDeviceMetricsOverride", {
          width: 1366, height: 768, deviceScaleFactor: 1, mobile: false,
        });
        await new Promise((r) => setTimeout(r, 80));
      }

      if (idx === 2) {
        // Also check Dance3.mp4 (landscape 16:9) on 390px mobile
        await cdp.send("Emulation.setDeviceMetricsOverride", {
          width: 390, height: 844, deviceScaleFactor: 1, mobile: true,
        });
        await evalJs(`document.getElementById("playerStage").scrollIntoView({ block: "start" })`);
        await new Promise((r) => setTimeout(r, 100));
        const mobInfo = await inspectDancePartyVideo();
        assert.equal(mobInfo.fitsWithinMedia, true, "Dance3.mp4 (16:9) must fit without cropping at 390px mobile");
        await saveShot(`390x844-mobile-dp3-Dance3.png`);
        await cdp.send("Emulation.setDeviceMetricsOverride", {
          width: 1366, height: 768, deviceScaleFactor: 1, mobile: false,
        });
        await new Promise((r) => setTimeout(r, 80));
      }

      if (idx < expectedOrder.length - 1) {
        await advancePastCurrentDanceParty();
      }
    }

    // -----------------------------------------------------------------------
    // 3. Manual Next Move stops Dance Party video & switches to foundational dancer
    // -----------------------------------------------------------------------
    await evalJs(`document.getElementById("nextMoveBtn").click()`);
    await new Promise((r) => setTimeout(r, 100));
    const afterManualNext = await evalJs(`(() => ({
      isDp: window.__h4DpaSync.getState().isDancePartyActive,
      hasDpVideo: !!document.querySelector("#stageDancerWrap video.dance-party-video"),
      hasMoveVideo: !!document.querySelector("#stageDancerWrap video.move-video"),
    }))()`);
    assert.equal(afterManualNext.isDp, false);
    assert.equal(afterManualNext.hasDpVideo, false, "Manual next move must remove Dance Party video");
    assert.equal(afterManualNext.hasMoveVideo, true, "Manual next move must mount foundational dancer");

    // -----------------------------------------------------------------------
    // 4. Closing the player stops and cleans up video playback
    // -----------------------------------------------------------------------
    await evalJs(`document.getElementById("closeModalBtn").click()`);
    await new Promise((r) => setTimeout(r, 80));
    const afterClose = await evalJs(`(() => ({
      modalOpen: document.getElementById("playerModal").classList.contains("is-open"),
      stageHtml: document.getElementById("stageDancerWrap").innerHTML,
      anyDpVideo: document.querySelectorAll("video.dance-party-video").length,
    }))()`);
    assert.equal(afterClose.modalOpen, false);
    assert.equal(afterClose.stageHtml, "");
    assert.equal(afterClose.anyDpVideo, 0);

    // -----------------------------------------------------------------------
    // 5. Missing video (404) displays existing static Dance Party fallback
    // -----------------------------------------------------------------------
    srv.setBlockedAssets(["GroupDance1.mp4"]);
    await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
    await evalJs(`(() => {
      document.getElementById("startRandomDpaBtn").click();
      document.querySelector('.audio-mode-btn[data-audio-mode="own"]').click();
      for (let i = 0; i < 4; i++) document.getElementById("bpmUpBtn").click();
    })()`);
    await advanceUntilDanceParty();
    const fallbackShown = await waitForCondition(`(() => {
      const wrap = document.getElementById("stageDancerWrap");
      const crew = wrap.querySelector(".dance-party-crew");
      const v = wrap.querySelector("video.dance-party-video");
      return !!(crew && !crew.hidden && !v);
    })()`, 5000);
    assert.equal(fallbackShown, true, "Missing Dance Party video must fall back cleanly to static .dance-party-crew");
    await evalJs(`document.getElementById("closeModalBtn").click()`);
  } finally {
    try { cdp?.close(); } catch (_) {}
    try { chrome.kill(); } catch (_) {}
    srv.server.close();
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch (_) {}
  }
});
