// Pocket TTS bridge: streamed PCM reaches the existing player in Int16LE, queue order and abort. Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PocketVoice, pcm16, plain, pocketStatus, loadWithRetry, isLocalBundleCached, POCKET_RATE, CLOUD_VOICES } from '../pocketvoice.mjs';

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
  assert.equal(options.lowMemory, false);
  assert.ok(options.numThreads >= 2);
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
assert.equal(chunks.length, 2, 'sub-second local frames coalesce into gapless sentence buffers');
assert.deepEqual(ints(chunks[0].pcm), [0, 16384, -16384]);
assert.deepEqual(ints(chunks[1].pcm), [0, 16384, -16384]);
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

assert.equal(plain('[warm] Hello [laughing] world!'), 'Hello world!');
assert.equal(plain('[sigh]'), '');
assert.ok(CLOUD_VOICES.includes('jane') && CLOUD_VOICES.includes('alba') && !CLOUD_VOICES.includes('cosette'));

// Streaming starts immediately on say() before end(), and cloud chunks drain in strict FIFO order even if sentence 2 resolves faster.
{
  const order = [];
  const seen = [];
  const v4 = new PocketVoice({
    mode: 'cloud',
    onAudio: (p) => order.push(ints(p)[0]),
    loadImpl: () => Promise.resolve({
      async *stream(text) {
        seen.push(text);
        if (text === 'First.') await new Promise((r) => setTimeout(r, 25));
        yield { pcm: new Float32Array([text === 'First.' ? 0.25 : 0.75]), sampleRate: POCKET_RATE };
      },
    }),
  });
  v4.open();
  v4.say('[warm] First.');
  v4.say('[sigh]');
  v4.say('Second.');
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(seen, ['First.', 'Second.'], 'strips cues, skips bare cue, and begins before end()');
  assert.deepEqual(order, [8192, 24575], 'emits audio in sentence order even before end()');
  await v4.end();
}

// loadWithRetry retries transient BUNDLE_DOWNLOAD_FAILED errors and cleans stale .tmp files.
{
  const cacheDir = path.join(tmp, 'cache');
  const bdir = path.join(cacheDir, 'bundles', 'english_2026-04');
  fs.mkdirSync(bdir, { recursive: true });
  fs.writeFileSync(path.join(bdir, 'flow_lm_main_int8.onnx.tmp-9999999'), 'partial');
  assert.equal(isLocalBundleCached('english_2026-04', cacheDir), false);
  let attempts = 0;
  const fakeRes = { close() {} };
  const got = await loadWithRetry({
    async load() {
      attempts++;
      if (attempts < 3) { const e = new Error('network reset'); e.code = 'BUNDLE_DOWNLOAD_FAILED'; throw e; }
      return fakeRes;
    },
  }, { mode: 'local', language: 'english_2026-04', cacheDir }, { tries: 4, wait: 1, sleep: async () => {} });
  assert.equal(got, fakeRes);
  assert.equal(attempts, 3);
  assert.equal(fs.existsSync(path.join(bdir, 'flow_lm_main_int8.onnx.tmp-9999999')), false, 'cleans stale temp files');
}
console.log('pocketvoice: ok');
