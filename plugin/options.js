const CONFIG_KEY = "clearConfig";
const AUTH_KEY = "clearAuth";

const statusEl = document.getElementById("status");
const openrouterApiKeyInput = document.getElementById("openrouterApiKey");
const openrouterModelInput = document.getElementById("openrouterModel");
const enableFirebaseLoggingInput = document.getElementById("enableFirebaseLogging");
const firebaseWebApiKeyInput = document.getElementById("firebaseWebApiKey");
const firebaseProjectIdInput = document.getElementById("firebaseProjectId");

function setStatus(message, isError = false) {
  statusEl.textContent = message;
  statusEl.style.color = isError ? "#d11a2a" : "#5d6c85";
}

function loadConfig() {
  chrome.storage.sync.get([CONFIG_KEY], (result) => {
    const config = result[CONFIG_KEY] || {};
    openrouterApiKeyInput.value = config.openrouterApiKey || "";
    openrouterModelInput.value = config.openrouterModel || "google/gemini-2.5-flash-lite";
    enableFirebaseLoggingInput.checked =
      typeof config.enableFirebaseLogging === "boolean" ? config.enableFirebaseLogging : false;
    firebaseWebApiKeyInput.value = config.firebaseWebApiKey || "";
    firebaseProjectIdInput.value = config.firebaseProjectId || "";
  });
}

function saveConfig() {
  const openrouterApiKey = openrouterApiKeyInput.value.trim();
  const openrouterModel = openrouterModelInput.value.trim();
  const enableFirebaseLogging = Boolean(enableFirebaseLoggingInput.checked);
  const firebaseWebApiKey = firebaseWebApiKeyInput.value.trim();
  const firebaseProjectId = firebaseProjectIdInput.value.trim();

  if (!openrouterApiKey || !openrouterModel) {
    setStatus("OpenRouter API key and model are required for Know more analysis.", true);
    return;
  }

  if (enableFirebaseLogging && (!firebaseWebApiKey || !firebaseProjectId)) {
    setStatus("When Firebase logging is enabled, Firebase Web API key and project ID are required.", true);
    return;
  }

  chrome.storage.sync.set(
    {
      [CONFIG_KEY]: {
        openrouterApiKey,
        openrouterModel,
        enableFirebaseLogging,
        firebaseWebApiKey,
        firebaseProjectId,
      },
    },
    () => {
      setStatus("Saved. Reload pages where CLEAR runs to apply new settings.");
    },
  );
}

function resetAuth() {
  chrome.storage.local.remove([AUTH_KEY], () => {
    setStatus("Firebase anonymous session cleared.");
  });
}

document.getElementById("saveBtn").addEventListener("click", saveConfig);
document.getElementById("resetAuthBtn").addEventListener("click", resetAuth);

loadConfig();
