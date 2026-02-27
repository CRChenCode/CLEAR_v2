// 全局变量来存储当前的高亮颜色
let currentHighlightColor = 'yellow';
let globalSensitiveData;
const GEMINI_INPUT_SELECTOR = 'div[jsname="ZeIRi"][contenteditable="true"]';
const GEMINI_SUBMIT_SELECTOR = 'button[jsname="LgbsSe"][aria-label="Submit"]';
const GEMINI_INTERCEPT_POPUP_ID = 'clearGeminiInterceptPopup';
let allowNextGeminiSend = false;
let isGeminiInterceptionRunning = false;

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

const GEMINI_DEFAULT_KNOW_MORE_CONFIG = {
  label: "ID",
  useCase: "security, abuse prevention, and legal compliance",
  riskA: "identity theft impact",
  riskB: "high-sensitivity disclosure",
  policyFocus: "identity and compliance processing",
};
let geminiKnowMoreConfigCache = null;

async function loadGeminiKnowMoreConfig() {
  if (geminiKnowMoreConfigCache) {
    return geminiKnowMoreConfigCache;
  }
  try {
    const response = await fetch(chrome.runtime.getURL("data/know_more_gemini.json"));
    if (!response.ok) {
      throw new Error(`Failed to load Gemini preset JSON: ${response.status}`);
    }
    const parsed = await response.json();
    geminiKnowMoreConfigCache = parsed && typeof parsed === "object" ? parsed : {};
  } catch (error) {
    console.warn("Failed to load Gemini preset config JSON, using defaults:", error);
    geminiKnowMoreConfigCache = {};
  }
  return geminiKnowMoreConfigCache;
}

function normalizeGeminiKnowMoreType(value) {
  const normalized = String(value || "")
    .trim()
    .toUpperCase()
    .replace(/-/g, "_")
    .replace(/\s+/g, "_");
  return normalized || "ID";
}

function countGeminiEntityTypes(sensitiveInfoList) {
  const counts = {};
  (Array.isArray(sensitiveInfoList) ? sensitiveInfoList : []).forEach((item) => {
    const key = normalizeGeminiKnowMoreType(item?.entity_type || item);
    counts[key] = (counts[key] || 0) + 1;
  });
  return counts;
}

async function getGeminiPresetKnowMoreData(entityType, policyMatchCount = 1) {
  const allConfigs = await loadGeminiKnowMoreConfig();
  const normalizedType = normalizeGeminiKnowMoreType(entityType);
  const config = allConfigs[normalizedType] || allConfigs.ID || GEMINI_DEFAULT_KNOW_MORE_CONFIG;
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
        fact: `Google may process ${label} for ${config.useCase}.`,
        accessor: "Google",
        reason: `Needed for ${config.useCase}.`,
        fact_match: label,
      },
      {
        fact: `Google may allow authorized reviewers or service providers to access ${label} for quality and safety operations.`,
        accessor: "Google reviewers / service providers",
        reason: "Support quality review, security monitoring, and infrastructure operations.",
        fact_match: label,
      },
      {
        fact: `Google policy statements indicate ${config.policyFocus} may appear in retained operational data for reliability, abuse prevention, and service improvement.`,
        accessor: "Google operational systems",
        reason: "Operational records are used for reliability engineering, security investigation, and product iteration.",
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
        risk: `${label} can increase ${config.riskA} when linked with conversation and usage context.`,
        risk_type: "Disclosure",
        explanation: `Policy basis: data may be used for service operation and shared with reviewers/providers where applicable. Knowledge basis: disclosure and aggregation risks grow with broader access paths.`,
      },
      {
        risk: `${label} can enable ${config.riskB} under retention and product-improvement reuse flows.`,
        risk_type: "Secondary use",
        explanation: `Policy basis: data can support quality improvement and system operations. Knowledge basis: secondary use can extend exposure duration and weaken purpose limitation.`,
      },
      {
        risk: `${label} can increase downstream inference risk when operational logs, account context, and reviewer-access paths are combined.`,
        risk_type: "Aggregation",
        explanation: "Policy basis: data may move through quality, safety, and infrastructure processes. Knowledge basis: aggregation risk rises when multiple identifiers are correlated across systems.",
      },
    ];

  return {
    policy_match_count: Math.max(1, Number(policyMatchCount) || 1),
    facts,
    risks,
  };
}

function getGeminiInputElement() {
  return document.querySelector(GEMINI_INPUT_SELECTOR);
}

function setGeminiInputValue(inputElement, value) {
  if (!inputElement) {
    return;
  }
  inputElement.focus();
  inputElement.textContent = value;
  try {
    inputElement.dispatchEvent(new InputEvent('input', { bubbles: true, data: value, inputType: 'insertText' }));
  } catch (error) {
    inputElement.dispatchEvent(new Event('input', { bubbles: true }));
  }
}

function triggerGeminiSend(inputElement) {
  if (!inputElement) {
    return;
  }
  inputElement.focus();
  const keyboardOptions = {
    key: 'Enter',
    code: 'Enter',
    keyCode: 13,
    which: 13,
    bubbles: true,
  };
  inputElement.dispatchEvent(new KeyboardEvent('keydown', keyboardOptions));
  inputElement.dispatchEvent(new KeyboardEvent('keyup', keyboardOptions));
}

function hideGeminiInput(inputElement) {
  if (!inputElement) {
    return;
  }
  if (typeof inputElement.dataset.clearOriginalDisplay === 'undefined') {
    inputElement.dataset.clearOriginalDisplay = inputElement.style.display || '';
  }
  inputElement.style.display = 'none';
}

function showGeminiInput(inputElement) {
  if (!inputElement) {
    return;
  }
  if (typeof inputElement.dataset.clearOriginalDisplay !== 'undefined') {
    inputElement.style.display = inputElement.dataset.clearOriginalDisplay;
  } else {
    inputElement.style.display = '';
  }
}

function getGeminiSubmitButton() {
  return document.querySelector(GEMINI_SUBMIT_SELECTOR);
}

function getCurrentEmailElement() {
  return document.querySelector('.a3s.aiL');
}

function clearSensitiveHighlight() {
  const targetElement = getCurrentEmailElement();
  if (targetElement && globalSensitiveData?.sensitive_info?.length) {
    removeHighlight(targetElement, globalSensitiveData.sensitive_info);
  }
}

function removeGeminiInterceptPopup() {
  const existingPopup = document.getElementById(GEMINI_INTERCEPT_POPUP_ID);
  if (existingPopup) {
    existingPopup.remove();
  }
}

function teardownGeminiInterceptPopup() {
  clearSensitiveHighlight();
  removeGeminiInterceptPopup();
}

async function fetchGeminiKnowMoreData(sensitiveInfo) {
  const entityTypeCounts = countGeminiEntityTypes(sensitiveInfo);
  const fetchPromises = Object.keys(entityTypeCounts).map(async (entityType) => {
    const data = await getGeminiPresetKnowMoreData(entityType, entityTypeCounts[entityType]);
    return { entityType, count: entityTypeCounts[entityType], data };
  });
  return Promise.all(fetchPromises);
}

function buildGeminiKnowMoreContent(details, idPrefix) {
  const wrapper = document.createElement('div');
  if (!details || details.length === 0) {
    wrapper.textContent = 'No detailed policy/risk information available.';
    return wrapper;
  }

  let tabHTML = '<div class="tabs">';
  let contentHTML = '';

  details.forEach((item, index) => {
    tabHTML += `<div class="tab${index === 0 ? ' active' : ''}" data-index="${index}">${item.entityType}</div>`;
    contentHTML += `<div class="tab-content" id="${idPrefix}-tab-content-${index}" style="display: ${index === 0 ? 'block' : 'none'};">`;

    const policyCount = Number.isFinite(Number(item?.data?.policy_match_count))
      ? Number(item.data.policy_match_count)
      : (item?.data?.facts || []).length;

    let cardHTML = `<div id='cards_title' style="margin-bottom: 8px;">The sensitive information <span style="background-color: orange; border-radius: 4px; padding: 2px 2px 2px 2px;"><strong>${item.entityType}</strong></span> appears at least <strong>${policyCount}</strong> times in the privacy policy.</div><div class="dashboard">`;
    let cardFact = `<div class="card cardFact"><div "style="font-size: 18px;"><strong>Policy snippets</strong></div>`;
    let cardRisk = `<div class="card cardRisk"><div "style="font-size: 18px;"><strong>Potential risks</strong></div>`;

    (item?.data?.facts || []).forEach((fact, factIndex) => {
      cardFact += `
        <strong>Data accessor:</strong> ${fact.accessor}<br/>
        <div style="font-size: 14px;"><strong>Reason:</strong> ${fact.reason}</div>
        <a href="javascript:void(0);" class="togglePolicy" data-id="${idPrefix}-policy${index}_${factIndex}" style="color: gray; font-size: 14px; line-height: 1.5; text-decoration: none;">Refer to original text</a><br/>
        <span class="policyContent" id="${idPrefix}-policy${index}_${factIndex}" style="display: none; color: gray; font-size: 14px; line-height: 1.5; padding-left: 20px;">
          ${highlightMatch(fact.fact || '', fact.fact_match || '')}
        </span>
      `;
    });
    if ((item?.data?.facts || []).length === 0) {
      cardFact += '<div style="margin-top: 8px;">No policy snippets returned.</div>';
    }
    cardFact += `</div>`;

    (item?.data?.risks || []).forEach((risk, riskIndex) => {
      cardRisk += `
        <span style="background-color: red; color: white; border-radius: 4px; padding: 2px 2px 2px 2px; font-weight: bold;">${risk.risk_type}</span><br/>
        ${risk.risk}<br/>
        <a href="javascript:void(0);" class="toggleRisk" data-id="${idPrefix}-riskExp${index}_${riskIndex}" style="color: gray; font-size: 14px; line-height: 1.5; text-decoration: none;">Detailed explanation</a><br/>
        <span class="riskContent" id="${idPrefix}-riskExp${index}_${riskIndex}" style="display: none; color: gray; font-size: 14px; line-height: 1.5; padding-left: 20px;">
          ${risk.explanation || ''}
        </span>
      `;
    });
    if ((item?.data?.risks || []).length === 0) {
      cardRisk += '<div style="margin-top: 8px;">No risk analysis returned.</div>';
    }
    cardRisk += `</div>`;

    cardHTML += cardFact + cardRisk;
    cardHTML += '</div>';
    contentHTML += cardHTML;
    contentHTML += '</div>';
  });

  tabHTML += '</div>';
  wrapper.innerHTML = tabHTML + contentHTML;

  const tabs = wrapper.querySelectorAll('.tab');
  const tabContents = wrapper.querySelectorAll('.tab-content');
  tabs.forEach((tab) => {
    tab.addEventListener('click', () => {
      const index = tab.getAttribute('data-index');
      tabs.forEach((t) => t.classList.remove('active'));
      tab.classList.add('active');
      tabContents.forEach((content) => {
        content.style.display = 'none';
      });
      const activePanel = wrapper.querySelector(`#${idPrefix}-tab-content-${index}`);
      if (activePanel) {
        activePanel.style.display = 'block';
      }
    });
  });

  return wrapper;
}

function showGeminiInterceptPopup(anchorElement, sensitiveInfo, onContinue) {
  removeGeminiInterceptPopup();
  const anchorRect = anchorElement?.getBoundingClientRect?.();
  const popup = document.createElement('div');
  popup.id = GEMINI_INTERCEPT_POPUP_ID;
  popup.style.position = 'fixed';
  popup.style.right = '16px';
  popup.style.bottom = '16px';
  popup.style.width = '320px';
  popup.style.backgroundColor = '#f2f2f2';
  popup.style.border = '1px solid #c8c8c8';
  popup.style.borderRadius = '10px';
  popup.style.padding = '12px';
  popup.style.zIndex = '999999';
  popup.style.boxShadow = '0 6px 16px rgba(0, 0, 0, 0.15)';
  if (anchorRect) {
    popup.style.right = `${Math.max(16, window.innerWidth - anchorRect.right)}px`;
    popup.style.bottom = `${Math.max(16, window.innerHeight - anchorRect.top + 8)}px`;
  }
  const compactPosition = {
    right: popup.style.right || '16px',
    bottom: popup.style.bottom || '16px',
  };

  const switchToCompactView = () => {
    popup.style.width = '320px';
    popup.style.maxHeight = 'none';
    popup.style.top = '';
    popup.style.left = '';
    popup.style.transform = '';
    popup.style.right = compactPosition.right;
    popup.style.bottom = compactPosition.bottom;
  };

  const switchToKnowMoreView = () => {
    popup.style.width = 'min(920px, 92vw)';
    popup.style.maxHeight = '84vh';
    popup.style.top = '8%';
    popup.style.left = '50%';
    popup.style.transform = 'translateX(-50%)';
    popup.style.right = '';
    popup.style.bottom = '';
  };

  const title = document.createElement('div');
  title.textContent = 'Sensitive information detected in this email';
  title.style.fontSize = '14px';
  title.style.fontWeight = '600';
  title.style.marginBottom = '8px';

  const closeButton = document.createElement('button');
  closeButton.innerHTML = '&times;';
  closeButton.style.position = 'absolute';
  closeButton.style.top = '6px';
  closeButton.style.right = '10px';
  closeButton.style.border = 'none';
  closeButton.style.background = 'transparent';
  closeButton.style.cursor = 'pointer';
  closeButton.style.fontSize = '18px';
  closeButton.style.lineHeight = '1';
  closeButton.addEventListener('click', () => {
    teardownGeminiInterceptPopup();
  });

  const entityTypes = [...new Set((sensitiveInfo || []).map((item) => item.entity_type).filter(Boolean))];
  const details = document.createElement('div');
  details.style.fontSize = '13px';
  details.style.marginBottom = '10px';
  details.textContent = entityTypes.length > 0
    ? `Types: ${entityTypes.join(', ')}`
    : 'Types: Unknown';

  const actions = document.createElement('div');
  actions.style.display = 'flex';
  actions.style.justifyContent = 'space-between';
  actions.style.gap = '8px';
  actions.style.alignItems = 'center';

  let knowMoreDetailsCache = null;
  let isKnowMoreView = false;
  const contentContainer = document.createElement('div');
  const summaryContainer = document.createElement('div');
  summaryContainer.appendChild(details);
  contentContainer.appendChild(summaryContainer);

  const knowMoreContainer = document.createElement('div');
  knowMoreContainer.style.display = 'none';
  knowMoreContainer.style.maxHeight = '380px';
  knowMoreContainer.style.overflow = 'auto';
  contentContainer.appendChild(knowMoreContainer);

  const idPrefix = `clearGeminiIntercept-${Date.now()}`;
  const knowMoreButton = document.createElement('button');
  knowMoreButton.textContent = 'Know More...';
  knowMoreButton.style.border = 'none';
  knowMoreButton.style.background = 'transparent';
  knowMoreButton.style.color = 'gray';
  knowMoreButton.style.padding = '0';
  knowMoreButton.style.cursor = 'pointer';
  knowMoreButton.addEventListener('mouseenter', function() {
    this.style.color = 'black';
  });
  knowMoreButton.addEventListener('mouseleave', function() {
    this.style.color = 'gray';
  });
  knowMoreButton.addEventListener('click', async () => {
    if (isKnowMoreView) {
      isKnowMoreView = false;
      knowMoreButton.textContent = 'Know More...';
      summaryContainer.style.display = 'block';
      knowMoreContainer.style.display = 'none';
      switchToCompactView();
      return;
    }

    try {
      knowMoreButton.textContent = 'Loading...';
      knowMoreButton.style.pointerEvents = 'none';
      if (!knowMoreDetailsCache) {
        knowMoreDetailsCache = await fetchGeminiKnowMoreData(sensitiveInfo);
      }
      knowMoreContainer.innerHTML = '';
      knowMoreContainer.appendChild(buildGeminiKnowMoreContent(knowMoreDetailsCache, idPrefix));
      summaryContainer.style.display = 'none';
      knowMoreContainer.style.display = 'block';
      knowMoreButton.textContent = 'Back';
      isKnowMoreView = true;
      switchToKnowMoreView();
    } catch (error) {
      console.error('Failed to load know more details:', error);
      knowMoreButton.textContent = 'Know More...';
      isKnowMoreView = false;
      switchToCompactView();
    } finally {
      knowMoreButton.style.pointerEvents = 'auto';
    }
  });

  const cancelButton = document.createElement('button');
  cancelButton.textContent = 'Cancel';
  cancelButton.style.border = '1px solid #bbb';
  cancelButton.style.background = '#fff';
  cancelButton.style.padding = '6px 10px';
  cancelButton.style.borderRadius = '6px';
  cancelButton.style.cursor = 'pointer';
  cancelButton.addEventListener('click', () => {
    teardownGeminiInterceptPopup();
  });

  const continueButton = document.createElement('button');
  continueButton.textContent = 'Continue';
  continueButton.style.border = '1px solid #000';
  continueButton.style.background = '#000';
  continueButton.style.color = '#fff';
  continueButton.style.padding = '6px 10px';
  continueButton.style.borderRadius = '6px';
  continueButton.style.cursor = 'pointer';
  continueButton.addEventListener('click', () => {
    teardownGeminiInterceptPopup();
    onContinue();
  });

  const rightActions = document.createElement('div');
  rightActions.style.display = 'flex';
  rightActions.style.gap = '8px';
  rightActions.appendChild(cancelButton);
  rightActions.appendChild(continueButton);

  actions.appendChild(knowMoreButton);
  actions.appendChild(rightActions);
  popup.appendChild(title);
  popup.appendChild(closeButton);
  popup.appendChild(contentContainer);
  popup.appendChild(actions);
  document.body.appendChild(popup);
}

function continueGeminiSend() {
  const submitButton = getGeminiSubmitButton();
  if (!submitButton) {
    return;
  }
  allowNextGeminiSend = true;
  submitButton.click();
}

function runGeminiSendInterception(triggerElement) {
  if (isGeminiInterceptionRunning) {
    return;
  }

  const targetElement = getCurrentEmailElement();
  if (!targetElement) {
    continueGeminiSend();
    return;
  }

  isGeminiInterceptionRunning = true;
  annotateSensitiveInfo(targetElement)
    .then((data) => {
      if (data?.sensitive_info?.length > 0) {
        showGeminiInterceptPopup(triggerElement, data.sensitive_info, continueGeminiSend);
      } else {
        continueGeminiSend();
      }
    })
    .catch(() => {
      continueGeminiSend();
    })
    .finally(() => {
      isGeminiInterceptionRunning = false;
    });
}

function handleGeminiSubmitClick(event) {
  const submitButton = event.target?.closest?.(GEMINI_SUBMIT_SELECTOR);
  if (!submitButton) {
    return;
  }

  if (allowNextGeminiSend) {
    allowNextGeminiSend = false;
    return;
  }

  const geminiInputElement = getGeminiInputElement();
  const prompt = geminiInputElement?.textContent?.trim();
  if (!prompt) {
    return;
  }

  event.preventDefault();
  event.stopImmediatePropagation();
  runGeminiSendInterception(submitButton);
}

function handleGeminiInputEnterKey(event) {
  const inputElement = event.target?.closest?.(GEMINI_INPUT_SELECTOR);
  if (!inputElement) {
    return;
  }
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing) {
    return;
  }

  const prompt = inputElement.textContent?.trim();
  if (!prompt) {
    return;
  }

  event.preventDefault();
  event.stopImmediatePropagation();
  runGeminiSendInterception(inputElement);
}

/**
 * Annotates sensitive information in the target element by fetching context data from a server.
 * @param {Element} targetElement - The DOM element containing the text to be checked.
 */
function annotateSensitiveInfo(targetElement) {
  const contextData = { context: targetElement.innerText };

  return invokeClearApi("getContext", contextData)
  .then(data => {
    console.log('Success:', data);
    globalSensitiveData = data;
    if (data.sensitive_info && data.sensitive_info.length > 0) {
      console.log('Sensitive information detected:', data.sensitive_info);
      highlightSensitiveInfo(targetElement, data.sensitive_info);
    } else {
      console.log('No sensitive information detected');
    }
    return data;
  })
  .catch((error) => {
    console.error('Error:', error);
    return null;
  });
}

function handleClick(event) {}

/**
 * Highlights sensitive information within a DOM element by wrapping it with a span element.
 * When the highlighted text is clicked, it changes its background color to orange and resets others to yellow.
 * If a tab with a corresponding entity type exists (based on tab text content), it also triggers the tab click.
 * @param {Element} element - The DOM element containing the text to be highlighted.
 * @param {Array} sensitiveInfo - An array of sensitive information objects.
 */
function highlightSensitiveInfo(element, sensitiveInfo) {
  const normalizeEntityLabel = (value) => String(value || '').trim().toLowerCase().replace(/[\s_-]+/g, '');
  let innerHTML = element.innerHTML;

  sensitiveInfo.forEach(info => {
    const sensitiveText = info.text;
    const entityTypeClass = `entity-${info.entity_type}`;
    if (!sensitiveText.includes("unsubscribe")) {
      const escapedText = escapeRegExp(sensitiveText);
      const highlightedText = `<span class="highlight-sensitive ${entityTypeClass}" style="background-color: yellow; cursor: pointer;">${sensitiveText}</span>`;
      innerHTML = innerHTML.replace(new RegExp(escapedText, 'g'), highlightedText);
    }
  });

  element.innerHTML = innerHTML;

  // Add event listener for click event to change the color to orange and reset others to yellow
  const highlightElements = element.querySelectorAll('.highlight-sensitive');
  highlightElements.forEach(el => {
    el.addEventListener('click', function() {
      // Reset all highlights to yellow
      highlightElements.forEach(item => {
        item.style.backgroundColor = 'yellow';
      });
      // Set the clicked one to orange
      this.style.backgroundColor = 'orange';

      // Get the entity type from the element's class
      const classes = Array.from(this.classList);
      const entityTypeClass = classes.find(cls => cls.startsWith('entity-'));
      if (entityTypeClass) {
        const entityType = entityTypeClass.replace('entity-', '');
        const normalizedEntityType = normalizeEntityLabel(entityType);

        // Find the corresponding tab by matching its text content with the entity type
        const tabs = document.querySelectorAll('.tab');
        tabs.forEach(tab => {
          const normalizedTabText = normalizeEntityLabel(tab.textContent);
          if (normalizedTabText === normalizedEntityType) {
            tab.click(); // Trigger the tab click event if the text matches the entity type
          }
        });
      }
    });
  });
}

/**
 * Escapes special characters in a string to use in a regular expression.
 * @param {string} string - The string to escape.
 * @returns {string} - The escaped string.
 */
function escapeRegExp(string) {
  return string.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); // $& means the whole matched string
}

/**
 * Removes the highlight from the sensitive information within a DOM element.
 * @param {Element} element - The DOM element containing the highlighted text.
 */
function removeHighlight(element, sensitiveInfo) {
  let innerHTML = element.innerHTML;

  sensitiveInfo.forEach(info => {
    const sensitiveText = info.text;
    const entityTypeClass = `entity-${info.entity_type}`;
    if (!sensitiveText.includes("unsubscribe")) {
      // 将高亮的HTML代码转换为原始文本
      const escapedText = escapeRegExp(sensitiveText);
      const highlightedTextRegex = new RegExp(`<span class="highlight-sensitive ${entityTypeClass}" style="background-color: yellow; cursor: pointer;">${escapedText}</span>`, 'g');
      innerHTML = innerHTML.replace(highlightedTextRegex, sensitiveText);
    }
  });

  element.innerHTML = innerHTML;
}

/**
 * Adds a custom input field next to the specified jsname element.
 * @param {Element} jsnameElement - The DOM element to place the input field next to.
 */
function addMyInput(jsnameElement) {
  const existingInput = document.getElementById('myInputField');
  if (existingInput) {
    const wrapper = existingInput.closest('.input-wrapper');
    if (wrapper) {
      wrapper.style.display = 'block';
    }
    existingInput.style.display = 'block';
    return;
  }

  const inputField = document.createElement('input');
  inputField.id = "myInputField";
  inputField.type = 'text';
  inputField.placeholder = 'My input field';
  inputField.style.width = '90%';
  inputField.style.padding = '16px';
  inputField.style.borderRadius = '12px';
  inputField.style.border = '0px';
  inputField.style.backgroundColor = '#F5F7FA';
  inputField.style.fontSize = '16px';
  inputField.style.color = '#444';

  const parentElement = jsnameElement.parentElement;
  const wrapperDiv = document.createElement('div');
  wrapperDiv.className = 'input-wrapper';
  wrapperDiv.appendChild(inputField);

  if (parentElement) {
    if (jsnameElement.nextSibling) {
      parentElement.insertBefore(wrapperDiv, jsnameElement.nextSibling);
    } else {
      parentElement.appendChild(wrapperDiv);
    }
  }

  inputField.addEventListener('keypress', function(event) {
    if (event.key === 'Enter') {
      event.preventDefault();
      const geminiInputElement = getGeminiInputElement();
      if (geminiInputElement) {
        showGeminiInput(geminiInputElement);
        setGeminiInputValue(geminiInputElement, inputField.value);
        hideGeminiInput(geminiInputElement);
      }
      const targetElement = document.querySelector('.a3s.aiL');
      if (targetElement) {
        annotateSensitiveInfo(targetElement).then(data => {
          if (data && data.sensitive_info && data.sensitive_info.length > 0) {
            showPopup(inputField, data.sensitive_info);
          }
        });
      } else {
        console.log('Target element not found');
      }
    }
  });
}

/**
 * Replaces the jsname element by hiding it and adding a custom input field.
 */
function replaceJsnameElement() {
  const geminiInputElement = getGeminiInputElement();
  if (geminiInputElement) {
    hideGeminiInput(geminiInputElement);
    addMyInput(geminiInputElement);
  }
}

function observeDOMChanges() {}

/**
 * Initializes the script by adding event listeners to "Ask Gemini" buttons and observing DOM changes.
 */
window.addEventListener('load', () => {
  document.addEventListener('click', handleGeminiSubmitClick, true);
  document.addEventListener('keydown', handleGeminiInputEnterKey, true);
});

const highlightMatch = (stringA, stringB) => {
  const escapedStringB = stringB.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const regex = new RegExp(escapedStringB, 'g');
  const highlightedString = stringA.replace(regex, (match) => {
    return `<span style="background-color: orange; border-radius: 4px; padding: 2px 2px 2px 2px;">${match}</span>`;
  });
  return highlightedString;
}

/**
 * Shows a popup window with a message about sensitive information above the specified input field.
 * @param {Element} inputField - The input field element to position the popup above.
 * @param {Array} sensitiveInfo - An array of sensitive information objects.
 */
function showPopup(inputField, sensitiveInfo) {
  const rect = inputField.getBoundingClientRect();
  
  // Create popup elements
  const popup = document.createElement('div');
  popup.id = 'sgtBox';
  popup.style.position = 'absolute';
  popup.style.left = `${rect.left}px`;
  popup.style.width = `${rect.width * 0.92}px`; // Match the width of the input field
  popup.style.backgroundColor = '#e9e9e9';
  popup.style.padding = '10px';
  popup.style.border = '1px solid #ccc';
  popup.style.borderRadius = '8px';
  popup.style.zIndex = '1000';
  popup.style.fontSize = '14px';

  const popupText = document.createElement('p');
  popupText.innerText = 'Sensitive information in this email:';
  popupText.style.margin = '0';
  popupText.style.paddingRight = '20px';

  const uniqueEntityTypes = new Set();
  sensitiveInfo.forEach(info => {
    if (!uniqueEntityTypes.has(info.entity_type)) {
      uniqueEntityTypes.add(info.entity_type);
      popupText.innerHTML += ` <strong>${info.entity_type}</strong>;`;
    }
  });

  const closeBtn = document.createElement('span');
  closeBtn.innerHTML = '&times;';
  closeBtn.style.position = 'absolute';
  closeBtn.style.top = '5px';
  closeBtn.style.right = '10px';
  closeBtn.style.cursor = 'pointer';
  closeBtn.addEventListener('click', () => {
    document.body.removeChild(popup);
    const targetElement = document.querySelector('.a3s.aiL');
    removeHighlight(targetElement, globalSensitiveData.sensitive_info);
  });

  const buttonContainer = document.createElement('div');
  buttonContainer.style.display = 'flex';
  buttonContainer.style.justifyContent = 'space-between';

  const knowMoreButton = document.createElement('button');
  knowMoreButton.innerText = 'Know More...';
  knowMoreButton.style.border = 'none';
  knowMoreButton.style.color = 'gray';
  knowMoreButton.style.paddingTop = '5px';
  knowMoreButton.style.paddingLeft = '0px';
  knowMoreButton.style.backgroundColor = 'transparent'; // Set background to transparent

  const sendOutButton = document.createElement('button');
  sendOutButton.innerText = 'Send Out';
  sendOutButton.style.border = 'none';
  sendOutButton.style.color = 'gray';
  sendOutButton.style.paddingTop = '5px';
  sendOutButton.style.backgroundColor = 'transparent'; // Set background to transparent

  buttonContainer.appendChild(knowMoreButton);
  buttonContainer.appendChild(sendOutButton);

  knowMoreButton.addEventListener('mouseenter', function() {
    this.style.color = 'black';
  });

  knowMoreButton.addEventListener('mouseleave', function() {
    this.style.color = 'gray';
  });

  sendOutButton.addEventListener('mouseenter', function() {
    this.style.color = 'black';
  });

  sendOutButton.addEventListener('mouseleave', function() {
    this.style.color = 'gray';
  });

  const loader = document.createElement('div');
  loader.className = 'myLoader';
  loader.style.display = 'none';
  loader.style.position = 'absolute';
  loader.style.top = '16px';
  loader.style.right = '22px';
  loader.style.color = 'blue';

  popup.appendChild(popupText);
  popup.appendChild(closeBtn);
  popup.appendChild(buttonContainer);
  popup.appendChild(loader);

  document.body.appendChild(popup);

  // Adjust the position of the popup to be above the wrapperDiv with a 5px gap
  const popupRect = popup.getBoundingClientRect();
  popup.style.top = `${rect.top - popupRect.height - 5}px`; // Adjust as needed for 5px gap

  knowMoreButton.addEventListener('click', async () => {
    loader.style.display = 'block';
    await fetchSensitiveInfo(sensitiveInfo);
    const geminiInputElement = getGeminiInputElement();
    if (geminiInputElement) {
      hideGeminiInput(geminiInputElement);
    }
  });

  sendOutButton.addEventListener('click', async () => {
      const geminiInputElement = getGeminiInputElement();
      let sgtBox = document.getElementById("sgtBox");
      sgtBox.style.display = 'none';
      inputField.style.display = 'none';

      if (geminiInputElement) {
          showGeminiInput(geminiInputElement);
          setGeminiInputValue(geminiInputElement, inputField.value);
          resizeWindowTemporarily();
          triggerGeminiSend(geminiInputElement);

          if (popup){
            document.body.removeChild(popup);
          }
          const targetElement = document.querySelector('.a3s.aiL');
          if (targetElement && globalSensitiveData?.sensitive_info) {
            removeHighlight(targetElement, globalSensitiveData.sensitive_info);
          }

          setTimeout(() => {
              replaceJsnameElement();
          }, 100);
      } else {
          console.error('Element with jsname="ZeIRi" not found.');
      }
  });


  const fetchSensitiveInfo = async (rawSensitiveInfo) => {
    let sensitiveData = [];
    const entityTypeCounts = countGeminiEntityTypes(rawSensitiveInfo);
    const fetchPromises = Object.keys(entityTypeCounts).map(async (entityType) => {
      const data = await getGeminiPresetKnowMoreData(entityType, entityTypeCounts[entityType]);
      return {
        sensitive: {
          entity_type: entityType,
          count: entityTypeCounts[entityType],
        },
        data,
      };
    });
  
    const results = await Promise.all(fetchPromises);
    results.forEach(result => {
      sensitiveData.push(result);
    });
    loader.style.display = 'none';
    console.log(sensitiveData);
    generateTabs(sensitiveData, addCloseButton);
  };

  const generateTabs = (data, addCloseButton) => {
    const suggestionBox = document.getElementById('sgtBox');
    let tabHTML = '<div class="tabs" style="margin-top: 20px">';
    let contentHTML = '';

    data.forEach((item, index) => {
      console.log(item);
      tabHTML += `<div class="tab${index === 0 ? ' active' : ''}" data-index="${index}">${item.sensitive.entity_type}</div>`;
      contentHTML += `<div class="tab-content" id="tab-content-${index}" style="display: ${index === 0 ? 'block' : 'none'};">`;

      const policyCount = Number.isFinite(Number(item?.data?.policy_match_count))
        ? Number(item.data.policy_match_count)
        : item.data.facts.length;
      let cardHTML = `<div id='cards_title' style="margin-bottom: 8px;">The sensitive information <span style="background-color: orange; border-radius: 4px; padding: 2px 2px 2px 2px;"><strong>${item.sensitive.entity_type}</strong></span> appears at least <strong>${policyCount}</strong> times in the privacy policy.</div><div class="dashboard">`;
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
    updateHighlightColor(tabs[0].textContent.trim());

    tabs.forEach(tab => {
      tab.addEventListener('click', () => {
        const index = tab.getAttribute('data-index');
        const entityType = tab.textContent.trim();
    
        tabs.forEach(t => t.classList.remove('active'));
        tab.classList.add('active');
    
        tabContents.forEach(content => {
          content.style.display = 'none';
        });
        document.getElementById(`tab-content-${index}`).style.display = 'block';
    
        updateHighlightColor(entityType);
      });
    });

    addCloseButton('sgtBox');
    
    // Create and add the return button
    const returnButton = document.createElement('button');
    returnButton.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="feather feather-arrow-left"><line x1="19" y1="12" x2="5" y2="12"></line><polyline points="12 19 5 12 12 5"></polyline></svg>`;
    returnButton.style.position = 'absolute';
    returnButton.style.top = '10px';
    returnButton.style.left = '5px';
    returnButton.style.border = 'none'; // No border for the return button
    returnButton.style.borderRadius = '4px';
    returnButton.style.cursor = 'pointer';
    returnButton.style.backgroundColor = 'transparent';

    returnButton.addEventListener('click', () => {
      const suggestionBox = document.getElementById('sgtBox');
      if (suggestionBox) {
        suggestionBox.remove();
      }

      const inputField = document.getElementById("myInputField");

      showPopup(inputField, globalSensitiveData.sensitive_info)
    });

    suggestionBox.appendChild(returnButton);
    suggestionBox.style.top = '7%';
  };

  const addCloseButton = (id) => {
    const suggestionBox = document.getElementById('sgtBox');
    const sBoxDiv = document.getElementById(id);
    const closeButton = document.createElement('button');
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
}

// 更新高亮颜色的函数
function updateHighlightColor(entityType) {
  const highlightedElements = document.querySelectorAll('.highlight-sensitive');

  highlightedElements.forEach(element => {
    if (element.classList.contains(`entity-${entityType}`)) {
      element.style.backgroundColor = 'orange';
    } else {
      element.style.backgroundColor = 'yellow';
    }
  });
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


// 保存原始窗口宽度
const originalWidth = window.innerWidth;

// 计算缩小10%后的宽度
const reducedWidth = originalWidth * 0.9;

// 创建一个缩小窗口宽度的函数
function shrinkWindow() {
    document.documentElement.style.width = `${reducedWidth}px`;
}

// 创建一个恢复原始窗口宽度的函数
function restoreWindow() {
    document.documentElement.style.width = `${originalWidth}px`;
}

// 执行缩小和恢复操作
function resizeWindowTemporarily() {
    shrinkWindow();

    // 使用setTimeout来模拟快速复原
    setTimeout(() => {
        restoreWindow();
        // 触发一次resize事件
        window.dispatchEvent(new Event('resize'));
    }, 100); // 100ms后恢复
}


// Style for loader and tabs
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
      grid-template-columns: 1fr; /* 设置为一列 */
      grid-template-rows: 1fr 1fr; /* 设置为两行，每行各占50%的高度 */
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
      grid-row: 1 / 2; /* 占用第一行 */
  }

  .cardRisk {
      grid-row: 2 / 3; /* 占用第二行 */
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
