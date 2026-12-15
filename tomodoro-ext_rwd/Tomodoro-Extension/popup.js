const statusEl = document.getElementById("status");
const domainsEl = document.getElementById("domains");
const toggleButton = document.getElementById("toggle");
const saveButton = document.getElementById("save");

async function refreshStatus() {
  const data = await chrome.storage.local.get({
    blocking: false,
    blockedDomains: [],
    expiresAt: 0
  });
  domainsEl.value = (data.blockedDomains || []).join("\n");
  statusEl.textContent = data.blocking
    ? `封鎖中：${(data.blockedDomains || []).join(", ") || "尚未設定網站"}`
    : `目前未封鎖（已設定 ${(data.blockedDomains || []).length} 個網站）`;
}

saveButton.addEventListener("click", async () => {
  const result = await chrome.runtime.sendMessage({
    type: "SET_DOMAINS",
    domains: domainsEl.value
  });
  if (!result?.success) {
    statusEl.textContent = "儲存失敗：" + (result?.error || "未知錯誤");
    return;
  }
  await refreshStatus();
});

toggleButton.addEventListener("click", async () => {
  const data = await chrome.storage.local.get("blocking");
  const result = await chrome.runtime.sendMessage({
    type: "SET_BLOCKING",
    enabled: !data.blocking
  });
  if (!result?.success) {
    statusEl.textContent = "操作失敗：" + (result?.error || "未知錯誤");
    return;
  }
  await refreshStatus();
});

refreshStatus().catch(error => {
  statusEl.textContent = "讀取失敗：" + error.message;
});
