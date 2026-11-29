chrome.runtime.onInstalled.addListener(() => {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === 'OPEN_OR_FOCUS') {
    (async () => {
      const url = message.site === 'arena' ? 'https://arena.ai/' : 'https://chatgpt.com/';
      const matches = await chrome.tabs.query({ url: message.site === 'arena' ? ['https://arena.ai/*', 'https://www.arena.ai/*'] : ['https://chatgpt.com/*', 'https://chat.openai.com/*'] });
      if (matches.length) {
        await chrome.tabs.update(matches[0].id, { active: true });
        await chrome.windows.update(matches[0].windowId, { focused: true });
        sendResponse({ ok: true, tabId: matches[0].id });
      } else {
        const tab = await chrome.tabs.create({ url, active: true });
        sendResponse({ ok: true, tabId: tab.id });
      }
    })().catch(e => sendResponse({ ok: false, error: e.message }));
    return true;
  }
  if (message?.type === 'GET_SITE_TAB') {
    (async () => {
      const urls = message.site === 'arena' ? ['https://arena.ai/*', 'https://www.arena.ai/*'] : ['https://chatgpt.com/*', 'https://chat.openai.com/*'];
      const tabs = await chrome.tabs.query({ url: urls });
      sendResponse({ ok: !!tabs.length, tabId: tabs.find(t => t.active)?.id ?? tabs[0]?.id });
    })().catch(e => sendResponse({ ok: false, error: e.message }));
    return true;
  }
});
