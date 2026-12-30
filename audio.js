// Keep only the active capture alive, including while permission is pending.
let active;

export function stop() {
  if (!active) return;
  active.cancelled = true;
  if (active.recorder?.state === 'recording') active.recorder.stop();
}

export async function record(seconds, settings = {}, onLevel) {
  if (active) throw new Error('A recording is already in progress.');
  if (!navigator.mediaDevices?.getUserMedia || !globalThis.MediaRecorder) {
    throw new Error('Recording needs a supported browser on localhost or HTTPS.');
  }
  const session = active = {};
  let stream, context, frame, timer;
  try {
    if (onLevel) context = new AudioContext();
    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        deviceId: settings.deviceId ? { exact: settings.deviceId } : undefined,
        noiseSuppression: settings.noise ?? true,
        echoCancellation: settings.echo ?? true,
        autoGainControl: settings.auto ?? true
      }
    });
    if (session.cancelled) throw new DOMException('Recording cancelled.', 'AbortError');
    const recorder = session.recorder = new MediaRecorder(stream);
    const parts = [];
    const finished = new Promise((resolve, reject) => {
      recorder.ondataavailable = ({ data }) => { if (data.size) parts.push(data); };
      recorder.onerror = event => reject(event.error || new Error('Recording failed.'));
      recorder.onstop = () => {
        if (!parts.length) return reject(new Error('No audio captured. Try again.'));
        resolve({ blob: new Blob(parts, { type: parts[0].type || recorder.mimeType }) });
      };
    });
    if (context) {
      const analyser = context.createAnalyser();
      analyser.fftSize = 1024;
      context.createMediaStreamSource(stream).connect(analyser);
      const samples = new Float32Array(analyser.fftSize);
      function meter() {
        analyser.getFloatTimeDomainData(samples);
        let peak = 0;
        for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
        onLevel(Math.min(1, peak));
        frame = requestAnimationFrame(meter);
      }
      frame = requestAnimationFrame(meter);
    }
    recorder.start();
    if (seconds > 0) timer = setTimeout(stop, seconds * 1000);
    return await finished;
  } finally {
    clearTimeout(timer);
    cancelAnimationFrame(frame);
    stream?.getTracks().forEach(track => track.stop());
    context?.close();
    active = null;
  }
}

const RATE = 44100;
const bufferCache = new WeakMap();
const peaksCache = new WeakMap();

function computePeaks(audio) {
  const values = Array(180).fill(0);
  let max = 0;
  for (let c = 0; c < audio.numberOfChannels; c++) {
    const samples = audio.getChannelData(c);
    for (let i = 0; i < samples.length; i++) {
      const bin = Math.floor(i * values.length / samples.length);
      const value = Math.abs(samples[i]);
      if (value > values[bin]) values[bin] = value;
      if (value > max) max = value;
    }
  }
  return max ? values.map(value => value / max) : values;
}

function decodeCached(ctx, blob) {
  let pending = bufferCache.get(blob);
  if (!pending) {
    pending = blob.arrayBuffer().then(bytes => ctx.decodeAudioData(bytes)).catch(err => {
      bufferCache.delete(blob);
      throw err;
    });
    bufferCache.set(blob, pending);
  }
  return pending;
}

export async function peaks(blob, ctx) {
  if (!blob) return Array(180).fill(0);
  const cached = peaksCache.get(blob);
  if (cached) return cached;
  const promise = (async () => {
    const audio = ctx
      ? await decodeCached(ctx, blob)
      : await new OfflineAudioContext(1, 1, RATE).decodeAudioData(await blob.arrayBuffer());
    return computePeaks(audio);
  })().catch(err => {
    peaksCache.delete(blob);
    throw err;
  });
  peaksCache.set(blob, promise);
  return promise;
}

async function decodeBatch(ctx, items, onProgress, signal, useCache = false) {
  const results = new Array(items.length);
  let cursor = 0;
  let done = 0;
  async function worker() {
    while (cursor < items.length) {
      signal?.throwIfAborted();
      const i = cursor++;
      const clip = items[i];
      if (clip) {
        try {
          results[i] = useCache
            ? await decodeCached(ctx, clip)
            : await ctx.decodeAudioData(await clip.arrayBuffer());
        } catch (err) {
          console.warn('Skipping undecodable clip at index ' + i + ':', err.message);
          results[i] = null;
        }
      } else {
        results[i] = null;
      }
      done++;
      onProgress?.(done, items.length);
    }
  }
  await Promise.all(Array.from({ length: Math.min(8, items.length) }, worker));
  return results;
}

export async function render(lines, backing) {
  const temp = new OfflineAudioContext(2, 1, RATE);
  const bed = backing && await temp.decodeAudioData(await backing.arrayBuffer());
  const seconds = lines.reduce((end, line) =>
    Math.max(end, line.start + line.duration), bed?.duration || 0);
  if (!Number.isFinite(seconds) || seconds <= 0) throw new Error('Empty timeline.');
  const mix = new OfflineAudioContext(2, Math.ceil(seconds * RATE), RATE);
  const clips = lines.map(({ take, original, volume = 1 }) => volume ? (take || original) : null);
  const buffers = await decodeBatch(mix, clips);
  function add(buffer, start, length, volume, skip = 0) {
    if (length <= 0 || skip >= buffer.duration) return;
    const source = mix.createBufferSource();
    const gain = mix.createGain();
    source.buffer = buffer;
    gain.gain.value = volume;
    source.connect(gain).connect(mix.destination);
    source.start(start, skip, length);
  }
  if (bed) add(bed, 0, bed.duration, 1);
  lines.forEach(({ start, duration, volume = 1, offset = 0 }, i) => {
    const audio = buffers[i];
    if (!audio) return;
    // Keep shifted takes inside the cue, so they cannot bleed into adjacent lines.
    const delay = Math.max(0, offset);
    add(audio, start + delay, duration - delay, volume, Math.max(0, -offset));
  });
  return stereoWav(await mix.startRendering());
}

export async function prepareMix(ctx, lines, backing, { startOffset = 0, onProgress, onEnd, signal } = {}) {
  const bed = backing ? await decodeCached(ctx, backing) : null;
  signal?.throwIfAborted();
  const offsetFrom = Math.max(0, startOffset);
  const activeLines = lines.map((line, i) => ({ line, i }))
    .filter(({ line }) => line.start + line.duration > offsetFrom);
  const clips = activeLines.map(({ line }) => (line.volume ?? 1) ? (line.take || line.original) : null);
  const buffers = await decodeBatch(ctx, clips, onProgress, signal, true);
  signal?.throwIfAborted();
  const duration = lines.reduce((end, line) =>
    Math.max(end, line.start + line.duration), bed?.duration || 0);
  const remaining = duration - offsetFrom;
  if (!Number.isFinite(remaining) || remaining <= 0) throw new Error('Empty timeline.');
  let startAt = null;
  let timer = null;
  let stopped = false;
  let paused = false;
  let pausedElapsed = 0;
  const sources = [];
  function schedule(buffer, offsetStart, length, volume, skip = 0) {
    if (length <= 0 || skip >= buffer.duration) return;
    const source = ctx.createBufferSource();
    const gain = ctx.createGain();
    source.buffer = buffer;
    gain.gain.value = volume;
    source.connect(gain).connect(ctx.destination);
    source.start(startAt + offsetStart, skip, length);
    sources.push(source);
  }
  function armEndTimer(waitSec) {
    clearTimeout(timer);
    timer = setTimeout(() => onEnd?.(), Math.max(0, Math.ceil((waitSec + 0.15) * 1000)));
  }
  return {
    duration,
    async start() {
      if (stopped || startAt !== null) return;
      await ctx.resume();
      signal?.throwIfAborted();
      if (stopped) return;
      startAt = ctx.currentTime + 0.04;
      if (bed && offsetFrom < bed.duration) {
        schedule(bed, 0, bed.duration - offsetFrom, 1, offsetFrom);
      }
      activeLines.forEach(({ line }, idx) => {
        const audio = buffers[idx];
        if (!audio) return;
        const { start, duration: len, volume = 1, offset = 0 } = line;
        const delay = Math.max(0, offset);
        const clipStart = start + delay;
        const clipEnd = start + len;
        const trimFront = Math.max(0, offsetFrom - clipStart);
        const when = Math.max(0, clipStart - offsetFrom);
        const playLen = clipEnd - Math.max(clipStart, offsetFrom);
        schedule(audio, when, playLen, volume, Math.max(0, -offset) + trimFront);
      });
      armEndTimer(remaining);
    },
    async pause() {
      if (stopped || paused || startAt === null) return;
      paused = true;
      pausedElapsed = Math.max(0, ctx.currentTime - startAt);
      clearTimeout(timer);
      await ctx.suspend().catch(() => {});
    },
    async resume() {
      if (stopped || !paused) return;
      await ctx.resume().catch(() => {});
      if (stopped) return;
      paused = false;
      armEndTimer(remaining - pausedElapsed);
    },
    isPaused: () => paused,
    currentTime: () => {
      if (startAt === null) return offsetFrom;
      return offsetFrom + (paused ? pausedElapsed : Math.max(0, ctx.currentTime - startAt));
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
      for (const source of sources) {
        try { source.stop(); } catch {}
      }
      if (paused) {
        paused = false;
        ctx.resume().catch(() => {});
      }
    }
  };
}

function stereoWav(audio) {
  const bytes = audio.length * 4;
  const data = new DataView(new ArrayBuffer(44 + bytes));
  const tag = (at, str) => {
    for (let i = 0; i < str.length; i++) data.setUint8(at + i, str.charCodeAt(i));
  };
  tag(0, 'RIFF');
  data.setUint32(4, 36 + bytes, true);
  tag(8, 'WAVEfmt ');
  data.setUint32(16, 16, true);
  data.setUint16(20, 1, true);
  data.setUint16(22, 2, true);
  data.setUint32(24, RATE, true);
  data.setUint32(28, RATE * 4, true);
  data.setUint16(32, 4, true);
  data.setUint16(34, 16, true);
  tag(36, 'data');
  data.setUint32(40, bytes, true);
  const channels = [audio.getChannelData(0), audio.getChannelData(1)];
  let peak = 1;
  for (const channel of channels) {
    for (let i = 0; i < channel.length; i++) peak = Math.max(peak, Math.abs(channel[i]));
  }
  for (let c = 0; c < 2; c++) {
    for (let i = 0; i < audio.length; i++) {
      data.setInt16(44 + i * 4 + c * 2, Math.round(channels[c][i] / peak * 32767), true);
    }
  }
  return new Blob([data], { type: 'audio/wav' });
}
