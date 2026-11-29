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

class DelayProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.engine = createDelayEngine(sampleRate);
    this.port.onmessage = event => this.engine.command(event.data);
  }

  process(inputs, outputs) {
    this.engine.process(inputs[0], outputs[0]);
    return true;
  }
}

registerProcessor('bili-delay-wsola', DelayProcessor);
