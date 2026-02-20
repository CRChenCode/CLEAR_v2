# CLEAR v2 (Local Ollama Mode)

This version runs privacy analysis fully on the user's machine using Ollama.

## Quick Start

1. Install and start Ollama.
2. Pull a local model (example):

```bash
ollama pull qwen2.5:3b-instruct-q4_0
```

3. Open Chrome and go to `chrome://extensions`.
4. Turn on `Developer mode`.
5. Click `Load unpacked` and select this repo's `plugin` folder.
6. Open the extension `Options` page and set:
   - `Ollama Base URL`: `http://127.0.0.1:11434`
   - `Ollama Model Name`: `qwen2.5:3b-instruct-q4_0` (or your local model)
7. Click `Save`.
8. Open `https://chatgpt.com` or `https://mail.google.com`, refresh the page, and start using CLEAR.

If you want usage logs in Firebase, enable `Firebase logging` in options and fill Firebase fields.

## Architecture

1. Content scripts send requests to `plugin/background.js`.
2. `background.js` handles:
   - local sensitive data detection (`getContext`)
   - local LLM privacy analysis via Ollama (`checkSensitive`)
3. Optional: `background.js` writes usage metadata to Firestore under `users/{uid}/...` via Firebase anonymous auth.

No cloud LLM inference is required.

## Required for Local LLM

- Install Ollama on user machine.
- Pull at least one model (example):

```bash
ollama pull qwen2.5:3b-instruct-q4_0
```

## Extension Settings

Open extension options and set:

- `Ollama Base URL` (default: `http://127.0.0.1:11434`)
- `Ollama Model Name` (must already exist locally)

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
- `checkSensitive`: local LLM synthesis of policy facts/risks with current model.
- Records (when enabled) are stored under:
  - `users/{uid}/detections/{docId}`
  - `users/{uid}/analyses/{docId}`

## Note for Chrome Web Store

Users must run Ollama locally and have the selected model available. If Ollama is not running, analysis calls will fail with a connection error.
