import assert from 'node:assert/strict';
import test from 'node:test';

import LiveGate from '../src/utils/live.js';

// The two gates of an English ↔ Chinese hands-free turn with Doubao, wired like LiveTranslationEngine does:
// A→B = English → Chinese (not the faithful session), B→A = Chinese → English (the faithful one, anchor « zh »).
function pair() {
  const toZh = new LiveGate({ scriptRule: true, foreignRule: { code: 'en', toUser: false }, faithful: false, peerNeedsOutput: true, sourceBase: 'en', targetBase: 'zh' });
  const toEn = new LiveGate({ scriptRule: true, foreignRule: { code: 'en', toUser: true }, faithful: true, sourceBase: 'zh', targetBase: 'en' });
  const other = (g) => (g === toZh ? toEn : toZh);
  const heard = (g, text, at) => {
    other(g).hearSibling(text, at);
    if (g.faithful !== false) other(g).hear(text, at);
    g.text('in', text, at);
  };
  const said = (g, text, at) => {
    if (g.faithful !== false && text.trim()) other(g).confirmPeer();
    g.text('out', text, at);
    g.audio([1], at + 50);
  };
  const detector = (code, at, strong = false) => [toZh, toEn].forEach((g) => g.spoken(code, at, 'en', strong));
  const endBurst = () => [toZh, toEn].forEach((g) => (g.flush(), g.reset()));
  return { toZh, toEn, heard, said, detector, endBurst };
}

// English speech: both sessions write English; the English→Chinese one translates, the other hands the English back.
function english(p, t) {
  p.detector('en', t);
  p.heard(p.toZh, "That he's not doing the things twice.", t + 100);
  p.heard(p.toEn, "That he's not doing the things twice.", t + 100);
  p.said(p.toZh, '这样他就不会重复做同样的事情。', t + 400);
  p.said(p.toEn, "That he's not doing the things twice.", t + 500);
  p.toZh.audio([1], t + 600); // its voice goes on: the decision that waited for the faithful session is taken
}

test('journal 11:26:37 — Chinese answered right after English (new burst): the Chinese is not read back, its English translation plays', () => {
  const p = pair();
  english(p, 1000);
  assert.equal(p.toZh.mode, 'play');
  assert.equal(p.toEn.mode, 'mute');
  p.endBurst();
  // 3.8 s later the other person speaks Chinese; the detector's « English » is still fresh (7 s) and says nothing new
  const t = 4800;
  p.heard(p.toZh, '因为我现在', t);
  p.heard(p.toEn, '因为我现在', t);
  p.heard(p.toZh, '其实还有一些信息，', t + 200);
  p.heard(p.toEn, '其实还有一些信息，', t + 200);
  p.said(p.toZh, '因为我现在其实还有一些信息，', t + 300);
  p.said(p.toEn, 'Because I actually still have some information now,', t + 350);
  assert.equal(p.toZh.mode, 'mute', 'the Chinese echo is silenced');
  assert.equal(p.toEn.mode, 'play', 'the English translation of the Chinese plays');
});

test('barge-in: the other person starts in Chinese while the Chinese translation still plays (same burst): the directions swap within a second', () => {
  const p = pair();
  english(p, 1000);
  // no pause: the English→Chinese session is still saying its translation when Chinese speech arrives
  p.said(p.toZh, '他已经有了很多经验，', 1800);
  const t = 2200;
  p.heard(p.toZh, '好的，我明白', t);
  p.heard(p.toEn, '好的，我明白', t);
  p.heard(p.toZh, '你的意思了，', t + 300);
  p.heard(p.toEn, '你的意思了，', t + 300);
  p.said(p.toZh, '好的，我明白你的意思了，', t + 500);
  p.said(p.toEn, 'OK, I understand what you mean,', t + 600);
  p.said(p.toEn, ' and I think we can do it.', t + 900);
  assert.equal(p.toZh.mode, 'mute', 'the echo of the Chinese is cut although the burst began as a translation');
  assert.equal(p.toEn.mode, 'play', 'the translation into English starts although the burst began as a repetition');
  const flips = p.toZh.trace.filter((x) => x.mode === 'mute');
  assert.ok(flips.length && flips[0].at <= t + 600, 'cut within about half a second of the Chinese text');
});

test('back to English after Chinese: the detector hears English again and the directions swap back', () => {
  const p = pair();
  english(p, 1000);
  p.endBurst();
  p.heard(p.toZh, '因为我现在其实还有一些信息，', 4800);
  p.heard(p.toEn, '因为我现在其实还有一些信息，', 4800);
  p.said(p.toZh, '因为我现在其实还有一些信息，', 5000);
  p.said(p.toEn, 'Because I actually still have some information now,', 5100);
  p.endBurst();
  english(p, 7000);
  assert.equal(p.toZh.mode, 'play', 'English again: the Chinese translation plays');
  assert.equal(p.toEn.mode, 'mute', 'the English is not read back');
});

test('a short « 嗯 » or « 好 » of the listener does not cut the translation he is listening to', () => {
  const p = pair();
  english(p, 1000);
  p.heard(p.toZh, '嗯。', 1900);
  p.heard(p.toEn, '嗯。', 1900);
  p.said(p.toZh, '所以我们需要一个新的计划。', 2100);
  assert.equal(p.toZh.mode, 'play');
});
