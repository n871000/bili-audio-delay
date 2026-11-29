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

// 注入到目标页面执行：统一调度声音延迟（Web Audio）与画面延迟（Canvas 帧缓冲）
async function applyAudioDelayInPage(ms, scaleByRate = true, smoothMode = 'high', workletUrl, seekSyncMode = 'sync-start') {
  const baseMs = Math.round(Number(ms) || 0);
  const useScaleByRate = scaleByRate !== false;
  const useSmoothMode = smoothMode === false || smoothMode === 'off' ? 'off' : smoothMode === 'low' ? 'low' : 'high';

  function computeEffectiveMs(base, scale, playbackRate) {
    if (scale && typeof playbackRate === 'number' && Number.isFinite(playbackRate) && playbackRate > 0) {
      return Math.round(base / playbackRate);
    }
    return base;
  }

  // Self-contained so the worklet can run exactly the same code as the fallback.
function createDelayEngine(rate) {
  let frameSize = Math.max(64, Math.round(0.02 * rate));
  frameSize += frameSize & 1;
  const hop = frameSize / 2;
  const radius = Math.max(32, Math.round(0.015 * rate));
  const maxDelay = Math.round(179.9 * rate);
  const fade = Float64Array.from({ length: hop + 1 }, (_, i) =>
    0.5 - 0.5 * Math.cos(2 * Math.PI * i / frameSize));
  const N = 2048, Hs = 256, half = N / 2;
  const transientMinBin = Math.ceil(2000 * N / rate);
  const windowEnergy = 3.0; // Sum of squared Hann windows at eightfold overlap.
  const tau = 2 * Math.PI;
  const window = Float64Array.from({ length: N }, (_, i) => 0.5 - 0.5 * Math.cos(tau * i / N));
  const cos = Float64Array.from({ length: half }, (_, k) => Math.cos(tau * k / N));
  const sin = Float64Array.from({ length: half }, (_, k) => Math.sin(tau * k / N));
  const reversed = new Uint16Array(N);
  const dryWeight = new Float64Array(N);
  for (let i = 0; i < N; i++) {
    reversed[i] = (reversed[i >> 1] >> 1) | ((i & 1) * half);
    const missing = i < Hs ? 1 : dryWeight[i - Hs];
    dryWeight[i] = Math.max(0, missing - window[i] ** 2 / windowEnergy);
  }

  function fft(re, im, inverse) {
    for (let i = 0; i < N; i++) {
      const j = reversed[i];
      if (j <= i) continue;
      const r = re[i], v = im[i];
      re[i] = re[j]; im[i] = im[j];
      re[j] = r; im[j] = v;
    }
    for (let span = 2; span <= N; span *= 2) {
      const step = N / span;
      for (let base = 0; base < N; base += span) {
        for (let j = 0; j < span / 2; j++) {
          const a = base + j, b = a + span / 2, k = j * step;
          const c = cos[k], v = inverse ? sin[k] : -sin[k];
          const r = c * re[b] - v * im[b], h = v * re[b] + c * im[b];
          re[b] = re[a] - r; im[b] = im[a] - h;
          re[a] += r; im[a] += h;
        }
      }
    }
    // The inverse scale is folded into the synthesis window below.
  }

  const re = new Float64Array(N), im = new Float64Array(N);
  const totalMag = new Float64Array(half + 1);
  const peaks = new Uint16Array(half + 1);

  function synthesize(t, pos) {
    // Fit the forward analysis window into recorded input at sub-window delays.
    const actualPos = Math.min(Math.round(pos), write - N + 1);
    const Ha = actualPos - t.prevPos;
    t.voices.length = Math.min(t.voices.length, rings.length);
    totalMag.fill(0);
    for (let ch = 0; ch < rings.length; ch++) {
      const voice = t.voices[ch] ??= {
        mag: new Float64Array(half + 1), phase: new Float64Array(half + 1),
        prev: new Float64Array(half + 1), synth: new Float64Array(half + 1),
        ola: new Float64Array(N), start: t.done
      };
      const { mag, phase } = voice;
      for (let i = 0; i < N; i++) re[i] = read(rings[ch], actualPos + i) * window[i];
      im.fill(0);
      fft(re, im, false);
      for (let k = 0; k <= half; k++) {
        mag[k] = Math.hypot(re[k], im[k]);
        phase[k] = Math.atan2(im[k], re[k]);
        totalMag[k] += mag[k];
      }
    }

    let count = 0, flux = 0, totalSum = 0;
    for (let k = 0; k <= half; k++) {
      flux += Math.max(0, totalMag[k] - t.prevTotalMag[k]);
      totalSum += totalMag[k];
      if ((k && totalMag[k] < totalMag[k - 1]) || (k < half && totalMag[k] < totalMag[k + 1])) continue;
      peaks[count++] = k;
    }
    const transient = t.hasPrevMag && totalSum > 1e-3 && flux > 0.5 * totalSum;

    for (const { mag, phase, prev, synth, ola, start } of t.voices) {
      if (start === t.done) {
        synth.set(phase);
      } else {
        for (let j = 0; j < count; j++) {
          const k = peaks[j];
          const omega = tau * k / N;
          const delta = phase[k] - prev[k] - Ha * omega;
          const residual = delta - tau * Math.round(delta / tau);
          const trueFreq = omega + (Ha ? residual / Ha : 0);
          synth[k] = (synth[k] + Hs * trueFreq) % tau;
        }
        for (let k = 0, j = 0; k <= half; k++) {
          if (j + 1 < count && 2 * k > peaks[j] + peaks[j + 1]) j++;
          const p = peaks[j];
          // Ascending order lets low bins lock to propagated peaks before any high peak resets.
          if (transient && k >= transientMinBin) synth[k] = phase[k];
          else if (k !== p) synth[k] = synth[p] + (phase[k] - phase[p]);
        }
      }
      prev.set(phase);
      for (let k = 0; k <= half; k++) {
        re[k] = mag[k] * Math.cos(synth[k]);
        im[k] = k === 0 || k === half ? 0 : mag[k] * Math.sin(synth[k]);
        if (k > 0 && k < half) {
          re[N - k] = re[k];
          im[N - k] = -im[k];
        }
      }
      fft(re, im, true);
      for (let i = 0; i < N; i++) {
        ola[(t.done + i) % N] += re[i] * window[i] / (N * windowEnergy);
      }
    }
    t.prevTotalMag.set(totalMag);
    t.hasPrevMag = true;
    t.prevPos = actualPos;
  }

  const margin = Math.max(frameSize + radius, N);
  let capacity = Math.ceil(4 * rate) + margin;
  let rings = [];
  let write = 0; // Absolute sample positions survive wraparound and growth.
  let oldest = 0;
  let target = 0;
  let transition = null;

  function grow(required) {
    if (required <= capacity) return;
    const size = Math.min(maxDelay + margin, Math.max(required, capacity * 2));
    rings = rings.map(old => {
      const next = new Float32Array(size);
      for (let pos = oldest; pos < write;) {
        const from = pos % capacity;
        const to = pos % size;
        const count = Math.min(write - pos, capacity - from, size - to);
        next.set(old.subarray(from, from + count), to);
        pos += count;
      }
      return next;
    });
    capacity = size;
  }

  function read(ring, pos) {
    return pos < oldest || pos > write ? 0 : ring[pos % capacity];
  }

  // Use one shared offset for all channels. Compare only recorded samples,
  // using the preceding waveform when there is too little lookahead.
  function align(ideal, continuation) {
    const center = Math.min(write, Math.round(ideal));
    const low = Math.max(oldest, center - radius);
    const high = Math.min(write, center + radius);
    const end = Math.min(hop - 1, write - Math.max(high, continuation));
    const start = Math.max(end - hop + 1, oldest - Math.min(low, continuation));
    if (high < low || end - start < 31) return center;
    let best = center;
    let bestScore = -Infinity;
    function score(pos) {
      let dot = 0, energy = 0;
      for (const ring of rings) {
        for (let i = start; i <= end; i += 2) {
          const value = ring[(pos + i) % capacity];
          dot += value * ring[(continuation + i) % capacity];
          energy += value * value;
        }
      }
      // Reference energy is constant across candidates.
      const similarity = energy > 0 ? dot / Math.sqrt(energy) : 0;
      if (similarity > bestScore ||
          (similarity === bestScore && Math.abs(pos - center) < Math.abs(best - center))) {
        bestScore = similarity;
        best = pos;
      }
    }
    for (let pos = low; pos <= high; pos += 4) score(pos);
    const coarse = best;
    for (let pos = Math.max(low, coarse - 3); pos <= Math.min(high, coarse + 3); pos++) score(pos);
    return best;
  }

  function command(message) {
    if (message.type === 'reset') {
      oldest = write; // Invalidate history in O(1), retaining the selected delay.
      transition = null;
      return;
    }
    if (message.type !== 'setTarget') return;
    const next = Math.min(maxDelay, Math.max(0, Math.round(message.delaySamples)));
    if (!Number.isFinite(next)) return;
    const mode = message.smoothMode ?? (message.smooth === true ? 'high' : 'off');
    if (mode !== 'off' && next === target) return;
    grow(next + margin);
    const previous = transition;
    const d1 = previous
      ? previous.d1 + previous.done * (1 - (previous.length + previous.d1 - previous.target) / previous.length)
      : target;
    target = next;
    transition = null;
    if (mode === 'off' || (mode === 'low' && next <= rate / 1000) || (mode !== 'high' && Math.abs(next - d1) <= rate / 1000) || next === d1) return;
    const length = mode === 'high'
      ? (d1 >= next ? next : Math.max(next, Math.round((next - d1) / 0.28)))
      : next;
    const origin = write - d1;
    // On retrigger, keep a short continuation of the old mix. Flatten it
    // into a buffer so repeated commands never build a chain of transitions.
    let carry = null;
    if (previous && (previous.mode === 'high' || previous.mode === 'release') && previous.done > 0) {
      carry = rings.map((ring, ch) => Float32Array.from({ length: Hs }, (_, i) =>
        mix(previous, ring, ch, 0, previous.done + i, write + i, write - 1)));
    } else if (previous && previous.done > 0) {
      const count = Math.min(hop, Math.max(0, write - Math.max(previous.frame, previous.tail)
        - (previous.done % hop || hop)));
      if (count > 0) {
        const offset = previous.done % hop || hop;
        carry = rings.map((ring, ch) => Float32Array.from({ length: count }, (_, i) =>
          mix(previous, ring, ch, offset + i, previous.done + i, write + i)));
      }
    } else if (previous) {
      carry = previous.carry;
    }
    // A zero-length acceleration lands on the live tap immediately. Keep a
    // short output crossfade without creating a zero-length timing ramp.
    if (!length) {
      transition = { mode: 'release', d1: next, target: next, length: Hs, done: 0,
        frame: Math.round(origin), tail: Math.round(origin), carry };
      return;
    }
    const frame = Math.round(origin);
    transition = { d1, origin, frame, tail: frame, done: 0, length, target: next, mode, carry, voices: [], prevPos: 0,
      prevTotalMag: new Float64Array(half + 1), hasPrevMag: false };
  }

  function mix(t, ring, ch, offset, elapsed, clock, latest = write) {
    let sample;
    if (t.mode === 'high') {
      const voice = t.voices[ch];
      const age = voice ? elapsed - voice.start : 0;
      sample = voice ? voice.ola[elapsed % N] : 0;
      if (age < N) sample += dryWeight[age] * read(ring, Math.min(latest, clock - Math.round(t.d1)));
    } else if (t.mode === 'release') {
      sample = read(ring, Math.min(latest, t.frame + elapsed));
    } else {
      const weight = fade[Math.min(hop, offset)];
      sample = read(ring, t.tail + offset) * (1 - weight) + read(ring, t.frame + offset) * weight;
    }
    const carry = t.carry && t.carry[ch];
    if (carry && elapsed < carry.length) {
      const blend = fade[Math.floor(hop * elapsed / carry.length)];
      sample = carry[elapsed] * (1 - blend) + sample * blend;
    }
    // End on the exact direct tap, even for partial hops and sub-frame targets.
    const remaining = t.length - elapsed - 1;
    const span = Math.min(hop, t.length - 1);
    if (remaining <= 0) return read(ring, Math.min(latest, clock - t.target));
    if (remaining < span) {
      const blend = fade[Math.max(0, Math.round(hop * remaining / span))];
      sample = sample * blend + read(ring, Math.min(latest, clock - t.target)) * (1 - blend);
    }
    return sample;
  }

  function process(input, output) {
    if (!output.length) return;
    const channels = input.length || output.length;
    while (rings.length < channels) rings.push(new Float32Array(capacity));
    rings.length = channels;
    for (let i = 0; i < output[0].length; i++, write++) {
      oldest = Math.max(oldest, write - capacity + 1);
      const slot = write % capacity;
      for (let ch = 0; ch < channels; ch++) rings[ch][slot] = input[ch] ? input[ch][i] : 0;
      const t = transition;
      const offset = t ? t.done % hop : 0;
      if (t?.mode === 'high' && t.done % Hs === 0) {
        synthesize(t, t.origin + t.done * (t.length + t.d1 - t.target) / t.length);
      } else if (t && t.mode !== 'high' && t.mode !== 'release' && t.done && !offset) {
        t.tail = t.frame + hop;
        t.frame = align(t.origin + t.done * (t.length + t.d1 - t.target) / t.length, t.tail);
      }
      for (let ch = 0; ch < output.length; ch++) {
        const ring = rings[ch];
        output[ch][i] = !ring ? 0 : t
          ? mix(t, ring, ch, offset, t.done, write)
          : read(ring, write - target);
      }
      if (t?.mode === 'high') {
        for (const voice of t.voices) voice.ola[t.done % N] = 0;
      }
      if (t && ++t.done === t.length) transition = null;
    }
  }
  return { command, process };
}

  async function createCarrier(ctx, workletUrl) {
    function carrier(carrierType, node, command) {
      console.debug('[bili-audio-delay] audio carrier:', carrierType);
      return { node, command };
    }
    if (ctx.audioWorklet && typeof AudioWorkletNode === 'function') {
      async function load(url, carrierType) {
        await ctx.audioWorklet.addModule(url);
        const node = new AudioWorkletNode(ctx, 'bili-delay-wsola');
        return carrier(carrierType, node, message => node.port.postMessage(message));
      }
      try {
        return await load(workletUrl, 'worklet-ext');
      } catch {
        // Try an inline module if the extension resource cannot be loaded.
      }
      try {
        const module = `const createEngine = ${createDelayEngine.toString()};
          class DelayProcessor extends AudioWorkletProcessor {
            constructor() {
              super();
              this.engine = createEngine(sampleRate);
              this.port.onmessage = event => this.engine.command(event.data);
            }
            process(inputs, outputs) {
              this.engine.process(inputs[0], outputs[0]);
              return true;
            }
          }
          registerProcessor('bili-delay-wsola', DelayProcessor);`;
        const url = URL.createObjectURL(new Blob([module], { type: 'text/javascript' }));
        try {
          return await load(url, 'worklet-blob');
        } finally {
          URL.revokeObjectURL(url);
        }
      } catch {
        // Blob modules may be blocked by the page's CSP.
      }
    }
    const engine = createDelayEngine(ctx.sampleRate);
    const node = ctx.createScriptProcessor(2048, 2, 2);
    node.onaudioprocess = ({ inputBuffer, outputBuffer }) => {
      const channels = buffer => Array.from({ length: buffer.numberOfChannels }, (_, ch) => buffer.getChannelData(ch));
      engine.process(channels(inputBuffer), channels(outputBuffer));
    };
    return carrier('script-processor', node, engine.command);
  }

  function applyAudioTarget(state, effectiveMs, smoothMode = 'off') {
    const targetMs = Math.max(0, Math.min(179900, effectiveMs));
    state.audioCommand({ type: 'setTarget', delaySamples: Math.round(targetMs * state.ctx.sampleRate / 1000),
      smoothMode, smooth: smoothMode !== 'off' });
    state.audioTargetMs = targetMs;
  }

  function ensureRateChangeListener(video, state) {
    if (state.rateChangeHandler) return;
    state.rateChangeHandler = () => {
      if (!state.baseMs || state.scaleByRate !== true) return;
      const effectiveMs = computeEffectiveMs(state.baseMs, state.scaleByRate, video.playbackRate);
      if (state.baseMs > 0 && state.delayNode) {
        applyAudioTarget(state, effectiveMs,
          state.ctx.state === 'running' && !video.paused ? state.smoothRateChangeMode : 'off');
      } else if (state.baseMs < 0 && state.videoDelayActive) {
        state.delayMs = Math.abs(effectiveMs);
        state.seekRamp = null;
      }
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
    state.frameGeneration = (state.frameGeneration || 0) + 1;
    state.seekRamp = null;
    if (!Array.isArray(state.frames)) return;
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
    finishPreroll(video, state);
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

  function finishPreroll(video, state) {
    const run = state.preroll;
    if (!run) return;
    state.preroll = null;
    cancelAnimationFrame(run.raf);
    clearTimeout(run.timeout);
    run.canvas?.remove();
    if (run.audio) state.outputGain.gain.value = 1;
    else video.muted = run.wasMuted;
  }

  function startPreroll(video, state, delaySec) {
    const targetTime = video.currentTime;
    const rate = video.playbackRate > 0 ? video.playbackRate : 1;
    const prerollTarget = Math.max(0, targetTime - delaySec * rate);
    if (targetTime - prerollTarget < 0.05) return;

    const run = { audio: state.baseMs > 0, wasMuted: video.muted };
    state.preroll = run;
    if (run.audio) {
      state.outputGain.gain.value = 0;
      if (typeof createImageBitmap === 'function') {
        (async () => {
          let bitmap;
          try {
            bitmap = await createImageBitmap(video);
            if (state.preroll !== run || !video.parentElement) return;
            const canvas = document.createElement('canvas');
            const overlay = { canvas, canvasCtx: canvas.getContext('2d') };
            if (!overlay.canvasCtx) return;
            drawBitmapToCanvas(video, overlay, bitmap);
            syncCanvasLayout(video, overlay);
            video.parentElement.insertBefore(canvas, video.nextSibling);
            run.canvas = canvas;
          } catch {
            // 页面不允许定格时仍继续音频预缓冲。
          } finally {
            closeBitmapSafe(bitmap);
          }
        })();
      }
    } else {
      video.muted = true;
    }

    const monitor = () => {
      if (state.preroll !== run) return;
      if (video.paused || (!video.seeking && state.internalSeekTime == null && video.currentTime >= targetTime - 0.02)) {
        finishPreroll(video, state);
      } else {
        run.raf = requestAnimationFrame(monitor);
      }
    };
    try {
      state.internalSeekTime = prerollTarget;
      video.currentTime = prerollTarget;
      run.raf = requestAnimationFrame(monitor);
      run.timeout = setTimeout(() => finishPreroll(video, state), (delaySec + 1.5) * 1000);
    } catch {
      state.internalSeekTime = null;
      finishPreroll(video, state);
    }
  }

  function ensureSeekListeners(video, state) {
    if (state.seekListenersBound) return;
    state.seekListenersBound = true;
    video.addEventListener('pause', () => finishPreroll(video, state));
    video.addEventListener('emptied', () => {
      state.internalSeekTime = null;
      finishPreroll(video, state);
    });
    video.addEventListener('seeking', () => {
      if (state.internalSeekTime != null && Math.abs(video.currentTime - state.internalSeekTime) < 0.05) return;
      state.internalSeekTime = null;
      finishPreroll(video, state);
    });
    video.addEventListener('seeked', () => {
      const internal = state.internalSeekTime != null;
      state.internalSeekTime = null;
      state.audioCommand?.({ type: 'reset' });
      if (state.videoDelayActive) clearFrames(state);
      if (internal) return;
      finishPreroll(video, state);
      const audio = state.baseMs > 0;
      if (audio ? !state.outputGain : !state.videoDelayActive) return;
      const delayMs = audio ? state.audioTargetMs : state.delayMs;
      if (!audio && (video.paused || state.seekSyncMode !== 'off') && video.readyState >= 2) {
        try {
          drawBitmapToCanvas(video, state, video);
        } catch {
          // 保留原画面直到下一帧可用。
        }
      }
      if (state.seekSyncMode === 'zero-wait') {
        if (audio) {
          applyAudioTarget(state, 0);
          applyAudioTarget(state, delayMs, state.smoothRateChangeMode === 'off' ? 'high' : state.smoothRateChangeMode);
        } else {
          state.seekRamp = { startTime: performance.now(), durationMs: Math.max(800, Math.round(delayMs / 0.28)), targetMs: delayMs };
        }
      } else if (state.seekSyncMode === 'sync-start' && delayMs > 50 && !video.paused) {
        startPreroll(video, state, delayMs / 1000);
      }
    });
  }

  function ensureAudioListeners(video, state) {
    if (state.audioListenersBound) return;
    state.audioListenersBound = true;

    state.onAudioPause = () => {
      if (state.audioTargetMs > 0) {
        applyAudioTarget(state, state.audioTargetMs);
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

    video.addEventListener('pause', state.onAudioPause);
    video.addEventListener('play', state.onAudioPlay);
    video.addEventListener('playing', state.onAudioPlay);
  }

  async function ensureAudioDelay(video, state) {
    if (!state.ctx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) {
        return { ok: false, reason: 'unsupported', message: '当前浏览器不支持 Web Audio API。' };
      }
      state.ctx = new AudioCtx();
    }
    if (!state.delayNode) {
      if (!state.audioInit) {
        state.audioInit = createCarrier(state.ctx, workletUrl).then(({ node, command }) => {
          state.source = state.ctx.createMediaElementSource(video);
          state.source.connect(node);
          state.outputGain = state.ctx.createGain();
          node.connect(state.outputGain);
          state.outputGain.connect(state.ctx.destination);
          state.delayNode = node;
          state.audioCommand = command;
          ensureAudioListeners(video, state);
        }).finally(() => { state.audioInit = null; });
      }
      await state.audioInit;
    }

    const effectiveMs = computeEffectiveMs(state.baseMs, state.scaleByRate, video.playbackRate);
    applyAudioTarget(state, effectiveMs);
    if (video.paused && state.audioTargetMs > 0) {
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

    state.onEmptied = () => clearFrames(state);
    state.onVideoPause = () => {
      if (state.pausedAt === null) {
        state.pausedAt = performance.now();
      }
    };
    state.onVideoPlay = () => {
      if (state.pausedAt !== null) {
        const pauseDuration = performance.now() - state.pausedAt;
        if (state.seekRamp) state.seekRamp.startTime += performance.now() - Math.max(state.pausedAt, state.seekRamp.startTime);
        for (let i = 0; i < state.frames.length; i++) {
          state.frames[i].captureTime += pauseDuration;
        }
        state.pausedAt = null;
      }
    };
    video.addEventListener('emptied', state.onEmptied);
    video.addEventListener('pause', state.onVideoPause);
    video.addEventListener('play', state.onVideoPlay);
    video.addEventListener('playing', state.onVideoPlay);

    // 预先捕获首帧（验证 DRM/跨域可用性，并避免暂停状态下黑屏）
    if (video.readyState >= 2) {
      try {
        const generation = state.frameGeneration;
        const probeBitmap = await createImageBitmap(video);
        if (!state.videoDelayActive) {
          closeBitmapSafe(probeBitmap);
          return { ok: true };
        }
        if (generation === state.frameGeneration) drawBitmapToCanvas(video, state, probeBitmap);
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
      const generation = state.frameGeneration;

      createImageBitmap(video)
        .then((bitmap) => {
          state.capturing = false;
          if (!state.videoDelayActive || generation !== state.frameGeneration) {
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
          if (state.videoDelayActive && generation === state.frameGeneration) {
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

      if (!video.paused && state.pausedAt === null && !state.preroll) {
        const now = performance.now();
        let effectiveDelayMs = state.delayMs;
        if (state.seekRamp) {
          const { startTime, durationMs, targetMs } = state.seekRamp;
          const progress = Math.min(1, (now - startTime) / durationMs);
          effectiveDelayMs = targetMs * progress;
          if (progress === 1) state.seekRamp = null;
        }
        const targetTime = now - effectiveDelayMs;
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

    finishPreroll(video, state);
    state.seekRamp = null;
    state.seekSyncMode = seekSyncMode;
    window.__biliAudioDelaySeekSyncMode = seekSyncMode;
    ensureSeekListeners(video, state);
    state.baseMs = baseMs;
    state.scaleByRate = useScaleByRate;
    state.smoothRateChangeMode = useSmoothMode;
    state.smoothRateChange = useSmoothMode !== 'off';
    ensureRateChangeListener(video, state);

    const effectiveMs = computeEffectiveMs(baseMs, useScaleByRate, video.playbackRate);

    if (baseMs >= 0) {
      if (state.videoDelayActive || state.canvas) {
        cleanupVideoDelay(video, state);
      }

      if (baseMs > 0) {
        const audioRes = await ensureAudioDelay(video, state);
        if (!audioRes.ok) {
          return audioRes;
        }
        if (state.baseMs !== baseMs || state.scaleByRate !== useScaleByRate ||
            state.smoothRateChangeMode !== useSmoothMode) return { ok: true, ms: state.baseMs,
          effectiveMs: computeEffectiveMs(state.baseMs, state.scaleByRate, video.playbackRate) };
      } else if (state.delayNode) {
        applyAudioTarget(state, 0);
        if (state.ctx.state === 'suspended') {
          await state.ctx.resume();
        }
      }

      window.__biliAudioDelayLastMs = baseMs;
      window.__biliAudioDelayScaleByRate = useScaleByRate;
      window.__biliAudioDelaySmoothRateChangeMode = useSmoothMode;
      return {
        ok: true,
        ms: baseMs,
        effectiveMs,
        mode: baseMs > 0 ? 'audio' : 'native'
      };
    }

    // baseMs < 0：画面延迟模式
    if (state.delayNode) {
      applyAudioTarget(state, 0);
      if (state.ctx.state === 'suspended') {
        await state.ctx.resume();
      }
    }

    const videoRes = await startOrUpdateVideoDelay(video, state, Math.max(0, Math.abs(effectiveMs)));
    if (!videoRes.ok) {
      return videoRes;
    }

    window.__biliAudioDelayLastMs = baseMs;
    window.__biliAudioDelayScaleByRate = useScaleByRate;
    window.__biliAudioDelaySmoothRateChangeMode = useSmoothMode;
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
      args: [targetMs, currentScaleByRate, currentSmoothMode, chrome.runtime.getURL('worklet.js'), currentSeekMode]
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
      smoothRateChangeMode: null
    });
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
        currentDelayMs = Math.round(pageState.ms);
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
