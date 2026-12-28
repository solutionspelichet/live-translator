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

test('welcome screen: each service asks for the keys it cannot work without, and says what is missing', async () => {
  const { ONBOARDING_SERVICES, onboardingBlocker, pairProblem } = await import('../src/utils/onboarding.js');
  const { requiredFields } = await import('../src/config/env.js').catch(() => ({}));
  for (const s of ONBOARDING_SERVICES) {
    if (requiredFields) assert.deepEqual(s.keys.map((k) => k.name).sort(), requiredFields(s.id, { doubaoPreset: s.settings?.doubaoVoiceKind === 'preset' }).sort(), s.id);
    assert.ok(s.keys.filter((k) => !k.plain).every((k) => /^https:\/\//.test(k.url)), s.id);
  }
  const fr_en = { A: 'fr', B: 'en' };
  assert.equal(onboardingBlocker('gemini', fr_en, {}).field, 'EXPO_PUBLIC_GEMINI_API_KEY');
  assert.equal(onboardingBlocker('gemini', fr_en, { EXPO_PUBLIC_GEMINI_API_KEY: '  ' }).field, 'EXPO_PUBLIC_GEMINI_API_KEY');
  assert.equal(onboardingBlocker('gemini', fr_en, { EXPO_PUBLIC_GEMINI_API_KEY: 'k' }), null);
  assert.equal(pairProblem('doubao', { A: 'fr', B: 'de' }).key, "Doubao exige que l'une des deux langues soit le chinois ou l'anglais");
  assert.equal(pairProblem('doubao', { A: 'en', B: 'zh' }), null);
  assert.equal(pairProblem('gemini', { A: 'fr', B: 'fr' }).key, 'Choisissez deux langues différentes.');
});
