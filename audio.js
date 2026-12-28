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

export async function peaks(blob) {
  const values = Array(180).fill(0);
  if (!blob) return values;
  const decoder = new OfflineAudioContext(1, 1, RATE);
  const audio = await decoder.decodeAudioData(await blob.arrayBuffer());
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

export async function render(lines, backing) {
  const bed = backing && await new OfflineAudioContext(2, 1, RATE)
    .decodeAudioData(await backing.arrayBuffer());
  const seconds = lines.reduce((end, line) =>
    Math.max(end, line.start + line.duration), bed?.duration || 0);
  if (!Number.isFinite(seconds) || seconds <= 0) throw new Error('Empty timeline.');
  const mix = new OfflineAudioContext(2, Math.ceil(seconds * RATE), RATE);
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
  for (const { start, duration, take, original, volume = 1, offset = 0 } of lines) {
    const clip = take || original;
    if (!clip || !volume) continue;
    const audio = await mix.decodeAudioData(await clip.arrayBuffer());
    // Keep shifted takes inside the cue, so they cannot bleed into adjacent lines.
    const delay = Math.max(0, offset);
    add(audio, start + delay, duration - delay, volume, Math.max(0, -offset));
  }
  return stereoWav(await mix.startRendering());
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
