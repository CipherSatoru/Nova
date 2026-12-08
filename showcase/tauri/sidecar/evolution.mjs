// Self-Evolution & Feedback Learning Engine for Nova:
// Stores structured, high-signal lessons learned from user feedback (positive & corrective) and self-detected mistakes
// in <dataDir>/lessons.json, retrieves the most relevant lessons before similar future tasks, and tracks growth over time.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DIR } from './store.mjs';

const MAX_LESSONS = 120;
const STOP = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'when', 'your', 'about', 'into', 'then', 'they', 'them', 'what', 'should', 'would', 'could', 'always', 'never', 'make', 'sure']);

const clean = (s, max = 260) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const tokens = (s) => new Set(String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').split(' ').filter((w) => w.length >= 3 && !STOP.has(w)));
const overlap = (a, b) => {
  if (!a.size || !b.size) return 0;
  let n = 0;
  for (const w of a) if (b.has(w)) n++;
  return n / Math.min(a.size, b.size);
};

export function createEvolution({ dataDir = DIR } = {}) {
  const filePath = path.join(dataDir, 'lessons.json');

  function load() {
    if (!fs.existsSync(filePath)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      return Array.isArray(parsed?.lessons) ? parsed.lessons : [];
    } catch { return []; }
  }

  function save(lessons) {
    fs.mkdirSync(dataDir, { recursive: true });
    const trimmed = lessons
      .sort((a, b) => ((b.confidence || 1) * 10 + (b.uses || 0)) - ((a.confidence || 1) * 10 + (a.uses || 0)) || (b.updatedAt || 0) - (a.updatedAt || 0))
      .slice(0, MAX_LESSONS);
    const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify({ v: 1, lessons: trimmed }, null, 2));
    fs.renameSync(tmp, filePath);
    return trimmed;
  }

  function recordLesson({ domain = 'general', trigger = '', whatWorked = '', avoid = '', feedback = '', positive = true } = {}) {
    const dom = clean(domain || 'general', 40).toLowerCase() || 'general';
    const trig = clean(trigger, 180);
    const worked = clean(whatWorked, 280);
    const av = clean(avoid, 280);
    const fb = clean(feedback, 240);
    if (!trig && !worked && !av && !fb) throw new Error('Provide what worked, what to avoid, or the feedback to learn.');
    const lessons = load();
    const now = Date.now();
    const tNew = tokens(`${dom} ${trig} ${worked} ${av}`);

    const idx = lessons.findIndex((l) => l.domain === dom && overlap(tNew, tokens(`${l.domain} ${l.trigger} ${l.whatWorked} ${l.avoid}`)) >= 0.65);
    let entry;
    if (idx >= 0) {
      const prev = lessons[idx];
      entry = {
        ...prev,
        trigger: trig || prev.trigger,
        whatWorked: worked || prev.whatWorked,
        avoid: av || prev.avoid,
        feedback: fb || prev.feedback,
        confidence: Math.min(5, Math.max(1, (prev.confidence || 1) + (positive ? 0.5 : 0.75))),
        uses: (prev.uses || 1) + 1,
        updatedAt: now,
      };
      lessons[idx] = entry;
    } else {
      entry = {
        id: `l_${crypto.randomBytes(4).toString('hex')}`,
        domain: dom,
        trigger: trig || `${dom} tasks`,
        whatWorked: worked,
        avoid: av,
        feedback: fb,
        confidence: positive ? 1.5 : 2.0,
        uses: 1,
        createdAt: now,
        updatedAt: now,
      };
      lessons.push(entry);
    }
    save(lessons);
    return entry;
  }

  function listLessons() {
    return load().sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }

  function forgetLesson(id) {
    const lessons = load();
    const idx = lessons.findIndex((l) => l.id === String(id ?? ''));
    if (idx < 0) return false;
    lessons.splice(idx, 1);
    save(lessons);
    return true;
  }

  function pickLessons(context = '', limit = 6) {
    const lessons = load();
    if (!lessons.length) return [];
    const ctxTok = tokens(context);
    const now = Date.now();
    const scored = lessons.map((l) => {
      const lTok = tokens(`${l.domain} ${l.trigger} ${l.whatWorked} ${l.avoid} ${l.feedback}`);
      const rel = ctxTok.size ? overlap(ctxTok, lTok) : 0;
      const ageDays = Math.max(0, (now - (l.updatedAt || now)) / 86_400_000);
      const recency = Math.max(0, 1 - ageDays / 60);
      const score = rel * 6 + (l.confidence || 1) * 0.6 + recency * 0.5;
      return { l, rel, score };
    });
    return scored
      .filter((x) => !ctxTok.size || x.rel > 0 || x.l.confidence >= 2.5)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((x) => x.l);
  }

  function lessonsBlock(context = '', limit = 6) {
    const picked = pickLessons(context, limit);
    if (!picked.length) return '';
    const lines = picked.map((l) => {
      const parts = [];
      if (l.whatWorked) parts.push(`Do: ${l.whatWorked}`);
      if (l.avoid) parts.push(`Avoid: ${l.avoid}`);
      if (!parts.length && l.feedback) parts.push(l.feedback);
      return `- [${l.domain}] ${l.trigger}: ${parts.join(' | ')}`;
    });
    return `Learned lessons (apply automatically from past feedback & experience):\n${lines.join('\n')}`;
  }

  return { recordLesson, listLessons, forgetLesson, pickLessons, lessonsBlock, filePath };
}
