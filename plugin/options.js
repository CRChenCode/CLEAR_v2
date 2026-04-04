const statusEl = document.getElementById("status");

function setStatus(message, isError = false) {
  statusEl.textContent = message;
  statusEl.style.color = isError ? "#d11a2a" : "#5d6c85";
}

setStatus("Use the popup to save your email address.");
