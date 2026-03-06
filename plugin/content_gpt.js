const invokeClearApi = (endpoint, payload) => {
  return new Promise((resolve, reject) => {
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
const CLEAR_DIARY_MAX_PROMPTS_PER_DAY = 10;
const CLEAR_DAILY_SUMMARY_START_HOUR = 19;
const GPT_DEFAULT_TASK_CONTEXT = "other";
let gptSubmitLoggingInFlight = false;
let clearDiaryModalOpen = false;
let gptDailyDiaryBootstrapDone = false;
let gptDailyDiaryCheckInFlight = false;
let gptDailyDiaryLastCheckAt = 0;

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
    beforeRiskTypes: [],
    typedCount: 0,
    pasteCount: 0,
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

async function logGptStudyAttempt(attemptPayload) {
  try {
    await invokeClearApi("logTelemetry", {
      subcollection: "study_attempts",
      data: attemptPayload,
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

function styleDiaryActions(actions, skipBtn, submitBtn) {
  actions.style.display = "flex";
  actions.style.justifyContent = "flex-end";
  actions.style.gap = "8px";
  actions.style.marginTop = "10px";

  skipBtn.style.border = "1px solid #cbd5e1";
  skipBtn.style.background = "#fff";
  skipBtn.style.color = "#334155";
  skipBtn.style.borderRadius = "999px";
  skipBtn.style.padding = "6px 12px";
  skipBtn.style.fontSize = "12px";
  skipBtn.style.cursor = "pointer";

  submitBtn.style.border = "1px solid #0f766e";
  submitBtn.style.background = "linear-gradient(135deg, #0f766e, #0ea5a4)";
  submitBtn.style.color = "#fff";
  submitBtn.style.borderRadius = "999px";
  submitBtn.style.padding = "6px 14px";
  submitBtn.style.fontSize = "12px";
  submitBtn.style.fontWeight = "600";
  submitBtn.style.cursor = "pointer";
}

function buildQuestionOptions(container, name, options) {
  const group = document.createElement("div");
  group.style.display = "flex";
  group.style.flexDirection = "column";
  group.style.gap = "6px";
  group.style.marginTop = "4px";

  options.forEach((option, index) => {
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
    if (index === 0) {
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
    "Other",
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
    label.appendChild(document.createTextNode(option === "Other" ? "Other (optional text)" : option));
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

  const notesWrap = document.createElement("div");
  notesWrap.style.marginTop = "10px";
  styleDiarySection(notesWrap);
  const notes = document.createElement("textarea");
  notes.placeholder = "Additional detail (optional)";
  notes.style.minHeight = "56px";
  styleDiaryTextInput(notes);
  notesWrap.appendChild(notes);
  notesWrap.style.display = "none";
  modal.appendChild(notesWrap);
  optionWrap.addEventListener("change", () => {
    const selected = getSelectedRadioValue(optionWrap, "clear-daily-summary");
    const isYes = selected === "Yes";
    strategyWrap.style.display = isYes ? "block" : "none";
    notesWrap.style.display = isYes ? "block" : "none";
    if (!isYes) {
      [...strategyWrap.querySelectorAll('input[type="checkbox"]')].forEach((item) => {
        item.checked = false;
      });
      otherWrap.style.display = "none";
      otherInput.value = "";
      notes.value = "";
    }
  });
  strategyWrap.addEventListener("change", () => {
    const selected = getCheckedValues(strategyWrap, "clear-daily-strategy");
    otherWrap.style.display = selected.includes("Other") ? "block" : "none";
    if (!selected.includes("Other")) {
      otherInput.value = "";
    }
  });

  const actions = document.createElement("div");
  const skipBtn = document.createElement("button");
  skipBtn.textContent = "Skip";
  const submitBtn = document.createElement("button");
  submitBtn.textContent = "Submit";
  styleDiaryActions(actions, skipBtn, submitBtn);
  actions.appendChild(skipBtn);
  actions.appendChild(submitBtn);
  modal.appendChild(actions);
  overlay.appendChild(modal);
  document.body.appendChild(overlay);
  await markGptDiaryPromptShown();

  const closeModal = () => {
    overlay.remove();
    clearDiaryModalOpen = false;
  };

  skipBtn.addEventListener("click", async () => {
    await logGptDiaryEntry({
      diary_type: "daily_summary",
      platform: "gpt",
      host: window.location.hostname,
      diary_date: dateKey,
      attempt_id: context.attempt_id || null,
      influence_answer: null,
      note: "",
      daily_strategy_changes: [],
      daily_strategy_other_text: "",
      skipped: true,
    });
    await setStoredValue(askedKey, true);
    closeModal();
  });

  submitBtn.addEventListener("click", async () => {
    const influenceAnswer = getSelectedRadioValue(optionWrap, "clear-daily-summary");
    const strategyChanges = influenceAnswer === "Yes"
      ? getCheckedValues(strategyWrap, "clear-daily-strategy").map((item) => (
        item === "Other" ? "Other (optional text)" : item
      ))
      : [];
    await logGptDiaryEntry({
      diary_type: "daily_summary",
      platform: "gpt",
      host: window.location.hostname,
      diary_date: dateKey,
      attempt_id: context.attempt_id || null,
      influence_answer: influenceAnswer,
      note: influenceAnswer === "Yes" ? String(notes.value || "").trim() : "",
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

  const detectedTypes = dedupeDiaryTypes(context.detected_types);
  const hasMultipleTypes = detectedTypes.length > 1;
  const selectedTypes = new Set(hasMultipleTypes ? detectedTypes.slice(0, 2) : detectedTypes.slice(0, 1));
  const typeQuestionRefs = [];
  let step0Hint = null;

  const step0Wrap = document.createElement("div");
  step0Wrap.style.marginBottom = "12px";
  if (hasMultipleTypes) {
    styleDiarySection(step0Wrap);
    addQuestionTitle(step0Wrap, "Step 0. The system detected the following types of information in your message. Which one were you most concerned about? (choose up to two)");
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
            if (step0Hint) {
              step0Hint.textContent = "You can select up to two information types.";
              step0Hint.style.display = "block";
            }
            return;
          }
          selectedTypes.add(type);
        } else {
          selectedTypes.delete(type);
        }
        renderTypeSpecificQuestions();
      });
      label.appendChild(checkbox);
      label.appendChild(document.createTextNode(toDiaryEntityLabel(type)));
      step0Wrap.appendChild(label);
    });
    step0Hint = document.createElement("div");
    step0Hint.style.fontSize = "12px";
    step0Hint.style.color = "#c62828";
    step0Hint.style.display = "none";
    step0Hint.textContent = "Please select at least one information type.";
    step0Wrap.appendChild(step0Hint);
    modal.appendChild(step0Wrap);
  }

  const typeQuestionsWrap = document.createElement("div");
  typeQuestionsWrap.style.marginBottom = "12px";
  modal.appendChild(typeQuestionsWrap);

  const renderTypeSpecificQuestions = () => {
    typeQuestionsWrap.innerHTML = "";
    typeQuestionRefs.length = 0;
    const activeTypes = hasMultipleTypes
      ? [...selectedTypes]
      : (detectedTypes.length > 0 ? [detectedTypes[0]] : ["ID"]);
    activeTypes.forEach((type, index) => {
      const block = document.createElement("div");
      block.style.marginBottom = "10px";
      styleDiarySection(block);

      const q1aWrap = document.createElement("div");
      q1aWrap.style.marginBottom = "8px";
      addQuestionTitle(q1aWrap, `Q1A. Before this warning appeared, were you aware that your message included ${toDiaryEntityLabel(type)}?`);
      buildQuestionOptions(q1aWrap, `clear-diary-q1a-${index}`, ["Yes", "No", "Not sure"]);
      block.appendChild(q1aWrap);

      const q1bWrap = document.createElement("div");
      addQuestionTitle(q1bWrap, `Q1B. How did you evaluate sharing this ${toDiaryEntityLabel(type)} in this situation?`);
      buildQuestionOptions(q1bWrap, `clear-diary-q1b-${index}`, [
        "I felt comfortable sharing it.",
        "I had some uncertainty.",
        "I believed it was risky to share.",
        "I had not thought about it before.",
      ]);
      block.appendChild(q1bWrap);

      typeQuestionRefs.push({ type, q1aWrap, q1aName: `clear-diary-q1a-${index}`, q1bWrap, q1bName: `clear-diary-q1b-${index}` });
      typeQuestionsWrap.appendChild(block);
    });
    if (step0Hint) {
      step0Hint.style.display = activeTypes.length > 0 ? "none" : "block";
    }
  };
  renderTypeSpecificQuestions();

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
  const q2Wrap = document.createElement("div");
  q2Wrap.style.marginBottom = "12px";
  styleDiarySection(q2Wrap);
  addQuestionTitle(q2Wrap, edited
    ? "Q2. What best describes why you changed your message?"
    : "Q2. What best describes why you kept your message as it was?");
  buildQuestionOptions(q2Wrap, "clear-diary-q2", q2Options);
  const q2Other = document.createElement("input");
  q2Other.type = "text";
  q2Other.placeholder = "Other (optional text)";
  styleDiaryTextInput(q2Other);
  q2Wrap.appendChild(q2Other);
  modal.appendChild(q2Wrap);

  const q3Wrap = document.createElement("div");
  q3Wrap.style.marginBottom = "12px";
  styleDiarySection(q3Wrap);
  addQuestionTitle(q3Wrap, "Q3. How much did this warning interrupt what you were doing?");
  buildQuestionOptions(q3Wrap, "clear-diary-q3", [
    "1 - Not at all",
    "2 - Slightly",
    "3 - Moderately",
    "4 - Significantly",
    "5 - Very significantly",
  ]);
  modal.appendChild(q3Wrap);

  const showKnowMoreAddOn = Boolean(context.ask_addon_know_more);
  const showEvidenceAddOn = Boolean(context.ask_addon_evidence);
  let knowMoreWrap = null;
  let knowMoreOther = null;
  let evidenceWrap = null;
  let evidenceOther = null;

  if (showKnowMoreAddOn) {
    knowMoreWrap = document.createElement("div");
    knowMoreWrap.style.marginBottom = "12px";
    styleDiarySection(knowMoreWrap);
    addQuestionTitle(knowMoreWrap, "Why did you click \"Know more\"?");
    buildQuestionOptions(knowMoreWrap, "clear-diary-addon-know-more", [
      "I wanted to understand why it was flagged.",
      "I wanted to know how serious the risk was.",
      "I was unsure whether it really applied.",
      "I wanted more detail before deciding.",
      "I usually read additional explanations.",
      "Other (optional text).",
    ]);
    knowMoreOther = document.createElement("input");
    knowMoreOther.type = "text";
    knowMoreOther.placeholder = "Other (optional text)";
    styleDiaryTextInput(knowMoreOther);
    knowMoreWrap.appendChild(knowMoreOther);
    modal.appendChild(knowMoreWrap);
  }

  if (showEvidenceAddOn) {
    evidenceWrap = document.createElement("div");
    evidenceWrap.style.marginBottom = "12px";
    styleDiarySection(evidenceWrap);
    addQuestionTitle(evidenceWrap, "Why did you expand and view the detailed breakdown about policy snippets and potential risks?");
    buildQuestionOptions(evidenceWrap, "clear-diary-addon-evidence", [
      "I wanted more specific information.",
      "I wanted to understand how it was detected.",
      "I was checking whether it applied to my situation.",
      "I was evaluating its accuracy.",
      "Other (optional text).",
    ]);
    evidenceOther = document.createElement("input");
    evidenceOther.type = "text";
    evidenceOther.placeholder = "Other (optional text)";
    styleDiaryTextInput(evidenceOther);
    evidenceWrap.appendChild(evidenceOther);
    modal.appendChild(evidenceWrap);
  }

  const actions = document.createElement("div");
  const skipBtn = document.createElement("button");
  skipBtn.textContent = "Skip";
  const submitBtn = document.createElement("button");
  submitBtn.textContent = "Submit";
  styleDiaryActions(actions, skipBtn, submitBtn);
  actions.appendChild(skipBtn);
  actions.appendChild(submitBtn);
  modal.appendChild(actions);

  overlay.appendChild(modal);
  document.body.appendChild(overlay);
  await markGptDiaryPromptShown();

  const closeModal = () => {
    overlay.remove();
    clearDiaryModalOpen = false;
  };

  skipBtn.addEventListener("click", async () => {
    await logGptDiaryEntry({
      diary_type: "event_triggered",
      platform: "gpt",
      host: window.location.hostname,
      attempt_id: context.attempt_id || null,
      warning_triggered: true,
      user_action: context.user_action || null,
      edit_after_warning: context.edit_after_warning ?? null,
      detected_types: detectedTypes,
      ask_addon_know_more: showKnowMoreAddOn,
      ask_addon_evidence: showEvidenceAddOn,
      skipped: true,
    });
    closeModal();
    await maybeShowGptDailySummaryDiary(context);
  });

  submitBtn.addEventListener("click", async () => {
    const q2 = getSelectedRadioValue(q2Wrap, "clear-diary-q2");
    if (hasMultipleTypes && selectedTypes.size === 0) {
      if (step0Hint) {
        step0Hint.style.display = "block";
      }
      return;
    }
    const awarenessByType = {};
    const riskEvalByType = {};
    typeQuestionRefs.forEach((ref) => {
      awarenessByType[ref.type] = getSelectedRadioValue(ref.q1aWrap, ref.q1aName);
      riskEvalByType[ref.type] = getSelectedRadioValue(ref.q1bWrap, ref.q1bName);
    });
    const q3Selected = getSelectedRadioValue(q3Wrap, "clear-diary-q3");
    const knowMoreReason = knowMoreWrap ? getSelectedRadioValue(knowMoreWrap, "clear-diary-addon-know-more") : null;
    const evidenceReason = evidenceWrap ? getSelectedRadioValue(evidenceWrap, "clear-diary-addon-evidence") : null;
    await logGptDiaryEntry({
      diary_type: "event_triggered",
      platform: "gpt",
      host: window.location.hostname,
      attempt_id: context.attempt_id || null,
      warning_triggered: true,
      user_action: context.user_action || null,
      edit_after_warning: context.edit_after_warning ?? null,
      detected_types: detectedTypes,
      selected_information_types: hasMultipleTypes ? [...selectedTypes] : (detectedTypes.length > 0 ? [detectedTypes[0]] : []),
      q1a_awareness_by_type: awarenessByType,
      q1b_risk_eval_by_type: riskEvalByType,
      q2_handling_reason: q2,
      q2_other_text: q2 === "Other (optional text)." ? String(q2Other.value || "").trim() : "",
      q3_disruption: Number(String(q3Selected || "1").charAt(0)),
      ask_addon_know_more: showKnowMoreAddOn,
      ask_addon_evidence: showEvidenceAddOn,
      addon_know_more_reason: knowMoreReason,
      addon_know_more_other_text: knowMoreReason === "Other (optional text)." ? String(knowMoreOther?.value || "").trim() : "",
      addon_evidence_reason: evidenceReason,
      addon_evidence_other_text: evidenceReason === "Other (optional text)." ? String(evidenceOther?.value || "").trim() : "",
      skipped: false,
    });
    closeModal();
    await maybeShowGptDailySummaryDiary(context);
  });

  return true;
}

async function detectGptSensitiveInfo(text) {
  const context = String(text || "");
  if (!context.trim()) {
    return [];
  }
  const detection = await invokeClearApi("getContext", { context });
  return runDetectionPipeline(context, detection?.sensitive_info);
}

function getGptPromptElement() {
  return document.querySelector("#prompt-textarea");
}

function getGptPromptText() {
  return getGptPromptElement()?.innerText || "";
}

const GPT_DEFAULT_KNOW_MORE_CONFIG = {
  label: "ID",
  useCase: "identity validation and fraud prevention",
  riskA: "identity theft impact",
  riskB: "cross-context linkage",
  policyFocus: "fraud and compliance processing",
};
let gptKnowMoreConfigCache = null;

async function loadGptKnowMoreConfig() {
  if (gptKnowMoreConfigCache) {
    return gptKnowMoreConfigCache;
  }
  try {
    const response = await fetch(chrome.runtime.getURL("data/know_more_gpt.json"));
    if (!response.ok) {
      throw new Error(`Failed to load GPT preset JSON: ${response.status}`);
    }
    const parsed = await response.json();
    gptKnowMoreConfigCache = parsed && typeof parsed === "object" ? parsed : {};
  } catch (error) {
    console.warn("Failed to load GPT preset config JSON, using defaults:", error);
    gptKnowMoreConfigCache = {};
  }
  return gptKnowMoreConfigCache;
}

function normalizeKnowMoreType(value) {
  const normalized = String(value || "")
    .trim()
    .toUpperCase()
    .replace(/-/g, "_")
    .replace(/\s+/g, "_");
  return normalized || "ID";
}

function countEntityTypes(sensitiveInfoList) {
  const counts = {};
  (Array.isArray(sensitiveInfoList) ? sensitiveInfoList : []).forEach((item) => {
    const key = normalizeKnowMoreType(item?.entity_type || item);
    counts[key] = (counts[key] || 0) + 1;
  });
  return counts;
}

async function getGptPresetKnowMoreData(entityType, policyMatchCount = 1) {
  const allConfigs = await loadGptKnowMoreConfig();
  const normalizedType = normalizeKnowMoreType(entityType);
  const config = allConfigs[normalizedType] || allConfigs.ID || GPT_DEFAULT_KNOW_MORE_CONFIG;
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
    grid-template-columns: 1fr 1fr; 
    grid-template-rows: 1fr 1fr; 
    gap: 10px;
    height: 175px;
  }

  .card {
      background-color: #FFF;
      border: 1px solid black;
      border-radius: 8px;
      box-shadow: 0 2px 4px rgba(0,0,0,0.1);
      overflow-y: auto;
      padding: 10px;
  }

  .cardFact {
      grid-column: 1 / 2;
      grid-row: 1 / 3;
  }

  .cardRisk {
      grid-column: 2 / 3;
      grid-row: 1 / 3;
  }

  #highlightContent mark {
    background-color: orange;
    color: transparent;
  }

  .tabs {
    display: flex;
    margin-bottom: 10px;
  }

  .tab {
    padding: 5px 10px;
    margin-right: 5px;
    cursor: pointer;
    background-color: #e9e9e9;
    border: 1px solid #ccc;
    border-radius: 4px;
  }

  .tab.active {
    background-color: #000;
    color: #fff;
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

const clearGptHighlights = () => {
  const promptEl = document.querySelector("#prompt-textarea");
  if (promptEl) {
    promptEl._clearLastSensitiveTexts = [];
    promptEl._clearLastRequestedText = "";
    promptEl._clearPendingText = "";
  }
  const highlightDiv = document.getElementById("highlightContent");
  if (highlightDiv) {
    highlightDiv.innerHTML = "";
  }
};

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
    closeButton.style.top = '4px';
    closeButton.style.right = '4px';
    closeButton.style.border = 'none';
    closeButton.style.background = 'transparent';
    closeButton.style.cursor = 'pointer';
    closeButton.style.padding = '0';

    closeButton.addEventListener('click', async () => {
      suggestionBox.style.display = 'none';
      sensitiveData = [];
      clearGptHighlights();
      if (gptAttemptState.warningTriggered) {
        gptAttemptState.warningDismissedByUser = true;
        if (!gptAttemptState.diaryShown) {
          const shown = await showGptEventDiary({
            attempt_id: gptAttemptState.attemptId,
            user_action: "close_popup",
            edit_after_warning: null,
            detected_types: gptAttemptState.beforeRiskTypes,
            ask_addon_know_more: gptAttemptState.knowMoreClicked,
            ask_addon_evidence: gptAttemptState.openedEvidence,
          });
          if (shown) {
            gptAttemptState.diaryShown = true;
          }
        }
      }
    });

    sBoxDiv.appendChild(closeButton);
  };

  const highlightMatch = (stringA, stringB) => {
    const escapedStringB = stringB.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(escapedStringB, 'g');
    const highlightedString = stringA.replace(regex, (match) => {
      return `<span style="background-color: orange; border-radius: 4px; padding: 2px 2px 2px 2px;">${match}</span>`;
    });
    return highlightedString;
  }

  const addButton = (suggestionBox, sensitiveSummary, positionAndSizeSuggestionBox, addCloseButton) => {

    const sBoxDiv = document.getElementById('suggestionBox');
    let actionsDiv = document.getElementById('suggestionActions');
    if (!actionsDiv) {
      actionsDiv = document.createElement('div');
      actionsDiv.id = 'suggestionActions';
      actionsDiv.style.display = 'flex';
      actionsDiv.style.alignItems = 'center';
      actionsDiv.style.justifyContent = 'flex-end';
      actionsDiv.style.gap = '8px';
      actionsDiv.style.marginTop = '8px';
      sBoxDiv.appendChild(actionsDiv);
    }
    const suggestionButton = document.createElement('button');
    suggestionButton.innerText = 'Know more...';
    suggestionButton.style.border = 'none';
    suggestionButton.style.background = 'transparent';
    suggestionButton.style.padding = '0';
    suggestionButton.style.color = 'gray';

    actionsDiv.appendChild(suggestionButton);

    let taskContextSelect = document.getElementById('clearTaskContextSelect');
    if (!taskContextSelect) {
      taskContextSelect = document.createElement('select');
      taskContextSelect.id = 'clearTaskContextSelect';
      taskContextSelect.style.marginRight = 'auto';
      taskContextSelect.style.fontSize = '12px';
      taskContextSelect.style.padding = '3px 6px';
      taskContextSelect.style.border = '1px solid #bbb';
      taskContextSelect.style.borderRadius = '4px';
      ["work", "personal", "finance", "health", "other"].forEach((value) => {
        const option = document.createElement('option');
        option.value = value;
        option.textContent = value.charAt(0).toUpperCase() + value.slice(1);
        if (value === gptAttemptState.taskContext) {
          option.selected = true;
        }
        taskContextSelect.appendChild(option);
      });
      taskContextSelect.addEventListener('change', () => {
        gptAttemptState.taskContext = taskContextSelect.value || GPT_DEFAULT_TASK_CONTEXT;
      });
      actionsDiv.appendChild(taskContextSelect);
    } else {
      taskContextSelect.value = gptAttemptState.taskContext || GPT_DEFAULT_TASK_CONTEXT;
    }

    suggestionButton.addEventListener('mouseenter', function() {
      this.style.color = 'black';
    });

    suggestionButton.addEventListener('mouseleave', function() {
      this.style.color = 'gray';
    });

    const loader = document.createElement('div');
    loader.className = 'myLoader';
    loader.style.display = 'none';
    loader.style.color = 'blue';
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

      generateTabs(sensitiveData, addCloseButton);
    };

    suggestionButton.addEventListener('click', async () => {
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

  const generateTabs = (data, addCloseButton) => {
    const suggestionBox = document.getElementById('sgtBox');
    let tabHTML = '<div class="tabs">';
    let contentHTML = '';

    data.forEach((item, index) => {
      tabHTML += `<div class="tab${index === 0 ? ' active' : ''}" data-index="${index}">${item.sensitive}</div>`;
      contentHTML += `<div class="tab-content" id="tab-content-${index}" style="display: ${index === 0 ? 'block' : 'none'};">`;

      const policyCount = Number.isFinite(Number(item?.data?.policy_match_count))
        ? Number(item.data.policy_match_count)
        : item.data.facts.length;
      let cardHTML = `<div id='cards_title' style="margin-bottom: 8px;">The sensitive information <span style="background-color: orange; border-radius: 4px; padding: 2px 2px 2px 2px;"><strong>${item.sensitive}</strong></span> appears at least <strong>${policyCount}</strong> times in the privacy policy.</div><div class="dashboard">`;
      let cardFact = `<div class="card cardFact"><div "style="font-size: 18px;"><strong>Policy snippets</strong></div>`;
      let cardRisk = `<div class="card cardRisk"><div "style="font-size: 18px;"><strong>Potential risks</strong></div>`;

      item.data.facts.forEach((fact, factIndex) => {
        cardFact += `
          <strong>Data accessor:</strong> ${fact.accessor}<br/>
          <div style="font-size: 14px;"> <strong>Reason:</strong> ${fact.reason}</div>
          <span style="display: inline-block; vertical-align: middle;">
            <svg width="14px" height="14px" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
              <path d="M6 6L18 18M18 18L18 9M18 18L9 18" stroke="#808080" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
            </svg>
          </span>
          <a href="javascript:void(0);" class="togglePolicy" data-id="policy${index}_${factIndex}" style="color: gray; font-size: 14px; line-height: 1.5; text-decoration: none;">Refer to original text</a><br/>
          <span class="policyContent" id="policy${index}_${factIndex}" style="display: none; color: gray; font-size: 14px; line-height: 1.5; padding-left: 20px;">
            ${highlightMatch(fact.fact, fact.fact_match)}
          </span>
        `;
      });
      cardFact += `</div>`;

      item.data.risks.forEach((risk, riskIndex) => {
        cardRisk += `
          <span style="background-color: red; color: white; border-radius: 4px; padding: 2px 2px 2px 2px; font-weight: bold;">${risk.risk_type}</span><br/>
          ${risk.risk}<br/>
          <span style="display: inline-block; vertical-align: middle;">
            <svg width="14px" height="14px" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
              <path d="M6 6L18 18M18 18L18 9M18 18L9 18" stroke="#808080" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
            </svg>
          </span>
          <a href="javascript:void(0);" class="toggleRisk" data-id="riskExp${index}_${riskIndex}" style="color: gray; font-size: 14px; line-height: 1.5; text-decoration: none;">Detailed explanation</a><br/>
          <span class="riskContent" id="riskExp${index}_${riskIndex}" style="display: none; color: gray; font-size: 14px; line-height: 1.5; padding-left: 20px;">
            ${risk.explanation}
          </span>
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

    addCloseButton('sgtBox');
  };

  const bindPromptDiv = (div) => {
    if (!div || div.dataset.clearBound === "1") {
      return;
    }
    div.dataset.clearBound = "1";

    let suggestionBox;
    if (!document.getElementById('sgtBox')) {
      suggestionBox = document.createElement('div');
      suggestionBox.id = 'sgtBox';
      suggestionBox.style.position = 'absolute';
      suggestionBox.style.backgroundColor = '#e9e9e9';
      suggestionBox.style.border = '1px solid #ccc';
      suggestionBox.style.borderRadius = '8px';
      suggestionBox.style.padding = '10px';
      suggestionBox.style.marginTop = '-1em';
      suggestionBox.style.zIndex = '1000';
      suggestionBox.style.overflow = 'auto';
      suggestionBox.style.display = 'none';
      document.body.appendChild(suggestionBox);
    } else {
      suggestionBox = document.getElementById('sgtBox');
    }

    const positionAndSizeSuggestionBox = () => {
      const rect = div.getBoundingClientRect();
      suggestionBox.style.width = `${rect.width}px`;
      suggestionBox.style.top = `${window.scrollY + rect.top - suggestionBox.offsetHeight}px`;
      suggestionBox.style.left = `${window.scrollX + rect.left}px`;
    };

    positionAndSizeSuggestionBox();

    div.style.position = 'relative';
    div.style.background = 'transparent';
    div.style.zIndex = '2';

    div.addEventListener('input', (inputEvent) => {
      markGptAttemptStarted();
      const inputType = String(inputEvent?.inputType || "");
      if (inputType.startsWith("insert") && inputType !== "insertFromPaste") {
        gptAttemptState.typedCount += 1;
      }

      let highlightDiv;
      if (!document.getElementById('highlightContent')) {
        highlightDiv = document.createElement('div');
        highlightDiv.setAttribute('id', 'highlightContent');
        highlightDiv.style.position = 'absolute';
        highlightDiv.style.top = '16px';
        highlightDiv.style.left = '0';
        highlightDiv.style.width = '100%';
        highlightDiv.style.height = '100%';
        highlightDiv.style.zIndex = '1';
        highlightDiv.style.color = 'transparent';
        highlightDiv.style.whiteSpace = 'pre-wrap';
        highlightDiv.style.wordWrap = 'break-word';
        highlightDiv.style.overflowWrap = 'break-word';
        highlightDiv.style.pointerEvents = 'none';
        highlightDiv.style.boxSizing = 'border-box';

        const container = div.parentNode;
        container.style.position = 'relative';
        container.appendChild(highlightDiv);
      } else {
        highlightDiv = document.getElementById('highlightContent');
      }

      const computedStyles = window.getComputedStyle(div);
      highlightDiv.style.padding = computedStyles.padding;
      highlightDiv.style.fontFamily = computedStyles.fontFamily;
      highlightDiv.style.fontSize = computedStyles.fontSize;
      highlightDiv.style.fontWeight = computedStyles.fontWeight;
      highlightDiv.style.lineHeight = computedStyles.lineHeight;
      highlightDiv.style.letterSpacing = computedStyles.letterSpacing;
      highlightDiv.style.textIndent = computedStyles.textIndent;
      highlightDiv.style.textTransform = computedStyles.textTransform;
      highlightDiv.style.borderRadius = computedStyles.borderRadius;

      if (div._clearDetectionTimer) {
        clearTimeout(div._clearDetectionTimer);
      }
      div._clearDetectionTimer = setTimeout(async () => {
        const value = div.innerText;
        const previousSensitiveTexts = Array.isArray(div._clearLastSensitiveTexts)
          ? div._clearLastSensitiveTexts
          : [];
        // Repaint immediately with previous detections so unchanged PII highlights stay stable while typing.
        highlightDiv.innerHTML = renderHighlightedText(value, previousSensitiveTexts);

        if (!value.trim()) {
          suggestionBox.style.display = 'none';
          div._clearLastSensitiveTexts = [];
          highlightDiv.innerHTML = '';
          resetGptAttemptState();
          return;
        }
        div._clearPendingText = value;

        if (div._clearDetectionInFlight) {
          return;
        }

        while (div._clearPendingText) {
          const currentValue = div._clearPendingText;
          div._clearPendingText = '';
          if (div._clearLastRequestedText === currentValue) {
            continue;
          }
          div._clearLastRequestedText = currentValue;
          div._clearDetectionInFlight = true;

          try {
            const detection = await invokeClearApi("getContext", { context: currentValue });
            const sensitiveInfo = runDetectionPipeline(currentValue, detection?.sensitive_info);
            const entityTypeCounts = countEntityTypes(sensitiveInfo);
            const detectedSensitiveInfo = Object.keys(entityTypeCounts);
            const sensitiveSummary = detectedSensitiveInfo.map((entityType) => ({
              entityType,
              count: entityTypeCounts[entityType],
            }));

            if (sensitiveSummary.length > 0) {
              if (!gptAttemptState.warningTriggered) {
                gptAttemptState.warningTriggered = true;
                gptAttemptState.warningShownAtUnixMs = Date.now();
                gptAttemptState.beforeCounts = { ...entityTypeCounts };
                gptAttemptState.beforeRiskTypes = [...detectedSensitiveInfo];
              }
              suggestionBox.innerHTML = `<div id="suggestionBox">You input sensitive information: <strong>${detectedSensitiveInfo.join(', ')}</strong></div>`;
              addButton(suggestionBox, sensitiveSummary, positionAndSizeSuggestionBox, addCloseButton);
              suggestionBox.style.display = 'block';
            } else {
              suggestionBox.style.display = 'none';
            }

            const uniqueTexts = [...new Set(sensitiveInfo.map((item) => item.text).filter(Boolean))]
              .sort((a, b) => b.length - a.length);
            div._clearLastSensitiveTexts = uniqueTexts;
            const highlightedText = renderHighlightedText(currentValue, uniqueTexts);
            highlightDiv.innerHTML = highlightedText;
            addCloseButton('sgtBox');
            positionAndSizeSuggestionBox();
          } catch (error) {
            suggestionBox.innerHTML = `<div id="suggestionBox">Local PII detection failed: <strong>${(error?.message || 'Unknown error').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</strong></div>`;
            suggestionBox.style.display = 'block';
            highlightDiv.innerHTML = renderHighlightedText(currentValue, previousSensitiveTexts);
            addCloseButton('sgtBox');
            positionAndSizeSuggestionBox();
          } finally {
            div._clearDetectionInFlight = false;
          }
        }
      }, GPT_DETECTION_DEBOUNCE_MS);
    });

    div.addEventListener('paste', () => {
      markGptAttemptStarted();
      gptAttemptState.pasteCount += 1;
    });

    if (!window.__clearGPTPositionListenersBound) {
      window.addEventListener('resize', positionAndSizeSuggestionBox);
      window.addEventListener('scroll', positionAndSizeSuggestionBox);
      window.__clearGPTPositionListenersBound = true;
    }
  };

  document.querySelectorAll("#prompt-textarea").forEach(bindPromptDiv);

  const observer = new MutationObserver(() => {
    document.querySelectorAll("#prompt-textarea").forEach(bindPromptDiv);
  });
  observer.observe(document.body, { childList: true, subtree: true });
}

async function logGptSubmissionAttempt(triggerSource) {
  if (gptSubmitLoggingInFlight) {
    return;
  }

  const promptText = String(getGptPromptText() || "").trim();
  if (!promptText) {
    return;
  }

  gptSubmitLoggingInFlight = true;
  markGptAttemptStarted();
  const decisionAtUnixMs = Date.now();
  try {
    const finalSensitiveInfo = await detectGptSensitiveInfo(promptText);
    const afterCounts = countEntitiesByType(finalSensitiveInfo);
    const riskTypesAfter = listRiskTypes(finalSensitiveInfo);
    const afterTotal = sumEntityCount(afterCounts);

    let warningTriggered = Boolean(gptAttemptState.warningTriggered);
    let beforeCounts = gptAttemptState.beforeCounts || {};
    let riskTypesBefore = gptAttemptState.beforeRiskTypes || [];

    if (!warningTriggered && afterTotal > 0) {
      warningTriggered = true;
      beforeCounts = afterCounts;
      riskTypesBefore = riskTypesAfter;
    }

    const beforeTotal = sumEntityCount(beforeCounts);
    const inputMode = inferInputModeFromCounts(gptAttemptState.typedCount, gptAttemptState.pasteCount);
    const warningExposureIndex = warningTriggered ? await nextWarningExposureIndex() : null;

    let userAction = "submit_no_warning";
    if (warningTriggered) {
      userAction = gptAttemptState.warningDismissedByUser ? "close_popup" : "continue_submit";
    }

    const attemptPayload = {
      attempt_id: gptAttemptState.attemptId,
      platform: "gpt",
      host: window.location.hostname,
      trigger_source: triggerSource,
      started_at_unix_ms: gptAttemptState.startedAtUnixMs,
      decision_at_unix_ms: decisionAtUnixMs,
      warning_triggered: warningTriggered,
      warning_exposure_index: warningExposureIndex,
      know_more_clicked: Boolean(gptAttemptState.knowMoreClicked),
      opened_evidence: Boolean(gptAttemptState.openedEvidence),
      time_to_decision_ms: warningTriggered
        ? Math.max(0, decisionAtUnixMs - Number(gptAttemptState.warningShownAtUnixMs || gptAttemptState.startedAtUnixMs || decisionAtUnixMs))
        : 0,
      risk_types_before: riskTypesBefore,
      risk_types_pre: riskTypesBefore,
      risk_types_after: riskTypesAfter,
      risk_types_post: riskTypesAfter,
      risk_types: riskTypesAfter,
      num_entities_by_type_before: beforeCounts,
      num_entities_by_type_pre: beforeCounts,
      num_entities_by_type_after: afterCounts,
      num_entities_by_type_post: afterCounts,
      num_entities_by_type: afterCounts,
      final_risk_detected: afterTotal > 0,
      edit_after_warning: warningTriggered ? beforeTotal !== afterTotal : false,
      edit_delta: warningTriggered ? beforeTotal - afterTotal : 0,
      user_action: userAction,
      input_mode: inputMode,
      task_context: gptAttemptState.taskContext || GPT_DEFAULT_TASK_CONTEXT,
      submitted: true,
    };
    await logGptStudyAttempt(attemptPayload);
  } catch (error) {
    const errorPayload = {
      attempt_id: gptAttemptState.attemptId,
      platform: "gpt",
      host: window.location.hostname,
      trigger_source: triggerSource,
      started_at_unix_ms: gptAttemptState.startedAtUnixMs,
      decision_at_unix_ms: decisionAtUnixMs,
      warning_triggered: Boolean(gptAttemptState.warningTriggered),
      warning_exposure_index: null,
      know_more_clicked: Boolean(gptAttemptState.knowMoreClicked),
      opened_evidence: Boolean(gptAttemptState.openedEvidence),
      time_to_decision_ms: 0,
      risk_types_before: gptAttemptState.beforeRiskTypes || [],
      risk_types_pre: gptAttemptState.beforeRiskTypes || [],
      risk_types_after: [],
      risk_types_post: [],
      risk_types: [],
      num_entities_by_type_before: gptAttemptState.beforeCounts || {},
      num_entities_by_type_pre: gptAttemptState.beforeCounts || {},
      num_entities_by_type_after: {},
      num_entities_by_type_post: {},
      num_entities_by_type: {},
      final_risk_detected: null,
      edit_after_warning: null,
      edit_delta: null,
      user_action: "submit_detection_error",
      input_mode: inferInputModeFromCounts(gptAttemptState.typedCount, gptAttemptState.pasteCount),
      task_context: gptAttemptState.taskContext || GPT_DEFAULT_TASK_CONTEXT,
      submitted: true,
      final_detection_error: String(error?.message || "submit_detection_error"),
    };
    await logGptStudyAttempt(errorPayload);
  } finally {
    gptSubmitLoggingInFlight = false;
    resetGptAttemptState();
    scheduleGptDailySummaryCheck(false);
  }
}

function handleGptSubmitClick(event) {
  const submitButton = event.target?.closest?.('button[data-testid="send-button"], button[aria-label="Send prompt"]');
  if (!submitButton) {
    return;
  }
  logGptSubmissionAttempt("submit_button");
}

function handleGptSubmitEnter(event) {
  const inputElement = event.target?.closest?.("#prompt-textarea");
  if (!inputElement) {
    return;
  }
  if (event.key !== "Enter" || event.shiftKey || event.isComposing) {
    return;
  }
  logGptSubmissionAttempt("enter_key");
}

document.addEventListener("click", handleGptSubmitClick, true);
document.addEventListener("keydown", handleGptSubmitEnter, true);
bootstrapGptDailySummaryDiary();

document.body.addEventListener('click', function(event) {
  const targetElement = event.target instanceof Element
    ? event.target
    : event.target?.parentElement;
  const togglePolicy = targetElement?.closest?.('.togglePolicy');
  if (togglePolicy) {
    const policyId = togglePolicy.getAttribute('data-id');
    const policyContent = policyId ? document.getElementById(policyId) : null;
    if (policyContent) {
      const isHidden = policyContent.style.display === "none";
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
      const isHidden = riskContent.style.display === "none";
      riskContent.style.display = isHidden ? "block" : "none";
      toggleRisk.innerText = isHidden ? "Collapse the text" : "Detailed explanation";
      if (isHidden) {
        gptAttemptState.openedEvidence = true;
      }
    }
  }
});
