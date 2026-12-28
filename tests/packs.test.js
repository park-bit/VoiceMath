import test from 'node:test';
import assert from 'node:assert/strict';
import { pack, unpack } from '../packs.js';
import { zipSync, strToU8 } from '../vendor/fflate/esm/browser.js';

test('session ZIP preserves media, captions and mix settings', async () => {
  const original = new Blob(['audio'], {type: 'audio/wav'});
  const take = new Blob(['recording'], {type: 'audio/webm;codecs=opus'});
  const image = new Blob(['still'], {type: 'image/png'});
  const video = new Blob(['scene'], {type: 'video/mp4'});
  const line = {start: 1.5, duration: 3, speaker: 'A', text: 'Olá!', original, take, image,
    offset: -0.25, volume: 0};
  const saved = await pack({name:'Test', lines:[line], video, backing: original});
  const project = await unpack(saved);
  assert.equal(project.name, 'Test');
  assert.equal(await project.backing.text(), 'audio');
  assert.equal(await project.video.text(), 'scene');
  const [restored] = project.lines;
  for (const key of Object.keys(line)) {
    if (line[key] instanceof Blob) assert.equal(await restored[key].text(), await line[key].text());
    else assert.equal(restored[key], line[key]);
  }
  assert.equal(restored.take.type, 'audio/webm');
});

test('loose ZIP sorts numbered clips and pairs captions and stills', async t => {
  globalThis.OfflineAudioContext = class { decodeAudioData(buffer) { return {duration: buffer.byteLength}; } };
  t.after(() => delete globalThis.OfflineAudioContext);
  const archive = zipSync({
    'voice/10.wav': strToU8('x'), 'voice/2.wav': strToU8('xx'),
    'sub/2.txt': strToU8('Sam: Hello'), 'img/2.JPG': strToU8('still'),
    'bgm.mp3': strToU8('bed')
  });
  const project = await unpack(new File([archive], 'scene.zip'));
  assert.equal(project.name, 'scene');
  assert.equal(await project.backing.text(), 'bed');
  assert.equal(project.lines.length, 2);
  assert.equal(project.lines[0].speaker, 'Sam');
  assert.equal(project.lines[0].text, 'Hello');
  assert.equal(project.lines[0].image.type, 'image/jpeg');
  assert.equal(project.lines[1].start, 2);
});

test('invalid cues and archives fail before playback', async () => {
  await assert.rejects(pack({lines:[{start: 0, duration: -1}]}), /duration/);
  await assert.rejects(unpack(new Blob([zipSync({})])), /No voice clips/);
  await assert.rejects(unpack(new Blob(['abc'])));
});
