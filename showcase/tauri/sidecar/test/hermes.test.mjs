// Hermes engine adapter (hermes.mjs) and the fixed setup name. Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHermesAgent, hermesHome, hermesInfo, hermesRunnable, hermesOneShot, ensureHermesSkill, resetHermesProbe, HERMES_PROVIDER, HERMES_MODEL } from '../hermes.mjs';
import { agentEvents } from '../agentstream.mjs';
import { cleanWakeName, wakeName, DEFAULT_WAKE_NAME } from '../wakename.mjs';
import { ASSISTANT_NAME } from '../brand.mjs';

assert.equal(ASSISTANT_NAME, 'Nova');
assert.equal(DEFAULT_WAKE_NAME, 'Nova');
assert.equal(wakeName({ wakeName: 'Friday' }), 'Nova');
assert.deepEqual(cleanWakeName('Friday'), { ok: false, why: "The name is fixed at setup: Nova. It can't be changed here." });
assert.deepEqual(cleanWakeName('hey Nova'), { ok: true, name: '' });

// Skill creation and pure model lookup work on every OS.
{
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'nova-hermes-skill-'));
  const skill = ensureHermesSkill({ home: tmp, voice: true });
  assert.equal(skill.ok, true);
  const skillText = fs.readFileSync(skill.file, 'utf8');
  assert.match(skillText, /You are Nova/);
  assert.match(skillText, /NEVER describe yourself as a "text-based AI"/);
  assert.match(skillText, /remember_commitment/);
  assert.match(skillText, /animate_nova/);
  const hashBefore = skillText;
  ensureHermesSkill({ home: tmp, voice: true });
  assert.equal(fs.readFileSync(skill.file, 'utf8'), hashBefore, 'the skill is stable across writes');
  await fsp.rm(tmp, { recursive: true, force: true });
}

// Windows can't run the POSIX shell-script CLI stub directly via execFileSync/spawn without a shell.
if (process.platform !== 'win32') {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'nova-hermes-'));
  const bin = path.join(tmp, 'fake-hermes');
  fs.writeFileSync(bin, `#!/bin/sh
cat <<'JSON'
{"type":"system","subtype":"init","model":"","session_id":""}
{"type":"tool_use","name":"terminal","tool_call_id":"t1","input":{"command":"echo hi"}}
{"type":"tool_result","name":"terminal","tool_call_id":"t1","output":"hi","is_error":false}
{"type":"text","text":"Hello "}
{"type":"text","text":"from Nova."}
{"type":"result","session_id":"local-test","exit_code":0,"text":"Hello from Nova.","tokens":{"input":10,"output":5}}
JSON
`, { mode: 0o700 });
  const env = { ...process.env, NOVA_HERMES_BIN: bin, HERMES_HOME: tmp };

  resetHermesProbe();
  assert.equal(hermesRunnable(env), true);

  const agent = createHermesAgent({ exe: bin, home: tmp, cwd: tmp, log: () => {} });
  const events = [];
  for await (const e of agent.prompt('Say hello')) events.push(e);
  assert.deepEqual(events.filter((e) => e.type === 'text_delta').map((e) => e.text), ['Hello ', 'from Nova.']);
  assert.equal(events.filter((e) => e.type === 'tool_call_start').length, 1);
  assert.equal(events.filter((e) => e.type === 'tool_call_end').length, 1);
  assert.equal(events.at(-1).type, 'turn_end');
  assert.equal(events.at(-1).usage.outputTokens, 5);
  assert.equal(agent.provider, HERMES_PROVIDER);
  const msgs = agent.getMessages();
  assert.equal(msgs.at(-1).role, 'assistant');
  assert.equal(msgs.at(-1).content, 'Hello from Nova.');

  const one = await hermesOneShot({ system: 'Be brief.', text: 'Say hi', exe: bin, home: tmp });
  assert.equal(one, 'Hello from Nova.');

  const streamed = createHermesAgent({ exe: bin, home: tmp, cwd: tmp, log: () => {} });
  const seen = [];
  for await (const e of agentEvents(streamed.prompt('Again'))) seen.push(e.type);
  assert.ok(seen.includes('text_delta') && seen.includes('turn_end'), 'works through the request loop adapter');

  // Unconfigured Hermes (exit_code:1 in stream-json result + plain-text setup banner) throws instead of returning empty turn_end.
  const failBin = path.join(tmp, 'fail-hermes');
  fs.writeFileSync(failBin, `#!/bin/sh
echo "It looks like Hermes isn't configured yet — run hermes setup."
echo '{"type":"result","exit_code":1,"error":"credentials or agent init failed"}'
`, { mode: 0o700 });
  const broken = createHermesAgent({ exe: failBin, home: tmp, cwd: tmp, log: () => {} });
  await assert.rejects(async () => {
    for await (const _ of broken.prompt('Hi')) {}
  }, /Hermes|configured|credentials/i);

  // hermesHome falls back to ~/.hermes when ~/Nova/.hermes has no config/auth files.
  const fakeRoot = path.join(tmp, 'root');
  fs.mkdirSync(path.join(fakeRoot, 'Nova', '.hermes', 'skills'), { recursive: true });
  fs.mkdirSync(path.join(fakeRoot, '.hermes'), { recursive: true });
  fs.writeFileSync(path.join(fakeRoot, '.hermes', 'config.yaml'), 'model:\n  default: nvidia/llama-3.3-nemotron-super-49b-v1.5\n  provider: openrouter\n');
  assert.equal(hermesHome({ HOME: fakeRoot }), path.join(fakeRoot, '.hermes'));
  const hInfo = hermesInfo({ env: { ...env, HOME: fakeRoot }, home: path.join(fakeRoot, '.hermes') });
  assert.equal(hInfo.model, 'nvidia/llama-3.3-nemotron-super-49b-v1.5');
  assert.equal(hInfo.provider, 'openrouter');
  assert.equal(hInfo.source, 'env');
  fs.writeFileSync(path.join(fakeRoot, 'Nova', '.hermes', 'auth.json'), '{}');
  assert.equal(hermesHome({ HOME: fakeRoot }), path.join(fakeRoot, 'Nova', '.hermes'));

  await fsp.rm(tmp, { recursive: true, force: true });
}
console.log('hermes: ok');

// The menu and panel see Hermes as a model (getModel() doesn't know it), so the status isn't "Not signed in".
{
  const { brainModel, HERMES_MODEL_INFO } = await import('../hermes.mjs');
  assert.equal(brainModel(HERMES_PROVIDER, HERMES_MODEL, () => undefined), HERMES_MODEL_INFO);
  assert.equal(brainModel('anthropic', 'x', (id) => ({ id })).id, 'x');
  assert.equal(brainModel('anthropic', HERMES_MODEL, () => null), null);
}
