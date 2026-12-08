// Encrypted multi-account Credential Vault for Nova:
// - Stores a 32-byte random master key in OS Keychain / Windows DPAPI / Linux Keyring via secrets.mjs.
// - Encrypts all credentials at rest in <dataDir>/vault.enc.json using AES-256-GCM (0600, atomic rename).
// - Multi-account aware: distinguishes multiple accounts per service/domain (e.g. GitHub "personal" vs "work").
// - NEVER leaks raw passwords into metadata lists, tool outputs, memory facts, or logs.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const MASTER_SECRET_NAME = 'vault-master-key';

const clean = (s, max = 160) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

export function normalizeDomain(raw) {
  const s = String(raw ?? '').trim().toLowerCase();
  if (!s) return '';
  try {
    const u = new URL(/^https?:\/\//.test(s) ? s : `https://${s}`);
    return u.hostname.replace(/^www\./, '');
  } catch {
    return s.replace(/^https?:\/\//, '').replace(/^www\./, '').split(/[/?#]/)[0].slice(0, 120);
  }
}

function sanitizeMeta(e) {
  return {
    id: e.id,
    service: e.service,
    domain: e.domain || '',
    accountLabel: e.accountLabel || 'default',
    username: e.username || '',
    notes: e.notes || '',
    hasPassword: Boolean(e.password),
    createdAt: e.createdAt,
    updatedAt: e.updatedAt,
  };
}

/**
 * Create a multi-account encrypted Credential Vault backed by OS secrets + AES-256-GCM file encryption.
 * @param {{ secrets: { get(n): Promise<string|null>, set(n, v): Promise<void> }, dataDir: string }} opts
 */
export function createVault({ secrets, dataDir } = {}) {
  if (!dataDir) throw new Error('createVault requires dataDir');
  const filePath = path.join(dataDir, 'vault.enc.json');
  let cachedKey = null;

  async function masterKey() {
    if (cachedKey) return cachedKey;
    let hex = await secrets?.get?.(MASTER_SECRET_NAME).catch(() => null);
    if (!hex || !/^[0-9a-f]{64}$/i.test(hex)) {
      hex = crypto.randomBytes(32).toString('hex');
      if (secrets?.set) await secrets.set(MASTER_SECRET_NAME, hex);
    }
    cachedKey = Buffer.from(hex, 'hex');
    return cachedKey;
  }

  async function loadAll() {
    if (!fs.existsSync(filePath)) return [];
    let raw;
    try { raw = JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { return []; }
    if (!raw || raw.v !== 1 || !raw.iv || !raw.tag || !raw.ct) return [];
    const key = await masterKey();
    try {
      const dec = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(raw.iv, 'base64'));
      dec.setAuthTag(Buffer.from(raw.tag, 'base64'));
      const plain = Buffer.concat([dec.update(Buffer.from(raw.ct, 'base64')), dec.final()]).toString('utf8');
      const parsed = JSON.parse(plain);
      return Array.isArray(parsed?.entries) ? parsed.entries : [];
    } catch {
      return [];
    }
  }

  async function persistAll(entries) {
    const key = await masterKey();
    const iv = crypto.randomBytes(12);
    const enc = crypto.createCipheriv('aes-256-gcm', key, iv);
    const ct = Buffer.concat([enc.update(JSON.stringify({ entries }), 'utf8'), enc.final()]);
    const payload = JSON.stringify({
      v: 1,
      iv: iv.toString('base64'),
      tag: enc.getAuthTag().toString('base64'),
      ct: ct.toString('base64'),
    });
    fs.mkdirSync(dataDir, { recursive: true });
    const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, payload, { mode: 0o600 });
    fs.renameSync(tmp, filePath);
    try { fs.chmodSync(filePath, 0o600); } catch {}
  }

  async function list() {
    const entries = await loadAll();
    return entries.map(sanitizeMeta);
  }

  async function lookup({ query = '', service = '', domain = '', accountLabel = '', username = '' } = {}) {
    const entries = await loadAll();
    const q = clean(query, 120).toLowerCase();
    const svc = clean(service, 100).toLowerCase();
    const dom = normalizeDomain(domain);
    const lbl = clean(accountLabel, 60).toLowerCase();
    const usr = clean(username, 120).toLowerCase();

    const matched = entries.filter((e) => {
      const es = (e.service || '').toLowerCase();
      const ed = (e.domain || '').toLowerCase();
      const el = (e.accountLabel || '').toLowerCase();
      const eu = (e.username || '').toLowerCase();
      if (svc && !es.includes(svc) && !ed.includes(svc)) return false;
      if (dom && !(ed === dom || ed.endsWith(`.${dom}`) || dom.endsWith(`.${ed}`) || es.includes(dom.split('.')[0]))) return false;
      if (lbl && !el.includes(lbl)) return false;
      if (usr && !eu.includes(usr)) return false;
      if (q) {
        const hay = `${es} ${ed} ${el} ${eu} ${(e.notes || '').toLowerCase()}`;
        const domQ = normalizeDomain(q);
        const hit = hay.includes(q) || (domQ && ed && (ed === domQ || ed.endsWith(`.${domQ}`) || domQ.endsWith(`.${ed}`)));
        if (!hit) return false;
      }
      return true;
    });
    return matched.map(sanitizeMeta);
  }

  async function getSecret(id) {
    const entries = await loadAll();
    const found = entries.find((e) => e.id === String(id ?? ''));
    return found ? { ...found } : null;
  }

  async function save({ id = '', service = '', domain = '', accountLabel = 'default', username = '', password = '', notes = '' } = {}) {
    const svc = clean(service, 80);
    const dom = normalizeDomain(domain || (/\./.test(svc) ? svc : ''));
    const lbl = clean(accountLabel || 'default', 48) || 'default';
    const usr = clean(username, 160);
    const pwd = String(password ?? '');
    const nt = clean(notes, 240);
    if (!svc && !dom) throw new Error('Provide a service name or website domain.');
    if (!usr && !pwd) throw new Error('Provide a username/email or password to save.');
    const entries = await loadAll();
    const now = Date.now();
    const svcFinal = svc || dom;

    // Match by explicit id, OR exact (service + accountLabel + username) so multiple accounts on the same service never overwrite each other!
    let idx = id ? entries.findIndex((e) => e.id === String(id)) : -1;
    if (idx < 0) {
      idx = entries.findIndex((e) =>
        (e.service || '').toLowerCase() === svcFinal.toLowerCase()
        && (e.accountLabel || 'default').toLowerCase() === lbl.toLowerCase()
        && (e.username || '').toLowerCase() === usr.toLowerCase(),
      );
    }
    let saved;
    if (idx >= 0) {
      const prev = entries[idx];
      saved = {
        ...prev,
        service: svcFinal,
        domain: dom || prev.domain || '',
        accountLabel: lbl,
        username: usr || prev.username,
        password: pwd || prev.password,
        notes: nt || prev.notes || '',
        updatedAt: now,
      };
      entries[idx] = saved;
    } else {
      if (!pwd) throw new Error('Provide a password or secret token to store.');
      saved = {
        id: `v_${crypto.randomBytes(5).toString('hex')}`,
        service: svcFinal,
        domain: dom,
        accountLabel: lbl,
        username: usr,
        password: pwd,
        notes: nt,
        createdAt: now,
        updatedAt: now,
      };
      entries.push(saved);
    }
    await persistAll(entries);
    return sanitizeMeta(saved);
  }

  async function remove(id) {
    const entries = await loadAll();
    const idx = entries.findIndex((e) => e.id === String(id ?? ''));
    if (idx < 0) return false;
    entries.splice(idx, 1);
    await persistAll(entries);
    return true;
  }

  return { list, lookup, getSecret, save, remove, filePath };
}
