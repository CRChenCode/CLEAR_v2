const CONFIG_KEY = "clearConfig";
const AUTH_KEY = "clearAuth";
const AUTH_REFRESH_GRACE_SECONDS = 60;

const DEFAULT_OLLAMA_BASE_URL = "http://127.0.0.1:11434";
const DEFAULT_OLLAMA_MODEL = "qwen2.5:1.5b-instruct";
const DEFAULT_OPENROUTER_MODEL = "google/gemini-2.5-flash-lite";
const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1/chat/completions";
const detectionCache = new Map();
const SUPPORTED_PII_TYPES = [
  "NAME",
  "ADDRESS",
  "EMAIL",
  "PHONE_NUMBER",
  "ID",
  "ONLINE_IDENTITY",
  "GEO_LOCATION",
  "AFFILIATION",
  "DEMOGRAPHIC_ATTRIBUTE",
  "TIME",
  "HEALTH_INFORMATION",
  "FINANCIAL_INFORMATION",
  "EDUCATIONAL_RECORD",
];

const POLICY_TEXTS = {
  gpt: "OpenAI may collect account details, user content, and technical usage data. Data can be used to operate services, improve models, prevent abuse, and comply with law. Data may be shared with vendors, affiliates, business partners during transfers, and legal authorities when required.",
  gemini:
    "Google Gmail/Gemini may process conversations, usage, location, and feedback data to provide and improve features. Some data may be reviewed by humans for quality and model improvement, shared with service providers or law enforcement when required, and retained according to account settings and applicable laws.",
};

chrome.runtime.onInstalled.addListener(() => {
  console.log("CLEAR extension installed");
});

function getStored(key) {
  return new Promise((resolve) => {
    chrome.storage.local.get([key], (result) => resolve(result[key]));
  });
}

function setStored(key, value) {
  return new Promise((resolve) => {
    chrome.storage.local.set({ [key]: value }, () => resolve());
  });
}

function getSyncStored(key) {
  return new Promise((resolve) => {
    chrome.storage.sync.get([key], (result) => resolve(result[key]));
  });
}

function normalizeBaseUrl(url, fallback) {
  const value = String(url || "").trim() || fallback;
  return value.replace(/\/+$/, "");
}

function normalizeEntityType(value) {
  const normalized = String(value || "")
    .trim()
    .toUpperCase()
    .replace(/-/g, "_")
    .replace(/\s+/g, "_");
  const aliases = {
    PERSON: "NAME",
    FULL_NAME: "NAME",
    NAME: "NAME",
    ADDRESS: "ADDRESS",
    PHYSICAL_ADDRESS: "ADDRESS",
    EMAIL: "EMAIL",
    EMAIL_ADDRESS: "EMAIL",
    PHONE: "PHONE_NUMBER",
    PHONE_NUMBER: "PHONE_NUMBER",
    CONTACT: "PHONE_NUMBER",
    ID: "ID",
    IDENTIFIER: "ID",
    IDENTIFIERS: "ID",
    SSN: "ID",
    PASSPORT: "ID",
    DRIVER_LICENSE: "ID",
    TAXPAYER_IDENTIFICATION_NUMBER: "ID",
    ONLINE_IDENTITY: "ONLINE_IDENTITY",
    IP: "ONLINE_IDENTITY",
    IP_ADDRESS: "ONLINE_IDENTITY",
    USERNAME: "ONLINE_IDENTITY",
    URL: "ONLINE_IDENTITY",
    PASSWORD: "ONLINE_IDENTITY",
    KEY: "ONLINE_IDENTITY",
    GEO_LOCATION: "GEO_LOCATION",
    LOCATION: "GEO_LOCATION",
    CITY: "GEO_LOCATION",
    COUNTRY: "GEO_LOCATION",
    AFFILIATION: "AFFILIATION",
    ORGANIZATION: "AFFILIATION",
    COMPANY: "AFFILIATION",
    SCHOOL: "AFFILIATION",
    UNIVERSITY: "AFFILIATION",
    DEMOGRAPHIC_ATTRIBUTE: "DEMOGRAPHIC_ATTRIBUTE",
    DEMOGRAPHIC: "DEMOGRAPHIC_ATTRIBUTE",
    NATIONALITY: "DEMOGRAPHIC_ATTRIBUTE",
    ETHNICITY: "DEMOGRAPHIC_ATTRIBUTE",
    RELIGION: "DEMOGRAPHIC_ATTRIBUTE",
    GENDER: "DEMOGRAPHIC_ATTRIBUTE",
    AGE: "DEMOGRAPHIC_ATTRIBUTE",
    TIME: "TIME",
    DATE: "TIME",
    HEALTH_INFORMATION: "HEALTH_INFORMATION",
    MEDICAL: "HEALTH_INFORMATION",
    HEALTH: "HEALTH_INFORMATION",
    FINANCIAL_INFORMATION: "FINANCIAL_INFORMATION",
    FINANCIAL: "FINANCIAL_INFORMATION",
    CREDIT_CARD: "FINANCIAL_INFORMATION",
    BANK_ACCOUNT: "FINANCIAL_INFORMATION",
    EDUCATIONAL_RECORD: "EDUCATIONAL_RECORD",
    EDUCATION: "EDUCATIONAL_RECORD",
    ACADEMIC_RECORD: "EDUCATIONAL_RECORD",
  };

  const mapped = aliases[normalized] || normalized;
  if (SUPPORTED_PII_TYPES.includes(mapped)) {
    return mapped;
  }
  return "ID";
}

function normalizeScore(value, fallback = 0.75) {
  const num = Number(value);
  if (!Number.isFinite(num)) {
    return fallback;
  }
  if (num < 0) {
    return 0;
  }
  if (num > 1) {
    return 1;
  }
  return num;
}

function findAllOccurrences(text, needle) {
  const matches = [];
  const source = String(text || "");
  const target = String(needle || "");
  if (!source || !target) {
    return matches;
  }

  let startIndex = 0;
  while (true) {
    const index = source.indexOf(target, startIndex);
    if (index === -1) {
      break;
    }
    matches.push({ start: index, end: index + target.length });
    startIndex = index + target.length;
  }
  return matches;
}

function findAllOccurrencesCaseInsensitive(text, needle) {
  const matches = [];
  const source = String(text || "");
  const target = String(needle || "");
  if (!source || !target) {
    return matches;
  }

  const sourceLower = source.toLowerCase();
  const targetLower = target.toLowerCase();
  let startIndex = 0;
  while (true) {
    const index = sourceLower.indexOf(targetLower, startIndex);
    if (index === -1) {
      break;
    }
    matches.push({ start: index, end: index + target.length });
    startIndex = index + target.length;
  }
  return matches;
}

function normalizeCandidateText(value) {
  return String(value || "")
    .trim()
    .replace(/^["'`([{]+/, "")
    .replace(/["'`)\]}.,;:!?]+$/, "")
    .replace(/\s+/g, " ");
}

function mapLlmEntitiesToSpans(text, entities) {
  const mapped = [];
  const source = String(text || "");
  const list = Array.isArray(entities) ? entities : [];

  for (const entity of list) {
    const rawText = String(entity?.text || "").trim();
    const entityText = normalizeCandidateText(rawText);
    if (!entityText) {
      continue;
    }

    const entityType = normalizeEntityType(entity?.entity_type);
    const score = normalizeScore(entity?.score, 0.78);
    let spans = findAllOccurrences(source, entityText);
    if (spans.length === 0) {
      spans = findAllOccurrencesCaseInsensitive(source, entityText);
    }
    if (
      spans.length === 0 &&
      Number.isInteger(entity?.start) &&
      Number.isInteger(entity?.end) &&
      entity.start >= 0 &&
      entity.end > entity.start &&
      entity.end <= source.length
    ) {
      spans = [{ start: entity.start, end: entity.end }];
    }
    spans.forEach((span) => {
      mapped.push({
        entity_type: entityType,
        start: span.start,
        end: span.end,
        score,
        text: source.slice(span.start, span.end),
      });
    });
  }

  // De-duplicate by entity type + span.
  const seen = new Set();
  return mapped
    .filter((item) => {
      const key = `${item.entity_type}:${item.start}:${item.end}`;
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    })
    .sort((a, b) => a.start - b.start);
}

function parseJsonObject(text) {
  const raw = String(text || "").trim();
  if (!raw) {
    return {};
  }
  try {
    return JSON.parse(raw);
  } catch (error) {
    const match = raw.match(/\{[\s\S]*\}/);
    if (!match) {
      throw error;
    }
    return JSON.parse(match[0]);
  }
}

function normalizeRiskType(value) {
  const riskTypes = new Set([
    "Surveillance",
    "Identification",
    "Aggregation",
    "Phrenology / Physiognomy",
    "Secondary use",
    "Exclusion",
    "Insecurity",
    "Exposure",
    "Distortion",
    "Disclosure",
    "Increased Accessibility",
    "Intrusion",
  ]);

  const normalized = String(value || "").trim();
  if (riskTypes.has(normalized)) {
    return normalized;
  }
  return "Disclosure";
}

function normalizeOpenRouterModel(value) {
  const model = String(value || "").trim();
  return model || DEFAULT_OPENROUTER_MODEL;
}

function semanticMatchFallback(fact, sensitive) {
  const sentence = String(fact || "");
  const target = String(sensitive || "");
  if (!sentence || !target) {
    return target;
  }

  if (sentence.toLowerCase().includes(target.toLowerCase())) {
    return target;
  }

  const tokens = target
    .split(/\s+/)
    .map((token) => token.trim())
    .filter(Boolean);

  for (const token of tokens) {
    if (token.length >= 3 && sentence.toLowerCase().includes(token.toLowerCase())) {
      return token;
    }
  }

  return target;
}

async function callOllamaJson(config, prompt, temperature = 0.4, extraOptions = {}) {
  const ollamaBaseUrl = normalizeBaseUrl(config?.ollamaBaseUrl, DEFAULT_OLLAMA_BASE_URL);
  const ollamaModel = String(config?.ollamaModel || "").trim() || DEFAULT_OLLAMA_MODEL;

  const response = await fetch(`${ollamaBaseUrl}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: ollamaModel,
      stream: false,
      format: "json",
      options: { temperature, ...extraOptions },
      messages: [
        {
          role: "system",
          content: "Return strict JSON only. No markdown.",
        },
        {
          role: "user",
          content: prompt,
        },
      ],
    }),
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Ollama request failed (${response.status}): ${body}`);
  }

  const data = await response.json();
  return parseJsonObject(data?.message?.content || "{}");
}

function getPolicyText(policy) {
  const key = String(policy || "").trim().toLowerCase();
  return POLICY_TEXTS[key] || POLICY_TEXTS.gpt;
}

async function runLocalSensitiveAnalysis(config, sensitive, policy) {
  const normalizedSensitive = String(sensitive || "").trim();
  if (!normalizedSensitive) {
    throw new Error("Invalid request: sensitive is required");
  }

  const policyText = getPolicyText(policy);
  const prompt = [
    "You are a privacy analyst for LLM apps.",
    "Sensitive information:",
    normalizedSensitive,
    "Policy summary:",
    policyText,
    "Return JSON with this exact shape:",
    '{"facts":[{"fact":"...","accessor":"...","reason":"..."}],"risks":[{"risk":"...","risk_type":"...","explanation":"..."}]}',
    "Rules:",
    "- facts: 1 to 4 items",
    "- risks: 1 to 4 items",
    "- use simple wording",
    "- risk_type must be one of: Surveillance, Identification, Aggregation, Phrenology / Physiognomy, Secondary use, Exclusion, Insecurity, Exposure, Distortion, Disclosure, Increased Accessibility, Intrusion",
  ].join("\n");

  const parsed = await callOllamaJson(config, prompt, 0.5);

  const facts = Array.isArray(parsed?.facts) ? parsed.facts : [];
  const risks = Array.isArray(parsed?.risks) ? parsed.risks : [];

  return {
    facts: facts
      .map((item) => ({
        fact: String(item?.fact || "").trim(),
        accessor: String(item?.accessor || "Unknown").trim() || "Unknown",
        reason: String(item?.reason || "Not specified").trim() || "Not specified",
      }))
      .filter((item) => item.fact)
      .map((item) => ({ ...item, fact_match: semanticMatchFallback(item.fact, normalizedSensitive) })),
    risks: risks
      .map((item) => ({
        risk: String(item?.risk || "").trim(),
        risk_type: normalizeRiskType(item?.risk_type),
        explanation: String(item?.explanation || "Not specified").trim() || "Not specified",
      }))
      .filter((item) => item.risk),
  };
}

async function callOpenRouterJson(config, prompt, temperature = 0.2) {
  const apiKey = String(config?.openrouterApiKey || "").trim();
  if (!apiKey) {
    throw new Error("Missing OpenRouter API key. Set it in extension options.");
  }

  const model = normalizeOpenRouterModel(config?.openrouterModel);
  const response = await fetch(OPENROUTER_BASE_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
      "HTTP-Referer": "https://clear-extension.local",
      "X-Title": "CLEAR Extension",
    },
    body: JSON.stringify({
      model,
      temperature,
      response_format: { type: "json_object" },
      messages: [
        {
          role: "system",
          content: "Return strict JSON only. No markdown.",
        },
        {
          role: "user",
          content: prompt,
        },
      ],
    }),
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`OpenRouter request failed (${response.status}): ${body}`);
  }

  const data = await response.json();
  const content = data?.choices?.[0]?.message?.content || "{}";
  return parseJsonObject(content);
}

async function runCloudSensitiveAnalysis(config, sensitive, policy) {
  const normalizedSensitive = String(sensitive || "").trim();
  if (!normalizedSensitive) {
    throw new Error("Invalid request: sensitive is required");
  }

  const policyText = getPolicyText(policy);
  const prompt = [
    "You are a privacy analyst for LLM apps.",
    "The input sensitive value is a PII LABEL, not raw personal data.",
    `PII label: ${normalizedSensitive}`,
    "Policy summary:",
    policyText,
    "Return JSON with this exact shape:",
    '{"facts":[{"fact":"...","accessor":"...","reason":"..."}],"risks":[{"risk":"...","risk_type":"...","explanation":"..."}]}',
    "Rules:",
    "- facts: 1 to 4 items",
    "- risks: 1 to 4 items",
    "- Keep language simple and concrete",
    "- risk_type must be one of: Surveillance, Identification, Aggregation, Phrenology / Physiognomy, Secondary use, Exclusion, Insecurity, Exposure, Distortion, Disclosure, Increased Accessibility, Intrusion",
  ].join("\n");

  const parsed = await callOpenRouterJson(config, prompt, 0.2);
  const facts = Array.isArray(parsed?.facts) ? parsed.facts : [];
  const risks = Array.isArray(parsed?.risks) ? parsed.risks : [];

  return {
    facts: facts
      .map((item) => ({
        fact: String(item?.fact || "").trim(),
        accessor: String(item?.accessor || "Unknown").trim() || "Unknown",
        reason: String(item?.reason || "Not specified").trim() || "Not specified",
      }))
      .filter((item) => item.fact)
      .map((item) => ({ ...item, fact_match: semanticMatchFallback(item.fact, normalizedSensitive) })),
    risks: risks
      .map((item) => ({
        risk: String(item?.risk || "").trim(),
        risk_type: normalizeRiskType(item?.risk_type),
        explanation: String(item?.explanation || "Not specified").trim() || "Not specified",
      }))
      .filter((item) => item.risk),
  };
}

async function runLocalSensitiveDetection(config, context) {
  const text = String(context || "");
  if (!text.trim()) {
    return [];
  }

  if (detectionCache.has(text)) {
    return detectionCache.get(text);
  }

  const prompt = [
    "Extract sensitive data spans from the text.",
    "Return strict JSON only with this exact shape:",
    '{"sensitive_info":[{"text":"...","entity_type":"...","score":0.0,"start":0,"end":0}]}',
    "Rules:",
    "- Return ALL sensitive spans you can find in the text, not just one.",
    "- If there are multiple different PII items, include each item separately.",
    "- If the same sensitive text appears multiple times, include each occurrence (or provide start/end for each occurrence).",
    "- Include only explicit spans that appear verbatim in the input text.",
    `- entity_type must be one of: ${SUPPORTED_PII_TYPES.join(", ")}.`,
    "- For financial items like card/account/salary use FINANCIAL_INFORMATION.",
    "- For SSN/passport/driver-license/tax IDs use ID.",
    "- For IP/username/url/password/key use ONLINE_IDENTITY.",
    "- For date/time/duration use TIME.",
    "- score is 0..1 confidence.",
    "- start and end are optional zero-based indices in input text.",
    "- If none, return {\"sensitive_info\":[]}.",
    "Input text:",
    text,
  ].join("\n");

  const parsed = await callOllamaJson(config, prompt, 0.0, { num_predict: 256, num_ctx: 1024 });
  if (!Array.isArray(parsed?.sensitive_info)) {
    throw new Error("Local LLM detection returned invalid JSON shape: missing sensitive_info array");
  }

  if (parsed.sensitive_info.length === 0) {
    return [];
  }

  const llmMapped = mapLlmEntitiesToSpans(text, parsed.sensitive_info);
  if (llmMapped.length === 0) {
    throw new Error("Local LLM detection returned spans that do not map to input text");
  }
  detectionCache.set(text, llmMapped);
  if (detectionCache.size > 50) {
    const firstKey = detectionCache.keys().next().value;
    detectionCache.delete(firstKey);
  }
  return llmMapped;
}

function shouldEnableFirebaseLogging(config) {
  return Boolean(config?.enableFirebaseLogging && config?.firebaseWebApiKey && config?.firebaseProjectId);
}

async function createAnonymousSession(apiKey) {
  const response = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=${encodeURIComponent(apiKey)}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ returnSecureToken: true }),
    },
  );
  if (!response.ok) {
    throw new Error(`Anonymous sign-in failed: ${response.status}`);
  }
  const data = await response.json();
  const expiresAtEpochSec = Math.floor(Date.now() / 1000) + Number(data.expiresIn || 3600);
  return {
    idToken: data.idToken,
    refreshToken: data.refreshToken,
    uid: data.localId,
    expiresAtEpochSec,
  };
}

async function refreshSession(apiKey, refreshToken, uid) {
  const response = await fetch(
    `https://securetoken.googleapis.com/v1/token?key=${encodeURIComponent(apiKey)}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
      }),
    },
  );
  if (!response.ok) {
    throw new Error(`Token refresh failed: ${response.status}`);
  }
  const data = await response.json();
  const expiresAtEpochSec = Math.floor(Date.now() / 1000) + Number(data.expires_in || 3600);
  return {
    idToken: data.id_token,
    refreshToken: data.refresh_token,
    uid: data.user_id || uid,
    expiresAtEpochSec,
  };
}

async function getOrCreateAuthState(config) {
  if (!shouldEnableFirebaseLogging(config)) {
    return null;
  }

  const now = Math.floor(Date.now() / 1000);
  const authState = (await getStored(AUTH_KEY)) || null;
  if (
    authState?.idToken &&
    authState?.expiresAtEpochSec &&
    authState.expiresAtEpochSec - AUTH_REFRESH_GRACE_SECONDS > now
  ) {
    return authState;
  }

  if (authState?.refreshToken) {
    try {
      const refreshed = await refreshSession(
        config.firebaseWebApiKey,
        authState.refreshToken,
        authState.uid,
      );
      await setStored(AUTH_KEY, refreshed);
      return refreshed;
    } catch (error) {
      console.warn("Token refresh failed, recreating anonymous session", error);
    }
  }

  const created = await createAnonymousSession(config.firebaseWebApiKey);
  await setStored(AUTH_KEY, created);
  return created;
}

function toFirestoreValue(value) {
  if (value === null || value === undefined) {
    return { nullValue: null };
  }

  if (Array.isArray(value)) {
    return { arrayValue: { values: value.map((item) => toFirestoreValue(item)) } };
  }

  switch (typeof value) {
    case "string":
      return { stringValue: value };
    case "number":
      if (Number.isInteger(value)) {
        return { integerValue: String(value) };
      }
      return { doubleValue: value };
    case "boolean":
      return { booleanValue: value };
    case "object": {
      const fields = {};
      Object.entries(value).forEach(([key, val]) => {
        fields[key] = toFirestoreValue(val);
      });
      return { mapValue: { fields } };
    }
    default:
      return { stringValue: String(value) };
  }
}

function toFirestoreDocument(data) {
  const fields = {};
  Object.entries(data).forEach(([key, value]) => {
    fields[key] = toFirestoreValue(value);
  });
  return { fields };
}

async function writeFirestoreEvent(config, subcollection, data) {
  if (!shouldEnableFirebaseLogging(config)) {
    return;
  }

  const authState = await getOrCreateAuthState(config);
  if (!authState?.idToken || !authState?.uid) {
    return;
  }

  const projectId = String(config.firebaseProjectId || "").trim();
  const uid = String(authState.uid || "").trim();
  if (!projectId || !uid) {
    return;
  }

  const endpoint = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
    projectId,
  )}/databases/(default)/documents/users/${encodeURIComponent(uid)}/${encodeURIComponent(
    subcollection,
  )}`;

  await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${authState.idToken}`,
    },
    body: JSON.stringify(toFirestoreDocument(data)),
  });
}

async function handleGetContext(config, payload) {
  const context = String(payload?.context || "");
  const sensitiveInfo = await runLocalSensitiveDetection(config, context);

  await writeFirestoreEvent(config, "detections", {
    createdAtUnixMs: Date.now(),
    contextLength: context.length,
    resultCount: sensitiveInfo.length,
    entityTypes: [...new Set(sensitiveInfo.map((item) => item.entity_type))],
    mode: "local-ollama",
  });

  return {
    message: "Context received",
    sensitive_info: sensitiveInfo,
  };
}

async function handleCheckSensitive(config, payload) {
  const sensitive = String(payload?.sensitive || "").trim();
  const policy = String(payload?.policy || "gpt").trim().toLowerCase();

  const result = await runCloudSensitiveAnalysis(config, sensitive, policy);

  await writeFirestoreEvent(config, "analyses", {
    createdAtUnixMs: Date.now(),
    policy,
    sensitive,
    model: normalizeOpenRouterModel(config?.openrouterModel),
    factsCount: result.facts.length,
    risksCount: result.risks.length,
    mode: "local-ollama",
  });

  return result;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type !== "clear:invoke") {
    return false;
  }

  getSyncStored(CONFIG_KEY)
    .then(async (config = {}) => {
      if (message.endpoint === "getContext") {
        return handleGetContext(config, message.payload || {});
      }
      if (message.endpoint === "checkSensitive") {
        return handleCheckSensitive(config, message.payload || {});
      }
      throw new Error(`Unsupported endpoint: ${message.endpoint}`);
    })
    .then((data) => sendResponse({ ok: true, data }))
    .catch((error) => sendResponse({ ok: false, error: error.message }));

  return true;
});
