import assert from 'node:assert/strict';
import test from 'node:test';

import { GEMINI_LIVE } from '../src/services/liveProfiles.js';
import { redact } from '../src/utils/redact.js';
import { bench } from './helpers/routingHarness.js';

test('journal: keys are masked whatever message carries them, ordinary text is kept', () => {
  assert.equal(redact('GET wss://x/y?key=AIzaSyA1234567890abcdefghijklmnop&alt=1'), 'GET wss://x/y?key=…&alt=1');
  assert.equal(redact('refus : sk-proj-abcdefghijklmnop12345 invalide'), 'refus : sk-…-abcdefghijklmnop12345 invalide'.replace('sk-…-abcdefghijklmnop12345', 'sk-…'));
  assert.equal(redact('Authorization: Bearer abcdefghijklmnop1234'), 'Authorization: Bearer …');
  assert.equal(redact('jeton 0123456789abcdef0123456789abcdef0123 reçu'), 'jeton … reçu');
  const plain = 'passage A→B lu [texte dès 11:26:37.120] : « bonjour, comment allez-vous aujourd\'hui ? » → « hello, how are you today? »';
  assert.equal(redact(plain), plain);
});

test('health: a session that reconnects is told to the screen, and cleared when it is back', async (t) => {
  const b = bench(t, { profile: GEMINI_LIVE, languages: { A: 'fr', B: 'en' }, announce: true, echoes: false });
  await b.run([['A', 500]]);
  b.sessions[0].opts.onStatus('reconnecting (1006)');
  b.sessions[0].opts.onStatus('open');
  const health = b.events.filter((e) => e.type === 'health').map((e) => e.text);
  assert.deepEqual(health, ['Reconnexion au service…', null]);
});
