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
- `users/{uid}/detections/{docId}`
- `users/{uid}/analyses/{docId}`
- `users/{uid}/study_attempts/{docId}`

## Attempt-Level Fields (`study_attempts`)

Both Gemini and GPT log a structured attempt record. Field dictionary:

| Field | Meaning | Example |
| --- | --- | --- |
| `attempt_id` | Unique ID for one submission attempt | `gpt_1740645123456_ab12cd34` |
| `platform` | Source platform | `gpt` |
| `host` | Page host | `chatgpt.com` |
| `trigger_source` | How submit was triggered | `enter_key` |
| `started_at_unix_ms` | Attempt start time (ms) | `1740645123000` |
| `decision_at_unix_ms` | Final decision time (ms) | `1740645128450` |
| `warning_triggered` | Whether warning appeared | `true` |
| `warning_exposure_index` | kth warning for this participant/device | `7` |
| `know_more_clicked` | Whether user clicked Know More | `true` |
| `opened_evidence` | Whether policy/risk detail was expanded | `false` |
| `time_to_decision_ms` | Time from warning to decision | `5450` |
| `input_mode` | Input behavior type | `mixed` |
| `task_context` | Self-reported task context | `work` |
| `user_action` | Final behavior label | `continue_submit` |
| `submitted` | Whether content was eventually submitted | `true` |
| `risk_types_before` | Entity types before warning action | `["EMAIL","PHONE_NUMBER"]` |
| `risk_types_after` | Entity types at final submission point | `["EMAIL"]` |
| `risk_types` | Final risk types (shortcut of after) | `["EMAIL"]` |
| `num_entities_by_type_before` | Entity counts before warning action | `{"EMAIL":1,"PHONE_NUMBER":1}` |
| `num_entities_by_type_after` | Entity counts at final submission point | `{"EMAIL":1}` |
| `num_entities_by_type` | Final entity counts (shortcut of after) | `{"EMAIL":1}` |
| `final_risk_detected` | Whether any sensitive entity remains at final point | `true` |
| `edit_after_warning` | Whether entity count changed after warning | `true` |
| `edit_delta` | Reduction in total entity count (`before - after`) | `1` |

Common `user_action` values: `continue_submit`, `cancel_warning`, `close_popup`, `submit_no_warning`, `submit_detection_error`.

`background.js` sanitizes telemetry payload keys like `context`, `prompt`, `text`, `content`, `message` before upload.

## Firestore Security Rule (Recommended)

```rules
rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /users/{userId}/{document=**} {
      allow read, write: if request.auth != null && request.auth.uid == userId;
    }
  }
}
```

## Notes

- `Know More` cloud analysis requires a valid OpenRouter API key.
- This extension uses Firebase REST APIs in the background worker; no Firebase JS SDK install is required.
