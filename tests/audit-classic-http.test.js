import assert from 'node:assert/strict';
import test from 'node:test';

import { fetchWithRetry, withTimeout } from '../src/utils/http.js';

const noWait = { sleep: async () => {} };

test('fetchWithRetry: an attempt that never answers is aborted after timeoutMs and retried', async () => {
  const signals = [];
  let n = 0;
  const res = await fetchWithRetry(
    'DeepL',
    ({ signal }) => {
      signals.push(signal);
      n++;
      if (n === 1) return new Promise(() => {}); // hangs forever (no read timeout on the phone)
      return { ok: true, status: 200 };
    },
    { ...noWait, timeoutMs: 30 },
  );
  assert.equal(res.status, 200);
  assert.equal(n, 2);
  assert.equal(signals[0].aborted, true, 'the hanging request was aborted');
});

test('fetchWithRetry: every attempt timing out ends with a network ApiError', async () => {
  await assert.rejects(
    fetchWithRetry('ElevenLabs', () => new Promise(() => {}), { ...noWait, retries: 1, timeoutMs: 20 }),
    (e) => e.name === 'ApiError' && e.status === 0 && /pas de réponse/.test(e.detail),
  );
});

test('withTimeout: no timeout when ms is 0, rejection after ms otherwise', async () => {
  assert.equal(await withTimeout(Promise.resolve(1), 0), 1);
  await assert.rejects(withTimeout(new Promise(() => {}), 10, { label: 'x' }), /x : pas de réponse/);
});
