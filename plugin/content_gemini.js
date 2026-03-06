// 全局变量来存储当前的高亮颜色
let currentHighlightColor = 'yellow';
let globalSensitiveData;
const GEMINI_INPUT_SELECTOR = 'div[jsname="ZeIRi"][contenteditable="true"]';
const GEMINI_SUBMIT_SELECTOR = 'button[jsname="LgbsSe"][aria-label="Submit"]';
const GEMINI_INTERCEPT_POPUP_ID = 'clearGeminiInterceptPopup';
const GEMINI_INTERCEPT_POPUP_COMPACT_WIDTH = 280;
const GEMINI_INTERCEPT_POPUP_WIDTH_RATIO = 0.91;
const GEMINI_SIDE_PANEL_WIDTH = 360;
const GEMINI_SIDE_PANEL_RIGHT = 24;
const GEMINI_SIDE_PANEL_TOP = 164;
let allowNextGeminiSend = false;
let isGeminiInterceptionRunning = false;
const CLEAR_WARNING_COUNTER_KEY = "clearStudyWarningExposureCount";
const CLEAR_DIARY_DAILY_KEY_PREFIX = "clearDiaryDailySummaryAsked";
const CLEAR_DIARY_LAST_SHOWN_KEY_PREFIX = "clearDiaryLastShownAt";
const CLEAR_DIARY_DAILY_COUNT_KEY_PREFIX = "clearDiaryDailyPromptCount";
const CLEAR_DIARY_COOLDOWN_MS = 5 * 60 * 1000;
const CLEAR_DIARY_MAX_PROMPTS_PER_DAY = 10;
const CLEAR_DEFAULT_TASK_CONTEXT = "other";
let clearGeminiDiaryModalOpen = false;
let geminiDailyDiaryBootstrapDone = false;
let geminiDailyDiaryCheckInFlight = false;
let geminiDailyDiaryLastCheckAt = 0;
let geminiInputInteractionState = {
  typedCount: 0,
  pasteCount: 0,
};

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

function createAttemptId() {
  const randomPart = Math.random().toString(36).slice(2, 10);
  return `gemini_${Date.now()}_${randomPart}`;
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

async function logGeminiStudyAttempt(attemptPayload) {
  try {
    await invokeClearApi("logTelemetry", {
      subcollection: "study_attempts",
      data: attemptPayload,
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

async function maybeShowGeminiDailySummaryDiary(context = {}) {
  const dateKey = getLocalDateKey();
  const askedKey = `${CLEAR_DIARY_DAILY_KEY_PREFIX}:gemini:${dateKey}`;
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
    checkbox.name = "clear-daily-strategy-gemini";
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
    const selected = getSelectedRadioValue(optionWrap, "clear-daily-summary-gemini");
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
    const selected = getCheckedValues(strategyWrap, "clear-daily-strategy-gemini");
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
  await markGeminiDiaryPromptShown();

  const closeModal = () => {
    overlay.remove();
    clearGeminiDiaryModalOpen = false;
  };

  skipBtn.addEventListener("click", async () => {
    await logGeminiDiaryEntry({
      diary_type: "daily_summary",
      platform: "gemini",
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
    const influenceAnswer = getSelectedRadioValue(optionWrap, "clear-daily-summary-gemini");
    const strategyChanges = influenceAnswer === "Yes"
      ? getCheckedValues(strategyWrap, "clear-daily-strategy-gemini").map((item) => (
        item === "Other" ? "Other (optional text)" : item
      ))
      : [];
    await logGeminiDiaryEntry({
      diary_type: "daily_summary",
      platform: "gemini",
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
      buildQuestionOptions(q1aWrap, `clear-diary-q1a-gemini-${index}`, ["Yes", "No", "Not sure"]);
      block.appendChild(q1aWrap);

      const q1bWrap = document.createElement("div");
      addQuestionTitle(q1bWrap, `Q1B. How did you evaluate sharing this ${toDiaryEntityLabel(type)} in this situation?`);
      buildQuestionOptions(q1bWrap, `clear-diary-q1b-gemini-${index}`, [
        "I felt comfortable sharing it.",
        "I had some uncertainty.",
        "I believed it was risky to share.",
        "I had not thought about it before.",
      ]);
      block.appendChild(q1bWrap);

      typeQuestionRefs.push({ type, q1aWrap, q1aName: `clear-diary-q1a-gemini-${index}`, q1bWrap, q1bName: `clear-diary-q1b-gemini-${index}` });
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
  await markGeminiDiaryPromptShown();

  const closeModal = () => {
    overlay.remove();
    clearGeminiDiaryModalOpen = false;
  };

  skipBtn.addEventListener("click", async () => {
    await logGeminiDiaryEntry({
      diary_type: "event_triggered",
      platform: "gemini",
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
    await maybeShowGeminiDailySummaryDiary(context);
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
    await logGeminiDiaryEntry({
      diary_type: "event_triggered",
      platform: "gemini",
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
    await maybeShowGeminiDailySummaryDiary(context);
  });
}

function getGeminiAttemptBase(triggerSource) {
  return {
    attempt_id: createAttemptId(),
    platform: "gemini",
    host: window.location.hostname,
    trigger_source: triggerSource,
    started_at_unix_ms: Date.now(),
    input_mode: inferGeminiInputMode(),
  };
}

async function detectCurrentGeminiSensitiveInfo() {
  const targetElement = getCurrentEmailElement();
  if (!targetElement) {
    return [];
  }
  const context = targetElement.innerText;
  const data = await invokeClearApi("getContext", { context });
  return runDetectionPipeline(context, data?.sensitive_info);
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
    const response = await fetch(chrome.runtime.getURL("data/know_more_gemini.json"));
    if (!response.ok) {
      throw new Error(`Failed to load Gemini preset JSON: ${response.status}`);
    }
    const parsed = await response.json();
    geminiKnowMoreConfigCache = parsed && typeof parsed === "object" ? parsed : {};
  } catch (error) {
    console.warn("Failed to load Gemini preset config JSON, using defaults:", error);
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

function setGeminiInputValue(inputElement, value) {
  if (!inputElement) {
    return;
  }
  inputElement.focus();
  inputElement.textContent = value;
  try {
    inputElement.dispatchEvent(new InputEvent('input', { bubbles: true, data: value, inputType: 'insertText' }));
  } catch (error) {
    inputElement.dispatchEvent(new Event('input', { bubbles: true }));
  }
}

function triggerGeminiSend(inputElement) {
  if (!inputElement) {
    return;
  }
  inputElement.focus();
  const keyboardOptions = {
    key: 'Enter',
    code: 'Enter',
    keyCode: 13,
    which: 13,
    bubbles: true,
  };
  inputElement.dispatchEvent(new KeyboardEvent('keydown', keyboardOptions));
  inputElement.dispatchEvent(new KeyboardEvent('keyup', keyboardOptions));
}

function hideGeminiInput(inputElement) {
  if (!inputElement) {
    return;
  }
  if (typeof inputElement.dataset.clearOriginalDisplay === 'undefined') {
    inputElement.dataset.clearOriginalDisplay = inputElement.style.display || '';
  }
  inputElement.style.display = 'none';
}

function showGeminiInput(inputElement) {
  if (!inputElement) {
    return;
  }
  if (typeof inputElement.dataset.clearOriginalDisplay !== 'undefined') {
    inputElement.style.display = inputElement.dataset.clearOriginalDisplay;
  } else {
    inputElement.style.display = '';
  }
}

function getGeminiSubmitButton() {
  return document.querySelector(GEMINI_SUBMIT_SELECTOR);
}

function getCurrentEmailElement() {
  return document.querySelector('.a3s.aiL');
}

function clearSensitiveHighlight() {
  const targetElement = getCurrentEmailElement();
  if (targetElement && globalSensitiveData?.sensitive_info?.length) {
    removeHighlight(targetElement, globalSensitiveData.sensitive_info);
  }
}

function removeGeminiInterceptPopup() {
  const existingPopup = document.getElementById(GEMINI_INTERCEPT_POPUP_ID);
  if (existingPopup) {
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

function buildGeminiKnowMoreContent(details, idPrefix) {
  const wrapper = document.createElement('div');
  if (!details || details.length === 0) {
    wrapper.textContent = 'No detailed policy/risk information available.';
    return wrapper;
  }

  let tabHTML = '<div class="tabs">';
  let contentHTML = '';

  details.forEach((item, index) => {
    tabHTML += `<div class="tab${index === 0 ? ' active' : ''}" data-index="${index}">${item.entityType}</div>`;
    contentHTML += `<div class="tab-content" id="${idPrefix}-tab-content-${index}" style="display: ${index === 0 ? 'block' : 'none'};">`;

    const policyCount = Number.isFinite(Number(item?.data?.policy_match_count))
      ? Number(item.data.policy_match_count)
      : (item?.data?.facts || []).length;

    let cardHTML = `<div id='cards_title' style="margin-bottom: 8px;">The sensitive information <span style="background-color: orange; border-radius: 4px; padding: 2px 2px 2px 2px;"><strong>${item.entityType}</strong></span> appears at least <strong>${policyCount}</strong> times in the privacy policy.</div><div class="dashboard">`;
    let cardFact = `<div class="card cardFact"><div "style="font-size: 18px;"><strong>Policy snippets</strong></div>`;
    let cardRisk = `<div class="card cardRisk"><div "style="font-size: 18px;"><strong>Potential risks</strong></div>`;

    (item?.data?.facts || []).forEach((fact, factIndex) => {
      cardFact += `
        <strong>Data accessor:</strong> ${fact.accessor}<br/>
        <div style="font-size: 14px;"><strong>Reason:</strong> ${fact.reason}</div>
        <a href="javascript:void(0);" class="togglePolicy" data-id="${idPrefix}-policy${index}_${factIndex}" style="color: gray; font-size: 14px; line-height: 1.5; text-decoration: none;">Refer to original text</a><br/>
        <span class="policyContent" id="${idPrefix}-policy${index}_${factIndex}" style="display: none; color: gray; font-size: 14px; line-height: 1.5; padding-left: 20px;">
          ${highlightMatch(fact.fact || '', fact.fact_match || '')}
        </span>
      `;
    });
    if ((item?.data?.facts || []).length === 0) {
      cardFact += '<div style="margin-top: 8px;">No policy snippets returned.</div>';
    }
    cardFact += `</div>`;

    (item?.data?.risks || []).forEach((risk, riskIndex) => {
      cardRisk += `
        <span style="background-color: red; color: white; border-radius: 4px; padding: 2px 2px 2px 2px; font-weight: bold;">${risk.risk_type}</span><br/>
        ${risk.risk}<br/>
        <a href="javascript:void(0);" class="toggleRisk" data-id="${idPrefix}-riskExp${index}_${riskIndex}" style="color: gray; font-size: 14px; line-height: 1.5; text-decoration: none;">Detailed explanation</a><br/>
        <span class="riskContent" id="${idPrefix}-riskExp${index}_${riskIndex}" style="display: none; color: gray; font-size: 14px; line-height: 1.5; padding-left: 20px;">
          ${risk.explanation || ''}
        </span>
      `;
    });
    if ((item?.data?.risks || []).length === 0) {
      cardRisk += '<div style="margin-top: 8px;">No risk analysis returned.</div>';
    }
    cardRisk += `</div>`;

    cardHTML += cardFact + cardRisk;
    cardHTML += '</div>';
    contentHTML += cardHTML;
    contentHTML += '</div>';
  });

  tabHTML += '</div>';
  wrapper.innerHTML = tabHTML + contentHTML;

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

function showGeminiInterceptPopup(anchorElement, sensitiveInfo, attemptBase, onContinue) {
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
  const anchorRight = anchorRect ? Math.max(16, window.innerWidth - anchorRect.right) : 16;
  const anchorBottom = anchorRect ? Math.max(16, window.innerHeight - anchorRect.top + 8) : 16;
  const popupMaxHeight = anchorRect
    ? Math.max(220, Math.floor(anchorRect.top - 24))
    : Math.max(220, window.innerHeight - 48);
  const popup = document.createElement('div');
  popup.id = GEMINI_INTERCEPT_POPUP_ID;
  popup.style.position = 'fixed';
  popup.style.backgroundColor = '#f2f2f2';
  popup.style.border = '1px solid #c8c8c8';
  popup.style.borderRadius = '10px';
  popup.style.padding = '12px';
  popup.style.fontSize = '13px';
  popup.style.zIndex = '999999';
  popup.style.boxShadow = '0 6px 16px rgba(0, 0, 0, 0.15)';

  const applyAnchoredLayout = () => {
    popup.style.top = '';
    popup.style.left = '';
    popup.style.transform = '';
    popup.style.right = `${anchorRight}px`;
    popup.style.bottom = `${anchorBottom}px`;
    popup.style.width = `${popupWidth}px`;
    popup.style.maxWidth = 'calc(100vw - 32px)';
  };

  const switchToCompactView = () => {
    popup.style.maxHeight = 'none';
    applyAnchoredLayout();
  };

  const switchToKnowMoreView = () => {
    popup.style.maxHeight = `${popupMaxHeight}px`;
    applyAnchoredLayout();
  };
  switchToCompactView();

  const title = document.createElement('div');
  title.textContent = 'Sensitive information detected in this email';
  title.style.fontSize = '13px';
  title.style.fontWeight = '600';
  title.style.marginBottom = '8px';

  let knowMoreClicked = false;
  let openedEvidence = false;
  let finalized = false;
  const warningShownAtMs = Date.now();

  const closeButton = document.createElement('button');
  closeButton.innerHTML = '&times;';
  closeButton.style.position = 'absolute';
  closeButton.style.top = '6px';
  closeButton.style.right = '10px';
  closeButton.style.border = 'none';
  closeButton.style.background = 'transparent';
  closeButton.style.cursor = 'pointer';
  closeButton.style.fontSize = '18px';
  closeButton.style.lineHeight = '1';
  const taskContextWrapper = document.createElement('div');
  taskContextWrapper.style.display = 'flex';
  taskContextWrapper.style.alignItems = 'center';
  taskContextWrapper.style.gap = '8px';
  taskContextWrapper.style.marginBottom = '10px';

  const taskContextLabel = document.createElement('label');
  taskContextLabel.textContent = 'Task context:';
  taskContextLabel.style.fontSize = '12px';
  taskContextLabel.style.color = '#444';
  taskContextLabel.style.flex = '0 0 auto';

  const taskContextSelect = document.createElement('select');
  taskContextSelect.style.flex = '1 1 auto';
  taskContextSelect.style.fontSize = '12px';
  taskContextSelect.style.padding = '4px 6px';
  taskContextSelect.style.border = '1px solid #bbb';
  taskContextSelect.style.borderRadius = '4px';
  ["work", "personal", "finance", "health", "other"].forEach((value) => {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = value.charAt(0).toUpperCase() + value.slice(1);
    if (value === CLEAR_DEFAULT_TASK_CONTEXT) {
      option.selected = true;
    }
    taskContextSelect.appendChild(option);
  });
  taskContextWrapper.appendChild(taskContextLabel);
  taskContextWrapper.appendChild(taskContextSelect);

  const finalizeAttempt = async (userAction, submitted) => {
    if (finalized) {
      return;
    }
    finalized = true;

    const beforeCounts = countEntitiesByType(sensitiveInfo);
    const beforeTotal = sumEntityCount(beforeCounts);
    const decisionAtMs = Date.now();
    const payload = {
      ...attemptBase,
      warning_triggered: true,
      warning_exposure_index: attemptBase.warning_exposure_index || null,
      know_more_clicked: knowMoreClicked,
      opened_evidence: openedEvidence,
      task_context: taskContextSelect.value || CLEAR_DEFAULT_TASK_CONTEXT,
      user_action: userAction,
      submitted,
      risk_types_before: listRiskTypes(sensitiveInfo),
      risk_types_pre: listRiskTypes(sensitiveInfo),
      num_entities_by_type_before: beforeCounts,
      num_entities_by_type_pre: beforeCounts,
      time_to_decision_ms: Math.max(0, decisionAtMs - warningShownAtMs),
      decision_at_unix_ms: decisionAtMs,
    };

    if (submitted) {
      try {
        const finalSensitiveInfo = await detectCurrentGeminiSensitiveInfo();
        const afterCounts = countEntitiesByType(finalSensitiveInfo);
        const afterTotal = sumEntityCount(afterCounts);
        payload.risk_types = listRiskTypes(finalSensitiveInfo);
        payload.risk_types_after = payload.risk_types;
        payload.risk_types_post = payload.risk_types;
        payload.num_entities_by_type = afterCounts;
        payload.num_entities_by_type_after = afterCounts;
        payload.num_entities_by_type_post = afterCounts;
        payload.final_risk_detected = afterTotal > 0;
        payload.edit_after_warning = beforeTotal !== afterTotal;
        payload.edit_delta = beforeTotal - afterTotal;
      } catch (error) {
        payload.risk_types = listRiskTypes(sensitiveInfo);
        payload.risk_types_after = [];
        payload.risk_types_post = [];
        payload.num_entities_by_type = {};
        payload.num_entities_by_type_after = {};
        payload.num_entities_by_type_post = {};
        payload.final_risk_detected = null;
        payload.edit_after_warning = null;
        payload.edit_delta = null;
        payload.final_detection_error = String(error?.message || "final_detection_failed");
      }
    } else {
      payload.risk_types = listRiskTypes(sensitiveInfo);
      payload.num_entities_by_type = beforeCounts;
      payload.num_entities_by_type_after = null;
      payload.num_entities_by_type_post = null;
      payload.risk_types_after = null;
      payload.risk_types_post = null;
      payload.final_risk_detected = null;
      payload.edit_after_warning = null;
      payload.edit_delta = null;
    }

    await logGeminiStudyAttempt(payload);
    if (payload.warning_triggered && (payload.user_action === "cancel_warning" || payload.user_action === "continue_submit")) {
      await showGeminiEventDiary({
        attempt_id: payload.attempt_id,
        user_action: payload.user_action,
        edit_after_warning: payload.edit_after_warning,
        detected_types: payload.risk_types_before || [],
        ask_addon_know_more: knowMoreClicked,
        ask_addon_evidence: openedEvidence,
      });
    }
    scheduleGeminiDailySummaryCheck(false);
    resetGeminiInputModeTracking();
  };

  closeButton.addEventListener('click', async () => {
    await finalizeAttempt("cancel_warning", false);
    teardownGeminiInterceptPopup();
  });

  const entityTypes = [...new Set((sensitiveInfo || []).map((item) => item.entity_type).filter(Boolean))];
  const details = document.createElement('div');
  details.style.fontSize = '12px';
  details.style.marginBottom = '10px';
  details.textContent = entityTypes.length > 0
    ? `Types: ${entityTypes.join(', ')}`
    : 'Types: Unknown';

  const actions = document.createElement('div');
  actions.style.display = 'flex';
  actions.style.justifyContent = 'space-between';
  actions.style.gap = '8px';
  actions.style.alignItems = 'center';

  let knowMoreDetailsCache = null;
  let isKnowMoreView = false;
  const contentContainer = document.createElement('div');
  const summaryContainer = document.createElement('div');
  summaryContainer.appendChild(details);
  summaryContainer.appendChild(taskContextWrapper);
  contentContainer.appendChild(summaryContainer);

  const knowMoreContainer = document.createElement('div');
  knowMoreContainer.style.display = 'none';
  knowMoreContainer.style.maxHeight = `${Math.max(120, popupMaxHeight - 140)}px`;
  knowMoreContainer.style.overflow = 'auto';
  contentContainer.appendChild(knowMoreContainer);

  const idPrefix = `clearGeminiIntercept-${Date.now()}`;
  const knowMoreButton = document.createElement('button');
  knowMoreButton.textContent = 'Know More...';
  knowMoreButton.style.border = 'none';
  knowMoreButton.style.background = 'transparent';
  knowMoreButton.style.color = 'gray';
  knowMoreButton.style.fontSize = '12px';
  knowMoreButton.style.padding = '0';
  knowMoreButton.style.cursor = 'pointer';
  knowMoreButton.addEventListener('mouseenter', function() {
    this.style.color = 'black';
  });
  knowMoreButton.addEventListener('mouseleave', function() {
    this.style.color = 'gray';
  });
  knowMoreButton.addEventListener('click', async () => {
    if (isKnowMoreView) {
      isKnowMoreView = false;
      knowMoreButton.textContent = 'Know More...';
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
      knowMoreContainer.appendChild(buildGeminiKnowMoreContent(knowMoreDetailsCache, idPrefix));
      knowMoreContainer.onclick = (event) => {
        const togglePolicy = event.target?.closest?.('.togglePolicy');
        if (togglePolicy) {
          const policyId = togglePolicy.getAttribute('data-id');
          const policyContent = document.getElementById(policyId);
          if (policyContent) {
            const isHidden = policyContent.style.display === 'none';
            policyContent.style.display = isHidden ? 'block' : 'none';
            togglePolicy.innerText = isHidden ? 'Collapse the text' : 'Refer to original text';
            openedEvidence = true;
          }
        }
        const toggleRisk = event.target?.closest?.('.toggleRisk');
        if (toggleRisk) {
          const riskId = toggleRisk.getAttribute('data-id');
          const riskContent = document.getElementById(riskId);
          if (riskContent) {
            const isHidden = riskContent.style.display === 'none';
            riskContent.style.display = isHidden ? 'block' : 'none';
            toggleRisk.innerText = isHidden ? 'Collapse the text' : 'Detailed explanation';
            openedEvidence = true;
          }
        }
      };
      summaryContainer.style.display = 'none';
      knowMoreContainer.style.display = 'block';
      knowMoreButton.textContent = 'Back';
      isKnowMoreView = true;
      switchToKnowMoreView();
    } catch (error) {
      console.error('Failed to load know more details:', error);
      knowMoreButton.textContent = 'Know More...';
      isKnowMoreView = false;
      switchToCompactView();
    } finally {
      knowMoreButton.style.pointerEvents = 'auto';
    }
  });

  const cancelButton = document.createElement('button');
  cancelButton.textContent = 'Cancel';
  cancelButton.style.border = '1px solid #bbb';
  cancelButton.style.background = '#fff';
  cancelButton.style.fontSize = '12px';
  cancelButton.style.padding = '6px 10px';
  cancelButton.style.borderRadius = '6px';
  cancelButton.style.cursor = 'pointer';
  cancelButton.addEventListener('click', async () => {
    await finalizeAttempt("cancel_warning", false);
    teardownGeminiInterceptPopup();
  });

  const continueButton = document.createElement('button');
  continueButton.textContent = 'Continue';
  continueButton.style.border = '1px solid #000';
  continueButton.style.background = '#000';
  continueButton.style.color = '#fff';
  continueButton.style.fontSize = '12px';
  continueButton.style.padding = '6px 10px';
  continueButton.style.borderRadius = '6px';
  continueButton.style.cursor = 'pointer';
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
  rightActions.style.display = 'flex';
  rightActions.style.gap = '8px';
  rightActions.appendChild(cancelButton);
  rightActions.appendChild(continueButton);

  actions.appendChild(knowMoreButton);
  actions.appendChild(rightActions);
  popup.appendChild(title);
  popup.appendChild(closeButton);
  popup.appendChild(contentContainer);
  popup.appendChild(actions);
  document.body.appendChild(popup);
}

function continueGeminiSend() {
  const submitButton = getGeminiSubmitButton();
  if (!submitButton) {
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
      task_context: CLEAR_DEFAULT_TASK_CONTEXT,
      user_action: "submit_no_target",
      submitted: true,
      risk_types: [],
      risk_types_pre: [],
      risk_types_post: [],
      num_entities_by_type: {},
      num_entities_by_type_pre: {},
      num_entities_by_type_post: {},
      num_entities_by_type_before: {},
      num_entities_by_type_after: {},
      final_risk_detected: false,
      edit_after_warning: false,
      edit_delta: 0,
      time_to_decision_ms: 0,
      decision_at_unix_ms: Date.now(),
    });
    resetGeminiInputModeTracking();
    continueGeminiSend();
    return;
  }

  isGeminiInterceptionRunning = true;
  annotateSensitiveInfo(targetElement)
    .then(async (data) => {
      if (data?.sensitive_info?.length > 0) {
        const warningExposureIndex = await nextWarningExposureIndex();
        showGeminiInterceptPopup(
          triggerElement,
          data.sensitive_info,
          {
            ...attemptBase,
            warning_exposure_index: warningExposureIndex,
          },
          continueGeminiSend,
        );
      } else {
        await logGeminiStudyAttempt({
          ...attemptBase,
          warning_triggered: false,
          warning_exposure_index: null,
          know_more_clicked: false,
          opened_evidence: false,
          task_context: CLEAR_DEFAULT_TASK_CONTEXT,
          user_action: "submit_no_warning",
          submitted: true,
          risk_types: [],
          risk_types_pre: [],
          risk_types_post: [],
          num_entities_by_type: {},
          num_entities_by_type_pre: {},
          num_entities_by_type_post: {},
          num_entities_by_type_before: {},
          num_entities_by_type_after: {},
          final_risk_detected: false,
          edit_after_warning: false,
          edit_delta: 0,
          time_to_decision_ms: 0,
          decision_at_unix_ms: Date.now(),
        });
        resetGeminiInputModeTracking();
        continueGeminiSend();
      }
    })
    .catch(() => {
      logGeminiStudyAttempt({
        ...attemptBase,
        warning_triggered: false,
        warning_exposure_index: null,
        know_more_clicked: false,
        opened_evidence: false,
        task_context: CLEAR_DEFAULT_TASK_CONTEXT,
        user_action: "submit_detection_error",
        submitted: true,
        risk_types: [],
        risk_types_pre: [],
        risk_types_post: [],
        num_entities_by_type: {},
        num_entities_by_type_pre: {},
        num_entities_by_type_post: {},
        num_entities_by_type_before: {},
        num_entities_by_type_after: {},
        final_risk_detected: null,
        edit_after_warning: null,
        edit_delta: null,
        time_to_decision_ms: 0,
        decision_at_unix_ms: Date.now(),
      });
      resetGeminiInputModeTracking();
      continueGeminiSend();
    })
    .finally(() => {
      isGeminiInterceptionRunning = false;
    });
}

function handleGeminiSubmitClick(event) {
  const submitButton = event.target?.closest?.(GEMINI_SUBMIT_SELECTOR);
  if (!submitButton) {
    return;
  }

  if (allowNextGeminiSend) {
    allowNextGeminiSend = false;
    return;
  }

  const geminiInputElement = getGeminiInputElement();
  const prompt = geminiInputElement?.textContent?.trim();
  if (!prompt) {
    return;
  }

  event.preventDefault();
  event.stopImmediatePropagation();
  runGeminiSendInterception(submitButton, "submit_button");
}

function handleGeminiInputEnterKey(event) {
  const inputElement = event.target?.closest?.(GEMINI_INPUT_SELECTOR);
  if (!inputElement) {
    return;
  }
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing) {
    return;
  }

  const prompt = inputElement.textContent?.trim();
  if (!prompt) {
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
  const context = targetElement.innerText;
  const contextData = { context };

  return invokeClearApi("getContext", contextData)
  .then(data => {
    const filteredSensitiveInfo = runDetectionPipeline(context, data?.sensitive_info);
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

function handleClick(event) {}

/**
 * Highlights sensitive information within a DOM element by wrapping it with a span element.
 * When the highlighted text is clicked, it changes its background color to orange and resets others to yellow.
 * If a tab with a corresponding entity type exists (based on tab text content), it also triggers the tab click.
 * @param {Element} element - The DOM element containing the text to be highlighted.
 * @param {Array} sensitiveInfo - An array of sensitive information objects.
 */
function highlightSensitiveInfo(element, sensitiveInfo) {
  const normalizeEntityLabel = (value) => String(value || '').trim().toLowerCase().replace(/[\s_-]+/g, '');
  let innerHTML = element.innerHTML;

  sensitiveInfo.forEach(info => {
    const sensitiveText = info.text;
    const entityTypeClass = `entity-${info.entity_type}`;
    if (!sensitiveText.includes("unsubscribe")) {
      const escapedText = escapeRegExp(sensitiveText);
      const highlightedText = `<span class="highlight-sensitive ${entityTypeClass}" style="background-color: yellow; cursor: pointer;">${sensitiveText}</span>`;
      innerHTML = innerHTML.replace(new RegExp(escapedText, 'g'), highlightedText);
    }
  });

  element.innerHTML = innerHTML;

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
 * Escapes special characters in a string to use in a regular expression.
 * @param {string} string - The string to escape.
 * @returns {string} - The escaped string.
 */
function escapeRegExp(string) {
  return string.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); // $& means the whole matched string
}

/**
 * Removes the highlight from the sensitive information within a DOM element.
 * @param {Element} element - The DOM element containing the highlighted text.
 */
function removeHighlight(element, sensitiveInfo) {
  if (!element) {
    return;
  }
  let innerHTML = element.innerHTML;

  sensitiveInfo.forEach(info => {
    const sensitiveText = info.text;
    const entityTypeClass = `entity-${info.entity_type}`;
    if (!sensitiveText.includes("unsubscribe")) {
      // 将高亮的HTML代码转换为原始文本
      const escapedText = escapeRegExp(sensitiveText);
      const highlightedTextRegex = new RegExp(`<span class="highlight-sensitive ${entityTypeClass}" style="background-color: (?:yellow|orange); cursor: pointer;">${escapedText}</span>`, 'g');
      innerHTML = innerHTML.replace(highlightedTextRegex, sensitiveText);
    }
  });

  element.innerHTML = innerHTML;
}

/**
 * Adds a custom input field next to the specified jsname element.
 * @param {Element} jsnameElement - The DOM element to place the input field next to.
 */
function addMyInput(jsnameElement) {
  const existingInput = document.getElementById('myInputField');
  if (existingInput) {
    const wrapper = existingInput.closest('.input-wrapper');
    if (wrapper) {
      wrapper.style.display = 'block';
    }
    existingInput.style.display = 'block';
    return;
  }

  const inputField = document.createElement('input');
  inputField.id = "myInputField";
  inputField.type = 'text';
  inputField.placeholder = 'My input field';
  inputField.style.width = '90%';
  inputField.style.padding = '16px';
  inputField.style.borderRadius = '12px';
  inputField.style.border = '0px';
  inputField.style.backgroundColor = '#F5F7FA';
  inputField.style.fontSize = '16px';
  inputField.style.color = '#444';

  const parentElement = jsnameElement.parentElement;
  const wrapperDiv = document.createElement('div');
  wrapperDiv.className = 'input-wrapper';
  wrapperDiv.appendChild(inputField);

  if (parentElement) {
    if (jsnameElement.nextSibling) {
      parentElement.insertBefore(wrapperDiv, jsnameElement.nextSibling);
    } else {
      parentElement.appendChild(wrapperDiv);
    }
  }

  inputField.addEventListener('keypress', function(event) {
    if (event.key === 'Enter') {
      event.preventDefault();
      const geminiInputElement = getGeminiInputElement();
      if (geminiInputElement) {
        showGeminiInput(geminiInputElement);
        setGeminiInputValue(geminiInputElement, inputField.value);
        hideGeminiInput(geminiInputElement);
      }
      const targetElement = document.querySelector('.a3s.aiL');
      if (targetElement) {
        annotateSensitiveInfo(targetElement).then(data => {
          if (data && data.sensitive_info && data.sensitive_info.length > 0) {
            showPopup(inputField, data.sensitive_info);
          }
        });
      } else {
        console.log('Target element not found');
      }
    }
  });
}

/**
 * Replaces the jsname element by hiding it and adding a custom input field.
 */
function replaceJsnameElement() {
  const geminiInputElement = getGeminiInputElement();
  if (geminiInputElement) {
    hideGeminiInput(geminiInputElement);
    addMyInput(geminiInputElement);
  }
}

function observeDOMChanges() {}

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
  document.addEventListener('click', handleGeminiSubmitClick, true);
  document.addEventListener('keydown', handleGeminiInputEnterKey, true);
  document.addEventListener('input', handleGeminiInputModeTracking, true);
  document.addEventListener('paste', handleGeminiInputModeTracking, true);
  bootstrapGeminiDailySummaryDiary();
});

const highlightMatch = (stringA, stringB) => {
  const escapedStringB = stringB.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const regex = new RegExp(escapedStringB, 'g');
  const highlightedString = stringA.replace(regex, (match) => {
    return `<span style="background-color: orange; border-radius: 4px; padding: 2px 2px 2px 2px;">${match}</span>`;
  });
  return highlightedString;
}

/**
 * Shows a popup window with a message about sensitive information above the specified input field.
 * @param {Element} inputField - The input field element to position the popup above.
 * @param {Array} sensitiveInfo - An array of sensitive information objects.
 */
function showPopup(inputField, sensitiveInfo) {
  // Create popup elements
  const popup = document.createElement('div');
  popup.id = 'sgtBox';
  popup.style.position = 'fixed';
  popup.style.right = `${GEMINI_SIDE_PANEL_RIGHT}px`;
  popup.style.top = `${GEMINI_SIDE_PANEL_TOP}px`;
  popup.style.width = `${GEMINI_SIDE_PANEL_WIDTH}px`;
  popup.style.maxHeight = `calc(100vh - ${GEMINI_SIDE_PANEL_TOP + 24}px)`;
  popup.style.overflowY = 'auto';
  popup.style.backgroundColor = '#e9e9e9';
  popup.style.padding = '10px';
  popup.style.border = '1px solid #ccc';
  popup.style.borderRadius = '8px';
  popup.style.zIndex = '999999';
  popup.style.fontSize = '14px';
  popup.style.boxShadow = '0 6px 16px rgba(0, 0, 0, 0.15)';

  const popupText = document.createElement('p');
  popupText.innerText = 'Sensitive information in this email:';
  popupText.style.margin = '0';
  popupText.style.paddingRight = '20px';

  const uniqueEntityTypes = new Set();
  sensitiveInfo.forEach(info => {
    if (!uniqueEntityTypes.has(info.entity_type)) {
      uniqueEntityTypes.add(info.entity_type);
      popupText.innerHTML += ` <strong>${info.entity_type}</strong>;`;
    }
  });

  const closeBtn = document.createElement('span');
  closeBtn.innerHTML = '&times;';
  closeBtn.style.position = 'absolute';
  closeBtn.style.top = '5px';
  closeBtn.style.right = '10px';
  closeBtn.style.cursor = 'pointer';
  closeBtn.addEventListener('click', () => {
    document.body.removeChild(popup);
    const targetElement = document.querySelector('.a3s.aiL');
    removeHighlight(targetElement, globalSensitiveData.sensitive_info);
  });

  const buttonContainer = document.createElement('div');
  buttonContainer.style.display = 'flex';
  buttonContainer.style.justifyContent = 'space-between';

  const knowMoreButton = document.createElement('button');
  knowMoreButton.innerText = 'Know More...';
  knowMoreButton.style.border = 'none';
  knowMoreButton.style.color = 'gray';
  knowMoreButton.style.paddingTop = '5px';
  knowMoreButton.style.paddingLeft = '0px';
  knowMoreButton.style.backgroundColor = 'transparent'; // Set background to transparent

  const sendOutButton = document.createElement('button');
  sendOutButton.innerText = 'Send Out';
  sendOutButton.style.border = 'none';
  sendOutButton.style.color = 'gray';
  sendOutButton.style.paddingTop = '5px';
  sendOutButton.style.backgroundColor = 'transparent'; // Set background to transparent

  buttonContainer.appendChild(knowMoreButton);
  buttonContainer.appendChild(sendOutButton);

  knowMoreButton.addEventListener('mouseenter', function() {
    this.style.color = 'black';
  });

  knowMoreButton.addEventListener('mouseleave', function() {
    this.style.color = 'gray';
  });

  sendOutButton.addEventListener('mouseenter', function() {
    this.style.color = 'black';
  });

  sendOutButton.addEventListener('mouseleave', function() {
    this.style.color = 'gray';
  });

  const loader = document.createElement('div');
  loader.className = 'myLoader';
  loader.style.display = 'none';
  loader.style.position = 'absolute';
  loader.style.top = '16px';
  loader.style.right = '22px';
  loader.style.color = 'blue';

  popup.appendChild(popupText);
  popup.appendChild(closeBtn);
  popup.appendChild(buttonContainer);
  popup.appendChild(loader);

  document.body.appendChild(popup);

  knowMoreButton.addEventListener('click', async () => {
    loader.style.display = 'block';
    await fetchSensitiveInfo(sensitiveInfo);
    const geminiInputElement = getGeminiInputElement();
    if (geminiInputElement) {
      hideGeminiInput(geminiInputElement);
    }
  });

  sendOutButton.addEventListener('click', async () => {
      const geminiInputElement = getGeminiInputElement();
      let sgtBox = document.getElementById("sgtBox");
      sgtBox.style.display = 'none';
      inputField.style.display = 'none';

      if (geminiInputElement) {
          showGeminiInput(geminiInputElement);
          setGeminiInputValue(geminiInputElement, inputField.value);
          resizeWindowTemporarily();
          triggerGeminiSend(geminiInputElement);

          if (popup){
            document.body.removeChild(popup);
          }
          const targetElement = document.querySelector('.a3s.aiL');
          if (targetElement && globalSensitiveData?.sensitive_info) {
            removeHighlight(targetElement, globalSensitiveData.sensitive_info);
          }

          setTimeout(() => {
              replaceJsnameElement();
          }, 100);
      } else {
          console.error('Element with jsname="ZeIRi" not found.');
      }
  });


  const fetchSensitiveInfo = async (rawSensitiveInfo) => {
    let sensitiveData = [];
    const entityTypeCounts = countGeminiEntityTypes(rawSensitiveInfo);
    const fetchPromises = Object.keys(entityTypeCounts).map(async (entityType) => {
      const data = await getGeminiPresetKnowMoreData(entityType, entityTypeCounts[entityType]);
      return {
        sensitive: {
          entity_type: entityType,
          count: entityTypeCounts[entityType],
        },
        data,
      };
    });
  
    const results = await Promise.all(fetchPromises);
    results.forEach(result => {
      sensitiveData.push(result);
    });
    loader.style.display = 'none';
    console.log(sensitiveData);
    generateTabs(sensitiveData, addCloseButton);
  };

  const generateTabs = (data, addCloseButton) => {
    const suggestionBox = document.getElementById('sgtBox');
    let tabHTML = '<div class="tabs" style="margin-top: 20px">';
    let contentHTML = '';

    data.forEach((item, index) => {
      console.log(item);
      tabHTML += `<div class="tab${index === 0 ? ' active' : ''}" data-index="${index}">${item.sensitive.entity_type}</div>`;
      contentHTML += `<div class="tab-content" id="tab-content-${index}" style="display: ${index === 0 ? 'block' : 'none'};">`;

      const policyCount = Number.isFinite(Number(item?.data?.policy_match_count))
        ? Number(item.data.policy_match_count)
        : item.data.facts.length;
      let cardHTML = `<div id='cards_title' style="margin-bottom: 8px;">The sensitive information <span style="background-color: orange; border-radius: 4px; padding: 2px 2px 2px 2px;"><strong>${item.sensitive.entity_type}</strong></span> appears at least <strong>${policyCount}</strong> times in the privacy policy.</div><div class="dashboard">`;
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
    updateHighlightColor(tabs[0].textContent.trim());

    tabs.forEach(tab => {
      tab.addEventListener('click', () => {
        const index = tab.getAttribute('data-index');
        const entityType = tab.textContent.trim();
    
        tabs.forEach(t => t.classList.remove('active'));
        tab.classList.add('active');
    
        tabContents.forEach(content => {
          content.style.display = 'none';
        });
        document.getElementById(`tab-content-${index}`).style.display = 'block';
    
        updateHighlightColor(entityType);
      });
    });

    addCloseButton('sgtBox');
    
    // Create and add the return button
    const returnButton = document.createElement('button');
    returnButton.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="feather feather-arrow-left"><line x1="19" y1="12" x2="5" y2="12"></line><polyline points="12 19 5 12 12 5"></polyline></svg>`;
    returnButton.style.position = 'absolute';
    returnButton.style.top = '10px';
    returnButton.style.left = '5px';
    returnButton.style.border = 'none'; // No border for the return button
    returnButton.style.borderRadius = '4px';
    returnButton.style.cursor = 'pointer';
    returnButton.style.backgroundColor = 'transparent';

    returnButton.addEventListener('click', () => {
      const suggestionBox = document.getElementById('sgtBox');
      if (suggestionBox) {
        suggestionBox.remove();
      }

      const inputField = document.getElementById("myInputField");

      showPopup(inputField, globalSensitiveData.sensitive_info)
    });

    suggestionBox.appendChild(returnButton);
    suggestionBox.style.position = 'fixed';
    suggestionBox.style.right = `${GEMINI_SIDE_PANEL_RIGHT}px`;
    suggestionBox.style.left = '';
    suggestionBox.style.top = `${GEMINI_SIDE_PANEL_TOP}px`;
    suggestionBox.style.width = `${GEMINI_SIDE_PANEL_WIDTH}px`;
    suggestionBox.style.maxHeight = `calc(100vh - ${GEMINI_SIDE_PANEL_TOP + 24}px)`;
    suggestionBox.style.overflowY = 'auto';
  };

  const addCloseButton = (id) => {
    const suggestionBox = document.getElementById('sgtBox');
    const sBoxDiv = document.getElementById(id);
    const closeButton = document.createElement('button');
    closeButton.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1" stroke-linecap="round" stroke-linejoin="round" class="feather feather-x"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>';
    closeButton.style.position = 'absolute';
    closeButton.style.top = '4px';
    closeButton.style.right = '4px';
    closeButton.style.border = 'none';
    closeButton.style.background = 'transparent';
    closeButton.style.cursor = 'pointer';
    closeButton.style.padding = '0';

    closeButton.addEventListener('click', () => {
      suggestionBox.style.display = 'none';
    });

    sBoxDiv.appendChild(closeButton);
  };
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

document.body.addEventListener('click', function(event) {
  if (event.target.classList.contains('togglePolicy')) {
    var policyId = event.target.getAttribute('data-id');
    var policyContent = document.getElementById(policyId);
    if (policyContent.style.display === "none") {
      policyContent.style.display = "block";
      event.target.innerText = "Collapse the text";
    } else {
      policyContent.style.display = "none";
      event.target.innerText = "Refer to original text";
    }
  }

  if (event.target.classList.contains('toggleRisk')) {
    var riskId = event.target.getAttribute('data-id');
    var riskContent = document.getElementById(riskId);
    if (riskContent.style.display === "none") {
      riskContent.style.display = "block";
      event.target.innerText = "Collapse the text";
    } else {
      riskContent.style.display = "none";
      event.target.innerText = "Detailed explanation";
    }
  }
});


// 保存原始窗口宽度
const originalWidth = window.innerWidth;

// 计算缩小10%后的宽度
const reducedWidth = originalWidth * 0.9;

// 创建一个缩小窗口宽度的函数
function shrinkWindow() {
    document.documentElement.style.width = `${reducedWidth}px`;
}

// 创建一个恢复原始窗口宽度的函数
function restoreWindow() {
    document.documentElement.style.width = `${originalWidth}px`;
}

// 执行缩小和恢复操作
function resizeWindowTemporarily() {
    shrinkWindow();

    // 使用setTimeout来模拟快速复原
    setTimeout(() => {
        restoreWindow();
        // 触发一次resize事件
        window.dispatchEvent(new Event('resize'));
    }, 100); // 100ms后恢复
}


// Style for loader and tabs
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
      grid-template-columns: 1fr;
      grid-template-rows: minmax(120px, 1fr) minmax(120px, 1fr);
      gap: 8px;
      height: min(46vh, 320px);
      min-height: 250px;
  }

  .card {
      background-color: #FFF;
      border: 1px solid black;
      border-radius: 8px;
      box-shadow: 0 2px 4px rgba(0,0,0,0.1);
      overflow-y: auto;
      padding: 8px;
  }

  .cardFact {
      grid-row: 1 / 2; /* 占用第一行 */
  }

  .cardRisk {
      grid-row: 2 / 3; /* 占用第二行 */
  }


  #highlightContent mark {
    background-color: orange;
    color: transparent;
  }

  .tabs {
    display: flex;
    margin-bottom: 10px;
    overflow-x: auto;
    white-space: nowrap;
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
