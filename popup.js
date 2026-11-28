const slider = document.getElementById('delaySlider');
const delayValue = document.getElementById('delayValue');
const delayEditWrap = document.getElementById('delayEditWrap');
const delayInput = document.getElementById('delayInput');
const nudgeButtons = document.querySelectorAll('.nudge-btn');
const resetBtn = document.getElementById('resetBtn');
const settingsToggleBtn = document.getElementById('settingsToggleBtn');
const settingsPanel = document.getElementById('settingsPanel');
const scaleByRateToggle = document.getElementById('scaleByRateToggle');
const statusEl = document.getElementById('status');

const SLIDER_MIN = -1500;
const SLIDER_MAX = 1500;
const STORAGE_KEY_SCALE_BY_RATE = 'scaleByRate';
let currentDelayMs = 0;
let currentScaleByRate = true;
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

// 注入到目标页面执行：统一调度声音延迟（Web Audio）与画面延迟（Canvas 帧缓冲）
async function applyAudioDelayInPage(ms, scaleByRate = true) {
  const baseMs = Math.round(Number(ms) || 0);
  const useScaleByRate = scaleByRate !== false;

  function computeEffectiveMs(base, scale, playbackRate) {
    if (scale && typeof playbackRate === 'number' && Number.isFinite(playbackRate) && playbackRate > 0) {
      return Math.round(base / playbackRate);
    }
    return base;
  }

  function applyEffectiveDelayToEngine(state, effectiveMs) {
    if (state.baseMs > 0) {
      if (state.delayNode) {
        const delaySec = Math.max(0, Math.min(179.9, effectiveMs / 1000));
        state.delayNode.delayTime.value = delaySec;
      }
    } else if (state.baseMs < 0) {
      if (state.videoDelayActive) {
        state.delayMs = Math.max(0, Math.abs(effectiveMs));
      }
    } else {
      if (state.delayNode) {
        state.delayNode.delayTime.value = 0;
      }
      if (state.videoDelayActive) {
        state.delayMs = 0;
      }
    }
  }

  function ensureRateChangeListener(video, state) {
    if (state.rateChangeHandler) return;
    state.rateChangeHandler = () => {
      if (!state.baseMs) return;
      const effectiveMs = computeEffectiveMs(state.baseMs, state.scaleByRate, video.playbackRate);
      applyEffectiveDelayToEngine(state, effectiveMs);
    };
    video.addEventListener('ratechange', state.rateChangeHandler);
  }

  function closeBitmapSafe(bitmap) {
    if (bitmap && typeof bitmap.close === 'function') {
      try {
        bitmap.close();
      } catch {
        // 忽略重复释放错误
      }
    }
  }

  function clearFrames(state) {
    if (!state || !Array.isArray(state.frames)) return;
    while (state.frames.length > 0) {
      const item = state.frames.shift();
      closeBitmapSafe(item && item.bitmap);
    }
  }

  function syncCanvasLayout(video, state) {
    const canvas = state.canvas;
    if (!canvas) return;

    const cs = window.getComputedStyle(video);
    const rect = video.getBoundingClientRect();
    const width = video.clientWidth || rect.width;
    const height = video.clientHeight || rect.height;

    if (cs.position === 'fixed') {
      canvas.style.position = 'fixed';
      canvas.style.left = `${rect.left}px`;
      canvas.style.top = `${rect.top}px`;
    } else {
      canvas.style.position = 'absolute';
      canvas.style.left = `${video.offsetLeft}px`;
      canvas.style.top = `${video.offsetTop}px`;
    }

    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
    canvas.style.objectFit = cs.objectFit || 'contain';
    canvas.style.objectPosition = cs.objectPosition || '50% 50%';
    canvas.style.transform = cs.transform;
    canvas.style.transformOrigin = cs.transformOrigin;
    canvas.style.borderRadius = cs.borderRadius;
    canvas.style.zIndex = cs.zIndex;
    canvas.style.display = cs.display === 'none' ? 'none' : 'block';
    canvas.style.pointerEvents = 'none';

    state.lastLayout = {
      left: canvas.style.left,
      top: canvas.style.top,
      width,
      height
    };
  }

  function cleanupVideoDelay(video, state) {
    if (!state) return;
    state.videoDelayActive = false;
    state.capturing = false;

    if (state.captureTimerId != null) {
      if (state.captureKind === 'rvfc' && typeof video.cancelVideoFrameCallback === 'function') {
        try {
          video.cancelVideoFrameCallback(state.captureTimerId);
        } catch {
          // 忽略已失效回调句柄
        }
      } else if (state.captureKind === 'raf') {
        cancelAnimationFrame(state.captureTimerId);
      }
      state.captureTimerId = null;
      state.captureKind = null;
    }

    if (state.renderRafId != null) {
      cancelAnimationFrame(state.renderRafId);
      state.renderRafId = null;
    }

    clearFrames(state);

    if (state.resizeObserver) {
      state.resizeObserver.disconnect();
      state.resizeObserver = null;
    }

    if (state.onSeeked) {
      video.removeEventListener('seeked', state.onSeeked);
      state.onSeeked = null;
    }
    if (state.onEmptied) {
      video.removeEventListener('emptied', state.onEmptied);
      state.onEmptied = null;
    }
    if (state.onVideoPause) {
      video.removeEventListener('pause', state.onVideoPause);
      state.onVideoPause = null;
    }
    if (state.onVideoPlay) {
      video.removeEventListener('play', state.onVideoPlay);
      video.removeEventListener('playing', state.onVideoPlay);
      state.onVideoPlay = null;
    }
    state.pausedAt = null;

    if (state.canvas && state.canvas.parentNode) {
      state.canvas.parentNode.removeChild(state.canvas);
    }
    state.canvas = null;
    state.canvasCtx = null;
    state.lastLayout = null;

    if (state.hasPrevOpacity) {
      video.style.opacity = state.prevOpacity;
      state.hasPrevOpacity = false;
      state.prevOpacity = '';
    }
  }

  function drawBitmapToCanvas(video, state, bitmap) {
    const vw = video.videoWidth || bitmap.width;
    const vh = video.videoHeight || bitmap.height;
    if (vw > 0 && vh > 0 && state.canvas && state.canvasCtx) {
      if (state.canvas.width !== vw || state.canvas.height !== vh) {
        state.canvas.width = vw;
        state.canvas.height = vh;
      }
      state.canvasCtx.drawImage(bitmap, 0, 0, vw, vh);
    }
  }

  function ensureAudioListeners(video, state) {
    if (state.audioListenersBound) return;
    state.audioListenersBound = true;

    state.onAudioPause = () => {
      if (state.ctx && state.delayNode && state.delayNode.delayTime.value > 0) {
        if (state.ctx.state === 'running') {
          state.ctx.suspend().catch(() => {});
        }
      }
    };

    state.onAudioPlay = () => {
      if (state.ctx && state.ctx.state === 'suspended') {
        state.ctx.resume().catch(() => {});
      }
    };

    state.onAudioSeeked = () => {
      if (state.ctx && state.source && state.delayNode && state.delayNode.delayTime.value > 0) {
        const currentDelay = state.delayNode.delayTime.value;
        try {
          state.source.disconnect(state.delayNode);
        } catch {
          // 忽略已断开连接异常
        }
        try {
          state.delayNode.disconnect();
        } catch {
          // 忽略已断开连接异常
        }
        const newDelayNode = state.ctx.createDelay(179.9);
        newDelayNode.delayTime.value = currentDelay;
        state.source.connect(newDelayNode);
        newDelayNode.connect(state.ctx.destination);
        state.delayNode = newDelayNode;
      }
    };

    video.addEventListener('pause', state.onAudioPause);
    video.addEventListener('play', state.onAudioPlay);
    video.addEventListener('playing', state.onAudioPlay);
    video.addEventListener('seeked', state.onAudioSeeked);
  }

  async function ensureAudioDelay(video, state, effectiveMs) {
    if (!state.ctx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) {
        return { ok: false, reason: 'unsupported', message: '当前浏览器不支持 Web Audio API。' };
      }
      const ctx = new AudioCtx();
      const source = ctx.createMediaElementSource(video);
      // Web Audio DelayNode 最大支持 < 180 秒，此处设为 179.9 秒以支持大范围正延迟
      const delayNode = ctx.createDelay(179.9);

      source.connect(delayNode);
      delayNode.connect(ctx.destination);

      state.ctx = ctx;
      state.source = source;
      state.delayNode = delayNode;
    }

    ensureAudioListeners(video, state);

    const delaySec = Math.max(0, Math.min(179.9, (Number(effectiveMs) || 0) / 1000));
    if (video.paused && delaySec > 0) {
      if (state.ctx.state === 'running') {
        await state.ctx.suspend();
      }
    } else if (state.ctx.state === 'suspended') {
      await state.ctx.resume();
    }

    return { ok: true };
  }

  async function startOrUpdateVideoDelay(video, state, delayMs) {
    state.delayMs = delayMs;
    if (state.videoDelayActive) {
      return { ok: true };
    }

    if (typeof createImageBitmap !== 'function') {
      return { ok: false, reason: 'unsupported', message: '当前浏览器不支持 createImageBitmap，无法启用画面延迟。' };
    }

    const parent = video.parentElement;
    if (!parent) {
      return { ok: false, reason: 'no-parent', message: '无法为当前视频创建画面延迟覆盖层。' };
    }

    const canvas = document.createElement('canvas');
    canvas.dataset.biliVideoDelayOverlay = '1';
    const canvasCtx = canvas.getContext('2d');
    if (!canvasCtx) {
      return { ok: false, reason: 'unsupported', message: '当前页面无法初始化 Canvas 2D 上下文。' };
    }

    parent.insertBefore(canvas, video.nextSibling);

    state.videoDelayActive = true;
    state.canvas = canvas;
    state.canvasCtx = canvasCtx;
    state.frames = state.frames || [];

    if (!state.hasPrevOpacity) {
      state.prevOpacity = video.style.opacity;
      state.hasPrevOpacity = true;
    }
    video.style.opacity = '0';

    syncCanvasLayout(video, state);

    if (typeof ResizeObserver === 'function') {
      state.resizeObserver = new ResizeObserver(() => {
        if (state.videoDelayActive) {
          syncCanvasLayout(video, state);
        }
      });
      state.resizeObserver.observe(video);
    }

    state.pausedAt = video.paused ? performance.now() : null;

    state.onSeeked = async () => {
      clearFrames(state);
      if (video.paused && video.readyState >= 2 && state.videoDelayActive) {
        let bitmap = null;
        try {
          bitmap = await createImageBitmap(video);
          if (state.videoDelayActive) {
            drawBitmapToCanvas(video, state, bitmap);
          }
        } catch {
          // 忽略暂停补帧时的瞬态异常
        } finally {
          closeBitmapSafe(bitmap);
        }
      }
    };
    state.onEmptied = () => clearFrames(state);
    state.onVideoPause = () => {
      if (state.pausedAt === null) {
        state.pausedAt = performance.now();
      }
    };
    state.onVideoPlay = () => {
      if (state.pausedAt !== null) {
        const pauseDuration = performance.now() - state.pausedAt;
        for (let i = 0; i < state.frames.length; i++) {
          state.frames[i].captureTime += pauseDuration;
        }
        state.pausedAt = null;
      }
    };
    video.addEventListener('seeked', state.onSeeked);
    video.addEventListener('emptied', state.onEmptied);
    video.addEventListener('pause', state.onVideoPause);
    video.addEventListener('play', state.onVideoPlay);
    video.addEventListener('playing', state.onVideoPlay);

    // 预先捕获首帧（验证 DRM/跨域可用性，并避免暂停状态下黑屏）
    if (video.readyState >= 2) {
      try {
        const probeBitmap = await createImageBitmap(video);
        if (!state.videoDelayActive) {
          closeBitmapSafe(probeBitmap);
          return { ok: true };
        }
        drawBitmapToCanvas(video, state, probeBitmap);
        closeBitmapSafe(probeBitmap);
      } catch {
        cleanupVideoDelay(video, state);
        state.baseMs = 0;
        window.__biliAudioDelayLastMs = 0;
        return {
          ok: false,
          reason: 'drm-or-cors',
          resetToZero: true,
          message: '当前视频受版权保护或跨域限制，无法启用画面延迟。'
        };
      }
    }

    const useRvfc = typeof video.requestVideoFrameCallback === 'function';

    const scheduleCapture = () => {
      if (!state.videoDelayActive) return;
      if (useRvfc) {
        state.captureKind = 'rvfc';
        state.captureTimerId = video.requestVideoFrameCallback(onCaptureFrame);
      } else {
        state.captureKind = 'raf';
        state.captureTimerId = requestAnimationFrame(onCaptureFrame);
      }
    };

    const onCaptureFrame = () => {
      if (!state.videoDelayActive) return;
      scheduleCapture();

      if (video.paused || video.ended || video.readyState < 2 || state.capturing) {
        return;
      }

      state.capturing = true;
      const captureTime = performance.now();

      createImageBitmap(video)
        .then((bitmap) => {
          state.capturing = false;
          if (!state.videoDelayActive) {
            closeBitmapSafe(bitmap);
            return;
          }

          state.frames.push({ bitmap, captureTime });

          if (!video.paused && state.pausedAt === null) {
            const maxAge = state.delayMs + 500;
            while (state.frames.length > 0 && captureTime - state.frames[0].captureTime > maxAge) {
              const expired = state.frames.shift();
              closeBitmapSafe(expired && expired.bitmap);
            }
          }
        })
        .catch(() => {
          state.capturing = false;
          if (state.videoDelayActive) {
            cleanupVideoDelay(video, state);
            state.baseMs = 0;
            window.__biliAudioDelayLastMs = 0;
          }
        });
    };

    const renderLoop = () => {
      if (!state.videoDelayActive) return;

      const last = state.lastLayout;
      if (
        !last ||
        last.width !== video.clientWidth ||
        last.height !== video.clientHeight ||
        last.left !== `${video.offsetLeft}px` ||
        last.top !== `${video.offsetTop}px`
      ) {
        syncCanvasLayout(video, state);
      }

      if (!video.paused && state.pausedAt === null) {
        const targetTime = performance.now() - state.delayMs;
        let latestIdx = -1;
        for (let i = 0; i < state.frames.length; i++) {
          if (state.frames[i].captureTime <= targetTime) {
            latestIdx = i;
          } else {
            break;
          }
        }

        if (latestIdx >= 0) {
          for (let i = 0; i < latestIdx; i++) {
            closeBitmapSafe(state.frames[i].bitmap);
          }
          const frame = state.frames[latestIdx];
          state.frames.splice(0, latestIdx + 1);

          try {
            drawBitmapToCanvas(video, state, frame.bitmap);
          } catch {
            closeBitmapSafe(frame.bitmap);
            cleanupVideoDelay(video, state);
            state.baseMs = 0;
            window.__biliAudioDelayLastMs = 0;
            return;
          }
          closeBitmapSafe(frame.bitmap);
        }
      }

      state.renderRafId = requestAnimationFrame(renderLoop);
    };

    scheduleCapture();
    state.renderRafId = requestAnimationFrame(renderLoop);
    return { ok: true };
  }

  try {
    const videos = Array.from(document.querySelectorAll('video'));
    if (videos.length === 0) {
      return { ok: false, reason: 'no-video', message: '当前页面未找到 HTML5 <video> 元素。' };
    }

    // 优先选择正在播放或面积最大的视频元素（适配 B 站等存在多个 video 标签的页面）
    const video =
      videos.find((v) => !v.paused && v.readyState > 0) ||
      videos.sort((a, b) => {
        const areaA = a.clientWidth * a.clientHeight;
        const areaB = b.clientWidth * b.clientHeight;
        return areaB - areaA;
      })[0];

    if (!video) {
      return { ok: false, reason: 'no-video', message: '当前页面未找到可用的 <video> 元素。' };
    }

    if (!window.__biliAudioDelayMap) {
      window.__biliAudioDelayMap = new WeakMap();
    }

    let state = window.__biliAudioDelayMap.get(video);
    if (!state) {
      state = {};
      window.__biliAudioDelayMap.set(video, state);
    }

    state.baseMs = baseMs;
    state.scaleByRate = useScaleByRate;
    ensureRateChangeListener(video, state);

    const effectiveMs = computeEffectiveMs(baseMs, useScaleByRate, video.playbackRate);

    if (baseMs >= 0) {
      if (state.videoDelayActive || state.canvas) {
        cleanupVideoDelay(video, state);
      }

      if (baseMs > 0) {
        const audioRes = await ensureAudioDelay(video, state, effectiveMs);
        if (!audioRes.ok) {
          return audioRes;
        }
        applyEffectiveDelayToEngine(state, effectiveMs);
      } else if (state.delayNode) {
        if (state.ctx && state.ctx.state === 'suspended') {
          await state.ctx.resume();
        }
        applyEffectiveDelayToEngine(state, 0);
      }

      window.__biliAudioDelayLastMs = baseMs;
      window.__biliAudioDelayScaleByRate = useScaleByRate;
      return {
        ok: true,
        ms: baseMs,
        effectiveMs,
        mode: baseMs > 0 ? 'audio' : 'native'
      };
    }

    // baseMs < 0：画面延迟模式
    if (state.delayNode) {
      if (state.ctx && state.ctx.state === 'suspended') {
        await state.ctx.resume();
      }
      state.delayNode.delayTime.value = 0;
    }

    const videoRes = await startOrUpdateVideoDelay(video, state, Math.max(0, Math.abs(effectiveMs)));
    if (!videoRes.ok) {
      return videoRes;
    }

    applyEffectiveDelayToEngine(state, effectiveMs);
    window.__biliAudioDelayLastMs = baseMs;
    window.__biliAudioDelayScaleByRate = useScaleByRate;
    return {
      ok: true,
      ms: baseMs,
      effectiveMs,
      mode: 'video'
    };
  } catch (err) {
    return {
      ok: false,
      reason: 'exception',
      message: err && err.message ? err.message : String(err)
    };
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

  if (ms === null && scaleByRate === null) {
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

  return { ms, scaleByRate, effectiveMs };
}

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab || null;
}

async function applyDelay(ms) {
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

    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: applyAudioDelayInPage,
      args: [targetMs, currentScaleByRate]
    });

    const result = results && results[0] ? results[0].result : null;
    if (!result) {
      setStatus('脚本已执行，但未返回结果。', 'error');
      return;
    }

    if (result.ok) {
      hasActivePageState = true;
      updateStatusForDelay(result.ms, result.effectiveMs);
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

scaleByRateToggle.addEventListener('change', async () => {
  currentScaleByRate = scaleByRateToggle.checked;
  try {
    await chrome.storage.local.set({ [STORAGE_KEY_SCALE_BY_RATE]: currentScaleByRate });
  } catch {
    // 忽略存储写入异常
  }
  if (hasActivePageState || currentDelayMs !== 0) {
    applyDelay(currentDelayMs);
  }
});

// 初始化时先读取存储偏好，再同步当前标签页已设置的状态
document.addEventListener('DOMContentLoaded', async () => {
  try {
    const stored = await chrome.storage.local.get({ [STORAGE_KEY_SCALE_BY_RATE]: true });
    currentScaleByRate = stored[STORAGE_KEY_SCALE_BY_RATE] !== false;
    scaleByRateToggle.checked = currentScaleByRate;
  } catch {
    currentScaleByRate = true;
    scaleByRateToggle.checked = true;
  }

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
        currentDelayMs = Math.round(pageState.ms);
        syncSlider(currentDelayMs);
        updateLabel(currentDelayMs);
        updateStatusForDelay(currentDelayMs, pageState.effectiveMs);
      }
      if (typeof pageState.scaleByRate === 'boolean') {
        currentScaleByRate = pageState.scaleByRate;
        scaleByRateToggle.checked = currentScaleByRate;
      }
    }
  } catch {
    // 内置页面或无权访问页面静默忽略初始化读取
  }
});
