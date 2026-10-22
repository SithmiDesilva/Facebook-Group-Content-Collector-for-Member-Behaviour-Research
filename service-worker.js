const GROUP_URL = /^https:\/\/(www\.)?facebook\.com\/groups\//;

// The panel is disabled globally and enabled only per tab while that tab shows a Facebook group.
function configurePanel() {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch((error) => {
    console.error("Could not configure the collector panel action:", error);
  });
  chrome.sidePanel.setOptions({ enabled: false }).catch((error) => {
    console.error("Could not disable the collector panel outside group pages:", error);
  });
}

chrome.runtime.onInstalled.addListener(configurePanel);
chrome.runtime.onStartup.addListener(configurePanel);

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === "TILLIT_PAGE_CHANGED") {
    const tabId = sender.tab?.id;
    if (Number.isInteger(tabId)) {
      const groupUrl = message.payload?.group_url || "";
      const enabled = Boolean(message.payload?.supported) && GROUP_URL.test(groupUrl);
      chrome.sidePanel.setOptions({ tabId, enabled, path: "sidepanel/sidepanel.html" })
        .then(() => sendResponse({ ok: true }))
        .catch((error) => sendResponse({ ok: false, error: error.message }));
      return true;
    }
  }
  return false;
});

// Without the "tabs" permission, tab.url is only visible for facebook.com tabs, so an unknown URL means "not a group".
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (!("url" in changeInfo) && changeInfo.status !== "loading") return;
  if (!GROUP_URL.test(tab.url || "")) {
    chrome.sidePanel.setOptions({ tabId, enabled: false }).catch(() => {});
  }
});

chrome.commands.onCommand.addListener((command) => {
  chrome.runtime.sendMessage({ type: "TILLIT_SHORTCUT", command }, () => {
    void chrome.runtime.lastError;
  });
});
