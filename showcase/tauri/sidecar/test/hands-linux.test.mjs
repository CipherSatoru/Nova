// Linux computer-use helper (hands-linux.mjs) and Hermes-to-Nova tool bridge (hermes-bridge.mjs) tests.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { appMatches, isRiskyLabel, parseKeyCombo, runSelfTest, textFold } from '../hands-linux.mjs';
import { createHermesBridge, extractNovaCalls, NovaCallStreamFilter } from '../hermes-bridge.mjs';
import { createHermesAgent } from '../hermes.mjs';

const handsPath = fileURLToPath(new URL('../hands-linux.mjs', import.meta.url));

assert.equal(runSelfTest(), true);
assert.equal(textFold('  Nova   Companion '), 'nova companion');
assert.deepEqual(parseKeyCombo('cmd+l'), { mods: ['ctrl'], key: 'l' });
assert.deepEqual(parseKeyCombo('ctrl+shift+return'), { mods: ['ctrl', 'shift'], key: 'Return' });
assert.equal(parseKeyCombo('bogus+keyname'), null);
assert.equal(isRiskyLabel('Delete Everything'), true);
assert.equal(isRiskyLabel('Open Folder'), false);
assert.equal(appMatches('Firefox Web Browser', 'firefox', 'browser'), true);
assert.equal(appMatches('Alacritty', 'alacritty', 'terminal'), true);

// CLI refuses unconfirmed risky click_text steps before touching any desktop display.
{
  const out = JSON.parse(execFileSync(process.execPath, [
    handsPath,
    'act',
    JSON.stringify({ steps: [{ do: 'click_text', text: 'Delete Account' }] }),
  ], { encoding: 'utf8' }).trim());
  assert.equal(out.ok, false);
  assert.match(out.error, /refused unconfirmed click/i);
}

// NovaCallStreamFilter strips <nova-call> across arbitrary chunk splits and extracts tool payloads cleanly.
{
  const f = new NovaCallStreamFilter();
  let visible = '';
  for (const part of ['Sure, set', 'ting that! <nova-', 'call name="remember_commitment">{"text":"Tea","due":"in 5m","kind":"reminder"}</nova-', 'call> Done!']) {
    visible += f.push(part);
  }
  visible += f.flush();
  assert.equal(visible, 'Sure, setting that!  Done!');
  assert.deepEqual(f.takeCalls(), [{ name: 'remember_commitment', args: { text: 'Tea', due: 'in 5m', kind: 'reminder' } }]);
  assert.equal(extractNovaCalls('Hi <nova-call name="show_list">{}</nova-call>').calls[0].name, 'show_list');
}

// Full Hermes bridge E2E: both `nova-tool` CLI (via HTTP loopback) and inline `<nova-call>` execute Nova's real tools!
if (process.platform !== 'win32') {
  const saved = [];
  const animated = [];
  const tools = [
    {
      name: 'remember_commitment',
      parameters: z.object({ text: z.string(), due: z.string().optional(), kind: z.string().optional() }),
      execute: async (args) => { saved.push(args); return `Saved reminder: ${args.text} (${args.due || 'soon'}).`; },
    },
    {
      name: 'animate_nova',
      parameters: z.object({ action: z.string().optional(), look: z.string().optional() }),
      execute: async (args) => { animated.push(args); return `Animated ${args.action || args.look}.`; },
    },
  ];
  const bridge = createHermesBridge({ getTools: () => tools });
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'nova-bridge-test-'));
  try {
    // 1. CLI mode (`nova-tool` invoked inside Hermes child process)
    const cliHermes = path.join(tmp, 'cli-hermes');
    fs.writeFileSync(cliHermes, `#!/bin/sh
OUT=$(nova-tool remember_commitment '{"text":"Buy oat milk","due":"in 15m","kind":"reminder"}')
echo '{"type":"system","subtype":"init","model":"test","session_id":"s1"}'
echo "{\\"type\\":\\"text\\",\\"text\\":\\"All set! $OUT\\"}"
echo '{"type":"result","session_id":"s1","exit_code":0,"text":"","tokens":{"input":12,"output":8}}'
`, { mode: 0o700 });
    const agent1 = createHermesAgent({ exe: cliHermes, home: tmp, cwd: tmp, allowActions: true, bridge });
    const evs1 = [];
    for await (const e of agent1.prompt('Remind me in 15m to buy oat milk')) evs1.push(e);
    assert.equal(saved.length, 1);
    assert.equal(saved[0].text, 'Buy oat milk');
    assert.ok(evs1.some((e) => e.type === 'tool_call_start' && e.name === 'remember_commitment'), 'streams live tool_call_start');
    assert.match(agent1.getMessages().at(-1).content, /Saved reminder: Buy oat milk/);

    // 2. Safe mode (`allowActions: false`, inline `<nova-call>` stripped from text & executed in-process)
    const inlineHermes = path.join(tmp, 'inline-hermes');
    fs.writeFileSync(inlineHermes, `#!/bin/sh
cat <<'EOF'
{"type":"system","subtype":"init","model":"test","session_id":"s2"}
{"type":"text","text":"[wave] Right away! <nova-call name=\\"remember_commitment\\">{\\"text\\":\\"Stretch\\",\\"due\\":\\"in 30m\\",\\"kind\\":\\"reminder\\"}</nova-call><nova-call name=\\"animate_nova\\">{\\"action\\":\\"wave\\"}</nova-call>"}
{"type":"result","session_id":"s2","exit_code":0,"text":"","tokens":{"input":10,"output":6}}
EOF
`, { mode: 0o700 });
    const agent2 = createHermesAgent({ exe: inlineHermes, home: tmp, cwd: tmp, allowActions: false, bridge });
    const evs2 = [];
    for await (const e of agent2.prompt('Remind me to stretch and wave')) evs2.push(e);
    assert.equal(saved.length, 2);
    assert.equal(saved[1].text, 'Stretch');
    assert.equal(animated.length, 1);
    assert.equal(animated[0].action, 'wave');
    const spoken = evs2.filter((e) => e.type === 'text_delta').map((e) => e.text).join('');
    assert.ok(!spoken.includes('<nova-call'), 'inline <nova-call> never leaks into spoken or visible text');
  } finally {
    bridge.close();
    await fsp.rm(tmp, { recursive: true, force: true });
  }
}

console.log('hands-linux & hermes-bridge: ok');
