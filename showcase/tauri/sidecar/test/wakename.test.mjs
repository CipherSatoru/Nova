// The wake word's name is fixed at setup. Run: npm test
import assert from 'node:assert/strict';
import { cleanWakeName, wakeName } from '../wakename.mjs';

const fixed = { ok: false, why: "The name is fixed at setup: Nova. It can't be changed here." };
for (const bad of ['Friday', '  friday ', 'Hey Friday', 'Zoë', 'Chloë', 'Bob', 'Mr Friday', 'R2D2',
  'Fri-day', 'okay', 'Alexa', 'x'.repeat(21)]) {
  assert.deepEqual(cleanWakeName(bad), fixed, `${bad} is refused`);
}
assert.deepEqual(cleanWakeName(''), { ok: true, name: '' }, 'empty: keep Nova');
assert.deepEqual(cleanWakeName('Nova'), { ok: true, name: '' }, 'the fixed name');
assert.deepEqual(cleanWakeName('hey nova'), { ok: true, name: '' });
assert.equal(wakeName({}), 'Nova');
assert.equal(wakeName({ wakeName: 'Friday' }), 'Nova', 'an old saved name is ignored');
console.log('wake name tests: passed');
