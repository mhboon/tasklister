// Toolbar button (or Alt+Shift+T): open Tasklister's /share form for the
// current page, as a small window. Title = "<page title> <url>"; notes = the
// selected text and the page's description, then the url again.
const TITLE_MAX = 200;
const NOTES_MAX = 5000;

function pageDetails() {
  const meta = (sel) => document.querySelector(sel)?.content?.trim() || '';
  return {
    selection: String(window.getSelection() || '').trim(),
    description: meta('meta[property="og:description"]') || meta('meta[name="description"]'),
    site: meta('meta[property="og:site_name"]'),
  };
}

chrome.action.onClicked.addListener(async (tab) => {
  const { base } = await chrome.storage.sync.get('base');
  if (!base) return chrome.runtime.openOptionsPage();

  const url = tab.url || '';
  const name = (tab.title || url).replace(/\s+/g, ' ').trim();
  let details = {};
  try {
    const [r] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: pageDetails });
    details = r?.result || {};
  } catch {
    // chrome:// pages, the web store, PDFs viewers: just use title and url
  }

  const room = TITLE_MAX - url.length - 1;
  const shortName = room >= 10 && name.length > room ? `${name.slice(0, room - 1).trimEnd()}…` : name;
  const title = `${shortName} ${url}`.slice(0, TITLE_MAX);
  const notes = [
    details.selection && `"${details.selection}"`,
    [details.site, details.description].filter(Boolean).join(' – '),
    name,
    url,
  ].filter(Boolean).join('\n\n').slice(0, NOTES_MAX);

  const q = new URLSearchParams({ raw: '1', title, text: notes });
  chrome.windows.create({ url: `${base}/share?${q}`, type: 'popup', width: 480, height: 720 });
});
