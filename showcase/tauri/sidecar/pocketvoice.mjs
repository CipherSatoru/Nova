// Pocket TTS bridge for Nova: streamed audio from the first chunk, with either Kyutai's built-in voices (cloud)
// or a zero-shot clone of a WAV sample the user added in Settings (local, on-device after a one-time model download).
// It speaks through the same { kind:'speech' } messages the overlay already plays — no new player and no new theme.
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

export const POCKET_RATE = 24_000;
export const POCKET_LANGUAGES = ['english_2026-04', 'french_24l', 'german_24l', 'spanish_24l', 'italian_24l', 'portuguese_24l'];
export const CLOUD_LANGUAGES = ['english', 'french', 'german', 'spanish', 'portuguese', 'italian', 'dutch'];
// Matches pocket-tts's actual Kyutai API voice catalog (pocket-tts/dist/voices.js).
export const CLOUD_VOICES = ['jane', 'alba', 'bill_boerst', 'caro_davy', 'peter_yearsley', 'stuart_bell',
  'anna', 'azelma', 'charles', 'eponine', 'eve', 'fantine', 'george', 'mary', 'michael', 'paul', 'vera', 'jean',
  'daan', 'estelle', 'giovanni', 'juergen', 'lola', 'rafael'];

const MAX_IN_FLIGHT = 3;
export const DEFAULT_LOCAL_THREADS = Math.max(2, Math.min(Math.floor(((os.cpus?.() || []).length || 4) / 2), 4));
export const DEFAULT_LOW_MEMORY = (os.totalmem?.() ?? 0) > 0 && (os.totalmem?.() ?? 0) <= 18 * 1024 ** 3;
const IDLE_UNLOAD_MS = 5 * 60_000;
const CLOUD_TIMEOUT_MS = 25_000;
const MAX_EMIT_BYTES = 48_000;
let warmIdleTimer = null;
let activeLocalStreams = 0;
let localStreamTail = Promise.resolve();
function bumpWarmIdle() {
  if (warmIdleTimer) clearTimeout(warmIdleTimer);
  warmIdleTimer = setTimeout(() => {
    warmIdleTimer = null;
    if (activeLocalStreams > 0) { bumpWarmIdle(); return; }
    clearLocalCache();
  }, IDLE_UNLOAD_MS);
  warmIdleTimer.unref?.();
}
function withLocalStreamLock(fn) {
  const prev = localStreamTail;
  let release;
  localStreamTail = new Promise((r) => { release = r; });
  return prev.catch(() => {}).then(async () => {
    activeLocalStreams++;
    bumpWarmIdle();
    try { return await fn(); }
    finally {
      activeLocalStreams = Math.max(0, activeLocalStreams - 1);
      bumpWarmIdle();
      release();
    }
  });
}
// Cloud streams >5x real-time: cushion the opening 280 ms against network jitter, then 160 ms slices.
const CLOUD_FIRST_BYTES = Math.round(POCKET_RATE * 0.28) * 2;
const CLOUD_NEXT_BYTES = Math.round(POCKET_RATE * 0.16) * 2;
// Local CPU ONNX: stream mid-sentence only when measured synthesis exceeds 1.25x real-time with >=1.1 s buffered;
// slower CPUs emit each sentence as a single contiguous buffer so speech never breaks mid-sentence.
const LOCAL_STREAM_RTF = 1.25;
const LOCAL_FIRST_BYTES = Math.round(POCKET_RATE * 1.1) * 2;
const LOCAL_NEXT_BYTES = Math.round(POCKET_RATE * 0.55) * 2;
const BUNDLE_FILES = [
  'bundle.json',
  'tokenizer.model',
  'bos_before_voice.npy',
  'text_conditioner_int8.onnx',
  'flow_lm_main_int8.onnx',
  'flow_lm_flow_int8.onnx',
  'mimi_encoder_int8.onnx',
  'mimi_decoder_int8.onnx',
];

function defaultCacheRoot() {
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Caches', 'pocket-tts');
  if (process.platform === 'win32') return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'pocket-tts');
  return path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'pocket-tts');
}

// pocket-tts writes sentencepiece.js as ESM into its cache dir without a package.json, causing Node to emit
// MODULE_TYPELESS_PACKAGE_JSON and reparse it on every load. Marking the cache dir as ESM avoids both.
function ensureCacheModuleJson(cacheDir) {
  const root = cacheDir || defaultCacheRoot();
  const pkg = path.join(root, 'package.json');
  try {
    if (!fs.existsSync(pkg)) {
      fs.mkdirSync(root, { recursive: true });
      fs.writeFileSync(pkg, '{"type":"module"}\n');
    }
  } catch {}
}

/** True when all local ONNX bundle files and sentencepiece.js are already on disk (no network needed). */
export function isLocalBundleCached(language = POCKET_LANGUAGES[0], cacheDir = null) {
  const root = cacheDir || defaultCacheRoot();
  const dir = path.join(root, 'bundles', language);
  return fs.existsSync(path.join(root, 'sentencepiece.js')) && BUNDLE_FILES.every((f) => fs.existsSync(path.join(dir, f)));
}

function cleanStaleBundleTemps(language, cacheDir) {
  const root = cacheDir || defaultCacheRoot();
  const dir = path.join(root, 'bundles', language);
  try {
    if (!fs.existsSync(dir)) return;
    for (const name of fs.readdirSync(dir)) {
      const m = /\.tmp-(\d+)$/.exec(name);
      if (!m) continue;
      const pid = Number(m[1]);
      let alive = false;
      try { process.kill(pid, 0); alive = true; } catch (e) { alive = e?.code === 'EPERM'; }
      if (!alive) try { fs.rmSync(path.join(dir, name), { force: true }); } catch {}
    }
  } catch {}
}

// Keep one warm local ONNX + encoded-voice session across replies so every sentence doesn't pay an 8 s cold reload.
const loading = new Map();
let warmSession = null; // { key, promise, tts }
export function clearLocalCache() {
  if (!warmSession) return;
  try { warmSession.tts?.close?.(); } catch {}
  warmSession = null;
}

function sessionKey(options) {
  return [options.language, options.voice, options.cacheDir || '', !!options.lowMemory, options.numThreads || DEFAULT_LOCAL_THREADS, options.temperature ?? 0.7, options.lsdSteps ?? 1].join('|');
}

export function loadWithRetry(PocketTTS, options, { tries = 8, wait = 1500, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  if (options.mode !== 'local') return PocketTTS.load(options);
  ensureCacheModuleJson(options.cacheDir);
  const key = sessionKey(options);
  if (loading.has(key)) return loading.get(key);
  const p = (async () => {
    cleanStaleBundleTemps(options.language, options.cacheDir);
    let last;
    for (let i = 0; i < tries; i++) {
      try {
        const res = await PocketTTS.load(options);
        ensureCacheModuleJson(options.cacheDir);
        return res;
      } catch (e) {
        last = e;
        if (e?.code !== 'BUNDLE_DOWNLOAD_FAILED') throw e;
        cleanStaleBundleTemps(options.language, options.cacheDir);
        await sleep(wait * (i + 1));
      }
    }
    throw last;
  })().finally(() => loading.delete(key));
  loading.set(key, p);
  return p;
}

/** Starts the one-time local model download in the background, so the first reply doesn't wait for it. */
export async function prefetchLocal({ language = POCKET_LANGUAGES[0], voicePath = null, cacheDir, numThreads = DEFAULT_LOCAL_THREADS, lowMemory = false, importImpl = (s) => import(s), onDone = () => {}, onError = () => {} } = {}) {
  try {
    const mod = await importImpl('pocket-tts');
    const PocketTTS = mod.PocketTTS || mod.default?.PocketTTS;
    if (!PocketTTS) throw new Error('pocket-tts is not installed');
    if (voicePath && fs.existsSync(voicePath)) {
      await getWarmLocal(PocketTTS, { mode: 'local', language, voice: voicePath, ...(cacheDir ? { cacheDir } : {}), numThreads, lowMemory, temperature: 0.7, lsdSteps: 1 });
    } else if (typeof mod.downloadBundle === 'function') {
      await mod.downloadBundle({ language, ...(cacheDir ? { cacheDir } : {}) });
    }
    onDone();
  } catch (e) { onError(e); }
}

async function getWarmLocal(PocketTTS, options) {
  const k = sessionKey(options);
  bumpWarmIdle();
  if (warmSession && warmSession.key === k) return warmSession.promise;
  if (activeLocalStreams === 0) clearLocalCache();
  const entry = { key: k, tts: null, promise: null };
  entry.promise = loadWithRetry(PocketTTS, options).then((tts) => {
    if (warmSession === entry) { entry.tts = tts; bumpWarmIdle(); }
    else if (!warmSession || warmSession.tts !== tts) { try { tts?.close?.(); } catch {} }
    return tts;
  }, (e) => {
    if (warmSession === entry) warmSession = null;
    throw e;
  });
  warmSession = entry;
  return entry.promise;
}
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
    cacheDir = null, numThreads = null, lowMemory = false, temperature = 0.7, lsdSteps = 1,
    onAudio = () => {}, onEnd = () => {}, onError = () => {}, loadImpl = null, importImpl = null } = {}) {
    this.mode = mode === 'local' ? 'local' : 'cloud';
    this.language = language || (this.mode === 'local' ? POCKET_LANGUAGES[0] : 'english');
    this.voicePath = voicePath;
    const rawVoice = voice || cloudVoice || 'jane';
    this.voice = this.mode === 'local' ? voicePath : (CLOUD_VOICES.includes(rawVoice) ? rawVoice : 'jane');
    this.cacheDir = cacheDir;
    this.numThreads = numThreads ?? (this.mode === 'local' ? DEFAULT_LOCAL_THREADS : null);
    this.lowMemory = lowMemory;
    this.temperature = temperature;
    this.lsdSteps = lsdSteps;
    this.onAudio = onAudio; this.onEnd = onEnd; this.onError = onError;
    this.loadImpl = loadImpl; this.importImpl = importImpl || ((spec) => import(spec));
    this.sharedSession = this.mode === 'local' && !this.loadImpl;
    this.state = 'idle';
    this.jobs = [];
    this.head = 0;
    this.ending = false;
    this.heard = false;
    this.failed = false;
    this.tts = null;
    this.loading = null;
    this.aborted = false;
    this.rtf = null;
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
      } else if (!this.sharedSession) {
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
    if (this.sharedSession) return getWarmLocal(PocketTTS, this.options());
    return PocketTTS.load(this.options());
  }

  options() {
    const o = { mode: this.mode, language: this.language, voice: this.voice };
    if (this.mode === 'cloud') {
      o.timeoutMs = CLOUD_TIMEOUT_MS;
    } else {
      if (this.cacheDir) o.cacheDir = this.cacheDir;
      if (this.numThreads) o.numThreads = this.numThreads;
      o.lowMemory = this.lowMemory;
      o.temperature = this.temperature;
      o.lsdSteps = this.lsdSteps;
    }
    return o;
  }

  say(text) {
    if (this.state === 'idle' && !this.aborted) this.open();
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
    const pending = [];
    let pendingBytes = 0;
    let pendingRate = POCKET_RATE;
    let emitted = 0;
    let audioSecs = 0;
    const t0 = Date.now();
    const flushPending = () => {
      if (!pendingBytes) return;
      const merged = pending.length === 1 ? pending[0] : Buffer.concat(pending, pendingBytes);
      pending.length = 0;
      pendingBytes = 0;
      emitted++;
      // Cap each emitted PCM chunk so WebView eval() never stalls on multi-megabyte base64 frames.
      for (let off = 0; off < merged.length; off += MAX_EMIT_BYTES) {
        j.chunks.push({ pcm: merged.subarray(off, Math.min(off + MAX_EMIT_BYTES, merged.length)), rate: pendingRate });
      }
    };
    const streamOnce = async () => {
      const iter = this.tts.stream(j.text)[Symbol.asyncIterator]();
      try {
        for (;;) {
          const nextP = iter.next();
          const step = this.mode === 'cloud'
            ? await Promise.race([
              nextP,
              new Promise((_, rej) => { const tm = setTimeout(() => rej(Object.assign(new Error('Pocket TTS cloud chunk timed out'), { code: 'REQUEST_FAILED' })), 14_000); tm.unref?.(); }),
            ])
            : await nextP;
          if (step.done) break;
          if (this.aborted || this.state === 'done') { try { await iter.return?.(); } catch {} return; }
          const chunk = step.value;
          if (chunk?.pcm?.length) {
            const rate = chunk.sampleRate || POCKET_RATE;
            const buf = pcm16(chunk.pcm);
            pendingRate = rate;
            pending.push(buf);
            pendingBytes += buf.length;
            audioSecs += chunk.pcm.length / rate;
            const elapsed = Math.max(0.02, (Date.now() - t0) / 1000);
            const curRtf = audioSecs / elapsed;
            this.rtf = this.rtf == null ? curRtf : this.rtf * 0.6 + curRtf * 0.4;
            if (this.mode === 'cloud') {
              const threshold = emitted === 0 ? CLOUD_FIRST_BYTES : CLOUD_NEXT_BYTES;
              if (pendingBytes >= threshold) {
                flushPending();
                this.drain();
              }
            } else if (this.rtf >= LOCAL_STREAM_RTF) {
              const threshold = emitted === 0 ? LOCAL_FIRST_BYTES : LOCAL_NEXT_BYTES;
              if (pendingBytes >= threshold) {
                flushPending();
                this.drain();
              }
            }
          }
        }
      } catch (e) {
        try { await iter.return?.(); } catch {}
        throw e;
      }
    };
    try {
      const maxAttempts = this.mode === 'cloud' ? 3 : 1;
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        try {
          if (this.sharedSession) await withLocalStreamLock(streamOnce);
          else await streamOnce();
          break;
        } catch (err) {
          if (this.aborted || this.state === 'done') return;
          const retryable = this.mode === 'cloud' && emitted === 0 && pendingBytes === 0 && attempt + 1 < maxAttempts;
          if (retryable) {
            await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
            if (this.aborted || this.state === 'done') return;
            continue;
          }
          throw err;
        }
      }
      if (this.aborted || this.state === 'done') return;
      flushPending();
      j.state = 'done';
      this.pump();
      this.drain();
    } catch (e) {
      if (this.aborted || this.state === 'done') return;
      // If earlier sentences already played cleanly in cloud mode, skip this failed sentence instead of cutting off the rest of the reply!
      if (this.mode === 'cloud' && this.heard) {
        j.state = 'done';
        this.pump();
        this.drain();
        return;
      }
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
    if (!this.sharedSession) try { this.tts?.close?.(); } catch {}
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
