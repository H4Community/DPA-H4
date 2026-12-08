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
const SHOT_DIR = process.env.H4_VOCAB_SHOT_DIR
  ? path.resolve(process.env.H4_VOCAB_SHOT_DIR)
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
  ".m4a": "audio/mp4",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
};

const EXPECTED_VOCAB = [
  {
    id: "cross-step",
    num: "01",
    name: "Basic Top Rock: Cross Step",
    buttonText: "Practice Cross Step",
    exactVideo: "Characters/Videos/Basic Top Rock - Cross Step.mp4",
    poster: "images/characters/vocab-cross-step.png",
  },
  {
    id: "bart-simpson",
    num: "02",
    name: "Bart Simpson",
    buttonText: "Practice Bart Simpson",
    exactVideo: "Characters/Videos/Bart Simpson.mp4",
    poster: "images/characters/vocab-bart-simpson.png",
  },
  {
    id: "humpty-dance",
    num: "03",
    name: "Humpty Dance",
    buttonText: "Practice Humpty Dance",
    exactVideo: "Characters/Videos/Humpty Dance.mp4",
    poster: "images/characters/vocab-humpty-dance.png",
  },
  {
    id: "smurf",
    num: "04",
    name: "The Smurf",
    buttonText: "Practice The Smurf",
    exactVideo: "Characters/Videos/Smurf.mp4",
    poster: "images/characters/vocab-smurf.png",
  },
];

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
      if (range && (ext === ".mp4" || ext === ".mp3" || ext === ".m4a")) {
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

test("Dance Vocabulary assets exist at exact GitHub paths", () => {
  for (const item of EXPECTED_VOCAB) {
    assert.equal(
      fs.existsSync(path.join(REPO_ROOT, item.exactVideo)),
      true,
      `Missing expected video asset: ${item.exactVideo}`
    );
    assert.equal(
      fs.existsSync(path.join(REPO_ROOT, item.poster)),
      true,
      `Missing expected static poster: ${item.poster}`
    );
  }
});

test("Dance Vocabulary section, lazy loading, framing, solo practice, DPA isolation, and responsive layouts", async (t) => {
  const chromeBin = findChromeBinary();
  if (!chromeBin) {
    t.skip("Chrome/Edge binary not found");
    return;
  }
  if (SHOT_DIR) fs.mkdirSync(SHOT_DIR, { recursive: true });

  const srv = await startAssetServer();
  const port = 10900 + Math.floor(Math.random() * 400);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "h4-vocab-test-"));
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

    const evalJs = async (expression) => {
      const r = await cdp.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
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
      if (!SHOT_DIR) return;
      const shot = await cdp.send("Page.captureScreenshot", { format: "png" });
      fs.writeFileSync(path.join(SHOT_DIR, filename), Buffer.from(shot.data, "base64"));
    };

    // 1. Initial homepage load: ZERO vocabulary MP4 downloads before scrolling
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1366, height: 768, deviceScaleFactor: 1, mobile: false });
    await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
    srv.setMp4Delay(500);
    await cdp.send("Page.navigate", { url: srv.baseUrl });
    await waitForCondition(`document.readyState === "complete" && !!document.getElementById("vocabularyGrid")`);
    await new Promise((r) => setTimeout(r, 350));

    const vocabVideos = new Set(EXPECTED_VOCAB.map((v) => v.exactVideo));
    const initialVocabDownloads = srv.requestedMp4s.filter((f) => vocabVideos.has(f));
    assert.deepEqual(initialVocabDownloads, [], `Vocabulary videos must NOT download during initial offscreen homepage load, got: ${initialVocabDownloads.join(", ")}`);

    // 2. Verify section placement, exact copy, and 4 cards + 10 foundational cards intact
    const sectionInfo = await evalJs(`(() => {
      const tenGrooves = document.getElementById("ten-grooves");
      const vocabSec = document.getElementById("dance-vocabulary");
      const chip = vocabSec.querySelector(".tag-chip")?.textContent?.trim();
      const heading = document.getElementById("vocabulary-heading")?.textContent?.trim();
      const subs = [...vocabSec.querySelectorAll(".section-sub")].map((el) => el.textContent.trim().replace(/\\s+/g, " "));
      const foundationalCount = document.querySelectorAll("#groovesGrid .groove-card").length;
      const cards = [...document.querySelectorAll("#vocabularyGrid .groove-card")].map((card) => ({
        id: card.getAttribute("data-vocab-card"),
        num: card.querySelector(".groove-num")?.textContent?.trim(),
        tag: card.querySelector(".groove-tag")?.textContent?.trim(),
        title: card.querySelector(".groove-title")?.textContent?.trim(),
        desc: card.querySelector(".groove-desc")?.textContent?.trim(),
        btn: card.querySelector("[data-vocab-idx]")?.textContent?.trim(),
        previewSrc: card.querySelector("video.move-video")?.getAttribute("data-preview-src"),
      }));
      return {
        immediatelyAfterTenGrooves: tenGrooves.nextElementSibling === vocabSec,
        chip,
        heading,
        subs,
        foundationalCount,
        cards,
      };
    })()`);

    assert.equal(sectionInfo.immediatelyAfterTenGrooves, true, "Dance Vocabulary section must sit immediately after #ten-grooves");
    assert.equal(sectionInfo.chip, "DANCE VOCABULARY");
    assert.equal(sectionInfo.heading, "Dance Moves You Can Use");
    assert.equal(sectionInfo.subs[0], "Build your dance vocabulary! Learn these hip-hop steps, mix them with your grooves, and create your own dance.");
    assert.equal(sectionInfo.subs[1], "Try a few moves, put them together and make them your own!");
    assert.equal(sectionInfo.foundationalCount, 10, "Existing 10 foundational groove cards must remain intact");
    assert.equal(sectionInfo.cards.length, 4, "Exactly 4 vocabulary cards must render");

    for (let i = 0; i < EXPECTED_VOCAB.length; i++) {
      const exp = EXPECTED_VOCAB[i];
      const got = sectionInfo.cards[i];
      assert.equal(got.id, exp.id);
      assert.equal(got.num, exp.num);
      assert.equal(got.tag, "Vocabulary");
      assert.equal(got.title, exp.name);
      assert.ok(got.btn.includes(exp.buttonText), `Button should include "${exp.buttonText}", got "${got.btn}"`);
      assert.equal(decodeURIComponent(got.previewSrc), exp.exactVideo, `Video path mismatch for ${exp.id}`);
    }

    // 3. Scroll into view while MP4s delayed -> check frame-0 static posters (no zoom flash, no cropping)
    await evalJs(`document.getElementById("dance-vocabulary").scrollIntoView({ behavior: "instant", block: "start" })`);
    await new Promise((r) => setTimeout(r, 150));

    const posterCheck = await evalJs(`(() => {
      return [...document.querySelectorAll("#vocabularyGrid .groove-art")].map((art) => {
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
          muted: v ? v.muted : false,
          loop: v ? v.loop : false,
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

    for (const c of posterCheck) {
      assert.equal(c.hasPosterAttr, false, `${c.move}: preview video must not use native poster attribute`);
      assert.equal(c.muted, true, `${c.move}: preview video must be muted`);
      assert.equal(c.loop, true, `${c.move}: preview video must loop`);
      assert.equal(c.posterSrc, `images/posters/${c.move}.webp`, `${c.move}: poster must use frame-0 WebP`);
      assert.equal(c.imgTransform, c.videoTransform, `${c.move}: poster transform must match video transform`);
      assert.ok(c.deltaW <= 1 && c.deltaH <= 1, `${c.move}: poster size must match video within 1px (dW=${c.deltaW}, dH=${c.deltaH})`);
      assert.ok(c.deltaTop <= 1 && c.deltaLeft <= 1, `${c.move}: poster position must match video within 1px (dTop=${c.deltaTop}, dLeft=${c.deltaLeft})`);
    }

    // 4. Let all 4 vocabulary videos decode & reveal -> verify silent looping & settled state
    srv.setMp4Delay(0);
    const vocabReady = await waitForCondition(`(() => {
      const vids = [...document.querySelectorAll("#vocabularyGrid video.move-video")];
      return vids.length === 4 && vids.every((v) => v.classList.contains("is-ready") && v.readyState >= 2);
    })()`, 12000);
    assert.equal(vocabReady, true, "All 4 vocabulary videos must decode and reveal");

    const settledCheck = await evalJs(`(() => {
      const cards = [...document.querySelectorAll("#vocabularyGrid .groove-card")];
      const rows = new Set(cards.map((c) => Math.round(c.getBoundingClientRect().top)));
      return {
        rowCountAt1366: rows.size,
        allPostersHidden: [...document.querySelectorAll("#vocabularyGrid .groove-preview-poster")].every((p) => p.hidden),
        allSilentLooping: [...document.querySelectorAll("#vocabularyGrid video.move-video")].every((v) => v.muted && v.loop && !v.paused),
      };
    })()`);
    assert.equal(settledCheck.rowCountAt1366, 1, "All 4 vocabulary cards should sit in 1 row at 1366px");
    assert.equal(settledCheck.allPostersHidden, true, "Static posters should hide once videos decode");
    assert.equal(settledCheck.allSilentLooping, true, "All 4 vocabulary videos should loop silently in view");
    await evalJs(`window.scrollBy(0, -84)`);
    await new Promise((r) => setTimeout(r, 100));
    await saveShot("01-vocab-section-1366x768.png");

    // 5. Calm Motion pauses all vocabulary previews
    await evalJs(`document.getElementById("calmMotionBtn").click()`);
    const calmPaused = await evalJs(`[...document.querySelectorAll("#vocabularyGrid video.move-video")].every((v) => v.paused)`);
    assert.equal(calmPaused, true, "Calm Motion must pause all vocabulary videos");
    await evalJs(`document.getElementById("calmMotionBtn").click()`);

    // 6. Test each Practice button opens the exact vocabulary move, pauses homepage videos, and does NOT trigger DPA analytics
    await evalJs(`(() => {
      window.__vocabAnalyticsEvents = [];
      if (window.H4Analytics) {
        const origStart = window.H4Analytics.trackDpaStarted;
        const origComp = window.H4Analytics.trackDpaCompleted;
        window.H4Analytics.trackDpaStarted = (...a) => { window.__vocabAnalyticsEvents.push("dpa_started"); return origStart?.(...a); };
        window.H4Analytics.trackDpaCompleted = (...a) => { window.__vocabAnalyticsEvents.push("dpa_completed"); return origComp?.(...a); };
      }
    })()`);

    for (let idx = 0; idx < EXPECTED_VOCAB.length; idx++) {
      const exp = EXPECTED_VOCAB[idx];
      await evalJs(`document.querySelector('[data-vocab-idx="${idx}"]').click()`);
      const stageReady = await waitForCondition(`(() => {
        const v = document.querySelector("#stageDancerWrap video.move-video");
        return v && v.getAttribute("data-move") === "${exp.id}" && v.classList.contains("is-ready") && v.readyState >= 2;
      })()`, 8000);
      assert.equal(stageReady, true, `Stage video should load and reveal for ${exp.id}`);

      const stageInfo = await evalJs(`(() => {
        const st = window.__h4DpaSync.getState();
        const v = document.querySelector("#stageDancerWrap video.move-video");
        const homePaused = [...document.querySelectorAll("#vocabularyGrid video.move-video")].every((el) => el.paused);
        return {
          mode: st.mode,
          practiceCollection: st.practiceCollection,
          currentGrooveId: st.currentGrooveId,
          title: document.getElementById("playerMoveTitle").textContent.trim(),
          videoSrc: decodeURIComponent(new URL(v.currentSrc || v.src).pathname.replace(/^\\//, "")),
          muted: v.muted,
          loop: v.loop,
          customFraming: v.getAttribute("data-custom-framing"),
          callout: document.getElementById("stageEnergyCallout").textContent.trim(),
          homePaused,
        };
      })()`);

      assert.equal(stageInfo.mode, "solo");
      assert.equal(stageInfo.practiceCollection, "vocabulary");
      assert.equal(stageInfo.currentGrooveId, exp.id);
      assert.equal(stageInfo.videoSrc, exp.exactVideo);
      assert.equal(stageInfo.muted, true);
      assert.equal(stageInfo.loop, true);
      assert.equal(stageInfo.customFraming, "true");
      assert.notEqual(stageInfo.callout, "BEND THOSE KNEES!", `Stage callout for ${exp.id} must use vocabulary move energy line, not Bounce`);
      assert.equal(stageInfo.homePaused, true, "Homepage vocabulary videos must pause while practice player is open");

      await saveShot(`02-practice-${exp.id}.png`);
      await evalJs(`document.getElementById("closeModalBtn").click()`);
    }

    // 7. Verify vocabulary practice never triggers DPA analytics or awards Classroom Stars,
    //    and switching between vocabulary practice -> foundational practice -> 5-min DPA leaks zero state
    await evalJs(`document.querySelector('[data-vocab-idx="0"]').click()`);
    const starsBefore = await evalJs(`window.__h4DpaSync.getState().stars`);
    const analyticsDuringVocab = await evalJs(`window.__vocabAnalyticsEvents.slice()`);
    assert.deepEqual(analyticsDuringVocab, [], "Vocabulary practice must not fire DPA analytics events");

    // Close, open foundational Bounce practice, verify collection resets to grooves
    await evalJs(`document.getElementById("closeModalBtn").click()`);
    await evalJs(`document.querySelector('[data-solo-idx="0"]').click()`);
    const foundState = await evalJs(`window.__h4DpaSync.getState()`);
    assert.equal(foundState.practiceCollection, "grooves");
    assert.equal(foundState.currentGrooveId, "bounce");
    await evalJs(`document.getElementById("closeModalBtn").click()`);

    // Open standard 5-minute DPA and advance through 15 moves to confirm NO vocabulary ID ever appears
    await evalJs(`document.getElementById("startRandomDpaBtn").click()`);
    const dpaMoves = await evalJs(`(() => {
      const seen = [];
      for (let i = 0; i < 15; i++) {
        seen.push(window.__h4DpaSync.getState().currentGrooveId);
        document.getElementById("nextMoveBtn").click();
      }
      return seen;
    })()`);
    const vocabIds = new Set(EXPECTED_VOCAB.map((v) => v.id));
    for (const m of dpaMoves) {
      assert.equal(vocabIds.has(m), false, `Vocabulary move "${m}" must NEVER enter 5-minute DPA rotation`);
    }
    assert.equal(dpaMoves[0], "bounce", "5-minute DPA must still start with Bounce");
    assert.equal(await evalJs(`window.__h4DpaSync.getState().stars`), starsBefore, "Stars must remain unchanged");
    await evalJs(`document.getElementById("closeModalBtn").click()`);

    // 8. Blocked video fallback keeps static poster visible
    srv.setBlocked(["Characters/Videos/Smurf.mp4"]);
    await cdp.send("Page.reload", { ignoreCache: true });
    await waitForCondition(`document.readyState === "complete" && !!document.getElementById("vocabularyGrid")`);
    await evalJs(`document.getElementById("dance-vocabulary").scrollIntoView({ behavior: "instant", block: "start" })`);
    await new Promise((r) => setTimeout(r, 450));
    const smurfFallback = await evalJs(`(() => {
      const card = document.querySelector('[data-vocab-card="smurf"]');
      const v = card.querySelector("video.move-video");
      const p = card.querySelector(".groove-preview-poster");
      return { isReady: v.classList.contains("is-ready"), posterHidden: p.hidden };
    })()`);
    assert.equal(smurfFallback.isReady, false, "Blocked Smurf video must not mark ready");
    assert.equal(smurfFallback.posterHidden, false, "Blocked Smurf video must keep static poster visible");
    srv.setBlocked([]);

    // 9. Responsive layout checks at 1280x720, 1920x1080, 390x844, 320x568
    const viewports = [
      { name: "1280x720", width: 1280, height: 720, mobile: false, expectSingleRow: true },
      { name: "1920x1080", width: 1920, height: 1080, mobile: false, expectSingleRow: true },
      { name: "390x844", width: 390, height: 844, mobile: true, expectSingleRow: false },
      { name: "320x568", width: 320, height: 568, mobile: true, expectSingleRow: false },
    ];
    for (const vp of viewports) {
      await cdp.send("Emulation.setDeviceMetricsOverride", {
        width: vp.width,
        height: vp.height,
        deviceScaleFactor: 1,
        mobile: vp.mobile,
      });
      await cdp.send("Page.reload", { ignoreCache: true });
      await waitForCondition(`document.readyState === "complete" && !!document.getElementById("vocabularyGrid")`);
      await evalJs(`document.getElementById("dance-vocabulary").scrollIntoView({ behavior: "instant", block: "start" })`);
      await waitForCondition(`[...document.querySelectorAll("#vocabularyGrid video.move-video")].some((v) => v.classList.contains("is-ready"))`, 8000);
      await new Promise((r) => setTimeout(r, 250));

      const metrics = await evalJs(`(() => {
        const cards = [...document.querySelectorAll("#vocabularyGrid .groove-card")];
        const rows = new Set(cards.map((c) => Math.round(c.getBoundingClientRect().top)));
        return {
          overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
          rowCount: rows.size,
          cardCount: cards.length,
        };
      })()`);
      assert.equal(metrics.overflowX, false, `No horizontal overflow at ${vp.name}`);
      assert.equal(metrics.cardCount, 4);
      if (vp.expectSingleRow) {
        assert.equal(metrics.rowCount, 1, `Expected 4 cards in 1 row at ${vp.name}, got ${metrics.rowCount} rows`);
      }
      await saveShot(`03-responsive-${vp.name}.png`);
    }
  } finally {
    if (cdp) cdp.close();
    chrome.kill("SIGKILL");
    await new Promise((resolve) => srv.server.close(resolve));
    await new Promise((r) => setTimeout(r, 150));
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true });
    } catch (_) {}
  }
});
