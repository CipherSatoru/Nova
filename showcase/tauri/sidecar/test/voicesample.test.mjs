// Voice samples stay in Nova's data folder with private permissions; settings keeps only metadata. Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { inspectWav, storeVoiceSample, removeVoiceSample, voicesDir } from '../voicesample.mjs';

function wav({ seconds = 2, rate = 24000, channels = 1, bits = 16, format = 1, tag = 'RIFF' } = {}) {
  const data = Buffer.alloc(Math.floor(rate * channels * seconds * (bits / 8)), 0x40);
  const fmt = Buffer.alloc(16);
  fmt.writeUInt16LE(format, 0); fmt.writeUInt16LE(channels, 2); fmt.writeUInt32LE(rate, 4);
  fmt.writeUInt32LE(rate * channels * (bits / 8), 8); fmt.writeUInt16LE(channels * (bits / 8), 12); fmt.writeUInt16LE(bits, 14);
  const head = Buffer.alloc(44);
  head.write(tag, 0, 'ascii'); head.writeUInt32LE(36 + fmt.length + 8 + data.length, 4); head.write('WAVE', 8, 'ascii');
  head.write('fmt ', 12, 'ascii'); head.writeUInt32LE(fmt.length, 16); fmt.copy(head, 20);
  head.write('data', 36, 'ascii'); head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'nova-voice-sample-'));
const src = path.join(tmp, 'my voice.wav');
await fsp.writeFile(src, wav());

assert.deepEqual(inspectWav(await fsp.readFile(src)), { sampleRate: 24000, channels: 1, bits: 16, durationSec: 2 });
const meta = await storeVoiceSample({ file: src, dataDir: tmp, name: 'My voice' });
assert.equal(meta.name, 'My voice');
assert.equal(meta.durationSec, 2);
assert.equal(meta.sha256.length, 64);
const stored = path.join(tmp, meta.file);
assert.equal(fs.existsSync(stored), true);
if (process.platform !== 'win32') { // Windows has no POSIX file modes
  assert.equal((fs.statSync(stored).mode & 0o777), 0o600);
  assert.equal((fs.statSync(voicesDir(tmp)).mode & 0o777), 0o700);
}

assert.throws(() => inspectWav(Buffer.from('not a wav')), /WAV/);
assert.throws(() => inspectWav(wav({ seconds: 0.2 })), /one second/);
assert.throws(() => inspectWav(wav({ seconds: 31 })), /30 seconds/);
assert.throws(() => inspectWav(wav({ bits: 8 })), /16-bit PCM/);
assert.throws(() => inspectWav(wav({ format: 3 })), /16-bit PCM/);

await assert.rejects(() => removeVoiceSample({ file: '../outside.wav', dataDir: tmp }), /not in Nova/);
assert.equal(await removeVoiceSample({ file: meta.file, dataDir: tmp }), true);
assert.equal(fs.existsSync(stored), false);
await fsp.rm(tmp, { recursive: true, force: true });
console.log('voicesample: ok');
