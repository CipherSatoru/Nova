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
// Auto-converts 32-bit float stereo and >30s 24-bit WAV files to valid 16-bit mono PCM <= 30s.
{
  const makeCustomWav = ({ format, channels, bitsPerSample, sampleRate, seconds }) => {
    const frames = Math.floor(sampleRate * seconds);
    const blockAlign = channels * (bitsPerSample / 8);
    const dataBytes = frames * blockAlign;
    const buf = Buffer.alloc(44 + dataBytes);
    buf.write('RIFF', 0);
    buf.writeUInt32LE(36 + dataBytes, 4);
    buf.write('WAVEfmt ', 8);
    buf.writeUInt32LE(16, 16);
    buf.writeUInt16LE(format, 20);
    buf.writeUInt16LE(channels, 22);
    buf.writeUInt32LE(sampleRate, 24);
    buf.writeUInt32LE(sampleRate * blockAlign, 28);
    buf.writeUInt16LE(blockAlign, 32);
    buf.writeUInt16LE(bitsPerSample, 34);
    buf.write('data', 36);
    buf.writeUInt32LE(dataBytes, 40);
    if (format === 3 && bitsPerSample === 32) {
      for (let i = 0; i < frames * channels; i++) buf.writeFloatLE(0.25 * Math.sin(i * 0.05), 44 + i * 4);
    } else if (format === 1 && bitsPerSample === 24) {
      for (let i = 0; i < frames * channels; i++) {
        const v = Math.round(0x200000 * Math.sin(i * 0.03));
        const off = 44 + i * 3;
        buf[off] = v & 0xff;
        buf[off + 1] = (v >> 8) & 0xff;
        buf[off + 2] = (v >> 16) & 0xff;
      }
    }
    return buf;
  };

  const convTmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'nova-voice-conv-'));
  try {
    const floatSrc = path.join(convTmp, 'stereo-float.wav');
    await fsp.writeFile(floatSrc, makeCustomWav({ format: 3, channels: 2, bitsPerSample: 32, sampleRate: 24000, seconds: 2 }));
    const res1 = await storeVoiceSample({ file: floatSrc, dataDir: convTmp, name: 'Float Clip' });
    const out1 = inspectWav(await fsp.readFile(path.join(convTmp, res1.file)));
    assert.equal(out1.channels, 1);
    assert.equal(out1.bits, 16);

    const long24Src = path.join(convTmp, 'long-24bit.wav');
    await fsp.writeFile(long24Src, makeCustomWav({ format: 1, channels: 1, bitsPerSample: 24, sampleRate: 8000, seconds: 35 }));
    const res2 = await storeVoiceSample({ file: long24Src, dataDir: convTmp, name: 'Long Clip' });
    const out2 = inspectWav(await fsp.readFile(path.join(convTmp, res2.file)));
    assert.equal(out2.bits, 16);
    assert.ok(out2.durationSec <= 30 && out2.durationSec >= 20, `expected trimmed duration <= 30s, got ${out2.durationSec}`);
  } finally {
    await fsp.rm(convTmp, { recursive: true, force: true });
  }
}

console.log('voicesample: ok');
