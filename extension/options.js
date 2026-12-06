const input = document.getElementById('base');
const msg = document.getElementById('msg');
chrome.storage.sync.get('base').then(({ base }) => { if (base) input.value = base; });
document.getElementById('f').addEventListener('submit', async (e) => {
  e.preventDefault();
  const u = new URL(input.value.trim());
  await chrome.storage.sync.set({ base: u.origin });
  input.value = u.origin;
  msg.textContent = 'Saved. Click the toolbar button on any page.';
});
