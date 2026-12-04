import assert from 'node:assert/strict';
import test from 'node:test';

import LiveTranslationEngine from '../src/services/LiveTranslationEngine.js';
import { STATE } from '../src/services/TranslationEngine.js';
import DoubaoLiveSession from '../src/services/live/DoubaoLiveSession.js';
import GeminiLiveSession from '../src/services/live/GeminiLiveSession.js';
import OpenAiLiveSession from '../src/services/live/OpenAiLiveSession.js';
import MistralLiveHub from '../src/services/live/MistralLiveHub.js';
import LanguageSpotter from '../src/services/live/LanguageSpotter.js';
import TtsStream from '../src/utils/ttsStream.js';
import { message } from '../src/utils/protobuf.js';

const pause = (ms = 20) => new Promise((r) => setTimeout(r, ms));

/** Timers fired by hand: what is pending is visible, nothing runs on its own. */
function manualTimers() {
  const list = [];
  return {
    list,
    setTimeout(fn, ms) {
      const t = { fn, ms, cleared: false };
      list.push(t);
      return t;
    },
    clearTimeout(t) {
      if (t) t.cleared = true;
    },
    setInterval() {
      return { cleared: false };
    },
    clearInterval() {},
    fire() {
      list.splice(0).forEach((t) => !t.cleared && t.fn());
    },
    pending() {
      return list.filter((t) => !t.cleared).length;
    },
  };
}

function fakeSockets(onMessage = (data) => data) {
  const sockets = [];
  class FakeSocket {
    constructor(url, protocols, options) {
      Object.assign(this, { url, protocols, options, sent: [], closed: false });
      sockets.push(this);
    }
    send(data) {
      this.sent.push(onMessage(data));
    }
    close() {
      this.closed = true;
    }
  }
  return { sockets, FakeSocket };
}

// ───────────── Doubao ─────────────

function doubao(overrides = {}) {
  const { sockets, FakeSocket } = fakeSockets();
  const timers = manualTimers();
  const got = { errors: [], notes: [], statuses: [] };
  const session = new DoubaoLiveSession({
    target: 'fr',
    source: 'zh',
    apiKey: 'key-test',
    resourceId: 'res',
    speakerId: 'S_1',
    url: 'wss://example.test/ast',
    WebSocketImpl: FakeSocket,
    quietMs: 60,
    connectTimeoutMs: Infinity,
    timers,
    onAudio() {},
    onInputText() {},
    onOutputText() {},
    onNote: (t) => got.notes.push(t),
    onStatus: (s) => got.statuses.push(s),
    onError: (e) => got.errors.push(e),
    ...overrides,
  });
  const serve = (ws, build) => ws.onmessage?.({ data: message(build).buffer });
  const start = (ws) => {
    ws.onopen?.();
    serve(ws, (w) => w.int32(2, 150));
  };
  const failWith = (ws, code, text) => serve(ws, (w) => { w.int32(2, 153); w.bytes(1, message((m) => { if (code) m.int32(3, code); if (text) m.string(4, text); })); });
  return { session, sockets, timers, got, serve, start, failWith };
}

test('Doubao: close() while a reconnection is waiting resolves and opens no new socket', async () => {
  const { session, sockets, timers, start } = doubao();
  session.connect();
  start(sockets[0]);
  sockets[0].onclose({ code: 1006, reason: 'network' });
  assert.equal(timers.pending(), 1, 'a reconnection is scheduled');
  await session.close();
  timers.fire();
  assert.equal(sockets.length, 1, 'no socket opened after the end of the turn');
});

test('Doubao: a transient failure during close() resolves it (endTurn must not hang in PROCESSING)', async () => {
  const { session, sockets, timers, start, failWith, got } = doubao();
  session.connect();
  start(sockets[0]);
  let resolved = false;
  const closing = session.close().then(() => (resolved = true));
  failWith(sockets[0], 55001010, 'Server processing timeout');
  await closing;
  assert.equal(resolved, true);
  timers.fire();
  assert.equal(sockets.length, 1, 'no new session while closing');
  assert.deepEqual(got.errors, []);
});

test('Doubao: a restart during the reconnection delay does not count twice nor open two sockets', () => {
  const { session, sockets, timers, start } = doubao();
  session.connect();
  start(sockets[0]);
  assert.equal(session.restart('session muette'), true);
  assert.equal(session.attempts, 1);
  session.restart('connexion morte');
  assert.equal(session.attempts, 1, 'the second restart is not a second loss');
  timers.fire();
  assert.equal(sockets.length, 2, 'one new socket only');
  timers.fire();
  assert.equal(sockets.length, 2);
  session.abort();
});

test('Doubao: a failure with neither code nor message is a hiccup (new session), not the end of the turn', () => {
  const { session, sockets, timers, start, failWith, got } = doubao();
  session.connect();
  start(sockets[0]);
  failWith(sockets[0], 0, '');
  assert.deepEqual(got.errors, []);
  timers.fire();
  assert.equal(sockets.length, 2);
  session.abort();
});

test('Doubao: after a lost session only the last ~3 s of audio are sent again', () => {
  const { session, sockets, timers, start } = doubao();
  session.connect();
  start(sockets[0]);
  sockets[0].onclose({ code: 1006, reason: 'network' });
  const packet = Buffer.from(new Uint8Array(3200)).toString('base64');
  for (let i = 0; i < 80; i++) session.sendAudio(packet); // 8 s while reconnecting
  timers.fire();
  const ws = sockets[1];
  start(ws);
  assert.equal(ws.sent.length - 1, 30, 'StartSession + the 30 most recent packets');
  session.abort();
});

test('Doubao: abort clears the reconnection timer', () => {
  const { session, sockets, timers, start } = doubao();
  session.connect();
  start(sockets[0]);
  sockets[0].onclose({ code: 1006, reason: 'network' });
  session.abort();
  assert.equal(timers.pending(), 0);
  timers.fire();
  assert.equal(sockets.length, 1);
});

// ───────────── Gemini / OpenAI ─────────────

test('Gemini: close() during the reconnection delay opens no socket afterwards', async () => {
  const { sockets, FakeSocket } = fakeSockets();
  const timers = manualTimers();
  const session = new GeminiLiveSession({ target: 'en', apiKey: 'k', url: 'wss://g.test', WebSocketImpl: FakeSocket, timers, onAudio() {}, onInputText() {}, onOutputText() {}, onError() {} });
  session.connect();
  sockets[0].onclose({ code: 1006, reason: '' });
  await session.close();
  timers.fire();
  assert.equal(sockets.length, 1);
});

test('Gemini: a reconnection scheduled before the standby took over does not replace it', () => {
  const { sockets, FakeSocket } = fakeSockets();
  const timers = manualTimers();
  const session = new GeminiLiveSession({ target: 'en', apiKey: 'k', url: 'wss://g.test', WebSocketImpl: FakeSocket, timers, onAudio() {}, onInputText() {}, onOutputText() {}, onError() {} });
  session.connect();
  sockets[0].onmessage({ data: JSON.stringify({ setupComplete: {} }) });
  session.connect(true); // standby opened beside the live one
  const standby = sockets[1];
  sockets[0].onclose({ code: 1006, reason: '' }); // the live one drops before the standby is ready: a reconnection is scheduled
  standby.onmessage({ data: JSON.stringify({ setupComplete: {} }) });
  session.swap();
  timers.fire();
  assert.equal(session.ws, standby, 'the connection that took over stays');
  assert.equal(sockets.length, 2, 'no orphan socket');
  session.abort();
});

test('OpenAI: the key never appears in a connection error, and close() during a reconnection delay opens nothing', async () => {
  const notes = [];
  const statuses = [];
  const timers = manualTimers();
  class Throwing {
    constructor(url) {
      throw new Error(`cannot open ${url} with sk-secret-key`);
    }
  }
  const session = new OpenAiLiveSession({ target: 'en', apiKey: 'sk-secret-key', url: 'wss://o.test', WebSocketImpl: Throwing, timers, onAudio() {}, onInputText() {}, onOutputText() {}, onNote: (t) => notes.push(t), onStatus: (s) => statuses.push(s), onError() {} });
  session.connect();
  assert.ok(statuses.some((s) => /reconnecting/.test(s)));
  assert.ok(!statuses.join(' ').includes('sk-secret-key'), 'the key is redacted');
  let opened = 0;
  session.WebSocketImpl = class {
    constructor() {
      opened++;
    }
  };
  await session.close();
  timers.fire();
  assert.equal(opened, 0);
});

// ───────────── engine ─────────────

function engineSetup(overrides = {}) {
  const sessions = [];
  const played = [];
  let sink = null;
  const mic = {
    running: true,
    stats: { chunks: 0, lastChunkAt: Date.now() },
    async open() {},
    async close() {},
    async restart() {},
    setSink(fn) {
      sink = fn;
    },
  };
  const audio = {
    async playStream(stream, pan) {
      const samples = [];
      stream.onChunk((s) => samples.push(s));
      played.push({ pan, samples });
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
    gate: { minChars: 8 },
    createSession: (opts) => {
      const s = { opts, sent: [], status: 'open', connect() {}, sendAudio(a) { this.sent.push(a); }, async close() {}, abort() {} };
      sessions.push(s);
      return s;
    },
    ...overrides,
  });
  const events = [];
  engine.subscribe((e) => events.push(e));
  const chunk = (level = 0.3) => sink?.({ pcm16: new Int16Array(1600).fill(500).buffer, sampleRate: 16000, level });
  return { engine, sessions, played, events, chunk, audioPiece: () => new Float32Array(480).fill(0.2) };
}

test('engine: audio or text that a session sends after endTurn is ignored (no new voice, the state stays IDLE)', async () => {
  const { engine, sessions, played, events, chunk, audioPiece } = engineSetup();
  await engine.toggle('A');
  chunk();
  await engine.toggle('A');
  assert.equal(engine.state, STATE.IDLE);
  const states = events.filter((e) => e.type === 'state').length;
  sessions[0].opts.onOutputText('late words');
  sessions[0].opts.onInputText('mots tardifs');
  sessions[0].opts.onAudio(audioPiece(), 24000);
  await pause(100);
  assert.equal(played.length, 0, 'no voice opened for a finished turn');
  assert.equal(engine.state, STATE.IDLE);
  assert.equal(events.filter((e) => e.type === 'state').length, states, 'no state change');
  assert.equal(engine.turn.streams.size, 0);
});

test('engine: a microphone restart that never settles does not block the stall monitor forever', async () => {
  const { engine, chunk } = engineSetup({ stallMs: 50 });
  engine.micRestartTimeoutMs = 80;
  let restarts = 0;
  engine.mic.restart = () => {
    restarts++;
    return new Promise(() => {}); // never answers
  };
  await engine.toggle('A');
  chunk();
  engine.mic.stats = { chunks: 10, lastChunkAt: Date.now() - 10000, zeroRun: 0 };
  const turn = engine.turn;
  turn.lastRestartAt = 0;
  await pause(250);
  assert.equal(restarts, 1);
  assert.equal(turn.restarting, false, 'given up after the time-out');
  turn.lastRestartAt = 0;
  await pause(250);
  assert.ok(restarts >= 2, 'the monitor tries again');
  engine.cancel();
});

test('engine: a language spotter that cannot start does not hold the turn', async () => {
  const { engine, events, chunk } = engineSetup({
    createSpotter: () => {
      throw new Error('no socket');
    },
  });
  engine.profile = { ...engine.profile, ownTranscript: true };
  await engine.toggle('A');
  chunk();
  assert.equal(engine.state, STATE.LISTENING);
  assert.ok(events.some((e) => e.type === 'note' && /détection de la langue/.test(e.text)));
  engine.cancel();
});

// ───────────── TtsStream ─────────────

test('TtsStream: chunks are kept until a listener comes, then no longer retained', async () => {
  const s = new TtsStream();
  s.push(new Float32Array(10));
  s.push(new Float32Array(20));
  assert.equal(s.chunks.length, 2, 'kept while nobody listens');
  const got = [];
  s.onChunk((c) => got.push(c.length));
  assert.equal(s.chunks.length, 0, 'handed over');
  for (let i = 0; i < 100; i++) s.push(new Float32Array(30));
  assert.equal(s.chunks.length, 0, 'a long live stream holds nothing');
  assert.equal(got.length, 102);
  s.finish();
  await s.done;
  const aborted = new TtsStream();
  aborted.push(new Float32Array(5));
  aborted.abort();
  assert.equal(aborted.chunks.length, 0, 'an aborted stream frees what it kept');
});

// ───────────── Mistral hub ─────────────

function hub(fetchImpl, extra = {}) {
  const { sockets, FakeSocket } = fakeSockets((d) => JSON.parse(d));
  const h = new MistralLiveHub({ apiKey: 'key-test', baseUrl: 'https://api.test', wsUrl: 'wss://stt.test/realtime', WebSocketImpl: FakeSocket, fetchImpl, quietMs: 40, quality: 'fast', ...extra });
  return { hub: h, sockets };
}

test('Mistral: a voice list that never comes is given up after the request time-out (speak does not wait forever)', async () => {
  const { hub: h } = hub(() => new Promise(() => {}));
  h.requestTimeoutMs = 60;
  await assert.rejects(h.get('/v2/audio/voices'), (e) => e.timeout === true);
  const started = Date.now();
  const speech = await h.speak('en', 'hello');
  assert.equal(speech, null, 'no voice to use: text only');
  assert.ok(Date.now() - started < 1000);
});

test('Mistral: a DeepL translation that hangs is given up after the time-out', async () => {
  const deepl = { translateAuto: () => new Promise(() => {}) };
  const { hub: h } = hub(async () => ({ ok: true, status: 200, json: async () => ({}) }), { deepl, translator: 'deepl' });
  h.requestTimeoutMs = 60;
  await assert.rejects(h.translateWithDeepl('Bonjour à tous', { a: 'fr', b: 'en' }), (e) => e.timeout === true);
});

test('Mistral: close() while the token is asked opens no socket afterwards', async () => {
  let answer;
  const fetchImpl = (url) =>
    url.includes('/v1/client/sessions') ? new Promise((r) => (answer = r)) : Promise.resolve({ ok: true, status: 200, json: async () => ({}) });
  const { hub: h, sockets } = hub(fetchImpl);
  const connecting = h.connect();
  await pause(5);
  await h.close();
  answer({ ok: true, status: 200, json: async () => ({ client_secret: { value: 'rt', expires_at: 1 } }), text: async () => '{}' });
  await connecting;
  assert.equal(sockets.length, 0);
});

// ───────────── LanguageSpotter ─────────────

test('LanguageSpotter: a socket that cannot be created ends the detector quietly (no throw)', () => {
  const notes = [];
  const s = new LanguageSpotter({ url: 'wss://x', key: 'secret', code: 'en', onLanguage() {}, onNote: (t) => notes.push(t), timers: manualTimers(), createSocket: () => { throw new Error('bad secret'); } });
  assert.doesNotThrow(() => s.connect());
  assert.equal(s.dead, true);
  assert.ok(notes.length === 1 && !notes[0].includes('secret'));
});

test('LanguageSpotter: one verdict per message (no duplicate onLanguage call)', () => {
  const told = [];
  const sockets = [];
  const createSocket = () => { const ws = { send() {}, close() {} }; sockets.push(ws); return ws; };
  const s = new LanguageSpotter({ url: 'wss://x', key: 'k', code: 'en', onLanguage: (c, strong) => told.push([c, !!strong]), onNote() {}, timers: manualTimers(), createSocket });
  s.connect();
  sockets[0].onopen();
  const results = (words) => JSON.stringify({ type: 'Results', channel: { alternatives: [{ words: words.map(([word, confidence]) => ({ word, confidence })) }] } });
  sockets[0].onmessage({ data: results([['we', 0.9], ['need', 0.95]]) });
  assert.deepEqual(told, [['en', false]]);
  sockets[0].onmessage({ data: results([['we', 0.9], ['need', 0.95]]) });
  assert.deepEqual(told, [['en', false], ['en', false]], 'refreshed once per message');
  sockets[0].onmessage({ data: results([['ni', 0.2], ['hao', 0.1], ['ma', 0.2]]) });
  assert.deepEqual(told.at(-1), [null, true]);
  assert.equal(told.length, 3);
  s.abort();
});
