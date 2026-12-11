// Hermes-grade multi-strategy fuzzy edit & unified patch engine for Nova coding agents.
// Replaces brittle exact-only string replacement with a 4-tier cascade:
//   Tier 1: Exact substring match
//   Tier 2: Line-trimmed match (with automatic base indentation preservation)
//   Tier 3: Whitespace-normalized match (with automatic base indentation preservation)
//   Tier 4: High-confidence unique fuzzy block match (similarity >= 0.90, margin >= 0.05)
// On failure, returns the closest matching lines + line numbers from the file so the model self-corrects in 1 turn.

function detectEol(text) {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

function leadingIndent(line) {
  const m = /^[ \t]*/.exec(line);
  return m ? m[0] : '';
}

function commonIndent(lines) {
  let min = null;
  for (const l of lines) {
    if (!l.trim()) continue;
    const ind = leadingIndent(l);
    if (min === null || ind.length < min.length) min = ind;
  }
  return min ?? '';
}

function reindentBlock(newLines, oldBlockLines, matchedFileLines) {
  const oldBase = commonIndent(oldBlockLines);
  const fileBase = commonIndent(matchedFileLines);
  if (oldBase === fileBase) return newLines;
  return newLines.map((line) => {
    if (!line.trim()) return line;
    if (oldBase && line.startsWith(oldBase)) return fileBase + line.slice(oldBase.length);
    return fileBase + line.trimStart();
  });
}

function normalizeWs(s) {
  return s.trim().replace(/[ \t]+/g, ' ');
}

function diceSimilarity(a, b) {
  if (a === b) return 1;
  if (!a || !b) return 0;
  if (a.length < 2 || b.length < 2) return a === b ? 1 : 0;
  const bigrams = new Map();
  for (let i = 0; i < a.length - 1; i++) {
    const bg = a.slice(i, i + 2);
    bigrams.set(bg, (bigrams.get(bg) || 0) + 1);
  }
  let hits = 0;
  for (let i = 0; i < b.length - 1; i++) {
    const bg = b.slice(i, i + 2);
    const n = bigrams.get(bg) || 0;
    if (n > 0) {
      hits++;
      bigrams.set(bg, n - 1);
    }
  }
  return (2 * hits) / ((a.length - 1) + (b.length - 1));
}

function findLineMatches(fileLines, oldLines, matcher) {
  const m = oldLines.length;
  if (m === 0 || m > fileLines.length) return [];
  const hits = [];
  for (let i = 0; i <= fileLines.length - m; i++) {
    let ok = true;
    for (let j = 0; j < m; j++) {
      if (!matcher(fileLines[i + j], oldLines[j])) { ok = false; break; }
    }
    if (ok) hits.push(i);
  }
  return hits;
}

function findBestFuzzyBlock(fileLines, oldLines) {
  const m = oldLines.length;
  if (m === 0 || fileLines.length === 0) return { best: null, second: null };
  const targetNorm = oldLines.map(normalizeWs).join('\n');
  const winSize = Math.min(m, fileLines.length);
  let best = { index: -1, score: 0 };
  let second = { index: -1, score: 0 };

  for (let i = 0; i <= fileLines.length - winSize; i++) {
    const sliceNorm = fileLines.slice(i, i + winSize).map(normalizeWs).join('\n');
    const score = diceSimilarity(sliceNorm, targetNorm);
    if (score > best.score) {
      second = best;
      best = { index: i, score };
    } else if (score > second.score) {
      second = { index: i, score };
    }
  }
  return { best: best.index >= 0 ? best : null, second: second.index >= 0 ? second : null };
}

function formatSnippet(fileLines, startIdx, count) {
  const from = Math.max(0, startIdx - 1);
  const to = Math.min(fileLines.length, startIdx + count + 1);
  return fileLines.slice(from, to).map((l, i) => `${from + i + 1}: ${l}`).join('\n');
}

/**
 * Applies a single search-and-replace edit using a 4-tier cascade.
 * Returns { ok: true, content, applied, strategy } or { ok: false, error }.
 */
export function applySmartEdit(content, { old_string, new_string, replace_all = false }, fileLabel = 'file') {
  if (!old_string) return { ok: false, error: 'old_string cannot be empty.' };
  const eol = detectEol(content);
  const normOld = old_string.replace(/\r\n/g, '\n');
  const normNew = String(new_string ?? '').replace(/\r\n/g, '\n');
  const normContent = content.replace(/\r\n/g, '\n');

  // Tier 1: Exact substring match
  const exactParts = normContent.split(normOld);
  if (exactParts.length >= 2) {
    const matches = exactParts.length - 1;
    if (matches > 1 && !replace_all) {
      return { ok: false, error: `old_string matched ${matches} times in ${fileLabel}; include more surrounding context or set replace_all: true.` };
    }
    const nextNorm = replace_all
      ? exactParts.join(normNew)
      : exactParts[0] + normNew + exactParts.slice(1).join(normOld);
    return {
      ok: true,
      content: eol === '\r\n' ? nextNorm.replace(/\n/g, '\r\n') : nextNorm,
      applied: replace_all ? matches : 1,
      strategy: 'exact',
    };
  }

  const fileLines = normContent.split('\n');
  const oldLines = normOld.split('\n');
  const newLines = normNew.split('\n');

  // Helper to splice matched line indices (applied back-to-front for replace_all)
  const spliceIndices = (indices, strategy) => {
    if (indices.length > 1 && !replace_all) {
      const locs = indices.slice(0, 5).map((i) => `L${i + 1}`).join(', ');
      return { ok: false, error: `old_string matched ${indices.length} times (${locs}) in ${fileLabel} via ${strategy}; include more surrounding context or set replace_all: true.` };
    }
    const targets = replace_all ? [...indices].reverse() : [indices[0]];
    const out = [...fileLines];
    for (const idx of targets) {
      const matchedSlice = out.slice(idx, idx + oldLines.length);
      const indentedNew = reindentBlock(newLines, oldLines, matchedSlice);
      out.splice(idx, oldLines.length, ...indentedNew);
    }
    const joined = out.join(eol);
    return { ok: true, content: joined, applied: targets.length, strategy };
  };

  // Tier 2: Line-trimmed match
  const trimHits = findLineMatches(fileLines, oldLines, (a, b) => a.trim() === b.trim());
  if (trimHits.length) return spliceIndices(trimHits, 'line-trimmed');

  // Tier 3: Whitespace-normalized match
  const wsHits = findLineMatches(fileLines, oldLines, (a, b) => normalizeWs(a) === normalizeWs(b));
  if (wsHits.length) return spliceIndices(wsHits, 'whitespace-normalized');

  // Tier 4: High-confidence unique fuzzy block match (only for multi-char blocks, never replace_all)
  if (!replace_all && normOld.trim().length >= 20) {
    const { best, second } = findBestFuzzyBlock(fileLines, oldLines);
    const gap = best ? best.score - (second?.score ?? 0) : 0;
    if (best && best.score >= 0.90 && gap >= 0.05) {
      return spliceIndices([best.index], `fuzzy(${Math.round(best.score * 100)}%)`);
    }
    if (best && best.score >= 0.35) {
      const snippet = formatSnippet(fileLines, best.index, Math.min(oldLines.length, 10));
      return {
        ok: false,
        error: `old_string not found in ${fileLabel}. Closest match (${Math.round(best.score * 100)}%) is around line ${best.index + 1}:\n${snippet}`,
      };
    }
  }

  return {
    ok: false,
    error: `old_string not found in ${fileLabel}. Read the file with read_file(start_line, end_line) first and match the actual text.`,
  };
}

/**
 * Applies a unified diff patch (one or more @@ hunks with ' ', '-', '+' lines) to a single file's content.
 * Returns { ok: true, content, hunksApplied, strategies } or { ok: false, error }.
 */
export function applyUnifiedPatch(content, patchText, fileLabel = 'file') {
  const rawLines = String(patchText ?? '').replace(/\r\n/g, '\n').split('\n');
  const hunks = [];
  let cur = null;

  for (const line of rawLines) {
    if (line.startsWith('--- ') || line.startsWith('+++ ') || line.startsWith('diff ') || line.startsWith('index ')) continue;
    if (line.startsWith('@@')) {
      if (cur && (cur.old.length || cur.next.length)) hunks.push(cur);
      cur = { header: line, old: [], next: [] };
      continue;
    }
    if (!cur) {
      if (line.startsWith('-') || line.startsWith('+') || line.startsWith(' ')) {
        cur = { header: '@@', old: [], next: [] };
      } else {
        continue;
      }
    }
    if (line.startsWith('-')) {
      cur.old.push(line.slice(1));
    } else if (line.startsWith('+')) {
      cur.next.push(line.slice(1));
    } else if (line.startsWith(' ')) {
      cur.old.push(line.slice(1));
      cur.next.push(line.slice(1));
    } else if (line === '\\ No newline at end of file') {
      continue;
    } else if (line === '' && cur.old.length + cur.next.length > 0) {
      cur.old.push('');
      cur.next.push('');
    }
  }
  if (cur && (cur.old.length || cur.next.length)) hunks.push(cur);

  if (!hunks.length) {
    return { ok: false, error: 'No valid diff hunks found. Include @@ headers and lines prefixed with " ", "-", or "+".' };
  }

  let next = content;
  const strategies = [];
  for (let i = 0; i < hunks.length; i++) {
    const h = hunks[i];
    if (!h.old.length) {
      // Pure addition hunk: append to end of file
      const eol = detectEol(next);
      const sep = next && !next.endsWith('\n') ? eol : '';
      next = `${next}${sep}${h.next.join(eol)}`;
      strategies.push('append');
      continue;
    }
    const r = applySmartEdit(next, { old_string: h.old.join('\n'), new_string: h.next.join('\n') }, `${fileLabel} (hunk #${i + 1})`);
    if (!r.ok) return { ok: false, error: `Patch hunk #${i + 1} failed: ${r.error}` };
    next = r.content;
    strategies.push(r.strategy);
  }

  return { ok: true, content: next, hunksApplied: hunks.length, strategies };
}

/** Lightweight post-edit structural sanity check (returns warning string or null). */
export function quickSanityCheck(filePath, content) {
  const lower = String(filePath ?? '').toLowerCase();
  if (lower.endsWith('.json')) {
    try { JSON.parse(content); } catch (e) { return `Warning: ${filePath} is not valid JSON (${e.message}).`; }
  }
  if (lower.endsWith('.html') || lower.endsWith('.htm')) {
    const openScript = (content.match(/<script\b[^>]*>/gi) || []).length;
    const closeScript = (content.match(/<\/script>/gi) || []).length;
    if (openScript !== closeScript) {
      return `Warning: mismatched <script> tags in ${filePath} (${openScript} open vs ${closeScript} close).`;
    }
  }
  return null;
}
