// Bind the dashboard to the tab the listener selected. Never guess which of
// several Music tabs should receive an edit.
browser.browserAction.onClicked.addListener(async tab => {
  if (!tab.url?.startsWith('https://music.youtube.com/')) {
    await browser.tabs.create({url: 'https://music.youtube.com/'});
    return;
  }
  const url = browser.runtime.getURL('app.html') + '?music=' + tab.id;
  const existing = (await browser.tabs.query({})).find(t => t.url === url);
  if (existing) {
    await browser.tabs.update(existing.id, {active:true});
    await browser.windows.update(existing.windowId, {focused:true});
  } else await browser.tabs.create({url, openerTabId:tab.id, windowId:tab.windowId});
});
