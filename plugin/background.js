importScripts("vendor/pii-paladin-lite.browser.js");

const CONFIG_KEY = "clearConfig";
const AUTH_KEY = "clearAuth";
const PARTICIPANT_ID_KEY = "clearParticipantId";
const AUTH_REFRESH_GRACE_SECONDS = 60;

const DEFAULT_OLLAMA_BASE_URL = "http://127.0.0.1:11434";
const DEFAULT_OLLAMA_MODEL = "qwen2.5:1.5b-instruct";
const DEFAULT_OPENROUTER_MODEL = "google/gemini-2.5-flash-lite";
const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1/chat/completions";
const HARDCODED_FIREBASE_WEB_API_KEY = "AIzaSyDQkUfcdD3J-Qv--VyszhE6UhDnsCSCUts";
const HARDCODED_FIREBASE_PROJECT_ID = "clearv2-19ad1";
const detectionCache = new Map();
const SUPPORTED_PII_TYPES = [
  "ADDRESS",
  "EMAIL",
  "PHONE_NUMBER",
  "ID",
  "ONLINE_IDENTITY",
  "AFFILIATION",
  "HEALTH_INFORMATION",
  "FINANCIAL_INFORMATION",
  "EDUCATIONAL_RECORD",
];
const DISABLED_PII_TYPES = new Set(["GEO_LOCATION", "DEMOGRAPHIC_ATTRIBUTE", "TIME", "ONLINE_IDENTITY"]);

// Derived from @cdssnc/sanitize-pii default patterns (v2.1.1).
const SANITIZE_PII_DEFAULT_PATTERNS = [
  { name: "address_en", regex: /\b[\d-]+[\s-]+[A-Z-]+[\s-]+(?:street|st|avenue|ave|road|rd|boulevard|blvd|drive|dr|lane|ln|court|ct|place|pl|way|crescent|cres|circle|cir|parkway|pkwy|terrace|ter|square|sq|trail|trl|close|cl|grove|grv|heights|hts|hill|park|gardens|gdns|manor|mnr|estates|est|valley|vly|view|vw|point|pt|ridge|rdg|bay|cove|cv|mews|row|common|green|grn|landing|lndg|crossing|xing|glen|gln|meadow|mdw|pass|run|bend|curve|curv|fork|frk|gap|hollow|holw|knoll|knl|lock|lck|mill|ml|orchard|orch|path|pth|pine|pne|pond|shoal|shl|shore|shr|spring|spg|summit|smt|trace|trce|track|trak|turnpike|tpke|walk|wlk|woods|wds|private|prv)\b/gi },
  { name: "address_fr", regex: /\b[\d-]+[\s-]+(?:rue|rte|avenue|av|boulevard|bd|chemin|ch|route|allée|all|place|pl|voie|v|carré|carre|impasse|imp|quai|qai|passage|pass)\.?[\s-]+(?:des|de\sla|du|d')?[\s-]?[A-ZÀÂÄÇÉÈÊËÎÏÔÖÙÛÜŸ-]+\b/gi },
  { name: "api_key_gc_notify", regex: /\bgcntfy-[A-Z0-9-_]+-[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}\b/gi },
  { name: "bank_account_canada", regex: /\b\d{5}[-_.\s]{1}\d{3}[-_.\s]{1}\d{7,12}\b/g },
  { name: "credit_card", regex: /\b(?:\d{4}[-_.\s]?){3}\d{3,4}\b/g },
  { name: "drivers_license_alberta", regex: /\b\d{6}[-_.\s]{1}\d{3}\b/gi },
  { name: "drivers_license_manitoba", regex: /\b(?:[A-Z]{2}[-_.\s]{1}){3}[A-Z]{1}\d{3}[A-Z]{2}\b/gi },
  { name: "drivers_license_newfoundland", regex: /\b[A-Z]{1}\d{9}\b/gi },
  { name: "drivers_license_nova_scotia", regex: /\b[A-Z\s]{1,5}[-_.]?\d{9}\b/gi },
  { name: "drivers_license_ontario", regex: /\b[A-Z]\d{4}[-_.\s]?\d{5}[-_.\s]?\d{5}\b/gi },
  { name: "drivers_license_quebec", regex: /\b[A-Z]\d{4}[-_.\s]?\d{6}[-_.\s]?\d{2}\b/gi },
  { name: "health_card_alberta", regex: /\b\d{5}[-_.\s]{1}\d{4}\b/gi },
  { name: "health_card_newfoundland", regex: /\b(?:\d{3}[-_.\s]{1}){3}\d{3}\b/gi },
  { name: "health_card_nova_scotia", regex: /\b\d{4}[-_.\s]{1}\d{3}[-_.\s]{1}\d{3}\b/gi },
  { name: "health_card_nwt", regex: /\b[A-Z]\d{7}\b/gi },
  { name: "health_card_ontario", regex: /\b\d{4}[-_.\s]?\d{3}[-_.\s]?\d{3}[-_.\s]?[A-Z]{1,2}\b/g },
  { name: "health_card_quebec", regex: /\b[A-Z]{4}[-_.\s]?\d{4}[-_.\s]?\d{4}\b/g },
  { name: "ip_address", regex: /\b(?:\d{1,3}\.){3}\d{1,3}\b/g },
  { name: "passport_canada", regex: /\b([A-Z]{2}[-_.\s]?\d{6})\b/g },
  { name: "phone_number", regex: /(?<![\w-])(?:\+?1[-_.\s]?)?\(?([0-9]{3})\)?[-_.\s]?([0-9]{3})[-_.\s]?([0-9]{4})\b/g },
  { name: "phone_number_international", regex: /(?<![\w-])\+\d[\d ]{9,13}\d\b/g },
  { name: "po_box", regex: /\bP[-_.\s]*O[-_.\s]*BOX[-_.\s]*\d+\b/gi },
  { name: "postal_code", regex: /\b[A-Z]\d[A-Z][-_.\s]?\d[A-Z]\d\b/gi },
  { name: "sin", regex: /\b(:?\d{3}[-_.\s]?){3}\b/g },
  { name: "pri", regex: /\b\d{2,3}[-_.\s]?\d{3}[-_.\s]?\d{3}\b/g },
];

const SANITIZE_PATTERN_TYPE_MAP = {
  address_en: "ADDRESS",
  address_fr: "ADDRESS",
  po_box: "ADDRESS",
  postal_code: "ADDRESS",
  phone_number: "PHONE_NUMBER",
  phone_number_international: "PHONE_NUMBER",
  ip_address: "ONLINE_IDENTITY",
  api_key_gc_notify: "ONLINE_IDENTITY",
  credit_card: "FINANCIAL_INFORMATION",
  bank_account_canada: "FINANCIAL_INFORMATION",
  sin: "ID",
  pri: "ID",
  passport_canada: "ID",
  drivers_license_alberta: "ID",
  drivers_license_manitoba: "ID",
  drivers_license_newfoundland: "ID",
  drivers_license_nova_scotia: "ID",
  drivers_license_ontario: "ID",
  drivers_license_quebec: "ID",
  health_card_alberta: "HEALTH_INFORMATION",
  health_card_newfoundland: "HEALTH_INFORMATION",
  health_card_nova_scotia: "HEALTH_INFORMATION",
  health_card_nwt: "HEALTH_INFORMATION",
  health_card_ontario: "HEALTH_INFORMATION",
  health_card_quebec: "HEALTH_INFORMATION",
};

// Supplemental U.S.-style address detection for conversational prompts.
// These patterns cover multi-word street names, directionals, and unit markers.
const ADDRESS_SUPPLEMENTAL_PATTERNS = [
  /\b\d{1,6}\s+(?:[NSEW]\.?\s+|North\s+|South\s+|East\s+|West\s+|Northeast\s+|Northwest\s+|Southeast\s+|Southwest\s+)?[A-Za-z0-9'’.-]+(?:\s+[A-Za-z0-9'’.-]+){0,5}\s+(?:street|st\.?|avenue|ave\.?|road|rd\.?|boulevard|blvd\.?|drive|dr\.?|lane|ln\.?|court|ct\.?|place|pl\.?|way|parkway|pkwy\.?|circle|cir\.?|terrace|ter\.?|trail|trl\.?|highway|hwy\.?|expressway|expy\.?|plaza|sq\.?|square)\b(?:\s*(?:#|apt\.?|apartment|unit|suite|ste\.?|floor|fl\.?)\s*[A-Za-z0-9-]+)?(?:\s*,\s*[A-Za-z][A-Za-z .'-]{1,40}\s*,\s*(?:AL|AK|AS|AZ|AR|CA|CO|CT|DC|DE|FL|GA|GU|HI|IA|ID|IL|IN|KS|KY|LA|MA|MD|ME|MI|MN|MO|MS|MT|NC|ND|NE|NH|NJ|NM|NV|NY|OH|OK|OR|PA|PR|RI|SC|SD|TN|TX|UT|VA|VI|VT|WA|WI|WV|WY)(?:\s+\d{5}(?:-\d{4})?)?)?/gi,
  /\b\d{1,6}\s+[A-Za-z0-9'’.-]+(?:\s+[A-Za-z0-9'’.-]+){0,5}\s*,\s*[A-Za-z][A-Za-z .'-]{1,40}\s*,\s*(?:AL|AK|AS|AZ|AR|CA|CO|CT|DC|DE|FL|GA|GU|HI|IA|ID|IL|IN|KS|KY|LA|MA|MD|ME|MI|MN|MO|MS|MT|NC|ND|NE|NH|NJ|NM|NV|NY|OH|OK|OR|PA|PR|RI|SC|SD|TN|TX|UT|VA|VI|VT|WA|WI|WV|WY)\s+\d{5}(?:-\d{4})?\b/gi,
];

const PHONE_SUPPLEMENTAL_PATTERNS = [
  /(?<![\w-])(?:\+?1[-_.\s]?)?\(\d{3}\)\s*\d{3}[-_.\s]?\d{4}\b/g,
  /(?<![\w-])(?:\+?1[-_.\s]?)?\d{3}[-_.\s]\d{3}[-_.\s]\d{4}\b/g,
];

// Mirrors pii-paladin-lite v1.0.1 browser patterns so detection behavior stays aligned with the library.
const PII_PALADIN_LITE_PATTERNS = [
  { entity_type: "EMAIL", score: 0.98, regex: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Z|a-z]{2,}\b/g },
  { entity_type: "PHONE_NUMBER", score: 0.92, regex: /(\+?1[-.\s]?)?\(?([0-9]{3})\)?[-.\s]?([0-9]{3})[-.\s]?([0-9]{4})/g },
  { entity_type: "ID", score: 0.95, regex: /\b\d{3}-\d{2}-\d{4}\b|\b\d{9}\b/g },
  { entity_type: "FINANCIAL_INFORMATION", score: 0.96, regex: /\b(?:4[0-9]{12}(?:[0-9]{3})?|5[1-5][0-9]{14}|3[47][0-9]{13}|3[0-9]{13}|6(?:011|5[0-9]{2})[0-9]{12})\b|\b\d{4}[-\s]?\d{4}[-\s]?\d{4}[-\s]?\d{4}\b/g },
  { entity_type: "ONLINE_IDENTITY", score: 0.9, regex: /\b(?:[0-9]{1,3}\.){3}[0-9]{1,3}\b/g },
  { entity_type: "ONLINE_IDENTITY", score: 0.9, regex: /\bhttps?:\/\/[^\s]+/g },
  { entity_type: "ONLINE_IDENTITY", score: 0.88, regex: /\b([0-9A-Fa-f]{2}[:-]){5}([0-9A-Fa-f]{2})\b/g },
  { entity_type: "ID", score: 0.84, regex: /\b[A-Z]{1,2}[0-9]{6,8}\b/g },
  { entity_type: "ID", score: 0.84, regex: /\b[A-Z]{1,2}[0-9]{6,9}\b/g },
  { entity_type: "FINANCIAL_INFORMATION", score: 0.8, regex: /\b\d{8,17}\b/g },
  { entity_type: "ID", score: 0.82, regex: /\b(0[1-9]|1[0-2])[\/\-](0[1-9]|[12]\d|3[01])[\/\-](19|20)\d{2}\b|\b(19|20)\d{2}[\/\-](0[1-9]|1[0-2])[\/\-](0[1-9]|[12]\d|3[01])\b/g },
  { entity_type: "ADDRESS", score: 0.9, regex: /\b\d+\s+[A-Za-z\s]+(?:Street|St|Avenue|Ave|Road|Rd|Boulevard|Blvd|Drive|Dr|Lane|Ln|Way|Court|Ct|Place|Pl|Circle|Cir)\b(?:\s*,\s*[A-Za-z][A-Za-z .'-]{1,40}\s*,\s*(?:AL|AK|AS|AZ|AR|CA|CO|CT|DC|DE|FL|GA|GU|HI|IA|ID|IL|IN|KS|KY|LA|MA|MD|ME|MI|MN|MO|MS|MT|NC|ND|NE|NH|NJ|NM|NV|NY|OH|OK|OR|PA|PR|RI|SC|SD|TN|TX|UT|VA|VI|VT|WA|WI|WV|WY)(?:\s+\d{5}(?:-\d{4})?)?)?/gi },
  { entity_type: "ADDRESS", score: 0.72, regex: /\b\d{5}(?:-\d{4})?\b/g },
  { entity_type: "ID", score: 0.72, regex: /\b(?:Mr\.|Mrs\.|Ms\.|Dr\.|Prof\.)\s+[A-Z][a-z]+\s+[A-Z][a-z]+\b/g },
  { entity_type: "AFFILIATION", score: 0.7, regex: /\b[A-Z][a-z]+(?:\s+[A-Z][a-z]+)*\s+(?:Inc|Corp|LLC|Ltd|Company|Co|Corporation|Limited)\b/g },
];

const POLICY_TEXTS = {
  gpt: `OpenAI collects account information, user content, communication data, social information, and technical data (log data, usage data, device data, cookies, analytics) when users use ChatGPT services.
OpenAI states personal information may be used to provide, administer, maintain, analyze, improve, and develop services, prevent fraud and misuse, and comply with legal obligations.
OpenAI states user content may be used to improve services, including model training unless users opt out.
OpenAI states personal information may be disclosed to vendors and service providers (including hosting, cloud services, analytics, IT providers), affiliates, counterparties in business transfers, law enforcement and government authorities when legally required, and enterprise/business account administrators in organizational contexts.`,
  gemini: `Google states Gmail/Gemini may process conversations, usage information, location data, and feedback to provide and improve features.
Google states some Gemini conversations may be reviewed by human reviewers to improve quality and model behavior, and reviewed data may be retained separately for a period of time.
Google states data can be used to improve Google products and machine-learning systems, and relevant data may be shared with service providers or law enforcement when required.
Google states account settings can affect retention windows and data controls, while some operational retention may still occur for service and security purposes.`,
};

const POLICY_ACTORS = {
  gpt: [
    "OpenAI",
    "OpenAI affiliates",
    "Vendors and service providers",
    "Cloud/hosting providers",
    "Web analytics providers",
    "Government authorities / law enforcement",
    "Business transfer counterparties",
    "Enterprise or business account administrators",
  ],
  gemini: [
    "Google",
    "Google human reviewers",
    "Google service providers",
    "Other Google services (for integrated features)",
    "Government authorities / law enforcement",
    "Workspace organization administrators",
  ],
};

const KNOWLEDGE_CONTEXT = [
  "Surveillance risk: service providers can observe behavior patterns and metadata to profile users.",
  "Disclosure risk: model training or human review workflows can expose sensitive data to more parties.",
  "Secondary use risk: data provided for one task can be reused for product improvement or model tuning.",
  "Insecurity risk: centralized storage and transfers increase breach impact if controls fail.",
  "Aggregation risk: combining multiple signals (content, usage, location) can reconstruct user identity and habits.",
  "Exclusion risk: dark patterns or complex controls can reduce users' ability to exercise privacy choices.",
];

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
  if (DISABLED_PII_TYPES.has(mapped)) {
    return "ID";
  }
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

function summarizeDetectionHits(list) {
  return (Array.isArray(list) ? list : []).map((item) => ({
    entity_type: normalizeEntityType(item?.entity_type),
    text: String(item?.text || ""),
    start: Number.isFinite(item?.start) ? item.start : null,
    end: Number.isFinite(item?.end) ? item.end : null,
    score: normalizeScore(item?.score, 0),
  }));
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

function safeParseJson(value) {
  const raw = String(value || "").trim();
  if (!raw) {
    return null;
  }
  try {
    return JSON.parse(raw);
  } catch (error) {
    const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
    if (fenced && fenced[1]) {
      try {
        return JSON.parse(fenced[1]);
      } catch (innerError) {
        return null;
      }
    }
    const objOrArray = raw.match(/(\{[\s\S]*\}|\[[\s\S]*\])/);
    if (objOrArray && objOrArray[1]) {
      try {
        return JSON.parse(objOrArray[1]);
      } catch (innerError) {
        return null;
      }
    }
    return null;
  }
}

function normalizeRawEntity(raw) {
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const text =
    raw.text ??
    raw.value ??
    raw.span ??
    raw.content ??
    raw.match ??
    raw.entity_text ??
    raw.entityValue ??
    "";
  const entityType =
    raw.entity_type ??
    raw.type ??
    raw.label ??
    raw.category ??
    raw.pii_type ??
    raw.entity ??
    raw.entityType ??
    "";
  const score = raw.score ?? raw.confidence ?? raw.probability ?? 0.78;
  const start = raw.start ?? raw.begin ?? raw.offset_start ?? raw.start_index;
  const end = raw.end ?? raw.stop ?? raw.offset_end ?? raw.end_index;

  if (!String(text || "").trim()) {
    return null;
  }

  return { text, entity_type: entityType, score, start, end };
}

function mapLlmEntitiesToSpans(text, entities) {
  const mapped = [];
  const source = String(text || "");
  const list = Array.isArray(entities) ? entities : [];

  for (const rawEntity of list) {
    const entity = normalizeRawEntity(rawEntity);
    if (!entity) {
      continue;
    }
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

function isGenericLabelOnly(entityType, text) {
  const value = String(text || "").trim().toLowerCase();
  if (!value) {
    return true;
  }

  const genericByType = {
    ADDRESS: new Set(["address", "physical address", "home address", "mailing address"]),
    EMAIL: new Set(["email", "email address", "mail"]),
    PHONE_NUMBER: new Set(["phone", "phone number", "contact", "contact number", "telephone", "mobile number"]),
    ID: new Set(["id", "identifier", "id number", "passport number", "ssn", "driver license", "taxpayer identification number"]),
    ONLINE_IDENTITY: new Set(["ip", "ip address", "username", "url", "password", "key", "online identity"]),
    GEO_LOCATION: new Set(["location", "geo location", "city", "country", "region", "place"]),
    AFFILIATION: new Set(["affiliation", "organization", "company", "school", "university", "institution"]),
    DEMOGRAPHIC_ATTRIBUTE: new Set(["demographic", "demographic attribute", "nationality", "ethnicity", "gender", "age", "religion"]),
    TIME: new Set(["time", "date", "duration"]),
    HEALTH_INFORMATION: new Set(["health", "health information", "medical information", "medical record"]),
    FINANCIAL_INFORMATION: new Set(["financial information", "financial", "bank account", "credit card", "salary"]),
    EDUCATIONAL_RECORD: new Set(["educational record", "education", "academic record", "transcript", "degree", "certification"]),
  };

  const type = normalizeEntityType(entityType);
  const generic = genericByType[type];
  if (!generic) {
    return false;
  }
  return generic.has(value);
}

function filterOutGenericLabelHits(mappedHits) {
  const list = Array.isArray(mappedHits) ? mappedHits : [];
  return list.filter((item) => !isGenericLabelOnly(item.entity_type, item.text));
}

function isDisabledEntityType(value) {
  const normalized = String(value || "")
    .trim()
    .toUpperCase()
    .replace(/-/g, "_")
    .replace(/\s+/g, "_");

  const disabledAliases = {
    GEO_LOCATION: "GEO_LOCATION",
    LOCATION: "GEO_LOCATION",
    CITY: "GEO_LOCATION",
    COUNTRY: "GEO_LOCATION",
    DEMOGRAPHIC_ATTRIBUTE: "DEMOGRAPHIC_ATTRIBUTE",
    DEMOGRAPHIC: "DEMOGRAPHIC_ATTRIBUTE",
    NATIONALITY: "DEMOGRAPHIC_ATTRIBUTE",
    ETHNICITY: "DEMOGRAPHIC_ATTRIBUTE",
    RELIGION: "DEMOGRAPHIC_ATTRIBUTE",
    GENDER: "DEMOGRAPHIC_ATTRIBUTE",
    AGE: "DEMOGRAPHIC_ATTRIBUTE",
    TIME: "TIME",
    DATE: "TIME",
  };

  const mapped = disabledAliases[normalized] || normalized;
  return DISABLED_PII_TYPES.has(mapped);
}

function filterOutDisabledEntityTypes(mappedHits) {
  const list = Array.isArray(mappedHits) ? mappedHits : [];
  return list.filter((item) => !isDisabledEntityType(item?.entity_type));
}

function getLineBounds(text, start, end) {
  const source = String(text || "");
  const safeStart = Math.max(0, Number(start) || 0);
  const safeEnd = Math.min(source.length, Number(end) || safeStart);
  const lineStart = Math.max(0, source.lastIndexOf("\n", Math.max(0, safeStart - 1)) + 1);
  const nextBreak = source.indexOf("\n", safeEnd);
  const lineEnd = nextBreak === -1 ? source.length : nextBreak;
  return { lineStart, lineEnd };
}

function getContextWindow(text, start, end, radius = 80) {
  const source = String(text || "");
  const safeStart = Math.max(0, Number(start) || 0);
  const safeEnd = Math.min(source.length, Number(end) || safeStart);
  const windowStart = Math.max(0, safeStart - radius);
  const windowEnd = Math.min(source.length, safeEnd + radius);
  return source.slice(windowStart, windowEnd);
}

function looksLikeFooterOrPromoContext(text, item) {
  const source = String(text || "");
  const lineBounds = getLineBounds(source, item?.start, item?.end);
  const lineText = source.slice(lineBounds.lineStart, lineBounds.lineEnd).toLowerCase();
  const localWindow = getContextWindow(source, item?.start, item?.end, 120).toLowerCase();

  const footerSignals = [
    "unsubscribe",
    "privacy policy",
    "terms of service",
    "view in browser",
    "manage preferences",
    "all rights reserved",
    "copyright",
    "customer support",
    "customer service",
    "contact us",
    "support center",
    "help center",
    "do-not-reply",
    "noreply",
    "no-reply",
  ];

  const promoSignals = [
    "sale",
    "discount",
    "coupon",
    "promo",
    "promotion",
    "shop now",
    "limited time",
    "offer",
    "store",
    "retail",
    "visit our",
    "business hours",
    "open daily",
    "free shipping",
    "order now",
  ];

  const businessSignals = [
    "llc",
    "inc",
    "corp",
    "company",
    "co.",
    "boulevard",
    "suite",
    "floor",
    "plaza",
  ];

  const footerHit = footerSignals.some((signal) => lineText.includes(signal) || localWindow.includes(signal));
  const promoHit = promoSignals.some((signal) => lineText.includes(signal) || localWindow.includes(signal));
  const businessHit = businessSignals.some((signal) => lineText.includes(signal));

  return footerHit || promoHit || businessHit;
}

function looksLikeBusinessContact(text, item) {
  const entityType = normalizeEntityType(item?.entity_type);
  const value = String(item?.text || "").trim().toLowerCase();
  const lineBounds = getLineBounds(text, item?.start, item?.end);
  const lineText = String(text || "").slice(lineBounds.lineStart, lineBounds.lineEnd).toLowerCase();

  if (entityType === "EMAIL") {
    if (
      value.startsWith("support@") ||
      value.startsWith("help@") ||
      value.startsWith("info@") ||
      value.startsWith("sales@") ||
      value.startsWith("contact@") ||
      value.startsWith("noreply@") ||
      value.startsWith("no-reply@")
    ) {
      return true;
    }
  }

  if (entityType === "PHONE_NUMBER" || entityType === "ADDRESS" || entityType === "EMAIL") {
    return (
      lineText.includes("contact us") ||
      lineText.includes("customer support") ||
      lineText.includes("customer service") ||
      lineText.includes("store") ||
      lineText.includes("shop") ||
      lineText.includes("visit us")
    );
  }

  return false;
}

function filterOutFooterAndPromoHits(text, mappedHits) {
  const source = String(text || "");
  const list = Array.isArray(mappedHits) ? mappedHits : [];
  return list.filter((item) => {
    const entityType = normalizeEntityType(item?.entity_type);
    if (!["ADDRESS", "EMAIL", "PHONE_NUMBER", "AFFILIATION"].includes(entityType)) {
      return true;
    }
    if (looksLikeBusinessContact(source, item)) {
      return false;
    }
    if (looksLikeFooterOrPromoContext(source, item)) {
      return false;
    }
    return true;
  });
}

function extractSensitiveInfoArray(parsed) {
  if (!parsed) {
    return null;
  }

  if (typeof parsed === "string") {
    const parsedString = safeParseJson(parsed);
    if (parsedString) {
      return extractSensitiveInfoArray(parsedString);
    }
    return null;
  }

  if (Array.isArray(parsed)) {
    return parsed.map(normalizeRawEntity).filter(Boolean);
  }

  if (Array.isArray(parsed.sensitive_info)) {
    return parsed.sensitive_info.map(normalizeRawEntity).filter(Boolean);
  }

  const candidateKeys = [
    "entities",
    "pii",
    "pii_items",
    "results",
    "items",
    "spans",
    "detections",
  ];

  for (const key of candidateKeys) {
    if (Array.isArray(parsed[key])) {
      return parsed[key].map(normalizeRawEntity).filter(Boolean);
    }
    if (typeof parsed[key] === "string") {
      const parsedNested = safeParseJson(parsed[key]);
      if (parsedNested) {
        const nestedArray = extractSensitiveInfoArray(parsedNested);
        if (nestedArray) {
          return nestedArray;
        }
      }
    }
  }

  if (parsed.data && typeof parsed.data === "object") {
    const nested = extractSensitiveInfoArray(parsed.data);
    if (nested) {
      return nested;
    }
  }

  if (parsed.output && typeof parsed.output === "object") {
    const nested = extractSensitiveInfoArray(parsed.output);
    if (nested) {
      return nested;
    }
  }

  // Handle map-like structures, e.g. { EMAIL: ["a@b.com"], PHONE_NUMBER: ["123"] }.
  const mapLike = [];
  for (const [key, value] of Object.entries(parsed)) {
    if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === "string" && item.trim()) {
          mapLike.push({ text: item, entity_type: key, score: 0.75 });
        } else if (item && typeof item === "object") {
          mapLike.push({ ...item, entity_type: item.entity_type || key });
        }
      }
    } else if (typeof value === "string" && value.trim() && key !== "message") {
      mapLike.push({ text: value, entity_type: key, score: 0.7 });
    }
  }
  if (mapLike.length > 0) {
    return mapLike.map(normalizeRawEntity).filter(Boolean);
  }

  return null;
}

function assertStrictDetectionShape(parsed) {
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.sensitive_info)) {
    throw new Error("Local LLM detection format error: expected { sensitive_info: [...] }");
  }
  for (const item of parsed.sensitive_info) {
    if (!item || typeof item !== "object") {
      throw new Error("Local LLM detection format error: each sensitive_info item must be an object");
    }
    if (!String(item.text || "").trim()) {
      throw new Error("Local LLM detection format error: each item must include non-empty text");
    }
    if (!String(item.entity_type || "").trim()) {
      throw new Error("Local LLM detection format error: each item must include entity_type");
    }
    if (!Number.isFinite(Number(item.score))) {
      throw new Error("Local LLM detection format error: each item must include numeric score");
    }
  }
}

function hasStrictDetectionShape(parsed) {
  return Boolean(parsed && typeof parsed === "object" && Array.isArray(parsed.sensitive_info));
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

function normalizeOllamaModel(value) {
  const model = String(value || "").trim();
  return model || DEFAULT_OLLAMA_MODEL;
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
  const { format, model, ...restOptions } = extraOptions;
  const ollamaModel = normalizeOllamaModel(model || config?.ollamaModel);

  const response = await fetch(`${ollamaBaseUrl}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: ollamaModel,
      stream: false,
      format: format || "json",
      options: { temperature, ...restOptions },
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

function getPolicyActors(policy) {
  const key = String(policy || "").trim().toLowerCase();
  return POLICY_ACTORS[key] || POLICY_ACTORS.gpt;
}

function countRegexMatches(text, regex) {
  const source = String(text || "");
  const flags = regex.flags.includes("g") ? regex.flags : `${regex.flags}g`;
  const globalRegex = new RegExp(regex.source, flags);
  const matches = source.match(globalRegex);
  return matches ? matches.length : 0;
}

function countPolicyMatchesByType(policyText, sensitiveType) {
  const type = normalizeEntityType(sensitiveType);
  const text = String(policyText || "");
  if (!text) {
    return 0;
  }

  const patternsByType = {
    ADDRESS: [/\baddress(es)?\b/gi, /\blocation\b/gi, /\bhome address\b/gi],
    EMAIL: [/\bemail(s)?\b/gi, /\bemail address(es)?\b/gi],
    PHONE_NUMBER: [/\bphone\b/gi, /\bphone number(s)?\b/gi, /\bcontact number(s)?\b/gi],
    ID: [/\bidentifier(s)?\b/gi, /\bid number(s)?\b/gi, /\bpassport\b/gi, /\bdriver'?s license\b/gi, /\bssn\b/gi, /\btaxpayer\b/gi],
    ONLINE_IDENTITY: [/\bip address(es)?\b/gi, /\busername(s)?\b/gi, /\burl(s)?\b/gi, /\bpassword(s)?\b/gi, /\bkey(s)?\b/gi],
    GEO_LOCATION: [/\blocation(s)?\b/gi, /\bcity\b/gi, /\bcountry\b/gi, /\bregion\b/gi, /\bgeograph(y|ic)\b/gi],
    AFFILIATION: [/\borganization(s)?\b/gi, /\bcompany|companies\b/gi, /\bschool(s)?\b/gi, /\buniversit(y|ies)\b/gi, /\binstitution(s)?\b/gi],
    DEMOGRAPHIC_ATTRIBUTE: [/\bnationality\b/gi, /\bethnicity\b/gi, /\breligion\b/gi, /\bgender\b/gi, /\bage\b/gi, /\bsexual orientation\b/gi],
    TIME: [/\bdate(s)?\b/gi, /\btime\b/gi, /\bduration\b/gi, /\bretention\b/gi],
    HEALTH_INFORMATION: [/\bhealth\b/gi, /\bmedical\b/gi, /\btreatment\b/gi, /\binsurance\b/gi, /\bcondition(s)?\b/gi],
    FINANCIAL_INFORMATION: [/\bfinancial\b/gi, /\bbank account(s)?\b/gi, /\bcredit card(s)?\b/gi, /\bsalary\b/gi, /\binvestment(s)?\b/gi, /\bpayment\b/gi],
    EDUCATIONAL_RECORD: [/\beducation(al)?\b/gi, /\bacademic\b/gi, /\btranscript(s)?\b/gi, /\bdegree(s)?\b/gi, /\bcertification(s)?\b/gi],
  };

  const patterns = patternsByType[type] || [];
  const total = patterns.reduce((sum, regex) => sum + countRegexMatches(text, regex), 0);
  return total;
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
  const policyActors = getPolicyActors(policy);
  const prompt = [
    "You are a privacy analyst for LLM apps. Be evidence-grounded and specific.",
    "The input sensitive value is a PII LABEL, not raw personal data. Do not invent user-specific details.",
    `PII label: ${normalizedSensitive}`,
    "Policy text:",
    policyText,
    `Known policy actors you can choose from: ${policyActors.join(", ")}.`,
    "Privacy risk knowledge to ground your reasoning:",
    KNOWLEDGE_CONTEXT.map((line, index) => `${index + 1}. ${line}`).join("\n"),
    "Return JSON with this exact shape:",
    '{"facts":[{"fact":"...","accessor":"...","reason":"..."}],"risks":[{"risk":"...","risk_type":"...","explanation":"..."}]}',
    "Rules:",
    "- facts: 2 to 4 items",
    "- risks: 2 to 4 items",
    "- Each fact MUST be a direct policy statement paraphrase tied to the PII label.",
    "- accessor must be specific (pick from known policy actors when applicable). Avoid generic terms like 'service provider' alone.",
    "- reason must explain why that accessor gets the data in policy context.",
    "- Each risk MUST connect to at least one fact and one knowledge item above.",
    "- In explanation, explicitly include: 'Policy basis: ...' and 'Knowledge basis: ...'.",
    "- Avoid generic advice; focus on concrete user consequence.",
    "- risk_type must be one of: Surveillance, Identification, Aggregation, Phrenology / Physiognomy, Secondary use, Exclusion, Insecurity, Exposure, Distortion, Disclosure, Increased Accessibility, Intrusion",
  ].join("\n");

  const parsed = await callOpenRouterJson(config, prompt, 0.1);
  const facts = Array.isArray(parsed?.facts) ? parsed.facts : [];
  const risks = Array.isArray(parsed?.risks) ? parsed.risks : [];
  const policyMatchCount = countPolicyMatchesByType(policyText, normalizedSensitive);

  return {
    policy_match_count: policyMatchCount,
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

  const patterns = [
    ...PII_PALADIN_LITE_PATTERNS,
    ...PHONE_SUPPLEMENTAL_PATTERNS.map((regex) => ({ entity_type: "PHONE_NUMBER", score: 0.94, regex })),
    ...ADDRESS_SUPPLEMENTAL_PATTERNS.map((regex) => ({ entity_type: "ADDRESS", score: 0.94, regex })),
    { entity_type: "HEALTH_INFORMATION", score: 0.75, regex: /\b(diabetes|hypertension|asthma|cancer|allergy|medical record|insurance)\b/gi },
    { entity_type: "EDUCATIONAL_RECORD", score: 0.75, regex: /\b(transcript|gpa|degree|diploma|certification|academic record)\b/gi },
    { entity_type: "AFFILIATION", score: 0.72, regex: /\b(university|college|company|inc\.?|llc|hospital|school|organization)\b/gi },
  ];

  if (globalThis.PiiPaladinLite?.stripPII) {
    try {
      globalThis.PiiPaladinLite.stripPII(text);
    } catch (error) {
      console.warn("pii-paladin-lite runtime check failed:", error);
    }
  }

  const hits = [];
  for (const pattern of patterns) {
    const flags = pattern.regex.flags.includes("g") ? pattern.regex.flags : `${pattern.regex.flags}g`;
    const regex = new RegExp(pattern.regex.source, flags);
    let match;
    while ((match = regex.exec(text)) !== null) {
      const matchedText =
        pattern.entity_type === "GEO_LOCATION" && match[2] ? String(match[2]) : String(match[0]);
      const startIndex = pattern.entity_type === "GEO_LOCATION" && match[2]
        ? match.index + String(match[0]).indexOf(match[2])
        : match.index;
      const endIndex = startIndex + matchedText.length;
      if (!matchedText.trim()) {
        continue;
      }
      hits.push({
        entity_type: pattern.entity_type,
        start: startIndex,
        end: endIndex,
        score: pattern.score,
        text: text.slice(startIndex, endIndex),
      });
    }
  }

  const deduped = [];
  const seen = new Set();
  for (const hit of hits.sort((a, b) => a.start - b.start || b.end - a.end)) {
    const key = `${hit.entity_type}:${hit.start}:${hit.end}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    deduped.push(hit);
  }

  const filtered = filterOutFooterAndPromoHits(
    text,
    filterOutDisabledEntityTypes(filterOutGenericLabelHits(deduped)),
  );
  console.log("[CLEAR][Background] Local detection", {
    raw_hits: summarizeDetectionHits(deduped),
    filtered_hits: summarizeDetectionHits(filtered),
  });
  detectionCache.set(text, filtered);
  if (detectionCache.size > 100) {
    const firstKey = detectionCache.keys().next().value;
    detectionCache.delete(firstKey);
  }
  return filtered;
}

function getFirebaseWebApiKey(config) {
  return HARDCODED_FIREBASE_WEB_API_KEY;
}

function getFirebaseProjectId(config) {
  return HARDCODED_FIREBASE_PROJECT_ID;
}

function shouldEnableFirebaseLogging(config) {
  return Boolean(getFirebaseWebApiKey(config) && getFirebaseProjectId(config));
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
    let firebaseReason = "";
    try {
      const errorBody = await response.json();
      firebaseReason = String(errorBody?.error?.message || "").trim();
    } catch (error) {
      firebaseReason = "";
    }
    const detail = firebaseReason ? ` (${firebaseReason})` : "";
    throw new Error(`Anonymous sign-in failed: ${response.status}${detail}`);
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
    let firebaseReason = "";
    try {
      const errorBody = await response.json();
      firebaseReason = String(errorBody?.error?.message || "").trim();
    } catch (error) {
      firebaseReason = "";
    }
    const detail = firebaseReason ? ` (${firebaseReason})` : "";
    throw new Error(`Token refresh failed: ${response.status}${detail}`);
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
  const firebaseWebApiKey = getFirebaseWebApiKey(config);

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
        firebaseWebApiKey,
        authState.refreshToken,
        authState.uid,
      );
      await setStored(AUTH_KEY, refreshed);
      return refreshed;
    } catch (error) {
      console.warn("Token refresh failed, recreating anonymous session", error);
    }
  }

  const created = await createAnonymousSession(firebaseWebApiKey);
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

async function throwIfFirestoreResponseNotOk(response, action) {
  if (response.ok) {
    return;
  }
  let firestoreReason = "";
  try {
    const errorBody = await response.json();
    firestoreReason = String(errorBody?.error?.message || "").trim();
  } catch (error) {
    firestoreReason = "";
  }
  const detail = firestoreReason ? ` (${firestoreReason})` : "";
  throw new Error(`Firestore ${action} failed: ${response.status}${detail}`);
}

async function ensureFirestoreUserDocument(projectId, authState, userDocId, uid, participantId) {
  const endpoint = new URL(`https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
    projectId,
  )}/databases/(default)/documents/users/${encodeURIComponent(userDocId)}`);
  endpoint.searchParams.append("updateMask.fieldPaths", "firebase_uid");
  endpoint.searchParams.append("updateMask.fieldPaths", "participant_id");
  endpoint.searchParams.append("updateMask.fieldPaths", "last_telemetry_at");

  const response = await fetch(endpoint.toString(), {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${authState.idToken}`,
    },
    body: JSON.stringify(toFirestoreDocument({
      firebase_uid: uid,
      participant_id: participantId,
      last_telemetry_at: new Date().toISOString(),
    })),
  });
  await throwIfFirestoreResponseNotOk(response, "user document upsert");
}

function toIsoTimestamp(value) {
  const timestamp = Number(value);
  if (!Number.isFinite(timestamp) || timestamp <= 0) {
    return null;
  }
  return new Date(timestamp).toISOString();
}

function toCompactUtcTimestamp(value) {
  const iso = toIsoTimestamp(value);
  return iso ? iso.replace(/[-:.]/g, "").toLowerCase() : "unknown-time";
}

function sanitizeFirestoreIdSegment(value, fallback = "unknown") {
  const normalized = String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return normalized || fallback;
}

function normalizeParticipantId(value) {
  const normalized = String(value || "").trim();
  if (normalized.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) {
    return null;
  }
  return normalized;
}

function sumTelemetryEntityCount(entityCountMap) {
  return Object.values(entityCountMap || {}).reduce((sum, count) => sum + (Number(count) || 0), 0);
}

function listTelemetryEntityTypes(...entityCountMaps) {
  const unique = new Set();
  entityCountMaps.forEach((entityCountMap) => {
    Object.entries(entityCountMap || {}).forEach(([entityType, count]) => {
      if ((Number(count) || 0) > 0) {
        unique.add(entityType);
      }
    });
  });
  return [...unique].sort();
}

function normalizeTelemetryDetectedTypes(value) {
  return [...new Set((Array.isArray(value) ? value : [])
    .map((item) => String(item || "").trim())
    .filter(Boolean))]
    .sort();
}

function inferTelemetryRecordType(subcollection, data) {
  if (subcollection === "study_attempts") {
    return "attempt";
  }
  if (subcollection === "study_diaries") {
    return "diary";
  }
  if (data?.diary_type) {
    return "diary";
  }
  return "event";
}

function buildTelemetryRecordKey(subcollection, data, createdAtUnixMs) {
  const recordType = inferTelemetryRecordType(subcollection, data);
  const platform = sanitizeFirestoreIdSegment(data?.platform, "unknown-platform");
  const primaryAction = sanitizeFirestoreIdSegment(
    data?.user_action || data?.event_name || data?.diary_type || data?.trigger_source || recordType,
    recordType,
  );
  const timeKey = toCompactUtcTimestamp(
    data?.decision_at_unix_ms || data?.started_at_unix_ms || createdAtUnixMs,
  );
  const host = sanitizeFirestoreIdSegment(data?.host || data?.pageHost, "unknown-host");
  const attemptSuffix = sanitizeFirestoreIdSegment(String(data?.attempt_id || "").slice(-8), "no-attempt");
  return `${recordType}--${platform}--${primaryAction}--${timeKey}--${host}--${attemptSuffix}`.slice(0, 180);
}

function buildTelemetryRecordLabel(subcollection, data, createdAtUnixMs) {
  const platform = String(data?.platform || "unknown").toUpperCase();
  const recordType = inferTelemetryRecordType(subcollection, data);
  const action = String(data?.user_action || data?.event_name || data?.diary_type || data?.trigger_source || recordType)
    .replace(/_/g, " ")
    .trim();
  const host = String(data?.host || data?.pageHost || "unknown host").trim();
  const iso = toIsoTimestamp(data?.decision_at_unix_ms || data?.started_at_unix_ms || createdAtUnixMs) || "unknown time";
  return `${platform} ${recordType}: ${action} @ ${host} (${iso})`;
}

function buildTelemetryEnvelope(subcollection, data, pageHost, createdAtUnixMs) {
  const preCounts = data?.num_entities_by_type_pre || {};
  const postCounts = data?.num_entities_by_type_post || {};
  const peakCounts = data?.max_num_entities_by_type_observed || {};
  const entityTypesFromCounts = listTelemetryEntityTypes(preCounts, postCounts, peakCounts);
  const entityTypes = entityTypesFromCounts.length > 0
    ? entityTypesFromCounts
    : normalizeTelemetryDetectedTypes(data?.detected_types);
  const recordKey = buildTelemetryRecordKey(subcollection, { ...data, pageHost }, createdAtUnixMs);
  const peakTotal = sumTelemetryEntityCount(peakCounts);
  const host = data?.host || pageHost || null;

  return {
    ...data,
    host,
    created_at: toIsoTimestamp(createdAtUnixMs),
    record_type: inferTelemetryRecordType(subcollection, data),
    record_key: recordKey,
    record_label: buildTelemetryRecordLabel(subcollection, { ...data, pageHost }, createdAtUnixMs),
    detected_types: entityTypes,
    pre_total: sumTelemetryEntityCount(preCounts),
    post_total: sumTelemetryEntityCount(postCounts),
    peak_total: peakTotal,
    distinct_type_count: entityTypes.length,
    final_risk_detected: data?.final_risk_detected ?? (peakTotal > 0),
  };
}

async function writeFirestoreEvent(config, subcollection, data, options = {}) {
  if (!shouldEnableFirebaseLogging(config)) {
    return;
  }

  const authState = await getOrCreateAuthState(config);
  if (!authState?.idToken || !authState?.uid) {
    return;
  }

  const projectId = getFirebaseProjectId(config);
  const uid = String(authState.uid || "").trim();
  if (!projectId || !uid) {
    return;
  }
  const participantIdHint = normalizeParticipantId(data?.participant_id);
  const participantIdRaw = participantIdHint || await getStored(PARTICIPANT_ID_KEY);
  const participantId = normalizeParticipantId(participantIdRaw);
  const userDocId = participantId || uid;
  const payload = {
    ...(data && typeof data === "object" ? data : {}),
    firebase_uid: uid,
    participant_id: participantId,
  };
  const documentId = String(options?.documentId || "").trim();

  await ensureFirestoreUserDocument(projectId, authState, userDocId, uid, participantId);

  const endpoint = new URL(`https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
    projectId,
  )}/databases/(default)/documents/users/${encodeURIComponent(userDocId)}/${encodeURIComponent(
    subcollection,
  )}`);
  if (documentId) {
    endpoint.searchParams.set("documentId", documentId);
  }

  const response = await fetch(endpoint.toString(), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${authState.idToken}`,
    },
    body: JSON.stringify(toFirestoreDocument(payload)),
  });
  await throwIfFirestoreResponseNotOk(response, `${String(subcollection || "telemetry")} write`);
}

async function safeWriteFirestoreEvent(config, subcollection, data, options = {}) {
  try {
    await writeFirestoreEvent(config, subcollection, data, options);
    return true;
  } catch (error) {
    console.warn(
      `Telemetry write skipped for ${String(subcollection || "unknown")}:`,
      error,
    );
    return false;
  }
}

function sanitizeTelemetrySubcollection(value) {
  const normalized = String(value || "").trim();
  if (!normalized) {
    return "study_events";
  }
  if (/^[A-Za-z0-9_-]{1,64}$/.test(normalized)) {
    return normalized;
  }
  return "study_events";
}

function sanitizeTelemetryData(value) {
  if (value === null || value === undefined) {
    return null;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeTelemetryData(item));
  }
  if (typeof value === "object") {
    const blockedKeys = new Set([
      "context",
      "raw_context",
      "prompt",
      "raw_prompt",
      "text",
      "raw_text",
      "content",
      "message",
    ]);
    const result = {};
    Object.entries(value).forEach(([key, val]) => {
      if (blockedKeys.has(String(key).toLowerCase())) {
        return;
      }
      result[key] = sanitizeTelemetryData(val);
    });
    return result;
  }
  return value;
}

async function handleLogTelemetry(config, payload, sender) {
  const subcollection = sanitizeTelemetrySubcollection(payload?.subcollection);
  const rawData = payload?.data && typeof payload.data === "object" ? payload.data : {};
  const data = sanitizeTelemetryData(rawData) || {};
  const createdAtUnixMs = Date.now();

  let pageHost = null;
  try {
    pageHost = sender?.url ? new URL(sender.url).hostname : null;
  } catch (error) {
    pageHost = null;
  }

  const enrichedData = buildTelemetryEnvelope(subcollection, data, pageHost, createdAtUnixMs);
  const logged = await safeWriteFirestoreEvent(config, subcollection, enrichedData, {
    documentId: enrichedData.record_key,
  });

  return { logged, subcollection };
}

async function handleParticipantIdConfirmation(config, payload) {
  const participantId = normalizeParticipantId(payload?.participant_id);
  if (!participantId) {
    throw new Error("Invalid participant_id");
  }

  const createdAtUnixMs = Number(payload?.createdAtUnixMs || Date.now());
  const source = String(payload?.source || "popup").trim() || "popup";
  const eventData = {
    participant_id: participantId,
    event_name: "participant_id_saved",
    source,
    saved_at_unix_ms: createdAtUnixMs,
  };

  const logged = await safeWriteFirestoreEvent(config, "study_events", eventData, {
    documentId: buildTelemetryRecordKey("study_events", eventData, createdAtUnixMs),
  });

  return { logged };
}

async function handleGetContext(config, payload) {
  const context = String(payload?.context || "");
  const sensitiveInfo = await runLocalSensitiveDetection(config, context);

  return {
    message: "Context received",
    sensitive_info: sensitiveInfo,
  };
}

async function handleCheckSensitive(config, payload) {
  const sensitive = String(payload?.sensitive || "").trim();
  const policy = String(payload?.policy || "gpt").trim().toLowerCase();

  const result = await runCloudSensitiveAnalysis(config, sensitive, policy);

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
      if (message.endpoint === "logTelemetry") {
        return handleLogTelemetry(config, message.payload || {}, sender);
      }
      if (message.endpoint === "recordParticipantIdConfirmation") {
        return handleParticipantIdConfirmation(config, message.payload || {});
      }
      throw new Error(`Unsupported endpoint: ${message.endpoint}`);
    })
    .then((data) => sendResponse({ ok: true, data }))
    .catch((error) => sendResponse({ ok: false, error: error.message }));

  return true;
});
