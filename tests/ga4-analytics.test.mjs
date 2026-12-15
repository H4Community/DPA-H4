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

const CHROME_CANDIDATES = [
  process.env.H4_CHROME_BIN,
  "/usr/bin/chromium",
  "/usr/bin/google-chrome",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe"
];

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml"
};

function findChromeBinary() {
  for (const p of CHROME_CANDIDATES) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

function startTestServer() {
  const gtagRequests = [];
  const formSubmissions = [];
  let gtagMode = "ok"; // ok | block
  let formMode = "ok"; // ok | fail-500
  let leadCounter = 0;

  const server = http.createServer((req, res) => {
    const parsedUrl = new URL(req.url || "/", "http://127.0.0.1");
    const urlPath = decodeURIComponent(parsedUrl.pathname);

    if (urlPath === "/__mock_gtag.js") {
      gtagRequests.push({ url: req.url, id: parsedUrl.searchParams.get("id") });
      if (gtagMode === "block") {
        req.socket.destroy();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
      res.end("window.__mockGtagLoaded = (window.__mockGtagLoaded || 0) + 1;");
      return;
    }

    if (req.method === "POST" && urlPath === "/__mock_teacher_submit") {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        const parsed = JSON.parse(body || "{}");
        formSubmissions.push({ mode: formMode, payload: parsed });
        if (formMode === "fail-500") {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "Temporary failure" }));
          return;
        }
        leadCounter += 1;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          ok: true,
          saved: true,
          leadId: `MOCK-LEAD-${leadCounter}`,
          emailStatus: "Sent"
        }));
      });
      return;
    }

    const rel = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "");
    const abs = path.resolve(REPO_ROOT, rel);
    if (!abs.startsWith(REPO_ROOT) || !fs.existsSync(abs) || fs.statSync(abs).isDirectory()) {
      res.writeHead(404);
      res.end("Not Found");
      return;
    }
    const ext = path.extname(abs).toLowerCase();
    res.writeHead(200, { "Content-Type": MIME_TYPES[ext] || "application/octet-stream" });
    fs.createReadStream(abs).pipe(res);
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${port}`,
        gtagRequests,
        formSubmissions,
        setGtagMode(m) { gtagMode = m; },
        setFormMode(m) { formMode = m; },
        clearRequests() {
          gtagRequests.length = 0;
          formSubmissions.length = 0;
        }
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
    } catch (_) {
      // retry
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error("Timed out waiting for Chrome DevTools endpoint");
}

function createCdpClient(wsUrl) {
  let id = 0;
  const pending = new Map();
  const listeners = new Map();
  const ws = new WebSocket(wsUrl);

  const ready = new Promise((resolve, reject) => {
    ws.addEventListener("open", () => resolve());
    ws.addEventListener("error", (err) => reject(err));
  });

  ws.addEventListener("message", (event) => {
    const msg = JSON.parse(String(event.data));
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else resolve(msg.result);
    } else if (msg.method && listeners.has(msg.method)) {
      for (const fn of listeners.get(msg.method)) fn(msg.params);
    }
  });

  return {
    ready,
    send(method, params = {}) {
      const callId = ++id;
      return new Promise((resolve, reject) => {
        pending.set(callId, { resolve, reject });
        ws.send(JSON.stringify({ id: callId, method, params }));
      });
    },
    on(method, fn) {
      if (!listeners.has(method)) listeners.set(method, []);
      listeners.get(method).push(fn);
    },
    async evaluate(expression) {
      const res = await this.send("Runtime.evaluate", {
        expression,
        awaitPromise: true,
        returnByValue: true
      });
      if (res.exceptionDetails) {
        throw new Error(res.exceptionDetails.text || JSON.stringify(res.exceptionDetails));
      }
      return res.result?.value;
    },
    close() {
      try { ws.close(); } catch (_) {}
    }
  };
}

async function launchBrowser() {
  const chromeBin = findChromeBinary();
  assert.ok(chromeBin, "Chrome/Edge binary not found for browser verification");
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "h4-ga4-chrome-"));
  const port = 9400 + Math.floor(Math.random() * 400);
  const proc = spawn(chromeBin, [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${userDataDir}`,
    "--headless=new",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-gpu",
    "--autoplay-policy=no-user-gesture-required",
    "about:blank"
  ], { stdio: "ignore" });

  const wsUrl = await waitForDevToolsJson(port);
  const cdp = createCdpClient(wsUrl);
  await cdp.ready;
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 1280,
    height: 800,
    deviceScaleFactor: 1,
    mobile: false
  });

  const pageErrors = [];
  cdp.on("Runtime.exceptionThrown", (params) => {
    pageErrors.push(
      params.exceptionDetails?.exception?.description ||
      params.exceptionDetails?.text ||
      "Runtime exception"
    );
  });

  return {
    cdp,
    pageErrors,
    async navigate(url, initScript = "") {
      if (initScript) {
        await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: initScript });
      }
      const loaded = new Promise((resolve) => {
        cdp.on("Page.loadEventFired", resolve);
      });
      await cdp.send("Page.navigate", { url });
      await loaded;
      await new Promise((r) => setTimeout(r, 200));
    },
    async close() {
      cdp.close();
      try { proc.kill(); } catch (_) {}
      await new Promise((r) => setTimeout(r, 200));
      try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch (_) {}
    }
  };
}

test("Static audit: single GA4 measurement ID, no GTM/Clarity, no static gtag script in HTML", () => {
  const indexHtml = fs.readFileSync(path.join(REPO_ROOT, "index.html"), "utf8");
  const analyticsJs = fs.readFileSync(path.join(REPO_ROOT, "analytics.js"), "utf8");
  const formJs = fs.readFileSync(path.join(REPO_ROOT, "teacher-interest-form.js"), "utf8");

  assert.equal(/googletagmanager\.com\/gtag\/js/i.test(indexHtml), false, "index.html must not statically load gtag.js");
  assert.equal(/GTM-[A-Z0-9]+/i.test(indexHtml + analyticsJs + formJs), false, "Must not include GTM");
  assert.equal(/clarity\.ms/i.test(indexHtml + analyticsJs + formJs), false, "Must not include Clarity");
  assert.equal(/G-F8LBXXL2ER/.test(analyticsJs), true, "analytics.js must define G-F8LBXXL2ER");
  assert.equal(/G-[A-Z0-9]{6,}/.test(indexHtml), false, "index.html must not duplicate GA4 ID");
});

test("Local development and automated browser environments disable analytics by default", async () => {
  const srv = await startTestServer();
  const browser = await launchBrowser();
  try {
    await browser.navigate(`${srv.baseUrl}/?utm_source=dev_test`);
    const result = await browser.cdp.evaluate(`(() => {
      const state = window.H4Analytics.getState();
      const notice = document.getElementById("analyticsNotice");
      const settingsBtn = document.getElementById("analyticsSettingsBtn");
      const gtagScripts = document.querySelectorAll('script[data-h4-gtag="true"], script[src*="gtag"]').length;
      const trackResult = window.H4Analytics.trackDpaStarted();
      return {
        enabled: state.enabled,
        noticeHidden: notice.hidden,
        settingsHidden: settingsBtn.hidden,
        gtagScripts,
        hasGtag: typeof window.gtag === "function",
        hasDataLayer: Array.isArray(window.dataLayer),
        trackResult
      };
    })()`);

    assert.equal(result.enabled, false);
    assert.equal(result.noticeHidden, true);
    assert.equal(result.settingsHidden, true);
    assert.equal(result.gtagScripts, 0);
    assert.equal(result.hasGtag, false);
    assert.equal(result.hasDataLayer, false);
    assert.equal(result.trackResult, false);
    assert.equal(srv.gtagRequests.length, 0);
    assert.deepEqual(browser.pageErrors, []);

    // Verify dev-only low-bandwidth flag works on localhost and restores cleanly without a public footer button
    await browser.navigate(`${srv.baseUrl}/?devLowBandwidth=1`);
    const devLowBandwidth = await browser.cdp.evaluate(`(() => {
      const hasPublicBtn = Boolean(document.getElementById("toggleOfflineBtn"));
      const enabledByFlag = document.body.classList.contains("offline-mode") && window.__h4DpaSync.isOfflineMode();
      document.getElementById("exitOfflineBtn").click();
      const restored = !document.body.classList.contains("offline-mode") && !window.__h4DpaSync.isOfflineMode();
      return { hasPublicBtn, enabledByFlag, restored };
    })()`);
    assert.equal(devLowBandwidth.hasPublicBtn, false);
    assert.equal(devLowBandwidth.enabledByFlag, true);
    assert.equal(devLowBandwidth.restored, true);
    assert.deepEqual(browser.pageErrors, []);
  } finally {
    await browser.close();
    srv.server.close();
  }
});

test("Full GA4 E2E: Consent Mode v2, UTM preservation, 4 custom events, exclusions, deduplication, zero PII, withdrawal", async () => {
  const srv = await startTestServer();
  const browser = await launchBrowser();
  try {
    const initScript = `(() => {
      if (!window.__perfPatched) {
        window.__perfPatched = true;
        window.__perfOffsetMs = 0;
        const origPerfNow = performance.now.bind(performance);
        performance.now = () => origPerfNow() + window.__perfOffsetMs;
      }
      window.H4_ANALYTICS_CONFIG = {
        forceEnable: true,
        gtagUrl: "${srv.baseUrl}/__mock_gtag.js"
      };
      window.H4_TEACHER_FORM_CONFIG = {
        endpoint: "${srv.baseUrl}/__mock_teacher_submit",
        timeoutMs: 5000
      };
    })();`;

    // 1. Land with UTM params + accidental PII query params
    await browser.navigate(
      `${srv.baseUrl}/?utm_source=ontario_teachers&utm_medium=email&utm_campaign=spring_dpa&email=teacher@school.ca&student=Alex`,
      initScript
    );

    // Verify BEFORE consent: notice is visible & compact, zero gtag script/requests, DPA works normally
    const beforeConsent = await browser.cdp.evaluate(`(() => {
      const notice = document.getElementById("analyticsNotice");
      const rect = notice.getBoundingClientRect();
      return {
        noticeHidden: notice.hidden,
        noticeHeightPct: (rect.height / window.innerHeight) * 100,
        gtagScripts: document.querySelectorAll('script[data-h4-gtag="true"]').length,
        hasGtag: typeof window.gtag === "function",
        hasDataLayer: Array.isArray(window.dataLayer),
        state: window.H4Analytics.getState()
      };
    })()`);

    assert.equal(beforeConsent.noticeHidden, false, "Notice should be visible before consent");
    assert.ok(beforeConsent.noticeHeightPct < 15, `Notice height (${beforeConsent.noticeHeightPct.toFixed(1)}%) must be under 15% of viewport`);
    assert.equal(beforeConsent.gtagScripts, 0, "No gtag script before consent");
    assert.equal(beforeConsent.hasGtag, false, "No gtag function before consent");
    assert.equal(beforeConsent.hasDataLayer, false, "No dataLayer before consent");
    assert.equal(srv.gtagRequests.length, 0, "Zero network requests to gtag before consent");

    // Start and close a DPA session BEFORE consent -> must work normally and fire nothing
    const preConsentPlay = await browser.cdp.evaluate(`(() => {
      document.getElementById("startRandomDpaBtn").click();
      const playing = window.__h4DpaSync.getState().isPlaying;
      document.getElementById("closeModalBtn").click();
      return { playing, gtagScripts: document.querySelectorAll('script[data-h4-gtag="true"]').length };
    })()`);
    assert.equal(preConsentPlay.playing, true, "DPA must work normally before consent");
    assert.equal(preConsentPlay.gtagScripts, 0, "Still zero gtag scripts before consent");
    assert.equal(srv.gtagRequests.length, 0);

    // 2. Accept consent -> verify Consent Mode v2 defaults/update order, single tag, UTM attribution, zero PII
    await browser.cdp.evaluate(`document.getElementById("analyticsAcceptBtn").click();`);
    await new Promise((r) => setTimeout(r, 250));

    const afterAccept = await browser.cdp.evaluate(`(() => {
      const calls = Array.from(window.dataLayer || []).map((args) => Array.from(args));
      return {
        stored: localStorage.getItem("h4_analytics_consent"),
        noticeHidden: document.getElementById("analyticsNotice").hidden,
        gtagScripts: document.querySelectorAll('script[data-h4-gtag="true"]').length,
        mockGtagLoaded: window.__mockGtagLoaded || 0,
        calls
      };
    })()`);

    assert.equal(afterAccept.stored, "granted");
    assert.equal(afterAccept.noticeHidden, true);
    assert.equal(afterAccept.gtagScripts, 1, "Exactly one gtag script tag");
    assert.equal(afterAccept.mockGtagLoaded, 1, "Mock gtag script executed once");
    assert.equal(srv.gtagRequests.length, 1);
    assert.equal(srv.gtagRequests[0].id, "G-F8LBXXL2ER");

    // Verify Consent Mode v2 sequence BEFORE config
    assert.deepEqual(afterAccept.calls[0], [
      "consent",
      "default",
      {
        analytics_storage: "denied",
        ad_storage: "denied",
        ad_user_data: "denied",
        ad_personalization: "denied"
      }
    ]);
    assert.deepEqual(afterAccept.calls[1], [
      "consent",
      "update",
      {
        analytics_storage: "granted",
        ad_storage: "denied",
        ad_user_data: "denied",
        ad_personalization: "denied"
      }
    ]);
    assert.equal(afterAccept.calls[2][0], "js");
    assert.equal(afterAccept.calls[3][0], "config");
    assert.equal(afterAccept.calls[3][1], "G-F8LBXXL2ER");
    assert.equal(afterAccept.calls[3][2].send_page_view, true);
    assert.match(
      afterAccept.calls[3][2].page_location,
      /utm_source=ontario_teachers&utm_medium=email&utm_campaign=spring_dpa/,
      "UTM parameters must survive the consent click"
    );
    assert.equal(
      /teacher@school\.ca|student=Alex/i.test(afterAccept.calls[3][2].page_location),
      false,
      "Non-UTM PII query params must be stripped from page_location"
    );

    // 3. Test dpa_started, exclusions (Pause/Resume, Switch Move, Song Change, Restart, Solo, Quick Demo), and dpa_completed
    const dpaEvents = await browser.cdp.evaluate(`(async () => {
      const getEvents = () => Array.from(window.dataLayer || [])
        .map((a) => Array.from(a))
        .filter((c) => c[0] === "event")
        .map((c) => ({ name: c[1], params: c[2] }));

      // Start standard 5-min DPA
      document.getElementById("startRandomDpaBtn").click();
      const afterStart = getEvents().length;

      // Pause & Resume
      document.getElementById("playPauseBtn").click();
      document.getElementById("playPauseBtn").click();
      // Switch Move Now
      document.getElementById("nextMoveBtn").click();
      // Change audio mode to songs and skip song
      document.querySelector('[data-audio-mode="songs"]').click();
      document.getElementById("nextSongBtn").click();
      // Back to Beat Only
      document.querySelector('[data-audio-mode="beat"]').click();
      // Restart DPA via confirmation dialog
      document.getElementById("restartSessionBtn").click();
      document.getElementById("restartConfirmBtn").click();
      await new Promise((r) => setTimeout(r, 100));
      const afterMidSessionActions = getEvents().length;

      // Fast-forward clock to complete the standard 5-minute session via real countdown
      window.__perfOffsetMs += 305000;
      await new Promise((r) => setTimeout(r, 1200));
      const afterComplete = getEvents();

      // Close modal, open Solo Practice -> must NOT fire dpa_started or dpa_completed
      document.getElementById("closeModalBtn").click();
      document.querySelector('[data-solo-idx="0"]').click();
      window.__perfOffsetMs += 130000;
      await new Promise((r) => setTimeout(r, 1200));
      const afterSolo = getEvents();

      // Close modal, open standard DPA, switch to 30s Quick Demo, let Quick Demo finish -> must NOT fire dpa_completed
      document.getElementById("closeModalBtn").click();
      document.getElementById("startRandomDpaBtn").click();
      document.getElementById("quickDemoBtn").click();
      window.__perfOffsetMs += 35000;
      await new Promise((r) => setTimeout(r, 1200));
      const afterQuickDemo = getEvents();
      document.getElementById("closeModalBtn").click();

      return { afterStart, afterMidSessionActions, afterComplete, afterSolo, afterQuickDemo };
    })()`);

    assert.equal(dpaEvents.afterStart, 1, "Standard 5-min DPA start fires 1 event");
    assert.equal(dpaEvents.afterMidSessionActions, 1, "Pause/Resume, Switch Move, Song Change, and Restart must NOT fire extra dpa_started");
    assert.deepEqual(
      dpaEvents.afterComplete.map((e) => e.name),
      ["dpa_started", "dpa_completed"],
      "Standard 5-min DPA completion fires dpa_completed once"
    );
    assert.deepEqual(
      dpaEvents.afterSolo.map((e) => e.name),
      ["dpa_started", "dpa_completed"],
      "Solo Practice must be excluded from dpa_started and dpa_completed"
    );
    assert.deepEqual(
      dpaEvents.afterQuickDemo.map((e) => e.name),
      ["dpa_started", "dpa_completed", "dpa_started"],
      "Quick Demo completion must NOT fire dpa_completed"
    );

    // 4. Test tutorial_requested and workshop_inquiry_submitted with mocked backend + failed request + zero PII
    srv.setFormMode("fail-500");
    await browser.cdp.evaluate(`(async () => {
      document.getElementById("requestTutorialExplainerCta").click();
      document.getElementById("teacherName").value = "Jordan PrivateName";
      document.getElementById("teacherEmail").value = "jordan.private@tdsb.on.ca";
      document.getElementById("signupRole").value = "Teacher";
      document.getElementById("workshopForm").requestSubmit();
      await new Promise((r) => setTimeout(r, 300));
    })()`);

    const afterFailedForm = await browser.cdp.evaluate(`
      Array.from(window.dataLayer || []).map((a) => Array.from(a)).filter((c) => c[0] === "event").map((c) => c[1])
    `);
    assert.equal(afterFailedForm.includes("tutorial_requested"), false, "Failed backend response must NOT fire tutorial_requested");

    srv.setFormMode("ok");
    await browser.cdp.evaluate(`(async () => {
      document.getElementById("workshopForm").requestSubmit();
      await new Promise((r) => setTimeout(r, 300));
      // Duplicate call with same leadId must be deduplicated
      window.H4Analytics.trackTutorialRequested("MOCK-LEAD-1");
    })()`);

    // Now submit a Workshop Inquiry
    await browser.cdp.evaluate(`(async () => {
      document.getElementById("formEditBtn").click();
      document.getElementById("choiceWorkshopBtn").click();
      document.getElementById("teacherName").value = "Taylor WorkshopLead";
      document.getElementById("teacherEmail").value = "taylor.secret@tdsb.on.ca";
      document.getElementById("signupRole").value = "Principal / Vice-Principal";
      window.__h4TeacherForm.selectBoardById("other");
      document.getElementById("schoolName").value = "Maple Secret Public School";
      document.getElementById("teacherPhone").value = "416-555-0199";
      document.getElementById("workshopForm").requestSubmit();
      await new Promise((r) => setTimeout(r, 300));
      // Duplicate call with same leadId must be deduplicated
      window.H4Analytics.trackWorkshopInquirySubmitted("MOCK-LEAD-2");
    })()`);

    const afterForms = await browser.cdp.evaluate(`(() => {
      const allCalls = Array.from(window.dataLayer || []).map((a) => Array.from(a));
      const events = allCalls.filter((c) => c[0] === "event").map((c) => c[1]);
      return { events, serialized: JSON.stringify(allCalls) };
    })()`);

    assert.deepEqual(
      afterForms.events,
      ["dpa_started", "dpa_completed", "dpa_started", "tutorial_requested", "workshop_inquiry_submitted"]
    );
    for (const pii of [
      "Jordan PrivateName",
      "jordan.private@tdsb.on.ca",
      "Taylor WorkshopLead",
      "taylor.secret@tdsb.on.ca",
      "Maple Secret Public School",
      "416-555-0199"
    ]) {
      assert.equal(afterForms.serialized.includes(pii), false, `dataLayer must never contain PII: ${pii}`);
    }

    // 5. Withdraw consent via footer Privacy Preferences link -> verify gtag consent update denied, persisted, and no further events fire
    const afterWithdraw = await browser.cdp.evaluate(`(() => {
      const settingsBtn = document.getElementById("analyticsSettingsBtn");
      const settingsStyle = getComputedStyle(settingsBtn);
      const settingsText = settingsBtn.textContent.trim();
      const hasMiniCtrl = settingsBtn.classList.contains("mini-ctrl");
      const hasFooterLinkBtn = settingsBtn.classList.contains("footer-link-btn");
      const hasPublicOfflineBtn = Boolean(document.getElementById("toggleOfflineBtn"));
      settingsBtn.click();
      const statusText = document.getElementById("analyticsNoticeStatus").textContent;
      document.getElementById("analyticsDeclineBtn").click();
      const eventsBefore = Array.from(window.dataLayer || []).map((a) => Array.from(a)).filter((c) => c[0] === "event").length;
      document.getElementById("startRandomDpaBtn").click();
      document.getElementById("closeModalBtn").click();
      const calls = Array.from(window.dataLayer || []).map((a) => Array.from(a));
      const eventsAfter = calls.filter((c) => c[0] === "event").length;
      const lastCall = calls[calls.length - 1];
      return {
        settingsText,
        hasMiniCtrl,
        hasFooterLinkBtn,
        settingsBorderWidth: settingsStyle.borderTopWidth,
        settingsBoxShadow: settingsStyle.boxShadow,
        hasPublicOfflineBtn,
        statusText,
        stored: localStorage.getItem("h4_analytics_consent"),
        gaDisabled: window["ga-disable-G-F8LBXXL2ER"] === true,
        eventsBefore,
        eventsAfter,
        lastCall
      };
    })()`);

    assert.equal(afterWithdraw.settingsText, "Privacy Preferences");
    assert.equal(afterWithdraw.hasMiniCtrl, false, "Privacy Preferences must not use comic mini-ctrl button styling");
    assert.equal(afterWithdraw.hasFooterLinkBtn, true, "Privacy Preferences must use subtle footer link button styling");
    assert.equal(afterWithdraw.settingsBorderWidth, "0px");
    assert.equal(afterWithdraw.settingsBoxShadow, "none");
    assert.equal(afterWithdraw.hasPublicOfflineBtn, false, "Test Low-Bandwidth Mode button must not be in public footer");
    assert.match(afterWithdraw.statusText, /currently on/i);
    assert.equal(afterWithdraw.stored, "denied");
    assert.equal(afterWithdraw.gaDisabled, true, "ga-disable flag must halt all remaining gtag collection on withdrawal");
    assert.equal(afterWithdraw.eventsAfter, afterWithdraw.eventsBefore, "No custom events may fire after withdrawal");
    assert.deepEqual(afterWithdraw.lastCall, [
      "consent",
      "update",
      {
        analytics_storage: "denied",
        ad_storage: "denied",
        ad_user_data: "denied",
        ad_personalization: "denied"
      }
    ]);

    // Reload page after withdrawal -> gtag.js must NOT load
    srv.clearRequests();
    await browser.navigate(`${srv.baseUrl}/`, initScript);
    const afterReloadDenied = await browser.cdp.evaluate(`(() => ({
      stored: localStorage.getItem("h4_analytics_consent"),
      noticeHidden: document.getElementById("analyticsNotice").hidden,
      gtagScripts: document.querySelectorAll('script[data-h4-gtag="true"]').length,
      hasGtag: typeof window.gtag === "function"
    }))()`);
    assert.equal(afterReloadDenied.stored, "denied");
    assert.equal(afterReloadDenied.noticeHidden, true);
    assert.equal(afterReloadDenied.gtagScripts, 0);
    assert.equal(afterReloadDenied.hasGtag, false);
    assert.equal(srv.gtagRequests.length, 0);
    assert.deepEqual(browser.pageErrors, []);
  } finally {
    await browser.close();
    srv.server.close();
  }
});

test("Consent refusal and blocked gtag.js network never break playback or cause page errors", async () => {
  const srv = await startTestServer();
  const browser = await launchBrowser();
  try {
    const initScript = `
      window.H4_ANALYTICS_CONFIG = {
        forceEnable: true,
        gtagUrl: "${srv.baseUrl}/__mock_gtag.js"
      };
    `;

    // 1. Refuse consent on first visit
    await browser.navigate(`${srv.baseUrl}/`, initScript);
    const refused = await browser.cdp.evaluate(`(() => {
      document.getElementById("analyticsDeclineBtn").click();
      document.getElementById("startRandomDpaBtn").click();
      const playing = window.__h4DpaSync.getState().isPlaying;
      document.getElementById("closeModalBtn").click();
      return {
        stored: localStorage.getItem("h4_analytics_consent"),
        noticeHidden: document.getElementById("analyticsNotice").hidden,
        playing,
        gtagScripts: document.querySelectorAll('script[data-h4-gtag="true"]').length
      };
    })()`);
    assert.equal(refused.stored, "denied");
    assert.equal(refused.noticeHidden, true);
    assert.equal(refused.playing, true);
    assert.equal(refused.gtagScripts, 0);
    assert.equal(srv.gtagRequests.length, 0);

    // 2. Accept consent while gtag.js is network-blocked (e.g. school firewall)
    srv.setGtagMode("block");
    await browser.cdp.evaluate(`(() => {
      document.getElementById("analyticsSettingsBtn").click();
      document.getElementById("analyticsAcceptBtn").click();
    })()`);
    await new Promise((r) => setTimeout(r, 300));

    const blockedResilience = await browser.cdp.evaluate(`(() => {
      document.getElementById("startRandomDpaBtn").click();
      const playing = window.__h4DpaSync.getState().isPlaying;
      document.getElementById("closeModalBtn").click();
      return { playing };
    })()`);
    assert.equal(blockedResilience.playing, true, "DPA must work normally even when gtag.js is blocked");
    assert.deepEqual(browser.pageErrors, []);
  } finally {
    await browser.close();
    srv.server.close();
  }
});
