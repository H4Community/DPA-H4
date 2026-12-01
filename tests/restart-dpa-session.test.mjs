import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const HTML = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
const SCRIPT_MATCH = HTML.match(/<script>([\s\S]*?)<\/script>/);
assert.ok(SCRIPT_MATCH, "index.html must contain an inline <script>");
const INLINE_JS = SCRIPT_MATCH[1];

const EXPECTED_INTRO_ORDER = [
  "bounce",
  "rock",
  "hop",
  "slide",
  "shift",
  "shake",
  "twist",
  "tick",
  "roll",
  "wave",
];

function createHarness(initialStorage = {}) {
  let perfNowMs = 1000;
  let audioNowSec = 10.0;
  let nextRafId = 1;
  let nextIntervalId = 1;
  let nextTimeoutId = 1;

  const rafQueue = new Map();
  const intervals = new Map();
  const timeouts = new Map();
  const storage = new Map(Object.entries(initialStorage));
  let synthNodeStarts = 0;

  class MockGainNode {
    constructor() {
      this.gain = {
        value: 1,
        setValueAtTime() {},
        exponentialRampToValueAtTime() {},
        cancelScheduledValues() {},
      };
    }
    connect() {}
    disconnect() {}
  }

  class MockNode {
    constructor() {
      this.frequency = { value: 0, setValueAtTime() {}, exponentialRampToValueAtTime() {} };
      this.type = "";
      this.buffer = null;
      this.onended = null;
    }
    connect() {}
    disconnect() {}
    start() { synthNodeStarts += 1; }
    stop() {}
  }

  class MockAudioContext {
    constructor() {
      this.state = "running";
      this.sampleRate = 44100;
      this.destination = {};
    }
    get currentTime() { return audioNowSec; }
    resume() { return Promise.resolve(); }
    createGain() { return new MockGainNode(); }
    createOscillator() { return new MockNode(); }
    createBuffer(ch, len) { return { getChannelData: () => new Float32Array(len) }; }
    createBufferSource() { return new MockNode(); }
    createBiquadFilter() { return { type: "bandpass", frequency: { value: 0 }, connect() {} }; }
  }

  let createdAudioEl = null;
  class MockAudioElement {
    constructor() {
      this.preload = "";
      this.volume = 1;
      this.src = "";
      this.currentTime = 0;
      this.paused = true;
      this.seeking = false;
      this.readyState = 4;
      this.playbackRate = 1;
      this.defaultPlaybackRate = 1;
      this.preservesPitch = false;
      this._listeners = new Map();
      this.playCalls = 0;
      createdAudioEl = this;
    }
    addEventListener(ev, fn) {
      if (!this._listeners.has(ev)) this._listeners.set(ev, []);
      this._listeners.get(ev).push(fn);
    }
    emit(ev) {
      for (const fn of (this._listeners.get(ev) || [])) fn({ type: ev });
    }
    pause() { this.paused = true; }
    get currentSrc() { return this.src; }
    play() {
      this.playCalls += 1;
      this.paused = false;
      this.emit("play");
      this.emit("playing");
      return Promise.resolve();
    }
  }

  function makeElement(id = "", tagName = "DIV", attrs = {}) {
    const classes = new Set();
    const listeners = new Map();
    const attrMap = new Map(Object.entries(attrs));
    const el = {
      id,
      tagName,
      textContent: "",
      innerHTML: "",
      value: "",
      src: "",
      readyState: 0,
      currentTime: 0,
      disabled: false,
      hidden: false,
      open: false,
      returnValue: "",
      dataset: {},
      style: {
        _props: {},
        setProperty(k, v) { this._props[k] = v; },
      },
      classList: {
        add(...c) { c.forEach((x) => classes.add(x)); },
        remove(...c) { c.forEach((x) => classes.delete(x)); },
        toggle(c, force) {
          if (force === undefined) {
            if (classes.has(c)) { classes.delete(c); return false; }
            classes.add(c); return true;
          }
          if (force) classes.add(c); else classes.delete(c);
          return !!force;
        },
        contains(c) { return classes.has(c); },
      },
      setAttribute(k, v) { attrMap.set(k, String(v)); },
      getAttribute(k) { return attrMap.has(k) ? attrMap.get(k) : null; },
      removeAttribute(k) { attrMap.delete(k); if (k === "src") el.src = ""; },
      addEventListener(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      click() {
        for (const fn of (listeners.get("click") || [])) fn({ target: el, preventDefault() {} });
      },
      dispatch(ev, extra = {}) {
        for (const fn of (listeners.get(ev) || [])) fn({ target: el, preventDefault() {}, ...extra });
      },
      showModal() {
        el.open = true;
      },
      close(val = "") {
        el.open = false;
        el.returnValue = val;
        el.dispatch("close");
      },
      focus() {},
      querySelector() { return null; },
      querySelectorAll() { return []; },
      closest() { return null; },
      appendChild() {},
      insertBefore() {},
      load() {},
      pause() {},
      play() { return Promise.resolve(); },
      remove() {},
    };
    return el;
  }

  const elementsById = new Map();
  const getOrMake = (id, tagName = "DIV") => {
    if (!elementsById.has(id)) elementsById.set(id, makeElement(id, tagName));
    return elementsById.get(id);
  };

  getOrMake("restartConfirmDialog", "DIALOG");
  getOrMake("musicVolSlider", "INPUT").value = "0.85";
  getOrMake("songSelect", "SELECT");

  const audioModeBtns = [
    makeElement("", "BUTTON", { "data-audio-mode": "songs" }),
    makeElement("", "BUTTON", { "data-audio-mode": "beat" }),
    makeElement("", "BUTTON", { "data-audio-mode": "own" }),
  ];
  const bpmTierBtns = [95, 100, 110, 115].map((bpm) =>
    makeElement("", "BUTTON", { "data-bpm-tier": String(bpm) })
  );
  const beatBoxes = Array.from({ length: 8 }, () => makeElement("", "DIV"));
  const bodyEl = makeElement("body", "BODY");
  const docListeners = new Map();

  const documentMock = {
    body: bodyEl,
    hidden: false,
    activeElement: bodyEl,
    getElementById: (id) => getOrMake(id),
    querySelector: (sel) => {
      if (sel === ".player-shell") return getOrMake("playerShell");
      return null;
    },
    querySelectorAll: (sel) => {
      if (sel === ".audio-mode-btn" || sel === ".audio-mode-btn[data-audio-mode]") return audioModeBtns;
      if (sel === ".bpm-tier-btn") return bpmTierBtns;
      if (sel === ".beat-box") return beatBoxes;
      return [];
    },
    createElement: (tag) => {
      const el = makeElement("", tag.toUpperCase());
      if (tag.toLowerCase() === "video") el.canPlayType = () => "probably";
      return el;
    },
    addEventListener: (ev, fn) => {
      if (!docListeners.has(ev)) docListeners.set(ev, []);
      docListeners.get(ev).push(fn);
    },
    dispatchEvent: (ev, extra = {}) => {
      for (const fn of (docListeners.get(ev) || [])) fn({ preventDefault() {}, ...extra });
    },
  };

  const windowMock = {
    location: { href: "https://dance.h4community.org/" },
    AudioContext: MockAudioContext,
    webkitAudioContext: MockAudioContext,
    Audio: MockAudioElement,
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => { storage.set(k, String(v)); },
    },
    addEventListener() {},
    __h4DpaSync: null,
  };

  const sandbox = {
    window: windowMock,
    document: documentMock,
    localStorage: windowMock.localStorage,
    navigator: { userAgent: "Mozilla/5.0 Chrome/135.0.0.0" },
    Audio: MockAudioElement,
    URL,
    performance: { now: () => perfNowMs },
    requestAnimationFrame: (cb) => {
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    },
    cancelAnimationFrame: (id) => { rafQueue.delete(id); },
    setInterval: (cb, ms) => {
      const id = nextIntervalId++;
      intervals.set(id, { cb, ms, nextAt: perfNowMs + ms });
      return id;
    },
    clearInterval: (id) => { intervals.delete(id); },
    setTimeout: (cb, ms) => {
      const id = nextTimeoutId++;
      timeouts.set(id, { cb, at: perfNowMs + ms });
      return id;
    },
    clearTimeout: (id) => { timeouts.delete(id); },
    console,
    Math,
    Date,
    Set,
    Map,
    Array,
    Number,
    String,
    Boolean,
    Object,
    Promise,
  };
  sandbox.globalThis = sandbox;
  windowMock.document = documentMock;

  vm.runInNewContext(INLINE_JS, sandbox, { filename: "index.html" });

  function stepMs(deltaMs) {
    const step = 50;
    let remaining = deltaMs;
    while (remaining > 0) {
      const chunk = Math.min(step, remaining);
      perfNowMs += chunk;
      audioNowSec += chunk / 1000;
      remaining -= chunk;

      if (createdAudioEl && !createdAudioEl.paused) {
        createdAudioEl.currentTime += (chunk / 1000) * createdAudioEl.playbackRate;
      }

      for (const [id, t] of Array.from(timeouts.entries())) {
        if (t.at <= perfNowMs) {
          timeouts.delete(id);
          t.cb();
        }
      }
      for (const [, iv] of Array.from(intervals.entries())) {
        while (iv.nextAt <= perfNowMs) {
          iv.nextAt += iv.ms;
          iv.cb();
        }
      }
      const cbs = Array.from(rafQueue.entries());
      rafQueue.clear();
      for (const [, cb] of cbs) cb(perfNowMs);
    }
  }

  return {
    api: windowMock.__h4DpaSync,
    elementsById,
    audioModeBtns,
    bpmTierBtns,
    beatBoxes,
    bodyEl,
    documentMock,
    getAudioEl: () => createdAudioEl,
    getActiveCounts: () => ({
      raf: rafQueue.size,
      intervals: intervals.size,
      timeouts: timeouts.size,
      synthNodeStarts,
    }),
    resetSynthCount: () => { synthNodeStarts = 0; },
    stepMs,
    getState: () => windowMock.__h4DpaSync.getState(),
    openRandomDpa: () => getOrMake("startRandomDpaBtn").click(),
    openSolo: (idx = 0) => {
      const btn = makeElement("", "BUTTON", { "data-solo-idx": String(idx) });
      getOrMake("groovesGrid").dispatch("click", {
        target: { closest: (sel) => (sel === "[data-solo-idx]" ? btn : null) },
      });
    },
    clickRestart: () => getOrMake("restartSessionBtn").click(),
    confirmRestart: () => getOrMake("restartConfirmDialog").close("restart"),
    cancelRestart: () => getOrMake("restartConfirmDialog").close("cancel"),
    escapeRestart: () => getOrMake("restartConfirmDialog").close(""),
    clickPauseResume: () => getOrMake("playPauseBtn").click(),
    clickClose: () => getOrMake("closeModalBtn").click(),
    setAudioMode: (modeKey) => {
      const btn = audioModeBtns.find((b) => b.getAttribute("data-audio-mode") === modeKey);
      assert.ok(btn, `Missing audio mode button ${modeKey}`);
      btn.click();
    },
    selectBpmTier: (bpm) => {
      const btn = bpmTierBtns.find((b) => Number(b.getAttribute("data-bpm-tier")) === bpm);
      assert.ok(btn, `Missing BPM tier button ${bpm}`);
      btn.click();
    },
    selectSong: (songId) => {
      const sel = getOrMake("songSelect");
      sel.value = songId;
      sel.dispatch("change");
    },
    setVolume: (vol) => {
      const slider = getOrMake("musicVolSlider");
      slider.value = String(vol);
      slider.dispatch("input");
    },
  };
}

test("1 & 2. Restart during normal playback and while paused resets session and auto-starts playback", () => {
  const h = createHarness();
  h.openRandomDpa();
  h.stepMs(15000);
  assert.ok(h.getState().totalSecondsLeft < 300);
  assert.notEqual(h.getState().currentGrooveId, "bounce");

  // 1) Restart during normal playback
  h.clickRestart();
  assert.equal(h.getState().restartConfirmOpen, true);
  assert.equal(h.getState().isPlaying, false, "Confirmation must temporarily pause playback");
  h.confirmRestart();
  let s = h.getState();
  assert.equal(s.restartConfirmOpen, false);
  assert.equal(s.isPlaying, true);
  assert.equal(s.totalSecondsLeft, 300);
  assert.equal(s.currentGrooveId, "bounce");
  assert.equal(s.nextGrooveId, "rock");
  assert.equal(s.introSequenceRemaining, 8);

  // 2) Restart while already paused
  h.stepMs(12000);
  h.clickPauseResume();
  assert.equal(h.getState().isPlaying, false);
  h.clickRestart();
  assert.equal(h.getState().restartConfirmOpen, true);
  h.confirmRestart();
  s = h.getState();
  assert.equal(s.isPlaying, true, "Confirming Restart while paused must begin playback automatically");
  assert.equal(s.totalSecondsLeft, 300);
  assert.equal(s.currentGrooveId, "bounce");
});

test("3 & 4. Cancel confirmation preserves progress and respects prior playing/paused state", () => {
  const h = createHarness();
  h.openRandomDpa();
  h.stepMs(14000);
  const before = h.getState();
  assert.equal(before.isPlaying, true);

  // 3) Cancel during playback -> resumes
  h.clickRestart();
  assert.equal(h.getState().isPlaying, false);
  h.cancelRestart();
  const afterPlayCancel = h.getState();
  assert.equal(afterPlayCancel.isPlaying, true);
  assert.equal(afterPlayCancel.totalSecondsLeft, before.totalSecondsLeft);
  assert.equal(afterPlayCancel.currentGrooveId, before.currentGrooveId);
  assert.equal(afterPlayCancel.introSequenceRemaining, before.introSequenceRemaining);

  // 4) Cancel while paused -> stays paused
  h.clickPauseResume();
  const pausedBefore = h.getState();
  assert.equal(pausedBefore.isPlaying, false);
  h.clickRestart();
  h.escapeRestart();
  const afterPausedCancel = h.getState();
  assert.equal(afterPausedCancel.isPlaying, false);
  assert.equal(afterPausedCancel.totalSecondsLeft, pausedBefore.totalSecondsLeft);
  assert.equal(afterPausedCancel.currentGrooveId, pausedBefore.currentGrooveId);
});

test("5 & 13. Restart during Dance Party clears Dance Party and restores 2:00 + 10-technique gate", () => {
  const h = createHarness();
  h.openRandomDpa();
  // Progress past 2:00 and all 10 techniques until Dance Party activates
  for (let i = 0; i < 40 && !h.getState().isDancePartyActive; i++) {
    h.stepMs(5000);
  }
  assert.equal(h.getState().isDancePartyActive, true, "Dance Party should activate after 2:00 and 10 moves");

  h.clickRestart();
  h.confirmRestart();
  const s = h.getState();
  assert.equal(s.isDancePartyActive, false);
  assert.equal(s.currentIntervalType, "groove");
  assert.equal(s.currentGrooveId, "bounce");
  assert.equal(s.totalSecondsLeft, 300);
  assert.equal(s.completedGrooveIds.length, 0);
  assert.equal(s.dancePartyCount, 0);
  assert.equal(h.elementsById.get("playerStage").classList.contains("is-dance-party"), false);

  // Advance 115 seconds (under 2:00) — Dance Party must NOT trigger
  for (let i = 0; i < 23; i++) {
    h.stepMs(5000);
    assert.equal(h.getState().isDancePartyActive, false, "Dance Party must not trigger before 2:00");
  }
});

test("6, 7 & 8. Restart preserves Hype tier switch, Block Party Brass calibrated Count 1, and manual BPM", async () => {
  const h = createHarness();
  h.openRandomDpa();
  h.setAudioMode("songs");
  await Promise.resolve();

  // 6) Switch from Classic (100) to Hype (115)
  h.selectBpmTier(115);
  await Promise.resolve();
  const hypeSongId = h.getState().currentSongId;
  assert.equal(h.getState().currentBpm, 115);

  h.stepMs(10000);
  h.clickRestart();
  h.confirmRestart();
  await Promise.resolve();
  assert.equal(h.getState().audioMode, "songs");
  assert.equal(h.getState().currentSongId, hypeSongId);
  assert.equal(h.getState().currentBpm, 115);
  assert.equal(h.getState().totalSecondsLeft, 300);

  // 7 & 8) Select Block Party Brass and manually adjust BPM (+5)
  const bpb = h.api.SONGS.find((s) => /block party brass/i.test(s.title));
  assert.ok(bpb, "Block Party Brass must exist in SONGS");
  h.selectSong(bpb.id);
  await Promise.resolve();
  const manualBpm = bpb.bpm + 5;
  h.elementsById.get("bpmUpBtn").click();
  assert.equal(h.getState().currentBpm, manualBpm);

  // Advance past Count 1 so playback is well into the track
  h.stepMs(10000);
  assert.equal(h.getState().hasActiveBeat, true);

  // Restart and verify Count 1 waits for calibrated firstCountOneSec
  h.clickRestart();
  h.confirmRestart();
  await Promise.resolve();

  const firstCountOneSec = h.api.getSongFirstCountOneSec(bpb);
  assert.ok(firstCountOneSec > 0.5, "Block Party Brass must have a calibrated intro before Count 1");
  const expectedRate = manualBpm / bpb.exactBpm;
  assert.ok(Math.abs(h.getAudioEl().playbackRate - expectedRate) < 1e-4, "Playback rate must preserve manual BPM");
  assert.equal(h.getState().currentSongId, bpb.id);
  assert.equal(h.getState().currentBpm, manualBpm);
  assert.equal(h.getState().totalSecondsLeft, 300);

  // Before calibrated Count 1: counter remains inactive during intro
  h.stepMs(Math.floor((firstCountOneSec * 0.5 / expectedRate) * 1000));
  assert.equal(h.getState().isWaitingForIntro, true);
  assert.equal(h.getState().hasActiveBeat, false);

  // Cross calibrated Count 1: Count 1 activates cleanly
  h.stepMs(Math.ceil(((firstCountOneSec * 0.6) / expectedRate) * 1000));
  assert.equal(h.getState().isWaitingForIntro, false);
  assert.equal(h.getState().hasActiveBeat, true);
  assert.equal(h.getState().currentBeatInEight, 0);
});

test("9, 10 & 11. Restart preserves audio modes, 2x8/3x8, volume, Calm Motion, Audio Tips, and Stars without awarding a star", async () => {
  const h = createHarness({ h4_dpa_stars: "4" });
  h.openRandomDpa();
  assert.equal(h.getState().stars, 4);

  // Set 3x8, volume 0.55, Calm Motion ON, Own Music, BPM 110
  h.elementsById.get("interval3x8Btn").click();
  h.setVolume(0.55);
  h.elementsById.get("calmMotionBtn").click();
  h.setAudioMode("own");
  h.elementsById.get("bpmUpBtn").click();
  h.elementsById.get("bpmUpBtn").click(); // 110 BPM
  h.stepMs(8000);

  h.clickRestart();
  h.confirmRestart();
  let s = h.getState();
  assert.equal(s.audioMode, "own");
  assert.equal(s.countsPerMove, 3);
  assert.equal(s.currentBpm, 110);
  assert.equal(s.musicVolume, 0.55);
  assert.equal(h.bodyEl.classList.contains("calm-motion"), true);
  assert.equal(s.stars, 4, "Restarting an unfinished session must not award a Classroom Star");
  assert.equal(h.getAudioEl().paused, true, "Own Music must remain silent on restart");

  // Switch to Beat Only and 2x8, restart, verify preserved
  h.setAudioMode("beat");
  h.elementsById.get("interval2x8Btn").click();
  h.stepMs(6000);
  h.clickRestart();
  h.confirmRestart();
  s = h.getState();
  assert.equal(s.audioMode, "beat");
  assert.equal(s.countsPerMove, 2);
  assert.equal(s.currentBpm, 110);
  assert.equal(s.musicVolume, 0.55);
  assert.equal(s.stars, 4);

  // Switch to H4 Songs, restart, verify preserved
  h.setAudioMode("songs");
  await Promise.resolve();
  const chosenSong = h.getState().currentSongId;
  h.clickRestart();
  h.confirmRestart();
  await Promise.resolve();
  s = h.getState();
  assert.equal(s.audioMode, "songs");
  assert.equal(s.currentSongId, chosenSong);
  assert.equal(s.stars, 4);
});

test("12. Exact 10-technique introductory sequence runs in order after Restart", () => {
  const h = createHarness();
  h.openRandomDpa();
  h.stepMs(25000); // Advance several moves into session

  h.clickRestart();
  h.confirmRestart();

  const seen = [h.getState().currentGrooveId];
  for (let step = 0; step < 300 && seen.length < EXPECTED_INTRO_ORDER.length; step++) {
    h.stepMs(1000);
    const id = h.getState().currentGrooveId;
    if (id !== seen[seen.length - 1]) seen.push(id);
  }
  assert.deepEqual(seen, EXPECTED_INTRO_ORDER);
});

test("14. Multiple consecutive restarts do not create duplicate timers or overlapping audio", () => {
  const h = createHarness();
  h.openRandomDpa();
  h.stepMs(3000);

  for (let i = 0; i < 5; i++) {
    h.stepMs(1500);
    h.clickRestart();
    h.confirmRestart();
  }
  const countsAfter = h.getActiveCounts();
  assert.equal(countsAfter.raf, 1, "Exactly one rAF loop should be active after consecutive restarts");
  assert.equal(countsAfter.intervals, 2, "Exactly two intervals (countdown + synth scheduler) should be active in Beat Only");

  // Verify countdown ticks at 1 second per second (not 2x or 5x)
  const beforeSec = h.getState().totalSecondsLeft;
  h.stepMs(3000);
  const afterSec = h.getState().totalSecondsLeft;
  assert.equal(beforeSec - afterSec, 3, "Countdown must tick at normal 1s/s rate without duplicate timers");
});

test("15. Closing and reopening from homepage still restores beginner defaults; Solo Practice & Quick Demo hide Restart", async () => {
  const h = createHarness();
  h.openRandomDpa();
  assert.equal(h.elementsById.get("restartSessionBtn").hidden, false);

  // Quick Demo hides Restart
  h.elementsById.get("quickDemoBtn").click();
  assert.equal(h.elementsById.get("restartSessionBtn").hidden, true);
  h.elementsById.get("quickDemoBtn").click();
  assert.equal(h.elementsById.get("restartSessionBtn").hidden, false);

  // Change to H4 Songs + Hype 115 BPM, then close & reopen from homepage
  h.setAudioMode("songs");
  await Promise.resolve();
  h.selectBpmTier(115);
  await Promise.resolve();
  h.clickClose();
  h.openRandomDpa();

  assert.equal(h.getState().audioMode, "beat", "Homepage reopen must restore Beat Only default");
  assert.equal(h.getState().currentBpm, 100, "Homepage reopen must restore 100 BPM default");
  assert.equal(h.getState().totalSecondsLeft, 300);

  // Solo Practice hides Restart
  h.clickClose();
  h.openSolo(2);
  assert.equal(h.elementsById.get("restartSessionBtn").hidden, true);
});

const CHROME_CANDIDATES = [
  process.env.H4_CHROME_BIN,
  "/usr/bin/chromium",
  "/usr/bin/google-chrome",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
];

function findChromeBinary() {
  for (const p of CHROME_CANDIDATES) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

function startStaticServer() {
  const mime = {
    ".html": "text/html; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".png": "image/png",
    ".mp4": "video/mp4",
    ".webm": "video/webm",
    ".mp3": "audio/mpeg",
    ".m4a": "audio/mp4",
    ".svg": "image/svg+xml",
  };
  const server = http.createServer((req, res) => {
    const urlPath = decodeURIComponent((req.url || "/").split("?")[0]);
    const rel = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "");
    const abs = path.resolve(ROOT, rel);
    if (!abs.startsWith(ROOT) || !fs.existsSync(abs) || fs.statSync(abs).isDirectory()) {
      res.writeHead(404);
      res.end("Not Found");
      return;
    }
    const ext = path.extname(abs).toLowerCase();
    const stat = fs.statSync(abs);
    res.writeHead(200, { "Content-Type": mime[ext] || "application/octet-stream", "Content-Length": stat.size });
    fs.createReadStream(abs).pipe(res);
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}` }));
  });
}

async function waitForWs(port, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (r.ok) {
        const list = await r.json();
        const page = list.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
        if (page) return page.webSocketDebuggerUrl;
      }
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error("Timed out waiting for Chrome DevTools");
}

function connectCdp(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let id = 1;
  const pending = new Map();
  const ready = new Promise((res, rej) => {
    ws.addEventListener("open", res);
    ws.addEventListener("error", rej);
  });
  ws.addEventListener("message", (ev) => {
    const msg = JSON.parse(ev.data.toString());
    if (msg.id && pending.has(msg.id)) {
      const { res, rej } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) rej(new Error(msg.error.message || JSON.stringify(msg.error)));
      else res(msg.result);
    }
  });
  return {
    ready,
    send(method, params = {}) {
      const reqId = id++;
      return new Promise((res, rej) => {
        pending.set(reqId, { res, rej });
        ws.send(JSON.stringify({ id: reqId, method, params }));
      });
    },
    close() { ws.close(); },
  };
}

test("Real Chrome: native dialog focus, Escape cancels without closing player, and responsive layout across 5 viewports", async (t) => {
  const chromeBin = findChromeBinary();
  if (!chromeBin) {
    t.skip("Chrome/Edge binary not found");
    return;
  }

  const { server, baseUrl } = await startStaticServer();
  const port = 11200 + Math.floor(Math.random() * 400);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "h4-restart-test-"));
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
    const wsUrl = await waitForWs(port);
    cdp = connectCdp(wsUrl);
    await cdp.ready;
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");

    const evalJs = async (expression) => {
      const r = await cdp.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      return r.result?.value;
    };

    await cdp.send("Page.navigate", { url: baseUrl });
    await new Promise((r) => setTimeout(r, 600));

    // Open standard 5-min DPA session
    await evalJs(`document.getElementById("startRandomDpaBtn").click()`);
    await new Promise((r) => setTimeout(r, 250));

    // Verify exact confirmation copy, autofocus on Cancel, and Escape cancels without closing player
    await evalJs(`(() => { const b = document.getElementById("restartSessionBtn"); b.focus(); b.click(); })()`);
    await new Promise((r) => setTimeout(r, 120));

    const dialogInfo = await evalJs(`(() => ({
      open: document.getElementById("restartConfirmDialog").open,
      title: document.getElementById("restartConfirmTitle").textContent.trim(),
      desc: document.getElementById("restartConfirmDesc").textContent.trim(),
      cancelText: document.getElementById("restartCancelBtn").textContent.trim(),
      confirmText: document.getElementById("restartConfirmBtn").textContent.trim(),
      activeId: document.activeElement?.id || null,
      isPlaying: window.__h4DpaSync.getState().isPlaying,
    }))()`);

    assert.equal(dialogInfo.open, true);
    assert.equal(dialogInfo.title, "Restart your DPA?");
    assert.equal(dialogInfo.desc, "Start a fresh 5-minute session with your current music and settings.");
    assert.equal(dialogInfo.cancelText, "Cancel");
    assert.equal(dialogInfo.confirmText, "Restart DPA");
    assert.equal(dialogInfo.activeId, "restartCancelBtn", "Cancel button must receive initial focus");
    assert.equal(dialogInfo.isPlaying, false, "Session must pause while confirmation is open");

    // Press Escape via CDP keyboard dispatch
    await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await new Promise((r) => setTimeout(r, 150));

    const afterEsc = await evalJs(`(() => ({
      dialogOpen: document.getElementById("restartConfirmDialog").open,
      playerOpen: document.getElementById("playerModal").classList.contains("is-open"),
      isPlaying: window.__h4DpaSync.getState().isPlaying,
      activeId: document.activeElement?.id || null,
    }))()`);

    assert.equal(afterEsc.dialogOpen, false, "Escape must dismiss Restart confirmation");
    assert.equal(afterEsc.playerOpen, true, "Escape in confirmation must NOT close the player modal");
    assert.equal(afterEsc.isPlaying, true, "Cancelling via Escape must resume playback");
    assert.equal(afterEsc.activeId, "restartSessionBtn", "Focus must return to Restart button");

    // Verify layout across all 5 required viewports
    const viewports = [
      { name: "1920x1080", width: 1920, height: 1080, mobile: false },
      { name: "1366x768", width: 1366, height: 768, mobile: false },
      { name: "1280x720", width: 1280, height: 720, mobile: false },
      { name: "390x844", width: 390, height: 844, mobile: true },
      { name: "320x667", width: 320, height: 667, mobile: true },
    ];

    for (const vp of viewports) {
      await cdp.send("Emulation.setDeviceMetricsOverride", {
        width: vp.width,
        height: vp.height,
        deviceScaleFactor: 1,
        mobile: vp.mobile,
      });
      await new Promise((r) => setTimeout(r, 120));

      const metrics = await evalJs(`(() => {
        const shell = document.querySelector(".player-shell");
        const restart = document.getElementById("restartSessionBtn").getBoundingClientRect();
        const pause = document.getElementById("playPauseBtn").getBoundingClientRect();
        const next = document.getElementById("nextMoveBtn").getBoundingClientRect();
        return {
          shellOverflowX: shell.scrollWidth - shell.clientWidth,
          docOverflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          restartHeight: restart.height,
          restartRight: restart.right,
          pauseHeight: pause.height,
          nextBottom: next.bottom,
          viewportWidth: window.innerWidth,
          viewportHeight: window.innerHeight,
        };
      })()`);

      assert.ok(metrics.shellOverflowX <= 1, `${vp.name}: player-shell horizontal overflow (${metrics.shellOverflowX}px)`);
      assert.ok(metrics.docOverflowX <= 1, `${vp.name}: document horizontal overflow (${metrics.docOverflowX}px)`);
      assert.ok(metrics.restartHeight >= 44, `${vp.name}: Restart touch target < 44px (${metrics.restartHeight}px)`);
      assert.ok(metrics.restartRight <= metrics.viewportWidth + 1, `${vp.name}: Restart clipped horizontally`);
      assert.ok(metrics.nextBottom <= metrics.viewportHeight, `${vp.name}: Essential controls pushed below viewport`);
    }
  } finally {
    if (cdp) cdp.close();
    chrome.kill();
    server.close();
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch (_) {}
  }
});
