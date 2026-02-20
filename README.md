# CLEAR v2 (Local Ollama Mode)

This version uses a hybrid setup:
- Local Ollama for real-time PII detection while typing
- OpenRouter cloud LLM for `Know more` privacy policy analysis (input is PII labels, not raw PII text)

## Quick Start

1. Install and start Ollama.
2. Pull a local model (example):

```bash
ollama pull qwen2.5:1.5b-instruct
```

3. Open Chrome and go to `chrome://extensions`.
4. Turn on `Developer mode`.
5. Click `Load unpacked` and select this repo's `plugin` folder.
6. Click the CLEAR extension icon and set:
   - `Ollama Base URL`: `http://127.0.0.1:11434`
   - `Ollama Model Name`: `qwen2.5:1.5b-instruct` (or your local model)
   - `OpenRouter API Key`
   - `OpenRouter Model`: `google/gemini-2.5-flash-lite`
7. Click `Save`.
8. Open `https://chatgpt.com` or `https://mail.google.com`, refresh the page, and start using CLEAR.

If you want usage logs in Firebase, enable `Firebase logging` in popup (or options) and fill Firebase fields.

## Architecture

1. Content scripts send requests to `plugin/background.js`.
2. `background.js` handles:
   - local sensitive data detection (`getContext`) with Ollama
   - cloud privacy/risk analysis (`checkSensitive`) with OpenRouter
3. Optional: `background.js` writes usage metadata to Firestore under `users/{uid}/...` via Firebase anonymous auth.

Cloud LLM inference is only used for `Know more` analysis and receives PII labels rather than raw sensitive text.

## Required for Local LLM

- Install Ollama on user machine.
- Pull at least one model (example):

```bash
ollama pull qwen2.5:1.5b-instruct
```

## Extension Settings

Open extension options and set:

- `Ollama Base URL` (default: `http://127.0.0.1:11434`)
- `Ollama Model Name` (must already exist locally)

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

- `getContext`: local LLM-only sensitive detection (errors if local LLM is unavailable or returns invalid output).
  - Supported entity types: `NAME`, `ADDRESS`, `EMAIL`, `PHONE_NUMBER`, `ID`, `ONLINE_IDENTITY`, `GEO_LOCATION`, `AFFILIATION`, `DEMOGRAPHIC_ATTRIBUTE`, `TIME`, `HEALTH_INFORMATION`, `FINANCIAL_INFORMATION`, `EDUCATIONAL_RECORD`.
- `checkSensitive`: OpenRouter cloud synthesis of policy facts/risks based on PII labels.
- Records (when enabled) are stored under:
  - `users/{uid}/detections/{docId}`
  - `users/{uid}/analyses/{docId}`

## Note for Chrome Web Store

Users must run Ollama locally and have the selected model available. If Ollama is not running, analysis calls will fail with a connection error.
