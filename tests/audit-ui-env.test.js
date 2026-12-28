import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

// env.js imports the app's modules without extension (Metro style) and the phone's secure storage: resolve the extension like
// Metro does, and replace the secure storage by an in-memory map.
const STORE_URL = 'data:text/javascript,' + encodeURIComponent(`
  const m = (globalThis.__secureStore ??= new Map());
  export async function getItemAsync(k) { return m.has(k) ? m.get(k) : null; }
  export async function setItemAsync(k, v) { m.set(k, String(v)); }
  export async function deleteItemAsync(k) { m.delete(k); }
`);
registerHooks({
  resolve(specifier, context, next) {
    if (/\/utils\/secureStore$/.test(specifier)) return { url: STORE_URL, shortCircuit: true };
    if (/^\.\.?\//.test(specifier) && !/\.[cm]?js$/.test(specifier) && context.parentURL?.includes('/src/')) return next(`${specifier}.js`, context);
    return next(specifier, context);
  },
});

const store = (globalThis.__secureStore ??= new Map());
const { SETUP_FIELDS, currentValues, env, isValidWebProxy, loadStoredKeys, saveKeys } = await import('../src/config/env.js');
const { getWebProxy } = await import('../src/utils/webProxy.js');

const sample = (name) => (name === 'EXPO_PUBLIC_WEB_PROXY_URL' ? 'https://relay.example.workers.dev' : `value-of-${name}`);

test('every setup field is saved and loaded back (the web relay included)', async () => {
  store.clear();
  const values = Object.fromEntries(SETUP_FIELDS.map((f) => [f.name, `  ${sample(f.name)}  `]));
  await saveKeys(values);
  for (const f of SETUP_FIELDS) assert.equal(store.get(f.name), sample(f.name), `${f.name} stored`);

  // A fresh start: the stored keys are read back into the live config.
  await saveKeys(Object.fromEntries(SETUP_FIELDS.map((f) => [f.name, ''])));
  for (const f of SETUP_FIELDS) assert.equal(store.has(f.name), false, `${f.name} erased`);
  for (const f of SETUP_FIELDS) store.set(f.name, sample(f.name));
  await loadStoredKeys();
  const now = currentValues();
  for (const f of SETUP_FIELDS) assert.equal(now[f.name], sample(f.name), `${f.name} loaded`);
  assert.equal(env.webProxy, 'https://relay.example.workers.dev');
  assert.equal(getWebProxy(), 'https://relay.example.workers.dev');
});

test('the web relay must be an https:// address', async () => {
  assert.equal(isValidWebProxy('https://relay.example.workers.dev/'), true);
  assert.equal(isValidWebProxy('http://relay.example.workers.dev'), false);
  assert.equal(isValidWebProxy('relay.example.workers.dev'), false);
  assert.equal(isValidWebProxy(''), false);

  store.clear();
  await saveKeys({ EXPO_PUBLIC_WEB_PROXY_URL: 'http://insecure.example' });
  assert.equal(store.has('EXPO_PUBLIC_WEB_PROXY_URL'), false, 'not kept');
  assert.equal(env.webProxy, undefined);
  store.set('EXPO_PUBLIC_WEB_PROXY_URL', 'http://insecure.example');
  await loadStoredKeys();
  assert.equal(env.webProxy, undefined, 'ignored when loaded');
  assert.equal(getWebProxy(), undefined);
});
