const PARTICIPANT_ID_KEY = "clearParticipantId";

const statusEl = document.getElementById("status");
const participantIdInputEl = document.getElementById("participantIdInput");

function setStatus(message, isError = false) {
  statusEl.textContent = message;
  statusEl.style.color = isError ? "#d11a2a" : "#556683";
}

function invokeClearApi(endpoint, payload) {
  return new Promise((resolve, reject) => {
    try {
      chrome.runtime.sendMessage(
        { type: "clear:invoke", endpoint, payload },
        (response) => {
          if (chrome.runtime.lastError) {
            reject(new Error(chrome.runtime.lastError.message));
            return;
          }
          if (!response?.ok) {
            reject(new Error(response?.error || "Unknown error from background worker"));
            return;
          }
          resolve(response.data);
        },
      );
    } catch (error) {
      reject(error);
    }
  });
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

function saveParticipantId() {
  const normalized = normalizeParticipantId(participantIdInputEl?.value);
  if (normalized === null) {
    setStatus("Invalid Prolific ID. Use letters, numbers, underscore, hyphen (max 64).", true);
    return;
  }
  chrome.storage.local.set({ [PARTICIPANT_ID_KEY]: normalized }, () => {
    participantIdInputEl.value = normalized || "";
    if (normalized) {
      invokeClearApi("recordParticipantIdConfirmation", {
        participant_id: normalized,
        source: "popup",
        createdAtUnixMs: Date.now(),
      })
        .then((result) => {
          if (result?.logged) {
            setStatus(`Prolific ID saved and Firebase confirmation sent: ${normalized}`);
          } else {
            setStatus("Prolific ID saved locally; Firebase confirmation was not recorded.", true);
          }
        })
        .catch((error) => {
          console.warn("Failed to send Prolific ID confirmation to Firebase", error);
          setStatus("Prolific ID saved locally; Firebase confirmation failed.", true);
        });
    } else {
      setStatus("Prolific ID cleared.");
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

document.getElementById("openOptionsBtn").addEventListener("click", openOptions);
document.getElementById("saveParticipantIdBtn").addEventListener("click", saveParticipantId);
participantIdInputEl.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    saveParticipantId();
  }
});

loadParticipantId();

setStatus("Help mode enabled.");
