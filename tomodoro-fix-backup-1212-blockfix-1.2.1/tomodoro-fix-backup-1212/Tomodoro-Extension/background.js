const RULE_ID_START = 1000;
const ALARM_NAME = "tomodoro-focus-expiry";
const ALLOWED_ORIGIN = "https://chiaolin1204.github.io";

function normalizeDomains(input) {
  const values = Array.isArray(input) ? input : [];
  const domains = [];
  for (const raw of values) {
    const value = String(raw || "").trim().toLowerCase();
    if (!value) continue;
    try {
      const url = new URL(value.includes("://") ? value : `https://${value}`);
      const hostname = url.hostname.replace(/^www\./, "");
      if (!hostname || !hostname.includes(".") || hostname === "localhost") continue;
      if (!/^[a-z0-9.-]+$/.test(hostname) || hostname.startsWith(".") || hostname.endsWith(".")) continue;
      if (!domains.includes(hostname)) domains.push(hostname);
    } catch (_) {}
  }
  return domains;
}

async function getState() {
  return await chrome.storage.local.get({
    blocking: false,
    blockedDomains: [],
    expiresAt: 0
  });
}

async function rebuildRules(enabled, domains) {
  const existing = await chrome.declarativeNetRequest.getDynamicRules();
  const removeRuleIds = existing
    .filter(rule => rule.id >= RULE_ID_START)
    .map(rule => rule.id);

  const addRules = enabled ? domains.map((domain, index) => ({
    id: RULE_ID_START + index,
    priority: 1,
    action: { type: "block" },
    condition: {
      urlFilter: `||${domain}^`,
    }
  })) : [];

  await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds, addRules });
}

async function setBlocking(enabled, durationMs = 0) {
  const state = await getState();
  const domains = normalizeDomains(state.blockedDomains);
  const canBlock = Boolean(enabled && domains.length);
  await rebuildRules(canBlock, domains);

  const expiresAt = canBlock && Number.isFinite(durationMs) && durationMs > 0
    ? Date.now() + durationMs
    : 0;

  await chrome.storage.local.set({
    blocking: canBlock,
    blockedDomains: domains,
    expiresAt
  });

  await chrome.alarms.clear(ALARM_NAME);
  if (expiresAt) {
    chrome.alarms.create(ALARM_NAME, {
      when: Math.max(Date.now() + 1000, expiresAt)
    });
  }

  return { success: true, blocking: canBlock, domains };
}

async function restoreState() {
  const state = await getState();
  const domains = normalizeDomains(state.blockedDomains);
  if (state.blocking && state.expiresAt && Date.now() >= state.expiresAt) {
    await setBlocking(false);
    return;
  }
  await rebuildRules(state.blocking, domains);
  if (state.blocking && state.expiresAt) {
    chrome.alarms.clear(ALARM_NAME);
    chrome.alarms.create(ALARM_NAME, {
      when: Math.max(Date.now() + 1000, state.expiresAt)
    });
  }
}

chrome.runtime.onInstalled.addListener(() => {
  restoreState().catch(error => console.error("Restore failed:", error));
});
chrome.runtime.onStartup.addListener(() => {
  restoreState().catch(error => console.error("Restore failed:", error));
});

chrome.alarms.onAlarm.addListener(async alarm => {
  if (alarm.name !== ALARM_NAME) return;
  const state = await getState();
  if (!state.blocking) return;
  if (state.expiresAt && Date.now() < state.expiresAt) {
    chrome.alarms.create(ALARM_NAME, { when: state.expiresAt });
    return;
  }
  await setBlocking(false);
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    try {
      if (message?.type === "SET_BLOCKING") {
        const result = await setBlocking(Boolean(message.enabled));
        sendResponse(result);
      } else if (message?.type === "SET_DOMAINS") {
        const domains = normalizeDomains(String(message.domains || "").split(/\r?\n/));
        await chrome.storage.local.set({ blockedDomains: domains });
        const state = await getState();
        const result = await setBlocking(state.blocking, state.expiresAt ? state.expiresAt - Date.now() : 0);
        sendResponse({ ...result, domains });
      } else {
        sendResponse({ success: false, error: "Unknown message" });
      }
    } catch (error) {
      sendResponse({ success: false, error: error.message });
    }
  })();
  return true;
});

chrome.runtime.onMessageExternal.addListener((message, sender, sendResponse) => {
  let senderOrigin = "";
  try {
    senderOrigin = new URL(sender.url || "").origin;
  } catch (_) {}

  if (senderOrigin !== ALLOWED_ORIGIN) {
    sendResponse({ success: false, error: "來源網站不允許" });
    return;
  }

  if (message?.type !== "START_FOCUS" && message?.type !== "END_FOCUS") {
    sendResponse({ success: false, error: "不支援的訊息類型" });
    return;
  }

  const shouldBlock = message.type === "START_FOCUS";
  setBlocking(shouldBlock, shouldBlock ? Number(message.durationMs) : 0)
    .then(sendResponse)
    .catch(error => sendResponse({ success: false, error: error.message }));
  return true;
});
