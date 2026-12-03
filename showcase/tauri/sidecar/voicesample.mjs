// A voice sample is the user's own biometric-adjacent data: it stays on this computer, is never logged and is never
// uploaded. Settings keeps only its metadata; the WAV lives in Nova's data folder with 0600 permissions.
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const MAX_SAMPLE_BYTES = 50 * 1024 * 1024;
export const MAX_STORED_BYTES = 10 * 1024 * 1024;
export const MIN_SAMPLE_SEC = 1;
export const MAX_SAMPLE_SEC = 30;
const TARGET_TRIM_SEC = 25;

/** Parse a PCM WAV header. Throws a plain reason; returns { sampleRate, channels, bits, durationSec }. */
export function inspectWav(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  if (b.length < 44 || b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WAVE') throw new Error('Choose a WAV file.');
  let fmt = null, dataSize = 0;
  for (let at = 12; at + 8 <= b.length;) {
    const id = b.toString('ascii', at, at + 4), n = b.readUInt32LE(at + 4), from = at + 8;
    if (from + n > b.length) break;
    if (id === 'fmt ' && n >= 16) fmt = { format: b.readUInt16LE(from), channels: b.readUInt16LE(from + 2),
      sampleRate: b.readUInt32LE(from + 4), bits: b.readUInt16LE(from + 14) };
    if (id === 'data') dataSize = n;
    at = from + n + (n % 2);
  }
  if (!fmt || !dataSize) throw new Error('That WAV has no audio in it.');
  if (fmt.format !== 1 || fmt.bits !== 16) throw new Error('Use 16-bit PCM WAV, the format Pocket TTS clones from.');
  if (fmt.channels < 1 || fmt.channels > 2) throw new Error('Use a mono or stereo WAV.');
  const bytesPerSec = fmt.sampleRate * fmt.channels * (fmt.bits / 8);
  const durationSec = dataSize / bytesPerSec;
  if (!Number.isFinite(durationSec) || durationSec < MIN_SAMPLE_SEC) throw new Error('The sample needs at least one second of speech.');
  if (durationSec > MAX_SAMPLE_SEC) throw new Error('Keep the sample under 30 seconds.');
  return { sampleRate: fmt.sampleRate, channels: fmt.channels, bits: fmt.bits, durationSec: Math.round(durationSec * 10) / 10 };
}

function encodePcm16MonoWav(samples, sampleRate) {
  const dataLen = samples.length * 2;
  const out = Buffer.allocUnsafe(44 + dataLen);
  out.write('RIFF', 0, 'ascii');
  out.writeUInt32LE(36 + dataLen, 4);
  out.write('WAVE', 8, 'ascii');
  out.write('fmt ', 12, 'ascii');
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(1, 22);
  out.writeUInt32LE(sampleRate, 24);
  out.writeUInt32LE(sampleRate * 2, 28);
  out.writeUInt16LE(2, 32);
  out.writeUInt16LE(16, 34);
  out.write('data', 36, 'ascii');
  out.writeUInt32LE(dataLen, 40);
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i] || 0));
    out.writeInt16LE(clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff), 44 + i * 2);
  }
  return out;
}

/**
 * Pure-JS converter for arbitrary uncompressed WAVs (8/16/24/32-bit int, 32/64-bit float, WAVE_FORMAT_EXTENSIBLE,
 * stereo/multi-channel, and >30 s recordings) into clean mono 16-bit PCM WAV under MAX_SAMPLE_SEC. Returns null if
 * the buffer is not a decodable PCM/float WAV.
 */
export function convertWavToPcm16(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  if (b.length < 44 || b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WAVE') return null;
  let fmt = null, dataOff = 0, dataSize = 0;
  for (let at = 12; at + 8 <= b.length;) {
    const id = b.toString('ascii', at, at + 4), n = b.readUInt32LE(at + 4), from = at + 8;
    if (from + n > b.length) break;
    if (id === 'fmt ' && n >= 16) {
      let format = b.readUInt16LE(from);
      const channels = b.readUInt16LE(from + 2);
      const sampleRate = b.readUInt32LE(from + 4);
      const bits = b.readUInt16LE(from + 14);
      if (format === 0xfffe && n >= 26) format = b.readUInt16LE(from + 24); // SubFormat GUID first 2 bytes: 1=PCM, 3=IEEE_FLOAT
      fmt = { format, channels, sampleRate, bits };
    }
    if (id === 'data') { dataOff = from; dataSize = n; }
    at = from + n + (n % 2);
  }
  if (!fmt || !dataSize || fmt.channels < 1 || fmt.channels > 8 || !fmt.sampleRate) return null;
  const isInt = fmt.format === 1 && [8, 16, 24, 32].includes(fmt.bits);
  const isFloat = fmt.format === 3 && [32, 64].includes(fmt.bits);
  if (!isInt && !isFloat) return null;
  const bytesPerSample = fmt.bits / 8;
  const frameBytes = bytesPerSample * fmt.channels;
  const totalFrames = Math.floor(dataSize / frameBytes);
  const dur = totalFrames / fmt.sampleRate;
  if (!Number.isFinite(dur) || dur < MIN_SAMPLE_SEC) throw new Error('The sample needs at least one second of speech.');
  const maxFrames = dur > MAX_SAMPLE_SEC ? Math.floor(TARGET_TRIM_SEC * fmt.sampleRate) : totalFrames;
  const mono = new Float32Array(maxFrames);
  const readSample = (pos) => {
    if (fmt.format === 1 && fmt.bits === 8) return (b.readUInt8(pos) - 128) / 128;
    if (fmt.format === 1 && fmt.bits === 16) return b.readInt16LE(pos) / 32768;
    if (fmt.format === 1 && fmt.bits === 24) {
      let v = b[pos] | (b[pos + 1] << 8) | (b[pos + 2] << 16);
      if (v & 0x800000) v -= 0x1000000;
      return v / 8388608;
    }
    if (fmt.format === 1 && fmt.bits === 32) return b.readInt32LE(pos) / 2147483648;
    if (fmt.format === 3 && fmt.bits === 32) return b.readFloatLE(pos);
    return b.readDoubleLE(pos);
  };
  for (let i = 0; i < maxFrames; i++) {
    let sum = 0;
    const base = dataOff + i * frameBytes;
    for (let c = 0; c < fmt.channels; c++) sum += readSample(base + c * bytesPerSample);
    mono[i] = sum / fmt.channels;
  }
  return encodePcm16MonoWav(mono, fmt.sampleRate);
}

function transcodeWithFfmpeg(inputFile) {
  const out = path.join(os.tmpdir(), `nova-voice-conv-${process.pid}-${randomUUID().slice(0, 8)}.wav`);
  return new Promise((resolve, reject) => {
    execFile('ffmpeg', ['-y', '-v', 'error', '-i', inputFile, '-t', String(TARGET_TRIM_SEC), '-ac', '1', '-ar', '24000', '-c:a', 'pcm_s16le', out], { timeout: 20_000, windowsHide: true }, async (err) => {
      if (err) {
        await fsp.unlink(out).catch(() => {});
        if (err.code === 'ENOENT') return reject(new Error('Use a WAV file (or install ffmpeg so Nova can convert .mp3/.m4a/.ogg files automatically).'));
        return reject(new Error('Could not read that audio file. Try converting it to a clean 16-bit WAV.'));
      }
      try {
        const bytes = await fsp.readFile(out);
        await fsp.unlink(out).catch(() => {});
        resolve(bytes);
      } catch (readErr) { reject(readErr); }
    });
  });
}

export const voicesDir = (dataDir) => path.join(dataDir, 'voices');

/** Copy (and auto-normalize if needed) an audio sample into Data/voices and return metadata for settings.json. */
export async function storeVoiceSample({ file, dataDir, name = '' }) {
  const input = path.resolve(String(file ?? ''));
  if (!input || !fs.existsSync(input) || !fs.statSync(input).isFile()) throw new Error('That sample file was not found.');
  let bytes = await fsp.readFile(input);
  if (!bytes.length) throw new Error('That file is empty.');
  if (bytes.length > MAX_SAMPLE_BYTES) throw new Error('The sample file must be under 50 MB.');
  let info;
  try {
    info = inspectWav(bytes);
  } catch (origErr) {
    const converted = convertWavToPcm16(bytes);
    if (converted) {
      bytes = converted;
      info = inspectWav(bytes);
    } else if (!/^Choose a WAV file/i.test(origErr.message) && !/16-bit PCM/i.test(origErr.message) && !/under 30 seconds/i.test(origErr.message) && !/at least one second/i.test(origErr.message)) {
      bytes = await transcodeWithFfmpeg(input);
      info = inspectWav(bytes);
    } else {
      if (/at least one second/i.test(origErr.message)) throw origErr;
      bytes = await transcodeWithFfmpeg(input);
      info = inspectWav(bytes);
    }
  }
  if (bytes.length > MAX_STORED_BYTES) throw new Error('The converted voice sample must be under 10 MB.');
  const dir = voicesDir(dataDir);
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  const id = `${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
  const rel = path.join('voices', `${id}.wav`);
  const dest = path.join(dataDir, rel);
  await fsp.writeFile(dest, bytes, { mode: 0o600, flag: 'wx' });
  return { id, file: rel.replace(/\\/g, '/'), name: String(name || path.basename(input, path.extname(input))).slice(0, 80),
    bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), ...info };
}

/** Delete only files inside Data/voices, and remove the metadata from settings. */
export async function removeVoiceSample({ file, dataDir }) {
  if (!file) return false;
  const rel = path.resolve(dataDir, String(file));
  const root = path.resolve(voicesDir(dataDir)) + path.sep;
  if (!rel.startsWith(root)) throw new Error('That voice sample is not in Nova\'s voice folder.');
  await fsp.unlink(rel).catch((e) => { if (e.code !== 'ENOENT') throw e; });
  return true;
}
