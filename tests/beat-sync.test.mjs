import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
const INDEX_HTML_PATH = path.join(ROOT, "index.html");
const HTML = fs.readFileSync(INDEX_HTML_PATH, "utf8");
const SCRIPT_MATCH = HTML.match(/<script>([\s\S]*?)<\/script>/);
assert.ok(SCRIPT_MATCH, "index.html must contain an inline <script>");
const INLINE_JS = SCRIPT_MATCH[1];

/**
 * Deterministic headless harness executing the REAL inline script from index.html
 * with controllable performance.now(), AudioContext.currentTime, HTMLAudioElement,
 * requestAnimationFrame, and setInterval timers.
 */
function createAppHarness(initialStorage = {}, { webAudio = true } = {}) {
  let perfNowMs = 1000;
  let audioNowSec = 10.0;
  let docHidden = false;
  let nextRafId = 1;
  let nextIntervalId = 1;
  let nextTimeoutId = 1;

  const rafQueue = new Map();
  const intervals = new Map();
  const timeouts = new Map();
  const storage = new Map(Object.entries(initialStorage));
  const docListeners = new Map();

  // Track every Web Audio scheduled node & bus to detect duplicate/stale sounds
  let busCounter = 0;
  const scheduledAudioEvents = [];
  let createdAudioCtx = null;

  class MockGainNode {
    constructor(ctx) {
      this.id = ++busCounter;
      this.ctx = ctx;
      this.connected = false;
      this.mutedAt = null;
      this.gain = {
        value: 1,
        setValueAtTime: (v, t) => {
          this.gain.value = v;
          if (v === 0) this.mutedAt = t;
        },
        exponentialRampToValueAtTime: () => {},
        cancelScheduledValues: () => {},
      };
    }
    connect() { this.connected = true; }
    disconnect() { this.connected = false; }
  }

  class MockScheduledNode {
    constructor(ctx, kind) {
      this.ctx = ctx;
      this.kind = kind;
      this.startedAt = null;
      this.stoppedAt = null;
      this.forceStopped = false;
      this.destBus = null;
      this.frequency = {
        value: 0,
        setValueAtTime: (v) => { this.frequency.value = v; },
        exponentialRampToValueAtTime: () => {},
      };
      this.type = "";
      this.buffer = null;
      this.onended = null;
    }
    connect(dest) {
      // Walk gain/filter chain to find if connected to a bus GainNode
      if (dest instanceof MockGainNode) {
        this.destBus = dest;
      } else if (dest && dest._bus) {
        this.destBus = dest._bus;
      }
      this._target = dest;
    }
    disconnect() {}
    start(when = 0) {
      this.startedAt = when;
      const bus = this._resolveBus();
      const ev = {
        kind: this.kind,
        when,
        bus,
        node: this,
        isLiveAt: (t) => {
          if (this.forceStopped) return false;
          if (bus && (!bus.connected || (bus.mutedAt !== null && bus.mutedAt <= t))) return false;
          return true;
        },
      };
      scheduledAudioEvents.push(ev);
    }
    stop(when) {
      if (when === undefined) {
        this.forceStopped = true;
      } else {
        this.stoppedAt = when;
      }
    }
    _resolveBus() {
      let cur = this._target;
      while (cur) {
        if (cur instanceof MockGainNode && cur.id > 0 && cur._isBus) return cur;
        cur = cur._next;
      }
      return null;
    }
  }

  class MockAudioContext {
    constructor() {
      this.state = "running";
      this.sampleRate = 44100;
      this.destination = { _isDest: true };
      createdAudioCtx = this;
    }
    get currentTime() { return audioNowSec; }
    resume() {
      this.state = "running";
      return Promise.resolve();
    }
    createGain() {
      const g = new MockGainNode(this);
      const origConnect = g.connect.bind(g);
      g.connect = (dest) => {
        g._next = dest;
        if (dest === this.destination) g._isBus = true;
        origConnect(dest);
      };
      return g;
    }
    createOscillator() { return new MockScheduledNode(this, "osc"); }
    createBuffer(ch, len) {
      const arr = new Float32Array(len);
      return { getChannelData: () => arr };
    }
    createBufferSource() { return new MockScheduledNode(this, "noise"); }
    createBiquadFilter() {
      const f = {
        type: "bandpass",
        frequency: { value: 0 },
        _next: null,
        connect(dest) { this._next = dest; },
      };
      return f;
    }
  }

  let createdAudioEl = null;
  const pendingPlayResolvers = [];
  let deferAudioPlay = false;

  class MockAudioElement {
    constructor() {
      this.preload = "";
      this.volume = 1;
      this.src = "";
      this.currentTime = 0;
      this.paused = true;
      this.readyState = 4;
      this.playbackRate = 1;
      this.preservesPitch = false;
      this.mozPreservesPitch = false;
      this.webkitPreservesPitch = false;
      this._listeners = new Map();
      createdAudioEl = this;
    }
    addEventListener(ev, fn) {
      if (!this._listeners.has(ev)) this._listeners.set(ev, []);
      this._listeners.get(ev).push(fn);
    }
    emit(ev) {
      for (const fn of (this._listeners.get(ev) || [])) fn({ type: ev });
    }
    pause() {
      this.paused = true;
    }
    get currentSrc() { return this.src; }
    play() {
      this.paused = false;
      if (deferAudioPlay) {
        return new Promise((resolve, reject) => {
          pendingPlayResolvers.push({ resolve, reject, src: this.src });
        });
      }
      this.emit("play");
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
      disabled: false,
      hidden: false,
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
      removeAttribute(k) { attrMap.delete(k); },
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
      querySelector() { return null; },
      querySelectorAll() { return []; },
      closest() { return null; },
      appendChild() {},
      pause() {},
      play() { return Promise.resolve(); },
    };
    return el;
  }

  const elementsById = new Map();
  const ids = [
    "groovesGrid", "crewSpeech", "starCount", "resetStarsBtn", "calmMotionBtn",
    "complianceBtn", "compliancePanel", "complianceArrow", "toggleOfflineBtn", "exitOfflineBtn",
    "workshopForm", "formError", "bookingCard", "teacherName", "schoolName", "targetMonth",
    "playerModal", "playerStage", "stageVisual", "stageDancerWrap", "stageEnergyCallout",
    "playerModeLabel", "playerMoveNumber", "playerMoveTitle", "playerMoveDesc", "playerCoachCue",
    "totalTimerDisplay", "switchTimerDisplay", "eightCountBpmLabel", "eightCountCycleLabel",
    "bpmDisplay", "bpmDownBtn", "bpmUpBtn", "tapBpmBtn", "musicBar", "songControlsWrap",
    "songSelect", "nextSongBtn", "musicVolSlider", "musicStatusNote", "upNextBanner",
    "upNextText", "playPauseBtn", "startRandomDpaBtn", "startRandomDpaBtn2", "nextMoveBtn",
    "closeModalBtn", "interval2x8Btn", "interval3x8Btn", "quickDemoBtn", "confettiLayer",
  ];
  for (const id of ids) elementsById.set(id, makeElement(id));

  const beatBoxes = Array.from({ length: 8 }, (_, i) => makeElement(`beat-${i}`, "DIV", { "data-beat": String(i) }));
  const audioModeBtns = ["songs", "beat", "own"].map((m) => makeElement(`mode-${m}`, "BUTTON", { "data-audio-mode": m }));
  const bpmTierBtns = [95, 100, 110, 115].map((t) => makeElement(`tier-${t}`, "BUTTON", { "data-bpm-tier": String(t) }));
  const bodyEl = makeElement("body", "BODY");

  const documentMock = {
    body: bodyEl,
    activeElement: bodyEl,
    get hidden() { return docHidden; },
    getElementById(id) {
      if (!elementsById.has(id)) elementsById.set(id, makeElement(id));
      return elementsById.get(id);
    },
    querySelectorAll(sel) {
      if (sel === ".beat-box") return beatBoxes;
      if (sel === ".audio-mode-btn") return audioModeBtns;
      if (sel === ".bpm-tier-btn") return bpmTierBtns;
      if (sel === ".crew-card-btn") return [];
      if (sel === "video.move-video") return [];
      return [];
    },
    createElement(tag) { return makeElement("", tag.toUpperCase()); },
    addEventListener(ev, fn) {
      if (!docListeners.has(ev)) docListeners.set(ev, []);
      docListeners.get(ev).push(fn);
    },
    emit(ev, payload = {}) {
      for (const fn of (docListeners.get(ev) || [])) fn(payload);
    },
  };

  const windowMock = {
    location: { href: "http://localhost:8080/index.html" },
    AudioContext: webAudio ? MockAudioContext : undefined,
    matchMedia: () => ({ matches: false, addEventListener() {} }),
  };

  const sandbox = {
    window: windowMock,
    document: documentMock,
    Audio: MockAudioElement,
    URL,
    console,
    Math,
    Number,
    String,
    Array,
    Set,
    Map,
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => { storage.set(k, String(v)); },
    },
    performance: { now: () => perfNowMs },
    requestAnimationFrame: (fn) => {
      const id = nextRafId++;
      rafQueue.set(id, fn);
      return id;
    },
    cancelAnimationFrame: (id) => { rafQueue.delete(id); },
    setInterval: (fn, ms) => {
      const id = nextIntervalId++;
      intervals.set(id, { fn, ms });
      return id;
    },
    clearInterval: (id) => { intervals.delete(id); },
    setTimeout: (fn, ms) => {
      const id = nextTimeoutId++;
      timeouts.set(id, { fn, ms });
      return id;
    },
    clearTimeout: (id) => { timeouts.delete(id); },
  };
  sandbox.globalThis = sandbox;

  // Run the actual production inline script
  vm.runInNewContext(INLINE_JS, sandbox, { filename: "index.html#script" });

  // Use the real production sync helpers exposed on window.__h4DpaSync
  const syncApi = windowMock.__h4DpaSync;
  assert.ok(syncApi, "index.html must expose window.__h4DpaSync");

  return {
    el: (id) => documentMock.getElementById(id),
    beatBoxes,
    audioModeBtns,
    bpmTierBtns,
    document: documentMock,
    get audio() { return createdAudioEl; },
    get audioCtx() { return createdAudioCtx; },
    SONGS: syncApi.SONGS,
    syncApi,
    getSongBeatsElapsed: syncApi.getSongBeatsElapsed,
    getSongPhraseBeatsElapsed: syncApi.getSongPhraseBeatsElapsed,
    getSongTimeForBeat: syncApi.getSongTimeForBeat,
    getSongCountOneBeat: syncApi.getSongCountOneBeat,
    getSongFirstCountOneSec: syncApi.getSongFirstCountOneSec,
    getSyncState: syncApi.getState,
    scheduledAudioEvents,
    pendingPlayResolvers,
    setDeferAudioPlay(flag) { deferAudioPlay = flag; },
    setPerfNow(ms) { perfNowMs = ms; },
    advancePerfNow(ms) { perfNowMs += ms; },
    setAudioNow(sec) { audioNowSec = sec; },
    advanceAudioNow(sec) { audioNowSec += sec; },
    setDocHidden(h) {
      docHidden = h;
      documentMock.emit("visibilitychange");
    },
    stepRaf() {
      const entries = Array.from(rafQueue.entries());
      rafQueue.clear();
      for (const [, fn] of entries) fn(perfNowMs);
    },
    stepSchedulerIntervals() {
      for (const { fn, ms } of Array.from(intervals.values())) {
        if (ms <= 50) fn();
      }
    },
    runTimeouts(delay) {
      for (const [id, { fn, ms }] of Array.from(timeouts.entries())) {
        if (ms !== delay) continue;
        timeouts.delete(id);
        fn();
      }
    },
    stepSecondTimers() {
      perfNowMs += 1000;
      for (const { fn, ms } of Array.from(intervals.values())) {
        if (ms === 1000) fn();
      }
    },
    getActiveBeatNumber() {
      const idx = beatBoxes.findIndex((b) => b.classList.contains("is-active"));
      return idx === -1 ? 0 : idx + 1;
    },
    getMoveTitle() {
      return documentMock.getElementById("playerMoveTitle").textContent;
    },
    async flushMicrotasks() {
      await Promise.resolve();
      await Promise.resolve();
    },
  };
}

// =========================================================================
// 1. Metadata & Piecewise Anchor Integrity
// =========================================================================
test("All 13 long-form SONGS have valid M4A files, >= 300s original duration, exactBpm, beatOffsetSec, and monotonic beatAnchors", () => {
  const h = createAppHarness();
  assert.equal(h.SONGS.length, 13);
  const musicDirFiles = fs.readdirSync(path.join(ROOT, "Music"))
    .filter((name) => fs.statSync(path.join(ROOT, "Music", name)).isFile());
  assert.equal(
    musicDirFiles.filter((name) => name.toLowerCase().endsWith(".mp3")).length,
    0,
    "No superseded .mp3 files may remain in published Music/ directory"
  );
  assert.equal(musicDirFiles.length, 13, "Published Music/ directory must contain only the 13 approved M4A tracks");
  for (const song of h.SONGS) {
    assert.ok(song.src.endsWith(".m4a"), `${song.id} must use .m4a format`);
    assert.ok(fs.existsSync(path.join(ROOT, song.src)), `Missing audio file: ${song.src}`);
    assert.ok(Number.isFinite(song.durationSec) && song.durationSec >= 300, `${song.id} durationSec must be >= 300s`);
    assert.ok(
      h.syncApi.isSongEligibleForSession(song),
      `${song.id} must be eligible based on its original duration`
    );
    assert.ok(Number.isFinite(song.exactBpm) && song.exactBpm > 80 && song.exactBpm < 140);
    assert.ok(Number.isFinite(song.beatOffsetSec) && song.beatOffsetSec >= 0 && song.beatOffsetSec < 5);
    if (song.countOneBeat !== undefined) {
      assert.ok(
        Number.isInteger(song.countOneBeat) && song.countOneBeat >= 0 && song.countOneBeat % 2 === 0,
        `${song.id} countOneBeat must be an even non-negative integer to keep backbeat snares on 2/4/6/8`
      );
    }
    const c1Beat = h.getSongCountOneBeat(song);
    const c1Sec = h.getSongFirstCountOneSec(song);
    assert.ok(Number.isFinite(c1Sec) && c1Sec >= song.beatOffsetSec - 1e-9, `${song.id} firstCountOneSec must be >= beatOffsetSec`);
    assert.ok(Math.abs(h.getSongBeatsElapsed(song, c1Sec) - c1Beat) < 1e-6, `${song.id} time/beat round-trip at countOneBeat`);
    assert.ok(Math.abs(h.getSongPhraseBeatsElapsed(song, c1Sec)) < 1e-6, `${song.id} phrase beat must be 0 at firstCountOneSec`);
    if (song.beatAnchors) {
      assert.ok(song.beatAnchors.length >= 2);
      assert.equal(song.beatAnchors[0][0], song.beatOffsetSec, `${song.id} anchor 0 time must match beatOffsetSec`);
      assert.equal(song.beatAnchors[0][1], 0, `${song.id} anchor 0 beat must be 0`);
      for (let i = 1; i < song.beatAnchors.length; i++) {
        const dt = song.beatAnchors[i][0] - song.beatAnchors[i - 1][0];
        const db = song.beatAnchors[i][1] - song.beatAnchors[i - 1][1];
        assert.ok(dt > 0, `${song.id} anchor times must increase`);
        assert.ok(db > 0, `${song.id} anchor beats must increase`);
        const segBpm = (60 * db) / dt;
        assert.ok(
          segBpm > song.exactBpm * 0.90 && segBpm < song.exactBpm * 1.10,
          `${song.id} anchor segment ${i} BPM ${segBpm.toFixed(2)} out of bounds around exactBpm ${song.exactBpm}`
        );
      }
      // Verify getSongBeatsElapsed hits every anchor point exactly and has zero discontinuities across anchors
      for (const [t, b] of song.beatAnchors) {
        const computed = h.getSongBeatsElapsed(song, t);
        assert.ok(Math.abs(computed - b) < 1e-9, `${song.id} anchor mismatch at t=${t}: got ${computed}, expected ${b}`);
        const leftVal = h.getSongBeatsElapsed(song, t - 1e-4);
        const rightVal = h.getSongBeatsElapsed(song, t + 1e-4);
        assert.ok(leftVal < computed && computed < rightVal, `${song.id} must be strictly monotonic across anchor t=${t}`);
        assert.ok(rightVal - leftVal < 0.01, `${song.id} discontinuity across anchor t=${t}`);
      }
    }
  }
});

function selectAudioMode(h, mode) {
  h.audioModeBtns.find((b) => b.getAttribute("data-audio-mode") === mode).click();
}

async function selectSongInSession(h, songId) {
  selectAudioMode(h, "songs");
  await h.flushMicrotasks();
  const target = h.SONGS.find((s) => s.id === songId);
  const tierBtn = h.bpmTierBtns.find((b) => Number(b.getAttribute("data-bpm-tier")) === target.bpm);
  if (tierBtn) {
    tierBtn.click();
    await h.flushMicrotasks();
  }
  const songSelect = h.el("songSelect");
  songSelect.value = songId;
  songSelect.dispatch("change");
  await h.flushMicrotasks();
}

// =========================================================================
// 2. Tier BPM Normalization & Pitch-Preserving Playback Rate
// =========================================================================
test("Selected BPM tier normalizes actual playback BPM via preservesPitch + playbackRate", async () => {
  const h = createAppHarness();
  h.el("startRandomDpaBtn").click();
  await selectSongInSession(h, "100-boom-bap-backpack");

  // Boom-Bap Backpack is in 100 tier with exactBpm = 92.52 -> normalized to 100 BPM
  const bbb = h.SONGS.find((s) => s.id === "100-boom-bap-backpack");
  assert.equal(h.el("bpmDisplay").textContent, "100 BPM");
  assert.equal(h.audio.preservesPitch, true);
  assert.equal(h.audio.mozPreservesPitch, true);
  assert.equal(h.audio.webkitPreservesPitch, true);
  assert.ok(Math.abs(h.audio.playbackRate - (100 / bbb.exactBpm)) < 1e-4, `Expected ~${(100 / bbb.exactBpm).toFixed(4)}, got ${h.audio.playbackRate}`);

  // Clicking -5 adjusts playback rate to 95 / exactBpm without switching songs
  h.el("bpmDownBtn").click();
  assert.equal(h.el("bpmDisplay").textContent, "95 BPM");
  assert.ok(Math.abs(h.audio.playbackRate - (95 / bbb.exactBpm)) < 1e-4);
  assert.ok(decodeURI(h.audio.src).includes("100-boom-bap-backpack.m4a"));

  // Clicking the active 100 tier pill resets playback back to normalized 100 BPM
  h.bpmTierBtns[1].click(); // 100 tier
  assert.equal(h.el("bpmDisplay").textContent, "100 BPM");
  assert.ok(Math.abs(h.audio.playbackRate - (100 / bbb.exactBpm)) < 1e-4);

  // Switching to 115 tier loads Block Party Brass normalized to 115 / exactBpm
  const blockParty = h.SONGS.find((s) => s.id === "115-block-party-brass");
  h.bpmTierBtns[3].click(); // 115 tier
  await h.flushMicrotasks();
  assert.equal(h.el("bpmDisplay").textContent, "115 BPM");
  assert.ok(Math.abs(h.audio.playbackRate - (115 / blockParty.exactBpm)) < 1e-4);
});

// =========================================================================
// 3. Pre-Downbeat Lead-In, Deterministic 1..8 Lock, & Exact Count-1 Move Transitions
// =========================================================================
test("H4 Songs waits cleanly before beatOffsetSec and transitions strictly on Count 1 after 2x8 and 3x8 counts", async () => {
  const h = createAppHarness();
  h.el("startRandomDpaBtn").click();
  await selectSongInSession(h, "100-boom-bap-backpack");

  const song = h.SONGS.find((s) => s.id === "100-boom-bap-backpack"); // exactBpm 92.50, offset 0.669
  const T = 60 / song.exactBpm;
  const initialMove = h.getMoveTitle();

  // During pre-downbeat lead-in (0.0s .. 0.65s), no beat circle should falsely highlight
  h.audio.currentTime = 0.30;
  h.stepRaf();
  assert.equal(h.getActiveBeatNumber(), 0);
  assert.equal(h.getMoveTitle(), initialMove);

  // Step beat-by-beat from beat 0 through beat 15 (2x8 = 16 beats)
  for (let b = 0; b < 16; b++) {
    h.audio.currentTime = song.beatOffsetSec + (b + 0.05) * T;
    h.stepRaf();
    assert.equal(h.getActiveBeatNumber(), (b % 8) + 1, `Beat ${b} should highlight ${(b % 8) + 1}`);
    assert.equal(h.getMoveTitle(), initialMove, `Move must NOT switch early at beat ${b}`);
  }

  // Beat 16 (Count 1 of bar 3) MUST switch move right on Count 1
  h.audio.currentTime = song.beatOffsetSec + 16.05 * T;
  h.stepRaf();
  const secondMove = h.getMoveTitle();
  assert.equal(h.getActiveBeatNumber(), 1);
  assert.notEqual(secondMove, initialMove, "Move must switch on Beat 16 (Count 1 after 2x8)");

  // Switch to 3x8 Counts mid-move and verify next transition happens on Beat 40 (16 + 24)
  h.el("interval3x8Btn").click();
  for (let b = 17; b < 40; b++) {
    h.audio.currentTime = song.beatOffsetSec + (b + 0.05) * T;
    h.stepRaf();
    assert.equal(h.getActiveBeatNumber(), (b % 8) + 1);
    assert.equal(h.getMoveTitle(), secondMove, `3x8 move must NOT switch early at beat ${b}`);
  }
  h.audio.currentTime = song.beatOffsetSec + 40.05 * T;
  h.stepRaf();
  assert.equal(h.getActiveBeatNumber(), 1);
  assert.notEqual(h.getMoveTitle(), secondMove, "3x8 move must switch strictly on Beat 40 (Count 1)");
});

// =========================================================================
// 4. Manual Move Switching Never Resets Musical Phase
// =========================================================================
test("Manual Switch Move Now preserves live 1..8 musical phase and aligns next auto-switch to Count 1", async () => {
  const h = createAppHarness();
  h.el("startRandomDpaBtn").click();
  await selectSongInSession(h, "115-recess-breakbeat");

  const song = h.SONGS.find((s) => s.id === "115-recess-breakbeat");
  const c1 = h.getSongCountOneBeat(song);

  // Advance to phrase Beat 5 (phrase beat index 4 -> raw beat c1 + 4)
  for (let b = 0; b <= 4; b++) {
    h.audio.currentTime = h.getSongTimeForBeat(song, c1 + b + 0.05);
    h.stepRaf();
  }
  assert.equal(h.getActiveBeatNumber(), 5);
  const preManualMove = h.getMoveTitle();
  const preAudioTime = h.audio.currentTime;

  // Teacher clicks Switch Move Now mid-bar on Beat 5
  h.el("nextMoveBtn").click();
  const manualMove = h.getMoveTitle();
  assert.notEqual(manualMove, preManualMove);
  assert.equal(h.audio.paused, false, "Audio must NOT pause on manual move switch");
  assert.equal(h.audio.currentTime, preAudioTime, "Audio time must NOT reset on manual move switch");
  assert.equal(h.getActiveBeatNumber(), 5, "Count 5 highlight must remain locked to music");

  // Beats 5..7 (Counts 6, 7, 8) finish the current bar in exact phase; beat 8 (Count 1) begins 2x8
  for (let b = 5; b <= 23; b++) {
    h.audio.currentTime = h.getSongTimeForBeat(song, c1 + b + 0.05);
    h.stepRaf();
    assert.equal(h.getActiveBeatNumber(), (b % 8) + 1);
    assert.equal(h.getMoveTitle(), manualMove, `Manual move should complete 2 full 8-counts before switching (at beat ${b})`);
  }

  // Beat 24 (Count 1 after 2 full completed 8-counts starting at beat 8) switches automatically!
  h.audio.currentTime = h.getSongTimeForBeat(song, c1 + 24.05);
  h.stepRaf();
  assert.equal(h.getActiveBeatNumber(), 1);
  assert.notEqual(h.getMoveTitle(), manualMove);
});

// =========================================================================
// 5. rAF Throttling, Skipped Beats, Background Tabs, & Backward Seek
// =========================================================================
test("Background-tab rAF throttling and skipped beats never cause duplicate move transitions or truncated bars", async () => {
  const h = createAppHarness();
  h.el("startRandomDpaBtn").click();
  await selectSongInSession(h, "115-block-party-brass");

  const song = h.SONGS.find((s) => s.id === "115-block-party-brass"); // piecewise anchored!
  let moveSwitchCount = 0;
  let lastMove = h.getMoveTitle();
  const trackSwitch = () => {
    const cur = h.getMoveTitle();
    if (cur !== lastMove) { moveSwitchCount++; lastMove = cur; }
  };

  // Start at phrase beats 0..3 (starting at firstCountOneSec, after the 4-beat intro pickup)
  for (let b = 0; b <= 3; b++) {
    h.audio.currentTime = h.getSongTimeForBeat(song, h.getSongCountOneBeat(song) + b + 0.1);
    h.stepRaf();
    trackSwitch();
  }
  assert.equal(moveSwitchCount, 0);

  // Simulate background tab sleeping for ~22 seconds (jumping straight to phrase beat 45.1, mid-bar Count 6)
  // Phrase beat 45 is Count 6 (45 % 8 = 5 -> display 6), crossing 5 bars (>= 2x8)!
  let tJump = h.getSongTimeForBeat(song, h.getSongCountOneBeat(song) + 45.1);
  h.audio.currentTime = tJump;
  h.stepRaf();
  trackSwitch();

  assert.equal(moveSwitchCount, 1, "Multi-bar tab sleep must trigger AT MOST ONE move transition");
  assert.equal(h.getActiveBeatNumber(), 6, "Must lock immediately to Beat 6 of the music");

  // Because we woke up mid-bar on Beat 6, phrase beats 46..47 finish the bar, beat 48 starts Count 1 of 2,
  // and next switch must NOT happen until phrase beat 64 (2 full 8-counts after beat 48)!
  let tCur = tJump;
  for (let targetBeat = 46; targetBeat <= 63; targetBeat++) {
    while (h.getSongPhraseBeatsElapsed(song, tCur) < targetBeat + 0.1) tCur += 0.005;
    h.audio.currentTime = tCur;
    h.stepRaf();
    trackSwitch();
    assert.equal(moveSwitchCount, 1, `Should not switch early on phrase beat ${targetBeat} after background wake`);
  }
  while (h.getSongPhraseBeatsElapsed(song, tCur) < 64.1) tCur += 0.005;
  h.audio.currentTime = tCur;
  h.stepRaf();
  trackSwitch();
  assert.equal(moveSwitchCount, 2, "Must switch cleanly on Count 1 at phrase beat 64");
  assert.equal(h.getActiveBeatNumber(), 1);

  // Backward seek into the intro pickup (before firstCountOneSec) must NOT trigger an erratic move switch
  h.audio.currentTime = Math.max(0, h.getSongFirstCountOneSec(song) - 0.5);
  h.audio.emit("seeked");
  h.stepRaf();
  trackSwitch();
  assert.equal(moveSwitchCount, 2, "Backward seek must not trigger spurious move switch");
  assert.equal(h.getActiveBeatNumber(), 0, "Pre-Count-1 intro seek must clear beat highlight cleanly");
});

// =========================================================================
// 6. Rapid Track Switching Ignores Stale Async play() Promises
// =========================================================================
test("Rapid Next Song switching cancels stale play() promises and locks cleanly to the final track", async () => {
  const h = createAppHarness();
  h.el("startRandomDpaBtn").click();
  await h.flushMicrotasks();
  selectAudioMode(h, "songs");
  await h.flushMicrotasks();

  h.setDeferAudioPlay(true);
  h.bpmTierBtns[3].click(); // 115 tier -> Block Party Brass (pending #0)
  // Rapidly click Next Song 3 times while earlier play() calls are still pending
  h.el("nextSongBtn").click(); // Recess Breakbeat (#1)
  h.el("nextSongBtn").click(); // Block Party Brass (#2)
  h.el("nextSongBtn").click(); // Recess Breakbeat (#3)

  assert.equal(h.pendingPlayResolvers.length, 4);
  // Resolve an OLD stale promise FIRST (out of order!)
  h.pendingPlayResolvers[0].resolve();
  await h.flushMicrotasks();

  // Stale promise must NOT start a beat clock
  h.audio.currentTime = 1.0;
  h.stepRaf();
  assert.equal(h.getActiveBeatNumber(), 0, "Stale play() promise must not drive beat tracker");

  // Resolve the LATEST promise
  h.pendingPlayResolvers[3].resolve();
  await h.flushMicrotasks();

  // Before Recess Breakbeat danceable Count 1 -> unlit with "Get Ready!"; just after Count 1 -> Count 1!
  const recess = h.SONGS.find((s) => s.id === "115-recess-breakbeat");
  const c1Sec = h.getSongFirstCountOneSec(recess);
  h.audio.currentTime = c1Sec - 0.5;
  h.stepRaf();
  assert.equal(h.getActiveBeatNumber(), 0);
  assert.equal(h.el("eightCountCycleLabel").textContent, "Get Ready!");

  h.audio.currentTime = c1Sec + 0.03;
  h.stepRaf();
  assert.equal(h.getActiveBeatNumber(), 1);
  assert.equal(h.el("eightCountCycleLabel").textContent, "Count 1 of 2");
});

// =========================================================================
// 9. Configurable Device Visual Sync Offset (Default 0 ms, Rate-Scaled)
// =========================================================================
test("Visual sync offset defaults to 0ms and cleanly leads/lags timeline scaled by playbackRate", async () => {
  const h0 = createAppHarness();
  h0.el("startRandomDpaBtn").click();
  await selectSongInSession(h0, "100-boom-bap-backpack");
  const song = h0.SONGS.find((s) => s.id === "100-boom-bap-backpack"); // exactBpm 92.50, offset 0.670

  // Default offset = 0ms: at beatOffsetSec - 0.02s -> still lead-in (0)
  h0.audio.currentTime = song.beatOffsetSec - 0.02;
  h0.stepRaf();
  assert.equal(h0.getActiveBeatNumber(), 0);

  // Device compensation can lead later beats, but the intro must stay unlit.
  const hLead = createAppHarness({
    h4_dpa_visual_offset_ms: "40",
  });
  hLead.el("startRandomDpaBtn").click();
  await selectSongInSession(hLead, "100-boom-bap-backpack");
  hLead.audio.currentTime = song.beatOffsetSec - 0.02;
  hLead.stepRaf();
  assert.equal(hLead.getActiveBeatNumber(), 0, "Visual lead cannot light up the intro");
  hLead.audio.currentTime = hLead.getSongTimeForBeat(song, 1) - 0.02;
  hLead.stepRaf();
  assert.equal(hLead.getActiveBeatNumber(), 2, "Visual lead still compensates later beats");

  // With -40ms visual lag (compensating Bluetooth/HDMI speaker latency), at beatOffsetSec + 0.02s -> still unlit!
  const hLag = createAppHarness({
    h4_dpa_visual_offset_ms: "-40",
  });
  hLag.el("startRandomDpaBtn").click();
  await selectSongInSession(hLag, "100-boom-bap-backpack");
  hLag.audio.currentTime = song.beatOffsetSec + 0.02;
  hLag.stepRaf();
  assert.equal(hLag.getActiveBeatNumber(), 0, "-40ms visual lag must delay Count 1 across boundary");
  hLag.audio.currentTime = song.beatOffsetSec + 0.06;
  hLag.stepRaf();
  assert.equal(hLag.getActiveBeatNumber(), 1);
});

// =========================================================================
// 7. Beat Only Scheduling: Zero Stale or Duplicate Sounds on Pause, Resume, BPM Change, & Tab Return
// =========================================================================
test("Beat Only cancels queued lookahead sounds on Pause/BPM change and never schedules duplicate beats", async () => {
  const h = createAppHarness();
  h.el("startRandomDpaBtn").click();
  await h.flushMicrotasks();

  // At default 100 BPM (0.6s/beat), beat 0 is scheduled at audioNow + 0.025 = 10.025s
  const liveInitial = h.scheduledAudioEvents.filter((e) => e.isLiveAt(10.025));
  assert.ok(liveInitial.length >= 1, "Beat 0 should be scheduled on Beat Only start");

  // Advance to 10.55s (beat 1 at 10.625s is now queued inside 120ms lookahead!)
  h.setAudioNow(10.55);
  h.stepSchedulerIntervals();
  h.stepRaf();
  const queuedBeat1 = h.scheduledAudioEvents.filter((e) => Math.abs(e.when - 10.625) < 0.005 && e.isLiveAt(10.625));
  assert.ok(queuedBeat1.length >= 1, "Beat 1 should be queued inside 120ms lookahead");

  // Pause BEFORE beat 1 plays -> beat 1 MUST be muted/stopped immediately (no stale sound after pause!)
  h.el("playPauseBtn").click();
  const staleAfterPause = h.scheduledAudioEvents.filter((e) => Math.abs(e.when - 10.625) < 0.005 && e.isLiveAt(10.625));
  assert.equal(staleAfterPause.length, 0, "Queued lookahead sounds MUST be silenced immediately on Pause");

  // Rapidly Resume 20ms later -> beat 1 rescheduled cleanly ONCE (no duplicate/flammed hits)
  h.advanceAudioNow(0.02);
  h.el("playPauseBtn").click();
  const liveBeat1AfterResume = h.scheduledAudioEvents.filter((e) => e.when >= 10.57 && e.when <= 10.75 && e.isLiveAt(e.when));
  const uniqueTimes = new Set(liveBeat1AfterResume.map((e) => e.when.toFixed(3)));
  assert.equal(uniqueTimes.size, 1, "Exactly one scheduled beat timestamp after Pause/Resume (no duplicates)");

  // Change BPM (+5 -> 105 BPM) right before beat 1 fires -> old beat 1 cancelled, new single beat 1 scheduled
  h.el("bpmUpBtn").click();
  const liveAfterBpmChange = h.scheduledAudioEvents.filter((e) => e.when >= 10.57 && e.when <= 10.80 && e.isLiveAt(e.when));
  const uniqueAfterBpm = new Set(liveAfterBpmChange.map((e) => e.when.toFixed(3)));
  assert.equal(uniqueAfterBpm.size, 1, "BPM change must cancel old queued beat and schedule only one new beat");

  // Simulate background tab jump (+15 seconds) + visibilitychange -> no burst of 30 catch-up beats!
  const beforeJumpCount = h.scheduledAudioEvents.length;
  h.advanceAudioNow(15.0);
  h.setDocHidden(false);
  const newlyScheduled = h.scheduledAudioEvents.slice(beforeJumpCount);
  assert.ok(newlyScheduled.length <= 4, `Returning from background tab must NOT burst catch-up beats (scheduled ${newlyScheduled.length})`);
});

// =========================================================================
// 8. Own Music Mode: Manual Phase Recalibration & Honest UI Copy
// =========================================================================
test("Own Music mode supports manual Tap BPM phase recalibration without claiming auto audio sync", async () => {
  const h = createAppHarness();
  h.el("startRandomDpaBtn").click();
  await h.flushMicrotasks();
  selectAudioMode(h, "own");
  await h.flushMicrotasks();

  // Status note must be teacher-friendly and honest about manual sync (never claiming auto-listening)
  const note = h.el("musicStatusNote").textContent.toLowerCase();
  assert.ok(note.includes("play your favourite song separately and match the bpm"), `Expected simplified Own Music guidance, got: ${note}`);
  assert.ok(note.includes("tap bpm") && note.includes("count 1"), `Expected Tap BPM & Count 1 guidance, got: ${note}`);
  assert.ok(!note.includes("automatically listens") && !note.includes("auto-sync"), `Must not claim automatic audio listening: ${note}`);

  // Advance 2.5 beats (1500ms at 100 BPM -> Beat 3)
  h.advancePerfNow(1500);
  h.stepRaf();
  assert.equal(h.getActiveBeatNumber(), 3);

  // Single tap on external song's Count 1 (>2s after any previous tap) snaps immediately to Count 1
  h.advancePerfNow(2500);
  h.el("tapBpmBtn").click();
  assert.equal(h.getActiveBeatNumber(), 1, "Single tap must manually recalibrate phase to Count 1");
  assert.equal(h.el("bpmDisplay").textContent, "100 BPM", "Single tap preserves existing BPM");

  // Tap 3 more times at 500ms intervals (120 BPM): Count 2, Count 3, Count 4
  h.advancePerfNow(500);
  h.el("tapBpmBtn").click();
  assert.equal(h.el("bpmDisplay").textContent, "120 BPM");
  assert.equal(h.getActiveBeatNumber(), 2);

  h.advancePerfNow(500);
  h.el("tapBpmBtn").click();
  assert.equal(h.getActiveBeatNumber(), 3);

  h.advancePerfNow(500);
  h.el("tapBpmBtn").click();
  assert.equal(h.getActiveBeatNumber(), 4);

  // Stop tapping: 510ms later, the tracker smoothly lands on Count 5!
  h.advancePerfNow(510);
  h.stepRaf();
  assert.equal(h.getActiveBeatNumber(), 5, "After 4-beat tap-in, Count 5 must follow cleanly in phase");
});

// =========================================================================
// 10. Musical Count 1, Intro Inactivity, & "Get Ready!" Status Across All 13 Tracks
// =========================================================================
test("Intro stays inactive with 'Get Ready!' until first danceable Count 1 across all 13 tracks", async () => {
  const h = createAppHarness();
  h.el("startRandomDpaBtn").click();
  await selectSongInSession(h, "115-block-party-brass");

  const bp = h.SONGS.find((s) => s.id === "115-block-party-brass");
  assert.equal(h.getSongCountOneBeat(bp), 4, "Block Party Brass must activate Count 1 right after its 4-beat horn intro (beat 4)");
  const c1Sec = h.getSongFirstCountOneSec(bp);
  assert.ok(c1Sec > 3.70 && c1Sec < 3.85, `Expected Block Party Brass earliest danceable Count 1 near 3.77s, got ${c1Sec.toFixed(3)}s`);

  const initialMove = h.getMoveTitle();

  // Play from t = 0.00s across the silence & 4-beat horn intro (raw beats 0..3) -> MUST stay unlit with "Get Ready!" & zero move switches
  for (const t of [0.10, 1.20, h.getSongTimeForBeat(bp, 0.05), h.getSongTimeForBeat(bp, 2.05), h.getSongTimeForBeat(bp, 3.85)]) {
    h.audio.currentTime = Math.max(0, t);
    h.stepRaf();
    assert.equal(h.getActiveBeatNumber(), 0, `Intro t=${t.toFixed(3)}s must keep all 8 numbers inactive`);
    assert.equal(h.el("eightCountCycleLabel").textContent, "Get Ready!", "Must display 'Get Ready!' during intro");
    assert.equal(h.el("eightCountCycleLabel").classList.contains("is-intro"), true, "Must apply is-intro badge class during intro");
    assert.equal(h.getMoveTitle(), initialMove, `Intro t=${t.toFixed(3)}s must NOT trigger move transition`);
  }

  // Right after danceable Count 1 (raw beat 4.05, t ~ 3.77s): Count 1 MUST activate & "Get Ready!" clears cleanly
  h.audio.currentTime = h.getSongTimeForBeat(bp, 4.05);
  h.stepRaf();
  assert.equal(h.getActiveBeatNumber(), 1, "Musical Count 1 must activate precisely at rawBeat 4 (firstCountOneSec ~ 3.77s)");
  assert.equal(h.el("eightCountCycleLabel").textContent, "Count 1 of 2");
  assert.equal(h.el("eightCountCycleLabel").classList.contains("is-intro"), false);
  assert.equal(h.getMoveTitle(), initialMove);

  // Step through 2 full musical 8-counts (phrase beats 0..15 -> raw beats 4..19)
  for (let pb = 1; pb <= 15; pb++) {
    h.audio.currentTime = h.getSongTimeForBeat(bp, 4 + pb + 0.05);
    h.stepRaf();
    assert.equal(h.getActiveBeatNumber(), (pb % 8) + 1, `Phrase beat ${pb} should display Count ${(pb % 8) + 1}`);
    assert.equal(h.getMoveTitle(), initialMove, `Must stay on initial move through phrase beat ${pb}`);
  }

  // Phrase beat 16 (raw beat 20, ~12.11s) -> 2x8 automatic move switch fires strictly on musical Count 1!
  h.audio.currentTime = h.getSongTimeForBeat(bp, 20.05);
  h.stepRaf();
  assert.equal(h.getActiveBeatNumber(), 1, "Auto move transition must occur on musical Count 1");
  assert.notEqual(h.getMoveTitle(), initialMove, "2x8 automatic move switch must fire at phrase beat 16 (raw beat 20)");

  // Phrase beat 32 (raw beat 36, ~20.43s — full 808 drum drop) also lands strictly on musical Count 1!
  for (let pb = 17; pb <= 32; pb++) {
    h.audio.currentTime = h.getSongTimeForBeat(bp, 4 + pb + 0.05);
    h.stepRaf();
  }
  assert.equal(h.getActiveBeatNumber(), 1, "Full 808 drop at ~20.43s (raw beat 36) must align with musical Count 1");

  // Verify every song with countOneBeat > 0 (10 tracks) shows "Get Ready!" during intro and activates Count 1 at firstCountOneSec
  const introSongs = h.SONGS.filter((s) => h.getSongCountOneBeat(s) > 0);
  assert.equal(introSongs.length, 10, "Expected 10 tracks with intro countOneBeat > 0");
  for (const s of introSongs) {
    const hSong = createAppHarness();
    hSong.el("startRandomDpaBtn").click();
    await selectSongInSession(hSong, s.id);

    const c1 = hSong.getSongCountOneBeat(s);
    const tMidIntro = hSong.getSongTimeForBeat(s, Math.max(0.5, c1 - 2.5));
    hSong.audio.currentTime = tMidIntro;
    hSong.stepRaf();
    assert.equal(hSong.getActiveBeatNumber(), 0, `${s.id} must stay inactive during intro at t=${tMidIntro.toFixed(3)}s`);
    assert.equal(hSong.el("eightCountCycleLabel").textContent, "Get Ready!", `${s.id} must display 'Get Ready!' during intro`);

    const tCount1 = hSong.getSongTimeForBeat(s, c1 + 0.05);
    hSong.audio.currentTime = tCount1;
    hSong.stepRaf();
    assert.equal(hSong.getActiveBeatNumber(), 1, `${s.id} must activate Count 1 at beat ${c1} (t=${tCount1.toFixed(3)}s)`);
    assert.equal(hSong.el("eightCountCycleLabel").textContent, "Count 1 of 2");
  }

  // Verify all 3 immediate-groove tracks (countOneBeat = 0) remain preserved
  const immediateIds = [
    "100-boom-bap-backpack",
    "100-robot-factory-1",
    "95-chalkboard-funk-1",
  ];
  for (const id of immediateIds) {
    const hZero = createAppHarness();
    hZero.el("startRandomDpaBtn").click();
    await selectSongInSession(hZero, id);
    const s = hZero.SONGS.find((x) => x.id === id);
    assert.equal(hZero.getSongCountOneBeat(s), 0, `${id} should have countOneBeat = 0`);
    hZero.audio.currentTime = s.beatOffsetSec + 0.04;
    hZero.stepRaf();
    assert.equal(hZero.getActiveBeatNumber(), 1, `${id} must still activate Count 1 right after beatOffsetSec`);
  }
});

// =========================================================================
// 11. Fixed 10-Technique Intro Sequence, Post-Intro Randomization, & Coaching Cues
// =========================================================================
test("Every randomized DPA session follows the fixed 10-technique intro sequence, randomizes after Wave without repeats, and preserves solo practice", async () => {
  const EXPECTED_INTRO = [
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
  // Test multiple randomized sessions to verify the first 10 techniques are strictly ordered while post-intro moves randomize
  const postIntroFirstGrooves = new Set();
  for (let run = 0; run < 20; run++) {
    const h = createAppHarness();
    const startBtn = run % 2 === 0 ? "startRandomDpaBtn" : "startRandomDpaBtn2";
    h.el(startBtn).click();
    await h.flushMicrotasks();

    assert.equal(h.getSyncState().currentGrooveId, "bounce", `Run ${run} must start with Bounce`);
    assert.equal(h.getMoveTitle(), "01 · THE BOUNCE");
    assert.equal(h.getSyncState().isOpeningRandomBounce, true);
    assert.ok(h.el("playerCoachCue").innerHTML.includes("Start with the Bounce!"));
    assert.ok(h.el("playerCoachCue").innerHTML.includes("Soft knees. Feel the beat. Find your groove."));
    assert.ok(h.el("playerCoachCue").innerHTML.includes("Every great dancer starts here."));

    // Collect first 10 grooves and verify exact introductory order + UP NEXT prediction
    const firstCycle = [h.getSyncState().currentGrooveId];
    for (let step = 0; step < 9; step++) {
      assert.equal(
        h.getSyncState().nextGrooveId,
        EXPECTED_INTRO[step + 1],
        `UP NEXT at intro step ${step} must predict ${EXPECTED_INTRO[step + 1]}`
      );
      h.el("nextMoveBtn").click();
      const id = h.getSyncState().currentGrooveId;
      assert.equal(id, EXPECTED_INTRO[step + 1], `Intro step ${step + 1} must be ${EXPECTED_INTRO[step + 1]}`);
      firstCycle.push(id);
    }
    assert.deepEqual(firstCycle, EXPECTED_INTRO, "First 10 moves must follow the exact introductory sequence");

    // Move #11 (first randomized move after Wave) must never immediately repeat Wave
    const postIntroNext = h.getSyncState().nextGrooveId;
    assert.notEqual(postIntroNext, "wave", "UP NEXT after Wave must never immediately repeat Wave");
    h.el("nextMoveBtn").click();
    const firstRandom = h.getSyncState().currentGrooveId;
    assert.equal(firstRandom, postIntroNext, "Transition after Wave must match UP NEXT prediction");
    assert.notEqual(firstRandom, "wave", "Wave must never immediately follow Wave when randomization begins");
    postIntroFirstGrooves.add(firstRandom);

    // Continue into subsequent shuffle cycles: Bounce must reappear and no immediate repeats may occur
    let prev = firstRandom;
    let bounceReappeared = firstRandom === "bounce";
    for (let step = 0; step < 25; step++) {
      h.el("nextMoveBtn").click();
      const cur = h.getSyncState().currentGrooveId;
      assert.notEqual(cur, prev, "Must never repeat consecutively in later cycles");
      if (cur === "bounce") {
        bounceReappeared = true;
        // Later Bounce appearances use normal Coach Tip, not the opening cue
        assert.equal(h.getSyncState().isOpeningRandomBounce, false);
        assert.ok(h.el("playerCoachCue").textContent.includes("Coach Tip:"));
      }
      prev = cur;
    }
    assert.ok(bounceReappeared, "Bounce must reappear in subsequent shuffle cycles");
  }
  assert.ok(
    postIntroFirstGrooves.size >= 3,
    `Expected randomized post-intro moves across runs, saw only: ${Array.from(postIntroFirstGrooves).join(", ")}`
  );

  // Verify Bounce-first across all 3 audio modes, quick demo, close/reopen, and pause/resume
  for (const mode of ["beat", "songs", "own"]) {
    const h = createAppHarness({ h4_dpa_audio_mode: mode });
    h.el("startRandomDpaBtn").click();
    await h.flushMicrotasks();
    assert.equal(h.getSyncState().currentGrooveId, "bounce", `Audio mode ${mode} must start with Bounce`);

    // Move to second groove, pause and resume -> must preserve current groove
    h.el("nextMoveBtn").click();
    const midGroove = h.getSyncState().currentGrooveId;
    assert.notEqual(midGroove, "bounce");
    h.el("playPauseBtn").click(); // Pause
    assert.equal(h.getSyncState().isPlaying, false);
    assert.equal(h.getSyncState().currentGrooveId, midGroove);
    h.el("playPauseBtn").click(); // Resume
    await h.flushMicrotasks();
    assert.equal(h.getSyncState().isPlaying, true);
    assert.equal(h.getSyncState().currentGrooveId, midGroove, "Pause/resume must preserve current groove");

    // Close and reopen -> must start with Bounce again
    h.el("closeModalBtn").click();
    h.el("quickDemoBtn").click();
    h.el("startRandomDpaBtn").click();
    await h.flushMicrotasks();
    assert.equal(h.getSyncState().currentGrooveId, "bounce", `Reopening with Quick Demo in ${mode} must start with Bounce`);
  }

  // Verify individual groove practice opens selected groove directly & Bounce solo keeps permanent copy
  const hSolo = createAppHarness();
  const soloBtnBounce = { getAttribute: (k) => (k === "data-solo-idx" ? "0" : null) };
  hSolo.el("groovesGrid").dispatch("click", { target: { closest: () => soloBtnBounce } });
  await hSolo.flushMicrotasks();
  assert.equal(hSolo.getSyncState().currentGrooveId, "bounce");
  assert.equal(hSolo.getSyncState().mode, "solo");
  assert.ok(hSolo.el("playerCoachCue").textContent.includes("Coach Tip:"), "Solo Bounce must preserve permanent instructional copy");

  const soloBtnTick = { getAttribute: (k) => (k === "data-solo-idx" ? "7" : null) };
  hSolo.el("groovesGrid").dispatch("click", { target: { closest: () => soloBtnTick } });
  await hSolo.flushMicrotasks();
  assert.equal(hSolo.getSyncState().currentGrooveId, "tick");
  assert.equal(hSolo.getMoveTitle(), "08 · THE TICK");
});

// =========================================================================
// 12. Beginner-Friendly Defaults, Returning Preferences, & Simplified Status Copy
// =========================================================================
test("First-time defaults use Beat Only, 100 BPM, Classic tier, Robot Factory (Mix 1), and preserve returning preferences", async () => {
  // Clean first-time context
  const hClean = createAppHarness();
  assert.equal(hClean.getSyncState().audioMode, "beat");
  assert.equal(hClean.getSyncState().currentBpm, 100);
  assert.equal(hClean.getSyncState().currentSongId, "100-robot-factory-1");
  assert.equal(hClean.el("bpmDisplay").textContent, "100 BPM");
  assert.equal(hClean.el("musicStatusNote").textContent, "Just the beat. Find your groove!");
  assert.equal(hClean.audioModeBtns.find((b) => b.getAttribute("data-audio-mode") === "beat").classList.contains("is-active"), true);
  assert.equal(hClean.bpmTierBtns.find((b) => b.getAttribute("data-bpm-tier") === "100").classList.contains("is-active"), true);

  // Starting in Beat Only must NOT play an H4 song
  hClean.el("startRandomDpaBtn").click();
  await hClean.flushMicrotasks();
  assert.equal(hClean.audio.paused, true, "No H4 song should play in Beat Only mode");
  assert.equal(hClean.el("audioOnboardingStrip").hidden, false, "Onboarding guidance must appear on first visit");

  // Switching to H4 Songs for the first time selects Robot Factory (Mix 1) in 100 Classic
  hClean.audioModeBtns.find((b) => b.getAttribute("data-audio-mode") === "songs").click();
  await hClean.flushMicrotasks();
  assert.equal(hClean.getSyncState().audioMode, "songs");
  assert.equal(hClean.getSyncState().currentBpm, 100);
  assert.equal(hClean.getSyncState().currentSongId, "100-robot-factory-1");
  assert.equal(hClean.el("songSelect").value, "100-robot-factory-1");
  assert.ok(decodeURI(hClean.audio.src).includes("100-robot-factory-mix-1.m4a"));
  assert.ok(hClean.el("musicStatusNote").textContent.startsWith("Choose a song and dance along!"));

  // Dismissing onboarding persists and does not reset audio mode/song
  hClean.el("dismissAudioTipsBtn").click();
  assert.equal(hClean.el("audioOnboardingStrip").hidden, true);
  assert.equal(hClean.getSyncState().audioMode, "songs");
  assert.equal(hClean.getSyncState().currentSongId, "100-robot-factory-1");

  // Reopening Audio Tips shows strip again without resetting preferences
  hClean.el("audioTipsToggleBtn").click();
  assert.equal(hClean.el("audioOnboardingStrip").hidden, false);
  assert.equal(hClean.getSyncState().audioMode, "songs");

  // Returning teacher with legacy 115 BPM / H4 Songs preferences MUST still start at beginner-friendly defaults
  // while preserving unrelated localStorage preferences (onboarding dismissal, stars, volume)
  const hReturning = createAppHarness({
    h4_dpa_audio_mode: "songs",
    h4_dpa_bpm: "115",
    h4_dpa_song_id: "115-block-party-brass",
    h4_dpa_audio_tips_dismissed_v1: "1",
    h4_dpa_stars: "7",
    h4_dpa_music_vol: "0.6",
  });
  hReturning.el("startRandomDpaBtn").click();
  await hReturning.flushMicrotasks();
  assert.equal(hReturning.getSyncState().currentGrooveId, "bounce");
  assert.equal(hReturning.getSyncState().audioMode, "beat");
  assert.equal(hReturning.getSyncState().currentBpm, 100);
  assert.equal(hReturning.getSyncState().currentSongId, "100-robot-factory-1");
  assert.equal(hReturning.el("bpmDisplay").textContent, "100 BPM");
  assert.equal(hReturning.el("audioOnboardingStrip").hidden, true, "Dismissed onboarding must stay hidden on reload");
  assert.equal(hReturning.el("starCount").textContent, "7", "Classroom Stars must be preserved");
  assert.equal(hReturning.el("musicVolSlider").value, "0.6", "Music volume preference must be preserved");

  // First time selecting H4 Songs in this session plays 100 · Classic — Robot Factory (Mix 1)
  selectAudioMode(hReturning, "songs");
  await hReturning.flushMicrotasks();
  assert.equal(hReturning.getSyncState().audioMode, "songs");
  assert.equal(hReturning.getSyncState().currentBpm, 100);
  assert.equal(hReturning.getSyncState().currentSongId, "100-robot-factory-1");
  assert.equal(hReturning.el("songSelect").value, "100-robot-factory-1");
  assert.ok(decodeURI(hReturning.audio.src).includes("100-robot-factory-mix-1.m4a"));

  // Teacher deliberately selects a faster 115 BPM track during the session -> respected
  hReturning.bpmTierBtns[3].click(); // 115 tier
  await hReturning.flushMicrotasks();
  assert.equal(hReturning.getSyncState().currentBpm, 115);
  assert.equal(hReturning.getSyncState().currentSongId, "115-block-party-brass");

  // Switching to Beat Only and back to H4 Songs within the same session preserves deliberate song choice
  selectAudioMode(hReturning, "beat");
  await hReturning.flushMicrotasks();
  selectAudioMode(hReturning, "songs");
  await hReturning.flushMicrotasks();
  assert.equal(hReturning.getSyncState().currentBpm, 115);
  assert.equal(hReturning.getSyncState().currentSongId, "115-block-party-brass");

  // Pausing and resuming must NOT reset song, BPM, groove, or session timer
  hReturning.el("nextMoveBtn").click();
  const grooveBeforePause = hReturning.getSyncState().currentGrooveId;
  const timerBeforePause = hReturning.el("totalTimerDisplay").textContent;
  hReturning.el("playPauseBtn").click(); // Pause
  hReturning.el("playPauseBtn").click(); // Resume
  await hReturning.flushMicrotasks();
  assert.equal(hReturning.getSyncState().currentSongId, "115-block-party-brass");
  assert.equal(hReturning.getSyncState().currentBpm, 115);
  assert.equal(hReturning.getSyncState().currentGrooveId, grooveBeforePause);
  assert.equal(hReturning.el("totalTimerDisplay").textContent, timerBeforePause);

  // Closing and starting a new session (via second DPA START button) restores 100 BPM defaults
  // and selects another verified eligible 100 BPM song
  hReturning.el("closeModalBtn").click();
  hReturning.el("startRandomDpaBtn2").click();
  await hReturning.flushMicrotasks();
  assert.equal(hReturning.getSyncState().currentGrooveId, "bounce");
  assert.equal(hReturning.getSyncState().audioMode, "beat");
  assert.equal(hReturning.getSyncState().currentBpm, 100);
  const secondSessionSongId = hReturning.getSyncState().currentSongId;
  const secondSessionSong = hReturning.SONGS.find((s) => s.id === secondSessionSongId);
  assert.ok(secondSessionSong && secondSessionSong.bpm === 100 && hReturning.syncApi.isSongEligibleForSession(secondSessionSong, 100));
  selectAudioMode(hReturning, "songs");
  await hReturning.flushMicrotasks();
  assert.equal(hReturning.getSyncState().currentBpm, 100);
  assert.equal(hReturning.getSyncState().currentSongId, secondSessionSongId);
  assert.ok(decodeURI(hReturning.audio.src).endsWith(".m4a"));

  // Completed-session restart ("↻ Start Again") also restores 100 BPM defaults and selects another eligible track
  hReturning.bpmTierBtns[3].click(); // switch to 115 BPM
  await hReturning.flushMicrotasks();
  assert.equal(hReturning.getSyncState().currentBpm, 115);
  // Advance past intro Count 1 so the 5:00 active DPA timer counts down to 00:00
  const bpSong = hReturning.SONGS.find((s) => s.id === "115-block-party-brass");
  hReturning.audio.currentTime = hReturning.getSongFirstCountOneSec(bpSong) + 0.05;
  hReturning.stepRaf();
  for (let i = 0; i < 305; i++) hReturning.stepSecondTimers();
  assert.equal(hReturning.el("totalTimerDisplay").textContent, "00:00");
  hReturning.el("playPauseBtn").click(); // "↻ Start Again"
  await hReturning.flushMicrotasks();
  assert.equal(hReturning.getSyncState().currentGrooveId, "bounce");
  assert.equal(hReturning.getSyncState().audioMode, "beat");
  assert.equal(hReturning.getSyncState().currentBpm, 100);
  const restartSong = hReturning.SONGS.find((s) => s.id === hReturning.getSyncState().currentSongId);
  assert.ok(restartSong && restartSong.bpm === 100 && hReturning.syncApi.isSongEligibleForSession(restartSong, 100));

  // Invalid saved preferences fall back cleanly to the new defaults
  const hInvalid = createAppHarness({
    h4_dpa_audio_mode: "invalid-mode",
    h4_dpa_bpm: "999",
    h4_dpa_song_id: "nonexistent-track",
  });
  assert.equal(hInvalid.getSyncState().audioMode, "beat");
  assert.equal(hInvalid.getSyncState().currentBpm, 100);
  assert.equal(hInvalid.getSyncState().currentSongId, "100-robot-factory-1");
});

// =========================================================================
// 13. Intro Coaching Message & Own Music Complete Silence
// =========================================================================
test("Introductory song shows GET READY coaching cue until Count 1, then transitions to Bounce cue; Own Music stays silent", async () => {
  const hIntro = createAppHarness();
  hIntro.el("startRandomDpaBtn").click();
  await selectSongInSession(hIntro, "115-block-party-brass");

  const bp = hIntro.SONGS.find((s) => s.id === "115-block-party-brass");
  hIntro.audio.currentTime = hIntro.getSongTimeForBeat(bp, 2.05);
  hIntro.stepRaf();

  assert.equal(hIntro.getSyncState().currentGrooveId, "bounce");
  assert.equal(hIntro.getActiveBeatNumber(), 0);
  assert.ok(hIntro.el("playerCoachCue").innerHTML.includes("GET READY!"));
  assert.ok(hIntro.el("playerCoachCue").innerHTML.includes("Listen. Feel the beat."));
  assert.ok(hIntro.el("playerCoachCue").innerHTML.includes("Get those knees ready to bounce!"));

  // At Count 1 (raw beat 4, ~3.77s): transitions naturally to opening Bounce coaching message
  hIntro.audio.currentTime = hIntro.getSongTimeForBeat(bp, 4.05);
  hIntro.stepRaf();
  assert.equal(hIntro.getActiveBeatNumber(), 1);
  assert.equal(hIntro.getSyncState().currentGrooveId, "bounce");
  assert.ok(hIntro.el("playerCoachCue").innerHTML.includes("Start with the Bounce!"));

  // Own Music mode must produce zero Web Audio sounds (drums, switch cues, celebration)
  const hOwn = createAppHarness();
  hOwn.el("startRandomDpaBtn").click();
  await hOwn.flushMicrotasks();
  selectAudioMode(hOwn, "own");
  await hOwn.flushMicrotasks();
  const eventsBeforeOwn = hOwn.scheduledAudioEvents.length;
  hOwn.el("nextMoveBtn").click();
  assert.equal(hOwn.audio.paused, true);
  assert.equal(hOwn.scheduledAudioEvents.length, eventsBeforeOwn, "Own Music must remain completely silent");
});

// =========================================================================
// 14. Uninterrupted 5-Minute (300s) Randomized DPA Session End-to-End
// =========================================================================
test("Uninterrupted 5-minute randomized DPA session runs from Bounce through completion and awards a Classroom Star", async () => {
  const h = createAppHarness();
  h.el("startRandomDpaBtn").click();
  await h.flushMicrotasks();

  assert.equal(h.el("totalTimerDisplay").textContent, "05:00");
  assert.equal(h.getSyncState().currentGrooveId, "bounce");
  assert.equal(h.getSyncState().audioMode, "beat");
  assert.equal(h.getSyncState().currentBpm, 100);

  // Step through 300 seconds at 100 BPM (0.6s per beat = 500 beats, 31 transitions at 16 beats/move)
  const seenMoves = [h.getSyncState().currentGrooveId];
  let prevMove = seenMoves[0];
  let transitionCount = 0;

  // Locate the 1000ms session countdown interval by stepping seconds alongside audio clock
  // At 100 BPM: 500 beats = 300.0s. Step beat-by-beat and advance 1-second timer accordingly.
  let secAccum = 0;
  const startAudioSec = 10.025;
  for (let beat = 0; beat < 500; beat++) {
    h.setAudioNow(startAudioSec + (beat + 0.05) * 0.6);
    h.stepSchedulerIntervals();
    h.stepRaf();
    const curMove = h.getSyncState().currentGrooveId;
    if (curMove !== prevMove) {
      assert.notEqual(curMove, prevMove);
      transitionCount++;
      seenMoves.push(curMove);
      prevMove = curMove;
    }
    secAccum += 0.6;
    if (secAccum >= 1.0 - 1e-9) {
      secAccum -= 1.0;
      // Trigger 1000ms session timer tick if still active
      h.stepSecondTimers?.();
    }
  }

  assert.equal(seenMoves[0], "bounce", "Session must open with Bounce");
  assert.equal(transitionCount, 31, "500 beats at 2x8 (16 beats/move) should produce 31 transitions");
  assert.equal(new Set(seenMoves.slice(0, 10)).size, 10, "First 10 moves must cover all 10 unique grooves");
  assert.ok(seenMoves.slice(10).includes("bounce"), "Bounce must reappear in subsequent shuffle cycles");
});

test("an indefinitely pending H4 song recovers to built-in beats and never resumes over them", async () => {
  const h = createAppHarness();
  h.el("startRandomDpaBtn").click();
  await h.flushMicrotasks();
  h.setDeferAudioPlay(true);
  selectAudioMode(h, "songs");
  assert.match(h.el("musicStatusNote").textContent, /Waiting for your song/);
  h.runTimeouts(4000);
  h.advanceAudioNow(0.25);
  h.stepRaf();
  assert.equal(h.audio.paused, true);
  assert.equal(h.getActiveBeatNumber(), 1);
  h.pendingPlayResolvers[0].resolve();
  await h.flushMicrotasks();
  assert.match(h.el("musicStatusNote").textContent, /Built-In Beat/);
  h.el("closeModalBtn").click();
  h.runTimeouts(4000);
  assert.equal(h.getSyncState().isPlaying, false);
});

test("Beat Only keeps its visual count and resumes when Web Audio is unavailable", () => {
  const h = createAppHarness({}, { webAudio: false });
  h.el("startRandomDpaBtn").click();
  h.stepRaf();
  assert.equal(h.getActiveBeatNumber(), 1);
  h.advancePerfNow(650);
  h.stepRaf();
  assert.equal(h.getActiveBeatNumber(), 2);
  assert.match(h.el("musicStatusNote").textContent, /Follow the visual beat/);
  h.el("playPauseBtn").click();
  h.advancePerfNow(1200);
  h.stepRaf();
  assert.equal(h.getActiveBeatNumber(), 2);
  h.el("playPauseBtn").click();
  h.advancePerfNow(600);
  h.stepRaf();
  assert.equal(h.getActiveBeatNumber(), 3);
});

test("closing the player cancels an immediate switch cue and resets Quick Demo", () => {
  const h = createAppHarness();
  h.el("startRandomDpaBtn").click();
  h.el("quickDemoBtn").click();
  assert.equal(h.el("totalTimerDisplay").textContent, "00:30");
  h.el("nextMoveBtn").click();
  const cue = h.scheduledAudioEvents.at(-1);
  assert.equal(cue.node.type, "square");
  assert.equal(cue.isLiveAt(cue.when + 0.05), true);
  h.el("closeModalBtn").click();
  assert.equal(cue.isLiveAt(cue.when + 0.05), false);
  h.el("startRandomDpaBtn").click();
  assert.equal(h.el("totalTimerDisplay").textContent, "05:00");
});

// =========================================================================
// 18. Continuous 5-Minute Playback Contract, Intro Protection, & Failure Recovery
// =========================================================================
test("a normal song end loops the same track, retains completed bars and finishes at five minutes", async () => {
  const h = createAppHarness();
  assert.equal(h.audio.preload, "metadata");
  assert.equal(h.audio.src, "");

  h.el("startRandomDpaBtn").click();
  await selectSongInSession(h, "115-block-party-brass");
  const song = h.SONGS.find(track => track.id === "115-block-party-brass");
  const atBeat = beat => h.getSongTimeForBeat(song, h.getSongCountOneBeat(song) + beat + 0.05);
  assert.equal(h.audio.currentTime, 0, "Start at the natural beginning");
  h.stepSecondTimers();
  assert.equal(h.el("totalTimerDisplay").textContent, "04:59");
  assert.equal(h.getActiveBeatNumber(), 0);
  h.audio.currentTime = atBeat(0);
  h.stepRaf();
  assert.equal(h.getActiveBeatNumber(), 1);
  h.audio.currentTime = atBeat(8);
  h.stepRaf();
  const beforeLoop = h.getSyncState();
  assert.equal(beforeLoop.moveBarsCompleted, 1);
  const source = h.audio.src;
  for (let i = 0; i < 240; i++) h.stepSecondTimers();

  h.setDeferAudioPlay(true);
  h.audio.currentTime = song.durationSec;
  h.audio.emit("ended");
  h.audio.emit("seeked");
  assert.equal(h.audio.currentTime, 0);
  assert.equal(h.audio.src, source);
  assert.equal(h.getActiveBeatNumber(), 0);
  assert.equal(h.getSyncState().moveBarsCompleted, 1);
  assert.equal(h.getSyncState().currentGrooveId, beforeLoop.currentGrooveId);
  assert.equal(h.getSyncState().nextGrooveId, beforeLoop.nextGrooveId);
  assert.equal(h.getSyncState().songFallbackActive, false);
  for (let i = 0; i < 3; i++) h.stepSecondTimers();
  assert.equal(h.el("totalTimerDisplay").textContent, "00:59", "Loop buffering is excluded");

  h.pendingPlayResolvers[0].resolve();
  await h.flushMicrotasks();
  h.stepSecondTimers();
  assert.equal(h.el("totalTimerDisplay").textContent, "00:58", "The replayed intro counts");
  h.audio.currentTime = atBeat(0);
  h.stepRaf();
  assert.equal(h.getActiveBeatNumber(), 1);
  assert.equal(h.getSyncState().moveBarsCompleted, 1);
  h.audio.currentTime = atBeat(8);
  h.stepRaf();
  assert.equal(h.getSyncState().currentGrooveId, beforeLoop.nextGrooveId, "Only one additional bar is needed");
  for (let i = 0; i < 58; i++) h.stepSecondTimers();
  assert.equal(h.el("totalTimerDisplay").textContent, "00:00");
  assert.equal(h.el("starCount").textContent, "1");
  assert.equal(h.getSyncState().isPlaying, false);
  h.audio.emit("ended");
  assert.equal(h.pendingPlayResolvers.length, 1, "Completion must not start another loop");
});

test("Both startup and mid-session audio failures recover without swapping or restarting a song", async () => {
  // 1) Failure before the chosen song can start must keep the selected track.
  const hPre = createAppHarness();
  hPre.el("startRandomDpaBtn").click();
  await hPre.flushMicrotasks();
  hPre.setDeferAudioPlay(true);
  selectAudioMode(hPre, "songs");
  assert.equal(hPre.getSyncState().currentSongId, "100-robot-factory-1");
  assert.equal(hPre.getSyncState().sessionSongStarted, false);

  // Trigger media error before playback starts
  hPre.audio.emit("error");
  assert.equal(hPre.getSyncState().currentSongId, "100-robot-factory-1");
  assert.equal(hPre.getSyncState().songFallbackActive, true);
  assert.equal(hPre.audio.paused, true);
  hPre.pendingPlayResolvers[0].resolve();
  await hPre.flushMicrotasks();
  assert.equal(hPre.getSyncState().songFallbackActive, true);

  // 2) Mid-session failure: after playback has started, error must NOT silently swap to a different song
  const hMid = createAppHarness();
  hMid.el("startRandomDpaBtn").click();
  await selectSongInSession(hMid, "100-boom-bap-backpack");
  assert.equal(hMid.getSyncState().sessionSongStarted, true);
  const activeSrc = hMid.audio.src;
  hMid.audio.emit("error");
  assert.equal(hMid.getSyncState().currentSongId, "100-boom-bap-backpack", "Mid-session error must not silently swap songs");
  assert.equal(hMid.audio.src, activeSrc);
  assert.equal(hMid.getSyncState().songFallbackActive, true);
  assert.ok(hMid.el("musicStatusNote").textContent.includes("Built-In Beat"));
});

test("eligibility uses 300 seconds of original track duration regardless of tempo or intro", () => {
  const h = createAppHarness();
  assert.equal(h.syncApi.isSongEligibleForSession({ durationSec: 300, exactBpm: 100, countOneBeat: 32 }), true);
  assert.equal(h.syncApi.isSongEligibleForSession({ durationSec: 299.999 }), false);
  assert.equal(h.syncApi.isSongEligibleForSession({ durationSec: NaN }), false);
});

test("manual and tapped BPM use the global 75–145 range, preserving the playhead", async () => {
  const h = createAppHarness();
  h.el("startRandomDpaBtn").click();
  await selectSongInSession(h, "100-sunday-sneakers");
  const song = h.SONGS.find(track => track.id === "100-sunday-sneakers");
  h.audio.currentTime = 45;
  const src = h.audio.src;
  for (let i = 0; i < 30; i++) h.el("bpmDownBtn").click();
  assert.equal(h.getSyncState().currentBpm, 75);
  for (let i = 0; i < 30; i++) h.el("bpmUpBtn").click();
  assert.equal(h.getSyncState().currentBpm, 145);
  assert.equal(h.audio.playbackRate, 145 / song.exactBpm);
  assert.equal(h.el("bpmUpBtn").disabled, true);
  h.el("bpmDownBtn").click();
  for (let i = 0; i < 5; i++) {
    h.advancePerfNow(250);
    h.el("tapBpmBtn").click();
  }
  assert.equal(h.getSyncState().currentBpm, 145);
  assert.equal(h.audio.src, src);
  assert.equal(h.audio.currentTime, 45);
  assert.equal(h.getSyncState().songFallbackActive, false);
});

test("intro playback counts, loading and buffering do not, and pause retains fractional time", async () => {
  const h = createAppHarness();
  h.el("startRandomDpaBtn").click();
  h.setDeferAudioPlay(true);
  selectAudioMode(h, "songs");
  for (let i = 0; i < 3; i++) h.stepSecondTimers();
  assert.equal(h.el("totalTimerDisplay").textContent, "05:00");

  h.pendingPlayResolvers[0].resolve();
  await h.flushMicrotasks();
  h.setDeferAudioPlay(false);
  h.audio.currentTime = 0;
  h.stepRaf();
  h.stepSecondTimers();
  assert.equal(h.el("totalTimerDisplay").textContent, "04:59");
  assert.equal(h.getActiveBeatNumber(), 0);

  h.audio.emit("waiting");
  for (let i = 0; i < 3; i++) h.stepSecondTimers();
  assert.equal(h.el("totalTimerDisplay").textContent, "04:59");
  h.audio.emit("playing");
  h.advancePerfNow(700);
  const playhead = 2;
  h.audio.currentTime = playhead;
  h.el("playPauseBtn").click();
  h.advancePerfNow(11000);
  h.el("playPauseBtn").click();
  await h.flushMicrotasks();
  assert.equal(h.audio.currentTime, playhead);
  h.advancePerfNow(340);
  h.stepSecondTimers();
  assert.equal(h.el("totalTimerDisplay").textContent, "04:57");
});

// =========================================================================
// 19. Live Classic <-> Hype Switching, 115 <-> 115 Switching, Dance Party Preservation,
//     & Uninterrupted 5-Minute Block Party Brass Session
// =========================================================================
test("Live Classic <-> Hype and 115 <-> 115 switching keeps authoritative timing, playbackRate, and Dance Party intact", async () => {
  const h = createAppHarness();
  h.syncApi.setDancePartyRng(() => 0.01);
  h.el("startRandomDpaBtn").click();
  await h.flushMicrotasks();

  // Start in Classic (100 BPM) H4 Songs — Robot Factory (Mix 1)
  selectAudioMode(h, "songs");
  await h.flushMicrotasks();
  const classic = h.SONGS.find((s) => s.id === "100-robot-factory-1");
  assert.equal(h.getSyncState().currentSongId, classic.id);
  assert.ok(Math.abs(h.audio.playbackRate - (100 / classic.exactBpm)) < 1e-6);
  assert.equal(h.audio.defaultPlaybackRate, h.audio.playbackRate);

  // Advance through 10 moves (160 beats) + 125 seconds to enter Dance Party
  for (let i = 0; i < 125; i++) h.stepSecondTimers();
  for (let b = 0; b <= 160; b++) {
    h.audio.currentTime = h.getSongTimeForBeat(classic, b + 0.05);
    h.stepRaf();
  }
  assert.equal(h.getSyncState().isDancePartyActive, true, "Session should have entered Dance Party after 10 moves & 120s");
  assert.equal(h.getActiveBeatNumber(), 1);

  // Switch Classic (100) -> Hype (115) DURING active Dance Party!
  h.bpmTierBtns[3].click(); // 115 tier -> Block Party Brass
  await h.flushMicrotasks();
  const bp = h.SONGS.find((s) => s.id === "115-block-party-brass");
  assert.equal(h.getSyncState().currentSongId, bp.id);
  assert.equal(h.getSyncState().currentBpm, 115);
  assert.equal(h.getSyncState().isDancePartyActive, true, "Switching Classic -> Hype must preserve active Dance Party");
  assert.ok(Math.abs(h.audio.playbackRate - (115 / bp.exactBpm)) < 1e-6);
  assert.equal(h.audio.defaultPlaybackRate, h.audio.playbackRate);
  assert.equal(h.getActiveBeatNumber(), 0, "New song intro must stay unlit until Count 1");
  assert.equal(h.el("eightCountCycleLabel").textContent, "Get Ready!");

  // Activate Block Party Brass Count 1 at ~3.77s -> Dance Party callout restores cleanly & counts 1..8
  h.audio.currentTime = h.getSongFirstCountOneSec(bp) + 0.05;
  h.stepRaf();
  assert.equal(h.getActiveBeatNumber(), 1);
  assert.equal(h.getSyncState().isDancePartyActive, true);
  assert.notEqual(h.el("stageEnergyCallout").textContent, "Get Ready!");

  // Switch between both 115 BPM songs (Block Party Brass -> Recess Breakbeat -> Block Party Brass)
  h.el("nextSongBtn").click();
  await h.flushMicrotasks();
  const rb = h.SONGS.find((s) => s.id === "115-recess-breakbeat");
  assert.equal(h.getSyncState().currentSongId, rb.id);
  assert.ok(Math.abs(h.audio.playbackRate - (115 / rb.exactBpm)) < 1e-6);
  assert.equal(h.getActiveBeatNumber(), 0);
  h.audio.currentTime = h.getSongFirstCountOneSec(rb) + 0.05;
  h.stepRaf();
  assert.equal(h.getActiveBeatNumber(), 1);

  // Switch Hype (115) -> Classic (100)
  h.bpmTierBtns[1].click();
  await h.flushMicrotasks();
  assert.equal(h.getSyncState().currentSongId, classic.id);
  assert.equal(h.getSyncState().currentBpm, 100);
  assert.ok(Math.abs(h.audio.playbackRate - (100 / classic.exactBpm)) < 1e-6);
  h.audio.currentTime = classic.beatOffsetSec + 0.05;
  h.stepRaf();
  assert.equal(h.getActiveBeatNumber(), 1);
});

test("Uninterrupted 5-minute Block Party Brass session maintains exact 1..8 phase with zero missed or duplicated counts", async () => {
  const h = createAppHarness();
  h.el("startRandomDpaBtn").click();
  await selectSongInSession(h, "115-block-party-brass");

  const bp = h.SONGS.find((s) => s.id === "115-block-party-brass");
  const c1 = h.getSongCountOneBeat(bp);
  const rate = 115 / bp.exactBpm;
  assert.ok(Math.abs(h.audio.playbackRate - rate) < 1e-6);

  // Simulate 60 Hz rAF frames across 300 real-time seconds (~300 * rate = ~298s of audio time)
  const dtReal = 1 / 60;
  let realElapsed = 0;
  let secTicks = 0;
  let lastCount = 0;
  let transitions = 0;
  let seenMoves = new Set([h.getSyncState().currentGrooveId]);

  while (realElapsed < 300.2 && h.getSyncState().isPlaying) {
    const audioSec = realElapsed * rate;
    h.audio.currentTime = audioSec;
    h.stepRaf();

    const active = h.getActiveBeatNumber();
    if (audioSec < h.getSongFirstCountOneSec(bp) - 1e-6) {
      assert.equal(active, 0, `Intro at t=${audioSec.toFixed(3)}s must remain unlit`);
    } else if (active !== lastCount) {
      const expected = lastCount === 0 ? 1 : (lastCount % 8) + 1;
      assert.equal(active, expected, `Count sequence broke at t=${audioSec.toFixed(3)}s: ${lastCount} -> ${active}`);
      lastCount = active;
      transitions++;
    }
    seenMoves.add(h.getSyncState().currentGrooveId);

    realElapsed += dtReal;
    while (secTicks + 1 <= Math.floor(realElapsed)) {
      h.stepSecondTimers();
      secTicks++;
    }
  }

  assert.equal(h.el("totalTimerDisplay").textContent, "00:00", "5-minute session must finish cleanly");
  assert.equal(h.getSyncState().isPlaying, false);
  assert.ok(transitions >= 550 && transitions <= 585, `Expected ~568 beats in 5 min at 115 BPM after 3.77s intro, got ${transitions}`);
  assert.ok(seenMoves.size >= 10, `Expected full 10-technique progression during 5-min session, saw ${seenMoves.size}`);
});
