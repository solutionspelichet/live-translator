import assert from 'node:assert/strict';
import test from 'node:test';

import LiveRouter, { clearScript, RouteGate } from '../src/utils/liveRouter.js';
import { DOUBAO_LIVE, GEMINI_LIVE, OPENAI_LIVE } from '../src/services/liveProfiles.js';
import { bench, E, T } from './helpers/routingHarness.js';

test('LiveRouter: the microphone goes to one session; evidence of the other language switches it and gives the sentence back', () => {
  const r = new LiveRouter();
  let now = 0;
  for (let i = 0; i < 10; i++) assert.equal(r.push(`a${i}`, 0.3, (now += 100)), 0);
  for (let i = 0; i < 6; i++) r.push(`s${i}`, 0, (now += 100)); // a pause
  r.evidence(0, 800); // (the evidence for the first person came 0.8 s after he began)
  for (let i = 0; i < 8; i++) r.push(`b${i}`, 0.3, (now += 100)); // the other person
  assert.equal(r.evidence(0, now), null, 'the language of the current session: nothing changes');
  const change = r.evidence(1, now);
  assert.equal(change.to, 1);
  assert.deepEqual(change.replay.filter((p) => p.startsWith('b')).length, 8, 'the whole sentence is sent again');
  assert.ok(!change.replay.some((p) => p.startsWith('a')), 'not what the first person said');
  assert.equal(change.legitUntil, 1000, 'the session we leave rightly heard the first person until there');
  assert.equal(r.push('b8', 0.3, (now += 100)), 1);
  assert.equal(r.evidence(0, now + 100), null, 'right after a switch, late news about the previous speech is ignored');
});

test('LiveRouter: a hint that can be wrong needs to come twice; a session that is not listening tells nothing', () => {
  const r = new LiveRouter();
  r.push('x', 0.3, 1000);
  assert.equal(r.evidence(1, 1100, { sure: false }), null);
  assert.equal(r.evidence(0, 1150, { sure: false }), null); // contradicted: the count starts again
  assert.equal(r.evidence(1, 1200, { sure: false }), null);
  assert.equal(r.evidence(1, 1300, { sure: false }).to, 1);
  assert.equal(r.evidence(0, 5000, { from: 0 }), null, 'session 0 is not listening any more');
});

test('LiveRouter: somebody cuts in without a pause after a long speech — only the last moments are sent again', () => {
  const r = new LiveRouter();
  let now = 0;
  for (let i = 0; i < 120; i++) r.push(`p${i}`, 0.3, (now += 100));
  const change = r.evidence(1, now);
  assert.ok(change.replayMs <= 1600 && change.replayMs >= 1400);
});

test('RouteGate: the session we leave finishes the translation it owes, then is silent until the microphone comes back', () => {
  const g = new RouteGate({ routed: true });
  assert.deepEqual(g.audio('t1', 1000), ['t1']);
  // the other person starts; the previous translation is still flowing
  g.unroute(1200, { legitUntil: 900 });
  assert.deepEqual(g.audio('t2', 1300), ['t2'], 'the end of the translation is played');
  assert.deepEqual(g.audio('t3', 1500), ['t3']);
  assert.deepEqual(g.audio('echo', 2600), [], 'after a pause what comes is the repetition of the new speaker');
  assert.equal(g.playing, false);
  g.route(4000);
  assert.deepEqual(g.audio('t4', 4100), ['t4']);
});

test('RouteGate: a translation not started yet is still owed (a service that waits for the end of the sentence); nothing owed → silent at once', () => {
  const owed = new RouteGate({ routed: true, pauseMs: 1500 });
  owed.unroute(5000, { legitUntil: 4200 }); // spoke until 4.2 s, no voice came yet
  assert.equal(owed.playing, true);
  assert.deepEqual(owed.audio('late', 7500), ['late']);
  assert.deepEqual(owed.audio('late2', 7800), ['late2']);
  assert.deepEqual(owed.audio('echo', 9500), []);
  const nothing = new RouteGate({ routed: true });
  nothing.audio('t', 1000);
  nothing.unroute(4000, { legitUntil: 500 }); // its translation came and ended long ago
  assert.deepEqual(nothing.audio('echo', 4100), []);
});

test('clearScript', () => {
  assert.equal(clearScript('我们明天见'), 'cjk');
  assert.equal(clearScript('我设置了 Samsung 的 Email'), 'cjk');
  assert.equal(clearScript('we will see'), 'latin');
  assert.equal(clearScript('ok'), null);
});

// ───────────── the real engine, fake services ─────────────

const dialogue = [['A', 3000], [null, 800], ['B', 3000], [null, 800], ['A', 2400], [null, 700], ['B', 2400]];
const bargeIn = [['A', 3000], [null, 500], ['B', 3000], [null, 500], ['A', 3000]]; // answers before the translated voice has ended

test('Gemini fr↔en, routed: each person is translated once, nothing is said twice — also when one answers over the translation', async (t) => {
  const b = bench(t, { profile: GEMINI_LIVE, languages: { A: 'fr', B: 'en' }, announce: true, echoes: false, textLag: 600, outLag: 1200 });
  await b.run(bargeIn);
  assert.ok(b.notes().some((n) => /aiguillage en amont/.test(n)));
  assert.equal(b.count('A', E) + b.count('B', E), 0, 'no repetition');
  assert.ok(b.count('B', T) >= b.units(6000) - 3, `A is translated for B (${b.count('B', T)})`);
  assert.ok(b.count('A', T) >= b.units(3000) - 1, `B is translated for A, the start of the answer included (${b.count('A', T)})`);
});

test('OpenAI fr↔zh, routed (a service that hands the target language back): at most the first moment of an answer is repeated', async (t) => {
  const b = bench(t, { profile: OPENAI_LIVE, languages: { A: 'fr', B: 'zh' }, echoes: true, textLag: 500, outLag: 1000, rate: 24000 });
  await b.run(dialogue);
  const echo = b.count('A', E) + b.count('B', E);
  assert.ok(echo <= 3 * 3, `repetition limited to the moment before each switch (${echo} pieces for 3 changes of speaker)`);
  assert.ok(b.count('B', T) >= b.units(5400) - 3, `A → B (${b.count('B', T)})`);
  assert.ok(b.count('A', T) >= b.units(5400) - 3, `B → A (${b.count('A', T)})`);
});

test('OpenAI fr↔en, routed, no detector: the function words of the transcript switch the route', async (t) => {
  const b = bench(t, { profile: OPENAI_LIVE, languages: { A: 'fr', B: 'en' }, echoes: true, textLag: 500, outLag: 1000, rate: 24000 });
  await b.run(dialogue);
  assert.ok(b.notes().filter((n) => /le micro passe/.test(n)).length >= 3, 'the route followed the three changes of speaker');
  assert.ok(b.count('B', T) >= b.units(5400) - 4, `A → B (${b.count('B', T)})`);
  assert.ok(b.count('A', T) >= b.units(5400) - 4, `B → A (${b.count('A', T)})`);
});

test('Doubao en↔zh with the detector, routed: Chinese answered over the Chinese translation is not read back in Chinese', async (t) => {
  const b = bench(t, { profile: DOUBAO_LIVE, languages: { A: 'en', B: 'zh' }, echoes: true, faithful: (s) => s.from === 'B', sentenceMode: true, textLag: 600, spotter: { code: 'en', lag: 400 } });
  await b.run(bargeIn);
  assert.equal(b.count('B', E), 0, 'no Chinese read back in Chinese');
  assert.ok(b.count('B', T) >= b.units(6000) - 3, `the English is translated into Chinese, the sentence still owed at the switch included (${b.count('B', T)})`);
  assert.ok(b.count('A', T) >= b.units(3000) - 1, `the Chinese is translated into English (${b.count('A', T)})`);
});

test('Doubao without the detector: the previous way (both sessions listen, filter on the texts)', async (t) => {
  const b = bench(t, { profile: DOUBAO_LIVE, languages: { A: 'en', B: 'zh' }, echoes: true, faithful: (s) => s.from === 'B', sentenceMode: true });
  await b.run([['A', 1500]]);
  assert.ok(b.notes().some((n) => /les deux sens écoutent/.test(n)));
});

// The reviewer's case: the transcript comes 1.5 s late and the other person answers before the translated voice has ended.
const late = { profile: OPENAI_LIVE, languages: { A: 'fr', B: 'en' }, echoes: true, textLag: 1500, outLag: 1000, rate: 24000 };

test('late transcript, the previous way (both sessions listen): repetitions are heard — what the routing is for', async (t) => {
  const b = bench(t, { ...late, routing: false });
  await b.run(bargeIn);
  t.diagnostic(`previous way: ${b.count('A', E) + b.count('B', E)} pieces repeated, ${b.count('A', T) + b.count('B', T)} translated`);
  assert.ok(b.count('A', E) + b.count('B', E) > 0);
});

test('late transcript, routed: the same conversation', async (t) => {
  const b = bench(t, late);
  await b.run(bargeIn);
  t.diagnostic(`routed: ${b.count('A', E) + b.count('B', E)} pieces repeated, ${b.count('A', T) + b.count('B', T)} translated`);
  assert.ok(b.count('A', E) + b.count('B', E) <= 4, 'a late transcript delays the switch: a short repetition at most');
  assert.ok(b.count('B', T) >= b.units(6000) - 4 && b.count('A', T) >= b.units(3000) - 2, 'both people are translated');
});
