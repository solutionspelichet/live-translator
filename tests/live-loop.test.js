import assert from 'node:assert/strict';
import test from 'node:test';

import LiveTranslationEngine from '../src/services/LiveTranslationEngine.js';

const pause = (ms = 30) => new Promise((r) => setTimeout(r, ms));

function setup() {
  const sessions = [];
  const played = [];
  const mic = { running: true, stats: { chunks: 0, lastChunkAt: Date.now() }, async open() {}, async close() {}, async restart() {}, setSink() {} };
  const audio = {
    async playStream(stream) {
      const samples = [];
      stream.onChunk((s) => samples.push(s));
      played.push(samples);
      await stream.done;
    },
    stopAll() {},
  };
  const engine = new LiveTranslationEngine({
    languages: { A: 'fr', B: 'en' },
    mic,
    audio,
    burstGapMs: 60,
    tailMs: 0,
    createSession: (opts) => {
      const s = { opts, restarts: [], status: 'open', connect() {}, sendAudio() {}, async close() {}, abort() {}, restart(r) { this.restarts.push(r); return true; } };
      sessions.push(s);
      return s;
    },
  });
  const events = [];
  engine.subscribe((e) => events.push(e));
  return { engine, sessions, played, events, piece: () => new Float32Array(480).fill(0.2) };
}

const passage = async (s, heard, said, piece) => {
  s.opts.onInputText(heard);
  s.opts.onOutputText(said);
  s.opts.onAudio(piece(), 24000);
  await pause(120);
};

test('a passage said again word for word by the service (loop) is not played and the session is replaced', async () => {
  const { engine, sessions, played, events, piece } = setup();
  await engine.toggle('A');
  const s = sessions[0];
  const heard = 'il y a des semaines, sinon il faut parler en français';
  const said = 'There are weeks, otherwise you have to speak French';
  await passage(s, heard, said, piece);
  assert.equal(played.length, 1);
  await passage(s, heard, said, piece);
  assert.equal(played.length, 1, 'the repeated passage is not played');
  assert.equal(s.restarts.length, 1);
  assert.ok(events.some((e) => e.type === 'note' && /boucle/.test(e.text)));
  assert.equal(events.filter((e) => e.type === 'segment').length, 1, 'the loop is not kept in the history');
  // the next real passage plays again
  await passage(s, 'et maintenant une autre phrase bien différente', 'and now another quite different sentence', piece);
  assert.equal(played.length, 2);
});

test('short repeats (« oui, oui ») are real speech, not a loop', async () => {
  const { engine, sessions, played, piece } = setup();
  await engine.toggle('A');
  const s = sessions[0];
  await passage(s, 'oui', 'yes', piece);
  await passage(s, 'oui', 'yes', piece);
  assert.equal(played.length, 2);
  assert.equal(s.restarts.length, 0);
});
