import assert from 'node:assert/strict';
import { register } from 'node:module';
import test from 'node:test';

// DeepgramSession imports '../../config/env' (extension-less, React Native secure storage behind it): resolve extension-less
// relative imports to .js and replace the env module with a stub, so the real class runs under `node --test`.
const hooks = `
export async function resolve(specifier, context, next) {
  if (/config\\/env(\\.js)?$/.test(specifier)) {
    return { url: 'data:text/javascript,export const env = { deepgramWsUrl: "wss://deepgram.test/v1/listen", deepgramKey: "key" };', shortCircuit: true };
  }
  if (specifier.startsWith('.') && !/\\.[cm]?js$/.test(specifier) && context.parentURL?.startsWith('file:')) {
    try {
      return await next(specifier + '.js', context);
    } catch {}
  }
  return next(specifier, context);
}`;
register(`data:text/javascript,${encodeURIComponent(hooks)}`, import.meta.url);
const { default: DeepgramSession } = await import('../src/services/stt/DeepgramSession.js');

/** Fake WebSocket: every socket is recorded; the test opens / fails / closes it by hand. */
class FakeSocket {
  static all = [];
  constructor(url, protocols) {
    this.url = url;
    this.protocols = protocols;
    this.sent = [];
    this.closed = false;
    FakeSocket.all.push(this);
  }
  send(data) {
    if (this.closed) throw new Error('closed');
    this.sent.push(data);
  }
  close() {
    this.closed = true;
  }
  open() {
    this.onopen?.();
  }
  fail(message = 'network down') {
    this.closed = true;
    this.onerror?.({ message });
    this.onclose?.({ code: 1006, reason: '' });
  }
  message(obj) {
    this.onmessage?.({ data: JSON.stringify(obj) });
  }
}

/** Timers run by hand: `run()` fires every pending timeout (the retry back-off) once. */
function manualTimers() {
  let id = 0;
  const pending = new Map();
  return {
    pending,
    setTimeout: (fn, ms) => (pending.set(++id, { fn, ms }), id),
    clearTimeout: (t) => pending.delete(t),
    setInterval: () => ++id, // force-final / keep-alive timer: not needed here
    clearInterval: () => {},
    run() {
      const due = [...pending.entries()];
      pending.clear();
      due.forEach(([, { fn }]) => fn());
      return due.length;
    },
  };
}

function session(extra = {}) {
  FakeSocket.all = [];
  globalThis.WebSocket = FakeSocket;
  const timers = manualTimers();
  const errors = [];
  const interims = [];
  const s = new DeepgramSession({ language: 'fr', sampleRate: 16000, timers, onError: (e) => errors.push(e), onInterim: (text, partial) => interims.push({ text, partial }), ...extra });
  return { s, timers, errors, interims, last: () => FakeSocket.all.at(-1) };
}

const result = (transcript, isFinal) => ({ type: 'Results', is_final: isFinal, channel: { alternatives: [{ transcript, confidence: 0.9 }] } });

test('Deepgram: a reconnection attempt that fails schedules the next one (no silent death)', () => {
  const { s, timers, errors, last } = session();
  last().open();
  last().fail(); // connection lost while talking
  assert.equal(timers.run(), 1, 'first retry scheduled');
  assert.equal(FakeSocket.all.length, 2);
  last().fail(); // the reconnection fails too (still offline)
  assert.equal(timers.pending.size, 1, 'a failed attempt schedules another one');
  timers.run();
  assert.equal(FakeSocket.all.length, 3);
  last().open(); // network back
  assert.equal(s.status, 'open');
  assert.equal(s.retries, 0);
  assert.equal(errors.length, 0);
});

test('Deepgram: gives up with an error after the maximum number of failed reconnections', () => {
  const { timers, errors, last } = session();
  last().open();
  last().fail();
  let attempts = 0;
  while (timers.run()) {
    attempts++;
    last().fail();
    assert.ok(attempts < 100, 'must stop retrying');
  }
  assert.equal(attempts, 30);
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /Deepgram/);
});

test('Deepgram: audio sent while reconnecting is delivered once the socket reopens', () => {
  const { s, timers, last } = session();
  last().open();
  last().fail();
  s.sendAudio(new ArrayBuffer(4));
  timers.run();
  last().fail();
  s.sendAudio(new ArrayBuffer(6));
  timers.run();
  last().open();
  assert.deepEqual(last().sent.map((c) => c.byteLength), [4, 6]);
});

test('Deepgram: the interim covers the utterance in progress only, and `partial` only the unfinished words', () => {
  const { last, interims } = session();
  last().open();
  last().message(result('bonjour à tous', true));
  last().message(result('je voulais', false));
  assert.deepEqual(interims.at(-1), { text: 'bonjour à tous je voulais', partial: 'je voulais' });
  last().message({ type: 'UtteranceEnd' });
  last().message(result('deuxième phrase', false));
  assert.deepEqual(interims.at(-1), { text: 'deuxième phrase', partial: 'deuxième phrase' }, 'cleared after the pause');
  last().message(result('deuxième phrase validée', true));
  assert.deepEqual(interims.at(-1), { text: 'deuxième phrase validée', partial: '' });
});

test('Deepgram: a 2 h stream without pauses keeps the interim and the kept transcript bounded', () => {
  const { s, last, interims } = session();
  last().open();
  for (let i = 0; i < 2000; i++) last().message(result(`phrase numéro ${i} assez longue pour compter`, true));
  assert.ok(interims.at(-1).text.length < 2000, `interim length ${interims.at(-1).text.length}`);
  assert.ok(s.finals.length <= 500);
  assert.match(interims.at(-1).text, /phrase numéro 1999/);
});
