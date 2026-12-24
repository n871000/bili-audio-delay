// Runs in the same isolated world as popup injections, on www.bilibili.com only.
(() => {
  if (window.__biliRestoreInstalled) return;
  window.__biliRestoreInstalled = true;
  let waitingForGesture = false;
  let stopped = false;
  let pending = false;
  let retry = false;

  async function restore() {
    if (stopped) return;
    if (pending) {
      retry = true;
      return;
    }
    pending = true;
    try {
      const saved = await chrome.storage.local.get([
        'rememberedDelayMs', 'scaleByRate', 'smoothRateChangeMode',
        'smoothRateChange', 'seekSyncMode'
      ]);
      const ms = saved.rememberedDelayMs;
      if (stopped || !Number.isSafeInteger(ms) || ms === 0) return;
      const smooth = saved.smoothRateChangeMode ?? saved.smoothRateChange;
      const seek = ['off', 'zero-wait', 'sync-start'].includes(saved.seekSyncMode)
        ? saved.seekSyncMode : 'sync-start';
      const result = await applyAudioDelayInPage(ms, saved.scaleByRate !== false,
        smooth, chrome.runtime.getURL('worklet.js'), seek, true);
      waitingForGesture = result.reason === 'gesture';
    } catch (error) {
      console.warn('Bilibili 延迟恢复失败', error);
    } finally {
      pending = false;
      if (retry) {
        retry = false;
        restore();
      }
    }
  }

  function onMedia(event) {
    if (event.target instanceof HTMLVideoElement) restore();
  }
  function onGesture() {
    if (waitingForGesture) restore();
  }
  for (const type of ['loadedmetadata', 'playing']) document.addEventListener(type, onMedia, true);
  for (const type of ['click', 'keydown']) document.addEventListener(type, onGesture, true);
  // A player may insert an already-loaded video without firing metadata again.
  const observer = new MutationObserver(records => {
    if (records.some(record => Array.from(record.addedNodes).some(node =>
      node.nodeType === 1 && (node.matches('video') || node.querySelector('video'))))) {
      restore();
    }
  });
  observer.observe(document, { childList: true, subtree: true });
  function onStorageChange(changes, area) {
    if (area !== 'local' || !changes.rememberedDelayMs || changes.rememberedDelayMs.newValue !== undefined) return;
    stopped = true;
    chrome.storage.onChanged.removeListener(onStorageChange);
    observer.disconnect();
    for (const type of ['loadedmetadata', 'playing']) document.removeEventListener(type, onMedia, true);
    for (const type of ['click', 'keydown']) document.removeEventListener(type, onGesture, true);
    window.__biliRestoreInstalled = false;
  }
  chrome.storage.onChanged.addListener(onStorageChange);
  if (document.querySelector('video')) restore();
})();
