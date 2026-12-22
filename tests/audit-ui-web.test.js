import assert from 'node:assert/strict';
import test from 'node:test';

import worker from '../proxy/worker.js';
import { installWebAlert, dismissAlert, subscribeAlert } from '../src/web/alertBus.js';
import { testKeys } from '../src/utils/keyTest.js';
import { openSocket, RELAY_PROTOCOL, setWebProxy } from '../src/utils/webProxy.js';

test('web alerts are queued: a second alert waits for the first one', () => {
  const Alert = {};
  installWebAlert(Alert);
  const seen = [];
  const off = subscribeAlert((a) => seen.push(a?.title ?? null));
  Alert.alert('one', 'm1');
  Alert.alert('two', 'm2');
  assert.deepEqual(seen, ['one'], 'the first stays on screen');
  dismissAlert();
  assert.deepEqual(seen, ['one', 'two']);
  dismissAlert();
  assert.deepEqual(seen, ['one', 'two', null]);
  off();
});

test('Doubao through the relay: a neutral sub-protocol is offered next to the header-carrying one', () => {
  const W = function (...args) {
    this.args = args;
  };
  globalThis.document = {};
  try {
    setWebProxy('https://relay.example.workers.dev');
    const [url, protocols] = openSocket(W, 'wss://voice.ap-southeast-1.bytepluses.com/api/v4/ast/v2/translate', { headers: { 'X-Api-Key': 'k' } }).args;
    assert.match(url, /^wss:\/\/relay\.example\.workers\.dev\/ws\?url=/);
    assert.ok(protocols.includes(RELAY_PROTOCOL));
    assert.ok(protocols.some((p) => p.startsWith('dc-h.')));
  } finally {
    delete globalThis.document;
    setWebProxy('');
  }
});

test('relay: only https / wss targets', async () => {
  const res = await worker.fetch(new Request(`https://relay.example/fetch?url=${encodeURIComponent('http://api.deepl.com/v2/usage')}`));
  assert.equal(res.status, 403);
  const ok = await worker.fetch(new Request(`https://relay.example/info?url=${encodeURIComponent('https://api.deepl.com/v2/usage')}`));
  assert.equal(ok.status, 200);
});

test('key test: DeepL goes through the web relay in a browser', async () => {
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    return new Response(JSON.stringify({ character_count: 100, character_limit: 500000 }), { status: 200 });
  };
  globalThis.document = {};
  try {
    setWebProxy('https://relay.example.workers.dev');
    const r = await testKeys({ deepl: 'abc:fx' });
    assert.equal(r.deepl.ok, true);
    assert.match(calls[0], /^https:\/\/relay\.example\.workers\.dev\/fetch\?url=https%3A%2F%2Fapi-free\.deepl\.com/);
    assert.equal(r.deepl.key, 'clé valide · {n} caractères restants', 'translatable key + variables');
    assert.equal(r.deepl.vars.n, '499 900');
    assert.match(r.deepl.message, /499 900 caractères restants/);
  } finally {
    globalThis.fetch = realFetch;
    delete globalThis.document;
    setWebProxy('');
  }
});
