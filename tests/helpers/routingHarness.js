// A replay bench for the hands-free routing: a scripted conversation is fed to the real engine through fake services that behave
// like the real ones (they announce a language or not, write a transcript, translate their source language, hand their target
// language back) with configurable delays. Virtual time (node:test mock timers), so a run is exact and repeatable.
import { Buffer } from 'node:buffer';

import LiveTranslationEngine from '../../src/services/LiveTranslationEngine.js';

const WORDS = {
  fr: ['je', 'pense', 'que', 'nous', 'devons', 'partir', 'avec', 'les', 'autres', 'dans', 'une', 'heure'],
  en: ['i', 'think', 'that', 'we', 'should', 'leave', 'with', 'the', 'others', 'and', 'they', 'would'],
  zh: ['我们', '明天', '早上', '九点', '见面', '好的', '没有', '问题', '因为', '现在', '还有', '信息'],
};
const AMP = { A: 8000, B: 16000 }; // which side speaks is written in the samples themselves
const UNIT = 300; // a service works by pieces of speech of this length (ms)
export const T = 0.3; // level of a translated voice
export const E = 0.6; // level of a repetition (the target language handed back)

export async function flush() {
  for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
}

/**
 * @param {object} o
 *   profile, languages {A, B}
 *   announce: the sessions say which language they hear (Gemini)
 *   faithful(session): this session writes what was really said (false: it writes made-up words of its own language)
 *   echoes: a session hands back speech that is already in its target language
 *   textLag / outLag: ms between the speech and its transcript / its voice ;  sentenceMode: the voice only comes when the sentence ends
 *   spotter: { code, lag } → a fake Deepgram detector that knows one language
 */
export function bench(t, { profile, languages, announce = false, faithful = () => true, echoes = true, textLag = 500, outLag = 900, sentenceMode = false, spotter = null, routing = true, rate = 16000 }) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_700_000_000_000 });
  const sessions = [];
  const played = { A: [], B: [] }; // by the ear that hears it: { at, level }
  const base = (side) => String(profile.outputCode(languages[side])).split('-')[0];
  const sideOfCode = (code) => (String(code).split('-')[0] === base('A') ? 'A' : 'B');
  let seq = 0;
  const mic = { running: true, stats: { chunks: 0, lastChunkAt: Date.now() }, async open() {}, async close() {}, async restart() {}, resetTurnStats() {}, setSink(fn) { this.sink = fn; } };
  const audio = {
    outputMode: 'stereo',
    async playStream(stream, pan) {
      stream.onChunk((s) => s[0] > 0.1 && played[pan < 0 ? 'A' : 'B'].push({ at: Date.now(), level: Math.round(s[0] * 10) / 10 }));
      await stream.done;
    },
    stopAll() {},
  };
  const makeSession = (opts) => {

    const s = { opts, heard: 0, voice: [], n: 0, status: 'open', connect() { opts.onStatus?.('open'); }, async close() {}, abort() {}, restart() { return true; } };
    s.to = sideOfCode(opts.target);
    s.from = s.to === 'A' ? 'B' : 'A';
    s.sendAudio = (b64) => {
      const amp = Buffer.from(b64, 'base64').readInt16LE(40);
      const side = amp > 12000 ? 'B' : amp > 4000 ? 'A' : null;
      if (!side) {
        // a pause: the sentence is over (services that speak sentence by sentence)
        if (sentenceMode && s.voice.length && ++s.quiet >= 4) s.voice.splice(0).forEach((fn) => fn());
        return;
      }
      s.quiet = 0;
      s.heard += 100;
      if (s.heard < UNIT) return;
      s.heard = 0;
      const lang = base(side);
      const word = WORDS[lang][s.n++ % 12];
      const real = side === s.from; // speech in the language this session translates from
      const mine = WORDS[base(s.from)][s.n % 12];
      setTimeout(() => {
        if (announce) opts.onInputLanguage?.(lang);
        if (opts.transcribeInput) opts.onInputText?.((faithful(s) ? word : mine) + (lang === 'zh' && faithful(s) ? '' : ' '));
      }, textLag);
      if (!real && !echoes) return;
      const speak = () => {
        opts.onOutputText?.((real ? WORDS[base(s.to)][s.n % 12] : word) + ` ${real ? 'n' + ++seq : ''} `); // (a number: no two passages alike, see the loop guard)
        opts.onAudio?.(new Float32Array(480).fill(real ? T : E), 24000);
      };
      if (sentenceMode) s.voice.push(speak);
      else setTimeout(speak, outLag);
    };

    sessions.push(s);
    return s;
  };
  const events = [];
  const engine = new LiveTranslationEngine({
    languages,
    mic,
    audio,
    profile,
    routing,
    burstGapMs: 1500,
    tailMs: 0,
    createSession: makeSession,
    createSpotter: spotter
      ? ({ onLanguage }) => {
          const sp = { code: spotter.code, dead: false, n: 0, other: 0, connect() {}, abort() {}, sendAudio(b64) {
            const amp = Buffer.from(b64, 'base64').readInt16LE(40);
            const side = amp > 12000 ? 'B' : amp > 4000 ? 'A' : null;
            if (!side) { sp.n = 0; sp.other = 0; return; }
            if (base(side) === spotter.code) { sp.other = 0; if (++sp.n % 3 === 0) setTimeout(() => onLanguage(spotter.code), spotter.lag); }
            else { sp.n = 0; if (++sp.other % 6 === 0) setTimeout(() => onLanguage(null, true), spotter.lag); }
          } };
          return sp;
        }
      : null,
  });
  engine.subscribe((e) => events.push(e));

  const tick = async (ms) => {
    for (let i = 0; i < ms / 10; i++) {
      t.mock.timers.tick(10);
      await flush();
    }
  };
  /** One 100 ms piece of microphone: side 'A' / 'B' speaks, or null for silence. */
  const chunk = async (side) => {
    const pcm = new Int16Array((rate / 10) | 0).fill(side ? AMP[side] : 0);
    mic.stats.chunks++;
    mic.stats.lastChunkAt = Date.now();
    mic.sink?.({ pcm16: pcm.buffer, sampleRate: rate, level: side ? 0.3 : 0 });
    seq++;
    await tick(100);
  };
  /** script: [['A', 2000], [null, 600], ['B', 1500], …] */
  const run = async (script) => {
    await engine.toggle('auto');
    await flush();
    for (const [side, ms] of script) for (let i = 0; i < ms / 100; i++) await chunk(side);
    for (let i = 0; i < 50; i++) await chunk(null); // let the services finish
  };
  const count = (ear, level) => played[ear].filter((p) => p.level === level).length;
  const notes = () => events.filter((e) => e.type === 'note').map((e) => e.text);
  return { engine, sessions, played, events, run, count, notes, units: (ms) => Math.floor(ms / UNIT) };
}
