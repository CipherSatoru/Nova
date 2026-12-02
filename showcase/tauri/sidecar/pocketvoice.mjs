// Pocket TTS bridge for Nova: streamed audio from the first chunk, with either Kyutai's built-in voices (cloud)
// or a zero-shot clone of a WAV sample the user added in Settings (local, on-device after a one-time model download).
// It speaks through the same { kind:'speech' } messages the overlay already plays — no new player and no new theme.
import path from 'node:path';
import fs from 'node:fs';

export const POCKET_RATE = 24_000;
export const POCKET_LANGUAGES = ['english_2026-04', 'french_24l', 'german_24l', 'spanish_24l', 'italian_24l', 'portuguese_24l'];
export const CLOUD_LANGUAGES = ['english', 'french', 'german', 'spanish', 'portuguese', 'italian', 'dutch'];
// Matches pocket-tts's actual Kyutai API voice catalog (pocket-tts/dist/voices.js).
export const CLOUD_VOICES = ['jane', 'alba', 'bill_boerst', 'caro_davy', 'peter_yearsley', 'stuart_bell',
  'anna', 'azelma', 'charles', 'eponine', 'eve', 'fantine', 'george', 'mary', 'michael', 'paul', 'vera', 'jean',
  'daan', 'estelle', 'giovanni', 'juergen', 'lola', 'rafael'];

const MAX_IN_FLIGHT = 3;
// Voice cues ([warm], [laughing]) are Fish Audio's; Pocket TTS would read them out or fail on bare cues.
export const plain = (text) => String(text ?? '').replace(/\[[^\]]*\]/g, ' ').replace(/\s+/g, ' ').trim();

const reason = (e) => {
  const code = e?.code || '';
  if (code === 'CLOUD_MODE_NO_CLONING') return 'Cloud voices cannot clone a sample. Add a sample and pick local mode.';
  if (code === 'AUDIO_DECODE_FAILED') return 'That voice sample could not be read. Use a clean 16-bit PCM WAV.';
  if (code === 'BUNDLE_DOWNLOAD_FAILED') return 'The voice model could not be downloaded. Check the connection and try again.';
  if (code === 'REQUEST_FAILED') return 'The voice service did not answer. Replies stay on screen.';
  if (code === 'UNKNOWN_LANGUAGE') return 'That language is not available in this mode.';
  if (code === 'UNKNOWN_VOICE') return 'That built-in voice is not available.';
  return String(e?.message ?? e ?? 'voice failed').slice(0, 240);
};

/** Float32 PCM → Int16LE, the wire format the overlay's voice-out.js already decodes. */
export function pcm16(float32) {
  const out = Buffer.allocUnsafe(float32.length * 2);
  for (let i = 0; i < float32.length; i++) {
    const s = Math.max(-1, Math.min(1, float32[i] || 0));
    out.writeInt16LE(s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff), i * 2);
  }
  return out;
}

/**
 * Contract matches speaker.mjs' Voice classes: open(), say(text), end(), abort(), with onAudio(pcm, rate),
 * onEnd() and onError(err). The model is loaded once per instance and the queue is drained serially, so no two
 * sentences can race a single ONNX session. `loadImpl` and `streamImpl` exist for offline tests.
 */
export class PocketVoice {
  constructor({ mode = 'cloud', language = 'english', voice = 'jane', cloudVoice = 'jane', voicePath = null,
    cacheDir = null, numThreads = null, lowMemory = true, temperature = 0.7, lsdSteps = 1,
    onAudio = () => {}, onEnd = () => {}, onError = () => {}, loadImpl = null, importImpl = null } = {}) {
    this.mode = mode === 'local' ? 'local' : 'cloud';
    this.language = language || (this.mode === 'local' ? POCKET_LANGUAGES[0] : 'english');
    this.voicePath = voicePath;
    const rawVoice = voice || cloudVoice || 'jane';
    this.voice = this.mode === 'local' ? voicePath : (CLOUD_VOICES.includes(rawVoice) ? rawVoice : 'jane');
    this.cacheDir = cacheDir;
    this.numThreads = numThreads;
    this.lowMemory = lowMemory;
    this.temperature = temperature;
    this.lsdSteps = lsdSteps;
    this.onAudio = onAudio; this.onEnd = onEnd; this.onError = onError;
    this.loadImpl = loadImpl; this.importImpl = importImpl || ((spec) => import(spec));
    this.state = 'idle';
    this.jobs = [];
    this.head = 0;
    this.ending = false;
    this.heard = false;
    this.failed = false;
    this.tts = null;
    this.loading = null;
    this.aborted = false;
    this._doneResolve = null;
    this._done = new Promise((r) => { this._doneResolve = r; });
  }

  _resolveDone() {
    this._doneResolve?.();
    this._doneResolve = null;
  }

  open() {
    if (this.state !== 'idle') return this;
    this.state = 'open';
    if (this.mode === 'local' && !this.voicePath) {
      this.failed = true;
      this.state = 'done';
      this.onError({ code: 'AUDIO_DECODE_FAILED', reason: 'sample', message: 'Add a voice sample in Settings → Speaking first.' });
      this._resolveDone();
      return this;
    }
    if (this.mode === 'local' && this.voicePath && !fs.existsSync(this.voicePath)) {
      this.failed = true;
      this.state = 'done';
      this.onError({ code: 'AUDIO_DECODE_FAILED', reason: 'sample', message: 'The voice sample file is missing. Choose another one.' });
      this._resolveDone();
      return this;
    }
    this.loading = this.load().then((tts) => {
      if (!this.aborted && this.state !== 'done') {
        this.tts = tts;
        this.pump();
      } else {
        try { tts?.close?.(); } catch {}
      }
      return tts;
    }, (e) => {
      if (!this.aborted && this.state !== 'done') {
        this.failed = true;
        this.state = 'done';
        this.onError({ code: e?.code, message: reason(e), heard: false });
      }
      this._resolveDone();
      return null;
    });
    return this;
  }

  async load() {
    if (this.loadImpl) return this.loadImpl(this.options());
    const mod = await this.importImpl('pocket-tts');
    const PocketTTS = mod.PocketTTS || mod.default?.PocketTTS;
    if (!PocketTTS) throw new Error('pocket-tts is not installed');
    return PocketTTS.load(this.options());
  }

  options() {
    const o = { mode: this.mode, language: this.language, voice: this.voice };
    if (this.mode === 'local') {
      if (this.cacheDir) o.cacheDir = this.cacheDir;
      if (this.numThreads) o.numThreads = this.numThreads;
      o.lowMemory = this.lowMemory;
      o.temperature = this.temperature;
      o.lsdSteps = this.lsdSteps;
    }
    return o;
  }

  say(text) {
    if (this.state !== 'open' || this.ending || this.aborted) return;
    const s = plain(text);
    if (!s || !/[\p{L}\p{N}]/u.test(s)) return;
    this.jobs.push({ text: s, chunks: [], state: 'waiting' });
    this.pump();
  }

  pump() {
    if (!this.tts || this.aborted || this.state !== 'open') return;
    const limit = this.mode === 'cloud' ? MAX_IN_FLIGHT : 1;
    let running = this.jobs.filter((j) => j.state === 'running').length;
    for (const j of this.jobs) {
      if (running >= limit) break;
      if (j.state === 'waiting') { running++; this.runJob(j); }
    }
    this.drain();
  }

  async runJob(j) {
    j.state = 'running';
    try {
      for await (const chunk of this.tts.stream(j.text)) {
        if (this.aborted || this.state === 'done') return;
        if (chunk?.pcm?.length) {
          j.chunks.push({ pcm: pcm16(chunk.pcm), rate: chunk.sampleRate || POCKET_RATE });
          this.drain();
        }
      }
      if (this.aborted || this.state === 'done') return;
      j.state = 'done';
      this.pump();
      this.drain();
    } catch (e) {
      if (this.aborted || this.state === 'done') return;
      this.failed = true;
      this.state = 'done';
      this.onError({ code: e?.code, message: reason(e), heard: this.heard });
      this.close();
      this._resolveDone();
    }
  }

  drain() {
    while (!this.aborted && this.state !== 'done' && this.head < this.jobs.length) {
      const j = this.jobs[this.head];
      for (const { pcm, rate } of j.chunks.splice(0)) {
        this.heard = true;
        this.onAudio(pcm, rate);
      }
      if (j.state !== 'done') return;
      this.head++;
    }
    if (this.ending && !this.aborted && this.state !== 'done' && this.head >= this.jobs.length) {
      this.state = 'done';
      this.onEnd();
      this.close();
      this._resolveDone();
    }
  }

  async end() {
    if (this.state !== 'open' || this.ending) return this._done;
    this.ending = true;
    try {
      await this.loading;
      if (this.aborted || this.failed || this.state === 'done') return;
      if (!this.tts) {
        this.state = 'done';
        this.onError({ message: 'The voice engine did not start.', heard: this.heard });
        this._resolveDone();
        return;
      }
      this.pump();
      await this._done;
    } finally {
      if (this.state !== 'done') {
        this.state = 'done';
        this.close();
        this._resolveDone();
      }
    }
  }

  abort() {
    this.aborted = true;
    this.state = 'done';
    this.jobs.length = 0;
    this.close();
    this._resolveDone();
  }

  close() {
    try { this.tts?.close?.(); } catch {}
    this.tts = null;
    this.loading = null;
  }
}

/** Cheap readiness check for the panel: no model download, no network. */
export async function pocketStatus({ mode = 'cloud', voicePath = null, dataDir = null, importImpl = null } = {}) {
  if (mode === 'local') {
    const p = voicePath ? (path.isAbsolute(voicePath) || dataDir ? path.resolve(dataDir || '', voicePath) : voicePath) : null;
    if (!p || !fs.existsSync(p)) return { ok: false, reason: 'sample', message: 'Add a voice sample in Settings → Speaking.' };
    return { ok: true, engine: 'Pocket TTS · local clone', sample: p };
  }
  const imp = importImpl || ((spec) => import(spec));
  try { await imp('pocket-tts'); return { ok: true, engine: 'Pocket TTS · streaming voices' }; }
  catch { return { ok: false, reason: 'package', message: 'pocket-tts is not installed in this build.' }; }
}
