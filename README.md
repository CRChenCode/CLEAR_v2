# CLEAR v2

CLEAR is a Chrome extension for privacy-risk intervention during LLM use.

Current deployment targets:
- `https://chatgpt.com/*` (`plugin/content_gpt.js`)
- `https://mail.google.com/*` (`plugin/content_gemini.js`)

## What It Does

- Detects sensitive information locally before submission (`getContext` in `background.js`)
- Shows warning UI and `Know More` explanations
- Logs structured (non-raw-text) telemetry to Firestore for study analysis

Detection runs locally. Raw prompt/email text is not uploaded by the telemetry pipeline.

## Detection Heuristics

- Detection is rule-based and runs entirely locally in `plugin/background.js` plus `plugin/shared_detection_pipeline.js`.
- URL handling is intentionally conservative: CLEAR does not treat most ordinary public links as PII. For `ONLINE_IDENTITY`, it now prioritizes links that look more sensitive, such as URLs containing account identifiers, auth/session tokens, email/user parameters, private-IP hosts, or opaque long tokens in the path/query.
- Gmail/Gemini adds a second-pass filter in `plugin/content_gemini.js` for email-specific noise reduction. After core detection, CLEAR splits the email into paragraph-like blocks and suppresses likely footer/signature/marketing hits near the end of the message.
- The Gmail/Gemini footer filter is designed to suppress commercial contact details such as store addresses, customer-support phone numbers, business contact emails like `support@` / `sales@`, company names, and social/website links when they appear in signature or promotional/footer-like blocks.
- Footer/signature suppression uses positional and lexical heuristics, including signals such as `unsubscribe`, `privacy policy`, `all rights reserved`, `customer support`, `shop now`, `business hours`, `best regards`, `sent from my iPhone`, `LLC`, `Inc`, `suite`, `website`, `LinkedIn`, and `Instagram`.
- Gmail/Gemini highlighting now follows `start`/`end` character spans instead of global text replacement, which improves alignment when repeated strings or Gmail DOM fragmentation would otherwise cause the wrong location to be highlighted.

## Quick Start

1. Open Chrome `chrome://extensions`
2. Enable `Developer mode`
3. Click `Load unpacked` and select `plugin/`
4. Refresh ChatGPT / Gmail tabs and start using CLEAR

## Build (Minify/Obfuscate)

If you want to distribute a harder-to-read build:

1. Install deps:
   - `npm install`
2. Build minified + obfuscated output:
   - `npm run build`
3. Load unpacked from:
   - `plugin-dist/`

Alternative commands:
- `npm run build:plugin` (same as `npm run build`)
- `npm run build:plugin:fast` (minified only, no obfuscation; easier debugging)
- `npm run clean:plugin` (remove `plugin-dist/`)
- `npm run build:plugin:fast`

## Architecture

- `plugin/background.js`
  - `getContext`: local rule-based sensitive detection
  - `checkSensitive`: OpenRouter-based know-more analysis
  - `logTelemetry`: Firestore write endpoint with telemetry sanitization
- `plugin/content_gemini.js`
  - Gemini submit interception + warning dialog
  - Gmail-specific second-pass filtering for signatures, footers, and promotional contact details
  - Span-based highlighting to reduce misaligned annotation in Gmail DOM content
  - Attempt-level behavioral logging to `study_attempts`
- `plugin/content_gpt.js`
  - ChatGPT warning panel + submit-time logging
  - Attempt-level behavioral logging to `study_attempts`

## Firebase Logging (Current State)

Firebase credentials are hardcoded in code:
- `HARDCODED_FIREBASE_WEB_API_KEY`
- `HARDCODED_FIREBASE_PROJECT_ID`

Defined in:
- `plugin/background.js`

Important:
- Popup page is now a help page (not a config form)
- Options page is now a help page (not a config form)
- Telemetry writes via Firebase anonymous auth + Firestore REST API

## Logged Collections

Current writes under:
- `users/{participantId}/study_attempts/{docId}` when a participant ID is set
- `users/{participantId}/study_diaries/{docId}` when a participant ID is set
- Fallback: `users/{firebaseUid}/...` only when no participant ID is available

## Attempt-Level Fields (`study_attempts`)

GPT and Gemini both log structured attempt records, but Gemini uses a smaller schema because users cannot edit flagged email-body PII inside the popup. Field dictionary:

| Field | Meaning | Example |
| --- | --- | --- |
| `attempt_id` | Unique ID for one submission attempt | `gpt_1740645123456_ab12cd34` |
| `record_key` | Human-readable Firestore document key used as `documentId` | `attempt--gpt--continue-submit--20250227t183208450z--chatgpt-com--ab12cd34` |
| `record_label` | Human-readable event label for dashboards and debugging | `GPT attempt: continue submit @ chatgpt.com (2025-02-27T18:32:08.450Z)` |
| `platform` | Source platform | `gpt` |
| `host` | Page host | `chatgpt.com` |
| `trigger_source` | How submit was triggered | `enter_key` |
| `started_at` | Attempt start time in ISO 8601 UTC | `2025-02-27T18:32:03.000Z` |
| `decision_at` | Final decision time in ISO 8601 UTC | `2025-02-27T18:32:08.450Z` |
| `warning_triggered` | Whether warning appeared | `true` |
| `warning_exposure_index` | kth warning for this participant/device | `7` |
| `warning_missed` | Whether sensitive content was submitted without any warning being shown | `false` |
| `know_more_clicked` | Whether user clicked Know More | `true` |
| `opened_evidence` | Whether policy/risk detail was expanded | `false` |
| `time_to_decision_ms` | Time from warning to decision; `null` when no warning was shown | `5450` |
| `user_action` | Final behavior label | `continue_submit` |
| `submitted` | Whether content was eventually submitted | `true` |
| `num_entities_by_type_pre` | Entity counts before warning action | `{"EMAIL":1,"PHONE_NUMBER":1}` |
| `max_num_entities_by_type_observed` | Peak per-type entity counts observed at any point during the attempt | `{"EMAIL":1,"PHONE_NUMBER":2,"ADDRESS":1}` |
| `max_distinct_pii_types_observed` | Largest number of distinct PII types observed during the attempt | `3` |

Common `user_action` values: `continue_submit`, `cancel_warning`, `close_popup`, `submit_no_warning`, `submit_warning_missed`, `submit_detection_error`.

GPT-only fields: `input_mode`, `num_entities_by_type_post`, `final_risk_detected`, `edit_after_warning`, `edit_delta`.

Gemini omits those fields because its popup supports only decision actions (`continue` / `cancel` / `close`), not direct editing of the flagged email content.

`background.js` sanitizes telemetry payload keys like `context`, `prompt`, `text`, `content`, `message` before upload.

Each uploaded document is enriched with a small set of derived summary fields:

| Field | Meaning |
| --- | --- |
| `created_at` | Server-side write timestamp in ISO 8601 UTC |
| `record_type` | Normalized record category such as `attempt` or `diary` |
| `detected_types` | Distinct detected PII types for quick filtering |
| `pre_total` | Sum of `num_entities_by_type_pre` |
| `post_total` | Sum of `num_entities_by_type_post` |
| `peak_total` | Sum of `max_num_entities_by_type_observed` |
| `distinct_type_count` | Number of distinct PII types present in `detected_types` |

## Firestore Security Rule (Recommended)

```rules
rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /users/{participantId} {
      allow create, update: if request.auth != null
        && request.resource.data.firebase_uid == request.auth.uid
        && (
          participantId == request.auth.uid
          || request.resource.data.participant_id == participantId
        );
      allow read: if request.auth != null
        && resource.data.firebase_uid == request.auth.uid;
    }

    match /users/{participantId}/{document=**} {
      allow read, write: if request.auth != null
        && exists(/databases/$(database)/documents/users/$(participantId))
        && get(/databases/$(database)/documents/users/$(participantId)).data.firebase_uid == request.auth.uid;
    }
  }
}
```

## Notes

- `Know More` cloud analysis requires a valid OpenRouter API key.
- This extension uses Firebase REST APIs in the background worker; no Firebase JS SDK install is required.
