(() => {
  const ENTITY_TYPE_ALIASES = {
    PHONE: "PHONE_NUMBER",
    TEL: "PHONE_NUMBER",
    MOBILE: "PHONE_NUMBER",
    E_MAIL: "EMAIL",
    MAIL: "EMAIL",
    URL: "ONLINE_IDENTITY",
    USERNAME: "ONLINE_IDENTITY",
    IP_ADDRESS: "ONLINE_IDENTITY",
    IDENTIFIER: "ID",
    PASSPORT: "ID",
    SSN: "ID",
  };

  const ENTITY_PRIORITY = {
    EMAIL: 100,
    PHONE_NUMBER: 95,
    ID: 92,
    ADDRESS: 88,
    ONLINE_IDENTITY: 84,
    FINANCIAL_INFORMATION: 80,
    HEALTH_INFORMATION: 76,
    EDUCATIONAL_RECORD: 72,
    AFFILIATION: 68,
  };

  const NOISE_PATTERNS = [
    /\bunsubscribe\b/i,
    /\bprivacy policy\b/i,
    /\bterms of service\b/i,
    /\bexample\.com\b/i,
    /\btest@example\.com\b/i,
  ];

  const EMAIL_REGEX = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
  const US_PHONE_REGEX = /^(?:\+?1[-.\s]?)?(?:\(?\d{3}\)?[-.\s]?)\d{3}[-.\s]?\d{4}$/;
  const INTERNATIONAL_PHONE_REGEX = /^\+\d{8,15}$/;
  const URL_REGEX = /^https?:\/\/[^\s]+$/i;
  const IPV4_REGEX = /^(?:(?:25[0-5]|2[0-4]\d|[01]?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|[01]?\d?\d)$/;
  const HANDLE_REGEX = /^@[A-Za-z0-9_]{2,32}$/;
  const URL_SENSITIVE_PARAM_REGEX = /^(?:access_token|api_key|apikey|auth|code|email|id|key|session|sig|signature|state|token|uid|user|username|jwt|refresh_token)$/i;
  const PO_BOX_REGEX = /\bP[-.\s]*O[-.\s]*BOX[-.\s]*\d+\b/i;
  const STREET_KEYWORD_REGEX = /\b(street|st\.?|avenue|ave\.?|road|rd\.?|boulevard|blvd\.?|drive|dr\.?|lane|ln\.?|court|ct\.?|place|pl\.?|way|parkway|pkwy\.?|circle|cir\.?|terrace|ter\.?|trail|trl\.?|highway|hwy\.?|expressway|expy\.?|plaza|square|sq\.?)\b/i;
  const UNIT_KEYWORD_REGEX = /\b(apt\.?|apartment|unit|suite|ste\.?|floor|fl\.?)\s*[A-Za-z0-9-]+\b/i;
  const US_ZIP_REGEX = /\b\d{5}(?:-\d{4})?\b/;
  const US_STATE_REGEX = /\b(AL|AK|AS|AZ|AR|CA|CO|CT|DC|DE|FL|GA|GU|HI|IA|ID|IL|IN|KS|KY|LA|MA|MD|ME|MI|MN|MO|MS|MT|NC|ND|NE|NH|NJ|NM|NV|NY|OH|OK|OR|PA|PR|RI|SC|SD|TN|TX|UT|VA|VI|VT|WA|WI|WV|WY)\b/i;
  const CREDIT_CARD_REGEX = /^(?:4[0-9]{12}(?:[0-9]{3})?|5[1-5][0-9]{14}|3[47][0-9]{13}|3[0-9]{13}|6(?:011|5[0-9]{2})[0-9]{12})$/;
  const BANK_ACCOUNT_CONTEXT_REGEX = /\b(bank|account|routing|iban|swift|payment|wire|transfer|credit card|debit card|card number|billing)\b/i;

  function normalizeEntityType(value) {
    const normalized = String(value || "")
      .trim()
      .toUpperCase()
      .replace(/-/g, "_")
      .replace(/\s+/g, "_");
    return ENTITY_TYPE_ALIASES[normalized] || normalized || "ID";
  }

  function normalizeText(value) {
    return String(value || "")
      .normalize("NFKC")
      .replace(/\u00A0/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  function normalizeScore(value) {
    const num = Number(value);
    if (!Number.isFinite(num)) {
      return 0.7;
    }
    return Math.max(0, Math.min(1, num));
  }

  function findSpans(source, needle) {
    const spans = [];
    if (!source || !needle) {
      return spans;
    }
    const sourceLower = source.toLowerCase();
    const needleLower = needle.toLowerCase();
    let cursor = 0;
    while (true) {
      const index = sourceLower.indexOf(needleLower, cursor);
      if (index === -1) {
        break;
      }
      spans.push({ start: index, end: index + needle.length });
      cursor = index + needle.length;
    }
    return spans;
  }

  function toCandidateList(rawList, context) {
    const source = String(context || "");
    const list = Array.isArray(rawList) ? rawList : [];
    const candidates = [];

    list.forEach((item) => {
      if (!item || typeof item !== "object") {
        return;
      }
      const rawText = normalizeText(item.text || item.value || item.span || "");
      if (!rawText) {
        return;
      }
      const entityType = normalizeEntityType(item.entity_type || item.type || item.label || "");
      const score = normalizeScore(item.score ?? item.confidence);
      const hasSpan = Number.isInteger(item.start) && Number.isInteger(item.end);

      if (hasSpan && item.start >= 0 && item.end > item.start && item.end <= source.length) {
        const spanText = source.slice(item.start, item.end);
        candidates.push({
          text: spanText,
          entity_type: entityType,
          start: item.start,
          end: item.end,
          score,
        });
        return;
      }

      findSpans(source, rawText).forEach((span) => {
        candidates.push({
          text: source.slice(span.start, span.end),
          entity_type: entityType,
          start: span.start,
          end: span.end,
          score,
        });
      });
    });

    return candidates;
  }

  function looksLikeNoise(text) {
    return NOISE_PATTERNS.some((pattern) => pattern.test(text));
  }

  function isLikelyPhone(text) {
    const value = String(text || "").trim();
    const compact = value.replace(/[^\d+]/g, "");
    if (US_PHONE_REGEX.test(value)) {
      return true;
    }
    if (INTERNATIONAL_PHONE_REGEX.test(compact)) {
      return true;
    }
    const digits = compact.replace(/\D/g, "");
    return digits.length >= 10 && digits.length <= 15;
  }

  function hasPhoneContext(source, start, end) {
    const text = String(source || "");
    const safeStart = Math.max(0, Number(start) || 0);
    const safeEnd = Math.min(text.length, Number(end) || safeStart);
    const context = text.slice(Math.max(0, safeStart - 32), Math.min(text.length, safeEnd + 32)).toLowerCase();
    return /\b(phone|mobile|cell|telephone|tel|contact)\b/.test(context);
  }

  function isEmbeddedInUrl(source, start, end) {
    const text = String(source || "");
    const safeStart = Math.max(0, Number(start) || 0);
    const safeEnd = Math.min(text.length, Number(end) || safeStart);
    const windowStart = Math.max(0, safeStart - 24);
    const windowEnd = Math.min(text.length, safeEnd + 24);
    const context = text.slice(windowStart, windowEnd).toLowerCase();
    const relativeStart = safeStart - windowStart;
    const relativeEnd = safeEnd - windowStart;
    const before = context.slice(0, relativeStart);
    const after = context.slice(relativeEnd);

    return (
      /https?:\/\/[^\s]*$/i.test(before) ||
      /www\.[^\s]*$/i.test(before) ||
      (before.includes("/") && /^[^\s]*$/i.test(after)) ||
      /[/?#=&._-]$/.test(before) ||
      /^[/?#=&._-]/.test(after)
    );
  }

  function isLikelyPhoneCandidate(item, source) {
    const value = String(item?.text || "").trim();
    if (!value) {
      return false;
    }
    if (isEmbeddedInUrl(source, item?.start, item?.end)) {
      return false;
    }
    if (US_PHONE_REGEX.test(value) || INTERNATIONAL_PHONE_REGEX.test(value.replace(/[^\d+]/g, ""))) {
      return true;
    }
    const digits = value.replace(/\D/g, "");
    if (digits.length < 10 || digits.length > 15) {
      return false;
    }
    if (/[()\s+.-]/.test(value)) {
      return true;
    }
    return hasPhoneContext(source, item?.start, item?.end);
  }

  function isLikelyId(text) {
    const value = String(text || "").trim();
    if (!value) {
      return false;
    }
    if (/^\d{3}-\d{2}-\d{4}$/.test(value)) {
      return true;
    }
    if (/^[A-Z]{1,2}\d{6,9}$/i.test(value)) {
      return true;
    }
    if (/^\d{8,18}$/.test(value.replace(/[^\d]/g, ""))) {
      return true;
    }
    return /^[A-Za-z0-9][A-Za-z0-9-]{5,}$/.test(value);
  }

  function hasFinancialContext(source, start, end) {
    const text = String(source || "");
    const safeStart = Math.max(0, Number(start) || 0);
    const safeEnd = Math.min(text.length, Number(end) || safeStart);
    const context = text.slice(Math.max(0, safeStart - 40), Math.min(text.length, safeEnd + 40));
    return BANK_ACCOUNT_CONTEXT_REGEX.test(context);
  }

  function isLikelyFinancialCandidate(item, source) {
    const value = String(item?.text || "").trim();
    if (!value) {
      return false;
    }
    if (isEmbeddedInUrl(source, item?.start, item?.end)) {
      return false;
    }

    const digits = value.replace(/\D/g, "");
    if (digits.length < 12) {
      return false;
    }
    if (isLikelyPhoneCandidate(item, source)) {
      return false;
    }

    const compact = value.replace(/[\s-]/g, "");
    if (CREDIT_CARD_REGEX.test(compact)) {
      return true;
    }

    return hasFinancialContext(source, item?.start, item?.end);
  }

  function isLikelyAddress(text) {
    const value = String(text || "").trim();
    if (!value) {
      return false;
    }
    if (PO_BOX_REGEX.test(value)) {
      return true;
    }
    const hasNumber = /\d/.test(value);
    const hasStreetKeyword = STREET_KEYWORD_REGEX.test(value);
    const hasUnit = UNIT_KEYWORD_REGEX.test(value);
    const looksLikeCityStateZip = value.includes(",") && US_STATE_REGEX.test(value) && US_ZIP_REGEX.test(value);
    if (!hasNumber) {
      return false;
    }
    return hasStreetKeyword || hasUnit || looksLikeCityStateZip;
  }

  function stripTrailingUrlPunctuation(text) {
    return String(text || "").trim().replace(/[),.;!?]+$/, "");
  }

  function isOpaqueToken(value) {
    const token = String(value || "").trim();
    if (token.length < 16) {
      return false;
    }
    return /[A-Za-z]/.test(token) && /\d/.test(token) && /^[A-Za-z0-9._~%-]+$/.test(token);
  }

  function isPrivateIpv4Host(hostname) {
    if (!IPV4_REGEX.test(hostname)) {
      return false;
    }
    const parts = hostname.split(".").map((part) => Number(part));
    return (
      parts[0] === 10 ||
      parts[0] === 127 ||
      (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) ||
      (parts[0] === 192 && parts[1] === 168)
    );
  }

  function isLikelySensitiveUrl(text) {
    const candidate = stripTrailingUrlPunctuation(text);
    if (!URL_REGEX.test(candidate)) {
      return false;
    }

    let parsed;
    try {
      parsed = new URL(candidate);
    } catch (error) {
      return false;
    }

    if (parsed.username || parsed.password) {
      return true;
    }

    const hostname = String(parsed.hostname || "").toLowerCase();
    if (!hostname) {
      return false;
    }
    if (hostname === "localhost" || isPrivateIpv4Host(hostname) || IPV4_REGEX.test(hostname)) {
      return true;
    }

    for (const [key, value] of parsed.searchParams.entries()) {
      if (URL_SENSITIVE_PARAM_REGEX.test(key)) {
        return true;
      }
      if (EMAIL_REGEX.test(value) || HANDLE_REGEX.test(value) || isOpaqueToken(value)) {
        return true;
      }
    }

    const pathSegments = parsed.pathname
      .split("/")
      .map((segment) => segment.trim())
      .filter(Boolean);
    return pathSegments.some((segment) => {
      const decoded = decodeURIComponent(segment);
      return EMAIL_REGEX.test(decoded) || HANDLE_REGEX.test(`@${decoded}`) || isOpaqueToken(decoded);
    });
  }

  function isLikelyOnlineIdentity(text) {
    const value = String(text || "").trim();
    if (!value) {
      return false;
    }
    if (IPV4_REGEX.test(value) || HANDLE_REGEX.test(value)) {
      return true;
    }
    return isLikelySensitiveUrl(value);
  }

  function passesRuleValidation(item, source) {
    const text = normalizeText(item?.text);
    if (!text || text.length < 2) {
      return false;
    }
    if (looksLikeNoise(text)) {
      return false;
    }

    switch (normalizeEntityType(item?.entity_type)) {
      case "EMAIL":
        return EMAIL_REGEX.test(text);
      case "PHONE_NUMBER":
        return isLikelyPhoneCandidate(item, source);
      case "ID":
        return isLikelyId(text);
      case "ADDRESS":
        return isLikelyAddress(text);
      case "ONLINE_IDENTITY":
        return false;
      case "FINANCIAL_INFORMATION":
        return isLikelyFinancialCandidate(item, source);
      default:
        return text.length >= 3;
    }
  }

  function dedupeCandidates(list) {
    const seen = new Set();
    return list.filter((item) => {
      const key = `${item.entity_type}:${item.start}:${item.end}:${String(item.text || "").toLowerCase()}`;
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    });
  }

  function overlap(a, b) {
    const start = Math.max(a.start, b.start);
    const end = Math.min(a.end, b.end);
    return Math.max(0, end - start);
  }

  function quality(item) {
    const priority = ENTITY_PRIORITY[normalizeEntityType(item.entity_type)] || 60;
    const score = normalizeScore(item.score);
    return priority + score * 10 + Math.min(10, (item.end - item.start) / 8);
  }

  function resolveOverlaps(list) {
    const accepted = [];
    const sorted = [...list].sort((a, b) => quality(b) - quality(a));

    sorted.forEach((item) => {
      const hasConflict = accepted.some((selected) => overlap(item, selected) > 0);
      if (!hasConflict) {
        accepted.push(item);
      }
    });

    return accepted.sort((a, b) => a.start - b.start || a.end - b.end);
  }

  function processDetections(context, rawSensitiveInfo) {
    const source = String(context || "");
    if (!source.trim()) {
      return [];
    }

    const candidates = toCandidateList(rawSensitiveInfo, source);
    const validated = candidates.filter((item) => passesRuleValidation(item, source));
    const deduped = dedupeCandidates(validated);
    return resolveOverlaps(deduped).map((item) => ({
      text: String(item.text || ""),
      entity_type: normalizeEntityType(item.entity_type),
      start: item.start,
      end: item.end,
      score: normalizeScore(item.score),
    }));
  }

  window.CLEARDetectionPipeline = {
    processDetections,
  };
})();
