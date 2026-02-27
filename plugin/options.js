const AUTH_KEY = "clearAuth";

const statusEl = document.getElementById("status");

function setStatus(message, isError = false) {
  statusEl.textContent = message;
  statusEl.style.color = isError ? "#d11a2a" : "#5d6c85";
}

function resetAuth() {
  chrome.storage.local.remove([AUTH_KEY], () => {
    setStatus("Firebase anonymous session cleared.");
  });
}

document.getElementById("resetAuthBtn").addEventListener("click", resetAuth);

setStatus("Hardcoded Firebase logging is enabled.");
