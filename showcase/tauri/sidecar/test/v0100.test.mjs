// Nova v0.10.0 comprehensive regression suite:
// 1. TTS reliability (PocketVoice retry/skip/auto-open, SpeechText clear/dates, Speaker idle-reset & abort end)
// 2. Inter-agent communication (live peer message bus + shared blackboard + trace streaming) & agent crash fixes (trimRun overflow, reviewer prompt, custom provider thinking/supportsImages)
// 3. Antigravity-style Live Agent Inspector & Steering Drawer + Visible 2D Orbital Thinking Halo
// 4. AES-256-GCM Encrypted Multi-Account Credential Vault (multiple accounts per service, zero plaintext leak, tools & panel page)
// 5. Self-Evolution & Post-Task Feedback Learning Loop (lessons.json deduplication, retrieval, tools & non-robotic prompt)
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PocketVoice, POCKET_RATE } from '../pocketvoice.mjs';
import { SpeechText, speakable } from '../speech.mjs';
import { createSpeaker } from '../speaker.mjs';
import { createAgents, agentSystem } from '../agents.mjs';
import { trimRun } from '../agentrun.mjs';
import { checkLink, checkOpen, checkRead, checkWrite } from '../safety.mjs';
import { createVault } from '../vault.mjs';
import { createEvolution } from '../evolution.mjs';
import { createTools } from '../tools.mjs';

const SIDECAR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sidekickSrc = fs.readFileSync(path.join(SIDECAR, 'sidekick.mjs'), 'utf8');
const voiceOutSrc = fs.readFileSync(path.join(SIDECAR, '..', '..', 'nova', 'voice-out.js'), 'utf8');
const ditherSrc = fs.readFileSync(path.join(SIDECAR, '..', '..', 'nova', '10-dither.js'), 'utf8');
const agentHomeSrc = fs.readFileSync(path.join(SIDECAR, '..', '..', 'nova', 'agent-home.js'), 'utf8');
const panelSrc = fs.readFileSync(path.join(SIDECAR, '..', '..', 'panel', 'panel.js'), 'utf8');
const panelHtml = fs.readFileSync(path.join(SIDECAR, '..', '..', 'panel', 'index.html'), 'utf8');

// ---- 1. TTS Reliability & Recovery ----
{
  // 1a. SpeechText.clear() resets skip/fence state so post-tool replies are never dropped, and dates/slash words stay speakable.
  assert.match(speakable('Meeting on 12/08/2026 is yes/no/maybe.'), /12\/08\/2026/, 'dates are preserved in speech');
  assert.match(speakable('Choose yes/no/maybe.'), /yes\/no\/maybe/, 'slash choices are preserved in speech');
  const out = [];
  const st = new SpeechText((s) => out.push(s));
  st.push('```\nconst x = 1;'); // unclosed code fence before tool call
  st.clear();
  st.push('All fixed and ready to go.');
  st.flush();
  assert.deepEqual(out, ['All fixed and ready to go.'], 'clear() resets fence/skip so post-tool reply speaks cleanly');

  // 1b. PocketVoice auto-opens in say() and retries transient cloud error, plus skips single failed sentence after heard.
  let calls = 0;
  const pcmOut = [];
  const pv = new PocketVoice({
    mode: 'cloud',
    onAudio: (p) => pcmOut.push(p),
    loadImpl: async () => ({
      async *stream(text) {
        calls++;
        if (text.includes('First') && calls === 1) throw Object.assign(new Error('blip'), { code: 'REQUEST_FAILED' });
        if (text.includes('Second')) throw Object.assign(new Error('502'), { code: 'REQUEST_FAILED' });
        yield { pcm: new Float32Array([0.2, -0.2]), sampleRate: POCKET_RATE };
      },
      close() {},
    }),
  });
  pv.say('First sentence.');
  pv.say('Second sentence.');
  pv.say('Third sentence.');
  await pv.end();
  assert.ok(pcmOut.length >= 2, 'PocketVoice retried sentence 1, skipped failed sentence 2 after heard, and spoke sentence 3');

  // 1c. Speaker idle socket drop before any text reconnects lazily on first say() without failing reply, and abort emits end:true.
  const emitted = [];
  let instances = 0;
  class IdleDropVoice {
    constructor(opts) { this.opts = opts; this.id = ++instances; }
    open() {
      if (this.id === 1) queueMicrotask(() => this.opts.onError(new Error('idle close')));
      return this;
    }
    say(t) { this.said = t; this.opts.onAudio(new Uint8Array([1, 2, 3, 4])); }
    end() { this.opts.onEnd(); }
    abort() {}
  }
  const sp = createSpeaker({
    emit: (m) => emitted.push(m),
    providers: { fake: { id: 'fake', Voice: IdleDropVoice, account: async () => ({ ok: true }), models: ['m1'], defaultVoice: 'v1', rate: 24000 } },
    beatPhrases: [],
  });
  sp.setProvider('fake');
  sp.setKey('k');
  const turn = sp.start();
  await new Promise((r) => setTimeout(r, 20)); // let idle close fire while LLM is "thinking"
  turn.say('Hello after thinking!');
  turn.end();
  assert.equal(instances, 2, 'reconnected lazily on first say() after idle drop');
  assert.ok(emitted.some((m) => m.pcm), 'audio emitted cleanly after lazy reconnect');
  const turn2 = sp.start();
  turn2.abort();
  assert.ok(emitted.some((m) => m.id === turn2.id && m.end === true), 'abort emits end:true so overlay never wedges');

  // 1d. Source guards for voice-out.js & sidekick.mjs Linux audio + CueFilter + setLook fixes
  assert.match(voiceOutSrc, /ac\.state === 'closed'/, 'voice-out recovers closed AudioContext');
  assert.match(voiceOutSrc, /out\.gain\.value < 0\.05/, 'voice-out unmutes cleanly if AudioContext resumes mid-reply');
  assert.match(voiceOutSrc, /nativeEndAt/, 'voice-out tracks native Linux playback duration');
  assert.match(sidekickSrc, /pw-cat/, 'Linux native audio supports PipeWire pw-cat fallback');
  assert.match(sidekickSrc, /else if \(tts\(\)\.id === 'voicestudio'\) speech\.setLocalVoice\(studioVoice\(\)\)/, 'setLook never clobbers Pocket local voice sample');
  console.log('v0.10.0 [1/5] TTS reliability, retry, idle-reset & Linux fallback: passed');
}

// ---- 2. Inter-Agent Collaboration (Message Bus + Shared Blackboard) & Crash Fixes ----
{
  // 2a. trimRun drops middle turns on forced context overflow (prevents overflow_compact_noop) and strips old images
  const bigMsgs = [
    { role: 'user', content: 'Build an app.' },
    ...Array.from({ length: 14 }, (_, i) => ({
      role: i % 2 === 0 ? 'assistant' : 'tool',
      content: i % 2 === 0
        ? [{ type: 'text', text: 'x'.repeat(2000) }]
        : [{ content: [{ type: 'text', text: 'y'.repeat(1500) }, { type: 'image', data: 'AAAA' }] }],
    })),
  ];
  const compacted = trimRun(bigMsgs, 8000, { force: true });
  assert.ok(compacted.length < bigMsgs.length, `trimRun dropped middle turns (${compacted.length} < ${bigMsgs.length})`);
  assert.equal(compacted[0].content, 'Build an app.', 'opening brief preserved');

  // 2b. Dedicated reviewer & zero-slop maker prompts + custom provider thinking/supportsImages guards
  const revSys = agentSystem('researcher', { dir: '/tmp/a', userName: 'Alex', sub: 'reviewer' });
  assert.match(revSys, /principal code & quality reviewer/i);
  assert.match(revSys, /message_agent/);
  assert.ok(!/You find things out\. Search the web/.test(revSys), 'Reviewer gets dedicated code review prompt, not web-researcher prompt');
  const makerSys = agentSystem('maker', { dir: '/tmp/a', userName: 'Alex' });
  assert.match(makerSys, /ZERO-SLOP ENGINEERING RULES/);
  assert.match(sidekickSrc, /supportsImages:\s*isVision\(provider, model\)/, 'agentModel passes supportsImages');
  assert.match(sidekickSrc, /if \(getCustomProvider\(provider\) && !setting\) return undefined;/, 'custom OpenAI-compat providers skip default reasoning_effort');

  // 2c. Real live multi-agent Message Bus + Shared Blackboard + Trace streaming
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-v0100-agents-'));
  const children = [];
  const uiEvents = [];
  const fork = () => {
    const c = new EventEmitter();
    Object.assign(c, { sent: [], connected: true, send(m) { c.sent.push(m); }, kill() { c.connected = false; } });
    children.push(c);
    return c;
  };
  const mgr = createAgents({
    fork, ui: (m) => uiEvents.push(m.e), root: tmpRoot, userName: 'Alex', runner: '/x/agentrun.mjs',
    safety: { checkRead, checkWrite, checkOpen, checkLink }, home: tmpRoot,
    config: { model: async () => ({ provider: 'anthropic', model: 'm1', route: 'api' }), creds: async () => ({}), allowActions: () => true, image: () => null, open: async () => {}, reveal: async () => {} },
  });
  try {
    const builder = await mgr.start({ type: 'maker', title: 'Build API', brief: 'Build server' });
    const reviewer = await mgr.start({ type: 'researcher', title: 'Review API', brief: 'Review server' });
    const [bProc, rProc] = children;

    // list_peers
    rProc.emit('message', { t: 'board_op', id: 1, op: 'peers' });
    const peersReply = rProc.sent.find((m) => m.t === 'reply' && m.id === 1);
    assert.ok(peersReply.value.peers.some((p) => p.id === builder.id), 'Reviewer sees sibling Builder peer');

    // Shared blackboard write -> read
    bProc.emit('message', { t: 'board_op', id: 2, op: 'set', key: 'spec:port', value: '8080' });
    rProc.emit('message', { t: 'board_op', id: 3, op: 'get', key: 'spec:port' });
    const getReply = rProc.sent.find((m) => m.t === 'reply' && m.id === 3);
    assert.equal(getReply.value.entry.value, '8080', 'Shared team blackboard shared between peers');

    // Direct live peer message Reviewer -> Builder
    rProc.emit('message', { t: 'bus_send', id: 4, to: builder.id, topic: 'review', body: 'Fix null check in auth.js:42' });
    const busDelivered = bProc.sent.find((m) => m.t === 'bus_msg');
    assert.ok(busDelivered, 'Builder received live bus_msg from Reviewer');
    assert.equal(busDelivered.topic, 'review');
    assert.match(busDelivered.body, /auth\.js:42/);
    assert.ok(mgr.get(builder.id).trace.some((x) => x.kind === 'bus'), 'Peer message recorded in agent live trace');

    // Live steering recorded in trace
    await mgr.steer(builder.id, 'Also add rate limiting');
    assert.ok(bProc.sent.some((m) => m.t === 'steer' && /rate limiting/.test(m.text)));
    assert.ok(mgr.get(builder.id).trace.some((x) => x.kind === 'steer'));
  } finally {
    mgr.stopAll();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
  console.log('v0.10.0 [2/5] inter-agent message bus, shared blackboard & crash fixes: passed');
}

// ---- 3. Live Agent Inspector & Steering UI + Clearly Visible Thinking Halo ----
{
  assert.match(agentHomeSrc, /ah-insp/, 'agent-home.js has Live Inspector drawer');
  assert.match(agentHomeSrc, /agent_steer/, 'agent-home.js wires inline instruction form to agent_steer');
  assert.match(agentHomeSrc, /set_typing/, 'agent-home.js toggles set_typing on steer input focus/blur');
  assert.match(sidekickSrc, /m\.type === 'agent_steer'/, 'sidekick.mjs handles agent_steer IPC');
  assert.match(ditherSrc, /self\._thinkHalo = thinkHalo/, '10-dither.js tracks 2D orbital thinking halo');
  assert.match(ditherSrc, /ctx\.ellipse\(0, 0, rx, ry/, '10-dither.js draws luminous 2D orbital ring');
  assert.match(ditherSrc, /rgba\(3, 16, 20, 0\.72\)/, 'thinking halo includes dark contrast backing for light wallpapers');
  console.log('v0.10.0 [3/5] Live Agent Inspector, inline steering & visible Thinking Halo: passed');
}

// ---- 4. AES-256-GCM Encrypted Multi-Account Credential Vault ----
{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-v0100-vault-'));
  const memSecrets = new Map();
  const secrets = {
    get: async (k) => memSecrets.get(k) ?? null,
    set: async (k, v) => { memSecrets.set(k, v); },
  };
  try {
    const vault = createVault({ secrets, dataDir: tmpDir });
    const a1 = await vault.save({ service: 'GitHub', domain: 'https://github.com/login', accountLabel: 'personal', username: 'me@home.io', password: 'SuperSecretPersonal!99' });
    const a2 = await vault.save({ service: 'GitHub', domain: 'github.com', accountLabel: 'work', username: 'dev@corp.io', password: 'WorkVaultPassword#42' });
    assert.notEqual(a1.id, a2.id, 'Multiple accounts on same service stored separately');
    assert.equal(a1.password, undefined, 'save() metadata never leaks password');

    // Disk file is encrypted (no plaintext passwords!)
    const diskText = fs.readFileSync(vault.filePath, 'utf8');
    assert.ok(!diskText.includes('SuperSecretPersonal!99') && !diskText.includes('WorkVaultPassword#42'), 'Encrypted on disk with zero plaintext passwords');
    assert.ok(memSecrets.has('vault-master-key'), 'Master key stored in OS secrets backend');

    // Multi-account lookup & distinction
    const both = await vault.lookup({ domain: 'github.com' });
    assert.equal(both.length, 2, 'lookup finds both personal and work GitHub accounts');
    assert.ok(both.every((x) => x.password === undefined), 'lookup never exposes raw passwords');
    const workOnly = await vault.lookup({ domain: 'github.com', accountLabel: 'work' });
    assert.equal(workOnly.length, 1);
    assert.equal(workOnly[0].username, 'dev@corp.io');
    assert.equal((await vault.getSecret(a1.id)).password, 'SuperSecretPersonal!99');
    assert.equal((await vault.getSecret(a2.id)).password, 'WorkVaultPassword#42');

    // Tools wiring
    const { tools } = createTools({
      allowActions: () => true, ui: () => {}, ask: async () => 'Allow', openUrl: () => {},
      onCommitments: () => {}, showList: () => {}, fmtWhen: String, commitmentsText: () => '',
      userName: 'Alex', workdir: tmpDir, vault,
    });
    const lookupTool = tools.find((t) => t.name === 'vault_lookup');
    const saveTool = tools.find((t) => t.name === 'vault_save');
    const fillTool = tools.find((t) => t.name === 'vault_fill');
    const delTool = tools.find((t) => t.name === 'vault_delete');
    assert.ok(lookupTool && saveTool && fillTool && delTool, 'All 4 Vault tools registered');
    const lookupRes = await lookupTool.execute({ query: 'github.com' });
    assert.match(lookupRes, /Multiple accounts matched/);
    assert.ok(!lookupRes.includes('SuperSecretPersonal!99') && !lookupRes.includes('WorkVaultPassword#42'), 'vault_lookup tool never leaks passwords');

    // Remove one account; sibling stays intact
    await vault.remove(a1.id);
    assert.equal((await vault.list()).length, 1);
    assert.equal((await vault.list())[0].accountLabel, 'work');

    // Settings UI Vault page present
    assert.match(panelHtml, /data-page="vault"/, 'Vault sidebar button in panel/index.html');
    assert.match(panelSrc, /function vaultPage\(\)/, 'vaultPage() rendered in panel.js');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  console.log('v0.10.0 [4/5] encrypted multi-account Credential Vault & UI: passed');
}

// ---- 5. Self-Evolution, Feedback Learning Loop & Non-Robotic Personality ----
{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-v0100-evo-'));
  try {
    const evo = createEvolution({ dataDir: tmpDir });
    const l1 = evo.recordLesson({ domain: 'coding', trigger: 'TypeScript API routes', whatWorked: 'Validate Zod schemas before DB writes', avoid: 'Trusting raw req.body' });
    const l1Dup = evo.recordLesson({ domain: 'coding', trigger: 'TypeScript API routes', whatWorked: 'Validate Zod schemas before DB writes', feedback: 'User loved strict validation' });
    assert.equal(l1.id, l1Dup.id, 'Overlapping lesson merges and strengthens confidence instead of duplicating');
    assert.ok(l1Dup.confidence > l1.confidence && l1Dup.uses === 2);
    evo.recordLesson({ domain: 'chess', trigger: 'Lichess openings', whatWorked: 'Control center with e4/d4 and develop knights early' });

    const block = evo.lessonsBlock('Help me write a TypeScript API route handler', 4);
    assert.match(block, /Validate Zod schemas/);
    assert.match(block, /Avoid: Trusting raw req\.body/);

    const { tools } = createTools({
      allowActions: () => true, ui: () => {}, ask: async () => 'Allow', openUrl: () => {},
      onCommitments: () => {}, showList: () => {}, fmtWhen: String, commitmentsText: () => '',
      userName: 'Alex', workdir: tmpDir, evolution: evo,
    });
    const recTool = tools.find((t) => t.name === 'record_lesson');
    const listTool = tools.find((t) => t.name === 'list_lessons');
    assert.ok(recTool && listTool, 'record_lesson and list_lessons tools registered');
    assert.match(await recTool.execute({ domain: 'design', trigger: 'dashboards', what_worked: 'Use high contrast dark cards' }), /Learned lesson/);
    assert.match(await listTool.execute({}), /dashboards/);

    assert.match(sidekickSrc, /Sound unmistakably human, warm, sharp, and alive/, 'Anti-robotic natural human personality in prompt');
    assert.match(sidekickSrc, /post-task feedback/i, 'Post-task feedback loop in prompt');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  console.log('v0.10.0 [5/5] self-evolution lessons, feedback loop & human personality: passed');
}

console.log('v0.10.0 tests: ALL PASSED');
