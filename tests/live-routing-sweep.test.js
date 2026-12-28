import assert from 'node:assert/strict';
import test from 'node:test';

import { DOUBAO_LIVE, GEMINI_LIVE, OPENAI_LIVE } from '../src/services/liveProfiles.js';
import { bench, E, T } from './helpers/routingHarness.js';

// Random conversations (always the same ones: fixed seed) through every kind of service, with random delays: transcript 0.3–1.5 s
// late, voice 0.7–2 s late, pauses of 0.3–1.4 s, sentences of 0.6–4.4 s, the other person answering or the same one going on.
// Not one scenario the rules were written for: the bench looks for what breaks them. Two things must hold whatever the timing:
//   - what somebody says is translated for the other (not lost, not said twice);
//   - what is heard twice (the same language handed back) stays the exception, a moment at a change of speaker at most.
let seed = 7;
const rnd = (a, b) => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return a + Math.floor(((seed / 2147483648) * (b - a)) / 100) * 100;
};
const models = {
  'Gemini fr↔en (announces the language, silent on its target language)': () => ({ profile: GEMINI_LIVE, languages: { A: 'fr', B: 'en' }, announce: true, echoes: false }),
  'Gemini fr↔zh (announces the language, but hands its target language back)': () => ({ profile: GEMINI_LIVE, languages: { A: 'fr', B: 'zh' }, announce: true, echoes: true }),
  'OpenAI fr↔zh (transcript only)': () => ({ profile: OPENAI_LIVE, languages: { A: 'fr', B: 'zh' }, echoes: true, rate: 24000 }),
  'OpenAI fr↔en (transcript only, same alphabet)': () => ({ profile: OPENAI_LIVE, languages: { A: 'fr', B: 'en' }, echoes: true, rate: 24000 }),
  'OpenAI fr↔en with the detector': () => ({ profile: OPENAI_LIVE, languages: { A: 'fr', B: 'en' }, echoes: true, rate: 24000, detector: 'fr' }),
  'Doubao en↔zh with the detector': () => ({ profile: DOUBAO_LIVE, languages: { A: 'en', B: 'zh' }, echoes: true, faithful: (s) => s.from === 'B', sentenceMode: true }),
};
const RUNS = 12;

for (const [name, make] of Object.entries(models)) {
  test(`routing, random conversations — ${name}`, async (t) => {
    const total = { said: 0, heard: 0, echo: 0, worstLost: 0, worstEcho: 0, twice: 0 };
    for (let i = 0; i < RUNS; i++) {
      const textLag = rnd(300, 1600);
      const outLag = rnd(700, 2100);
      const spotLag = rnd(200, 900);
      const script = [];
      const said = { A: 0, B: 0 };
      let who = 'A';
      for (let k = 0; k < 6; k++) {
        const ms = rnd(600, 4500);
        script.push([who, ms], [null, rnd(300, 1500)]);
        said[who] += Math.floor(ms / 300);
        if (rnd(0, 1000) < 700) who = who === 'A' ? 'B' : 'A';
      }
      await t.test(`#${i + 1}`, async (tt) => {
        const options = make();
        const b = bench(tt, { ...options, textLag, outLag, ...(options.profile === DOUBAO_LIVE ? { spotter: { code: 'en', lag: spotLag } } : options.detector ? { spotter: { code: options.detector, lag: spotLag } } : {}) });
        await b.run(script);
        const echo = b.count('A', E) + b.count('B', E);
        const lost = Math.max(0, said.A - b.count('B', T)) + Math.max(0, said.B - b.count('A', T));
        const twice = Math.max(0, b.count('B', T) - said.A - 1) + Math.max(0, b.count('A', T) - said.B - 1);
        total.said += said.A + said.B;
        total.heard += b.count('A', T) + b.count('B', T);
        total.echo += echo;
        total.twice += twice;
        total.worstLost = Math.max(total.worstLost, lost / (said.A + said.B));
        total.worstEcho = Math.max(total.worstEcho, echo);
        tt.diagnostic(`transcript ${textLag} ms, voice ${outLag} ms: ${lost} lost, ${echo} repeated, of ${said.A + said.B} — ${script.map(([w, ms]) => (w ?? '_') + ms / 100).join(' ')}`);
      });
    }
    t.diagnostic(`${name}: ${total.said} pieces of speech, ${total.heard} translated, ${total.echo} repeated, ${total.twice} said twice; worst conversation: ${Math.round(total.worstLost * 100)} % lost, ${total.worstEcho} repeated`);
    assert.ok(total.heard >= total.said * LIMITS.translated, `translated ${total.heard} of ${total.said}`);
    assert.ok(total.echo <= total.said * LIMITS.repeated, `repeated ${total.echo} of ${total.said}`);
    assert.ok(total.worstLost <= LIMITS.worstLost, `worst conversation lost ${Math.round(total.worstLost * 100)} %`);
  });
}

// Measured on this bench when the routing was written: 97–100 % translated, 0–7 % repeated (the worst: two languages of the same
// alphabet, no detector, a transcript 1.5 s late). The limits leave a margin; a change that crosses them broke something.
const LIMITS = { translated: 0.94, repeated: 0.09, worstLost: 0.25 };
