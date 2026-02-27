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

const GPT_DEFAULT_KNOW_MORE_CONFIG = {
  label: "ID",
  useCase: "identity validation and fraud prevention",
  riskA: "identity theft impact",
  riskB: "cross-context linkage",
  policyFocus: "fraud and compliance processing",
};
let gptKnowMoreConfigCache = null;

async function loadGptKnowMoreConfig() {
  if (gptKnowMoreConfigCache) {
    return gptKnowMoreConfigCache;
  }
  try {
    const response = await fetch(chrome.runtime.getURL("data/know_more_gpt.json"));
    if (!response.ok) {
      throw new Error(`Failed to load GPT preset JSON: ${response.status}`);
    }
    const parsed = await response.json();
    gptKnowMoreConfigCache = parsed && typeof parsed === "object" ? parsed : {};
  } catch (error) {
    console.warn("Failed to load GPT preset config JSON, using defaults:", error);
    gptKnowMoreConfigCache = {};
  }
  return gptKnowMoreConfigCache;
}

function normalizeKnowMoreType(value) {
  const normalized = String(value || "")
    .trim()
    .toUpperCase()
    .replace(/-/g, "_")
    .replace(/\s+/g, "_");
  return normalized || "ID";
}

function countEntityTypes(sensitiveInfoList) {
  const counts = {};
  (Array.isArray(sensitiveInfoList) ? sensitiveInfoList : []).forEach((item) => {
    const key = normalizeKnowMoreType(item?.entity_type || item);
    counts[key] = (counts[key] || 0) + 1;
  });
  return counts;
}

async function getGptPresetKnowMoreData(entityType, policyMatchCount = 1) {
  const allConfigs = await loadGptKnowMoreConfig();
  const normalizedType = normalizeKnowMoreType(entityType);
  const config = allConfigs[normalizedType] || allConfigs.ID || GPT_DEFAULT_KNOW_MORE_CONFIG;
  const label = String(config?.label || normalizedType || "ID");
  const customFacts = Array.isArray(config?.facts) ? config.facts : [];
  const customRisks = Array.isArray(config?.risks) ? config.risks : [];

  const facts = customFacts.length > 0
    ? customFacts.map((item) => ({
      fact: String(item?.fact || "").trim(),
      accessor: String(item?.accessor || "Unknown").trim() || "Unknown",
      reason: String(item?.reason || "Not specified").trim() || "Not specified",
      fact_match: String(item?.fact_match || label).trim() || label,
    })).filter((item) => item.fact)
    : [
      {
        fact: `OpenAI may process ${label} for ${config.useCase}.`,
        accessor: "OpenAI",
        reason: `Needed for ${config.useCase}.`,
        fact_match: label,
      },
      {
        fact: `OpenAI may share ${label} with vendors and service providers that support infrastructure and analytics.`,
        accessor: "Vendors and service providers",
        reason: "Support operations such as hosting, analytics, and security.",
        fact_match: label,
      },
      {
        fact: `OpenAI policy language indicates ${config.policyFocus} can be retained in logs and operational records for safety, abuse prevention, and service reliability.`,
        accessor: "OpenAI operations and safety systems",
        reason: "Operational logs are used to investigate misuse, enforce policy, and maintain reliability.",
        fact_match: label,
      },
    ];

  const risks = customRisks.length > 0
    ? customRisks.map((item) => ({
      risk: String(item?.risk || "").trim(),
      risk_type: String(item?.risk_type || "Disclosure").trim() || "Disclosure",
      explanation: String(item?.explanation || "Not specified").trim() || "Not specified",
    })).filter((item) => item.risk)
    : [
      {
        risk: `${label} can increase ${config.riskA} when combined with usage and account context.`,
        risk_type: "Disclosure",
        explanation: `Policy basis: data may be processed and disclosed to service providers. Knowledge basis: aggregation and disclosure risks increase when data is reused across operational contexts.`,
      },
      {
        risk: `${label} can enable ${config.riskB} if retained or reused beyond the immediate task.`,
        risk_type: "Secondary use",
        explanation: `Policy basis: data may be used for service improvement and operational purposes. Knowledge basis: secondary use can expand exposure surface and reduce user control.`,
      },
      {
        risk: `${label} may increase breach impact because it can be linked with technical and account signals in shared operational environments.`,
        risk_type: "Aggregation",
        explanation: "Policy basis: information may flow through analytics, hosting, and security tooling. Knowledge basis: aggregation risk rises as more correlated identifiers are retained together.",
      },
    ];

  return {
    policy_match_count: Math.max(1, Number(policyMatchCount) || 1),
    facts,
    risks,
  };
}

const style = document.createElement('style');
style.innerHTML = `
  @keyframes spin {
    0% { transform: rotate(0deg); }
    100% { transform: rotate(360deg); }
  }

  .myLoader {
    border: 2px solid #f3f3f3;
    border-top: 2px solid #3498db;
    border-radius: 50%;
    width: 16px;
    height: 16px;
    animation: spin 2s linear infinite;
  }

  .dashboard {
    display: grid;
    grid-template-columns: 1fr 1fr; 
    grid-template-rows: 1fr 1fr; 
    gap: 10px;
    height: 350px;
  }

  .card {
      background-color: #FFF;
      border: 1px solid black;
      border-radius: 8px;
      box-shadow: 0 2px 4px rgba(0,0,0,0.1);
      overflow-y: auto;
      padding: 10px;
  }

  .cardFact {
      grid-column: 1 / 2;
      grid-row: 1 / 3;
  }

  .cardRisk {
      grid-column: 2 / 3;
      grid-row: 1 / 3;
  }

  .cardIncidents {
      grid-column: 2 / 3;
      grid-row: 2 / 3;
  }

  #highlightContent mark {
    background-color: orange;
    color: transparent;
  }

  .tabs {
    display: flex;
    margin-bottom: 10px;
  }

  .tab {
    padding: 5px 10px;
    margin-right: 5px;
    cursor: pointer;
    background-color: #e9e9e9;
    border: 1px solid #ccc;
    border-radius: 4px;
  }

  .tab.active {
    background-color: #000;
    color: #fff;
  }
`;
document.getElementsByTagName('head')[0].appendChild(style);

let sensitiveData = [];
const GPT_DETECTION_DEBOUNCE_MS = 320;

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const renderHighlightedText = (rawValue, sensitiveTexts = []) => {
  let highlightedText = String(rawValue || '').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const uniqueTexts = [...new Set((sensitiveTexts || []).filter(Boolean))].sort((a, b) => b.length - a.length);
  uniqueTexts.forEach((sensitiveText) => {
    highlightedText = highlightedText.replace(
      new RegExp(escapeRegExp(sensitiveText), 'g'),
      (match) => `<mark>${match}</mark>`,
    );
  });
  return highlightedText.replace(/\n/g, '<br>');
};

{
  const addCloseButton = (id) => {
    const suggestionBox = document.getElementById('sgtBox');
    const sBoxDiv = document.getElementById(id);
    if (!sBoxDiv || sBoxDiv.querySelector('.clear-close-btn')) {
      return;
    }
    const closeButton = document.createElement('button');
    closeButton.className = 'clear-close-btn';
    closeButton.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1" stroke-linecap="round" stroke-linejoin="round" class="feather feather-x"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>';
    closeButton.style.position = 'absolute';
    closeButton.style.top = '4px';
    closeButton.style.right = '4px';
    closeButton.style.border = 'none';
    closeButton.style.background = 'transparent';
    closeButton.style.cursor = 'pointer';
    closeButton.style.padding = '0';

    closeButton.addEventListener('click', () => {
      suggestionBox.style.display = 'none';
    });

    sBoxDiv.appendChild(closeButton);
  };

  const highlightMatch = (stringA, stringB) => {
    const escapedStringB = stringB.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(escapedStringB, 'g');
    const highlightedString = stringA.replace(regex, (match) => {
      return `<span style="background-color: orange; border-radius: 4px; padding: 2px 2px 2px 2px;">${match}</span>`;
    });
    return highlightedString;
  }

  const addButton = (suggestionBox, sensitiveSummary, positionAndSizeSuggestionBox, addCloseButton) => {

    const sBoxDiv = document.getElementById('suggestionBox');
    let actionsDiv = document.getElementById('suggestionActions');
    if (!actionsDiv) {
      actionsDiv = document.createElement('div');
      actionsDiv.id = 'suggestionActions';
      actionsDiv.style.display = 'flex';
      actionsDiv.style.alignItems = 'center';
      actionsDiv.style.justifyContent = 'flex-end';
      actionsDiv.style.gap = '8px';
      actionsDiv.style.marginTop = '8px';
      sBoxDiv.appendChild(actionsDiv);
    }
    const suggestionButton = document.createElement('button');
    suggestionButton.innerText = 'Know more...';
    suggestionButton.style.border = 'none';
    suggestionButton.style.background = 'transparent';
    suggestionButton.style.padding = '0';
    suggestionButton.style.color = 'gray';

    actionsDiv.appendChild(suggestionButton);

    suggestionButton.addEventListener('mouseenter', function() {
      this.style.color = 'black';
    });

    suggestionButton.addEventListener('mouseleave', function() {
      this.style.color = 'gray';
    });

    const loader = document.createElement('div');
    loader.className = 'myLoader';
    loader.style.display = 'none';
    loader.style.color = 'blue';
    actionsDiv.appendChild(loader);

    const fetchSensitiveInfo = async (sensitiveSummary) => {
      const fetchPromises = sensitiveSummary.map(async (item) => ({
          sensitive: item.entityType,
          data: await getGptPresetKnowMoreData(item.entityType, item.count),
        }));
    
      const results = await Promise.all(fetchPromises);
      results.forEach(result => {
        sensitiveData.push(result);
      });
      loader.style.display = 'none';

      generateTabs(sensitiveData, addCloseButton);
    };

    suggestionButton.addEventListener('click', async () => {
      try {
        loader.style.display = 'block';
        sensitiveData = [];
        await fetchSensitiveInfo(sensitiveSummary);
      } catch (error) {
        console.error('Error:', error);
      }
      // addCloseButton('sgtBox');
      positionAndSizeSuggestionBox();
    });
  };

  const generateTabs = (data, addCloseButton) => {
    const suggestionBox = document.getElementById('sgtBox');
    let tabHTML = '<div class="tabs">';
    let contentHTML = '';

    data.forEach((item, index) => {
      console.log(item);
      tabHTML += `<div class="tab${index === 0 ? ' active' : ''}" data-index="${index}">${item.sensitive}</div>`;
      contentHTML += `<div class="tab-content" id="tab-content-${index}" style="display: ${index === 0 ? 'block' : 'none'};">`;

      const policyCount = Number.isFinite(Number(item?.data?.policy_match_count))
        ? Number(item.data.policy_match_count)
        : item.data.facts.length;
      let cardHTML = `<div id='cards_title' style="margin-bottom: 8px;">The sensitive information <span style="background-color: orange; border-radius: 4px; padding: 2px 2px 2px 2px;"><strong>${item.sensitive}</strong></span> appears at least <strong>${policyCount}</strong> times in the privacy policy.</div><div class="dashboard">`;
      let cardFact = `<div class="card cardFact"><div "style="font-size: 18px;"><strong>Policy snippets</strong></div>`;
      let cardRisk = `<div class="card cardRisk"><div "style="font-size: 18px;"><strong>Potential risks</strong></div>`;

      item.data.facts.forEach((fact, factIndex) => {
        cardFact += `
          <strong>Data accessor:</strong> ${fact.accessor}<br/>
          <div style="font-size: 14px;"> <strong>Reason:</strong> ${fact.reason}</div>
          <span style="display: inline-block; vertical-align: middle;">
            <svg width="14px" height="14px" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
              <path d="M6 6L18 18M18 18L18 9M18 18L9 18" stroke="#808080" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
            </svg>
          </span>
          <a href="javascript:void(0);" class="togglePolicy" data-id="policy${index}_${factIndex}" style="color: gray; font-size: 14px; line-height: 1.5; text-decoration: none;">Refer to original text</a><br/>
          <span class="policyContent" id="policy${index}_${factIndex}" style="display: none; color: gray; font-size: 14px; line-height: 1.5; padding-left: 20px;">
            ${highlightMatch(fact.fact, fact.fact_match)}
          </span>
        `;
      });
      cardFact += `</div>`;

      item.data.risks.forEach((risk, riskIndex) => {
        cardRisk += `
          <span style="background-color: red; color: white; border-radius: 4px; padding: 2px 2px 2px 2px; font-weight: bold;">${risk.risk_type}</span><br/>
          ${risk.risk}<br/>
          <span style="display: inline-block; vertical-align: middle;">
            <svg width="14px" height="14px" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
              <path d="M6 6L18 18M18 18L18 9M18 18L9 18" stroke="#808080" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
            </svg>
          </span>
          <a href="javascript:void(0);" class="toggleRisk" data-id="riskExp${index}_${riskIndex}" style="color: gray; font-size: 14px; line-height: 1.5; text-decoration: none;">Detailed explanation</a><br/>
          <span class="riskContent" id="riskExp${index}_${riskIndex}" style="display: none; color: gray; font-size: 14px; line-height: 1.5; padding-left: 20px;">
            ${risk.explanation}
          </span>
        `;
      });
      cardRisk += `</div>`;

      cardHTML += cardFact + cardRisk;
      cardHTML += '</div>';
      contentHTML += cardHTML;
      contentHTML += '</div>';
    });

    tabHTML += '</div>';
    suggestionBox.innerHTML = tabHTML + contentHTML;

    const tabs = document.querySelectorAll('.tab');
    const tabContents = document.querySelectorAll('.tab-content');

    tabs.forEach(tab => {
      tab.addEventListener('click', () => {
        const index = tab.getAttribute('data-index');
        tabs.forEach(t => t.classList.remove('active'));
        tab.classList.add('active');

        tabContents.forEach(content => {
          content.style.display = 'none';
        });
        document.getElementById(`tab-content-${index}`).style.display = 'block';
      });
    });

    addCloseButton('sgtBox');
  };

  const bindPromptDiv = (div) => {
    if (!div || div.dataset.clearBound === "1") {
      return;
    }
    div.dataset.clearBound = "1";

    let suggestionBox;
    if (!document.getElementById('sgtBox')) {
      suggestionBox = document.createElement('div');
      suggestionBox.id = 'sgtBox';
      suggestionBox.style.position = 'absolute';
      suggestionBox.style.backgroundColor = '#e9e9e9';
      suggestionBox.style.border = '1px solid #ccc';
      suggestionBox.style.borderRadius = '8px';
      suggestionBox.style.padding = '10px';
      suggestionBox.style.marginTop = '-1em';
      suggestionBox.style.zIndex = '1000';
      suggestionBox.style.overflow = 'auto';
      suggestionBox.style.display = 'none';
      document.body.appendChild(suggestionBox);
    } else {
      suggestionBox = document.getElementById('sgtBox');
    }

    const positionAndSizeSuggestionBox = () => {
      const rect = div.getBoundingClientRect();
      suggestionBox.style.width = `${rect.width}px`;
      suggestionBox.style.top = `${window.scrollY + rect.top - suggestionBox.offsetHeight}px`;
      suggestionBox.style.left = `${window.scrollX + rect.left}px`;
    };

    positionAndSizeSuggestionBox();

    div.style.position = 'relative';
    div.style.background = 'transparent';
    div.style.zIndex = '2';

    div.addEventListener('input', () => {
      let highlightDiv;
      if (!document.getElementById('highlightContent')) {
        highlightDiv = document.createElement('div');
        highlightDiv.setAttribute('id', 'highlightContent');
        highlightDiv.style.position = 'absolute';
        highlightDiv.style.top = '16px';
        highlightDiv.style.left = '0';
        highlightDiv.style.width = '100%';
        highlightDiv.style.height = '100%';
        highlightDiv.style.zIndex = '1';
        highlightDiv.style.color = 'transparent';
        highlightDiv.style.whiteSpace = 'pre-wrap';
        highlightDiv.style.wordWrap = 'break-word';
        highlightDiv.style.overflowWrap = 'break-word';
        highlightDiv.style.pointerEvents = 'none';
        highlightDiv.style.boxSizing = 'border-box';

        const container = div.parentNode;
        container.style.position = 'relative';
        container.appendChild(highlightDiv);
      } else {
        highlightDiv = document.getElementById('highlightContent');
      }

      const computedStyles = window.getComputedStyle(div);
      highlightDiv.style.padding = computedStyles.padding;
      highlightDiv.style.fontFamily = computedStyles.fontFamily;
      highlightDiv.style.fontSize = computedStyles.fontSize;
      highlightDiv.style.fontWeight = computedStyles.fontWeight;
      highlightDiv.style.lineHeight = computedStyles.lineHeight;
      highlightDiv.style.letterSpacing = computedStyles.letterSpacing;
      highlightDiv.style.textIndent = computedStyles.textIndent;
      highlightDiv.style.textTransform = computedStyles.textTransform;
      highlightDiv.style.borderRadius = computedStyles.borderRadius;

      if (div._clearDetectionTimer) {
        clearTimeout(div._clearDetectionTimer);
      }
      div._clearDetectionTimer = setTimeout(async () => {
        const value = div.innerText;
        const previousSensitiveTexts = Array.isArray(div._clearLastSensitiveTexts)
          ? div._clearLastSensitiveTexts
          : [];
        // Repaint immediately with previous detections so unchanged PII highlights stay stable while typing.
        highlightDiv.innerHTML = renderHighlightedText(value, previousSensitiveTexts);

        if (!value.trim()) {
          suggestionBox.style.display = 'none';
          div._clearLastSensitiveTexts = [];
          highlightDiv.innerHTML = '';
          return;
        }
        div._clearPendingText = value;

        if (div._clearDetectionInFlight) {
          return;
        }

        while (div._clearPendingText) {
          const currentValue = div._clearPendingText;
          div._clearPendingText = '';
          if (div._clearLastRequestedText === currentValue) {
            continue;
          }
          div._clearLastRequestedText = currentValue;
          div._clearDetectionInFlight = true;

          try {
            const detection = await invokeClearApi("getContext", { context: currentValue });
            const sensitiveInfo = Array.isArray(detection?.sensitive_info) ? detection.sensitive_info : [];
            const entityTypeCounts = countEntityTypes(sensitiveInfo);
            const detectedSensitiveInfo = Object.keys(entityTypeCounts);
            const sensitiveSummary = detectedSensitiveInfo.map((entityType) => ({
              entityType,
              count: entityTypeCounts[entityType],
            }));

            if (sensitiveSummary.length > 0) {
              suggestionBox.innerHTML = `<div id="suggestionBox">You input sensitive information: <strong>${detectedSensitiveInfo.join(', ')}</strong></div>`;
              addButton(suggestionBox, sensitiveSummary, positionAndSizeSuggestionBox, addCloseButton);
              suggestionBox.style.display = 'block';
            } else {
              suggestionBox.style.display = 'none';
            }

            const uniqueTexts = [...new Set(sensitiveInfo.map((item) => item.text).filter(Boolean))]
              .sort((a, b) => b.length - a.length);
            div._clearLastSensitiveTexts = uniqueTexts;
            const highlightedText = renderHighlightedText(currentValue, uniqueTexts);
            highlightDiv.innerHTML = highlightedText;
            document.getElementById('highlightContent').innerHTML = highlightedText;
            addCloseButton('sgtBox');
            positionAndSizeSuggestionBox();
          } catch (error) {
            suggestionBox.innerHTML = `<div id="suggestionBox">Local PII detection failed: <strong>${(error?.message || 'Unknown error').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</strong></div>`;
            suggestionBox.style.display = 'block';
            highlightDiv.innerHTML = renderHighlightedText(currentValue, previousSensitiveTexts);
            addCloseButton('sgtBox');
            positionAndSizeSuggestionBox();
          } finally {
            div._clearDetectionInFlight = false;
          }
        }
      }, GPT_DETECTION_DEBOUNCE_MS);
    });

    if (!window.__clearGPTPositionListenersBound) {
      window.addEventListener('resize', positionAndSizeSuggestionBox);
      window.addEventListener('scroll', positionAndSizeSuggestionBox);
      window.__clearGPTPositionListenersBound = true;
    }
  };

  document.querySelectorAll("#prompt-textarea").forEach(bindPromptDiv);

  const observer = new MutationObserver(() => {
    document.querySelectorAll("#prompt-textarea").forEach(bindPromptDiv);
  });
  observer.observe(document.body, { childList: true, subtree: true });
}

document.body.addEventListener('click', function(event) {
  if (event.target.classList.contains('togglePolicy')) {
    var policyId = event.target.getAttribute('data-id');
    var policyContent = document.getElementById(policyId);
    if (policyContent.style.display === "none") {
      policyContent.style.display = "block";
      event.target.innerText = "Collapse the text";
    } else {
      policyContent.style.display = "none";
      event.target.innerText = "Refer to original text";
    }
  }

  if (event.target.classList.contains('toggleRisk')) {
    var riskId = event.target.getAttribute('data-id');
    var riskContent = document.getElementById(riskId);
    if (riskContent.style.display === "none") {
      riskContent.style.display = "block";
      event.target.innerText = "Collapse the text";
    } else {
      riskContent.style.display = "none";
      event.target.innerText = "Detailed explanation";
    }
  }
});
