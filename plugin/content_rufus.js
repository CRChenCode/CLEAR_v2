const invokeClearApi = (endpoint, payload) => {
  return new Promise((resolve, reject) => {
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
  });
};

const RUFUS_DETECTION_DEBOUNCE_MS = 260;
let sensitiveData = [];

const style = document.createElement("style");
style.innerHTML = `
  @keyframes clear-spin {
    0% { transform: rotate(0deg); }
    100% { transform: rotate(360deg); }
  }

  .clear-loader {
    border: 2px solid #f3f3f3;
    border-top: 2px solid #3498db;
    border-radius: 50%;
    width: 16px;
    height: 16px;
    animation: clear-spin 2s linear infinite;
  }

  .clear-dashboard {
    display: grid;
    grid-template-columns: 1fr;
    grid-template-rows: auto auto;
    gap: 10px;
    min-height: 260px;
  }

  .clear-card {
    background-color: #fff;
    border: 1px solid #c9c9c9;
    border-radius: 8px;
    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08);
    overflow-y: auto;
    padding: 10px;
  }

  .clear-tabs {
    display: flex;
    gap: 6px;
    margin-bottom: 10px;
    flex-wrap: wrap;
  }

  .clear-tab {
    padding: 4px 10px;
    cursor: pointer;
    background-color: #e9e9e9;
    border: 1px solid #ccc;
    border-radius: 4px;
    font-size: 12px;
  }

  .clear-tab.active {
    background-color: #111;
    color: #fff;
  }
`; 
document.head.appendChild(style);

function escapeHtml(value) {
  return String(value || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function highlightMatch(stringA, stringB) {
  const source = String(stringA || "");
  const target = String(stringB || "").trim();
  if (!source || !target) {
    return escapeHtml(source);
  }
  const escapedTarget = target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const regex = new RegExp(escapedTarget, "gi");
  return escapeHtml(source).replace(regex, (match) => `<span style="background-color: orange; border-radius: 4px; padding: 1px 2px;">${match}</span>`);
}

function ensureSuggestionBox() {
  let box = document.getElementById("clear-rufus-box");
  if (box) {
    return box;
  }

  box = document.createElement("div");
  box.id = "clear-rufus-box";
  box.style.position = "absolute";
  box.style.backgroundColor = "#e9e9e9";
  box.style.border = "1px solid #ccc";
  box.style.borderRadius = "8px";
  box.style.padding = "10px";
  box.style.zIndex = "99999";
  box.style.overflow = "auto";
  box.style.display = "none";
  box.style.maxHeight = "420px";
  document.body.appendChild(box);
  return box;
}

function addCloseButton(container) {
  if (!container || container.querySelector(".clear-close-btn")) {
    return;
  }
  const closeButton = document.createElement("button");
  closeButton.className = "clear-close-btn";
  closeButton.textContent = "✕";
  closeButton.style.position = "absolute";
  closeButton.style.top = "4px";
  closeButton.style.right = "6px";
  closeButton.style.border = "none";
  closeButton.style.background = "transparent";
  closeButton.style.cursor = "pointer";
  closeButton.style.fontSize = "14px";
  closeButton.addEventListener("click", () => {
    container.style.display = "none";
  });
  container.appendChild(closeButton);
}

function renderAnalysisTabs(suggestionBox, data) {
  let tabHtml = '<div class="clear-tabs">';
  let contentHtml = "";

  data.forEach((item, index) => {
    const active = index === 0 ? " active" : "";
    const safeLabel = escapeHtml(item.sensitive);
    tabHtml += `<button class="clear-tab${active}" data-index="${index}">${safeLabel}</button>`;

    const policyCount = Number.isFinite(Number(item?.data?.policy_match_count))
      ? Number(item.data.policy_match_count)
      : (Array.isArray(item?.data?.facts) ? item.data.facts.length : 0);

    const facts = Array.isArray(item?.data?.facts) ? item.data.facts : [];
    const risks = Array.isArray(item?.data?.risks) ? item.data.risks : [];

    let factsHtml = "";
    facts.forEach((fact, factIndex) => {
      factsHtml += `
        <div style="margin-bottom: 10px;">
          <strong>Data accessor:</strong> ${escapeHtml(fact.accessor)}<br/>
          <div style="font-size: 13px;"><strong>Reason:</strong> ${escapeHtml(fact.reason)}</div>
          <a href="javascript:void(0);" class="clear-toggle" data-id="fact-${index}-${factIndex}" style="color: gray; font-size: 13px; text-decoration: none;">Refer to original text</a>
          <div id="fact-${index}-${factIndex}" style="display:none; color:#555; font-size:13px; margin-top:4px;">${highlightMatch(fact.fact, fact.fact_match)}</div>
        </div>
      `;
    });

    let risksHtml = "";
    risks.forEach((risk, riskIndex) => {
      risksHtml += `
        <div style="margin-bottom: 10px;">
          <span style="background-color:#d33; color:#fff; border-radius:4px; padding:2px 6px; font-size:12px; font-weight:bold;">${escapeHtml(risk.risk_type)}</span>
          <div style="margin-top:4px;">${escapeHtml(risk.risk)}</div>
          <a href="javascript:void(0);" class="clear-toggle" data-id="risk-${index}-${riskIndex}" style="color: gray; font-size: 13px; text-decoration: none;">Detailed explanation</a>
          <div id="risk-${index}-${riskIndex}" style="display:none; color:#555; font-size:13px; margin-top:4px;">${escapeHtml(risk.explanation)}</div>
        </div>
      `;
    });

    contentHtml += `
      <div class="clear-tab-content" id="clear-tab-content-${index}" style="display:${index === 0 ? "block" : "none"};">
        <div style="margin-bottom:8px;">The sensitive information <strong>${safeLabel}</strong> appears at least <strong>${policyCount}</strong> times in the privacy policy.</div>
        <div class="clear-dashboard">
          <div class="clear-card"><strong>Policy snippets</strong><div style="margin-top:8px;">${factsHtml || "No facts returned."}</div></div>
          <div class="clear-card"><strong>Potential risks</strong><div style="margin-top:8px;">${risksHtml || "No risks returned."}</div></div>
        </div>
      </div>
    `;
  });

  tabHtml += "</div>";
  suggestionBox.innerHTML = `${tabHtml}${contentHtml}`;
  addCloseButton(suggestionBox);

  suggestionBox.querySelectorAll(".clear-tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      const index = tab.getAttribute("data-index");
      suggestionBox.querySelectorAll(".clear-tab").forEach((t) => t.classList.remove("active"));
      tab.classList.add("active");
      suggestionBox.querySelectorAll(".clear-tab-content").forEach((content) => {
        content.style.display = "none";
      });
      const activeContent = suggestionBox.querySelector(`#clear-tab-content-${index}`);
      if (activeContent) {
        activeContent.style.display = "block";
      }
    });
  });
}

function bindRufusInput(textarea) {
  if (!textarea || textarea.dataset.clearRufusBound === "1") {
    return;
  }
  textarea.dataset.clearRufusBound = "1";

  const suggestionBox = ensureSuggestionBox();

  const positionSuggestionBox = () => {
    const rect = textarea.getBoundingClientRect();
    suggestionBox.style.width = `${rect.width}px`;
    suggestionBox.style.left = `${window.scrollX + rect.left}px`;
    suggestionBox.style.top = `${window.scrollY + rect.top - suggestionBox.offsetHeight - 8}px`;
  };

  const setInputAlertStyle = (hasSensitive) => {
    textarea.style.outline = hasSensitive ? "2px solid #f0a500" : "";
    textarea.style.outlineOffset = hasSensitive ? "0px" : "";
  };

  const renderDetectionSummary = (detectedSensitiveInfo, errorMessage = "") => {
    if (errorMessage) {
      suggestionBox.innerHTML = `<div id="suggestionBox">Local PII detection failed: <strong>${escapeHtml(errorMessage)}</strong></div>`;
      addCloseButton(suggestionBox);
      suggestionBox.style.display = "block";
      positionSuggestionBox();
      return;
    }

    if (!detectedSensitiveInfo.length) {
      suggestionBox.style.display = "none";
      return;
    }

    suggestionBox.innerHTML = `<div id="suggestionBox">You input sensitive information: <strong>${escapeHtml(detectedSensitiveInfo.join(", "))}</strong></div>`;

    const actionRow = document.createElement("div");
    actionRow.style.display = "flex";
    actionRow.style.justifyContent = "flex-end";
    actionRow.style.alignItems = "center";
    actionRow.style.gap = "8px";
    actionRow.style.marginTop = "8px";

    const knowMoreButton = document.createElement("button");
    knowMoreButton.textContent = "Know more...";
    knowMoreButton.style.border = "none";
    knowMoreButton.style.background = "transparent";
    knowMoreButton.style.color = "gray";
    knowMoreButton.style.cursor = "pointer";

    const loader = document.createElement("div");
    loader.className = "clear-loader";
    loader.style.display = "none";

    actionRow.appendChild(knowMoreButton);
    actionRow.appendChild(loader);

    suggestionBox.querySelector("#suggestionBox")?.appendChild(actionRow);
    addCloseButton(suggestionBox);
    suggestionBox.style.display = "block";
    positionSuggestionBox();

    knowMoreButton.addEventListener("click", async () => {
      try {
        loader.style.display = "block";
        sensitiveData = [];
        const fetchPromises = detectedSensitiveInfo.map((sensitive) =>
          invokeClearApi("checkSensitive", { sensitive, policy: "amazon" }).then((data) => ({ sensitive, data })),
        );
        sensitiveData = await Promise.all(fetchPromises);
        renderAnalysisTabs(suggestionBox, sensitiveData);
        suggestionBox.style.display = "block";
        positionSuggestionBox();
      } catch (error) {
        suggestionBox.innerHTML = `<div id="suggestionBox">Analysis failed: <strong>${escapeHtml(error?.message || "Unknown error")}</strong></div>`;
        addCloseButton(suggestionBox);
      } finally {
        loader.style.display = "none";
      }
    });
  };

  textarea.addEventListener("input", () => {
    if (textarea._clearDetectionTimer) {
      clearTimeout(textarea._clearDetectionTimer);
    }

    textarea._clearDetectionTimer = setTimeout(async () => {
      const value = textarea.value || "";
      if (!value.trim()) {
        textarea._clearLastSensitiveTexts = [];
        setInputAlertStyle(false);
        suggestionBox.style.display = "none";
        return;
      }

      textarea._clearPendingText = value;
      if (textarea._clearDetectionInFlight) {
        return;
      }

      while (textarea._clearPendingText) {
        const currentValue = textarea._clearPendingText;
        textarea._clearPendingText = "";

        if (textarea._clearLastRequestedText === currentValue) {
          continue;
        }

        textarea._clearLastRequestedText = currentValue;
        textarea._clearDetectionInFlight = true;

        try {
          const detection = await invokeClearApi("getContext", { context: currentValue });
          const sensitiveInfo = Array.isArray(detection?.sensitive_info) ? detection.sensitive_info : [];
          const detectedSensitiveInfo = [...new Set(sensitiveInfo.map((item) => item.entity_type))];

          setInputAlertStyle(detectedSensitiveInfo.length > 0);
          renderDetectionSummary(detectedSensitiveInfo);
        } catch (error) {
          setInputAlertStyle(false);
          renderDetectionSummary([], error?.message || "Unknown error");
        } finally {
          textarea._clearDetectionInFlight = false;
        }
      }
    }, RUFUS_DETECTION_DEBOUNCE_MS);
  });

  if (!window.__clearRufusPositionListenersBound) {
    window.addEventListener("resize", positionSuggestionBox);
    window.addEventListener("scroll", positionSuggestionBox);
    window.__clearRufusPositionListenersBound = true;
  }
}

function scanRufusInput() {
  document.querySelectorAll("#rufus-text-area").forEach(bindRufusInput);
}

scanRufusInput();

const observer = new MutationObserver(() => {
  scanRufusInput();
});
observer.observe(document.body, { childList: true, subtree: true });

document.body.addEventListener("click", (event) => {
  const target = event.target;
  if (!target || !target.classList || !target.classList.contains("clear-toggle")) {
    return;
  }
  const contentId = target.getAttribute("data-id");
  const section = contentId ? document.getElementById(contentId) : null;
  if (!section) {
    return;
  }
  const show = section.style.display === "none";
  section.style.display = show ? "block" : "none";
  if (target.textContent.includes("Refer")) {
    target.textContent = show ? "Collapse the text" : "Refer to original text";
  } else {
    target.textContent = show ? "Collapse the text" : "Detailed explanation";
  }
});
