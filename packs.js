// Vendored fflate 0.8.2 keeps imported media on this device.
import { zipSync, unzipSync, strToU8, strFromU8 } from './vendor/fflate/esm/browser.js';

const types = new Map(Object.entries({
  svg: 'image/svg+xml',
  wav: 'audio/wav', mp3: 'audio/mpeg', ogg: 'audio/ogg', opus: 'audio/ogg',
  flac: 'audio/flac', m4a: 'audio/mp4', aac: 'audio/aac', weba: 'audio/webm',
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp',
  gif: 'image/gif', avif: 'image/avif', mp4: 'video/mp4', webm: 'video/webm',
  ogv: 'video/ogg', mov: 'video/quicktime'
}));
const ext = path => path.split('.').pop().toLowerCase();
const stem = path => path.replace(/\.[^./]+$/, '');
const base = path => path.split('/').pop();
const maxBytes = 256 * 1024 * 1024;

function checkCue({ start, duration }) {
  if (!Number.isFinite(start) || !Number.isFinite(duration) || start < 0 || duration <= 0)
    throw new Error('Each line needs a start time and a positive duration.');
  if (start + duration > 900) throw new Error('Split this session into packs of 15 minutes or less.');
}

export async function pack(project) {
  if (!project.lines?.length) throw new Error('Add a line before exporting.');
  const files = {};
  let bytes = 0;
  async function save(path, blob) {
    if (!blob) return;
    bytes += blob.size;
    if (bytes > maxBytes) throw new Error('Keep pack media under 256 MB.');
    const type = blob.type.split(';')[0].replace('audio/x-wav', 'audio/wav')
      .replace('audio/wave', 'audio/wav').replace('audio/x-m4a', 'audio/mp4')
      || types.get(ext(blob.name || ''));
    const suffix = [...types].find(([, mime]) => mime === type)?.[0];
    if (!suffix) throw new Error('Unsupported media type: ' + type);
    const filename = path + '.' + suffix;
    files[filename] = new Uint8Array(await blob.arrayBuffer());
    return filename;
  }
  const lines = [];
  for (const line of project.lines) {
    checkCue(line);
    const id = String(lines.length + 1).padStart(4, '0');
    const { start, duration, speaker, text, volume, offset } = line;
    lines.push({
      start, duration, speaker, text, volume, offset,
      original: await save('lines/' + id, line.original),
      image: await save('lines/' + id, line.image),
      take: await save('takes/' + id, line.take)
    });
  }
  const manifest = {
    version: 1, name: project.name, lines,
    backing: await save('backing', project.backing),
    video: await save('video', project.video)
  };
  files['voicemath.json'] = strToU8(JSON.stringify(manifest, null, 2));
  return new Blob([zipSync(files, { level: 0 })], { type: 'application/zip' });
}

export async function unpack(file) {
  if (file.size > maxBytes + 8 * 1024 * 1024) throw new Error('Choose a ZIP under 264 MB.');
  return unpackFiles(extractFiles(new Uint8Array(await file.arrayBuffer())), file.name);
}

export function extractFiles(archive, limit = maxBytes + 4 * 1024 * 1024) {
  let bytes = 0;
  let entries = 0;
  return unzipSync(archive, {
    filter({ name, originalSize, size }) {
      if (name.length > 512 || /(^|[/\\])(\.|__MACOSX)/.test(name)) return false;
      if (!types.has(ext(name)) && !/\.(txt|json)$/i.test(name)) return false;
      if (++entries > 2048) throw new Error('This pack contains too many files.');
      bytes += Math.max(originalSize, size);
      if (bytes > limit) throw new Error('This pack expands beyond the import size limit.');
      if (/\.(txt|json)$/i.test(name) && originalSize > 4 * 1024 * 1024)
        throw new Error('Oversized caption or manifest.');
      return true;
    }
  });
}

export async function unpackFiles(files, filename) {
  const paths = Object.keys(files).sort((a,b) => a.localeCompare(b, 'en', { numeric: true }));
  const manifest = paths.find(p => base(p).toLowerCase() === 'voicemath.json');
  const fallback = stem(filename || 'My pack');
  const blobs = new Map();
  function media(path, kind) {
    if (!path) return;
    const type = types.get(ext(path));
    if (!Object.hasOwn(files, path) || !type?.startsWith(kind + '/'))
      throw new Error('Missing or invalid ' + kind + ' file in pack.');
    if (!blobs.has(path)) blobs.set(path, new Blob([files[path]], { type }));
    return blobs.get(path);
  }
  if (manifest) {
    const data = JSON.parse(strFromU8(files[manifest]));
    if (data.version !== 1 || !Array.isArray(data.lines) || !data.lines.length)
      throw new Error('Unsupported or empty VoiceMath pack.');
    const root = manifest.slice(0, manifest.lastIndexOf('/') + 1);
    const resolve = (path, kind) => path && media(root + path, kind);
    const lines = data.lines.map(line => {
      checkCue(line);
      return {
        start: line.start, duration: line.duration,
        speaker: String(line.speaker || 'Voice'), text: String(line.text || ''),
        volume: Number.isFinite(line.volume) ? Math.max(0, Math.min(2, line.volume)) : 1,
        offset: Number.isFinite(line.offset) ? line.offset : 0,
        original: resolve(line.original, 'audio'), image: resolve(line.image, 'image'),
        take: resolve(line.take, 'audio')
      };
    });
    return { name: String(data.name || fallback), lines,
      video: resolve(data.video, 'video'), backing: resolve(data.backing, 'audio') };
  }

  // Loose packs use matching stems, with a unique basename fallback across folders.
  const audio = paths.filter(p => types.get(ext(p))?.startsWith('audio/'));
  const video = paths.find(p => types.get(ext(p))?.startsWith('video/'));
  const bed = audio.find(p => /^(backing|bgm|background|instrumental|music)$/i.test(stem(base(p))));
  const captions = paths.filter(p => ext(p) === 'txt');
  const images = paths.filter(p => types.get(ext(p))?.startsWith('image/'));
  if (!audio.some(path => path !== bed))
    throw new Error('No voice clips found. Choose a ZIP with audio files.');
  const decoder = new OfflineAudioContext(1, 1, 44100);
  const lines = [];
  let start = 0;
  for (const path of audio) {
    if (path === bed) continue;
    const key = stem(path).toLowerCase();
    function match(candidates) {
      const matches = candidates.filter(p => stem(base(p)).toLowerCase() === base(key));
      return matches.length === 1 ? matches[0] : matches.find(p => stem(p).toLowerCase() === key);
    }
    const caption = match(captions);
    const text = caption ? strFromU8(files[caption]).trim() : stem(base(path));
    const label = text.match(/^([^:\r\n]{1,50}):\s*([\s\S]*)$/);
    const original = media(path, 'audio');
    const { duration } = await decoder.decodeAudioData(await original.arrayBuffer());
    checkCue({ start, duration });
    lines.push({ start, duration, original, image: media(match(images), 'image'),
      speaker: label?.[1] || 'Voice', text: label?.[2] ?? text, volume: 1, offset: 0 });
    start += duration;
  }
  return { name: fallback, lines, video: media(video, 'video'), backing: media(bed, 'audio') };
}
