let globalSensitiveData;
const GEMINI_INPUT_SELECTORS = [
  'div[jsname="ZeIRi"][contenteditable="true"]',
  'div[contenteditable="true"][aria-label*="Ask Gemini"]',
  'textarea[aria-label*="Ask Gemini"]',
  'textarea[placeholder*="Ask Gemini"]',
];
const GEMINI_INPUT_SELECTOR = GEMINI_INPUT_SELECTORS.join(', ');
const GEMINI_SUBMIT_SELECTORS = [
  'button[jsname="LgbsSe"][aria-label="Submit"]',
  'button[aria-label="Submit"]',
  'button[data-testid*="submit"]',
  '[role="button"][aria-label="Submit"]',
  '[role="button"][data-tooltip="Submit"]',
];
const GEMINI_SUBMIT_SELECTOR = GEMINI_SUBMIT_SELECTORS.join(', ');
const GEMINI_INTERCEPT_POPUP_ID = 'clearGeminiInterceptPopup';
const GEMINI_INTERCEPT_POPUP_COMPACT_WIDTH = 248;
const GEMINI_INTERCEPT_POPUP_WIDTH_RATIO = 0.82;
const GEMINI_WARNING_ACK_TTL_MS = 2 * 60 * 1000;
let allowNextGeminiSend = false;
let isGeminiInterceptionRunning = false;
const CLEAR_WARNING_COUNTER_KEY = "clearStudyWarningExposureCount";
const CLEAR_DIARY_DAILY_KEY_PREFIX = "clearDiaryDailySummaryAsked";
const CLEAR_DIARY_LAST_SHOWN_KEY_PREFIX = "clearDiaryLastShownAt";
const CLEAR_DIARY_DAILY_COUNT_KEY_PREFIX = "clearDiaryDailyPromptCount";
const CLEAR_DIARY_COOLDOWN_MS = 5 * 60 * 1000;
const CLEAR_DIARY_MAX_PROMPTS_PER_DAY = 3;
const CLEAR_DAILY_SUMMARY_START_HOUR = 19;
const CLEAR_DEFAULT_TASK_CONTEXT = "other";
const PARTICIPANT_ID_KEY = "clearParticipantId";
const PARTICIPANT_EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
let clearGeminiDiaryModalOpen = false;
let geminiDailyDiaryBootstrapDone = false;
let geminiDailyDiaryCheckInFlight = false;
let geminiDailyDiaryLastCheckAt = 0;
let geminiParticipantPromptOpen = false;
let geminiParticipantPromptCheckInFlight = false;
let geminiParticipantPromptLastCheckAt = 0;
let closeGeminiParticipantPrompt = null;
let geminiInputInteractionState = {
  typedCount: 0,
  pasteCount: 0,
};
let geminiWarningAcknowledgements = new WeakMap();

function isExtensionContextAvailable() {
  return Boolean(globalThis.chrome?.runtime?.id);
}

function isExtensionContextInvalidatedError(error) {
  return /Extension context invalidated/i.test(String(error?.message || error || ""));
}

const invokeClearApi = (endpoint, payload) => {
  return new Promise((resolve, reject) => {
    if (!isExtensionContextAvailable()) {
      reject(new Error("Extension context invalidated"));
      return;
    }
    try {
      chrome.runtime.sendMessage(
        { type: "clear:invoke", endpoint, payload },
        (response) => {
          if (chrome.runtime.lastError) {
            reject(new Error(chrome.runtime.lastError.message));
            return;
          }
          if (!response?.ok) {
            reject(new Error(response?.error || "Unknown error from background worker"));
            return;
          }
          resolve(response.data);
        },
      );
    } catch (error) {
      reject(error);
    }
  });
};

const runDetectionPipeline = (context, rawSensitiveInfo) => {
  if (window.CLEARDetectionPipeline?.processDetections) {
    return window.CLEARDetectionPipeline.processDetections(context, rawSensitiveInfo);
  }
  return Array.isArray(rawSensitiveInfo) ? rawSensitiveInfo : [];
};

const summarizeGeminiSensitiveInfo = (list) => (
  Array.isArray(list)
    ? list.map((item) => ({
        entity_type: item?.entity_type || "",
        text: String(item?.text || ""),
        score: item?.score,
        start: Number.isFinite(item?.start) ? item.start : null,
        end: Number.isFinite(item?.end) ? item.end : null,
      }))
    : []
);

function createAttemptId() {
  const randomPart = Math.random().toString(36).slice(2, 10);
  return `gemini_${Date.now()}_${randomPart}`;
}

function normalizeGeminiDraftText(value) {
  return String(value || "")
    .replace(/\s+/g, " ")
    .trim();
}

function createGeminiDraftFingerprint(value) {
  const normalized = normalizeGeminiDraftText(value);
  if (!normalized) {
    return "";
  }

  let hash = 2166136261;
  for (let index = 0; index < normalized.length; index += 1) {
    hash ^= normalized.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return `${normalized.length}:${(hash >>> 0).toString(16)}`;
}

function shouldSuppressGeminiWarningForDraft(targetElement, draftText) {
  if (!(targetElement instanceof Element)) {
    return false;
  }
  const fingerprint = createGeminiDraftFingerprint(draftText);
  if (!fingerprint) {
    return false;
  }
  const acknowledgement = geminiWarningAcknowledgements.get(targetElement);
  if (!acknowledgement) {
    return false;
  }
  if (Date.now() >= Number(acknowledgement.expiresAt || 0)) {
    geminiWarningAcknowledgements.delete(targetElement);
    return false;
  }
  return acknowledgement.fingerprint === fingerprint;
}

function rememberGeminiWarningAcknowledgement(targetElement, draftText) {
  if (!(targetElement instanceof Element)) {
    return;
  }
  const fingerprint = createGeminiDraftFingerprint(draftText);
  if (!fingerprint) {
    return;
  }
  geminiWarningAcknowledgements.set(targetElement, {
    fingerprint,
    expiresAt: Date.now() + GEMINI_WARNING_ACK_TTL_MS,
  });
}

function listRiskTypes(sensitiveInfo) {
  return [...new Set((Array.isArray(sensitiveInfo) ? sensitiveInfo : []).map((item) => String(item?.entity_type || "").trim()).filter(Boolean))];
}

function countEntitiesByType(sensitiveInfo) {
  const counts = {};
  (Array.isArray(sensitiveInfo) ? sensitiveInfo : []).forEach((item) => {
    const key = String(item?.entity_type || "").trim() || "UNKNOWN";
    counts[key] = (counts[key] || 0) + 1;
  });
  return counts;
}

function sumEntityCount(numEntitiesByType) {
  return Object.values(numEntitiesByType || {}).reduce((sum, value) => {
    const current = Number(value) || 0;
    return sum + current;
  }, 0);
}

function mergeMaxEntityCounts(...entityCountMaps) {
  const merged = {};
  entityCountMaps.forEach((entityCountMap) => {
    Object.entries(entityCountMap || {}).forEach(([key, value]) => {
      const normalizedValue = Number(value) || 0;
      merged[key] = Math.max(merged[key] || 0, normalizedValue);
    });
  });
  return merged;
}

function inferGeminiInputMode() {
  const typed = geminiInputInteractionState.typedCount;
  const pasted = geminiInputInteractionState.pasteCount;
  if (typed > 0 && pasted > 0) {
    return "mixed";
  }
  if (pasted > 0) {
    return "paste";
  }
  if (typed > 0) {
    return "typing";
  }
  return "unknown";
}

function resetGeminiInputModeTracking() {
  geminiInputInteractionState = {
    typedCount: 0,
    pasteCount: 0,
  };
}

async function nextWarningExposureIndex() {
  return new Promise((resolve) => {
    chrome.storage.local.get([CLEAR_WARNING_COUNTER_KEY], (result) => {
      const current = Number(result?.[CLEAR_WARNING_COUNTER_KEY] || 0);
      const next = current + 1;
      chrome.storage.local.set({ [CLEAR_WARNING_COUNTER_KEY]: next }, () => resolve(next));
    });
  });
}

function toStudyAttemptTimestamp(value) {
  const timestamp = Number(value);
  if (!Number.isFinite(timestamp) || timestamp <= 0) {
    return null;
  }
  return new Date(timestamp).toISOString();
}

function normalizeGeminiStudyAttemptPayload(attemptPayload) {
  const payload = { ...(attemptPayload || {}) };
  if (Object.prototype.hasOwnProperty.call(payload, "started_at_unix_ms")) {
    payload.started_at = toStudyAttemptTimestamp(payload.started_at_unix_ms);
    delete payload.started_at_unix_ms;
  }
  if (Object.prototype.hasOwnProperty.call(payload, "decision_at_unix_ms")) {
    payload.decision_at = toStudyAttemptTimestamp(payload.decision_at_unix_ms);
    delete payload.decision_at_unix_ms;
  }
  return payload;
}

async function logGeminiStudyAttempt(attemptPayload) {
  try {
    await invokeClearApi("logTelemetry", {
      subcollection: "study_attempts",
      data: normalizeGeminiStudyAttemptPayload(attemptPayload),
    });
  } catch (error) {
    console.warn("Failed to log study attempt:", error);
  }
}

async function logGeminiDiaryEntry(diaryPayload) {
  try {
    await invokeClearApi("logTelemetry", {
      subcollection: "study_diaries",
      data: diaryPayload,
    });
  } catch (error) {
    console.warn("Failed to log Gemini diary entry:", error);
  }
}

function getLocalDateKey() {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function getSharedDailySummaryAskedKey(dateKey = getLocalDateKey()) {
  return `${CLEAR_DIARY_DAILY_KEY_PREFIX}:shared:${dateKey}`;
}

function canShowDailySummaryAtCurrentLocalTime() {
  return new Date().getHours() >= CLEAR_DAILY_SUMMARY_START_HOUR;
}

function getStoredValue(key) {
  return new Promise((resolve) => {
    chrome.storage.local.get([key], (result) => resolve(result?.[key]));
  });
}

function setStoredValue(key, value) {
  return new Promise((resolve) => {
    chrome.storage.local.set({ [key]: value }, () => resolve());
  });
}

async function isGeminiDiaryCooldownActive() {
  const key = `${CLEAR_DIARY_LAST_SHOWN_KEY_PREFIX}:gemini`;
  const lastShownAt = Number(await getStoredValue(key) || 0);
  if (!Number.isFinite(lastShownAt) || lastShownAt <= 0) {
    return false;
  }
  return Date.now() - lastShownAt < CLEAR_DIARY_COOLDOWN_MS;
}

async function markGeminiDiaryShownNow() {
  const key = `${CLEAR_DIARY_LAST_SHOWN_KEY_PREFIX}:gemini`;
  await setStoredValue(key, Date.now());
}

function toDiaryEntityLabel(value) {
  return String(value || "")
    .trim()
    .replace(/_/g, " ")
    .replace(/\s+/g, " ")
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

function dedupeDiaryTypes(values) {
  return [...new Set((Array.isArray(values) ? values : []).map((item) => String(item || "").trim()).filter(Boolean))];
}

async function getGeminiDiaryPromptCount(dateKey = getLocalDateKey()) {
  const countKey = `${CLEAR_DIARY_DAILY_COUNT_KEY_PREFIX}:gemini:${dateKey}`;
  const count = Number(await getStoredValue(countKey) || 0);
  return Number.isFinite(count) && count > 0 ? count : 0;
}

async function incrementGeminiDiaryPromptCount(dateKey = getLocalDateKey()) {
  const countKey = `${CLEAR_DIARY_DAILY_COUNT_KEY_PREFIX}:gemini:${dateKey}`;
  const current = await getGeminiDiaryPromptCount(dateKey);
  await setStoredValue(countKey, current + 1);
}

async function canShowGeminiDiaryPrompt() {
  if (clearGeminiDiaryModalOpen) {
    return false;
  }
  if (geminiParticipantPromptOpen) {
    return false;
  }
  if (await isGeminiDiaryCooldownActive()) {
    return false;
  }
  const promptCount = await getGeminiDiaryPromptCount();
  return promptCount < CLEAR_DIARY_MAX_PROMPTS_PER_DAY;
}

async function markGeminiDiaryPromptShown() {
  const dateKey = getLocalDateKey();
  await markGeminiDiaryShownNow();
  await incrementGeminiDiaryPromptCount(dateKey);
}

function applyDiaryOverlayStyle(overlay) {
  overlay.dataset.clearDiaryRoot = "true";
  overlay.style.position = "fixed";
  overlay.style.inset = "0";
  overlay.style.background = "rgba(15, 23, 42, 0.35)";
  overlay.style.backdropFilter = "blur(3px)";
  overlay.style.zIndex = "1000000";
  overlay.style.display = "flex";
  overlay.style.justifyContent = "center";
  overlay.style.alignItems = "center";
  overlay.style.padding = "12px";
}

function applyDiaryModalStyle(modal, widthExpression) {
  modal.dataset.clearDiaryRoot = "true";
  modal.style.background = "#f8fafc";
  modal.style.border = "1px solid #dbe4ee";
  modal.style.borderRadius = "16px";
  modal.style.width = widthExpression;
  modal.style.maxHeight = "88vh";
  modal.style.overflow = "auto";
  modal.style.padding = "16px";
  modal.style.fontSize = "13px";
  modal.style.lineHeight = "1.45";
  modal.style.color = "#0f172a";
  modal.style.fontFamily = "\"Avenir Next\", \"Segoe UI\", \"Helvetica Neue\", sans-serif";
  modal.style.boxShadow = "0 18px 48px rgba(2, 6, 23, 0.25)";
}

function styleDiarySection(section) {
  section.style.background = "#ffffff";
  section.style.border = "1px solid #dbe4ee";
  section.style.borderRadius = "12px";
  section.style.padding = "10px";
}

function styleDiaryTextInput(input) {
  input.style.width = "100%";
  input.style.marginTop = "6px";
  input.style.boxSizing = "border-box";
  input.style.border = "1px solid #cbd5e1";
  input.style.borderRadius = "10px";
  input.style.padding = "8px 10px";
  input.style.fontSize = "12px";
  input.style.background = "#fff";
}

function styleDiaryActions(actions, primaryBtn, submitBtn) {
  actions.style.display = "flex";
  actions.style.justifyContent = "flex-end";
  actions.style.gap = "8px";
  actions.style.marginTop = "10px";

  if (primaryBtn) {
    primaryBtn.style.border = "1px solid #cbd5e1";
    primaryBtn.style.background = "#fff";
    primaryBtn.style.color = "#334155";
    primaryBtn.style.borderRadius = "999px";
    primaryBtn.style.padding = "6px 12px";
    primaryBtn.style.fontSize = "12px";
    primaryBtn.style.cursor = "pointer";
  }

  submitBtn.style.border = "1px solid #0f766e";
  submitBtn.style.background = "linear-gradient(135deg, #0f766e, #0ea5a4)";
  submitBtn.style.color = "#fff";
  submitBtn.style.borderRadius = "999px";
  submitBtn.style.padding = "6px 14px";
  submitBtn.style.fontSize = "12px";
  submitBtn.style.fontWeight = "600";
  submitBtn.style.cursor = "pointer";
}

function buildQuestionOptions(container, name, options, selectedValue = "") {
  const group = document.createElement("div");
  group.style.display = "flex";
  group.style.flexDirection = "column";
  group.style.gap = "6px";
  group.style.marginTop = "4px";

  options.forEach((option) => {
    const label = document.createElement("label");
    label.style.display = "flex";
    label.style.alignItems = "center";
    label.style.gap = "8px";
    label.style.fontSize = "12px";
    label.style.padding = "7px 9px";
    label.style.border = "1px solid #dbe4ee";
    label.style.borderRadius = "10px";
    label.style.background = "#fff";
    const radio = document.createElement("input");
    radio.type = "radio";
    radio.name = name;
    radio.value = option;
    radio.style.accentColor = "#0f766e";
    if (selectedValue && option === selectedValue) {
      radio.checked = true;
    }
    label.appendChild(radio);
    label.appendChild(document.createTextNode(option));
    group.appendChild(label);
  });
  container.appendChild(group);
}

function getSelectedRadioValue(container, name) {
  const selected = container.querySelector(`input[name="${name}"]:checked`);
  return selected ? selected.value : "";
}

function getCheckedValues(container, name) {
  return [...container.querySelectorAll(`input[name="${name}"]:checked`)].map((item) => String(item.value || "").trim()).filter(Boolean);
}

function addQuestionTitle(container, title) {
  const heading = document.createElement("div");
  heading.style.marginBottom = "6px";
  heading.style.fontWeight = "600";
  heading.style.color = "#0f172a";
  heading.textContent = title;
  container.appendChild(heading);
}

function normalizeParticipantId(value) {
  const normalized = String(value || "").trim();
  if (!normalized) {
    return "";
  }
  if (normalized.length > 254 || !PARTICIPANT_EMAIL_REGEX.test(normalized)) {
    return null;
  }
  return normalized;
}

async function ensureGeminiParticipantIdPrompt(force = false) {
  const now = Date.now();
  if (geminiParticipantPromptCheckInFlight || geminiParticipantPromptOpen) {
    return;
  }
  if (!force && now - geminiParticipantPromptLastCheckAt < 15 * 1000) {
    return;
  }
  geminiParticipantPromptLastCheckAt = now;
  geminiParticipantPromptCheckInFlight = true;
  try {
    const current = normalizeParticipantId(await getStoredValue(PARTICIPANT_ID_KEY));
    if (current) {
      return;
    }

    clearGeminiDiaryModalOpen = true;
    geminiParticipantPromptOpen = true;
    const overlay = document.createElement("div");
    applyDiaryOverlayStyle(overlay);
    overlay.style.zIndex = "1000001";

    const modal = document.createElement("div");
    applyDiaryModalStyle(modal, "min(520px, 92vw)");
    modal.innerHTML = `<div style="font-weight: 700; font-size: 16px; margin-bottom: 6px;">Email Required</div>
      <div style="margin-bottom: 10px; color: #334155;">Please enter your email to continue using CLEAR.</div>`;

    const section = document.createElement("div");
    styleDiarySection(section);
    const label = document.createElement("div");
    label.style.fontWeight = "600";
    label.style.marginBottom = "6px";
    label.textContent = "Email";
    section.appendChild(label);
    const input = document.createElement("input");
    input.type = "text";
    input.placeholder = "e.g., name@example.com";
    styleDiaryTextInput(input);
    section.appendChild(input);
    const hint = document.createElement("div");
    hint.style.fontSize = "12px";
    hint.style.color = "#c62828";
    hint.style.marginTop = "8px";
    hint.style.display = "none";
    section.appendChild(hint);
    modal.appendChild(section);

    const actions = document.createElement("div");
    const saveBtn = document.createElement("button");
    saveBtn.textContent = "Save Email";
    styleDiaryActions(actions, null, saveBtn);
    actions.appendChild(saveBtn);
    modal.appendChild(actions);
    overlay.appendChild(modal);
    document.body.appendChild(overlay);
    input.focus();

    closeGeminiParticipantPrompt = () => {
      overlay.remove();
      geminiParticipantPromptOpen = false;
      clearGeminiDiaryModalOpen = false;
      closeGeminiParticipantPrompt = null;
    };

    const onSave = async () => {
      const normalized = normalizeParticipantId(input.value);
      if (normalized === null || !normalized) {
        hint.textContent = "Invalid email address.";
        hint.style.display = "block";
        return;
      }
      await setStoredValue(PARTICIPANT_ID_KEY, normalized);
      invokeClearApi("recordParticipantIdConfirmation", {
        participant_id: normalized,
        source: "gemini_prompt",
        createdAtUnixMs: Date.now(),
      }).catch((error) => {
        console.warn("Failed to send email confirmation to Firebase", error);
      });
      closeGeminiParticipantPrompt?.();
    };
    saveBtn.addEventListener("click", onSave);
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        onSave();
      }
    });
  } finally {
    geminiParticipantPromptCheckInFlight = false;
  }
}

function bootstrapGeminiParticipantIdPrompt() {
  setTimeout(() => ensureGeminiParticipantIdPrompt(true), 1000);
  const trigger = () => ensureGeminiParticipantIdPrompt(false);
  document.addEventListener("click", trigger, true);
  document.addEventListener("keydown", trigger, true);
  window.addEventListener("focus", trigger, true);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      trigger();
    }
  });
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== "local" || !changes?.[PARTICIPANT_ID_KEY]) {
      return;
    }
    const nextValue = normalizeParticipantId(changes[PARTICIPANT_ID_KEY].newValue);
    if (nextValue) {
      closeGeminiParticipantPrompt?.();
    } else {
      trigger();
    }
  });
}

async function maybeShowGeminiDailySummaryDiary(context = {}) {
  if (!canShowDailySummaryAtCurrentLocalTime()) {
    return;
  }
  const dateKey = getLocalDateKey();
  const askedKey = getSharedDailySummaryAskedKey(dateKey);
  const alreadyAsked = await getStoredValue(askedKey);
  if (alreadyAsked || !(await canShowGeminiDiaryPrompt())) {
    return;
  }

  clearGeminiDiaryModalOpen = true;
  const overlay = document.createElement("div");
  applyDiaryOverlayStyle(overlay);

  const modal = document.createElement("div");
  applyDiaryModalStyle(modal, "min(560px, 94vw)");
  modal.innerHTML = `<div style="font-weight: 700; font-size: 16px; margin-bottom: 6px;">Daily Summary</div>
    <div style="margin-bottom: 10px; color: #334155;">Today, did CLEAR influence how you prepared or structured your messages, including situations where no warning appeared?</div>`;

  const optionWrap = document.createElement("div");
  styleDiarySection(optionWrap);
  buildQuestionOptions(optionWrap, "clear-daily-summary-gemini", ["Yes", "No", "Not sure"]);
  modal.appendChild(optionWrap);

  const strategyWrap = document.createElement("div");
  strategyWrap.style.marginTop = "10px";
  strategyWrap.style.display = "none";
  styleDiarySection(strategyWrap);
  addQuestionTitle(strategyWrap, "If yes, what did you do differently?");
  const strategyOptions = [
    "Avoided including certain details from the start",
    "Rephrased to be less specific",
    "Switched tools/channels",
    "Delayed asking until I could revise",
    "Other (optional text)",
  ];
  strategyOptions.forEach((option) => {
    const label = document.createElement("label");
    label.style.display = "flex";
    label.style.alignItems = "center";
    label.style.gap = "6px";
    label.style.fontSize = "12px";
    label.style.marginBottom = "4px";
    label.style.padding = "6px 8px";
    label.style.border = "1px solid #dbe4ee";
    label.style.borderRadius = "10px";
    label.style.background = "#fff";
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.name = "clear-daily-strategy-gemini";
    checkbox.value = option;
    checkbox.style.accentColor = "#0f766e";
    label.appendChild(checkbox);
    label.appendChild(document.createTextNode(option));
    strategyWrap.appendChild(label);
  });
  modal.appendChild(strategyWrap);

  const otherWrap = document.createElement("div");
  otherWrap.style.display = "none";
  otherWrap.style.marginTop = "6px";
  const otherInput = document.createElement("input");
  otherInput.type = "text";
  otherInput.placeholder = "Other (optional text)";
  styleDiaryTextInput(otherInput);
  otherWrap.appendChild(otherInput);
  strategyWrap.appendChild(otherWrap);

  optionWrap.addEventListener("change", () => {
    const selected = getSelectedRadioValue(optionWrap, "clear-daily-summary-gemini");
    const isYes = selected === "Yes";
    strategyWrap.style.display = isYes ? "block" : "none";
    if (!isYes) {
      [...strategyWrap.querySelectorAll('input[type="checkbox"]')].forEach((item) => {
        item.checked = false;
      });
      otherWrap.style.display = "none";
      otherInput.value = "";
    }
  });
  strategyWrap.addEventListener("change", () => {
    const selected = getCheckedValues(strategyWrap, "clear-daily-strategy-gemini");
    otherWrap.style.display = selected.includes("Other (optional text)") ? "block" : "none";
    if (!selected.includes("Other (optional text)")) {
      otherInput.value = "";
    }
  });

  const actions = document.createElement("div");
  const dailyHint = document.createElement("div");
  dailyHint.style.fontSize = "12px";
  dailyHint.style.color = "#c62828";
  dailyHint.style.marginTop = "8px";
  dailyHint.style.display = "none";
  modal.appendChild(dailyHint);
  const submitBtn = document.createElement("button");
  submitBtn.textContent = "Submit";
  submitBtn.dataset.clearDiaryButton = "true";
  styleDiaryActions(actions, null, submitBtn);
  actions.appendChild(submitBtn);
  modal.appendChild(actions);
  overlay.appendChild(modal);
  document.body.appendChild(overlay);
  await markGeminiDiaryPromptShown();

  const closeModal = () => {
    overlay.remove();
    clearGeminiDiaryModalOpen = false;
  };

  submitBtn.addEventListener("click", async () => {
    const influenceAnswer = getSelectedRadioValue(optionWrap, "clear-daily-summary-gemini");
    if (!influenceAnswer) {
      dailyHint.textContent = "Please answer the question before submitting.";
      dailyHint.style.display = "block";
      return;
    }
    dailyHint.style.display = "none";
    const strategyChanges = influenceAnswer === "Yes"
      ? getCheckedValues(strategyWrap, "clear-daily-strategy-gemini").map((item) => (
        item
      ))
      : [];
    await logGeminiDiaryEntry({
      diary_type: "daily_summary",
      platform: "gemini",
      host: window.location.hostname,
      diary_date: dateKey,
      attempt_id: context.attempt_id || null,
      influence_answer: influenceAnswer,
      note: "",
      daily_strategy_changes: strategyChanges,
      daily_strategy_other_text: strategyChanges.includes("Other (optional text)")
        ? String(otherInput.value || "").trim()
        : "",
      skipped: false,
    });
    await setStoredValue(askedKey, true);
    closeModal();
  });
}

function scheduleGeminiDailySummaryCheck(force = false) {
  const now = Date.now();
  if (geminiDailyDiaryCheckInFlight) {
    return;
  }
  if (!force && now - geminiDailyDiaryLastCheckAt < 15 * 1000) {
    return;
  }
  geminiDailyDiaryLastCheckAt = now;
  geminiDailyDiaryCheckInFlight = true;
  maybeShowGeminiDailySummaryDiary().catch((error) => {
    console.warn("Failed to show Gemini daily summary diary:", error);
  }).finally(() => {
    geminiDailyDiaryCheckInFlight = false;
  });
}

function bootstrapGeminiDailySummaryDiary() {
  if (geminiDailyDiaryBootstrapDone) {
    return;
  }
  geminiDailyDiaryBootstrapDone = true;
  setTimeout(() => scheduleGeminiDailySummaryCheck(true), 1200);
  const trigger = () => scheduleGeminiDailySummaryCheck(false);
  document.addEventListener("click", trigger, true);
  document.addEventListener("keydown", trigger, true);
  window.addEventListener("focus", trigger, true);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      trigger();
    }
  });
}

async function showGeminiEventDiary(context) {
  if (!(await canShowGeminiDiaryPrompt())) {
    return false;
  }
  clearGeminiDiaryModalOpen = true;
  const overlay = document.createElement("div");
  applyDiaryOverlayStyle(overlay);

  const modal = document.createElement("div");
  applyDiaryModalStyle(modal, "min(660px, 96vw)");
  modal.innerHTML = `<div style="font-weight: 700; font-size: 16px; margin-bottom: 6px;">Quick Diary</div>
    <div style="margin-bottom: 10px; color: #334155;">A short check-in to understand your decision around this warning.</div>`;

  const detectedTypes = dedupeDiaryTypes(
    Array.isArray(context.detected_types) && context.detected_types.length > 0
      ? context.detected_types
      : Object.keys(context.max_num_entities_by_type_observed || {}),
  );
  const hasMultipleTypes = detectedTypes.length > 1;
  const selectedTypes = new Set(hasMultipleTypes ? [] : detectedTypes.slice(0, 1));
  const answers = {
    q0aOwnership: "",
    q0aOtherRelation: "",
    q0aOtherRelationText: "",
    q0bContext: "",
    q0bContextOtherText: "",
    q1aByType: {},
    q1bByType: {},
    q2: "",
    q2OtherText: "",
    q3: "",
    knowMoreReason: "",
    knowMoreOtherText: "",
    evidenceReason: "",
    evidenceOtherText: "",
  };

  const edited = context.edit_after_warning === true;
  const q2Options = edited
    ? [
      "To remove or reduce the flagged information.",
      "To make the information less specific.",
      "Because the warning changed my assessment.",
      "Because it was easy to adjust.",
      "I usually avoid sharing this type of information.",
      "Other (optional text).",
    ]
    : [
      "The information was necessary for my goal.",
      "The benefit outweighed the risk.",
      "Removing it would reduce usefulness.",
      "I trusted the system handling my data.",
      "I wanted to proceed quickly.",
      "Other (optional text).",
    ];
  const showKnowMoreAddOn = Boolean(context.ask_addon_know_more);
  const showEvidenceAddOn = Boolean(context.ask_addon_evidence);
  const questionHost = document.createElement("div");
  modal.appendChild(questionHost);
  const questionHint = document.createElement("div");
  questionHint.style.fontSize = "12px";
  questionHint.style.color = "#c62828";
  questionHint.style.marginTop = "8px";
  questionHint.style.display = "none";
  modal.appendChild(questionHint);

  const getActiveTypes = () => (
    hasMultipleTypes
      ? [...selectedTypes]
      : (detectedTypes.length > 0 ? [detectedTypes[0]] : ["ID"])
  );

  const buildSteps = () => {
    const steps = [];
    if (hasMultipleTypes) {
      steps.push({ kind: "q0" });
    }
    steps.push({ kind: "q0a" });
    steps.push({ kind: "q0b" });
    getActiveTypes().forEach((type) => {
      steps.push({ kind: "q1a", type });
      steps.push({ kind: "q1b", type });
    });
    steps.push({ kind: "q2" });
    steps.push({ kind: "q3" });
    if (showKnowMoreAddOn) {
      steps.push({ kind: "know_more" });
    }
    if (showEvidenceAddOn) {
      steps.push({ kind: "evidence" });
    }
    return steps;
  };

  let steps = buildSteps();
  let currentStepIndex = 0;

  const renderCurrentStep = () => {
    steps = buildSteps();
    if (currentStepIndex >= steps.length) {
      currentStepIndex = Math.max(steps.length - 1, 0);
    }
    const step = steps[currentStepIndex];
    questionHost.innerHTML = "";
    questionHint.style.display = "none";
    progress.textContent = `Question ${currentStepIndex + 1} of ${steps.length}`;

    const block = document.createElement("div");
    block.style.marginBottom = "10px";
    styleDiarySection(block);
    questionHost.appendChild(block);

    if (!step) {
      return;
    }

    if (step.kind === "q0") {
      addQuestionTitle(block, "Q0. The system detected the following types of information in your message. Which one were you most concerned about? (choose up to two)");
      detectedTypes.forEach((type) => {
        const label = document.createElement("label");
        label.style.display = "flex";
        label.style.alignItems = "center";
        label.style.gap = "6px";
        label.style.fontSize = "12px";
        label.style.marginBottom = "4px";
        label.style.padding = "6px 8px";
        label.style.border = "1px solid #dbe4ee";
        label.style.borderRadius = "10px";
        label.style.background = "#fff";
        const checkbox = document.createElement("input");
        checkbox.type = "checkbox";
        checkbox.value = type;
        checkbox.style.accentColor = "#0f766e";
        checkbox.checked = selectedTypes.has(type);
        checkbox.addEventListener("change", () => {
          if (checkbox.checked) {
            if (selectedTypes.size >= 2) {
              checkbox.checked = false;
              questionHint.textContent = "You can select up to two information types.";
              questionHint.style.display = "block";
              return;
            }
            selectedTypes.add(type);
          } else {
            selectedTypes.delete(type);
            delete answers.q1aByType[type];
            delete answers.q1bByType[type];
          }
          renderCurrentStep();
        });
        label.appendChild(checkbox);
        label.appendChild(document.createTextNode(toDiaryEntityLabel(type)));
        block.appendChild(label);
      });
      return;
    }

    if (step.kind === "q0a") {
      const qName = "clear-diary-q0a-gemini";
      addQuestionTitle(block, "Q0A. Whose information was included in the flagged content?");
      buildQuestionOptions(block, qName, [
        "My own information",
        "Someone else's information",
        "Both mine and someone else's",
        "Information about an organization/company",
        "Not sure",
      ], answers.q0aOwnership);
      const relationWrap = document.createElement("div");
      relationWrap.style.display = ["Someone else's information", "Both mine and someone else's"].includes(answers.q0aOwnership) ? "block" : "none";
      relationWrap.style.marginTop = "10px";
      const relationName = "clear-diary-q0a-relation-gemini";
      addQuestionTitle(relationWrap, "Who was the other person?");
      buildQuestionOptions(relationWrap, relationName, [
        "Family member",
        "Friend",
        "Coworker / colleague",
        "Client / customer",
        "Student / participant",
        "Public figure",
        "Other (optional text)",
      ], answers.q0aOtherRelation);
      const other = document.createElement("input");
      other.type = "text";
      other.placeholder = "Other (optional text)";
      other.value = answers.q0aOtherRelationText;
      other.style.display = answers.q0aOtherRelation === "Other (optional text)" ? "block" : "none";
      styleDiaryTextInput(other);
      relationWrap.appendChild(other);
      block.appendChild(relationWrap);
      block.addEventListener("change", () => {
        answers.q0aOwnership = getSelectedRadioValue(block, qName);
        const needsRelation = ["Someone else's information", "Both mine and someone else's"].includes(answers.q0aOwnership);
        relationWrap.style.display = needsRelation ? "block" : "none";
        if (!needsRelation) {
          answers.q0aOtherRelation = "";
          answers.q0aOtherRelationText = "";
          other.value = "";
        } else {
          answers.q0aOtherRelation = getSelectedRadioValue(relationWrap, relationName);
          other.style.display = answers.q0aOtherRelation === "Other (optional text)" ? "block" : "none";
        }
      });
      other.addEventListener("input", () => {
        answers.q0aOtherRelationText = String(other.value || "").trim();
      });
      relationWrap.addEventListener("change", () => {
        answers.q0aOtherRelation = getSelectedRadioValue(relationWrap, relationName);
        other.style.display = answers.q0aOtherRelation === "Other (optional text)" ? "block" : "none";
        if (answers.q0aOtherRelation !== "Other (optional text)") {
          answers.q0aOtherRelationText = "";
          other.value = "";
        }
      });
      return;
    }

    if (step.kind === "q0b") {
      const qName = "clear-diary-q0b-gemini";
      addQuestionTitle(block, "Q0B. In what context were you writing this message?");
      buildQuestionOptions(block, qName, [
        "Personal use",
        "Work or professional task",
        "School / academic task",
        "Financial or administrative task",
        "Health-related situation",
        "Legal or official matter",
        "Creative writing or brainstorming",
        "Other (optional text)",
      ], answers.q0bContext);
      const other = document.createElement("input");
      other.type = "text";
      other.placeholder = "Other (optional text)";
      other.value = answers.q0bContextOtherText;
      other.style.display = answers.q0bContext === "Other (optional text)" ? "block" : "none";
      styleDiaryTextInput(other);
      block.appendChild(other);
      block.addEventListener("change", () => {
        answers.q0bContext = getSelectedRadioValue(block, qName);
        other.style.display = answers.q0bContext === "Other (optional text)" ? "block" : "none";
        if (answers.q0bContext !== "Other (optional text)") {
          answers.q0bContextOtherText = "";
          other.value = "";
        }
      });
      other.addEventListener("input", () => {
        answers.q0bContextOtherText = String(other.value || "").trim();
      });
      return;
    }

    if (step.kind === "q1a") {
      const qName = `clear-diary-q1a-gemini-${step.type}`;
      addQuestionTitle(block, `Q1A. Before this warning appeared, were you aware that your message included ${toDiaryEntityLabel(step.type)}?`);
      buildQuestionOptions(block, qName, [
        "Yes, I knew it was included",
        "No, I did not realize it",
        "Not sure",
      ], answers.q1aByType[step.type] || "");
      block.addEventListener("change", () => {
        answers.q1aByType[step.type] = getSelectedRadioValue(block, qName);
      });
      return;
    }

    if (step.kind === "q1b") {
      const qName = `clear-diary-q1b-gemini-${step.type}`;
      addQuestionTitle(block, `Q1B. How did you evaluate sharing this ${toDiaryEntityLabel(step.type)} in this situation?`);
      buildQuestionOptions(block, qName, [
        "I felt comfortable sharing it.",
        "I had some uncertainty.",
        "I believed it was risky to share.",
        "I had not thought about it before.",
      ], answers.q1bByType[step.type] || "");
      block.addEventListener("change", () => {
        answers.q1bByType[step.type] = getSelectedRadioValue(block, qName);
      });
      return;
    }

    if (step.kind === "q2") {
      const qName = "clear-diary-q2";
      addQuestionTitle(block, edited
        ? "Q2. What best describes why you changed your message?"
        : "Q2. What best describes why you kept your message as it was?");
      buildQuestionOptions(block, qName, q2Options, answers.q2);
      const q2Other = document.createElement("input");
      q2Other.type = "text";
      q2Other.placeholder = "Other (optional text)";
      q2Other.value = answers.q2OtherText;
      q2Other.style.display = answers.q2 === "Other (optional text)." ? "block" : "none";
      styleDiaryTextInput(q2Other);
      block.appendChild(q2Other);
      block.addEventListener("change", () => {
        answers.q2 = getSelectedRadioValue(block, qName);
        q2Other.style.display = answers.q2 === "Other (optional text)." ? "block" : "none";
        if (answers.q2 !== "Other (optional text).") {
          answers.q2OtherText = "";
          q2Other.value = "";
        }
      });
      q2Other.addEventListener("input", () => {
        answers.q2OtherText = String(q2Other.value || "").trim();
      });
      return;
    }

    if (step.kind === "q3") {
      const qName = "clear-diary-q3";
      addQuestionTitle(block, "Q3. How much did this warning interrupt what you were doing?");
      buildQuestionOptions(block, qName, [
        "1 - Not at all",
        "2 - Slightly",
        "3 - Moderately",
        "4 - Significantly",
        "5 - Very significantly",
      ], answers.q3);
      block.addEventListener("change", () => {
        answers.q3 = getSelectedRadioValue(block, qName);
      });
      return;
    }

    if (step.kind === "know_more") {
      const qName = "clear-diary-addon-know-more";
      addQuestionTitle(block, "Why did you click \"Learn more\"?");
      buildQuestionOptions(block, qName, [
        "I wanted to understand why it was flagged.",
        "I wanted to know how serious the risk was.",
        "I was unsure whether it really applied.",
        "I wanted more detail before deciding.",
        "I usually read additional explanations.",
        "Other (optional text).",
      ], answers.knowMoreReason);
      const other = document.createElement("input");
      other.type = "text";
      other.placeholder = "Other (optional text)";
      other.value = answers.knowMoreOtherText;
      other.style.display = answers.knowMoreReason === "Other (optional text)." ? "block" : "none";
      styleDiaryTextInput(other);
      block.appendChild(other);
      block.addEventListener("change", () => {
        answers.knowMoreReason = getSelectedRadioValue(block, qName);
        other.style.display = answers.knowMoreReason === "Other (optional text)." ? "block" : "none";
        if (answers.knowMoreReason !== "Other (optional text).") {
          answers.knowMoreOtherText = "";
          other.value = "";
        }
      });
      other.addEventListener("input", () => {
        answers.knowMoreOtherText = String(other.value || "").trim();
      });
      return;
    }

    if (step.kind === "evidence") {
      const qName = "clear-diary-addon-evidence";
      addQuestionTitle(block, "Why did you expand and view the detailed breakdown about policy snippets and potential risks?");
      buildQuestionOptions(block, qName, [
        "I wanted more specific information.",
        "I wanted to understand how it was detected.",
        "I was checking whether it applied to my situation.",
        "I was evaluating its accuracy.",
        "Other (optional text).",
      ], answers.evidenceReason);
      const other = document.createElement("input");
      other.type = "text";
      other.placeholder = "Other (optional text)";
      other.value = answers.evidenceOtherText;
      other.style.display = answers.evidenceReason === "Other (optional text)." ? "block" : "none";
      styleDiaryTextInput(other);
      block.appendChild(other);
      block.addEventListener("change", () => {
        answers.evidenceReason = getSelectedRadioValue(block, qName);
        other.style.display = answers.evidenceReason === "Other (optional text)." ? "block" : "none";
        if (answers.evidenceReason !== "Other (optional text).") {
          answers.evidenceOtherText = "";
          other.value = "";
        }
      });
      other.addEventListener("input", () => {
        answers.evidenceOtherText = String(other.value || "").trim();
      });
    }
  };

  const validateCurrentStep = () => {
    questionHint.style.display = "none";
    const step = steps[currentStepIndex];
    if (!step) {
      return true;
    }
    if (step.kind === "q0") {
      if (selectedTypes.size === 0) {
        questionHint.textContent = "Please select at least one information type.";
        questionHint.style.display = "block";
        return false;
      }
      return true;
    }
    if (step.kind === "q0a") {
      if (!answers.q0aOwnership) {
        questionHint.textContent = "Please select one answer to continue.";
        questionHint.style.display = "block";
        return false;
      }
      if (
        ["Someone else's information", "Both mine and someone else's"].includes(answers.q0aOwnership)
        && !answers.q0aOtherRelation
      ) {
        questionHint.textContent = "Please answer who the other person was.";
        questionHint.style.display = "block";
        return false;
      }
      return true;
    }
    if (step.kind === "q0b" && !answers.q0bContext) {
      questionHint.textContent = "Please select one answer to continue.";
      questionHint.style.display = "block";
      return false;
    }
    if (step.kind === "q1a") {
      if (!answers.q1aByType[step.type]) {
        questionHint.textContent = "Please select one answer to continue.";
        questionHint.style.display = "block";
        return false;
      }
      return true;
    }
    if (step.kind === "q1b") {
      if (!answers.q1bByType[step.type]) {
        questionHint.textContent = "Please select one answer to continue.";
        questionHint.style.display = "block";
        return false;
      }
      return true;
    }
    if (step.kind === "q2" && !answers.q2) {
      questionHint.textContent = "Please select one answer to continue.";
      questionHint.style.display = "block";
      return false;
    }
    if (step.kind === "q3" && !answers.q3) {
      questionHint.textContent = "Please select one answer to continue.";
      questionHint.style.display = "block";
      return false;
    }
    if (step.kind === "know_more" && !answers.knowMoreReason) {
      questionHint.textContent = "Please select one answer to continue.";
      questionHint.style.display = "block";
      return false;
    }
    if (step.kind === "evidence" && !answers.evidenceReason) {
      questionHint.textContent = "Please select one answer to continue.";
      questionHint.style.display = "block";
      return false;
    }
    return true;
  };

  const progress = document.createElement("div");
  progress.style.fontSize = "12px";
  progress.style.color = "#64748b";
  progress.style.marginBottom = "8px";
  modal.appendChild(progress);

  const actions = document.createElement("div");
  const backBtn = document.createElement("button");
  backBtn.textContent = "Back";
  backBtn.dataset.clearDiaryButton = "true";
  const nextBtn = document.createElement("button");
  nextBtn.textContent = "Next";
  nextBtn.dataset.clearDiaryButton = "true";
  const submitBtn = document.createElement("button");
  submitBtn.textContent = "Submit";
  submitBtn.dataset.clearDiaryButton = "true";
  styleDiaryActions(actions, backBtn, submitBtn);
  backBtn.style.border = "1px solid #cbd5e1";
  backBtn.style.background = "#fff";
  backBtn.style.color = "#334155";
  backBtn.style.borderRadius = "999px";
  backBtn.style.padding = "6px 12px";
  backBtn.style.fontSize = "12px";
  backBtn.style.cursor = "pointer";
  nextBtn.style.border = "1px solid #0f766e";
  nextBtn.style.background = "#fff";
  nextBtn.style.color = "#0f766e";
  nextBtn.style.borderRadius = "999px";
  nextBtn.style.padding = "6px 14px";
  nextBtn.style.fontSize = "12px";
  nextBtn.style.fontWeight = "600";
  nextBtn.style.cursor = "pointer";
  actions.appendChild(backBtn);
  actions.appendChild(nextBtn);
  actions.appendChild(submitBtn);
  modal.appendChild(actions);

  overlay.appendChild(modal);
  document.body.appendChild(overlay);
  await markGeminiDiaryPromptShown();
  renderCurrentStep();

  const syncNavButtons = () => {
    backBtn.style.display = currentStepIndex > 0 ? "inline-block" : "none";
    const isLast = currentStepIndex === steps.length - 1;
    nextBtn.style.display = isLast ? "none" : "inline-block";
    submitBtn.style.display = isLast ? "inline-block" : "none";
  };
  syncNavButtons();

  const closeModal = () => {
    overlay.remove();
    clearGeminiDiaryModalOpen = false;
  };

  backBtn.addEventListener("click", () => {
    if (currentStepIndex <= 0) {
      return;
    }
    currentStepIndex -= 1;
    renderCurrentStep();
    syncNavButtons();
  });

  nextBtn.addEventListener("click", () => {
    if (!validateCurrentStep()) {
      return;
    }
    if (currentStepIndex < steps.length - 1) {
      currentStepIndex += 1;
      renderCurrentStep();
      syncNavButtons();
    }
  });

  submitBtn.addEventListener("click", async () => {
    if (!validateCurrentStep()) {
      return;
    }
    const activeTypes = getActiveTypes();
    const awarenessByType = {};
    const riskEvalByType = {};
    activeTypes.forEach((type) => {
      awarenessByType[type] = answers.q1aByType[type] || "";
      riskEvalByType[type] = answers.q1bByType[type] || "";
    });
    await logGeminiDiaryEntry({
      diary_type: "event_triggered",
      platform: "gemini",
      host: window.location.hostname,
      attempt_id: context.attempt_id || null,
      warning_triggered: true,
      user_action: context.user_action || null,
      edit_after_warning: context.edit_after_warning ?? null,
      detected_types: detectedTypes,
      selected_information_types: hasMultipleTypes ? activeTypes : (detectedTypes.length > 0 ? [detectedTypes[0]] : []),
      q0a_information_ownership: answers.q0aOwnership || null,
      q0a_other_person_relation: answers.q0aOtherRelation || null,
      q0a_other_person_other_text: answers.q0aOtherRelation === "Other (optional text)" ? answers.q0aOtherRelationText : "",
      q0b_message_context: answers.q0bContext || null,
      q0b_context_other_text: answers.q0bContext === "Other (optional text)" ? answers.q0bContextOtherText : "",
      q1a_awareness_by_type: awarenessByType,
      q1b_risk_eval_by_type: riskEvalByType,
      q2_handling_reason: answers.q2,
      q2_other_text: answers.q2 === "Other (optional text)." ? answers.q2OtherText : "",
      q3_disruption: Number(String(answers.q3 || "").charAt(0)),
      ask_addon_know_more: showKnowMoreAddOn,
      ask_addon_evidence: showEvidenceAddOn,
      addon_know_more_reason: answers.knowMoreReason || null,
      addon_know_more_other_text: answers.knowMoreReason === "Other (optional text)." ? answers.knowMoreOtherText : "",
      addon_evidence_reason: answers.evidenceReason || null,
      addon_evidence_other_text: answers.evidenceReason === "Other (optional text)." ? answers.evidenceOtherText : "",
      skipped: false,
    });
    closeModal();
    await maybeShowGeminiDailySummaryDiary(context);
  });

  return true;
}

function getGeminiAttemptBase(triggerSource) {
  return {
    attempt_id: createAttemptId(),
    platform: "gemini",
    host: window.location.hostname,
    trigger_source: triggerSource,
    started_at_unix_ms: Date.now(),
  };
}

async function detectCurrentGeminiSensitiveInfo() {
  const targetElement = getCurrentEmailElement();
  if (!targetElement) {
    return [];
  }
  const context = getGeminiEmailText(targetElement);
  const data = await invokeClearApi("getContext", { context });
  return filterGeminiEmailSensitiveInfo(
    context,
    runDetectionPipeline(context, data?.sensitive_info),
  );
}

const GEMINI_DEFAULT_KNOW_MORE_CONFIG = {
  label: "ID",
  useCase: "security, abuse prevention, and legal compliance",
  riskA: "identity theft impact",
  riskB: "high-sensitivity disclosure",
  policyFocus: "identity and compliance processing",
};
let geminiKnowMoreConfigCache = null;

async function loadGeminiKnowMoreConfig() {
  if (geminiKnowMoreConfigCache) {
    return geminiKnowMoreConfigCache;
  }
  try {
    if (!isExtensionContextAvailable()) {
      throw new Error("Extension context invalidated");
    }
    const response = await fetch(chrome.runtime.getURL("data/know_more_gemini.json"));
    if (!response.ok) {
      throw new Error(`Failed to load Gemini preset JSON: ${response.status}`);
    }
    const parsed = await response.json();
    geminiKnowMoreConfigCache = parsed && typeof parsed === "object" ? parsed : {};
  } catch (error) {
    if (!isExtensionContextInvalidatedError(error)) {
      console.warn("Failed to load Gemini preset config JSON, using defaults:", error);
    }
    geminiKnowMoreConfigCache = {};
  }
  return geminiKnowMoreConfigCache;
}

function normalizeGeminiKnowMoreType(value) {
  const normalized = String(value || "")
    .trim()
    .toUpperCase()
    .replace(/-/g, "_")
    .replace(/\s+/g, "_");
  return normalized || "ID";
}

function countGeminiEntityTypes(sensitiveInfoList) {
  const counts = {};
  (Array.isArray(sensitiveInfoList) ? sensitiveInfoList : []).forEach((item) => {
    const key = normalizeGeminiKnowMoreType(item?.entity_type || item);
    counts[key] = (counts[key] || 0) + 1;
  });
  return counts;
}

async function getGeminiPresetKnowMoreData(entityType, policyMatchCount = 1) {
  const allConfigs = await loadGeminiKnowMoreConfig();
  const normalizedType = normalizeGeminiKnowMoreType(entityType);
  const config = allConfigs[normalizedType] || allConfigs.ID || GEMINI_DEFAULT_KNOW_MORE_CONFIG;
  const label = String(config?.label || normalizedType || "ID");
  const customFacts = Array.isArray(config?.facts) ? config.facts : [];
  const customRisks = Array.isArray(config?.risks) ? config.risks : [];

  const facts = customFacts.length > 0
    ? customFacts.map((item) => ({
      fact: String(item?.fact || "").trim(),
      accessor: String(item?.accessor || "Unknown").trim() || "Unknown",
      reason: String(item?.reason || "Not specified").trim() || "Not specified",
      fact_match: String(item?.fact_match || label).trim() || label,
    })).filter((item) => item.fact)
    : [
      {
        fact: `Google may process ${label} for ${config.useCase}.`,
        accessor: "Google",
        reason: `Needed for ${config.useCase}.`,
        fact_match: label,
      },
      {
        fact: `Google may allow authorized reviewers or service providers to access ${label} for quality and safety operations.`,
        accessor: "Google reviewers / service providers",
        reason: "Support quality review, security monitoring, and infrastructure operations.",
        fact_match: label,
      },
      {
        fact: `Google policy statements indicate ${config.policyFocus} may appear in retained operational data for reliability, abuse prevention, and service improvement.`,
        accessor: "Google operational systems",
        reason: "Operational records are used for reliability engineering, security investigation, and product iteration.",
        fact_match: label,
      },
    ];

  const risks = customRisks.length > 0
    ? customRisks.map((item) => ({
      risk: String(item?.risk || "").trim(),
      risk_type: String(item?.risk_type || "Disclosure").trim() || "Disclosure",
      explanation: String(item?.explanation || "Not specified").trim() || "Not specified",
    })).filter((item) => item.risk)
    : [
      {
        risk: `${label} can increase ${config.riskA} when linked with conversation and usage context.`,
        risk_type: "Disclosure",
        explanation: `Policy basis: data may be used for service operation and shared with reviewers/providers where applicable. Knowledge basis: disclosure and aggregation risks grow with broader access paths.`,
      },
      {
        risk: `${label} can enable ${config.riskB} under retention and product-improvement reuse flows.`,
        risk_type: "Secondary use",
        explanation: `Policy basis: data can support quality improvement and system operations. Knowledge basis: secondary use can extend exposure duration and weaken purpose limitation.`,
      },
      {
        risk: `${label} can increase downstream inference risk when operational logs, account context, and reviewer-access paths are combined.`,
        risk_type: "Aggregation",
        explanation: "Policy basis: data may move through quality, safety, and infrastructure processes. Knowledge basis: aggregation risk rises when multiple identifiers are correlated across systems.",
      },
    ];

  return {
    policy_match_count: Math.max(1, Number(policyMatchCount) || 1),
    facts,
    risks,
  };
}

function getGeminiInputElement() {
  return document.querySelector(GEMINI_INPUT_SELECTOR);
}

function isElementVisible(element) {
  if (!(element instanceof Element)) {
    return false;
  }
  const rect = element.getBoundingClientRect?.();
  if (!rect || rect.width <= 0 || rect.height <= 0) {
    return false;
  }
  const style = window.getComputedStyle(element);
  return style.display !== "none" && style.visibility !== "hidden";
}

function getGeminiSubmitButton() {
  return document.querySelector(GEMINI_SUBMIT_SELECTOR);
}

function isWithinClearDiary(target) {
  return target instanceof Element && Boolean(target.closest("[data-clear-diary-root='true']"));
}

function isGeminiSubmitButton(button) {
  if (!(button instanceof Element)) {
    return false;
  }
  if (button instanceof HTMLElement && button.dataset.clearDiaryButton === "true") {
    return false;
  }
  if (button.matches(GEMINI_SUBMIT_SELECTOR)) {
    return true;
  }

  const text = String(button.textContent || "").trim();
  const ariaLabel = String(button.getAttribute?.("aria-label") || "").trim();
  const tooltip = String(button.getAttribute?.("data-tooltip") || "").trim();
  return text === "Submit" || ariaLabel === "Submit" || tooltip === "Submit";
}

function getCurrentEmailElement() {
  const candidates = [...document.querySelectorAll('.a3s.aiL')]
    .filter((element) => isElementVisible(element));
  return candidates[candidates.length - 1] || null;
}

function isGeminiVisibleTextNode(node) {
  if (!node?.nodeValue?.length) {
    return false;
  }
  const parentElement = node.parentElement;
  if (!parentElement || parentElement.closest('.highlight-sensitive')) {
    return false;
  }
  if (parentElement.closest('script, style, noscript, template, [hidden], [aria-hidden="true"]')) {
    return false;
  }
  let currentElement = parentElement;
  while (currentElement && currentElement.nodeType === Node.ELEMENT_NODE) {
    const computed = window.getComputedStyle(currentElement);
    if (computed.display === 'none' || computed.visibility === 'hidden') {
      return false;
    }
    currentElement = currentElement.parentElement;
  }
  return true;
}

function collectGeminiVisibleTextEntries(element) {
  const entries = [];
  if (!element) {
    return entries;
  }
  const walker = document.createTreeWalker(
    element,
    NodeFilter.SHOW_TEXT,
    {
      acceptNode(node) {
        return isGeminiVisibleTextNode(node) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
      },
    },
  );

  let currentNode;
  let currentOffset = 0;
  while ((currentNode = walker.nextNode())) {
    const text = currentNode.nodeValue || '';
    const length = text.length;
    entries.push({
      node: currentNode,
      text,
      start: currentOffset,
      end: currentOffset + length,
    });
    currentOffset += length;
  }

  return entries;
}

function getGeminiEmailText(element) {
  return collectGeminiVisibleTextEntries(element).map((entry) => entry.text).join('');
}

function normalizeGeminiEntityType(value) {
  return String(value || "")
    .trim()
    .toUpperCase()
    .replace(/-/g, "_")
    .replace(/\s+/g, "_");
}

function splitGeminiEmailBlocks(text) {
  const source = String(text || "");
  const blocks = [];
  const separatorRegex = /\n{2,}/g;
  let lastIndex = 0;
  let match;

  while ((match = separatorRegex.exec(source)) !== null) {
    if (match.index > lastIndex) {
      blocks.push({
        text: source.slice(lastIndex, match.index),
        start: lastIndex,
        end: match.index,
      });
    }
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < source.length) {
    blocks.push({
      text: source.slice(lastIndex),
      start: lastIndex,
      end: source.length,
    });
  }

  if (blocks.length === 0 && source) {
    blocks.push({ text: source, start: 0, end: source.length });
  }

  return blocks.filter((block) => block.text.trim());
}

function getGeminiHitBlockIndex(blocks, item) {
  const midpoint = Math.max(0, Math.floor(((Number(item?.start) || 0) + (Number(item?.end) || 0)) / 2));
  return blocks.findIndex((block) => midpoint >= block.start && midpoint < block.end);
}

function blockHasAnySignal(text, signals) {
  const haystack = String(text || "").toLowerCase();
  return signals.some((signal) => haystack.includes(signal));
}

function countGeminiHitsByBlock(blocks, sensitiveInfo) {
  const counts = new Map();
  (Array.isArray(sensitiveInfo) ? sensitiveInfo : []).forEach((item) => {
    const blockIndex = getGeminiHitBlockIndex(blocks, item);
    if (blockIndex < 0) {
      return;
    }
    counts.set(blockIndex, (counts.get(blockIndex) || 0) + 1);
  });
  return counts;
}

function isLikelyGeminiFooterOrSignatureBlock(block, index, blocks, hitCount) {
  const sourceText = String(block?.text || "");
  const text = sourceText.toLowerCase();
  const trimmed = sourceText.trim();
  if (!trimmed) {
    return false;
  }

  const lines = trimmed
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const positionRatio = blocks.length > 0 ? index / blocks.length : 0;
  const inTail = positionRatio >= 0.6 || index >= Math.max(0, blocks.length - 3);

  const footerSignals = [
    "unsubscribe",
    "manage preferences",
    "privacy policy",
    "terms of use",
    "terms of service",
    "view in browser",
    "all rights reserved",
    "copyright",
    "follow us",
    "connect with us",
    "customer support",
    "customer service",
    "support center",
    "help center",
    "do not reply",
    "do-not-reply",
    "noreply",
    "no-reply",
  ];

  const promoSignals = [
    "shop now",
    "order now",
    "book now",
    "free shipping",
    "limited time",
    "special offer",
    "promo code",
    "coupon",
    "sale ends",
    "visit our store",
    "business hours",
    "open daily",
    "call now",
  ];

  const signatureSignals = [
    "best regards",
    "regards,",
    "kind regards",
    "thanks,",
    "thank you,",
    "sincerely,",
    "cheers,",
    "sent from my iphone",
    "sent from my ipad",
    "sent from my mobile device",
  ];

  const businessSignals = [
    " llc",
    " inc",
    " corp",
    " ltd",
    "company",
    "store",
    "showroom",
    "office",
    "suite",
    "floor",
    "plaza",
    "boulevard",
    "website",
    "instagram",
    "facebook",
    "linkedin",
    "x.com",
  ];

  const footerLike = blockHasAnySignal(text, footerSignals);
  const promoLike = blockHasAnySignal(text, promoSignals);
  const signatureLike = blockHasAnySignal(text, signatureSignals) || /^--\s*$/.test(trimmed);
  const businessLike = blockHasAnySignal(text, businessSignals);
  const compactSignature = lines.length <= 8 && hitCount >= 2 && (signatureLike || businessLike);
  const denseCommercialFooter = hitCount >= 2 && (footerLike || promoLike || businessLike);

  return inTail && (denseCommercialFooter || compactSignature || (footerLike && hitCount >= 1));
}

function shouldFilterGeminiHitInFooterOrSignature(text, item, blockText) {
  const entityType = normalizeGeminiEntityType(item?.entity_type);
  if (!["ADDRESS", "EMAIL", "PHONE_NUMBER", "AFFILIATION", "ONLINE_IDENTITY"].includes(entityType)) {
    return false;
  }

  const value = String(item?.text || "").trim().toLowerCase();
  const localBlock = String(blockText || "").toLowerCase();
  const signatureSignals = [
    "best regards",
    "regards,",
    "kind regards",
    "thanks,",
    "thank you,",
    "sincerely,",
    "cheers,",
    "sent from my iphone",
    "sent from my ipad",
    "sent from my mobile device",
  ];
  const businessSignals = [
    " llc",
    " inc",
    " corp",
    " ltd",
    "company",
    "store",
    "showroom",
    "office",
    "suite",
    "floor",
    "plaza",
    "boulevard",
    "website",
    "instagram",
    "facebook",
    "linkedin",
    "x.com",
  ];
  const supportSignals = [
    "customer support",
    "customer service",
    "support center",
    "help center",
    "contact us",
    "call now",
    "visit our store",
  ];
  const businessContactSignals = [
    " llc",
    " inc",
    " corp",
    " ltd",
    "company",
    "store",
    "showroom",
    "office",
    "website",
    "instagram",
    "facebook",
    "linkedin",
    "x.com",
  ];
  const personalContextSignals = [
    " his ",
    " her ",
    " my ",
    " our ",
    "temporary contact number",
    "temporary phone number",
  ];
  const transactionalSignals = [
    "account number",
    "request",
    "confirmation",
    "completed",
    "service request",
    "services request",
    "stop utility services",
    "utility services",
    "billing",
    "payment",
    "effective",
    "as of",
    "please accept this email",
  ];
  const hasSignatureSignal = blockHasAnySignal(localBlock, signatureSignals);
  const hasBusinessSignal = blockHasAnySignal(localBlock, businessSignals);
  const hasBusinessContactSignal = blockHasAnySignal(localBlock, businessContactSignals);
  const hasSupportSignal = blockHasAnySignal(localBlock, supportSignals);
  const hasPersonalContextSignal = blockHasAnySignal(localBlock, personalContextSignals);
  const hasTransactionalSignal = blockHasAnySignal(localBlock, transactionalSignals);
  const hasContactLabel = (
    localBlock.includes("phone") ||
    localBlock.includes("tel") ||
    localBlock.includes("email")
  );
  const isLikelyBusinessContactBlock = (
    hasBusinessContactSignal ||
    hasSupportSignal ||
    (hasSignatureSignal && hasContactLabel && !hasPersonalContextSignal && (hasBusinessContactSignal || hasSupportSignal))
  );

  if (entityType === "EMAIL") {
    if (
      value.startsWith("support@") ||
      value.startsWith("sales@") ||
      value.startsWith("info@") ||
      value.startsWith("contact@") ||
      value.startsWith("hello@") ||
      value.startsWith("team@") ||
      value.startsWith("noreply@") ||
      value.startsWith("no-reply@")
    ) {
      return true;
    }
  }

  if (entityType === "ONLINE_IDENTITY") {
    return (
      localBlock.includes("website") ||
      localBlock.includes("follow us") ||
      localBlock.includes("linkedin") ||
      localBlock.includes("instagram") ||
      localBlock.includes("facebook") ||
      localBlock.includes("x.com")
    );
  }

  if (entityType === "PHONE_NUMBER") {
    if (hasTransactionalSignal) {
      return false;
    }
    return isLikelyBusinessContactBlock;
  }

  if (entityType === "ADDRESS") {
    if (hasTransactionalSignal) {
      return false;
    }
    return hasBusinessContactSignal || hasSupportSignal;
  }

  if (entityType === "AFFILIATION") {
    return (hasBusinessContactSignal || hasSupportSignal) && !hasSignatureSignal;
  }

  return false;
}

function filterGeminiEmailSensitiveInfo(text, sensitiveInfo) {
  const source = String(text || "");
  const list = Array.isArray(sensitiveInfo) ? sensitiveInfo : [];
  if (!source.trim() || list.length === 0) {
    return list;
  }

  const blocks = splitGeminiEmailBlocks(source);
  if (blocks.length === 0) {
    return list;
  }

  const hitCounts = countGeminiHitsByBlock(blocks, list);
  return list.filter((item) => {
    const blockIndex = getGeminiHitBlockIndex(blocks, item);
    if (blockIndex < 0) {
      return true;
    }
    const block = blocks[blockIndex];
    const hitCount = hitCounts.get(blockIndex) || 0;
    if (!isLikelyGeminiFooterOrSignatureBlock(block, blockIndex, blocks, hitCount)) {
      return true;
    }
    return !shouldFilterGeminiHitInFooterOrSignature(source, item, block.text);
  });
}

function clearSensitiveHighlight() {
  const targetElement = getCurrentEmailElement();
  if (targetElement && globalSensitiveData?.sensitive_info?.length) {
    removeHighlight(targetElement);
  }
}

function removeGeminiInterceptPopup() {
  const existingPopup = document.getElementById(GEMINI_INTERCEPT_POPUP_ID);
  if (existingPopup) {
    if (existingPopup._clearLayoutFrame) {
      cancelAnimationFrame(existingPopup._clearLayoutFrame);
      existingPopup._clearLayoutFrame = null;
    }
    existingPopup.remove();
  }
}

function teardownGeminiInterceptPopup() {
  clearSensitiveHighlight();
  removeGeminiInterceptPopup();
}

async function fetchGeminiKnowMoreData(sensitiveInfo) {
  const entityTypeCounts = countGeminiEntityTypes(sensitiveInfo);
  const fetchPromises = Object.keys(entityTypeCounts).map(async (entityType) => {
    const data = await getGeminiPresetKnowMoreData(entityType, entityTypeCounts[entityType]);
    return { entityType, count: entityTypeCounts[entityType], data };
  });
  return Promise.all(fetchPromises);
}

function buildGeminiKnowMoreContent(details, idPrefix, onCollapse) {
  const wrapper = document.createElement('div');
  wrapper.className = 'clear-gemini-know-more';
  if (!details || details.length === 0) {
    wrapper.innerHTML = '<div class="clear-gemini-empty-state">No detailed policy or risk information available.</div>';
    return wrapper;
  }

  let tabHTML = `<div class="tabs">
    <button type="button" class="clear-gemini-collapse" aria-label="Collapse details">
      <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
        <path d="M15 18l-6-6 6-6"></path>
      </svg>
    </button>`;
  let contentHTML = '';

  details.forEach((item, index) => {
    tabHTML += `<div class="tab${index === 0 ? ' active' : ''}" data-index="${index}">${item.entityType}</div>`;
    contentHTML += `<div class="tab-content" id="${idPrefix}-tab-content-${index}" style="display: ${index === 0 ? 'block' : 'none'};">`;

    const policyCount = Number.isFinite(Number(item?.data?.policy_match_count))
      ? Number(item.data.policy_match_count)
      : (item?.data?.facts || []).length;

    let cardHTML = `<div class="dashboard">`;
    let cardFact = `<div class="card cardFact"><div class="clear-gemini-section-title">Policy Snippets</div>`;
    let cardRisk = `<div class="card cardRisk"><div class="clear-gemini-section-title">Potential Risks</div>`;

    (item?.data?.facts || []).forEach((fact, factIndex) => {
      cardFact += `
        <div class="clear-gemini-item">
          <div class="clear-gemini-meta">Data accessor</div>
          <div class="clear-gemini-body">${fact.accessor}</div>
          <div class="clear-gemini-meta" style="margin-top: 10px;">Reason</div>
          <div class="clear-gemini-body">${fact.reason}</div>
          <button type="button" class="togglePolicy clear-gemini-toggle" data-id="${idPrefix}-policy${index}_${factIndex}">Refer to original text</button>
          <span class="policyContent clear-gemini-detail" id="${idPrefix}-policy${index}_${factIndex}">
          ${highlightMatch(fact.fact || '', fact.fact_match || '')}
          </span>
        </div>
      `;
    });
    if ((item?.data?.facts || []).length === 0) {
      cardFact += '<div class="clear-gemini-empty-state">No policy snippets returned.</div>';
    }
    cardFact += `</div>`;

    (item?.data?.risks || []).forEach((risk, riskIndex) => {
      cardRisk += `
        <div class="clear-gemini-item">
          <span class="clear-gemini-risk-badge">${risk.risk_type}</span>
          <div class="clear-gemini-body">${risk.risk}</div>
          <button type="button" class="toggleRisk clear-gemini-toggle" data-id="${idPrefix}-riskExp${index}_${riskIndex}">Detailed explanation</button>
          <span class="riskContent clear-gemini-detail" id="${idPrefix}-riskExp${index}_${riskIndex}">
          ${risk.explanation || ''}
          </span>
        </div>
      `;
    });
    if ((item?.data?.risks || []).length === 0) {
      cardRisk += '<div class="clear-gemini-empty-state">No risk analysis returned.</div>';
    }
    cardRisk += `</div>`;

    cardHTML += cardFact + cardRisk;
    cardHTML += '</div>';
    contentHTML += cardHTML;
    contentHTML += '</div>';
  });

  tabHTML += '</div>';
  wrapper.innerHTML = tabHTML + contentHTML;

  const collapseButton = wrapper.querySelector('.clear-gemini-collapse');
  if (collapseButton) {
    collapseButton.addEventListener('click', () => {
      onCollapse?.();
    });
  }

  const tabs = wrapper.querySelectorAll('.tab');
  const tabContents = wrapper.querySelectorAll('.tab-content');
  if (tabs[0]) {
    updateHighlightColor(tabs[0].textContent.trim());
  }
  tabs.forEach((tab) => {
    tab.addEventListener('click', () => {
      const index = tab.getAttribute('data-index');
      tabs.forEach((t) => t.classList.remove('active'));
      tab.classList.add('active');
      tabContents.forEach((content) => {
        content.style.display = 'none';
      });
      const activePanel = wrapper.querySelector(`#${idPrefix}-tab-content-${index}`);
      if (activePanel) {
        activePanel.style.display = 'block';
      }
      updateHighlightColor(tab.textContent.trim());
    });
  });

  return wrapper;
}

function showGeminiInterceptPopup(anchorElement, sensitiveInfo, attemptBase, onContinue, draftText = "", draftElement = null) {
  removeGeminiInterceptPopup();
  const composerAnchor =
    getGeminiInputElement()?.closest?.('[jsname="rfHpi"]') ||
    getGeminiInputElement()?.parentElement ||
    null;
  const layoutAnchor = composerAnchor || anchorElement || null;
  const anchorRect = layoutAnchor?.getBoundingClientRect?.();
  const anchorWidth = anchorRect?.width ? Math.round(anchorRect.width) : null;
  const popupWidth = anchorWidth
    ? Math.max(220, Math.round(anchorWidth * GEMINI_INTERCEPT_POPUP_WIDTH_RATIO))
    : GEMINI_INTERCEPT_POPUP_COMPACT_WIDTH;
  const popup = document.createElement('div');
  popup.id = GEMINI_INTERCEPT_POPUP_ID;
  popup.className = 'clear-gemini-popup';
  popup.style.position = 'fixed';
  popup.style.background = '#f8fafc';
  popup.style.border = '1px solid rgba(148, 163, 184, 0.26)';
  popup.style.borderRadius = '14px';
  popup.style.padding = '12px';
  popup.style.fontSize = '13px';
  popup.style.zIndex = '999999';
  popup.style.boxShadow = '0 10px 24px rgba(15, 23, 42, 0.10)';

  const applyAnchoredLayout = () => {
    const rect = (composerAnchor || anchorElement || null)?.getBoundingClientRect?.() || anchorRect;
    const gap = isKnowMoreView ? 8 : 20;
    const viewportPadding = 16;
    const availableAbove = Math.max(120, (rect?.top || 0) - viewportPadding - gap);
    const availableBelow = Math.max(120, window.innerHeight - (rect?.bottom || 0) - viewportPadding - gap);
    const placeAbove = availableAbove > availableBelow;
    const maxHeight = Math.max(160, placeAbove ? availableAbove : availableBelow);
    const popupHeight = Math.min(popup.offsetHeight || 0, maxHeight);
    const width = Math.min(popupWidth, window.innerWidth - 32);
    const left = rect
      ? Math.max(16, Math.min(rect.left, window.innerWidth - width - 16))
      : Math.max(16, window.innerWidth - width - 16);
    const top = placeAbove
      ? Math.max(viewportPadding, (rect?.top || viewportPadding) - popupHeight - gap)
      : Math.min(window.innerHeight - viewportPadding - popupHeight, (rect?.bottom || viewportPadding) + gap);
    popup.style.right = '';
    popup.style.bottom = '';
    popup.style.transform = '';
    popup.style.left = `${left}px`;
    popup.style.top = `${top}px`;
    popup.style.width = `${popupWidth}px`;
    popup.style.maxWidth = 'calc(100vw - 32px)';
    popup.style.maxHeight = `${Math.floor(maxHeight)}px`;
  };

  const switchToCompactView = () => {
    title.style.display = '';
    popup.style.maxHeight = 'none';
    applyAnchoredLayout();
  };

  const switchToKnowMoreView = () => {
    title.style.display = 'none';
    const rect = (composerAnchor || anchorElement || null)?.getBoundingClientRect?.() || anchorRect;
    const viewportPadding = 12;
    const spaceAbove = rect ? Math.max(220, rect.top - viewportPadding) : Math.max(260, window.innerHeight - 24);
    const spaceBelow = rect ? Math.max(220, window.innerHeight - rect.bottom - viewportPadding) : Math.max(260, window.innerHeight - 24);
    const preferredHeight = spaceAbove > spaceBelow ? spaceAbove : spaceBelow;
    const expandedHeight = Math.min(window.innerHeight - viewportPadding * 2, Math.max(260, preferredHeight));
    popup.style.maxHeight = `${expandedHeight}px`;
    knowMoreContainer.style.maxHeight = `${Math.max(180, expandedHeight - 72)}px`;
    applyAnchoredLayout();
  };

  const startPopupFollowLoop = () => {
    if (popup._clearLayoutFrame) {
      cancelAnimationFrame(popup._clearLayoutFrame);
    }
    const tick = () => {
      if (!popup.isConnected) {
        popup._clearLayoutFrame = null;
        return;
      }
      if (isKnowMoreView) {
        switchToKnowMoreView();
      } else {
        switchToCompactView();
      }
      popup._clearLayoutFrame = requestAnimationFrame(tick);
    };
    popup._clearLayoutFrame = requestAnimationFrame(tick);
  };

  const title = document.createElement('div');
  title.className = 'clear-gemini-title-wrap';
  title.innerHTML = `<div class="clear-gemini-inline">
    <span class="clear-gemini-icon">⚠</span>
    <div class="clear-gemini-title">Sensitive information detected in this email:</div>
  </div>`;

  let knowMoreClicked = false;
  let openedEvidence = false;
  let finalized = false;
  const warningShownAtMs = Date.now();

  const closeButton = document.createElement('button');
  closeButton.innerHTML = '&times;';
  closeButton.className = 'clear-gemini-close';
  const finalizeAttempt = async (userAction, submitted) => {
    if (finalized) {
      return;
    }
    finalized = true;

    if (["close_popup", "cancel_warning"].includes(userAction)) {
      rememberGeminiWarningAcknowledgement(draftElement, draftText);
    }

    const beforeCounts = countEntitiesByType(sensitiveInfo);
    const decisionAtMs = Date.now();
    let peakCounts = mergeMaxEntityCounts(beforeCounts);
    const payload = {
      ...attemptBase,
      warning_triggered: true,
      warning_exposure_index: attemptBase.warning_exposure_index || null,
      know_more_clicked: knowMoreClicked,
      opened_evidence: openedEvidence,
      user_action: userAction,
      submitted,
      num_entities_by_type_pre: beforeCounts,
      time_to_decision_ms: Math.max(0, decisionAtMs - warningShownAtMs),
      decision_at_unix_ms: decisionAtMs,
      max_num_entities_by_type_observed: peakCounts,
      max_distinct_pii_types_observed: Object.keys(peakCounts).length,
    };

    if (submitted) {
      try {
        const finalSensitiveInfo = await detectCurrentGeminiSensitiveInfo();
        const afterCounts = countEntitiesByType(finalSensitiveInfo);
        peakCounts = mergeMaxEntityCounts(peakCounts, afterCounts);
        payload.max_num_entities_by_type_observed = peakCounts;
        payload.max_distinct_pii_types_observed = Object.keys(peakCounts).length;
      } catch (error) {
        payload.final_detection_error = String(error?.message || "final_detection_failed");
      }
    }

    await logGeminiStudyAttempt(payload);
    if (
      payload.warning_triggered
      && (
        payload.user_action === "cancel_warning"
        || payload.user_action === "continue_submit"
        || payload.user_action === "close_popup"
      )
    ) {
      await showGeminiEventDiary({
        attempt_id: payload.attempt_id,
        user_action: payload.user_action,
        edit_after_warning: payload.edit_after_warning,
        detected_types: Object.keys(payload.max_num_entities_by_type_observed || {}),
        max_num_entities_by_type_observed: payload.max_num_entities_by_type_observed || {},
        ask_addon_know_more: knowMoreClicked,
        ask_addon_evidence: openedEvidence,
      });
    }
    scheduleGeminiDailySummaryCheck(false);
    resetGeminiInputModeTracking();
  };

  closeButton.addEventListener('click', async () => {
    await finalizeAttempt("close_popup", false);
    teardownGeminiInterceptPopup();
  });

  const entityTypes = [...new Set((sensitiveInfo || []).map((item) => item.entity_type).filter(Boolean))];
  const details = document.createElement('div');
  details.className = 'clear-gemini-chip-row';
  details.innerHTML = entityTypes.length > 0
    ? entityTypes.map((type) => `<span class="clear-gemini-chip">${type}</span>`).join('')
    : '<span class="clear-gemini-chip">Unknown</span>';

  const actions = document.createElement('div');
  actions.className = 'clear-gemini-actions';

  let knowMoreDetailsCache = null;
  let isKnowMoreView = false;
  const contentContainer = document.createElement('div');
  const summaryContainer = document.createElement('div');
  summaryContainer.className = 'clear-gemini-summary';
  summaryContainer.appendChild(details);
  contentContainer.appendChild(summaryContainer);

  const knowMoreContainer = document.createElement('div');
  knowMoreContainer.className = 'clear-gemini-know-more-shell';
  knowMoreContainer.style.display = 'none';
  knowMoreContainer.style.maxHeight = `${Math.max(120, window.innerHeight - 180)}px`;
  knowMoreContainer.style.overflow = 'auto';
  contentContainer.appendChild(knowMoreContainer);

  const idPrefix = `clearGeminiIntercept-${Date.now()}`;
  const knowMoreButton = document.createElement('button');
  knowMoreButton.textContent = 'Learn More';
  knowMoreButton.className = 'clear-gemini-button';
  knowMoreButton.addEventListener('click', async () => {
    if (isKnowMoreView) {
      isKnowMoreView = false;
      knowMoreButton.textContent = 'Learn More';
      knowMoreButton.style.display = '';
      summaryContainer.style.display = 'block';
      knowMoreContainer.style.display = 'none';
      switchToCompactView();
      return;
    }

    try {
      knowMoreClicked = true;
      knowMoreButton.textContent = 'Loading...';
      knowMoreButton.style.pointerEvents = 'none';
      if (!knowMoreDetailsCache) {
        knowMoreDetailsCache = await fetchGeminiKnowMoreData(sensitiveInfo);
      }
      knowMoreContainer.innerHTML = '';
      knowMoreContainer.appendChild(buildGeminiKnowMoreContent(knowMoreDetailsCache, idPrefix, () => {
        isKnowMoreView = false;
        knowMoreButton.textContent = 'Learn More';
        knowMoreButton.style.display = '';
        summaryContainer.style.display = 'block';
        knowMoreContainer.style.display = 'none';
        switchToCompactView();
      }));
      knowMoreContainer.onclick = (event) => {
        const targetElement = event.target instanceof Element
          ? event.target
          : event.target?.parentElement;
        const togglePolicy = targetElement?.closest?.('.togglePolicy');
        if (togglePolicy) {
          event.preventDefault();
          event.stopPropagation();
          const policyId = togglePolicy.getAttribute('data-id');
          const policyContent = document.getElementById(policyId);
          if (policyContent) {
            const isHidden = window.getComputedStyle(policyContent).display === 'none';
            policyContent.style.display = isHidden ? 'block' : 'none';
            togglePolicy.innerText = isHidden ? 'Collapse the text' : 'Refer to original text';
            openedEvidence = true;
          }
          return;
        }
        const toggleRisk = targetElement?.closest?.('.toggleRisk');
        if (toggleRisk) {
          event.preventDefault();
          event.stopPropagation();
          const riskId = toggleRisk.getAttribute('data-id');
          const riskContent = document.getElementById(riskId);
          if (riskContent) {
            const isHidden = window.getComputedStyle(riskContent).display === 'none';
            riskContent.style.display = isHidden ? 'block' : 'none';
            toggleRisk.innerText = isHidden ? 'Collapse the text' : 'Detailed explanation';
            openedEvidence = true;
          }
        }
      };
      summaryContainer.style.display = 'none';
      knowMoreContainer.style.display = 'block';
      knowMoreButton.style.display = 'none';
      isKnowMoreView = true;
      switchToKnowMoreView();
    } catch (error) {
      console.error('Failed to load know more details:', error);
      knowMoreButton.textContent = 'Learn More';
      knowMoreButton.style.display = '';
      isKnowMoreView = false;
      switchToCompactView();
    } finally {
      knowMoreButton.style.pointerEvents = 'auto';
    }
  });

  const cancelButton = document.createElement('button');
  cancelButton.textContent = 'Cancel';
  cancelButton.className = 'clear-gemini-button secondary';
  cancelButton.addEventListener('click', async () => {
    await finalizeAttempt("cancel_warning", false);
    teardownGeminiInterceptPopup();
  });

  const continueButton = document.createElement('button');
  continueButton.textContent = 'Continue';
  continueButton.className = 'clear-gemini-button primary';
  continueButton.addEventListener('click', async () => {
    continueButton.disabled = true;
    continueButton.style.opacity = '0.7';
    cancelButton.disabled = true;
    cancelButton.style.opacity = '0.7';
    knowMoreButton.style.pointerEvents = 'none';
    await finalizeAttempt("continue_submit", true);
    teardownGeminiInterceptPopup();
    onContinue();
  });

  const rightActions = document.createElement('div');
  rightActions.className = 'clear-gemini-action-group';
  rightActions.appendChild(cancelButton);
  rightActions.appendChild(continueButton);

  actions.appendChild(knowMoreButton);
  actions.appendChild(rightActions);
  popup.appendChild(title);
  popup.appendChild(closeButton);
  popup.appendChild(contentContainer);
  popup.appendChild(actions);
  document.body.appendChild(popup);
  requestAnimationFrame(() => {
    if (isKnowMoreView) {
      switchToKnowMoreView();
    } else {
      switchToCompactView();
    }
    startPopupFollowLoop();
  });
}

function continueGeminiSend(triggerElement = null) {
  const submitButton = (
    triggerElement instanceof Element && isGeminiSubmitButton(triggerElement)
      ? triggerElement
      : getGeminiSubmitButton()
  );
  if (!(submitButton instanceof Element)) {
    return;
  }
  allowNextGeminiSend = true;
  submitButton.click();
}

function runGeminiSendInterception(triggerElement, triggerSource = "submit_button") {
  if (isGeminiInterceptionRunning) {
    return;
  }

  const targetElement = getCurrentEmailElement();
  const attemptBase = getGeminiAttemptBase(triggerSource);
  if (!targetElement) {
    logGeminiStudyAttempt({
      ...attemptBase,
      warning_triggered: false,
      warning_exposure_index: null,
      know_more_clicked: false,
      opened_evidence: false,
      user_action: "submit_no_target",
      submitted: true,
      num_entities_by_type_pre: {},
      time_to_decision_ms: null,
      decision_at_unix_ms: Date.now(),
    });
    resetGeminiInputModeTracking();
    continueGeminiSend(triggerElement);
    return;
  }

  const draftText = getGeminiEmailText(targetElement).trim();
  if (!draftText) {
    return;
  }
  if (shouldSuppressGeminiWarningForDraft(targetElement, draftText)) {
    resetGeminiInputModeTracking();
    continueGeminiSend(triggerElement);
    return;
  }

  isGeminiInterceptionRunning = true;
  const highlightedSensitiveInfo = targetElement.querySelector?.('.highlight-sensitive')
    ? (Array.isArray(globalSensitiveData?.sensitive_info) ? globalSensitiveData.sensitive_info : [])
    : [];
  if (highlightedSensitiveInfo.length > 0) {
    nextWarningExposureIndex()
      .then((warningExposureIndex) => {
        showGeminiInterceptPopup(
          triggerElement,
          highlightedSensitiveInfo,
          {
            ...attemptBase,
            warning_exposure_index: warningExposureIndex,
          },
          () => continueGeminiSend(triggerElement),
          draftText,
          targetElement,
        );
      })
      .finally(() => {
        isGeminiInterceptionRunning = false;
      });
    return;
  }

  annotateSensitiveInfo(targetElement)
    .then(async (data) => {
      const effectiveSensitiveInfo = Array.isArray(data?.sensitive_info) && data.sensitive_info.length > 0
        ? data.sensitive_info
        : highlightedSensitiveInfo;
      if (effectiveSensitiveInfo.length > 0) {
        const warningExposureIndex = await nextWarningExposureIndex();
        showGeminiInterceptPopup(
          triggerElement,
          effectiveSensitiveInfo,
          {
            ...attemptBase,
            warning_exposure_index: warningExposureIndex,
          },
          () => continueGeminiSend(triggerElement),
          draftText,
          targetElement,
        );
      } else {
        await logGeminiStudyAttempt({
          ...attemptBase,
          warning_triggered: false,
          warning_exposure_index: null,
          know_more_clicked: false,
          opened_evidence: false,
          user_action: "submit_no_warning",
          submitted: true,
          num_entities_by_type_pre: {},
          time_to_decision_ms: null,
          decision_at_unix_ms: Date.now(),
        });
        resetGeminiInputModeTracking();
        continueGeminiSend(triggerElement);
      }
    })
    .catch(() => {
      logGeminiStudyAttempt({
        ...attemptBase,
        warning_triggered: false,
        warning_exposure_index: null,
        know_more_clicked: false,
        opened_evidence: false,
        user_action: "submit_detection_error",
        submitted: true,
        num_entities_by_type_pre: {},
        time_to_decision_ms: null,
        decision_at_unix_ms: Date.now(),
      });
      resetGeminiInputModeTracking();
      continueGeminiSend(triggerElement);
    })
    .finally(() => {
      isGeminiInterceptionRunning = false;
    });
}

function handleGeminiSubmitClick(event) {
  if (isWithinClearDiary(event.target)) {
    return;
  }
  const submitButton = event.target?.closest?.('button, [role="button"]');
  if (!submitButton) {
    return;
  }
  if (!isGeminiSubmitButton(submitButton)) {
    return;
  }

  if (allowNextGeminiSend) {
    allowNextGeminiSend = false;
    return;
  }

  const targetElement = getCurrentEmailElement();
  const emailBody = getGeminiEmailText(targetElement).trim();
  if (!emailBody) {
    return;
  }

  event.preventDefault();
  event.stopImmediatePropagation();
  runGeminiSendInterception(submitButton, "submit_button");
}

function handleGeminiSubmitPointerDown(event) {
  if (isWithinClearDiary(event.target)) {
    return;
  }
  const submitButton = event.target?.closest?.('button, [role="button"]');
  if (!submitButton) {
    return;
  }
  if (!isGeminiSubmitButton(submitButton)) {
    return;
  }

  if (allowNextGeminiSend) {
    return;
  }

  const targetElement = getCurrentEmailElement();
  const emailBody = getGeminiEmailText(targetElement).trim();
  if (!emailBody) {
    return;
  }

  event.preventDefault();
  event.stopImmediatePropagation();
  runGeminiSendInterception(submitButton, "submit_button");
}

function handleGeminiInputEnterKey(event) {
  if (isWithinClearDiary(event.target)) {
    return;
  }
  const inputElement = event.target?.closest?.(GEMINI_INPUT_SELECTOR);
  if (!inputElement) {
    return;
  }
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing) {
    return;
  }
  const targetElement = getCurrentEmailElement();
  const emailBody = getGeminiEmailText(targetElement).trim();
  if (!emailBody) {
    return;
  }

  event.preventDefault();
  event.stopImmediatePropagation();
  runGeminiSendInterception(inputElement, "enter_key");
}

/**
 * Annotates sensitive information in the target element by fetching context data from a server.
 * @param {Element} targetElement - The DOM element containing the text to be checked.
 */
function annotateSensitiveInfo(targetElement) {
  const context = getGeminiEmailText(targetElement);
  const contextData = { context };

  return invokeClearApi("getContext", contextData)
  .then(data => {
    const rawSensitiveInfo = Array.isArray(data?.sensitive_info) ? data.sensitive_info : [];
    const pipelineSensitiveInfo = runDetectionPipeline(context, rawSensitiveInfo);
    const filteredSensitiveInfo = filterGeminiEmailSensitiveInfo(
      context,
      pipelineSensitiveInfo,
    );
    console.log("[CLEAR][Gemini] Detection chain", {
      raw_hits: summarizeGeminiSensitiveInfo(rawSensitiveInfo),
      pipeline_hits: summarizeGeminiSensitiveInfo(pipelineSensitiveInfo),
      filtered_hits: summarizeGeminiSensitiveInfo(filteredSensitiveInfo),
    });
    const normalizedData = {
      ...(data || {}),
      sensitive_info: filteredSensitiveInfo,
    };
    console.log('Success:', normalizedData);
    globalSensitiveData = normalizedData;
    if (normalizedData.sensitive_info && normalizedData.sensitive_info.length > 0) {
      console.log('Sensitive information detected:', normalizedData.sensitive_info);
      highlightSensitiveInfo(targetElement, normalizedData.sensitive_info);
    } else {
      console.log('No sensitive information detected');
    }
    return normalizedData;
  })
  .catch((error) => {
    console.error('Error:', error);
    return null;
  });
}

/**
 * Highlights sensitive information within a DOM element by wrapping it with a span element.
 * When the highlighted text is clicked, it changes its background color to orange and resets others to yellow.
 * If a tab with a corresponding entity type exists (based on tab text content), it also triggers the tab click.
 * @param {Element} element - The DOM element containing the text to be highlighted.
 * @param {Array} sensitiveInfo - An array of sensitive information objects.
 */
function highlightSensitiveInfo(element, sensitiveInfo) {
  const normalizeEntityLabel = (value) => String(value || '').trim().toLowerCase().replace(/[\s_-]+/g, '');
  removeHighlight(element);

  const textNodes = collectGeminiVisibleTextEntries(element);

  const wrapSegment = (textNode, startOffset, endOffset, entityType) => {
    if (!textNode?.parentNode || endOffset <= startOffset) {
      return null;
    }

    let targetNode = textNode;
    if (startOffset > 0) {
      targetNode = targetNode.splitText(startOffset);
    }
    const segmentLength = endOffset - startOffset;
    if (segmentLength < targetNode.nodeValue.length) {
      targetNode.splitText(segmentLength);
    }

    const wrapper = document.createElement('span');
    wrapper.className = `highlight-sensitive entity-${entityType}`;
    wrapper.dataset.clearHighlight = 'true';
    wrapper.style.backgroundColor = 'yellow';
    wrapper.style.cursor = 'pointer';
    targetNode.parentNode.insertBefore(wrapper, targetNode);
    wrapper.appendChild(targetNode);
    return wrapper;
  };

  textNodes.forEach((entry) => {
    const segments = (Array.isArray(sensitiveInfo) ? sensitiveInfo : [])
      .filter((info) => Number.isInteger(info?.start) && Number.isInteger(info?.end))
      .filter((info) => info.end > entry.start && info.start < entry.end)
      .sort((a, b) => b.start - a.start || b.end - a.end);

    segments.forEach((info) => {
      const localStart = Math.max(0, info.start - entry.start);
      const localEnd = Math.min(entry.end - entry.start, info.end - entry.start);
      wrapSegment(entry.node, localStart, localEnd, info.entity_type);
    });
  });

  // Add event listener for click event to change the color to orange and reset others to yellow
  const highlightElements = element.querySelectorAll('.highlight-sensitive');
  highlightElements.forEach(el => {
    el.addEventListener('click', function() {
      // Reset all highlights to yellow
      highlightElements.forEach(item => {
        item.style.backgroundColor = 'yellow';
      });
      // Set the clicked one to orange
      this.style.backgroundColor = 'orange';

      // Get the entity type from the element's class
      const classes = Array.from(this.classList);
      const entityTypeClass = classes.find(cls => cls.startsWith('entity-'));
      if (entityTypeClass) {
        const entityType = entityTypeClass.replace('entity-', '');
        const normalizedEntityType = normalizeEntityLabel(entityType);

        // Find the corresponding tab by matching its text content with the entity type
        const tabs = document.querySelectorAll('.tab');
        tabs.forEach(tab => {
          const normalizedTabText = normalizeEntityLabel(tab.textContent);
          if (normalizedTabText === normalizedEntityType) {
            tab.click(); // Trigger the tab click event if the text matches the entity type
          }
        });
      }
    });
  });
}

/**
 * Removes only CLEAR-added highlight wrappers while preserving Gmail's DOM.
 * @param {Element} element - The DOM element containing highlighted text.
 */
function removeHighlight(element) {
  if (!element) {
    return;
  }
  element.querySelectorAll('.highlight-sensitive[data-clear-highlight="true"]').forEach((highlight) => {
    const parent = highlight.parentNode;
    if (!parent) {
      return;
    }
    while (highlight.firstChild) {
      parent.insertBefore(highlight.firstChild, highlight);
    }
    parent.removeChild(highlight);
  });
}

function handleGeminiInputModeTracking(event) {
  const inputElement = event.target?.closest?.(GEMINI_INPUT_SELECTOR);
  if (!inputElement) {
    return;
  }

  if (event.type === "paste") {
    geminiInputInteractionState.pasteCount += 1;
    return;
  }

  if (event.type === "input") {
    const inputType = String(event.inputType || "");
    if (inputType === "insertFromPaste") {
      return;
    }
    if (inputType.startsWith("insert")) {
      geminiInputInteractionState.typedCount += 1;
    }
  }
}

/**
 * Initializes the script by adding event listeners to "Ask Gemini" buttons and observing DOM changes.
 */
window.addEventListener('load', () => {
document.addEventListener('pointerdown', handleGeminiSubmitPointerDown, true);
document.addEventListener('click', handleGeminiSubmitClick, true);
document.addEventListener('keydown', handleGeminiInputEnterKey, true);
  document.addEventListener('input', handleGeminiInputModeTracking, true);
  document.addEventListener('paste', handleGeminiInputModeTracking, true);
  bootstrapGeminiDailySummaryDiary();
  bootstrapGeminiParticipantIdPrompt();
});

const highlightMatch = (stringA, stringB) => {
  const escapedStringB = stringB.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const regex = new RegExp(escapedStringB, 'g');
  const highlightedString = stringA.replace(regex, (match) => {
    return `<span style="background-color: orange; border-radius: 4px; padding: 2px 2px 2px 2px;">${match}</span>`;
  });
  return highlightedString;
}

// 更新高亮颜色的函数
function updateHighlightColor(entityType) {
  const highlightedElements = document.querySelectorAll('.highlight-sensitive');

  highlightedElements.forEach(element => {
    if (element.classList.contains(`entity-${entityType}`)) {
      element.style.backgroundColor = 'orange';
    } else {
      element.style.backgroundColor = 'yellow';
    }
  });
}

// Style for loader and tabs
const style = document.createElement('style');
style.innerHTML = `
  .dashboard {
      display: grid;
      grid-template-columns: 1fr;
      grid-template-rows: minmax(120px, 1fr) minmax(120px, 1fr);
      gap: 10px;
      height: min(44vh, 300px);
      min-height: 220px;
  }

  .card {
      background: #ffffff;
      border: 1px solid rgba(148, 163, 184, 0.28);
      border-radius: 12px;
      box-shadow: 0 6px 18px rgba(15, 23, 42, 0.06);
      overflow-y: auto;
      padding: 10px;
  }

  .cardFact {
      grid-row: 1 / 2;
  }

  .cardRisk {
      grid-row: 2 / 3;
  }

  .tabs {
    display: flex;
    gap: 6px;
    margin-bottom: 10px;
    overflow-x: auto;
    white-space: nowrap;
    padding-bottom: 2px;
  }

  .tab {
    padding: 6px 10px;
    cursor: pointer;
    background: #f8fafc;
    border: 1px solid rgba(148, 163, 184, 0.32);
    border-radius: 999px;
    color: #334155;
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.01em;
    transition: all 120ms ease;
  }

  .tab.active {
    background: #1e293b;
    color: #fff;
    border-color: #1e293b;
    box-shadow: none;
  }

  .clear-gemini-popup {
    color: #0f172a;
    font-family: "Avenir Next", "Segoe UI", "Helvetica Neue", sans-serif;
  }

  .clear-gemini-title-wrap {
    padding-right: 32px;
    margin-bottom: 4px;
  }

  .clear-gemini-inline {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }

  .clear-gemini-icon {
    color: #d97706;
    font-size: 15px;
    line-height: 1;
    flex: 0 0 auto;
  }

  .clear-gemini-title {
    margin-top: 0;
    font-size: 14px;
    font-weight: 700;
    letter-spacing: -0.01em;
  }

  .clear-gemini-close {
    position: absolute;
    top: 10px;
    right: 10px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 26px;
    height: 26px;
    border-radius: 999px;
    border: 1px solid rgba(148, 163, 184, 0.24);
    background: #ffffff;
    color: #334155;
    cursor: pointer;
    font-size: 18px;
    line-height: 1;
    transition: background 120ms ease, transform 120ms ease;
  }

  .clear-gemini-close:hover {
    background: #f8fafc;
    transform: none;
  }

  .clear-gemini-collapse {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 26px;
    height: 26px;
    border-radius: 999px;
    border: 1px solid rgba(148, 163, 184, 0.24);
    background: #ffffff;
    color: #334155;
    cursor: pointer;
    padding: 0;
    transition: background 120ms ease;
    flex: 0 0 auto;
  }

  .clear-gemini-collapse:hover {
    background: #f8fafc;
  }

  .clear-gemini-summary {
    margin-bottom: 4px;
  }

  .clear-gemini-chip-row {
    display: inline-flex;
    flex-wrap: wrap;
    gap: 6px;
  }

  .clear-gemini-chip {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 5px 9px;
    border-radius: 999px;
    background: #f8fafc;
    border: 1px solid rgba(148, 163, 184, 0.22);
    color: #1e293b;
    font-size: 11px;
    font-weight: 700;
  }

  .clear-gemini-actions {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-top: 8px;
  }

  .clear-gemini-action-group {
    display: flex;
    gap: 6px;
  }

  .clear-gemini-button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    border: 1px solid rgba(148, 163, 184, 0.36);
    background: #ffffff;
    color: #0f172a;
    border-radius: 999px;
    padding: 6px 11px;
    font-size: 11px;
    font-weight: 700;
    cursor: pointer;
    transition: transform 120ms ease, box-shadow 120ms ease, border-color 120ms ease;
  }

  .clear-gemini-button:hover {
    transform: none;
    box-shadow: 0 4px 10px rgba(15, 23, 42, 0.05);
    border-color: rgba(59, 130, 246, 0.24);
  }

  .clear-gemini-button.secondary {
    background: transparent;
    color: #475569;
  }

  .clear-gemini-button.primary {
    background: #1e293b;
    color: #fff;
    border-color: #1e293b;
  }

  .clear-gemini-know-more-shell {
    border-top: 1px solid rgba(226, 232, 240, 0.95);
    padding-top: 10px;
  }

  .clear-gemini-caption {
    margin-bottom: 8px;
    color: #475569;
    font-size: 11px;
    line-height: 1.4;
  }

  .clear-gemini-section-title {
    font-size: 12px;
    font-weight: 800;
    margin-bottom: 8px;
    letter-spacing: -0.01em;
  }

  .clear-gemini-item {
    padding: 9px;
    border-radius: 10px;
    background: #f8fafc;
    border: 1px solid rgba(226, 232, 240, 0.95);
    margin-top: 8px;
  }

  .clear-gemini-item:first-of-type {
    margin-top: 0;
  }

  .clear-gemini-meta {
    font-size: 10px;
    color: #64748b;
    margin-bottom: 4px;
    text-transform: uppercase;
    letter-spacing: 0.03em;
    font-weight: 700;
  }

  .clear-gemini-body {
    font-size: 12px;
    color: #0f172a;
    line-height: 1.45;
  }

  .clear-gemini-toggle {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    margin-top: 6px;
    color: #1d4ed8;
    font-size: 11px;
    font-weight: 700;
    text-decoration: none;
    background: transparent;
    border: none;
    padding: 0;
    cursor: pointer;
  }

  .clear-gemini-toggle:hover {
    color: #1d4ed8;
  }

  .clear-gemini-detail {
    display: none;
    margin-top: 8px;
    padding-top: 8px;
    border-top: 1px solid rgba(226, 232, 240, 0.95);
    color: #475569;
    font-size: 11px;
    line-height: 1.5;
  }

  .clear-gemini-risk-badge {
    display: inline-flex;
    align-items: center;
    padding: 3px 8px;
    border-radius: 6px;
    background: #e2e8f0;
    color: #334155;
    font-size: 10px;
    font-weight: 800;
    letter-spacing: 0.03em;
    text-transform: uppercase;
    margin-bottom: 6px;
  }

  .clear-gemini-empty-state {
    padding: 10px;
    border-radius: 10px;
    background: #f8fafc;
    border: 1px dashed rgba(148, 163, 184, 0.42);
    color: #475569;
    font-size: 11px;
  }
`;
document.getElementsByTagName('head')[0].appendChild(style);
