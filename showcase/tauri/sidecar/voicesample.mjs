// A voice sample is the user's own biometric-adjacent data: it stays on this computer, is never logged and is never
// uploaded. Settings keeps only its metadata; the WAV lives in Nova's data folder with 0600 permissions.
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

export const MAX_SAMPLE_BYTES = 10 * 1024 * 1024;
export const MIN_SAMPLE_SEC = 1;
export const MAX_SAMPLE_SEC = 30;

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

export const voicesDir = (dataDir) => path.join(dataDir, 'voices');

/** Copy a validated WAV into Data/voices and return metadata for settings.json. The old sample is left alone on failure. */
export async function storeVoiceSample({ file, dataDir, name = '' }) {
  const input = path.resolve(String(file ?? ''));
  if (!input || !fs.existsSync(input) || !fs.statSync(input).isFile()) throw new Error('That sample file was not found.');
  const bytes = await fsp.readFile(input);
  if (!bytes.length) throw new Error('That file is empty.');
  if (bytes.length > MAX_SAMPLE_BYTES) throw new Error('The sample must be under 10 MB.');
  const info = inspectWav(bytes);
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
