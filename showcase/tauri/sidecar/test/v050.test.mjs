import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { createTools, typedAddress } from '../tools.mjs';
import { addFact, clearFacts, listFacts, parseDue, pickFacts, searchMemory, updateFact } from '../store.mjs';
import { ASK, BLOCK, SAFE, checkMcpServer, checkRead } from '../safety.mjs';
import { createLive } from '../live.mjs';
import { SILENT_TOOLS, createLiveBrain, liveDeclarations } from '../livebrain.mjs';
import { HEADLESS_LOOP_MESSAGE, guardTools } from '../loopguard.mjs';

const tmp = fs.mkdtempSync(path.join(os.homedir(), '.nova-v050-test-'));
try {
  // 1. Surgical coding tools: edit_file, find_files, read_file line ranges, remember_fact, update_fact, search_memory
  const proj = path.join(tmp, 'repo');
  fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
  fs.mkdirSync(path.join(proj, 'node_modules', 'pkg'), { recursive: true });
  fs.mkdirSync(path.join(proj, '.git'), { recursive: true });
  const sample = path.join(proj, 'src', 'app.js');
  fs.writeFileSync(sample, 'const a = 1;\nconst b = 2;\nconst c = 3;\nconsole.log(a + b + c);\n');
  fs.writeFileSync(path.join(proj, 'node_modules', 'pkg', 'index.js'), 'ignored\n');
  fs.writeFileSync(path.join(proj, '.git', 'HEAD'), 'ref: refs/heads/main\n');

  const { tools } = createTools({
    allowActions: () => true,
    ask: async () => 'Allow',
    onTool: () => {},
    workDir: proj,
  });
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));

  // read_file line ranges & line numbers (while raw default stays untouched)
  const rawRead = await byName.read_file.execute({ path: sample });
  assert.equal(rawRead, 'const a = 1;\nconst b = 2;\nconst c = 3;\nconsole.log(a + b + c);\n');
  const sliced = await byName.read_file.execute({ path: sample, start_line: 2, end_line: 3, line_numbers: true });
  assert.match(sliced, /2:\s*const b = 2;/);
  assert.match(sliced, /3:\s*const c = 3;/);
  assert.doesNotMatch(sliced, /const a = 1;/);

  // edit_file single replacement + multi-edit + not-found error
  const ed1 = await byName.edit_file.execute({ path: sample, old_string: 'const b = 2;', new_string: 'const b = 20;' });
  assert.match(ed1, /Edited/);
  assert.ok(fs.readFileSync(sample, 'utf8').includes('const b = 20;'));
  const ed2 = await byName.edit_file.execute({
    path: sample,
    edits: [
      { old_string: 'const a = 1;', new_string: 'const a = 10;' },
      { old_string: 'const c = 3;', new_string: 'const c = 30;' },
    ],
  });
  assert.match(ed2, /Edited/);
  assert.equal(fs.readFileSync(sample, 'utf8'), 'const a = 10;\nconst b = 20;\nconst c = 30;\nconsole.log(a + b + c);\n');
  await assert.rejects(() => byName.edit_file.execute({ path: sample, old_string: 'not_here_xyz', new_string: 'nope' }), /not found/i);

  // find_files skips node_modules and .git
  const found = await byName.find_files.execute({ dir: proj, pattern: '*.js' });
  assert.match(found, /src[\\/]app\.js/);
  assert.doesNotMatch(found, /node_modules/);
  assert.doesNotMatch(found, /\.git/);

  // typedAddress supports Linux ctrl+l / ctrl+t as well as cmd+l / cmd+t
  assert.equal(typedAddress('Google Chrome', [{ do: 'key', key: 'ctrl+l' }, { do: 'type', text: 'github.com' }, { do: 'key', key: 'return' }]), 'github.com');
  assert.equal(typedAddress('Firefox', [{ do: 'key', key: 'ctrl+t' }, { do: 'type', text: 'https://example.com' }, { do: 'key', key: 'enter' }]), 'https://example.com');

  // 2. Enhanced memory, pinned protection, numeric distinction, search_memory & natural parseDue
  await clearFacts();
  const f1 = await addFact('User builds Go and AI systems in TypeScript', { category: 'work', pinned: true });
  const f2 = await addFact('User runs Python 3.11 on production servers');
  const f3 = await addFact('User runs Python 3.12 on production servers');
  assert.notEqual(f2.id, f3.id, 'different version numbers are distinct facts');
  const upd = await updateFact(f2.id, { text: 'User runs Python 3.11 in staging', pinned: false });
  assert.equal(upd.text, 'User runs Python 3.11 in staging');
  const pickedGo = pickFacts('help me write Go AI code', 2);
  assert.ok(pickedGo.some((f) => f.id === f1.id), '2-char tokens like Go/AI + pinned priority match');
  const memHits = searchMemory('Python 3.12');
  assert.ok(memHits.facts.some((f) => f.id === f3.id), 'searchMemory finds matching facts');

  const toolRemember = await byName.remember_fact.execute({ text: 'Prefers Vitest for unit tests', category: 'coding', pinned: true });
  assert.match(toolRemember, /Saved|Remembered/i);
  const toolSearch = await byName.search_memory.execute({ query: 'Vitest' });
  assert.match(toolSearch, /Vitest/);
  assert.ok(listFacts().some((f) => f.text.includes('Vitest') && f.pinned));

  const now = new Date(2026, 11, 4, 14, 0, 0).getTime(); // Fri Dec 4 2026 14:00 local
  assert.equal(parseDue('10m', now), now + 10 * 60_000);
  assert.equal(parseDue('2h', now), now + 2 * 3600_000);
  assert.equal(parseDue('tomorrow 9am', now), new Date(2026, 11, 5, 9, 0, 0).getTime());
  assert.equal(parseDue('tonight', now), new Date(2026, 11, 4, 20, 0, 0).getTime());
  assert.equal(parseDue('next monday 10:30', now), new Date(2026, 11, 7, 10, 30, 0).getTime());

  // 3. Safety updates: .env.example allowed, node/python MCP scripts allowed as ASK, inline code still BLOCK
  const home = os.homedir();
  assert.equal(checkRead(path.join(home, 'proj', '.env.example'), home).level, SAFE);
  assert.equal(checkRead(path.join(home, 'proj', '.env'), home).level, BLOCK);
  assert.equal(checkMcpServer({ name: 'localjs', command: 'node', args: ['server.js'] }).level, ASK);
  assert.equal(checkMcpServer({ name: 'localpy', command: 'python3', args: ['-m', 'mcp_server'] }).level, ASK);
  assert.equal(checkMcpServer({ name: 'inlinejs', command: 'node', args: ['-e', 'console.log(1)'] }).level, BLOCK);
  assert.equal(checkMcpServer({ name: 'inlinepy', command: 'python3', args: ['-c', 'print(1)'] }).level, BLOCK);

  // 4. Headless loop guard uses coding-appropriate guidance (never asks headless agent to take_screenshot)
  const flaky = { name: 'run_command', execute: async () => 'Error: module not found' };
  const [guarded] = guardTools([flaky], { headless: true });
  for (let i = 0; i < 5; i++) await guarded.execute({ command: 'npm test' });
  await assert.rejects(() => guarded.execute({ command: 'npm test' }), (err) => {
    assert.ok(String(err.message).includes(HEADLESS_LOOP_MESSAGE));
    assert.ok(!String(err.message).includes('take_screenshot'));
    return true;
  });

  // 5. Gemini Live silent tools & caption deduplication (prevents double responses)
  assert.ok(SILENT_TOOLS.has('animate_nova'));
  assert.ok(SILENT_TOOLS.has('plan_steps'));
  const animTool = { name: 'animate_nova', description: 'Animate Nova.', parameters: z.object({}), execute: async () => 'done' };
  const decls = liveDeclarations([animTool]);
  assert.equal(decls[0].functionDeclarations[0].behavior, 'NON_BLOCKING');

  const sentResponses = [];
  let callbacks;
  const fakeConnect = async (params) => {
    callbacks = params.callbacks;
    return {
      sendRealtimeInput: () => {},
      sendClientContent: () => {},
      sendToolResponse: (r) => sentResponses.push(r),
      close: () => {},
    };
  };
  const liveEv = [];
  const liveBrain = createLiveBrain({ emit: (e) => liveEv.push(e), key: 'k', tools: [animTool], system: () => 'sys', connect: fakeConnect });
  await liveBrain.start();
  callbacks.onmessage({ setupComplete: {} });
  callbacks.onmessage({ toolCall: { functionCalls: [{ id: 'c1', name: 'animate_nova', args: {} }] } });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sentResponses[0]?.functionResponses?.[0]?.scheduling, 'SILENT');
  liveBrain.stop();

  // Caption dedup: cumulative/revised output transcriptions don't double the text
  const capEv = [];
  let capCb;
  const live = createLive({
    emit: (e) => capEv.push(e),
    key: 'k',
    connect: async (p) => { capCb = p.callbacks; return { sendRealtimeInput: () => {}, sendClientContent: () => {}, sendToolResponse: () => {}, close: () => {} }; },
  });
  await live.start();
  capCb.onmessage({ setupComplete: {} });
  capCb.onmessage({ serverContent: { outputTranscription: { text: 'Hello ' } } });
  capCb.onmessage({ serverContent: { outputTranscription: { text: 'Hello world!' } } });
  capCb.onmessage({ serverContent: { turnComplete: true } });
  const finalCap = capEv.filter((e) => e.type === 'caption' && e.who === 'nova').at(-1)?.text;
  assert.equal(finalCap, 'Hello world!');
  live.stop();

  console.log('v0.5.0 regression tests: passed');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
