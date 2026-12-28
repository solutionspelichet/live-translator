import assert from 'node:assert/strict';
import test from 'node:test';

import TranslationEngine, { STATE } from '../src/services/TranslationEngine.js';
import { ApiError } from '../src/utils/http.js';
import { resampleLinear, StreamResampler } from '../src/utils/pcm.js';
import TtsStream from '../src/utils/ttsStream.js';

const pause = (ms = 60) => new Promise((r) => setTimeout(r, ms));

function setup({ translate } = {}) {
  const calls = { translate: [], sessions: [], sent: [], played: [] };
  let sink = null;
  const engine = new TranslationEngine({
    tailMs: 0,
    noAudioMs: 1000,
    autoEndMs: 20,
    detectWindowMs: 10,
    languages: { A: 'fr', B: 'en' },
    voices: { A: 'voice-fr', B: 'voice-en' },
    mic: { open: async () => {}, setSink: (fn) => (sink = fn), close: async () => {}, restart: async () => {}, stats: {} },
    stt: {
      createSession: (opts) => {
        const session = { opts, sendAudio: (pcm) => calls.sent.push({ language: opts.language, bytes: pcm.byteLength }), abort() {}, finish: async () => '' };
        calls.sessions.push(opts);
        return session;
      },
    },
    translator: {
      translate: async (text, from, to) => {
        calls.translate.push(text);
        return translate ? translate(text, from, to) : `[${to}] ${text}`;
      },
    },
    tts: { synthesize: async (text) => ({ text, data: new ArrayBuffer(4), sampleRate: 24000 }) },
    audio: { playPanned: async (src) => calls.played.push(src.text), stopAll() {} },
  });
  const events = [];
  engine.subscribe((e) => events.push(e));
  const chunk = (sampleRate = 16000, samples = 1600) => sink({ pcm16: new ArrayBuffer(samples * 2), sampleRate, level: 0.5 });
  return { engine, calls, events, chunk };
}

async function handsFree(opts) {
  const ctx = setup(opts);
  await ctx.engine.toggle('auto');
  ctx.chunk();
  const [a] = ctx.calls.sessions;
  return { ...ctx, a };
}

// ---- 5. one failing sentence does not stop hands-free ---------------------------------------------------------------

test('hands-free: a sentence that fails (429 after the retries) is skipped with a note, the turn goes on', async () => {
  const { engine, calls, events, a } = await handsFree({
    translate: (text, from, to) => {
      if (text.startsWith('Panne')) throw new ApiError('DeepL', 429, 'Too many requests');
      return `[${to}] ${text}`;
    },
  });
  a.onFinal('Panne de réseau.', 0.95);
  await pause();
  a.onFinal('Ensuite ça marche.', 0.95);
  await pause();
  assert.equal(events.some((e) => e.type === 'error'), false);
  assert.ok(events.some((e) => e.type === 'note' && /phrase ignorée/.test(e.text)));
  assert.deepEqual(calls.played, ['[en] Ensuite ça marche.']);
  assert.equal(engine.state, STATE.LISTENING);
  engine.cancel();
});

test('hands-free: three sentence failures in a row stop the turn with the error', async () => {
  const { engine, events, a } = await handsFree({
    translate: () => {
      throw new ApiError('DeepL', 503, 'down');
    },
  });
  for (const text of ['Une phrase.', 'Deux phrases.', 'Trois phrases.']) {
    a.onFinal(text, 0.95);
    await pause(30);
  }
  await pause();
  assert.equal(events.filter((e) => e.type === 'error').length, 1);
  assert.equal(engine.state, STATE.IDLE);
});

test('hands-free: a success resets the count of failures in a row', async () => {
  let n = 0;
  const { engine, events, a } = await handsFree({
    translate: (text, from, to) => {
      n++;
      if (n % 3 !== 0) throw new ApiError('DeepL', 503, 'down'); // fail, fail, ok, fail, fail, ok
      return `[${to}] ${text}`;
    },
  });
  for (let i = 0; i < 6; i++) {
    a.onFinal(`Phrase numéro ${i}.`, 0.95);
    await pause(30);
  }
  await pause();
  assert.equal(events.some((e) => e.type === 'error'), false);
  engine.cancel();
});

test('hands-free: a refused key stops the turn at once', async () => {
  const { engine, events, a } = await handsFree({
    translate: () => {
      throw new ApiError('DeepL', 403, 'Forbidden');
    },
  });
  a.onFinal('Bonjour.', 0.95);
  await pause();
  assert.equal(events.find((e) => e.type === 'error').error.status, 403);
  assert.equal(engine.state, STATE.IDLE);
});

// ---- 3. long hands-free turns stay bounded -------------------------------------------------------------------------

test('hands-free: played streams are released and the translation text stays bounded', async () => {
  const { engine, events, a } = await handsFree();
  engine.streamTts = true;
  engine.tts.stream = () => {
    const s = new TtsStream();
    s.push(new Float32Array(10));
    s.finish();
    return s;
  };
  engine.audio.playStream = async (stream) => stream.done;
  for (let i = 0; i < 60; i++) {
    a.onFinal(`Phrase ${i}.`, 0.95);
    await pause(15);
  }
  await pause();
  assert.equal(engine.turn.streams.size, 0, 'no finished stream kept');
  const last = events.filter((e) => e.type === 'translation').at(-1);
  assert.match(last.text, /Phrase 59\./);
  assert.doesNotMatch(last.text, /Phrase 0\./);
  assert.ok(last.text.split('[en]').length - 1 <= 30, 'at most 30 sentences in the shown text');
  assert.ok(engine.turn.shown.B.size <= 30);
  engine.cancel();
});

// ---- 6. streaming is tried again after a transient failure -----------------------------------------------------------

test('a failed voice stream falls back, then streaming is tried again a few sentences later', async () => {
  const { engine, events, a } = await handsFree();
  engine.streamTts = true;
  let streams = 0;
  engine.tts.stream = () => {
    streams++;
    const s = new TtsStream();
    if (streams === 1) s.fail(new Error('socket closed'));
    else {
      s.push(new Float32Array(10));
      s.finish();
    }
    return s;
  };
  engine.audio.playStream = async (stream) => stream.done;
  for (let i = 0; i < 5; i++) {
    a.onFinal(`Phrase ${i}.`, 0.95);
    await pause(20);
  }
  await pause();
  assert.equal(engine.streamTts, true, 'streaming back on');
  assert.ok(streams >= 2);
  assert.ok(events.some((e) => e.type === 'note' && /nouvel essai/.test(e.text)));
  engine.cancel();
});

// ---- 10. microphone rate changing during a turn ----------------------------------------------------------------------

test('the microphone restarting at another rate is resampled to the rate the recognizer was opened with', async () => {
  const { engine, calls, events, chunk } = setup();
  await engine.startTurn('A');
  chunk(16000, 1600); // 100 ms at 16 kHz → the session is opened at 16 kHz
  chunk(48000, 4800); // 100 ms at 48 kHz after a restart
  chunk(48000, 4800);
  assert.equal(calls.sessions[0].sampleRate, 16000);
  const sizes = calls.sent.map((s) => s.bytes / 2);
  assert.equal(sizes[0], 1600);
  const later = sizes[1] + sizes[2];
  assert.ok(Math.abs(later - 3200) <= 2, `48 kHz audio sent as 16 kHz (${later} samples)`);
  assert.equal(events.filter((e) => e.type === 'note' && /Hz/.test(e.text)).length, 1, 'said once');
  engine.cancel();
});

// ---- 10. resampler continuity ---------------------------------------------------------------------------------------

test('StreamResampler: resampling a long signal in pieces equals resampling it at once', () => {
  for (const [from, to] of [[24000, 48000], [24000, 44100], [16000, 48000], [48000, 16000], [22050, 48000]]) {
    const n = 24000;
    const x = new Float32Array(n);
    for (let i = 0; i < n; i++) x[i] = Math.sin(i * 0.05) + 0.3 * Math.sin(i * 0.31);
    const whole = resampleLinear(x, from, to);
    const r = new StreamResampler(from, to);
    const parts = [];
    const sizes = [2400, 1, 777, 3000, 13, 5000];
    for (let i = 0, k = 0; i < n; k++) {
      const size = sizes[k % sizes.length];
      parts.push(r.process(x.subarray(i, i + size)));
      i += size;
    }
    parts.push(r.flush());
    const total = parts.reduce((sum, p) => sum + p.length, 0);
    assert.ok(Math.abs(total - whole.length) <= 1, `${from}→${to}: ${total} vs ${whole.length}`);
    let o = 0;
    let maxDiff = 0;
    for (const p of parts) {
      for (let i = 0; i < p.length && o < whole.length; i++, o++) maxDiff = Math.max(maxDiff, Math.abs(p[i] - whole[o]));
    }
    assert.ok(maxDiff < 1e-4, `${from}→${to}: max difference ${maxDiff}`);
  }
});

test('StreamResampler: same rate is a pass-through', () => {
  const r = new StreamResampler(24000, 24000);
  const x = new Float32Array([0.1, 0.2]);
  assert.equal(r.process(x), x);
  assert.equal(r.flush().length, 0);
});
