// Voice interruption, correction, and background-noise/echo filtering helpers.
// Pure, zero-dependency so Classic voice, tray/bar text interrupts, and tests share one exact policy.

export const STOP_WORDS_RE = /^\s*(?:stop|cancel|never\s*mind|abort|forget it|halt|quit|shut up|be quiet|enough|hold everything)\b/i;

export const CORRECTION_RE = /^\s*(?:no+|nope|nah|wait|hold on|hold up|actually|wrong|not that|not what|that'?s not|i meant|i said|instead|change that|fix that|scratch that|undo|sorry,?\s*(?:i meant|no|wait)|hey,?\s*(?:no|wait|stop)|my bad|no no)\b/i;

const INLINE_CORRECTION_RE = /\b(?:i meant|not that|wrong one|misheard|heard me wrong|change it to|meant to say)\b/i;

const PARALLEL_RE = /\b(?:also|meanwhile|while you(?:'re| are)|in addition|at the same time|on the side|separate thing|by the way|btw)\b/i;

// Classic Parakeet / Whisper background-noise hallucinations produced from steady laptop fans, AC, or room hum.
const HALLUCINATION_PHRASES = new Set([
  'thank you for watching',
  'thanks for watching',
  'thank you for listening',
  'thanks for listening',
  'please subscribe',
  'like and subscribe',
  'subtitles by',
  'captions by',
  'amara org',
  'transcribed by',
  'mbc news',
  'copyright',
  'thank you very much',
  'you',
  'the',
  'a',
  'um',
  'uh',
  'uhh',
  'hmm',
  'hm',
  'mm',
  'mmm',
  'ah',
  'ahh',
  'eh',
  'oh',
  'mhm',
  'huh',
]);

// Short spoken replies / interrupt commands that must NEVER be dropped as echo or filler.
const KEEP_SHORT_WORDS = new Set([
  'yes', 'no', 'nope', 'yeah', 'yep', 'nah', 'stop', 'wait', 'cancel', 'abort',
  'ok', 'okay', 'sure', 'fine', 'done', 'next', 'more', 'back', 'undo', 'help',
  'hey', 'hi', 'hello', 'why', 'what', 'how', 'when', 'where', 'who', 'go',
  'wrong', 'actually', 'instead', 'pause', 'resume', 'retry', 'again',
]);

export function normalizeWords(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[^a-z0-9'\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
}

/** True when the user is explicitly asking Nova to stop/cancel her current turn. */
export function isStopCommand(text) {
  return STOP_WORDS_RE.test(String(text ?? ''));
}

/** True when the user interrupted to correct a misheard word or redirect the current turn. */
export function isCorrection(text) {
  const s = String(text ?? '').trim();
  if (!s) return false;
  if (CORRECTION_RE.test(s)) return true;
  if (s.length <= 96 && INLINE_CORRECTION_RE.test(s)) return true;
  return false;
}

/**
 * Decides whether an interrupted foreground job should keep running in a background agent.
 * Corrections and stop commands NEVER promote the misheard/abandoned job to the background.
 */
export function shouldPromoteInterruptedJob(newText, job, now = Date.now()) {
  if (!job || job.promoted || job.isSystem || !job.text) return false;
  const s = String(newText ?? '').trim();
  if (!s) return false;
  if (isStopCommand(s) || isCorrection(s)) return false;
  const elapsed = Math.max(0, now - (job.startedAt ?? now));
  const tools = Number(job.tools ?? 0);
  if (PARALLEL_RE.test(s)) {
    return tools >= 1 || elapsed >= 2500;
  }
  return (tools >= 2 && elapsed >= 3500) || (tools >= 1 && elapsed >= 6000);
}

/**
 * Filters rogue transcripts caused by steady laptop fan hum, ambient noise, STT silence hallucinations,
 * or Nova's own speaker output leaking back into the laptop microphone.
 * Returns { reject: false } for real user speech, or { reject: true, reason } when it should be dropped.
 */
export function isRogueVoiceTranscript(text, { lastSpoken = '', lastSpokenAt = 0, now = Date.now(), via = '' } = {}) {
  const raw = String(text ?? '').trim();
  if (!raw) return { reject: true, reason: 'empty' };

  // Pure non-speech markers: [music], (applause), (static), *cough*, ♪, punctuation-only.
  const strippedTags = raw
    .replace(/\[[^\]]{1,40}\]/g, ' ')
    .replace(/\([^)]{1,40}\)/g, ' ')
    .replace(/\*[^*]{1,30}\*/g, ' ')
    .replace(/[♪♫🎵🎶….,!?;:\-—–~`"'/\\|_+=<>@#$%^&()[\]{}]/g, ' ')
    .trim();
  if (!strippedTags) return { reject: true, reason: 'non_speech' };

  const words = normalizeWords(strippedTags);
  if (!words.length) return { reject: true, reason: 'non_speech' };
  const joined = words.join(' ');

  // Never drop explicit interrupt/correction/short-answer words.
  if (isStopCommand(raw) || isCorrection(raw)) return { reject: false };
  if (words.length === 1 && KEEP_SHORT_WORDS.has(words[0])) return { reject: false };

  // Classic STT background-noise hallucinations & lone filler syllables.
  if (HALLUCINATION_PHRASES.has(joined)) {
    return { reject: true, reason: 'noise_hallucination' };
  }
  // Single tiny stray character (e.g. "i", "s", "t") from fan noise / click bursts.
  if (words.length === 1 && words[0].length <= 1) {
    return { reject: true, reason: 'noise_fragment' };
  }
  // Repeated identical filler tokens ("uh uh", "hm hm", "mm mm").
  if (words.length <= 3 && words.every((w) => HALLUCINATION_PHRASES.has(w))) {
    return { reject: true, reason: 'noise_hallucination' };
  }

  // Laptop speaker echo bleed: compare against what Nova recently spoke out loud.
  const spokenAge = now - Number(lastSpokenAt || 0);
  if (lastSpoken && spokenAge >= 0 && spokenAge <= 8000) {
    const spokenWords = normalizeWords(lastSpoken);
    if (spokenWords.length >= 2) {
      const spokenSet = new Set(spokenWords);
      if (words.length >= 2) {
        let hits = 0;
        for (const w of words) if (spokenSet.has(w)) hits++;
        const ratio = hits / words.length;
        if (ratio >= 0.65) {
          return { reject: true, reason: 'speaker_echo' };
        }
      } else if (spokenAge <= 4000 && words.length === 1 && spokenSet.has(words[0])) {
        return { reject: true, reason: 'speaker_echo' };
      }
    }
  }

  // Wake-word or auto-listen residual 2-char non-word murmur.
  if ((via === 'wake' || via === 'auto') && words.length === 1 && words[0].length <= 2 && !KEEP_SHORT_WORDS.has(words[0])) {
    return { reject: true, reason: 'ambient_murmur' };
  }

  return { reject: false };
}
