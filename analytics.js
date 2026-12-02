(() => {
  const DEFAULT_MEASUREMENT_ID = "G-F8LBXXL2ER";
  const DEFAULT_GTAG_URL = "https://www.googletagmanager.com/gtag/js";
  const CONSENT_STORAGE_KEY = "h4_analytics_consent";
  const ALLOWED_PRODUCTION_HOSTS = new Set(["dance.h4community.org"]);
  const ALLOWED_EVENTS = new Set([
    "dpa_started",
    "dpa_completed",
    "tutorial_requested",
    "workshop_inquiry_submitted"
  ]);
  const UTM_KEYS = ["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content"];

  function getConfig() {
    const cfg = typeof window !== "undefined" && window.H4_ANALYTICS_CONFIG;
    return cfg && typeof cfg === "object" ? cfg : {};
  }

  function getMeasurementId() {
    const cfgId = getConfig().measurementId;
    return typeof cfgId === "string" && /^G-[A-Z0-9]+$/i.test(cfgId.trim())
      ? cfgId.trim()
      : DEFAULT_MEASUREMENT_ID;
  }

  function getGtagUrl() {
    const cfgUrl = getConfig().gtagUrl;
    return typeof cfgUrl === "string" && cfgUrl.trim() ? cfgUrl.trim() : DEFAULT_GTAG_URL;
  }

  function isLocalHostname(hostname) {
    const host = String(hostname || "").toLowerCase();
    return (
      !host ||
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "::1" ||
      host === "[::1]" ||
      host === "0.0.0.0" ||
      host.endsWith(".local")
    );
  }

  function isEnvironmentEnabled() {
    try {
      const cfg = getConfig();
      if (cfg.forceDisable === true) return false;
      if (cfg.forceEnable === true) return true;
      if (typeof window === "undefined" || !window.location) return false;
      if (window.location.protocol === "file:") return false;
      if (typeof navigator !== "undefined" && navigator.webdriver === true) return false;
      if (isLocalHostname(window.location.hostname)) return false;
      return (
        window.location.protocol === "https:" &&
        ALLOWED_PRODUCTION_HOSTS.has(window.location.hostname.toLowerCase())
      );
    } catch (_) {
      return false;
    }
  }

  function safeStorageGet(key) {
    try {
      return window.localStorage.getItem(key);
    } catch (_) {
      return null;
    }
  }

  function safeStorageSet(key, value) {
    try {
      window.localStorage.setItem(key, value);
    } catch (_) {
      // Ignore storage failures in restricted/private browsing contexts.
    }
  }

  function looksLikePii(value) {
    const text = String(value || "");
    if (/\S+@\S+\.\S+/.test(text)) return true;
    if (/(?:\d[\s\-().]*){7,}/.test(text)) return true;
    return false;
  }

  function captureInitialUtm(search) {
    const utm = {};
    try {
      const params = new URLSearchParams(search || "");
      for (const key of UTM_KEYS) {
        const raw = params.get(key);
        if (!raw) continue;
        const cleaned = raw.trim().slice(0, 120);
        if (!cleaned || looksLikePii(cleaned)) continue;
        utm[key] = cleaned;
      }
    } catch (_) {
      // Ignore malformed query strings.
    }
    return utm;
  }

  const capturedUtm = captureInitialUtm(
    typeof window !== "undefined" && window.location ? window.location.search : ""
  );

  function buildCleanPageLocation() {
    try {
      const base = `${window.location.origin}${window.location.pathname}`;
      const params = new URLSearchParams();
      for (const key of UTM_KEYS) {
        if (capturedUtm[key]) params.set(key, capturedUtm[key]);
      }
      const query = params.toString();
      return query ? `${base}?${query}` : base;
    } catch (_) {
      return "";
    }
  }

  const enabled = isEnvironmentEnabled();
  const storedPreference = enabled ? safeStorageGet(CONSENT_STORAGE_KEY) : null;
  let consentState =
    storedPreference === "granted" || storedPreference === "denied"
      ? storedPreference
      : null;
  let gtagConfigured = false;
  let scriptInjected = false;
  let openedFromSettings = false;
  const trackedSubmissions = new Set();

  function hasExistingGtagScript() {
    if (typeof document === "undefined") return false;
    return Boolean(
      document.querySelector(
        'script[data-h4-gtag="true"], script[src*="googletagmanager.com/gtag/js"]'
      )
    );
  }

  function injectGtagScriptOnce() {
    if (scriptInjected || typeof document === "undefined") return;
    if (hasExistingGtagScript()) {
      scriptInjected = true;
      return;
    }
    const measurementId = getMeasurementId();
    const baseUrl = getGtagUrl();
    const sep = baseUrl.includes("?") ? "&" : "?";
    const script = document.createElement("script");
    script.async = true;
    script.dataset.h4Gtag = "true";
    script.src = `${baseUrl}${sep}id=${encodeURIComponent(measurementId)}`;
    script.onerror = () => {
      // Fail silently when blocked by school networks or privacy extensions.
    };
    (document.head || document.documentElement).appendChild(script);
    scriptInjected = true;
  }

  function ensureGtagInitialized() {
    if (!enabled || consentState !== "granted" || typeof window === "undefined") return;
    window.dataLayer = window.dataLayer || [];
    if (typeof window.gtag !== "function") {
      window.gtag = function gtag() {
        window.dataLayer.push(arguments);
      };
    }

    if (!gtagConfigured) {
      window.gtag("consent", "default", {
        analytics_storage: "denied",
        ad_storage: "denied",
        ad_user_data: "denied",
        ad_personalization: "denied"
      });
      window.gtag("consent", "update", {
        analytics_storage: "granted",
        ad_storage: "denied",
        ad_user_data: "denied",
        ad_personalization: "denied"
      });
      window.gtag("js", new Date());
      const configParams = {
        send_page_view: true,
        allow_google_signals: false,
        allow_ad_personalization_signals: false
      };
      const cleanLocation = buildCleanPageLocation();
      if (cleanLocation) configParams.page_location = cleanLocation;
      if (typeof document !== "undefined" && document.title) {
        configParams.page_title = document.title;
      }
      window.gtag("config", getMeasurementId(), configParams);
      gtagConfigured = true;
    } else {
      window.gtag("consent", "update", {
        analytics_storage: "granted",
        ad_storage: "denied",
        ad_user_data: "denied",
        ad_personalization: "denied"
      });
    }

    injectGtagScriptOnce();
  }

  function trackEvent(eventName) {
    try {
      if (!enabled || consentState !== "granted") return false;
      if (!ALLOWED_EVENTS.has(eventName)) return false;
      if (typeof window === "undefined" || typeof window.gtag !== "function") return false;
      window.gtag("event", eventName);
      return true;
    } catch (_) {
      return false;
    }
  }

  function trackSubmissionEvent(eventName, dedupeKey) {
    if (dedupeKey) {
      const normalizedKey = `${eventName}:${String(dedupeKey)}`;
      if (trackedSubmissions.has(normalizedKey)) return false;
      trackedSubmissions.add(normalizedKey);
    }
    return trackEvent(eventName);
  }

  const noticeEl = typeof document !== "undefined" ? document.getElementById("analyticsNotice") : null;
  const noticeStatusEl = typeof document !== "undefined" ? document.getElementById("analyticsNoticeStatus") : null;
  const acceptBtn = typeof document !== "undefined" ? document.getElementById("analyticsAcceptBtn") : null;
  const declineBtn = typeof document !== "undefined" ? document.getElementById("analyticsDeclineBtn") : null;
  const closeBtn = typeof document !== "undefined" ? document.getElementById("analyticsCloseBtn") : null;
  const settingsBtn = typeof document !== "undefined" ? document.getElementById("analyticsSettingsBtn") : null;

  function syncNoticeUI({ show = false, focus = false } = {}) {
    if (settingsBtn) {
      settingsBtn.hidden = !enabled;
      settingsBtn.setAttribute(
        "aria-expanded",
        String(Boolean(enabled && show && noticeEl))
      );
    }
    if (!noticeEl) return;

    if (!enabled || !show) {
      noticeEl.hidden = true;
      return;
    }

    if (noticeStatusEl) {
      if (consentState === "granted") {
        noticeStatusEl.textContent = "Analytics is currently on.";
        noticeStatusEl.hidden = false;
      } else if (consentState === "denied") {
        noticeStatusEl.textContent = "Analytics is currently off.";
        noticeStatusEl.hidden = false;
      } else {
        noticeStatusEl.textContent = "";
        noticeStatusEl.hidden = true;
      }
    }

    if (acceptBtn) {
      acceptBtn.textContent = consentState === "granted" ? "Keep On" : "Accept";
    }
    if (declineBtn) {
      declineBtn.textContent = consentState === "granted" ? "Turn Off" : "Decline";
    }
    if (closeBtn) {
      closeBtn.hidden = consentState === null;
    }

    noticeEl.hidden = false;
    if (focus) {
      (consentState === "granted" ? declineBtn : acceptBtn)?.focus?.({ preventScroll: true });
    }
  }

  function restoreSettingsFocus() {
    if (openedFromSettings && settingsBtn && !settingsBtn.hidden) {
      settingsBtn.focus?.({ preventScroll: true });
    }
    openedFromSettings = false;
  }

  function acceptConsent() {
    if (!enabled) return false;
    consentState = "granted";
    safeStorageSet(CONSENT_STORAGE_KEY, "granted");
    if (typeof window !== "undefined") {
      window[`ga-disable-${getMeasurementId()}`] = false;
    }
    ensureGtagInitialized();
    syncNoticeUI({ show: false });
    restoreSettingsFocus();
    return true;
  }

  function declineConsent() {
    if (!enabled) return false;
    const shouldRevokeGtag = consentState === "granted" || gtagConfigured;
    consentState = "denied";
    safeStorageSet(CONSENT_STORAGE_KEY, "denied");
    if (shouldRevokeGtag && typeof window !== "undefined" && typeof window.gtag === "function") {
      try {
        window.gtag("consent", "update", {
          analytics_storage: "denied",
          ad_storage: "denied",
          ad_user_data: "denied",
          ad_personalization: "denied"
        });
      } catch (_) {
        // Ignore gtag errors during withdrawal.
      }
    }
    if (typeof window !== "undefined") {
      window[`ga-disable-${getMeasurementId()}`] = true;
    }
    syncNoticeUI({ show: false });
    restoreSettingsFocus();
    return true;
  }

  function openSettings() {
    if (!enabled) return false;
    openedFromSettings = true;
    syncNoticeUI({ show: true, focus: true });
    return true;
  }

  function closeNoticeWithoutChange() {
    if (consentState === null) return;
    syncNoticeUI({ show: false });
    restoreSettingsFocus();
  }

  if (acceptBtn) {
    acceptBtn.addEventListener("click", acceptConsent);
  }
  if (declineBtn) {
    declineBtn.addEventListener("click", declineConsent);
  }
  if (closeBtn) {
    closeBtn.addEventListener("click", closeNoticeWithoutChange);
  }
  if (settingsBtn) {
    settingsBtn.addEventListener("click", openSettings);
  }
  if (noticeEl) {
    noticeEl.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && consentState !== null) {
        event.preventDefault();
        closeNoticeWithoutChange();
      }
    });
  }

  if (enabled) {
    if (consentState === "granted") {
      ensureGtagInitialized();
      syncNoticeUI({ show: false });
    } else if (consentState === "denied") {
      syncNoticeUI({ show: false });
    } else {
      syncNoticeUI({ show: true, focus: false });
    }
  } else {
    syncNoticeUI({ show: false });
  }

  window.H4Analytics = {
    trackDpaStarted: () => trackEvent("dpa_started"),
    trackDpaCompleted: () => trackEvent("dpa_completed"),
    trackTutorialRequested: (dedupeKey) => trackSubmissionEvent("tutorial_requested", dedupeKey),
    trackWorkshopInquirySubmitted: (dedupeKey) =>
      trackSubmissionEvent("workshop_inquiry_submitted", dedupeKey),
    acceptConsent,
    declineConsent,
    openSettings,
    getState: () => ({
      enabled,
      measurementId: getMeasurementId(),
      consentState,
      gtagConfigured,
      scriptInjected,
      capturedUtm: { ...capturedUtm },
      cleanPageLocation: buildCleanPageLocation()
    })
  };
})();
