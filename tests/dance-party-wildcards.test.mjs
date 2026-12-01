import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
const HTML = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
const SCRIPT_MATCH = HTML.match(/<script>([\s\S]*?)<\/script>/);
assert.ok(SCRIPT_MATCH, "index.html must contain an inline <script>");
const INLINE_JS = SCRIPT_MATCH[1];

function createSeededRng(seed = 123456789) {
  let state = seed >>> 0;
  return () => {
    state = (1664525 * state + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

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
  const createdVideos = [];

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
    start() {}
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
      this.readyState = 4;
      this.playbackRate = 1;
      this.preservesPitch = false;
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
    pause() { this.paused = true; }
    get currentSrc() { return this.src; }
    play() {
      this.paused = false;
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
      src: "",
      readyState: 0,
      currentTime: 0,
      disabled: false,
      hidden: false,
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
  const ids = [
    "groovesGrid", "crewSpeech", "starCount", "resetStarsBtn", "calmMotionBtn",
    "complianceBtn", "compliancePanel", "complianceArrow", "toggleOfflineBtn", "exitOfflineBtn",
    "playerModal", "playerStage", "stageVisual", "stageDancerWrap", "stageEnergyCallout",
    "playerModeLabel", "playerMoveNumber", "playerMoveTitle", "playerMoveDesc", "playerCoachCue",
    "totalTimerDisplay", "switchTimerDisplay", "eightCountBpmLabel", "eightCountCycleLabel",
    "bpmDisplay", "bpmDownBtn", "bpmUpBtn", "tapBpmBtn", "musicBar", "songControlsWrap",
    "songSelect", "nextSongBtn", "musicVolSlider", "musicStatusNote", "upNextBanner",
    "upNextText", "playPauseBtn", "startRandomDpaBtn", "startRandomDpaBtn2", "nextMoveBtn",
    "closeModalBtn", "interval2x8Btn", "interval3x8Btn", "quickDemoBtn", "confettiLayer",
    "audioOnboardingStrip", "audioTipsToggleBtn", "dismissAudioTipsBtn", "book-workshop",
    "bookingFormHeading", "heroSchoolShortcut", "shareH4Btn", "shareH4Status",
  ];
  for (const id of ids) elementsById.set(id, makeElement(id));

  const beatBoxes = Array.from({ length: 8 }, (_, i) => makeElement(`beat-${i}`, "DIV", { "data-beat": String(i) }));
  const audioModeBtns = ["songs", "beat", "own"].map((m) => makeElement(`mode-${m}`, "BUTTON", { "data-audio-mode": m }));
  const bpmTierBtns = [95, 100, 110, 115].map((t) => makeElement(`tier-${t}`, "BUTTON", { "data-bpm-tier": String(t) }));
  const bodyEl = makeElement("body", "BODY");

  const documentMock = {
    body: bodyEl,
    activeElement: bodyEl,
    hidden: false,
    getElementById(id) {
      if (!elementsById.has(id)) elementsById.set(id, makeElement(id));
      return elementsById.get(id);
    },
    querySelectorAll(sel) {
      if (sel === ".beat-box") return beatBoxes;
      if (sel === ".audio-mode-btn") return audioModeBtns;
      if (sel === ".bpm-tier-btn") return bpmTierBtns;
      return [];
    },
    createElement(tag) {
      const el = makeElement("", tag.toUpperCase());
      if (tag.toLowerCase() === "video") createdVideos.push(el);
      return el;
    },
    addEventListener() {},
  };

  const windowMock = {
    location: { href: "http://localhost:8080/index.html" },
    AudioContext: MockAudioContext,
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    addEventListener() {},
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

  vm.runInNewContext(INLINE_JS, sandbox, { filename: "index.html#script" });
  const syncApi = windowMock.__h4DpaSync;
  assert.ok(syncApi, "window.__h4DpaSync must be exposed");

  return {
    el: (id) => documentMock.getElementById(id),
    audioModeBtns,
    bpmTierBtns,
    createdVideos,
    syncApi,
    get audio() { return createdAudioEl; },
    getState: () => syncApi.getState(),
    setRng: (fn) => syncApi.setDancePartyRng(fn),
    setAudioNow: (sec) => { audioNowSec = sec; },
    advanceAudioNow: (sec) => { audioNowSec += sec; },
    advancePerfNow: (ms) => { perfNowMs += ms; },
    stepRaf() {
      const entries = Array.from(rafQueue.entries());
      rafQueue.clear();
      for (const [, fn] of entries) fn(perfNowMs);
    },
    stepSecondTimer() {
      perfNowMs += 1000;
      for (const [, { fn, ms }] of Array.from(intervals.entries())) {
        if (ms === 1000) fn();
      }
    },
    stepSchedulerIntervals() {
      for (const [, { fn, ms }] of Array.from(intervals.entries())) {
        if (ms === 25) fn();
      }
    },
    async flushMicrotasks() {
      await Promise.resolve();
      await Promise.resolve();
    },
  };
}

/**
 * Simulate a beat-by-beat Beat Only session for `durationSec` seconds at current BPM,
 * returning a detailed timeline of intervals and checks.
 */
function simulateBeatOnlySession(h, { durationSec = 300, bpm = 100, startAudioSec = 10.025 } = {}) {
  const secPerBeat = 60 / bpm;
  const totalBeats = Math.round(durationSec / secPerBeat);
  let secAccum = 0;

  const intervals = [];
  let prevState = h.getState();
  let currentInterval = {
    type: prevState.currentIntervalType,
    id: prevState.currentGrooveId,
    startElapsedSec: prevState.activeElapsedSec,
    startBeat: 0,
    challengeId: prevState.activeDancePartyChallenge?.id || null,
    challengeHeading: prevState.activeDancePartyChallenge?.heading || null,
    upNextSeen: [h.el("upNextText").textContent],
  };

  for (let beat = 0; beat < totalBeats; beat++) {
    if (!h.getState().isPlaying) break;
    h.setAudioNow(startAudioSec + (beat + 0.05) * secPerBeat);
    h.stepSchedulerIntervals();
    h.stepRaf();

    const st = h.getState();
    const switched = st.currentGrooveId !== currentInterval.id || st.currentIntervalType !== currentInterval.type;
    if (switched) {
      currentInterval.endElapsedSec = st.activeElapsedSec;
      currentInterval.endBeat = beat;
      intervals.push(currentInterval);
      currentInterval = {
        type: st.currentIntervalType,
        id: st.currentGrooveId,
        startElapsedSec: st.activeElapsedSec,
        startBeat: beat,
        challengeId: st.activeDancePartyChallenge?.id || null,
        challengeHeading: st.activeDancePartyChallenge?.heading || null,
        upNextSeen: [h.el("upNextText").textContent],
      };
    } else {
      // Challenge must remain stable on every beat during Dance Party
      if (st.isDancePartyActive) {
        assert.equal(st.activeDancePartyChallenge?.id, currentInterval.challengeId, "Challenge must not change mid-interval");
        assert.equal(h.el("playerMoveTitle").textContent, "DANCE PARTY!", "Main heading must stay DANCE PARTY!");
      }
      currentInterval.upNextSeen.push(h.el("upNextText").textContent);
    }

    secAccum += secPerBeat;
    while (secAccum >= 1.0 - 1e-9 && h.getState().isPlaying) {
      secAccum -= 1.0;
      h.stepSecondTimer();
    }
  }
  currentInterval.endElapsedSec = h.getState().activeElapsedSec;
  intervals.push(currentInterval);
  return intervals;
}

// =========================================================================
// 1. Pure Scheduler Rules & Boundary Thresholds
// =========================================================================
test("shouldScheduleDanceParty enforces 120s, 10-technique, progressive phase cadence, and no-consecutive rules", () => {
  const h = createHarness();
  const fn = h.syncApi.shouldScheduleDanceParty;

  const base = {
    mode: "random",
    quickDemoMode: false,
    currentIntervalType: "groove",
    activeElapsedSec: 120,
    completedCount: 10,
    totalGrooves: 10,
    totalWildcardsShown: 0,
    phase2WildcardsShown: 0,
    groovesCompletedSinceLastWildcard: 10,
    phase3TargetGap: 2,
  };

  // Never before 120s (2:00)
  assert.equal(fn({ ...base, activeElapsedSec: 0 }), false);
  assert.equal(fn({ ...base, activeElapsedSec: 119 }), false);
  // Exactly at 120s threshold -> eligible!
  assert.equal(fn({ ...base, activeElapsedSec: 120 }), true);

  // Never with fewer than 10 completed techniques
  assert.equal(fn({ ...base, completedCount: 9, activeElapsedSec: 120 }), false);
  assert.equal(fn({ ...base, completedCount: 9, activeElapsedSec: 200 }), false);
  assert.equal(fn({ ...base, completedCount: 9, activeElapsedSec: 280 }), false);

  // Never in solo or Quick Demo
  assert.equal(fn({ ...base, mode: "solo" }), false);
  assert.equal(fn({ ...base, quickDemoMode: true }), false);

  // Never consecutive Dance Party
  assert.equal(fn({ ...base, currentIntervalType: "dance-party", activeElapsedSec: 120 }), false);
  assert.equal(fn({ ...base, currentIntervalType: "dance-party", activeElapsedSec: 285 }), false);

  // Phase 2 (120-179s / 2:00-3:00): first eligible triggers immediately, then every 3 completed foundational intervals
  assert.equal(fn({ ...base, activeElapsedSec: 125, totalWildcardsShown: 0 }), true);
  assert.equal(fn({ ...base, activeElapsedSec: 155, totalWildcardsShown: 1, groovesCompletedSinceLastWildcard: 2 }), false);
  assert.equal(fn({ ...base, activeElapsedSec: 165, totalWildcardsShown: 1, groovesCompletedSinceLastWildcard: 3 }), true);

  // Eligibility first achieved after 180s -> triggers immediately at next transition
  assert.equal(fn({ ...base, activeElapsedSec: 190, totalWildcardsShown: 0, groovesCompletedSinceLastWildcard: 1 }), true);

  // Phase 3 (180-269s / 3:00-4:30): respects randomized 2 or 3 interval gap
  assert.equal(fn({ ...base, activeElapsedSec: 200, totalWildcardsShown: 1, groovesCompletedSinceLastWildcard: 1, phase3TargetGap: 2 }), false);
  assert.equal(fn({ ...base, activeElapsedSec: 200, totalWildcardsShown: 1, groovesCompletedSinceLastWildcard: 2, phase3TargetGap: 2 }), true);
  assert.equal(fn({ ...base, activeElapsedSec: 200, totalWildcardsShown: 1, groovesCompletedSinceLastWildcard: 2, phase3TargetGap: 3 }), false);
  assert.equal(fn({ ...base, activeElapsedSec: 200, totalWildcardsShown: 1, groovesCompletedSinceLastWildcard: 3, phase3TargetGap: 3 }), true);

  // Phase 4 (270-299s / 4:30-5:00): triggers after 1 completed foundational interval
  assert.equal(fn({ ...base, activeElapsedSec: 270, totalWildcardsShown: 3, groovesCompletedSinceLastWildcard: 0, phase3TargetGap: 3 }), false);
  assert.equal(fn({ ...base, activeElapsedSec: 270, totalWildcardsShown: 3, groovesCompletedSinceLastWildcard: 1, phase3TargetGap: 3 }), true);

  // Never at or after 300s (do not extend 5-minute session)
  assert.equal(fn({ ...base, activeElapsedSec: 300, totalWildcardsShown: 3, groovesCompletedSinceLastWildcard: 1 }), false);
});

// =========================================================================
// 2. Full 5-Minute 100 BPM 2x8 Session: Intro Sequence, Progression, Challenges, Star
// =========================================================================
test("Full 5-minute 100 BPM 2x8 session follows fixed 10-move intro, progressive Dance Party phases, rotates challenges, and awards 1 star", async () => {
  const EXPECTED_INTRO = [
    "bounce", "rock", "hop", "slide", "shift",
    "shake", "twist", "tick", "roll", "wave",
  ];
  const h = createHarness();
  h.setRng(createSeededRng(42));
  h.el("startRandomDpaBtn").click();
  await h.flushMicrotasks();

  const intervals = simulateBeatOnlySession(h, { durationSec: 300, bpm: 100 });
  const wildcards = intervals.filter((iv) => iv.type === "dance-party");

  assert.deepEqual(
    intervals.slice(0, 10).map((iv) => iv.id),
    EXPECTED_INTRO,
    "First 10 intervals must follow the exact fixed introductory sequence"
  );
  assert.ok(wildcards.length >= 4, `Expected multiple progressive Dance Party wildcards in 5-min session, got ${wildcards.length}`);

  // No Dance Party before 120s (2:00)
  for (const wc of wildcards) {
    assert.ok(wc.startElapsedSec >= 120, `Dance Party appeared too early at ${wc.startElapsedSec}s`);
  }

  // Phase 2 (120-179s / 2:00-3:00): at least 1 wildcard; any subsequent Phase 2 wildcard is spaced by 3 foundational moves
  const phase2Wildcards = wildcards.filter((wc) => wc.startElapsedSec >= 120 && wc.startElapsedSec < 180);
  assert.ok(phase2Wildcards.length >= 1, "Phase 2 (2:00-3:00) must introduce Dance Party at 100 BPM 2x8");

  // No consecutive Dance Parties, and no consecutive duplicate foundational grooves even across a Dance Party
  let lastFoundationalId = null;
  for (let i = 0; i < intervals.length; i++) {
    if (i > 0) {
      assert.notEqual(
        intervals[i].type === "dance-party" && intervals[i - 1].type === "dance-party",
        true,
        "Dance Party must never appear consecutively"
      );
    }
    if (intervals[i].type === "groove") {
      if (lastFoundationalId !== null) {
        assert.notEqual(intervals[i].id, lastFoundationalId, "Foundational grooves must never repeat consecutively across a wildcard");
      }
      lastFoundationalId = intervals[i].id;
    }
  }

  // Verify Phase 2 gap is 3, Phase 3 gaps are 2 or 3 foundational intervals, and Phase 4 gap is 1
  for (let i = 1; i < wildcards.length; i++) {
    const prevIdx = intervals.indexOf(wildcards[i - 1]);
    const currIdx = intervals.indexOf(wildcards[i]);
    const groovesBetween = intervals.slice(prevIdx + 1, currIdx).filter((iv) => iv.type === "groove").length;
    if (wildcards[i].startElapsedSec < 180) {
      assert.equal(groovesBetween, 3, `Phase 2 gap must be 3 grooves, got ${groovesBetween}`);
    } else if (wildcards[i].startElapsedSec < 270) {
      assert.ok(groovesBetween === 2 || groovesBetween === 3, `Phase 3 gap must be 2 or 3 grooves, got ${groovesBetween}`);
    } else {
      assert.ok(groovesBetween >= 1, `Phase 4 gap must be at least 1 groove, got ${groovesBetween}`);
    }
  }

  // Rotating challenges: first 4 wildcards (or all wildcards if <= 4) must not repeat
  const firstBatch = wildcards.slice(0, Math.min(4, wildcards.length)).map((w) => w.challengeId);
  assert.equal(new Set(firstBatch).size, firstBatch.length, "Challenges must not repeat until all 4 are used");

  // Session finishes at 00:00 and awards exactly 1 Classroom Star
  assert.equal(h.el("totalTimerDisplay").textContent, "00:00");
  assert.equal(h.el("starCount").textContent, "1");
});

// =========================================================================
// 3. Slower Configuration: 10-Technique Requirement Takes Priority Over 150s
// =========================================================================
test("Slower configuration (80 BPM, 3x8) delays first Dance Party until all 10 foundational techniques complete after 180s", async () => {
  const h = createHarness();
  h.setRng(createSeededRng(7));
  h.el("startRandomDpaBtn").click();
  await h.flushMicrotasks();

  // Switch to 3x8 counts and lower BPM to 80 (24 beats * 0.75s = 18.0s per move -> 10 moves = 180s)
  h.el("interval3x8Btn").click();
  for (let i = 0; i < 4; i++) h.el("bpmDownBtn").click(); // 100 -> 80 BPM
  assert.equal(h.getState().currentBpm, 80);

  const intervals = simulateBeatOnlySession(h, { durationSec: 300, bpm: 80 });
  const firstWildcardIdx = intervals.findIndex((iv) => iv.type === "dance-party");
  assert.ok(firstWildcardIdx >= 10, `First wildcard must wait until at least 10 foundational moves complete, got index ${firstWildcardIdx}`);

  const beforeWildcardGrooves = new Set(intervals.slice(0, firstWildcardIdx).map((iv) => iv.id));
  assert.equal(beforeWildcardGrooves.size, 10, "All 10 unique foundational grooves must complete before first wildcard");
  assert.ok(intervals[firstWildcardIdx].startElapsedSec >= 180, "At 80 BPM 3x8, first wildcard occurs at/after 180s");
});

// =========================================================================
// 4. Manual Skipping Never Grants 10-Technique Completion or Consecutive Wildcard
// =========================================================================
test("Manual Switch Move Now does not count toward 10-technique completion and skipping Dance Party resumes foundational sequence", async () => {
  const h = createHarness();
  h.setRng(createSeededRng(99));
  h.el("startRandomDpaBtn").click();
  await h.flushMicrotasks();

  // Rapidly skip 12 moves manually — none should count as completed
  for (let i = 0; i < 12; i++) {
    h.el("nextMoveBtn").click();
  }
  assert.equal(h.getState().completedGrooveIds.length, 0, "Manual skips must not count as completed techniques");

  // Advance timer past 150s while still having 0 completed techniques -> UP NEXT must NOT show Dance Party
  for (let s = 0; s < 155; s++) h.stepSecondTimer();
  assert.equal(h.getState().nextIntervalType, "groove");
  assert.ok(!h.el("upNextText").textContent.includes("DANCE PARTY"), "Preview must not show Dance Party before 10 techniques complete");

  // Fresh session: run naturally into first Dance Party, then manually skip Dance Party
  const h2 = createHarness();
  h2.setRng(createSeededRng(99));
  h2.el("startRandomDpaBtn").click();
  await h2.flushMicrotasks();

  const secPerBeat = 0.6;
  let secAccum = 0;
  let enteredDanceParty = false;
  for (let beat = 0; beat < 320; beat++) {
    h2.setAudioNow(10.025 + (beat + 0.05) * secPerBeat);
    h2.stepSchedulerIntervals();
    h2.stepRaf();
    if (h2.getState().isDancePartyActive) {
      enteredDanceParty = true;
      break;
    }
    secAccum += secPerBeat;
    while (secAccum >= 1.0 - 1e-9) {
      secAccum -= 1.0;
      h2.stepSecondTimer();
    }
  }
  assert.equal(enteredDanceParty, true, "Should enter Dance Party after 150s and 10 completed techniques");

  const queuedGrooveId = h2.getState().nextGrooveId;
  const bagLenBeforeSkip = h2.getState().shuffleBagLength;
  assert.ok(h2.el("upNextText").textContent.includes(queuedGrooveId.toUpperCase().slice(0, 4)) || h2.getState().nextIntervalType === "groove");

  // Teacher skips Dance Party -> transitions to the queued foundational groove, never another Dance Party
  h2.el("nextMoveBtn").click();
  assert.equal(h2.getState().isDancePartyActive, false, "Skipping Dance Party must transition to a foundational technique");
  assert.equal(h2.getState().currentGrooveId, queuedGrooveId, "Must resume the queued foundational groove");
  assert.equal(h2.getState().nextIntervalType, "groove", "Must not immediately schedule another Dance Party");
  assert.ok(h2.getState().shuffleBagLength <= bagLenBeforeSkip, "Shuffle bag advances cleanly after resuming");
});

// =========================================================================
// 5. Pause/Resume, Audio Mode Switching, Interval Duration Changes, & Reset
// =========================================================================
test("Pause preserves timer/challenge, audio switching preserves progression, and close/restart resets completely", async () => {
  const h = createHarness();
  h.setRng(createSeededRng(123));
  h.el("startRandomDpaBtn").click();
  await h.flushMicrotasks();

  // Advance to first Dance Party
  const secPerBeat = 0.6;
  let secAccum = 0;
  let beat = 0;
  while (beat < 320 && !h.getState().isDancePartyActive) {
    h.setAudioNow(10.025 + (beat + 0.05) * secPerBeat);
    h.stepSchedulerIntervals();
    h.stepRaf();
    secAccum += secPerBeat;
    while (secAccum >= 1.0 - 1e-9) {
      secAccum -= 1.0;
      h.stepSecondTimer();
    }
    beat++;
  }
  assert.equal(h.getState().isDancePartyActive, true);
  const challengeBeforePause = h.getState().activeDancePartyChallenge;
  const elapsedBeforePause = h.getState().activeElapsedSec;
  const completedBeforeSwitch = h.getState().completedGrooveIds.length;

  // Pause -> stepping timers does NOT advance elapsed time; challenge preserved
  h.el("playPauseBtn").click();
  assert.equal(h.getState().isPlaying, false);
  h.advancePerfNow(30000);
  h.stepSecondTimer();
  assert.equal(h.getState().activeElapsedSec, elapsedBeforePause, "Pausing must not advance active eligibility timer");
  assert.deepEqual(h.getState().activeDancePartyChallenge, challengeBeforePause, "Pausing must preserve active challenge");

  // Resume -> still in Dance Party with same challenge
  h.el("playPauseBtn").click();
  await h.flushMicrotasks();
  assert.equal(h.getState().isPlaying, true);
  assert.equal(h.getState().isDancePartyActive, true);
  assert.deepEqual(h.getState().activeDancePartyChallenge, challengeBeforePause);

  // Switch audio modes (Beat -> Songs -> Own -> Beat) -> must NOT reset progression or challenge
  h.audioModeBtns.find((b) => b.getAttribute("data-audio-mode") === "songs").click();
  await h.flushMicrotasks();
  assert.equal(h.getState().completedGrooveIds.length, completedBeforeSwitch);
  assert.equal(h.getState().isDancePartyActive, true);

  const beforeLoop = h.getState();
  h.audio.currentTime = h.syncApi.getCurrentSong().durationSec;
  h.audio.emit("ended");
  h.audio.emit("seeked");
  await h.flushMicrotasks();
  const loop = h.getState();
  assert.equal(h.audio.currentTime, 0);
  assert.equal(loop.hasActiveBeat, false);
  assert.deepEqual(loop.activeDancePartyChallenge, beforeLoop.activeDancePartyChallenge);
  assert.deepEqual(loop.completedGrooveIds, beforeLoop.completedGrooveIds);
  assert.equal(loop.dancePartyCount, beforeLoop.dancePartyCount);
  assert.equal(loop.groovesCompletedSinceLastWildcard, beforeLoop.groovesCompletedSinceLastWildcard);
  assert.equal(loop.phase3TargetGap, beforeLoop.phase3TargetGap);
  assert.equal(loop.nextGrooveId, beforeLoop.nextGrooveId);
  assert.equal(loop.totalSecondsLeft, beforeLoop.totalSecondsLeft);

  h.audioModeBtns.find((b) => b.getAttribute("data-audio-mode") === "own").click();
  await h.flushMicrotasks();
  assert.equal(h.getState().completedGrooveIds.length, completedBeforeSwitch);
  assert.equal(h.getState().isDancePartyActive, true);

  // Interval duration change (2x8 -> 3x8) preserves active Dance Party and updates mode label
  h.el("interval3x8Btn").click();
  assert.equal(h.getState().isDancePartyActive, true);
  assert.ok(h.el("playerModeLabel").textContent.includes("3×8"));

  // Close player -> resets progression completely
  h.el("closeModalBtn").click();
  assert.equal(h.getState().isDancePartyActive, false);
  assert.equal(h.getState().completedGrooveIds.length, 0);
  assert.equal(h.getState().dancePartyCount, 0);
  assert.equal(h.el("playerStage").classList.contains("is-dance-party"), false);

  // Reopen -> clean fresh session starting with Bounce
  h.el("startRandomDpaBtn").click();
  await h.flushMicrotasks();
  assert.equal(h.getState().currentGrooveId, "bounce");
  assert.equal(h.getState().completedGrooveIds.length, 0);
  assert.equal(h.getState().dancePartyCount, 0);
});

// =========================================================================
// 6. Never Appears in Solo Practice or 30s Quick Demo
// =========================================================================
test("Dance Party never appears in solo practice or 30-second Quick Demo", async () => {
  // Solo practice
  const hSolo = createHarness();
  const soloBtn = { getAttribute: (k) => (k === "data-solo-idx" ? "2" : null) };
  hSolo.el("groovesGrid").dispatch("click", { target: { closest: () => soloBtn } });
  await hSolo.flushMicrotasks();
  for (let s = 0; s < 115; s++) hSolo.stepSecondTimer();
  assert.equal(hSolo.getState().isDancePartyActive, false);
  assert.equal(hSolo.getState().nextIntervalType, "groove");

  // 30-second Quick Demo
  const hQuick = createHarness();
  hQuick.el("startRandomDpaBtn").click();
  await hQuick.flushMicrotasks();
  hQuick.el("quickDemoBtn").click();
  const intervals = simulateBeatOnlySession(hQuick, { durationSec: 30, bpm: 100 });
  assert.equal(intervals.some((iv) => iv.type === "dance-party"), false, "Quick Demo must never trigger Dance Party");
});

// =========================================================================
// 7. Accurate UP NEXT Preview & Zero Nonexistent Wildcard Media Preload
// =========================================================================
test("UP NEXT accurately previews DANCE PARTY! only when eligible at transition, and never preloads nonexistent wildcard media", async () => {
  const h = createHarness();
  h.setRng(createSeededRng(42));
  h.el("startRandomDpaBtn").click();
  await h.flushMicrotasks();

  const secPerBeat = 0.6;
  let secAccum = 0;
  let sawUpNextDanceParty = false;

  for (let beat = 0; beat < 270; beat++) {
    h.setAudioNow(10.025 + (beat + 0.05) * secPerBeat);
    h.stepSchedulerIntervals();
    h.stepRaf();

    const st = h.getState();
    const upNext = h.el("upNextText").textContent;
    if (st.activeElapsedSec < 110) {
      assert.ok(!upNext.includes("DANCE PARTY"), `UP NEXT must not show Dance Party early at ${st.activeElapsedSec}s`);
    }
    if (upNext.includes("DANCE PARTY")) {
      sawUpNextDanceParty = true;
      assert.equal(st.nextIntervalType, "dance-party");
    }
    if (st.isDancePartyActive) {
      // While Dance Party is active, UP NEXT must show the next foundational groove, NOT Dance Party
      assert.ok(!upNext.includes("DANCE PARTY"), "During Dance Party, UP NEXT must show next foundational groove");
      assert.equal(h.el("playerMoveNumber").textContent, "WILD CARD · CREATIVE MOVEMENT");
      assert.equal(h.el("playerMoveTitle").textContent, "DANCE PARTY!");
      assert.ok(h.el("stageDancerWrap").innerHTML.includes("dance-party-stage"));
      break;
    }

    secAccum += secPerBeat;
    while (secAccum >= 1.0 - 1e-9) {
      secAccum -= 1.0;
      h.stepSecondTimer();
    }
  }

  assert.equal(sawUpNextDanceParty, true, "UP NEXT must display DANCE PARTY! right before the wildcard transition");
  // Verify no video element was ever created with a nonexistent dance-party src
  for (const v of h.createdVideos) {
    assert.ok(!String(v.src || "").includes("dance-party"), "Must never attempt to preload nonexistent wildcard video");
  }
});

// =========================================================================
// 8. Dance Party Video Shuffle Bag, Silent Setup & Bounded UP NEXT Preload
// =========================================================================
test("Dance Party randomizes all 4 transparent videos via shuffle bag without consecutive repeats, sets muted before src, and preloads only the selected UP NEXT video", async () => {
  const h = createHarness();
  h.setRng(createSeededRng(77));
  h.syncApi.setDancePartyVideoRng(createSeededRng(2026));

  // Start a standard 5-minute random DPA session
  h.el("startRandomDpaBtn").click();
  await h.flushMicrotasks();

  const DP_SRCS = [
    "1-GroupDance.webm",
    "2-GroupDance.webm",
    "3-GroupDance.webm",
    "4-GroupDance.webm",
  ];
  const OLD_DP_SRCS = ["GroupDance1.mp4", "GroupDance2.mp4", "Dance3.mp4"];
  const isDpSrc = (s) => DP_SRCS.includes(String(s || ""));

  // Initially, NO Dance Party video should be created or preloaded
  assert.equal(
    h.createdVideos.some((v) => isDpSrc(v.src) || OLD_DP_SRCS.includes(String(v.src || ""))),
    false,
    "Must not preload any Dance Party video at session start"
  );

  // Run full 5-minute session at 120 BPM (2x8 = 8s per move) so we hit 5+ Dance Party intervals (testing bag refill)
  h.el("bpmUpBtn").click(); // 105
  h.el("bpmUpBtn").click(); // 110
  h.el("bpmUpBtn").click(); // 115
  h.el("bpmUpBtn").click(); // 120

  const secPerBeat = 60 / 120;
  let secAccum = 0;
  const seenWildcardVideos = [];
  let prevType = "groove";
  let preloadedBeforeFirst = null;
  let queuedSnapshotsBeforeFirst = new Set();

  for (let beat = 0; beat < 620; beat++) {
    h.setAudioNow(10.025 + (beat + 0.05) * secPerBeat);
    h.stepSchedulerIntervals();
    h.stepRaf();

    // Simulate browser video decoding completing for mounted stage videos
    for (const v of h.createdVideos) {
      if (v.src && v.readyState < 2) {
        v.readyState = 4;
        v.dispatch("loadeddata");
      }
    }

    const st = h.getState();
    const dpVideosCreated = h.createdVideos.filter((v) => isDpSrc(v.src));

    assert.equal(
      h.createdVideos.some((v) => OLD_DP_SRCS.includes(String(v.src || ""))),
      false,
      "Must never reference legacy Dance Party MP4s"
    );

    if (st.activeElapsedSec < 110) {
      assert.equal(dpVideosCreated.length, 0, `No Dance Party video should be created before eligibility (${st.activeElapsedSec}s)`);
    }

    if (st.nextIntervalType === "dance-party" && !st.isDancePartyActive && seenWildcardVideos.length === 0) {
      queuedSnapshotsBeforeFirst.add(st.nextDancePartyVideo);
      if (dpVideosCreated.length > 0 && !preloadedBeforeFirst) {
        preloadedBeforeFirst = dpVideosCreated[0].src;
      }
      assert.ok(
        new Set(dpVideosCreated.map((v) => v.src)).size <= 1,
        "Must not preload multiple Dance Party videos simultaneously"
      );
    }

    if (st.isDancePartyActive && prevType !== "dance-party") {
      seenWildcardVideos.push(st.activeDancePartyVideo);
    } else if (st.isDancePartyActive) {
      assert.equal(
        st.activeDancePartyVideo,
        seenWildcardVideos[seenWildcardVideos.length - 1],
        "Selected Dance Party video must remain stable throughout its interval"
      );
    }

    prevType = st.currentIntervalType;

    secAccum += secPerBeat;
    while (secAccum >= 1.0 - 1e-9) {
      secAccum -= 1.0;
      h.stepSecondTimer();
    }
    if (h.getState().totalSecondsLeft === 0) break;
  }

  assert.equal(queuedSnapshotsBeforeFirst.size, 1, "UP NEXT refreshes must not consume or change the queued Dance Party video");
  assert.ok(preloadedBeforeFirst, "Upcoming Dance Party video should be preloaded once UP NEXT identifies wildcard");
  assert.equal(
    seenWildcardVideos[0],
    preloadedBeforeFirst,
    "The Dance Party video that actually plays must match the video preloaded on UP NEXT"
  );
  assert.ok(seenWildcardVideos.length >= 4, `Expected at least 4 Dance Party intervals at 120 BPM, got ${seenWildcardVideos.length}`);

  // First 4 intervals must play all 4 unique videos before repeating any
  assert.equal(
    new Set(seenWildcardVideos.slice(0, 4)).size,
    4,
    `All 4 Dance Party videos must play before any repeats, got ${seenWildcardVideos.slice(0, 4)}`
  );
  for (const src of seenWildcardVideos) {
    assert.ok(DP_SRCS.includes(src), `Unexpected Dance Party video src: ${src}`);
  }
  // Never repeat consecutively, including across shuffle bag refills
  for (let i = 1; i < seenWildcardVideos.length; i++) {
    assert.notEqual(
      seenWildcardVideos[i],
      seenWildcardVideos[i - 1],
      `Must never repeat Dance Party video consecutively at index ${i}: ${seenWildcardVideos}`
    );
  }

  // Every created Dance Party video element must have strict silent + inline + loop configuration
  const allDpVideos = h.createdVideos.filter((v) => isDpSrc(v.src));
  assert.ok(allDpVideos.length >= 4);
  for (const v of allDpVideos) {
    assert.equal(v.muted, true, `${v.src} must be muted`);
    assert.equal(v.defaultMuted, true, `${v.src} must have defaultMuted = true`);
    assert.equal(v.volume, 0, `${v.src} must have volume = 0`);
    assert.equal(v.loop, true, `${v.src} must loop`);
    assert.equal(v.playsInline, true, `${v.src} must be playsInline`);
    assert.equal(v.controls, false, `${v.src} must not show controls`);
  }
});

// =========================================================================
// 9. Mid-Session BPM & 2x8/3x8 Changes + Restart Reset Introductory Sequence
// =========================================================================
test("BPM changes, 2x8/3x8 switches, and session restart preserve and reset the 10-technique introductory sequence", async () => {
  const EXPECTED_INTRO = [
    "bounce", "rock", "hop", "slide", "shift",
    "shake", "twist", "tick", "roll", "wave",
  ];
  const h = createHarness();
  h.setRng(createSeededRng(101));
  h.el("startRandomDpaBtn").click();
  await h.flushMicrotasks();

  const seenGrooves = [h.getState().currentGrooveId];
  let lastId = seenGrooves[0];
  let bpm = 100;
  let audioSec = 10.025;
  let secAccum = 0;

  for (let beat = 0; beat < 420; beat++) {
    // Mid-session tempo and interval toggles during the introductory sequence
    if (beat === 40) {
      h.el("bpmUpBtn").click(); // 105
      h.el("bpmUpBtn").click(); // 110
      bpm = 110;
    }
    if (beat === 90) {
      h.el("interval3x8Btn").click(); // switch to 3x8 mid-intro
    }
    if (beat === 150) {
      h.el("interval2x8Btn").click(); // switch back to 2x8
    }

    const secPerBeat = 60 / bpm;
    audioSec += secPerBeat;
    h.setAudioNow(audioSec);
    h.stepSchedulerIntervals();
    h.stepRaf();

    const st = h.getState();
    if (st.currentIntervalType === "groove" && st.currentGrooveId !== lastId) {
      seenGrooves.push(st.currentGrooveId);
      lastId = st.currentGrooveId;
    }
    if (seenGrooves.length >= 12) break;

    secAccum += secPerBeat;
    while (secAccum >= 1.0 - 1e-9) {
      secAccum -= 1.0;
      h.stepSecondTimer();
    }
  }

  assert.deepEqual(
    seenGrooves.slice(0, 10),
    EXPECTED_INTRO,
    "Mid-session BPM and 2x8/3x8 changes must preserve the exact 10-technique intro sequence"
  );
  assert.notEqual(seenGrooves[10], "wave", "First randomized move after Wave must never immediately repeat Wave");

  // Close and reopen -> introductory sequence must reset cleanly back to Bounce -> Rock -> Hop
  h.el("closeModalBtn").click();
  h.el("startRandomDpaBtn").click();
  await h.flushMicrotasks();
  assert.equal(h.getState().currentGrooveId, "bounce");
  assert.equal(h.getState().nextGrooveId, "rock");
  h.el("nextMoveBtn").click();
  assert.equal(h.getState().currentGrooveId, "rock");
  assert.equal(h.getState().nextGrooveId, "hop");
});
