const AUTH_KEY = "clearAuth";
const PARTICIPANT_ID_KEY = "clearParticipantId";

const statusEl = document.getElementById("status");
const participantIdInputEl = document.getElementById("participantIdInput");

function setStatus(message, isError = false) {
  statusEl.textContent = message;
  statusEl.style.color = isError ? "#d11a2a" : "#556683";
}

function normalizeParticipantId(value) {
  const normalized = String(value || "").trim();
  if (!normalized) {
    return "";
  }
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(normalized)) {
    return null;
  }
  return normalized;
}

function resetAuth() {
  chrome.storage.local.remove([AUTH_KEY], () => {
    setStatus("Firebase anonymous session reset.");
  });
}

function saveParticipantId() {
  const normalized = normalizeParticipantId(participantIdInputEl?.value);
  if (normalized === null) {
    setStatus("Invalid ID. Use letters, numbers, underscore, hyphen (max 64).", true);
    return;
  }
  chrome.storage.local.set({ [PARTICIPANT_ID_KEY]: normalized }, () => {
    participantIdInputEl.value = normalized || "";
    if (normalized) {
      setStatus(`Tracking ID saved: ${normalized}`);
    } else {
      setStatus("Tracking ID cleared.");
    }
  });
}

function loadParticipantId() {
  chrome.storage.local.get([PARTICIPANT_ID_KEY], (result) => {
    const value = String(result?.[PARTICIPANT_ID_KEY] || "");
    participantIdInputEl.value = value;
  });
}

function openOptions() {
  chrome.runtime.openOptionsPage();
}

document.getElementById("resetAuthBtn").addEventListener("click", resetAuth);
document.getElementById("openOptionsBtn").addEventListener("click", openOptions);
document.getElementById("saveParticipantIdBtn").addEventListener("click", saveParticipantId);
participantIdInputEl.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    saveParticipantId();
  }
});

loadParticipantId();

setStatus("Help mode enabled.");
