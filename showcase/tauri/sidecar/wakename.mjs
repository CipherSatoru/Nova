// The wake word's name is fixed at setup: Nova. It is not a setting any more — a voice helper on every platform
// uses the same constant, so "Hey Nova" always means the same thing and a reply can never be misnamed.
import { WAKE_NAME } from './brand.mjs';

export const DEFAULT_WAKE_NAME = WAKE_NAME;

/** Typed text → { ok: true } only when it agrees with the fixed name; otherwise a short explanation. */
export function cleanWakeName(raw) {
  const t = String(raw ?? '').trim().replace(/^(hey|hi)[\s,]+/i, '');
  if (!t || t.toLowerCase() === WAKE_NAME.toLowerCase()) return { ok: true, name: '' };
  return { ok: false, why: `The name is fixed at setup: ${WAKE_NAME}. It can't be changed here.` };
}

// Saved wakeName values from older builds are ignored: the fixed name wins.
export const wakeName = () => WAKE_NAME;
