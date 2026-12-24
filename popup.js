const slider = document.getElementById('delaySlider');
const delayValue = document.getElementById('delayValue');
const delayEditWrap = document.getElementById('delayEditWrap');
const delayInput = document.getElementById('delayInput');
const nudgeButtons = document.querySelectorAll('.nudge-btn');
const resetBtn = document.getElementById('resetBtn');
const settingsToggleBtn = document.getElementById('settingsToggleBtn');
const settingsPanel = document.getElementById('settingsPanel');
const scaleByRateToggle = document.getElementById('scaleByRateToggle');
const smoothRateChangeRow = document.getElementById('smoothRateChangeRow');
const modeButton = document.getElementById('smoothRateChangeButton');
const modeMenu = document.getElementById('smoothRateChangeMenu');
const seekButton = document.getElementById('seekSyncButton');
const seekMenu = document.getElementById('seekSyncMenu');
const seekLabels = { off: '关闭', 'zero-wait': '零等待', 'sync-start': '全程同步' };
const modeLabels = { off: '关', low: '低', high: '高' };
const statusEl = document.getElementById('status');

const SLIDER_MIN = -1500;
const SLIDER_MAX = 1500;
const STORAGE_KEY_SCALE_BY_RATE = 'scaleByRate';
const STORAGE_KEY_SMOOTH_RATE_CHANGE = 'smoothRateChange';
const STORAGE_KEY_SEEK_SYNC_MODE = 'seekSyncMode';
let currentSeekMode = 'sync-start';
let currentDelayMs = 0;
let currentScaleByRate = true;
let currentSmoothMode = 'high';
let hasActivePageState = false;
let isEditing = false;

function setStatus(text, type = '') {
  statusEl.textContent = text;
  statusEl.className = type ? `status ${type}` : 'status';
}

function formatDelay(ms) {
  const n = Math.round(Number(ms) || 0);
  if (n > 0) return `+${n} ms`;
  if (n < 0) return `-${Math.abs(n)} ms`;
  return '0 ms';
}

function updateLabel(ms) {
  delayValue.textContent = formatDelay(ms);
}

function syncSlider(ms) {
  const n = Math.round(Number(ms) || 0);
  slider.value = String(Math.max(SLIDER_MIN, Math.min(SLIDER_MAX, n)));
}

function updateStatusForDelay(baseMs, effectiveMs = baseMs) {
  const base = Math.round(Number(baseMs) || 0);
  const effective = Math.round(Number(effectiveMs) || 0);
  if (base < -2000 || effective < -2000) {
    setStatus('画面延迟较大，可能占用较多内存', 'warn');
  } else {
    setStatus('');
  }
}

// 弹窗打开时读取当前页面已设置的延迟与开关状态（不主动创建 AudioContext）
function readCurrentStateInPage() {
  const ms = typeof window.__biliAudioDelayLastMs === 'number'
    ? window.__biliAudioDelayLastMs
    : null;
  const scaleByRate = typeof window.__biliAudioDelayScaleByRate === 'boolean'
    ? window.__biliAudioDelayScaleByRate
    : null;

  const smoothRateChange = typeof window.__biliAudioDelaySmoothRateChange === 'boolean'
    ? window.__biliAudioDelaySmoothRateChange
    : null;

  const smoothRateChangeMode = window.__biliAudioDelaySmoothRateChangeMode;
  const seekSyncMode = window.__biliAudioDelaySeekSyncMode;
  if (!seekSyncMode && ms === null && scaleByRate === null && smoothRateChange === null && !smoothRateChangeMode) {
    return null;
  }

  let effectiveMs = ms;
  if (ms !== null && scaleByRate !== null) {
    const videos = Array.from(document.querySelectorAll('video'));
    const video =
      videos.find((v) => !v.paused && v.readyState > 0) ||
      videos.sort((a, b) => a.clientWidth * a.clientHeight - b.clientWidth * b.clientHeight).pop();
    const rate = video && typeof video.playbackRate === 'number' ? video.playbackRate : 1;
    if (scaleByRate && Number.isFinite(rate) && rate > 0) {
      effectiveMs = Math.round(ms / rate);
    }
  }

  return { ms, scaleByRate, smoothRateChange, smoothRateChangeMode, seekSyncMode, effectiveMs };
}

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab || null;
}

const remember = document.getElementById('rememberDelayToggle');
const origins = ['https://www.bilibili.com/*'];
const scriptId = 'bili-delay-restore';
let appliedMs = 0;
let latestRequest = 0;

function isBiliTab(tab) {
  return tab?.url?.startsWith('https://www.bilibili.com/');
}

async function unregisterRestore() {
  const ids = [scriptId];
  if ((await chrome.scripting.getRegisteredContentScripts({ ids })).length) {
    await chrome.scripting.unregisterContentScripts({ ids });
  }
}

remember.addEventListener('change', async () => {
  remember.disabled = true;
  try {
    if (!remember.checked) {
      await chrome.storage.local.remove('rememberedDelayMs');
      await unregisterRestore();
      await chrome.permissions.remove({ origins });
      setStatus('已清除记忆，当前播放的延迟不变。');
      return;
    }
    if (!await chrome.permissions.request({ origins })) {
      remember.checked = false;
      setStatus('未授权 B 站，仍可手动调节。', 'warn');
      return;
    }
    await unregisterRestore();
    const files = ['engine.js', 'restore.js'];
    await chrome.scripting.registerContentScripts([{
      id: scriptId, matches: origins, js: files, persistAcrossSessions: true
    }]);
    const tab = await getActiveTab();
    await chrome.storage.local.set({ rememberedDelayMs: isBiliTab(tab) ? appliedMs : 0 });
    // Dynamic registration only affects future navigations.
    if (isBiliTab(tab)) {
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files });
    }
    setStatus('已开启记忆，B 站切换视频时自动应用。');
  } catch (error) {
    remember.checked = Number.isSafeInteger((await chrome.storage.local.get('rememberedDelayMs')).rememberedDelayMs);
    setStatus('记忆设置失败：' + error.message, 'error');
  } finally {
    remember.disabled = false;
  }
});

async function applyDelay(ms) {
  const request = ++latestRequest;
  const targetMs = Math.round(Number(ms) || 0);
  currentDelayMs = targetMs;
  syncSlider(targetMs);
  updateLabel(targetMs);

  try {
    const tab = await getActiveTab();
    if (!tab || !tab.id) {
      setStatus('未获取到当前激活标签页。', 'error');
      return;
    }

    // 浏览器内置页面不允许注入脚本
    if (
      tab.url &&
      (tab.url.startsWith('chrome://') ||
        tab.url.startsWith('edge://') ||
        tab.url.startsWith('about:') ||
        tab.url.startsWith('https://chromewebstore.google.com'))
    ) {
      setStatus('当前页面受浏览器安全策略限制，请在视频网页中使用。', 'error');
      return;
    }

    if (request !== latestRequest) return;
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: applyAudioDelayInPage,
      args: [targetMs, currentScaleByRate, currentSmoothMode, chrome.runtime.getURL('worklet.js'), currentSeekMode]
    });

    if (request !== latestRequest) return;
    const result = results && results[0] ? results[0].result : null;
    if (!result) {
      setStatus('脚本已执行，但未返回结果。', 'error');
      return;
    }

    if (result.ok) {
      hasActivePageState = true;
      updateStatusForDelay(result.ms, result.effectiveMs);
      appliedMs = result.ms;
      if (isBiliTab(tab) && remember.checked && !remember.disabled && Number.isSafeInteger(appliedMs)) {
        try {
          await chrome.storage.local.set({ rememberedDelayMs: appliedMs });
        } catch {
          setStatus('已调节，但未能保存延迟。', 'warn');
        }
      }
    } else {
      if (result.resetToZero) {
        currentDelayMs = 0;
        syncSlider(0);
        updateLabel(0);
      }
      setStatus(result.message || '未能调节当前页面视频延迟。', 'error');
    }
  } catch (err) {
    setStatus(`注入失败：${err.message || err}`, 'error');
  }
}

function startEditing() {
  if (isEditing) return;
  isEditing = true;
  delayValue.hidden = true;
  delayEditWrap.hidden = false;
  delayInput.value = String(currentDelayMs);
  delayInput.focus();
  delayInput.select();
}

function finishEditing(commit) {
  if (!isEditing) return;
  isEditing = false;
  delayEditWrap.hidden = true;
  delayValue.hidden = false;

  if (!commit) {
    updateLabel(currentDelayMs);
    return;
  }

  const raw = delayInput.value.trim();
  if (raw === '') {
    updateLabel(currentDelayMs);
    return;
  }

  const num = Number(raw);
  if (!Number.isFinite(num)) {
    updateLabel(currentDelayMs);
    return;
  }

  applyDelay(Math.round(num));
}

delayValue.addEventListener('click', startEditing);
delayValue.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    startEditing();
  }
});

delayInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    finishEditing(true);
  } else if (event.key === 'Escape') {
    event.preventDefault();
    finishEditing(false);
  }
});

delayInput.addEventListener('blur', () => {
  finishEditing(true);
});

slider.addEventListener('input', (event) => {
  const ms = Number(event.target.value);
  applyDelay(ms);
});

nudgeButtons.forEach((btn) => {
  btn.addEventListener('click', () => {
    const delta = Number(btn.dataset.delta) || 0;
    applyDelay(currentDelayMs + delta);
  });
});

resetBtn.addEventListener('click', () => {
  applyDelay(0);
});

settingsToggleBtn.addEventListener('click', () => {
  const willExpand = settingsPanel.hidden;
  settingsPanel.hidden = !willExpand;
  settingsToggleBtn.setAttribute('aria-expanded', String(willExpand));
  settingsToggleBtn.classList.toggle('active', willExpand);
});

function updateSmoothRateChangeAvailability() {
  smoothRateChangeRow.hidden = !currentScaleByRate;
  modeButton.disabled = !currentScaleByRate;
  smoothRateChangeRow.classList.toggle('is-disabled', !currentScaleByRate);
  if (!currentScaleByRate && !modeMenu.hidden) closeMenus();
}

const pickers = [[modeButton, modeMenu], [seekButton, seekMenu]];

function closeMenus() {
  for (const [button, menu] of pickers) {
    menu.hidden = true;
    button.setAttribute('aria-expanded', 'false');
  }
}

function restoreMode(mode, legacy, fallback) {
  if (Object.hasOwn(modeLabels, mode)) return mode;
  const value = mode ?? legacy;
  if (value == null) return fallback;
  return value === false || value === 'off' ? 'off' : 'high';
}

function displayMode() {
  for (const [button, menu] of pickers) {
    const smooth = button === modeButton;
    const mode = smooth ? currentSmoothMode : currentSeekMode;
    button.textContent = (smooth ? modeLabels : seekLabels)[mode];
    for (const option of menu.querySelectorAll('[data-mode]')) {
      option.setAttribute('aria-pressed', String(option.dataset.mode === mode));
    }
  }
}

scaleByRateToggle.addEventListener('change', async () => {
  currentScaleByRate = scaleByRateToggle.checked;
  updateSmoothRateChangeAvailability();
  try {
    await chrome.storage.local.set({ [STORAGE_KEY_SCALE_BY_RATE]: currentScaleByRate });
  } catch {
    // 忽略存储写入异常
  }
  if (hasActivePageState || currentDelayMs !== 0) {
    applyDelay(currentDelayMs);
  }
});

for (const [button, menu] of pickers) {
  button.addEventListener('click', () => {
    const open = menu.hidden;
    closeMenus();
    menu.hidden = !open;
    button.setAttribute('aria-expanded', String(open));
  });
  menu.addEventListener('click', async event => {
    const option = event.target.closest('[data-mode]');
    if (!option || button.disabled) return;
    const mode = option.dataset.mode;
    const smooth = button === modeButton;
    if (smooth) currentSmoothMode = mode;
    else currentSeekMode = mode;
    displayMode();
    closeMenus();
    button.focus();
    try {
      await chrome.storage.local.set({ [smooth ? 'smoothRateChangeMode' : STORAGE_KEY_SEEK_SYNC_MODE]: mode });
    } catch {
      // 忽略存储写入异常
    }
    applyDelay(currentDelayMs);
  });
}
document.addEventListener('click', event => {
  if (!event.target.closest('.mode-picker')) closeMenus();
});
document.addEventListener('keydown', event => {
  const active = pickers.find(([, menu]) => !menu.hidden);
  if (event.key === 'Escape' && active) {
    event.preventDefault();
    closeMenus();
    active[0].focus();
  }
});

// 初始化时先读取存储偏好，再同步当前标签页已设置的状态
document.addEventListener('DOMContentLoaded', async () => {
  try {
    const stored = await chrome.storage.local.get({
      [STORAGE_KEY_SCALE_BY_RATE]: true,
      [STORAGE_KEY_SMOOTH_RATE_CHANGE]: null,
      [STORAGE_KEY_SEEK_SYNC_MODE]: null,
      rememberedDelayMs: null,
      smoothRateChangeMode: null
    });
    remember.checked = Number.isSafeInteger(stored.rememberedDelayMs)
      && await chrome.permissions.contains({ origins });
    if (Object.hasOwn(seekLabels, stored[STORAGE_KEY_SEEK_SYNC_MODE])) currentSeekMode = stored[STORAGE_KEY_SEEK_SYNC_MODE];
    currentScaleByRate = stored[STORAGE_KEY_SCALE_BY_RATE] !== false;
    currentSmoothMode = restoreMode(stored.smoothRateChangeMode, stored[STORAGE_KEY_SMOOTH_RATE_CHANGE], 'high');
  } catch {
    // 无法读取偏好时使用默认值
  }
  scaleByRateToggle.checked = currentScaleByRate;
  displayMode();
  updateSmoothRateChangeAvailability();

  try {
    const tab = await getActiveTab();
    if (!tab || !tab.id) return;

    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: readCurrentStateInPage
    });
    const pageState = results && results[0] ? results[0].result : null;
    if (pageState) {
      hasActivePageState = true;
      if (typeof pageState.ms === 'number') {
        appliedMs = currentDelayMs = Math.round(pageState.ms);
        syncSlider(currentDelayMs);
        updateLabel(currentDelayMs);
        updateStatusForDelay(currentDelayMs, pageState.effectiveMs);
      }
      if (typeof pageState.scaleByRate === 'boolean') {
        currentScaleByRate = pageState.scaleByRate;
        scaleByRateToggle.checked = currentScaleByRate;
        updateSmoothRateChangeAvailability();
      }
      if (Object.hasOwn(seekLabels, pageState.seekSyncMode)) currentSeekMode = pageState.seekSyncMode;
      currentSmoothMode = restoreMode(pageState.smoothRateChangeMode, pageState.smoothRateChange, currentSmoothMode);
      displayMode();
    }
  } catch {
    // 内置页面或无权访问页面静默忽略初始化读取
  }
});
