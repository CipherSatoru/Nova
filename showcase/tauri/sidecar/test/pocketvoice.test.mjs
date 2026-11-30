// Pocket TTS bridge: streamed PCM reaches the existing player in Int16LE, queue order and abort. Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PocketVoice, pcm16, pocketStatus, POCKET_RATE } from '../pocketvoice.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-pocket-'));
const sample = path.join(tmp, 'me.wav');
fs.writeFileSync(sample, Buffer.alloc(44));

const ints = (b) => Array.from({ length: b.length / 2 }, (_, i) => b.readInt16LE(i * 2));
assert.deepEqual(ints(pcm16(new Float32Array([0, 0.5, -0.5, 2]))), [0, 16384, -16384, 32767]);

const chunks = [];
let closed = 0;
const loadImpl = (options) => {
  assert.equal(options.mode, 'local');
  assert.equal(options.voice, sample);
  assert.equal(options.language, 'english_2026-04');
  assert.equal(options.lowMemory, true);
  return Promise.resolve({
    async *stream(text) {
      yield { pcm: new Float32Array([0, 0.5]), sampleRate: POCKET_RATE, isFirst: true, isLast: false };
      yield { pcm: new Float32Array([-0.5]), sampleRate: POCKET_RATE, isFirst: false, isLast: true };
      assert.ok(text.length);
    },
    close() { closed++; },
  });
};
let end = 0;
const v = new PocketVoice({ mode: 'local', language: 'english_2026-04', voicePath: sample,
  onAudio: (pcm, rate) => chunks.push({ pcm, rate }), onEnd: () => end++, loadImpl });
v.open(); v.say('One.'); v.say('Two.');
await v.end();
assert.equal(chunks.length, 4);
assert.deepEqual(ints(chunks[0].pcm), [0, 16384]);
assert.deepEqual(ints(chunks[1].pcm), [-16384]);
assert.equal(chunks.every((c) => c.rate === POCKET_RATE), true);
assert.equal(end, 1);
assert.equal(closed, 1);

const aborted = [];
const v2 = new PocketVoice({ mode: 'cloud', onAudio: (p) => aborted.push(p),
  loadImpl: () => Promise.resolve({ async *stream() { yield { pcm: new Float32Array([1]), sampleRate: POCKET_RATE }; } }) });
v2.open(); v2.say('Stop'); v2.abort(); await v2.end();
assert.equal(aborted.length, 0, 'abort drops queued audio');

const noSample = [];
const v3 = new PocketVoice({ mode: 'local', onError: (e) => noSample.push(e) }).open();
assert.equal(noSample.length, 1);
assert.match(noSample[0].message, /voice sample/i);

const fakeImport = async (spec) => { assert.equal(spec, 'pocket-tts'); return { PocketTTS: {} }; };
assert.equal((await pocketStatus({ mode: 'cloud', importImpl: fakeImport })).ok, true);
assert.equal((await pocketStatus({ mode: 'local' })).reason, 'sample');
console.log('pocketvoice: ok');
