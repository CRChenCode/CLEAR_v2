# CLEAR v2 (Fast Local Detection + Cloud Analysis)

This version uses a hybrid setup:
- Fast local `@cdssnc/sanitize-pii`-based detector for real-time PII detection while typing
- OpenRouter cloud LLM for `Know more` privacy policy analysis (input is PII labels, not raw PII text)

## Quick Start

1. Open Chrome and go to `chrome://extensions`.
2. Turn on `Developer mode`.
3. Click `Load unpacked` and select this repo's `plugin` folder.
4. Click the CLEAR extension icon and set:
   - `OpenRouter API Key`
   - `OpenRouter Model`: `google/gemini-2.5-flash-lite`
5. Click `Save`.
6. Open `https://chatgpt.com` or `https://mail.google.com`, refresh the page, and start using CLEAR.

If you want usage logs in Firebase, enable `Firebase logging` in popup (or options) and fill Firebase fields.

## Architecture

1. Content scripts send requests to `plugin/background.js`.
2. `background.js` handles:
   - local sensitive data detection (`getContext`) with sanitize-pii patterns + supplemental recognizers
   - cloud privacy/risk analysis (`checkSensitive`) with OpenRouter
3. Optional: `background.js` writes usage metadata to Firestore under `users/{uid}/...` via Firebase anonymous auth.

Cloud LLM inference is only used for `Know more` analysis and receives PII labels rather than raw sensitive text.

## Extension Settings

Open extension options and set:

OpenRouter analysis settings:

- Set `OpenRouter API Key`
- Set `OpenRouter Model` (default: `google/gemini-2.5-flash-lite`)

You can configure all settings from extension popup (recommended) or from the full Options page.

Optional Firebase logging settings:

- Enable `Firebase logging`
- Set `Firebase Web API Key`
- Set `Firebase Project ID`

Note: this extension currently uses Firebase REST APIs from `background.js`, so `npm install firebase` is not required.

## Firestore Isolation

Set Firestore security rules in Firebase Console:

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

## Current Behavior

- `getContext`: fast local sanitize-pii based sensitive detection (no local LLM dependency).
  - Supported entity types: `ADDRESS`, `EMAIL`, `PHONE_NUMBER`, `ID`, `ONLINE_IDENTITY`, `GEO_LOCATION`, `AFFILIATION`, `DEMOGRAPHIC_ATTRIBUTE`, `TIME`, `HEALTH_INFORMATION`, `FINANCIAL_INFORMATION`, `EDUCATIONAL_RECORD`.
- `checkSensitive`: OpenRouter cloud synthesis of policy facts/risks based on PII labels.
- Records (when enabled) are stored under:
  - `users/{uid}/detections/{docId}`
  - `users/{uid}/analyses/{docId}`

## Note for Chrome Web Store

Users need a valid OpenRouter API key for `Know more` analysis.
