const statusEl = document.getElementById("status");

function setStatus(message, isError = false) {
  statusEl.textContent = message;
  statusEl.style.color = isError ? "#d11a2a" : "#5d6c85";
}

setStatus("Need help? Use the issue guide above, then contact the study team if the issue persists.");
