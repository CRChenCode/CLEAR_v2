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

const CLEAR_WARNING_COUNTER_KEY = "clearStudyWarningExposureCount";
const CLEAR_DIARY_DAILY_KEY_PREFIX = "clearDiaryDailySummaryAsked";
const CLEAR_DIARY_LAST_SHOWN_KEY_PREFIX = "clearDiaryLastShownAt";
const CLEAR_DIARY_DAILY_COUNT_KEY_PREFIX = "clearDiaryDailyPromptCount";
const CLEAR_DIARY_COOLDOWN_MS = 5 * 60 * 1000;
const CLEAR_DIARY_MAX_PROMPTS_PER_DAY = 3;
const CLEAR_DAILY_SUMMARY_START_HOUR = 19;
const GPT_DEFAULT_TASK_CONTEXT = "other";
const PARTICIPANT_ID_KEY = "clearParticipantId";
const PARTICIPANT_EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
let gptSubmitLoggingInFlight = false;
let clearDiaryModalOpen = false;
let gptDailyDiaryBootstrapDone = false;
let gptDailyDiaryCheckInFlight = false;
let gptDailyDiaryLastCheckAt = 0;
let gptParticipantPromptOpen = false;
let gptParticipantPromptCheckInFlight = false;
let gptParticipantPromptLastCheckAt = 0;
let closeGptParticipantPrompt = null;

function createGptAttemptId() {
  const randomPart = Math.random().toString(36).slice(2, 10);
  return `gpt_${Date.now()}_${randomPart}`;
}

function countEntitiesByType(sensitiveInfo) {
  const counts = {};
  (Array.isArray(sensitiveInfo) ? sensitiveInfo : []).forEach((item) => {
    const key = normalizeKnowMoreType(item?.entity_type || item);
    counts[key] = (counts[key] || 0) + 1;
  });
  return counts;
}

function listRiskTypes(sensitiveInfo) {
  return [...new Set((Array.isArray(sensitiveInfo) ? sensitiveInfo : []).map((item) => normalizeKnowMoreType(item?.entity_type || item)).filter(Boolean))];
}

function sumEntityCount(entityCountByType) {
  return Object.values(entityCountByType || {}).reduce((sum, value) => sum + (Number(value) || 0), 0);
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

function inferInputModeFromCounts(typedCount, pasteCount) {
  if (typedCount > 0 && pasteCount > 0) {
    return "mixed";
  }
  if (pasteCount > 0) {
    return "paste";
  }
  if (typedCount > 0) {
    return "typing";
  }
  return "unknown";
}

function createEmptyGptAttemptState() {
  return {
    attemptId: createGptAttemptId(),
    startedAtUnixMs: Date.now(),
    warningTriggered: false,
    warningShownAtUnixMs: null,
    warningDismissedByUser: false,
    knowMoreClicked: false,
    openedEvidence: false,
    taskContext: GPT_DEFAULT_TASK_CONTEXT,
    beforeCounts: {},
    peakCounts: {},
    typedCount: 0,
    pasteCount: 0,
    lastPromptText: "",
    diaryShown: false,
  };
}

let gptAttemptState = createEmptyGptAttemptState();

function resetGptAttemptState() {
  gptAttemptState = createEmptyGptAttemptState();
}

function markGptAttemptStarted() {
  if (!gptAttemptState.startedAtUnixMs) {
    gptAttemptState.startedAtUnixMs = Date.now();
  }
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

function normalizeGptStudyAttemptPayload(attemptPayload) {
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

async function logGptStudyAttempt(attemptPayload) {
  try {
    await invokeClearApi("logTelemetry", {
      subcollection: "study_attempts",
      data: normalizeGptStudyAttemptPayload(attemptPayload),
    });
  } catch (error) {
    console.warn("Failed to log GPT study attempt:", error);
  }
}

async function logGptDiaryEntry(diaryPayload) {
  try {
    await invokeClearApi("logTelemetry", {
      subcollection: "study_diaries",
      data: diaryPayload,
    });
  } catch (error) {
    console.warn("Failed to log GPT diary entry:", error);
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

async function isGptDiaryCooldownActive() {
  const key = `${CLEAR_DIARY_LAST_SHOWN_KEY_PREFIX}:gpt`;
  const lastShownAt = Number(await getStoredValue(key) || 0);
  if (!Number.isFinite(lastShownAt) || lastShownAt <= 0) {
    return false;
  }
  return Date.now() - lastShownAt < CLEAR_DIARY_COOLDOWN_MS;
}

async function markGptDiaryShownNow() {
  const key = `${CLEAR_DIARY_LAST_SHOWN_KEY_PREFIX}:gpt`;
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

async function getGptDiaryPromptCount(dateKey = getLocalDateKey()) {
  const countKey = `${CLEAR_DIARY_DAILY_COUNT_KEY_PREFIX}:gpt:${dateKey}`;
  const count = Number(await getStoredValue(countKey) || 0);
  return Number.isFinite(count) && count > 0 ? count : 0;
}

async function incrementGptDiaryPromptCount(dateKey = getLocalDateKey()) {
  const countKey = `${CLEAR_DIARY_DAILY_COUNT_KEY_PREFIX}:gpt:${dateKey}`;
  const current = await getGptDiaryPromptCount(dateKey);
  await setStoredValue(countKey, current + 1);
}

async function canShowGptDiaryPrompt() {
  if (clearDiaryModalOpen) {
    return false;
  }
  if (gptParticipantPromptOpen) {
    return false;
  }
  if (await isGptDiaryCooldownActive()) {
    return false;
  }
  const promptCount = await getGptDiaryPromptCount();
  return promptCount < CLEAR_DIARY_MAX_PROMPTS_PER_DAY;
}

async function markGptDiaryPromptShown() {
  const dateKey = getLocalDateKey();
  await markGptDiaryShownNow();
  await incrementGptDiaryPromptCount(dateKey);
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

async function ensureGptParticipantIdPrompt(force = false) {
  const now = Date.now();
  if (gptParticipantPromptCheckInFlight || gptParticipantPromptOpen) {
    return;
  }
  if (!force && now - gptParticipantPromptLastCheckAt < 15 * 1000) {
    return;
  }
  gptParticipantPromptLastCheckAt = now;
  gptParticipantPromptCheckInFlight = true;
  try {
    const current = normalizeParticipantId(await getStoredValue(PARTICIPANT_ID_KEY));
    if (current) {
      return;
    }

    clearDiaryModalOpen = true;
    gptParticipantPromptOpen = true;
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

    closeGptParticipantPrompt = () => {
      overlay.remove();
      gptParticipantPromptOpen = false;
      clearDiaryModalOpen = false;
      closeGptParticipantPrompt = null;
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
        source: "gpt_prompt",
        createdAtUnixMs: Date.now(),
      }).catch((error) => {
        console.warn("Failed to send email confirmation to Firebase", error);
      });
      closeGptParticipantPrompt?.();
    };
    saveBtn.addEventListener("click", onSave);
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        onSave();
      }
    });
  } finally {
    gptParticipantPromptCheckInFlight = false;
  }
}

function bootstrapGptParticipantIdPrompt() {
  setTimeout(() => ensureGptParticipantIdPrompt(true), 1000);
  const trigger = () => ensureGptParticipantIdPrompt(false);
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
      closeGptParticipantPrompt?.();
    } else {
      trigger();
    }
  });
}

async function maybeShowGptDailySummaryDiary(context = {}) {
  if (!canShowDailySummaryAtCurrentLocalTime()) {
    return;
  }
  const dateKey = getLocalDateKey();
  const askedKey = getSharedDailySummaryAskedKey(dateKey);
  const alreadyAsked = await getStoredValue(askedKey);
  if (alreadyAsked || !(await canShowGptDiaryPrompt())) {
    return;
  }

  clearDiaryModalOpen = true;
  const overlay = document.createElement("div");
  applyDiaryOverlayStyle(overlay);

  const modal = document.createElement("div");
  applyDiaryModalStyle(modal, "min(560px, 94vw)");
  modal.innerHTML = `<div style="font-weight: 700; font-size: 16px; margin-bottom: 6px;">Daily Summary</div>
    <div style="margin-bottom: 10px; color: #334155;">Today, did CLEAR influence how you prepared or structured your messages, including situations where no warning appeared?</div>`;

  const optionWrap = document.createElement("div");
  styleDiarySection(optionWrap);
  buildQuestionOptions(optionWrap, "clear-daily-summary", ["Yes", "No", "Not sure"]);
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
    checkbox.name = "clear-daily-strategy";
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
    const selected = getSelectedRadioValue(optionWrap, "clear-daily-summary");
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
    const selected = getCheckedValues(strategyWrap, "clear-daily-strategy");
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
  await markGptDiaryPromptShown();

  const closeModal = () => {
    overlay.remove();
    clearDiaryModalOpen = false;
  };

  submitBtn.addEventListener("click", async () => {
    const influenceAnswer = getSelectedRadioValue(optionWrap, "clear-daily-summary");
    if (!influenceAnswer) {
      dailyHint.textContent = "Please answer the question before submitting.";
      dailyHint.style.display = "block";
      return;
    }
    dailyHint.style.display = "none";
    const strategyChanges = influenceAnswer === "Yes"
      ? getCheckedValues(strategyWrap, "clear-daily-strategy").map((item) => (
        item
      ))
      : [];
    await logGptDiaryEntry({
      diary_type: "daily_summary",
      platform: "gpt",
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

function scheduleGptDailySummaryCheck(force = false) {
  const now = Date.now();
  if (gptDailyDiaryCheckInFlight) {
    return;
  }
  if (!force && now - gptDailyDiaryLastCheckAt < 15 * 1000) {
    return;
  }
  gptDailyDiaryLastCheckAt = now;
  gptDailyDiaryCheckInFlight = true;
  maybeShowGptDailySummaryDiary().catch((error) => {
    console.warn("Failed to show GPT daily summary diary:", error);
  }).finally(() => {
    gptDailyDiaryCheckInFlight = false;
  });
}

function bootstrapGptDailySummaryDiary() {
  if (gptDailyDiaryBootstrapDone) {
    return;
  }
  gptDailyDiaryBootstrapDone = true;
  setTimeout(() => scheduleGptDailySummaryCheck(true), 1200);
  const trigger = () => scheduleGptDailySummaryCheck(false);
  document.addEventListener("click", trigger, true);
  document.addEventListener("keydown", trigger, true);
  window.addEventListener("focus", trigger, true);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      trigger();
    }
  });
}

async function showGptEventDiary(context) {
  if (!(await canShowGptDiaryPrompt())) {
    return false;
  }
  clearDiaryModalOpen = true;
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
      const qName = "clear-diary-q0a";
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
      const relationName = "clear-diary-q0a-relation";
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
      const qName = "clear-diary-q0b";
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
      const qName = `clear-diary-q1a-${step.type}`;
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
      const qName = `clear-diary-q1b-${step.type}`;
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
  await markGptDiaryPromptShown();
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
    clearDiaryModalOpen = false;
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
    await logGptDiaryEntry({
      diary_type: "event_triggered",
      platform: "gpt",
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
    await maybeShowGptDailySummaryDiary(context);
  });

  return true;
}

const GPT_PROMPT_SELECTORS = [
  "#prompt-textarea",
  "[data-testid='prompt-textarea']",
  "form div[contenteditable='true'][role='textbox']",
  "main div[contenteditable='true'][role='textbox']",
  "article[data-testid^='conversation-turn-'] textarea",
];

const GPT_PROMPT_QUERY = GPT_PROMPT_SELECTORS.join(", ");

function getGptEditableText(element) {
  if (element instanceof HTMLTextAreaElement || element instanceof HTMLInputElement) {
    return element.value || "";
  }
  if (element instanceof HTMLElement) {
    return element.innerText || element.textContent || "";
  }
  return "";
}

function isVisibleElement(element) {
  if (!(element instanceof HTMLElement)) {
    return false;
  }
  const rect = element.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function getGptPromptElements() {
  const seen = new Set();
  const elements = [];
  GPT_PROMPT_SELECTORS.forEach((selector) => {
    document.querySelectorAll(selector).forEach((element) => {
      if (!seen.has(element)) {
        seen.add(element);
        elements.push(element);
      }
    });
  });
  return elements;
}

function getGptPromptElement() {
  return getGptPromptElements().find((element) => isVisibleElement(element)) || null;
}

function getGptPromptText() {
  const promptElement = getGptPromptElement();
  return getGptEditableText(promptElement);
}

function getGptPromptTextFromElement(element) {
  if (!(element instanceof Element)) {
    return "";
  }
  const scope = element.closest("form, article[data-testid^='conversation-turn-']");
  const scopedPrompt = scope?.querySelector?.(GPT_PROMPT_QUERY);
  if (scopedPrompt instanceof HTMLElement) {
    return getGptEditableText(scopedPrompt);
  }
  return "";
}

function isGptSubmitButton(button) {
  if (!(button instanceof HTMLButtonElement)) {
    return false;
  }
  if (button.dataset.clearDiaryButton === "true") {
    return false;
  }
  if (button.matches('button[data-testid="send-button"], button[aria-label*="Send"], button[data-testid*="send"]')) {
    return true;
  }
  const label = String(button.textContent || "").trim();
  return label === "Send" && Boolean(button.closest("article[data-testid^='conversation-turn-']"));
}

const GPT_DEFAULT_KNOW_MORE_CONFIG = {
  label: "ID",
  useCase: "identity validation and fraud prevention",
  riskA: "identity theft impact",
  riskB: "cross-context linkage",
  policyFocus: "fraud and compliance processing",
};
const GPT_KNOW_MORE_TYPE_ALIASES = {
  ADDRESS: "ADDRESS",
  PHYSICAL_ADDRESS: "ADDRESS",
  EMAIL: "EMAIL",
  EMAIL_ADDRESS: "EMAIL",
  PHONE: "PHONE_NUMBER",
  PHONE_NUMBER: "PHONE_NUMBER",
  CONTACT: "PHONE_NUMBER",
  CONTACT_NUMBER: "PHONE_NUMBER",
  TELEPHONE: "PHONE_NUMBER",
  MOBILE_NUMBER: "PHONE_NUMBER",
  ID: "ID",
  IDENTIFIER: "ID",
  IDENTIFIERS: "ID",
  SSN: "ID",
  PASSPORT: "ID",
  DRIVER_LICENSE: "ID",
  ONLINE_IDENTITY: "ONLINE_IDENTITY",
  IP: "ONLINE_IDENTITY",
  IP_ADDRESS: "ONLINE_IDENTITY",
  USERNAME: "ONLINE_IDENTITY",
  URL: "ONLINE_IDENTITY",
  PASSWORD: "ONLINE_IDENTITY",
  KEY: "ONLINE_IDENTITY",
  AFFILIATION: "AFFILIATION",
  ORGANIZATION: "AFFILIATION",
  COMPANY: "AFFILIATION",
  SCHOOL: "AFFILIATION",
  UNIVERSITY: "AFFILIATION",
  HEALTH_INFORMATION: "HEALTH_INFORMATION",
  HEALTH: "HEALTH_INFORMATION",
  MEDICAL: "HEALTH_INFORMATION",
  FINANCIAL_INFORMATION: "FINANCIAL_INFORMATION",
  FINANCIAL: "FINANCIAL_INFORMATION",
  CREDIT_CARD: "FINANCIAL_INFORMATION",
  BANK_ACCOUNT: "FINANCIAL_INFORMATION",
  EDUCATIONAL_RECORD: "EDUCATIONAL_RECORD",
  EDUCATION: "EDUCATIONAL_RECORD",
  ACADEMIC_RECORD: "EDUCATIONAL_RECORD",
};
const GPT_FALLBACK_KNOW_MORE_CONFIGS = {
  ADDRESS: {
    label: "Address",
    useCase: "service delivery and account verification",
    riskA: "physical profiling",
    riskB: "cross-context linkage",
    policyFocus: "location and contact handling",
  },
  EMAIL: {
    label: "Email",
    useCase: "account communication and security alerts",
    riskA: "targeted phishing",
    riskB: "identity linkage across services",
    policyFocus: "account communication metadata",
  },
  PHONE_NUMBER: {
    label: "Phone Number",
    useCase: "account recovery and contact verification",
    riskA: "SIM-swap social engineering",
    riskB: "contact graph inference",
    policyFocus: "recovery and verification flows",
  },
  ID: {
    label: "ID",
    useCase: "identity validation and fraud prevention",
    riskA: "identity theft impact",
    riskB: "high-risk compliance disclosure",
    policyFocus: "fraud and compliance processing",
  },
  ONLINE_IDENTITY: {
    label: "Online Identity",
    useCase: "service integrity and abuse prevention",
    riskA: "behavioral tracking",
    riskB: "persistent profile building",
    policyFocus: "technical identifiers and telemetry",
  },
  AFFILIATION: {
    label: "Affiliation",
    useCase: "organization-scoped service features",
    riskA: "organizational profiling",
    riskB: "role-based sensitivity exposure",
    policyFocus: "enterprise and workspace account handling",
  },
  HEALTH_INFORMATION: {
    label: "Health Information",
    useCase: "support and service personalization contexts",
    riskA: "medical privacy exposure",
    riskB: "sensitive condition inference",
    policyFocus: "sensitive-category handling",
  },
  FINANCIAL_INFORMATION: {
    label: "Financial Information",
    useCase: "billing, payments, and fraud prevention",
    riskA: "financial fraud",
    riskB: "account takeover amplification",
    policyFocus: "payments and transaction security",
  },
  EDUCATIONAL_RECORD: {
    label: "Educational Record",
    useCase: "education-related support and verification workflows",
    riskA: "student profiling",
    riskB: "record linkage across contexts",
    policyFocus: "education and credential-related records",
  },
};
let gptKnowMoreConfigCache = null;

async function loadGptKnowMoreConfig() {
  if (gptKnowMoreConfigCache) {
    return gptKnowMoreConfigCache;
  }
  try {
    if (!isExtensionContextAvailable()) {
      throw new Error("Extension context invalidated");
    }
    const response = await fetch(chrome.runtime.getURL("data/know_more_gpt.json"));
    if (!response.ok) {
      throw new Error(`Failed to load GPT preset JSON: ${response.status}`);
    }
    const parsed = await response.json();
    gptKnowMoreConfigCache = parsed && typeof parsed === "object" ? parsed : {};
  } catch (error) {
    if (!isExtensionContextInvalidatedError(error)) {
      console.warn("Failed to load GPT preset config JSON, using defaults:", error);
    }
    gptKnowMoreConfigCache = null;
    return {};
  }
  return gptKnowMoreConfigCache;
}

function normalizeKnowMoreType(value) {
  const normalized = String(value || "")
    .trim()
    .toUpperCase()
    .replace(/-/g, "_")
    .replace(/\s+/g, "_");
  return GPT_KNOW_MORE_TYPE_ALIASES[normalized] || normalized || "ID";
}

function countEntityTypes(sensitiveInfoList) {
  const counts = {};
  (Array.isArray(sensitiveInfoList) ? sensitiveInfoList : []).forEach((item) => {
    const key = normalizeKnowMoreType(item?.entity_type || item);
    counts[key] = (counts[key] || 0) + 1;
  });
  return counts;
}

const GPT_REMOTE_DETECTION_MAX_CHARS = 12000;
const CLEAR_GPT_DEBUG = false;
const GPT_LOCAL_FALLBACK_PATTERNS = [
  { entity_type: "EMAIL", regex: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Z|a-z]{2,}\b/g },
  { entity_type: "PHONE_NUMBER", regex: /(?<![\w-])(?:\+?1[-.\s]?)?\(?([0-9]{3})\)?[-.\s]?([0-9]{3})[-.\s]?([0-9]{4})\b/g },
  { entity_type: "ID", regex: /\b\d{3}-\d{2}-\d{4}\b|\b\d{9}\b/g },
  { entity_type: "FINANCIAL_INFORMATION", regex: /\b(?:4[0-9]{12}(?:[0-9]{3})?|5[1-5][0-9]{14}|3[47][0-9]{13}|3[0-9]{13}|6(?:011|5[0-9]{2})[0-9]{12})\b|\b\d{4}[-\s]?\d{4}[-\s]?\d{4}[-\s]?\d{4}\b/g },
  { entity_type: "ONLINE_IDENTITY", regex: /\b(?:[0-9]{1,3}\.){3}[0-9]{1,3}\b/g },
  { entity_type: "ONLINE_IDENTITY", regex: /\bhttps?:\/\/[^\s]+/g },
  { entity_type: "ONLINE_IDENTITY", regex: /\b([0-9A-Fa-f]{2}[:-]){5}([0-9A-Fa-f]{2})\b/g },
  { entity_type: "ID", regex: /\b[A-Z]{1,2}[0-9]{6,9}\b/g },
  { entity_type: "ID", regex: /\b(0[1-9]|1[0-2])[\/\-](0[1-9]|[12]\d|3[01])[\/\-](19|20)\d{2}\b|\b(19|20)\d{2}[\/\-](0[1-9]|1[0-2])[\/\-](0[1-9]|[12]\d|3[01])\b/g },
  { entity_type: "ADDRESS", regex: /\b\d+\s+[A-Za-z\s]+(?:Street|St|Avenue|Ave|Road|Rd|Boulevard|Blvd|Drive|Dr|Lane|Ln|Way|Court|Ct|Place|Pl|Circle|Cir)\b(?:\s*,\s*[A-Za-z][A-Za-z .'-]{1,40}\s*,\s*(?:AL|AK|AS|AZ|AR|CA|CO|CT|DC|DE|FL|GA|GU|HI|IA|ID|IL|IN|KS|KY|LA|MA|MD|ME|MI|MN|MO|MS|MT|NC|ND|NE|NH|NJ|NM|NV|NY|OH|OK|OR|PA|PR|RI|SC|SD|TN|TX|UT|VA|VI|VT|WA|WI|WV|WY)(?:\s+\d{5}(?:-\d{4})?)?)?/gi },
  { entity_type: "ADDRESS", regex: /\b\d{5}(?:-\d{4})?\b/g },
  { entity_type: "AFFILIATION", regex: /\b[A-Z][a-z]+(?:\s+[A-Z][a-z]+)*\s+(?:Inc|Corp|LLC|Ltd|Company|Co|Corporation|Limited)\b/g },
];

function isTransientGptDetectionError(error) {
  const message = String(error?.message || error || "");
  return /message channel closed|receiving end does not exist|Extension context invalidated|The message port closed/i.test(message);
}

function collectGptLocalHits(text, pattern, entityType) {
  const source = String(text || "");
  const hits = [];
  if (!source.trim()) {
    return hits;
  }
  const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`;
  const regex = new RegExp(pattern.source, flags);
  let match;
  while ((match = regex.exec(source)) !== null) {
    const matchedText = String(match[0] || "").trim();
    if (!matchedText) {
      continue;
    }
    hits.push({
      entity_type: entityType,
      start: match.index,
      end: match.index + matchedText.length,
      score: 0.78,
      text: matchedText,
    });
    if (hits.length >= 48) {
      break;
    }
  }
  return hits;
}

function runLocalGptFallbackDetection(text) {
  const source = String(text || "");
  if (!source.trim()) {
    return [];
  }

  const hits = [];
  GPT_LOCAL_FALLBACK_PATTERNS.forEach((pattern) => {
    hits.push(...collectGptLocalHits(source, pattern.regex, pattern.entity_type));
  });

  const seen = new Set();
  return hits
    .filter((item) => {
      const key = `${item.entity_type}:${item.start}:${item.end}:${item.text}`;
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    })
    .sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start));
}

function debugGptUi(eventName, details = {}) {
  if (!CLEAR_GPT_DEBUG) {
    return;
  }
  try {
    console.log("[CLEAR][GPT]", eventName, details);
  } catch (error) {
    // no-op
  }
}

async function getGptPresetKnowMoreData(entityType, policyMatchCount = 1) {
  const allConfigs = await loadGptKnowMoreConfig();
  const normalizedType = normalizeKnowMoreType(entityType);
  const config = (
    allConfigs[normalizedType]
    || GPT_FALLBACK_KNOW_MORE_CONFIGS[normalizedType]
    || allConfigs.ID
    || GPT_FALLBACK_KNOW_MORE_CONFIGS.ID
    || GPT_DEFAULT_KNOW_MORE_CONFIG
  );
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
        fact: `OpenAI may process ${label} for ${config.useCase}.`,
        accessor: "OpenAI",
        reason: `Needed for ${config.useCase}.`,
        fact_match: label,
      },
      {
        fact: `OpenAI may share ${label} with vendors and service providers that support infrastructure and analytics.`,
        accessor: "Vendors and service providers",
        reason: "Support operations such as hosting, analytics, and security.",
        fact_match: label,
      },
      {
        fact: `OpenAI policy language indicates ${config.policyFocus} can be retained in logs and operational records for safety, abuse prevention, and service reliability.`,
        accessor: "OpenAI operations and safety systems",
        reason: "Operational logs are used to investigate misuse, enforce policy, and maintain reliability.",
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
        risk: `${label} can increase ${config.riskA} when combined with usage and account context.`,
        risk_type: "Disclosure",
        explanation: `Policy basis: data may be processed and disclosed to service providers. Knowledge basis: aggregation and disclosure risks increase when data is reused across operational contexts.`,
      },
      {
        risk: `${label} can enable ${config.riskB} if retained or reused beyond the immediate task.`,
        risk_type: "Secondary use",
        explanation: `Policy basis: data may be used for service improvement and operational purposes. Knowledge basis: secondary use can expand exposure surface and reduce user control.`,
      },
      {
        risk: `${label} may increase breach impact because it can be linked with technical and account signals in shared operational environments.`,
        risk_type: "Aggregation",
        explanation: "Policy basis: information may flow through analytics, hosting, and security tooling. Knowledge basis: aggregation risk rises as more correlated identifiers are retained together.",
      },
    ];

  return {
    policy_match_count: Math.max(1, Number(policyMatchCount) || 1),
    facts,
    risks,
  };
}

async function detectGptSensitiveInfo(text) {
  const context = String(text || "");
  if (!context.trim()) {
    return [];
  }

  const localFallback = runDetectionPipeline(context, runLocalGptFallbackDetection(context));
  if (context.length >= GPT_REMOTE_DETECTION_MAX_CHARS) {
    return localFallback;
  }

  try {
    const detection = await invokeClearApi("getContext", { context });
    const remoteHits = runDetectionPipeline(context, detection?.sensitive_info);
    if (!localFallback.length) {
      return remoteHits;
    }
    if (!remoteHits.length) {
      return localFallback;
    }

    const merged = [...remoteHits];
    const seen = new Set(
      merged.map((item) => `${item?.entity_type || ""}:${item?.start ?? ""}:${item?.end ?? ""}:${String(item?.text || "")}`),
    );
    localFallback.forEach((item) => {
      const key = `${item?.entity_type || ""}:${item?.start ?? ""}:${item?.end ?? ""}:${String(item?.text || "")}`;
      if (!seen.has(key)) {
        seen.add(key);
        merged.push(item);
      }
    });
    return merged;
  } catch (error) {
    if (!isTransientGptDetectionError(error)) {
      console.warn("Falling back to local GPT detection:", error);
    }
    return localFallback;
  }
}

const style = document.createElement('style');
style.innerHTML = `
  @keyframes spin {
    0% { transform: rotate(0deg); }
    100% { transform: rotate(360deg); }
  }

  .myLoader {
    border: 2px solid #f3f3f3;
    border-top: 2px solid #3498db;
    border-radius: 50%;
    width: 16px;
    height: 16px;
    animation: spin 2s linear infinite;
  }

  .dashboard {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 10px;
    min-height: 180px;
  }

  .card {
    background: #ffffff;
    border: 1px solid rgba(148, 163, 184, 0.26);
    border-radius: 12px;
    box-shadow: 0 6px 18px rgba(15, 23, 42, 0.06);
    overflow-y: auto;
    padding: 10px;
  }

  .cardFact {
    grid-column: 1 / 2;
  }

  .cardRisk {
    grid-column: 2 / 3;
  }

  .clear-gpt-highlight-content mark {
    background-color: rgba(245, 158, 11, 0.85);
    color: transparent;
    border-radius: 6px;
    box-shadow: 0 0 0 1px rgba(245, 158, 11, 0.18);
  }

  .clear-gpt-highlight-rect {
    background-color: rgba(245, 158, 11, 0.85);
    border-radius: 6px;
    box-shadow: 0 0 0 1px rgba(245, 158, 11, 0.18);
  }

  .tabs {
    display: flex;
    gap: 6px;
    margin-bottom: 10px;
    overflow-x: auto;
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
    white-space: nowrap;
  }

  .tab.active {
    background: #1e293b;
    color: #fff;
    border-color: #1e293b;
    box-shadow: none;
  }

  .clear-popup-shell {
    color: #0f172a;
    font-family: "Avenir Next", "Segoe UI", "Helvetica Neue", sans-serif;
  }

  .clear-popup-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-bottom: 4px;
  }

  .clear-popup-inline {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
    min-width: 0;
  }

  .clear-popup-icon {
    color: #d97706;
    font-size: 15px;
    line-height: 1;
    flex: 0 0 auto;
  }

  .clear-popup-title {
    margin: 0;
    font-size: 14px;
    font-weight: 700;
    letter-spacing: -0.01em;
  }

  .clear-popup-chip-row {
    display: inline-flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-top: 0;
  }

  .clear-popup-chip {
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

  .clear-popup-chip strong {
    color: #b45309;
  }

  .clear-popup-actions {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 8px;
    margin-top: 6px;
  }

  .clear-popup-collapse {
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

  .clear-popup-collapse:hover {
    background: #f8fafc;
  }

  .clear-popup-button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    border: 1px solid rgba(148, 163, 184, 0.34);
    background: #ffffff;
    color: #0f172a;
    border-radius: 999px;
    padding: 6px 11px;
    font-size: 11px;
    font-weight: 700;
    cursor: pointer;
    transition: transform 120ms ease, box-shadow 120ms ease, border-color 120ms ease;
  }

  .clear-popup-button:hover {
    transform: none;
    box-shadow: 0 4px 10px rgba(15, 23, 42, 0.05);
    border-color: rgba(59, 130, 246, 0.24);
  }

  .clear-popup-button.secondary {
    background: transparent;
    color: #475569;
  }

  .clear-popup-close {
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
    transition: background 120ms ease, transform 120ms ease;
  }

  .clear-popup-close:hover {
    background: #f8fafc;
    transform: none;
  }

  .clear-popup-section-title {
    font-size: 12px;
    font-weight: 800;
    margin-bottom: 8px;
    letter-spacing: -0.01em;
  }

  .clear-popup-caption {
    margin-bottom: 8px;
    color: #475569;
    font-size: 11px;
    line-height: 1.4;
  }

  .clear-popup-item {
    padding: 9px;
    border-radius: 10px;
    background: #f8fafc;
    border: 1px solid rgba(226, 232, 240, 0.92);
    margin-top: 8px;
  }

  .clear-popup-item:first-of-type {
    margin-top: 0;
  }

  .clear-popup-meta {
    font-size: 10px;
    color: #64748b;
    margin-bottom: 4px;
    text-transform: uppercase;
    letter-spacing: 0.03em;
    font-weight: 700;
  }

  .clear-popup-body {
    font-size: 12px;
    color: #0f172a;
    line-height: 1.45;
  }

  .clear-popup-toggle {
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

  .clear-popup-toggle:hover {
    color: #1d4ed8;
  }

  .clear-popup-detail {
    display: none;
    margin-top: 8px;
    padding-top: 8px;
    border-top: 1px solid rgba(226, 232, 240, 0.95);
    color: #475569;
    font-size: 11px;
    line-height: 1.5;
  }

  .clear-risk-badge {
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

  @media (max-width: 720px) {
    .dashboard {
      grid-template-columns: 1fr;
    }

    .cardFact,
    .cardRisk {
      grid-column: auto;
    }
  }
`;
document.getElementsByTagName('head')[0].appendChild(style);

let sensitiveData = [];
const GPT_DETECTION_DEBOUNCE_MS = 320;

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const renderHighlightedText = (rawValue, sensitiveTexts = []) => {
  let highlightedText = String(rawValue || '').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const uniqueTexts = [...new Set((sensitiveTexts || []).filter(Boolean))].sort((a, b) => b.length - a.length);
  uniqueTexts.forEach((sensitiveText) => {
    highlightedText = highlightedText.replace(
      new RegExp(escapeRegExp(sensitiveText), 'g'),
      (match) => `<mark>${match}</mark>`,
    );
  });
  return highlightedText.replace(/\n/g, '<br>');
};

function collectGptVisibleTextEntries(element) {
  const entries = [];
  if (!(element instanceof HTMLElement)) {
    return entries;
  }

  const walker = document.createTreeWalker(
    element,
    NodeFilter.SHOW_TEXT,
    {
      acceptNode(node) {
        if (!(node instanceof Text)) {
          return NodeFilter.FILTER_REJECT;
        }
        if (!node.nodeValue || !node.nodeValue.trim()) {
          return NodeFilter.FILTER_REJECT;
        }
        const parent = node.parentElement;
        if (!parent) {
          return NodeFilter.FILTER_REJECT;
        }
        const tagName = parent.tagName;
        if (tagName === 'SCRIPT' || tagName === 'STYLE') {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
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

function getGptTextHighlightRanges(text, sensitiveTexts) {
  const source = String(text || '');
  const candidates = [...new Set((sensitiveTexts || []).filter(Boolean))]
    .map((value) => String(value))
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);

  const ranges = [];
  candidates.forEach((candidate) => {
    let startIndex = 0;
    while (startIndex < source.length) {
      const matchIndex = source.indexOf(candidate, startIndex);
      if (matchIndex < 0) {
        break;
      }
      const matchEnd = matchIndex + candidate.length;
      const overlaps = ranges.some((range) => matchIndex < range.end && matchEnd > range.start);
      if (!overlaps) {
        ranges.push({ start: matchIndex, end: matchEnd });
      }
      startIndex = matchIndex + Math.max(candidate.length, 1);
    }
  });

  return ranges.sort((a, b) => a.start - b.start || a.end - b.end);
}

function ensureGptRectHighlightLayer(promptEl) {
  if (!(promptEl instanceof HTMLElement)) {
    return null;
  }
  if (promptEl._clearRectHighlightLayer instanceof HTMLElement) {
    return promptEl._clearRectHighlightLayer;
  }

  const layer = document.createElement('div');
  layer.className = 'clear-gpt-rect-highlight-layer';
  layer.style.position = 'absolute';
  layer.style.pointerEvents = 'none';
  layer.style.zIndex = '1';
  layer.style.overflow = 'hidden';
  layer.style.background = 'transparent';
  layer.style.display = 'none';

  const container = promptEl.parentNode;
  if (container instanceof HTMLElement) {
    container.style.position = 'relative';
    container.appendChild(layer);
    promptEl._clearRectHighlightLayer = layer;
    return layer;
  }

  return null;
}

function getGptRectHighlightLayer(promptEl) {
  return promptEl?._clearRectHighlightLayer instanceof HTMLElement
    ? promptEl._clearRectHighlightLayer
    : null;
}

function syncGptRectHighlightLayer(promptEl, layer = getGptRectHighlightLayer(promptEl)) {
  if (!(promptEl instanceof HTMLElement) || !(layer instanceof HTMLElement)) {
    return;
  }

  layer.style.display = 'block';

  const parent = promptEl.offsetParent instanceof HTMLElement ? promptEl.offsetParent : promptEl.parentElement;
  const parentRect = parent?.getBoundingClientRect?.();
  const rect = promptEl.getBoundingClientRect();
  const parentComputed = parent instanceof HTMLElement ? window.getComputedStyle(parent) : null;
  const parentBorderTop = parentComputed ? (parseFloat(parentComputed.borderTopWidth || '0') || 0) : 0;
  const parentBorderLeft = parentComputed ? (parseFloat(parentComputed.borderLeftWidth || '0') || 0) : 0;

  let top = promptEl.offsetTop;
  let left = promptEl.offsetLeft;
  if (parentRect) {
    top = rect.top - parentRect.top - parentBorderTop + (parent?.scrollTop || 0);
    left = rect.left - parentRect.left - parentBorderLeft + (parent?.scrollLeft || 0);
  }

  layer.style.top = `${Math.round(top)}px`;
  layer.style.left = `${Math.round(left)}px`;
  layer.style.width = `${Math.round(promptEl.offsetWidth)}px`;
  layer.style.height = `${Math.round(promptEl.offsetHeight)}px`;
}

function clearGptRectHighlights(promptEl) {
  const layer = getGptRectHighlightLayer(promptEl);
  if (layer) {
    layer.innerHTML = '';
    layer.style.display = 'none';
    layer.style.width = '0px';
    layer.style.height = '0px';
  }
}

function syncGptPromptScrollbarState(promptEl) {
  if (!(promptEl instanceof HTMLElement)) {
    return;
  }

  const applyState = () => {
    if (!promptEl.isConnected) {
      return;
    }
    const promptText = getGptEditableText(promptEl).trim();
    const shouldHideVerticalScrollbar = !promptText || promptEl.scrollHeight <= promptEl.clientHeight + 1;
    if (shouldHideVerticalScrollbar) {
      promptEl.style.overflowY = 'hidden';
      promptEl.scrollTop = 0;
    } else {
      promptEl.style.removeProperty('overflow-y');
    }
  };

  requestAnimationFrame(applyState);
}

function renderGptRectHighlights(promptEl, sensitiveTexts = []) {
  if (!(promptEl instanceof HTMLElement)) {
    return;
  }
  const layer = ensureGptRectHighlightLayer(promptEl);
  if (!(layer instanceof HTMLElement)) {
    return;
  }

  syncGptRectHighlightLayer(promptEl, layer);
  layer.innerHTML = '';

  const normalizedSensitiveTexts = [...new Set((sensitiveTexts || []).filter(Boolean).map((value) => String(value)))];
  if (!normalizedSensitiveTexts.length) {
    return;
  }

  const layerRect = layer.getBoundingClientRect();
  collectGptVisibleTextEntries(promptEl).forEach((entry) => {
    const ranges = getGptTextHighlightRanges(entry.text, normalizedSensitiveTexts);
    if (!ranges.length) {
      return;
    }

    ranges.forEach((range) => {
      const domRange = document.createRange();
      domRange.setStart(entry.node, range.start);
      domRange.setEnd(entry.node, range.end);
      Array.from(domRange.getClientRects()).forEach((rect) => {
        if (rect.width <= 0 || rect.height <= 0) {
          return;
        }
        const marker = document.createElement('div');
        marker.className = 'clear-gpt-highlight-rect';
        marker.style.position = 'absolute';
        marker.style.left = `${Math.round(rect.left - layerRect.left + layer.scrollLeft)}px`;
        marker.style.top = `${Math.round(rect.top - layerRect.top + layer.scrollTop)}px`;
        marker.style.width = `${Math.round(rect.width)}px`;
        marker.style.height = `${Math.round(rect.height)}px`;
        layer.appendChild(marker);
      });
      domRange.detach?.();
    });
  });
}

function clearGptPromptHighlights(promptEl) {
  if (promptEl instanceof HTMLTextAreaElement || promptEl instanceof HTMLInputElement) {
    const highlightDiv = getGptHighlightOverlay(promptEl);
    if (highlightDiv) {
      highlightDiv.innerHTML = '';
    }
    return;
  }
  clearGptRectHighlights(promptEl);
}

const getGptHighlightOverlay = (promptEl) => {
  if (!(promptEl instanceof HTMLElement)) {
    return null;
  }
  return promptEl._clearHighlightOverlay instanceof HTMLElement
    ? promptEl._clearHighlightOverlay
    : null;
};

const clearGptHighlights = () => {
  getGptPromptElements().forEach((promptEl) => {
    promptEl._clearLastSensitiveTexts = [];
    promptEl._clearLastRequestedText = "";
    promptEl._clearPendingText = "";
    clearGptPromptHighlights(promptEl);
  });
};

function hideGptSuggestionBox() {
  const suggestionBox = document.getElementById("sgtBox");
  if (suggestionBox) {
    suggestionBox.style.display = "none";
  }
  if (window.__clearGPTSuggestionFollowFrame) {
    cancelAnimationFrame(window.__clearGPTSuggestionFollowFrame);
    window.__clearGPTSuggestionFollowFrame = null;
  }
  sensitiveData = [];
  clearGptHighlights();
}

{
  const addCloseButton = (id) => {
    const suggestionBox = document.getElementById('sgtBox');
    const sBoxDiv = document.getElementById(id);
    if (!sBoxDiv || sBoxDiv.querySelector('.clear-close-btn')) {
      return;
    }
    const closeButton = document.createElement('button');
    closeButton.className = 'clear-close-btn';
    closeButton.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1" stroke-linecap="round" stroke-linejoin="round" class="feather feather-x"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>';
    closeButton.style.position = 'absolute';
    closeButton.style.top = '10px';
    closeButton.style.right = '10px';
    closeButton.style.border = 'none';
    closeButton.style.background = 'transparent';
    closeButton.style.cursor = 'pointer';
    closeButton.style.padding = '0';
    closeButton.classList.add('clear-popup-close');

    closeButton.addEventListener('click', async () => {
      if (gptAttemptState.warningTriggered) {
        hideGptSuggestionBox();
        await finalizeGptAttempt("popup_close", {
          promptTextOverride: gptAttemptState.lastPromptText || getGptPromptText(),
          submitted: false,
          userActionOverride: "close_popup",
        });
        return;
      }
      hideGptSuggestionBox();
    });

    sBoxDiv.appendChild(closeButton);
  };

  const syncHighlightOverlay = (div, highlightDiv = getGptHighlightOverlay(div)) => {
    if (!(div instanceof HTMLElement) || !(highlightDiv instanceof HTMLElement)) {
      return;
    }

    const computedStyles = window.getComputedStyle(div);
    const parent = div.offsetParent instanceof HTMLElement ? div.offsetParent : div.parentElement;
    const parentRect = parent?.getBoundingClientRect?.();
    const rect = div.getBoundingClientRect();
    const parentComputed = parent instanceof HTMLElement ? window.getComputedStyle(parent) : null;
    const parentBorderTop = parentComputed ? (parseFloat(parentComputed.borderTopWidth || "0") || 0) : 0;
    const parentBorderLeft = parentComputed ? (parseFloat(parentComputed.borderLeftWidth || "0") || 0) : 0;

    let top = div.offsetTop;
    let left = div.offsetLeft;
    if (parentRect) {
      top = rect.top - parentRect.top - parentBorderTop + (parent?.scrollTop || 0);
      left = rect.left - parentRect.left - parentBorderLeft + (parent?.scrollLeft || 0);
    }

    highlightDiv.style.top = `${Math.round(top)}px`;
    highlightDiv.style.left = `${Math.round(left)}px`;
    highlightDiv.style.width = `${Math.round(div.offsetWidth)}px`;
    highlightDiv.style.height = `${Math.round(div.offsetHeight)}px`;
    highlightDiv.style.padding = computedStyles.padding;
    highlightDiv.style.fontFamily = computedStyles.fontFamily;
    highlightDiv.style.fontSize = computedStyles.fontSize;
    highlightDiv.style.fontWeight = computedStyles.fontWeight;
    highlightDiv.style.lineHeight = computedStyles.lineHeight;
    highlightDiv.style.letterSpacing = computedStyles.letterSpacing;
    highlightDiv.style.whiteSpace = computedStyles.whiteSpace;
    highlightDiv.style.wordBreak = computedStyles.wordBreak;
    highlightDiv.style.textAlign = computedStyles.textAlign;
    highlightDiv.style.textIndent = computedStyles.textIndent;
    highlightDiv.style.textTransform = computedStyles.textTransform;
    highlightDiv.style.tabSize = computedStyles.tabSize;
    highlightDiv.style.direction = computedStyles.direction;
    highlightDiv.style.border = computedStyles.border;
    highlightDiv.style.borderRadius = computedStyles.borderRadius;
    highlightDiv.scrollTop = div.scrollTop;
    highlightDiv.scrollLeft = div.scrollLeft;
  };

  const highlightMatch = (stringA, stringB) => {
    const escapedStringB = stringB.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(escapedStringB, 'g');
    const highlightedString = stringA.replace(regex, (match) => {
      return `<span style="background-color: orange; border-radius: 4px; padding: 2px 2px 2px 2px;">${match}</span>`;
    });
    return highlightedString;
  }

  const renderCompactSuggestionBox = (suggestionBox, sensitiveSummary) => {
    const detectedSensitiveInfo = (sensitiveSummary || []).map((item) => item.entityType).filter(Boolean);
    suggestionBox.dataset.clearExpanded = '0';
    suggestionBox.innerHTML = `<div id="suggestionBox" class="clear-popup-shell">
      <div class="clear-popup-header">
        <div class="clear-popup-inline">
          <span class="clear-popup-icon">⚠</span>
          <div class="clear-popup-title">The input contains possible sensitive information:</div>
          <div class="clear-popup-chip-row">
            ${detectedSensitiveInfo.map((type) => `<span class="clear-popup-chip">${type}</span>`).join('')}
          </div>
        </div>
      </div>
    </div>`;
  };

  const addButton = (suggestionBox, sensitiveSummary, positionAndSizeSuggestionBox, addCloseButton) => {
    renderCompactSuggestionBox(suggestionBox, sensitiveSummary);
    const sBoxDiv = document.getElementById('suggestionBox');
    let actionsDiv = document.getElementById('suggestionActions');
    if (!actionsDiv) {
      actionsDiv = document.createElement('div');
      actionsDiv.id = 'suggestionActions';
      actionsDiv.className = 'clear-popup-actions';
      sBoxDiv.appendChild(actionsDiv);
    }
    const suggestionButton = document.createElement('button');
    suggestionButton.innerText = 'Learn More';
    suggestionButton.className = 'clear-popup-button';

    actionsDiv.appendChild(suggestionButton);

    const loader = document.createElement('div');
    loader.className = 'myLoader';
    loader.style.display = 'none';
    actionsDiv.appendChild(loader);

    const fetchSensitiveInfo = async (sensitiveSummary) => {
      const fetchPromises = sensitiveSummary.map(async (item) => ({
          sensitive: item.entityType,
          data: await getGptPresetKnowMoreData(item.entityType, item.count),
        }));
    
      const results = await Promise.all(fetchPromises);
      results.forEach(result => {
        sensitiveData.push(result);
      });
      loader.style.display = 'none';

      generateTabs(sensitiveData, sensitiveSummary, positionAndSizeSuggestionBox, addCloseButton);
    };

    suggestionButton.addEventListener('click', async () => {
      if (suggestionBox.dataset.clearExpanded === '1') {
        renderCompactSuggestionBox(suggestionBox, sensitiveSummary);
        addButton(suggestionBox, sensitiveSummary, positionAndSizeSuggestionBox, addCloseButton);
        addCloseButton('sgtBox');
        positionAndSizeSuggestionBox();
        return;
      }
      try {
        gptAttemptState.knowMoreClicked = true;
        loader.style.display = 'block';
        sensitiveData = [];
        await fetchSensitiveInfo(sensitiveSummary);
      } catch (error) {
        console.error('Error:', error);
      }
      positionAndSizeSuggestionBox();
    });
  };

  const generateTabs = (data, sensitiveSummary, positionAndSizeSuggestionBox, addCloseButton) => {
    const suggestionBox = document.getElementById('sgtBox');
    suggestionBox.dataset.clearExpanded = '1';
    let tabHTML = `<div class="tabs">
      <button type="button" id="clear-popup-collapse" class="clear-popup-collapse" aria-label="Collapse details">
        <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <path d="M15 18l-6-6 6-6"></path>
        </svg>
      </button>`;
    let contentHTML = '';

    data.forEach((item, index) => {
      tabHTML += `<div class="tab${index === 0 ? ' active' : ''}" data-index="${index}">${item.sensitive}</div>`;
      contentHTML += `<div class="tab-content" id="tab-content-${index}" style="display: ${index === 0 ? 'block' : 'none'};">`;

      let cardHTML = `<div class="dashboard">`;
      let cardFact = `<div class="card cardFact"><div class="clear-popup-section-title">Policy Snippets</div>`;
      let cardRisk = `<div class="card cardRisk"><div class="clear-popup-section-title">Potential Risks</div>`;

      item.data.facts.forEach((fact, factIndex) => {
        cardFact += `
          <div class="clear-popup-item">
            <div class="clear-popup-meta">Data accessor</div>
            <div class="clear-popup-body">${fact.accessor}</div>
            <div class="clear-popup-meta" style="margin-top: 10px;">Reason</div>
            <div class="clear-popup-body">${fact.reason}</div>
            <button type="button" class="togglePolicy clear-popup-toggle" data-id="policy${index}_${factIndex}">Refer to original text</button>
            <span class="policyContent clear-popup-detail" id="policy${index}_${factIndex}">
            ${highlightMatch(fact.fact, fact.fact_match)}
            </span>
          </div>
        `;
      });
      cardFact += `</div>`;

      item.data.risks.forEach((risk, riskIndex) => {
        cardRisk += `
          <div class="clear-popup-item">
            <span class="clear-risk-badge">${risk.risk_type}</span>
            <div class="clear-popup-body">${risk.risk}</div>
            <button type="button" class="toggleRisk clear-popup-toggle" data-id="riskExp${index}_${riskIndex}">Detailed explanation</button>
            <span class="riskContent clear-popup-detail" id="riskExp${index}_${riskIndex}">
            ${risk.explanation}
            </span>
          </div>
        `;
      });
      cardRisk += `</div>`;

      cardHTML += cardFact + cardRisk;
      cardHTML += '</div>';
      contentHTML += cardHTML;
      contentHTML += '</div>';
    });

    tabHTML += '</div>';
    suggestionBox.innerHTML = tabHTML + contentHTML;

    const tabs = document.querySelectorAll('.tab');
    const tabContents = document.querySelectorAll('.tab-content');

    tabs.forEach(tab => {
      tab.addEventListener('click', () => {
        const index = tab.getAttribute('data-index');
        tabs.forEach(t => t.classList.remove('active'));
        tab.classList.add('active');

        tabContents.forEach(content => {
          content.style.display = 'none';
        });
        document.getElementById(`tab-content-${index}`).style.display = 'block';
      });
    });

    const collapseButton = document.getElementById('clear-popup-collapse');
    if (collapseButton) {
      collapseButton.addEventListener('click', () => {
        renderCompactSuggestionBox(suggestionBox, sensitiveSummary);
        addButton(suggestionBox, sensitiveSummary, positionAndSizeSuggestionBox, addCloseButton);
        addCloseButton('sgtBox');
        positionAndSizeSuggestionBox();
      });
    }

    addCloseButton('sgtBox');
    positionAndSizeSuggestionBox();
  };

  const bindPromptDiv = (div) => {
    if (!div || div.dataset.clearBound === "1") {
      return;
    }
    div.dataset.clearBound = "1";
    const usesOverlayHighlight = div instanceof HTMLTextAreaElement || div instanceof HTMLInputElement;

    let suggestionBox;
    if (!document.getElementById('sgtBox')) {
      suggestionBox = document.createElement('div');
      suggestionBox.id = 'sgtBox';
      suggestionBox.style.position = 'fixed';
      suggestionBox.style.background = '#f8fafc';
      suggestionBox.style.border = '1px solid rgba(148, 163, 184, 0.28)';
      suggestionBox.style.borderRadius = '14px';
      suggestionBox.style.padding = '12px';
      suggestionBox.style.marginTop = '-1em';
      suggestionBox.style.zIndex = '1000';
      suggestionBox.style.overflowX = 'hidden';
      suggestionBox.style.overflowY = 'auto';
      suggestionBox.style.boxShadow = '0 10px 24px rgba(15, 23, 42, 0.10)';
      suggestionBox.style.display = 'none';
      document.body.appendChild(suggestionBox);
    } else {
      suggestionBox = document.getElementById('sgtBox');
    }

    const positionAndSizeSuggestionBox = () => {
      const rect = div.getBoundingClientRect();
      const gap = 8;
      const viewportPadding = 16;
      const visibleTop = Math.max(viewportPadding, Math.min(rect.top, window.innerHeight - viewportPadding));
      const visibleBottom = Math.max(visibleTop, Math.min(rect.bottom, window.innerHeight - viewportPadding));
      const visibleHeight = Math.max(0, visibleBottom - visibleTop);
      const anchorTop = visibleHeight > 0 ? visibleTop : Math.max(viewportPadding, rect.top);
      const anchorBottom = visibleHeight > 0 ? visibleBottom : Math.min(window.innerHeight - viewportPadding, rect.bottom);
      const availableAbove = Math.max(160, anchorTop - viewportPadding - gap);
      const availableBelow = Math.max(160, window.innerHeight - anchorBottom - viewportPadding - gap);
      const placeAbove = availableAbove > availableBelow;
      const requestedHeight = suggestionBox.dataset.clearExpanded === '1'
        ? Math.floor(window.innerHeight * 0.72)
        : Math.floor(window.innerHeight * 0.45);
      const maxHeight = Math.max(220, Math.min(requestedHeight, placeAbove ? availableAbove : availableBelow));
      const popupHeight = Math.min(suggestionBox.scrollHeight || suggestionBox.offsetHeight || 0, maxHeight);
      const measuredWidth = Math.max(rect.width || 0, suggestionBox.offsetWidth || 0, 260);
      const width = Math.min(Math.max(320, measuredWidth), window.innerWidth - viewportPadding * 2);
      const top = placeAbove
        ? Math.max(viewportPadding, anchorTop - popupHeight - gap)
        : Math.min(window.innerHeight - viewportPadding - popupHeight, anchorBottom + gap);
      suggestionBox.style.width = `${width}px`;
      suggestionBox.style.maxHeight = `${Math.floor(maxHeight)}px`;
      suggestionBox.style.top = `${top}px`;
      suggestionBox.style.left = `${Math.max(viewportPadding, Math.min(rect.left, window.innerWidth - width - viewportPadding))}px`;
    };

    const startFollowingSuggestionBox = () => {
      if (window.__clearGPTSuggestionFollowFrame) {
        cancelAnimationFrame(window.__clearGPTSuggestionFollowFrame);
      }
      window.__clearGPTSuggestionFollowFrame = requestAnimationFrame(() => {
        window.__clearGPTSuggestionFollowFrame = null;
        if (!suggestionBox.isConnected || suggestionBox.style.display === 'none' || !div.isConnected) {
          return;
        }
        positionAndSizeSuggestionBox();
      });
    };

    const scheduleGptDetection = (delayMs) => {
      if (div._clearDetectionTimer) {
        clearTimeout(div._clearDetectionTimer);
      }
      div._clearDetectionTimer = setTimeout(() => {
        div._clearDetectionTimer = null;
        void processGptDetection();
      }, delayMs);
    };

    const scheduleGptDetectionAfterPaint = () => {
      requestAnimationFrame(() => {
        scheduleGptDetection(0);
      });
    };

    const renderPromptHighlights = (rawValue, sensitiveTexts = []) => {
      if (usesOverlayHighlight) {
        const highlightDiv = getGptHighlightOverlay(div);
        if (highlightDiv) {
          highlightDiv.innerHTML = renderHighlightedText(rawValue, sensitiveTexts);
          syncHighlightOverlay(div, highlightDiv);
        }
        return;
      }
      renderGptRectHighlights(div, sensitiveTexts);
    };

    const clearGptWarningUi = ({ preserveAttemptState = false } = {}) => {
      debugGptUi("clear-ui", {
        preserveAttemptState,
        text: getGptEditableText(div),
      });
      if (div._clearDetectionTimer) {
        clearTimeout(div._clearDetectionTimer);
        div._clearDetectionTimer = null;
      }
      div._clearDetectionQueued = false;
      div._clearLastSensitiveTexts = [];
      div._clearLastRequestedText = "";
      div._clearPendingText = "";
      div._clearDetectionGeneration = Number(div._clearDetectionGeneration || 0) + 1;
      suggestionBox.style.display = 'none';
      clearGptPromptHighlights(div);
      if (typeof div.scrollTop === 'number') {
        div.scrollTop = 0;
      }
      if (typeof div.scrollLeft === 'number') {
        div.scrollLeft = 0;
      }
      syncGptPromptScrollbarState(div);
      if (!preserveAttemptState) {
        resetGptAttemptState();
      }
    };

    const reconcileGptWarningUiImmediately = ({ preserveAttemptStateWhenClear = true } = {}) => {
      const currentText = getGptEditableText(div);
      debugGptUi("reconcile-ui", {
        text: currentText,
        preserveAttemptStateWhenClear,
      });

      if (!currentText.trim()) {
        clearGptWarningUi({ preserveAttemptState: !preserveAttemptStateWhenClear });
        return false;
      }

      const sensitiveInfo = runDetectionPipeline(currentText, runLocalGptFallbackDetection(currentText));
      debugGptUi("reconcile-ui-result", {
        text: currentText,
        sensitiveCount: sensitiveInfo.length,
        sensitiveTexts: sensitiveInfo.map((item) => item.text),
      });
      if (!sensitiveInfo.length) {
        clearGptWarningUi({ preserveAttemptState: preserveAttemptStateWhenClear });
        return false;
      }

      const entityTypeCounts = countEntityTypes(sensitiveInfo);
      const sensitiveSummary = Object.keys(entityTypeCounts).map((entityType) => ({
        entityType,
        count: entityTypeCounts[entityType],
      }));
      const uniqueTexts = [...new Set(sensitiveInfo.map((item) => item.text).filter(Boolean))]
        .sort((a, b) => b.length - a.length);

      div._clearLastSensitiveTexts = uniqueTexts;
      div._clearLastRequestedText = currentText;
      if (!gptAttemptState.warningTriggered) {
        gptAttemptState.warningTriggered = true;
        gptAttemptState.warningShownAtUnixMs = Date.now();
        gptAttemptState.beforeCounts = { ...entityTypeCounts };
      }
      gptAttemptState.peakCounts = mergeMaxEntityCounts(gptAttemptState.peakCounts, entityTypeCounts);

      addButton(suggestionBox, sensitiveSummary, positionAndSizeSuggestionBox, addCloseButton);
      suggestionBox.style.display = 'block';
      startFollowingSuggestionBox();
      renderPromptHighlights(currentText, uniqueTexts);
      syncGptPromptScrollbarState(div);
      addCloseButton('sgtBox');
      positionAndSizeSuggestionBox();
      return true;
    };

    const scheduleImmediateUiReconcile = () => {
      if (div._clearUiReconcileFrame) {
        cancelAnimationFrame(div._clearUiReconcileFrame);
      }
      div._clearUiReconcileFrame = requestAnimationFrame(() => {
        div._clearUiReconcileFrame = null;
        reconcileGptWarningUiImmediately({ preserveAttemptStateWhenClear: true });
      });
    };

    const processGptDetection = async () => {
      if (div._clearDetectionInFlight) {
        div._clearDetectionQueued = true;
        return;
      }

      div._clearDetectionInFlight = true;
      try {
        while (true) {
          div._clearDetectionQueued = false;
          const value = getGptEditableText(div);
          const previousSensitiveTexts = Array.isArray(div._clearLastSensitiveTexts)
            ? div._clearLastSensitiveTexts
            : [];
          const snapshotGeneration = Number(div._clearDetectionGeneration || 0);

          // Keep the overlay in sync immediately so the user sees the latest text shape.
          renderPromptHighlights(value, previousSensitiveTexts);

          if (!value.trim()) {
            clearGptWarningUi();
            return;
          }

          if (div._clearLastRequestedText === value) {
            return;
          }

          div._clearLastRequestedText = value;
          div._clearPendingText = value;

          const sensitiveInfo = runDetectionPipeline(value, runLocalGptFallbackDetection(value));
          if (snapshotGeneration !== Number(div._clearDetectionGeneration || 0) || value !== getGptEditableText(div)) {
            if (div._clearDetectionQueued) {
              continue;
            }
            return;
          }

          const entityTypeCounts = countEntityTypes(sensitiveInfo);
          const detectedSensitiveInfo = Object.keys(entityTypeCounts);
          const sensitiveSummary = detectedSensitiveInfo.map((entityType) => ({
            entityType,
            count: entityTypeCounts[entityType],
          }));
          gptAttemptState.peakCounts = mergeMaxEntityCounts(
            gptAttemptState.peakCounts,
            entityTypeCounts,
          );

          if (sensitiveSummary.length > 0) {
            if (!gptAttemptState.warningTriggered) {
              gptAttemptState.warningTriggered = true;
              gptAttemptState.warningShownAtUnixMs = Date.now();
              gptAttemptState.beforeCounts = { ...entityTypeCounts };
            }
            addButton(suggestionBox, sensitiveSummary, positionAndSizeSuggestionBox, addCloseButton);
            suggestionBox.style.display = 'block';
            startFollowingSuggestionBox();
          } else {
            suggestionBox.style.display = 'none';
          }

          const uniqueTexts = [...new Set(sensitiveInfo.map((item) => item.text).filter(Boolean))]
            .sort((a, b) => b.length - a.length);
          div._clearLastSensitiveTexts = uniqueTexts;
          renderPromptHighlights(value, uniqueTexts);
          syncGptPromptScrollbarState(div);
          addCloseButton('sgtBox');
          positionAndSizeSuggestionBox();

          if (!div._clearDetectionQueued) {
            return;
          }
        }
      } catch (error) {
        const currentValue = getGptEditableText(div);
        const previousSensitiveTexts = Array.isArray(div._clearLastSensitiveTexts)
          ? div._clearLastSensitiveTexts
          : [];
        suggestionBox.innerHTML = `<div id="suggestionBox" class="clear-popup-shell">
          <div class="clear-popup-header">
            <div class="clear-popup-inline">
              <span class="clear-popup-icon">⚠</span>
              <div class="clear-popup-title">Local PII detection failed</div>
            </div>
          </div>
          <div class="clear-popup-caption"><strong>${(error?.message || 'Unknown error').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</strong></div>
        </div>`;
        if (!currentValue.trim()) {
          clearGptWarningUi();
          return;
        }
        suggestionBox.style.display = 'block';
        startFollowingSuggestionBox();
        renderPromptHighlights(currentValue, previousSensitiveTexts);
        syncGptPromptScrollbarState(div);
        addCloseButton('sgtBox');
        positionAndSizeSuggestionBox();
      } finally {
        div._clearDetectionInFlight = false;
        if (div._clearDetectionQueued) {
          scheduleGptDetection(0);
        }
      }
    };

    positionAndSizeSuggestionBox();

    div.style.position = 'relative';
    div.style.background = 'transparent';
    div.style.zIndex = '2';

    div.addEventListener('input', (inputEvent) => {
      markGptAttemptStarted();
      const currentText = getGptEditableText(div);
      gptAttemptState.lastPromptText = currentText;
      const inputType = String(inputEvent?.inputType || "");
      debugGptUi("input", {
        inputType,
        text: currentText,
        hadWarning: suggestionBox.style.display !== 'none',
        previousSensitiveTexts: Array.isArray(div._clearLastSensitiveTexts) ? div._clearLastSensitiveTexts : [],
      });
      if (inputType.startsWith("insert") && inputType !== "insertFromPaste") {
        gptAttemptState.typedCount += 1;
      }
      div._clearDetectionGeneration = Number(div._clearDetectionGeneration || 0) + 1;

      let highlightDiv = getGptHighlightOverlay(div);
      if (usesOverlayHighlight && !highlightDiv) {
        highlightDiv = document.createElement('div');
        highlightDiv.className = 'clear-gpt-highlight-content';
        highlightDiv.style.position = 'absolute';
        highlightDiv.style.zIndex = '1';
        highlightDiv.style.color = 'transparent';
        highlightDiv.style.whiteSpace = 'pre-wrap';
        highlightDiv.style.wordWrap = 'break-word';
        highlightDiv.style.overflowWrap = 'break-word';
        highlightDiv.style.pointerEvents = 'none';
        highlightDiv.style.boxSizing = 'border-box';
        highlightDiv.style.overflow = 'hidden';

        const container = div.parentNode;
        container.style.position = 'relative';
        container.appendChild(highlightDiv);
        div._clearHighlightOverlay = highlightDiv;
      }

      if (usesOverlayHighlight && highlightDiv) {
        syncHighlightOverlay(div, highlightDiv);
      }

      const previousSensitiveTexts = Array.isArray(div._clearLastSensitiveTexts)
        ? div._clearLastSensitiveTexts
        : [];

      if (!currentText.trim()) {
        clearGptWarningUi();
        return;
      }

      syncGptPromptScrollbarState(div);

      if (previousSensitiveTexts.length > 0 || suggestionBox.style.display !== 'none') {
        reconcileGptWarningUiImmediately({ preserveAttemptStateWhenClear: true });
      }

      const immediateInput = inputType === "insertFromPaste" || inputType.startsWith("delete");
      scheduleGptDetection(immediateInput ? 0 : GPT_DETECTION_DEBOUNCE_MS);
    });

    div.addEventListener('beforeinput', (event) => {
      const inputType = String(event?.inputType || "");
      debugGptUi("beforeinput", {
        inputType,
        text: getGptEditableText(div),
      });
      if (inputType.startsWith("insertFromPaste")) {
        div._clearDetectionGeneration = Number(div._clearDetectionGeneration || 0) + 1;
        scheduleGptDetectionAfterPaint();
        return;
      }
      if (inputType.startsWith("delete") || inputType.startsWith("historyUndo") || inputType.startsWith("historyRedo")) {
        requestAnimationFrame(() => {
          reconcileGptWarningUiImmediately({ preserveAttemptStateWhenClear: true });
        });
        }
    }, true);

    div.addEventListener('scroll', () => {
      if (usesOverlayHighlight) {
        syncHighlightOverlay(div);
        return;
      }
      renderGptRectHighlights(div, Array.isArray(div._clearLastSensitiveTexts) ? div._clearLastSensitiveTexts : []);
    }, { passive: true });

    div.addEventListener('paste', () => {
      markGptAttemptStarted();
      gptAttemptState.pasteCount += 1;
      debugGptUi("paste", {
        text: getGptEditableText(div),
      });
      if (div._clearDetectionGeneration) {
        div._clearDetectionGeneration += 1;
      }
      scheduleGptDetectionAfterPaint();
    });

    if (!div._clearContentObserver) {
      div._clearContentObserver = new MutationObserver(() => {
        debugGptUi("mutation", {
          text: getGptEditableText(div),
        });
        scheduleImmediateUiReconcile();
      });
      div._clearContentObserver.observe(div, {
        childList: true,
        characterData: true,
        subtree: true,
      });
    }

    if (!window.__clearGPTPositionListenersBound) {
      window.addEventListener('resize', () => {
        if (typeof window.__clearGPTSuggestionFollowFrame !== 'undefined' && window.__clearGPTSuggestionFollowFrame !== null) {
          positionAndSizeSuggestionBox();
        }
      });
      window.__clearGPTPositionListenersBound = true;
    }
  };

  getGptPromptElements().forEach(bindPromptDiv);

  const observer = new MutationObserver(() => {
    getGptPromptElements().forEach(bindPromptDiv);
  });
  observer.observe(document.body, { childList: true, subtree: true });
}

async function finalizeGptAttempt(
  triggerSource,
  {
    promptTextOverride = "",
    submitted = true,
    userActionOverride = null,
  } = {},
) {
  if (gptSubmitLoggingInFlight) {
    return;
  }

  const promptText = String(
    promptTextOverride || getGptPromptText() || gptAttemptState.lastPromptText || "",
  ).trim();
  const warningTriggered = Boolean(gptAttemptState.warningTriggered);
  const beforeCounts = gptAttemptState.beforeCounts || {};
  const peakCounts = gptAttemptState.peakCounts || {};
  if (!promptText && !warningTriggered) {
    return;
  }

  gptSubmitLoggingInFlight = true;
  markGptAttemptStarted();
  const decisionAtUnixMs = Date.now();
  const warningExposureIndex = warningTriggered ? await nextWarningExposureIndex() : null;
  try {
    const beforeTotal = sumEntityCount(beforeCounts);
    const inputMode = inferInputModeFromCounts(gptAttemptState.typedCount, gptAttemptState.pasteCount);
    let attemptPayload = {
      attempt_id: gptAttemptState.attemptId,
      platform: "gpt",
      host: window.location.hostname,
      trigger_source: triggerSource,
      started_at_unix_ms: gptAttemptState.startedAtUnixMs,
      decision_at_unix_ms: decisionAtUnixMs,
      warning_triggered: warningTriggered,
      warning_exposure_index: warningExposureIndex,
      warning_missed: null,
      know_more_clicked: Boolean(gptAttemptState.knowMoreClicked),
      opened_evidence: Boolean(gptAttemptState.openedEvidence),
      time_to_decision_ms: warningTriggered
        ? Math.max(0, decisionAtUnixMs - Number(gptAttemptState.warningShownAtUnixMs || gptAttemptState.startedAtUnixMs || decisionAtUnixMs))
        : null,
      num_entities_by_type_pre: beforeCounts,
      num_entities_by_type_post: null,
      max_num_entities_by_type_observed: peakCounts,
      max_distinct_pii_types_observed: Object.keys(peakCounts).length,
      final_risk_detected: null,
      edit_after_warning: null,
      edit_delta: null,
      user_action: userActionOverride || (warningTriggered ? "continue_submit" : "submit_no_warning"),
      input_mode: inputMode,
      submitted,
    };

    if (submitted) {
      const finalSensitiveInfo = await detectGptSensitiveInfo(promptText);
      const afterCounts = countEntitiesByType(finalSensitiveInfo);
      const afterTotal = sumEntityCount(afterCounts);
      const warningMissed = !warningTriggered && afterTotal > 0;

      attemptPayload = {
        ...attemptPayload,
        warning_missed: warningMissed,
        num_entities_by_type_post: afterCounts,
        max_num_entities_by_type_observed: mergeMaxEntityCounts(peakCounts, beforeCounts, afterCounts),
        max_distinct_pii_types_observed: Object.keys(
          mergeMaxEntityCounts(peakCounts, beforeCounts, afterCounts),
        ).length,
        final_risk_detected: afterTotal > 0,
        edit_after_warning: warningTriggered ? beforeTotal !== afterTotal : null,
        edit_delta: warningTriggered ? beforeTotal - afterTotal : null,
        user_action: userActionOverride || (warningMissed ? "submit_warning_missed" : attemptPayload.user_action),
      };
    }

    await logGptStudyAttempt(attemptPayload);
    const shouldShowEventDiary = warningTriggered
      && !gptAttemptState.diaryShown
      && ["close_popup", "continue_submit"].includes(attemptPayload.user_action);
    if (shouldShowEventDiary) {
      const shown = await showGptEventDiary({
        attempt_id: attemptPayload.attempt_id,
        user_action: attemptPayload.user_action,
        edit_after_warning: attemptPayload.edit_after_warning,
        detected_types: Object.keys(attemptPayload.max_num_entities_by_type_observed || {}),
        max_num_entities_by_type_observed: attemptPayload.max_num_entities_by_type_observed || {},
        ask_addon_know_more: attemptPayload.know_more_clicked,
        ask_addon_evidence: attemptPayload.opened_evidence,
      });
      if (shown) {
        gptAttemptState.diaryShown = true;
      }
    }
  } catch (error) {
    const errorPayload = {
      attempt_id: gptAttemptState.attemptId,
      platform: "gpt",
      host: window.location.hostname,
      trigger_source: triggerSource,
      started_at_unix_ms: gptAttemptState.startedAtUnixMs,
      decision_at_unix_ms: decisionAtUnixMs,
      warning_triggered: warningTriggered,
      warning_exposure_index: warningExposureIndex,
      warning_missed: null,
      know_more_clicked: Boolean(gptAttemptState.knowMoreClicked),
      opened_evidence: Boolean(gptAttemptState.openedEvidence),
      time_to_decision_ms: warningTriggered
        ? Math.max(0, decisionAtUnixMs - Number(gptAttemptState.warningShownAtUnixMs || gptAttemptState.startedAtUnixMs || decisionAtUnixMs))
        : null,
      num_entities_by_type_pre: beforeCounts,
      num_entities_by_type_post: null,
      max_num_entities_by_type_observed: peakCounts,
      max_distinct_pii_types_observed: Object.keys(peakCounts).length,
      final_risk_detected: null,
      edit_after_warning: null,
      edit_delta: null,
      user_action: submitted ? "submit_detection_error" : (userActionOverride || "close_popup"),
      input_mode: inferInputModeFromCounts(gptAttemptState.typedCount, gptAttemptState.pasteCount),
      submitted,
      final_detection_error: String(error?.message || (submitted ? "submit_detection_error" : "finalize_attempt_error")),
    };
    await logGptStudyAttempt(errorPayload);
  } finally {
    gptSubmitLoggingInFlight = false;
    resetGptAttemptState();
    scheduleGptDailySummaryCheck(false);
  }
}

function handleGptSubmitClick(event) {
  if (event.target instanceof Element && event.target.closest("[data-clear-diary-root='true']")) {
    return;
  }
  const submitButton = event.target?.closest?.("button");
  if (!submitButton) {
    return;
  }
  if (!isGptSubmitButton(submitButton)) {
    return;
  }
  if (gptAttemptState.warningTriggered) {
    hideGptSuggestionBox();
  }
  finalizeGptAttempt("submit_button", {
    promptTextOverride: getGptPromptTextFromElement(submitButton),
    submitted: true,
    userActionOverride: gptAttemptState.warningTriggered ? "continue_submit" : null,
  });
}

function handleGptSubmitForm(event) {
  const form = event.target;
  if (!(form instanceof HTMLFormElement)) {
    return;
  }
  if (form.closest("[data-clear-diary-root='true']")) {
    return;
  }
  if (!form.querySelector(GPT_PROMPT_QUERY)) {
    return;
  }
  if (gptAttemptState.warningTriggered) {
    hideGptSuggestionBox();
  }
  finalizeGptAttempt("form_submit", {
    promptTextOverride: getGptPromptTextFromElement(form),
    submitted: true,
    userActionOverride: gptAttemptState.warningTriggered ? "continue_submit" : null,
  });
}

function handleGptSubmitEnter(event) {
  if (event.target instanceof Element && event.target.closest("[data-clear-diary-root='true']")) {
    return;
  }
  const inputElement = event.target?.closest?.(GPT_PROMPT_QUERY);
  if (!inputElement) {
    return;
  }
  if (event.key !== "Enter" || event.shiftKey || event.isComposing) {
    return;
  }
  if (gptAttemptState.warningTriggered) {
    hideGptSuggestionBox();
  }
  finalizeGptAttempt("enter_key", {
    promptTextOverride: getGptPromptTextFromElement(inputElement),
    submitted: true,
    userActionOverride: gptAttemptState.warningTriggered ? "continue_submit" : null,
  });
}

document.addEventListener("click", handleGptSubmitClick, true);
document.addEventListener("submit", handleGptSubmitForm, true);
document.addEventListener("keydown", handleGptSubmitEnter, true);
bootstrapGptDailySummaryDiary();
bootstrapGptParticipantIdPrompt();

document.body.addEventListener('click', function(event) {
  const targetElement = event.target instanceof Element
    ? event.target
    : event.target?.parentElement;
  const togglePolicy = targetElement?.closest?.('.togglePolicy');
  if (togglePolicy) {
    const policyId = togglePolicy.getAttribute('data-id');
    const policyContent = policyId ? document.getElementById(policyId) : null;
    if (policyContent) {
      const isHidden = window.getComputedStyle(policyContent).display === "none";
      policyContent.style.display = isHidden ? "block" : "none";
      togglePolicy.innerText = isHidden ? "Collapse the text" : "Refer to original text";
      if (isHidden) {
        gptAttemptState.openedEvidence = true;
      }
    }
    return;
  }

  const toggleRisk = targetElement?.closest?.('.toggleRisk');
  if (toggleRisk) {
    const riskId = toggleRisk.getAttribute('data-id');
    const riskContent = riskId ? document.getElementById(riskId) : null;
    if (riskContent) {
      const isHidden = window.getComputedStyle(riskContent).display === "none";
      riskContent.style.display = isHidden ? "block" : "none";
      toggleRisk.innerText = isHidden ? "Collapse the text" : "Detailed explanation";
      if (isHidden) {
        gptAttemptState.openedEvidence = true;
      }
    }
  }
});
