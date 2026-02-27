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
4. Open the extension popup and set:
   - `OpenRouter API Key`
   - `OpenRouter Model` (default: `google/gemini-2.5-flash-lite`)
5. Save and refresh ChatGPT / Gmail tabs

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
- Options page is now a help page (not a config form)
- Telemetry writes via Firebase anonymous auth + Firestore REST API

## Logged Collections

Current writes under:
- `users/{uid}/detections/{docId}`
- `users/{uid}/analyses/{docId}`
- `users/{uid}/study_attempts/{docId}`

## Attempt-Level Fields (`study_attempts`)

Both Gemini and GPT now log attempt-level records with these fields:
- `attempt_id`, `platform`, `host`, `trigger_source`
- `warning_triggered`, `warning_exposure_index`
- `know_more_clicked`, `opened_evidence`
- `input_mode`, `task_context`
- `user_action`, `submitted`
- `risk_types_before`, `risk_types_after`, `risk_types`
- `num_entities_by_type_before`, `num_entities_by_type_after`, `num_entities_by_type`
- `final_risk_detected`
- `edit_after_warning`, `edit_delta`
- `time_to_decision_ms`, `started_at_unix_ms`, `decision_at_unix_ms`

`user_action` values depend on platform flow, including:
- `continue_submit`
- `cancel_warning`
- `close_popup`
- `submit_no_warning`
- `submit_detection_error`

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
