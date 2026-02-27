const AUTH_KEY = "clearAuth";

const statusEl = document.getElementById("status");

function setStatus(message, isError = false) {
  statusEl.textContent = message;
  statusEl.style.color = isError ? "#d11a2a" : "#556683";
}

function resetAuth() {
  chrome.storage.local.remove([AUTH_KEY], () => {
    setStatus("Firebase anonymous session reset.");
  });
}

function openOptions() {
  chrome.runtime.openOptionsPage();
}

document.getElementById("resetAuthBtn").addEventListener("click", resetAuth);
document.getElementById("openOptionsBtn").addEventListener("click", openOptions);

setStatus("Help mode enabled.");
