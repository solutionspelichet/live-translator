import assert from 'node:assert/strict';
import test from 'node:test';

import LiveGate from '../src/utils/live.js';

// Gemini / OpenAI: ONE transcript of the speech, shared by both directions (faithful: null), wired like the engine.
function shared({ a, b, announce }) {
  const scripts = { fr: 'latin', en: 'latin', zh: 'cjk' };
  const scriptRule = scripts[a] !== scripts[b];
  const latin = [a, b].find((c) => scripts[c] === 'latin');
  const foreign = (to) => (scriptRule ? { code: latin, toUser: to === a } : null);
  const toB = new LiveGate({ scriptRule, foreignRule: foreign(b), sourceBase: a, targetBase: b });
  const toA = new LiveGate({ scriptRule, foreignRule: foreign(a), sourceBase: b, targetBase: a });
  const heard = (text, at, lang) => {
    if (announce && lang) [toB, toA].forEach((g) => g.spoken(lang, at));
    [toB, toA].forEach((g) => g.text('in', text, at));
  };
  const said = (g, text, at) => {
    g.text('out', text, at);
    g.audio([1], at + 50);
  };
  return { toB, toA, heard, said };
}

test('Gemini fr↔en: the English speaker starts while the English translation of the French still plays — the directions swap', () => {
  const p = shared({ a: 'fr', b: 'en', announce: true });
  p.heard('je pense que nous devrions commencer par les résultats du mois dernier', 1000, 'fr');
  p.said(p.toB, 'I think we should start with the results of last month', 1400);
  assert.equal(p.toB.mode, 'play');
  // barge-in, same burst: Gemini announces English; its French→English session sometimes says the English again
  p.heard('yes but we do not have', 3000, 'en');
  p.said(p.toB, ' yes but we do not have', 3300);
  p.said(p.toA, 'oui mais nous n\'avons pas', 3400);
  p.heard(' all the numbers yet for this quarter', 3700, 'en');
  p.said(p.toB, ' all the numbers yet for this quarter', 4000);
  p.said(p.toA, ' encore tous les chiffres pour ce trimestre', 4100);
  assert.equal(p.toB.mode, 'mute', 'the English is not said again');
  assert.equal(p.toA.mode, 'play', 'the French translation plays');
});

test('OpenAI fr↔zh (no language announced): Chinese answered over the Chinese translation — the last words decide', () => {
  const p = shared({ a: 'fr', b: 'zh' });
  p.heard('je pense que nous devrions commencer par les résultats du mois dernier', 1000);
  p.said(p.toB, '我认为我们应该从上个月的结果开始', 1400);
  assert.equal(p.toB.mode, 'play');
  p.heard('好的，但是我们还没有', 3000);
  p.said(p.toB, '好的，但是我们还没有', 3300);
  p.said(p.toA, "D'accord, mais nous n'avons pas encore", 3400);
  p.heard('这个季度的所有数字', 3700);
  p.said(p.toB, '这个季度的所有数字', 4000);
  p.said(p.toA, ' tous les chiffres de ce trimestre', 4100);
  assert.equal(p.toB.mode, 'mute', 'the Chinese is not read back');
  assert.equal(p.toA.mode, 'play', 'the French translation plays');
});

test('OpenAI fr↔en (no language announced): English answered right after French — the last words decide, not the last 6 s', () => {
  const p = shared({ a: 'fr', b: 'en' });
  p.heard('je pense que nous devrions commencer par les résultats du mois dernier parce que ils sont très bons', 1000);
  p.said(p.toB, 'I think we should start with the results of last month because they are very good', 1400);
  assert.equal(p.toB.mode, 'play');
  p.heard(' yes but we do not have all the numbers yet and that is what they would want', 3000);
  p.said(p.toB, ' yes but we do not have all the numbers yet', 3300);
  p.said(p.toA, "oui mais nous n'avons pas encore tous les chiffres", 3400);
  p.said(p.toB, ' and that is what they would want', 4000);
  p.said(p.toA, ' et c\'est ce que ils voudraient avoir avec nous', 4100);
  assert.equal(p.toB.mode, 'mute', 'the English is not said again');
  assert.equal(p.toA.mode, 'play', 'the French translation plays');
});

test('OpenAI fr↔en: a PARAPHRASED echo right after French — the language of the last words said decides', () => {
  const p = shared({ a: 'fr', b: 'en' });
  p.heard('je pense que nous devrions commencer par les résultats du mois dernier parce que ils sont très bons', 1000);
  p.said(p.toB, 'I think we should start with the results of last month because they are very good', 1400);
  assert.equal(p.toB.mode, 'play');
  p.heard(' yes but we do not have all the numbers yet and that is what they would want from us', 3000);
  p.said(p.toB, " yeah, however every figure isn't available so far", 3300);
  p.said(p.toA, "oui mais nous n'avons pas encore tous les chiffres", 3400);
  p.said(p.toB, ', which is something our partners are going to ask for', 4000);
  p.said(p.toA, ' et c\'est ce que ils voudraient avoir avec nous', 4100);
  p.heard(' so we will have to wait for them', 4600);
  p.said(p.toB, ' so that means we are going to wait for them', 4900);
  assert.equal(p.toA.mode, 'play', 'the French translation plays');
  assert.equal(p.toB.mode, 'mute', 'the English paraphrase of English speech is silenced');
});
