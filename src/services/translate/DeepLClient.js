import { env } from '../../config/env';
import { getLanguage } from '../../config/languages';
import { fetchWithRetry, withTimeout } from '../../utils/http';
import { webFetch } from '../../utils/webProxy';
import BackgroundTimers from '../BackgroundTimers';

// No answer in this time → the attempt is aborted and retried (React Native's fetch has no read timeout of its own).
const TIMEOUT_MS = 10000;
const RETRY = { timeoutMs: TIMEOUT_MS, timers: BackgroundTimers };
const readJson = (res) => withTimeout(res.json(), TIMEOUT_MS, { label: 'DeepL', timers: BackgroundTimers });

/** DeepL text translation. Source/target codes differ (see config/languages.js). */
export default class DeepLClient {
  async translate(text, fromLang, toLang) {
    const res = await fetchWithRetry('DeepL', ({ signal } = {}) =>
      webFetch(`${env.deeplBaseUrl}/v2/translate`, {
        method: 'POST',
        signal,
        headers: {
          Authorization: `DeepL-Auth-Key ${env.deeplKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          text: [text],
          source_lang: getLanguage(fromLang).deeplSource,
          target_lang: getLanguage(toLang).deeplTarget,
        }),
      }),
      RETRY,
    );
    const json = await readJson(res);
    return json.translations[0].text;
  }

  /** Several texts in ONE request (the live camera): → translations in the same order. */
  async translateMany(texts, fromLang, toLang) {
    const res = await fetchWithRetry('DeepL', ({ signal } = {}) =>
      webFetch(`${env.deeplBaseUrl}/v2/translate`, {
        method: 'POST',
        signal,
        headers: { Authorization: `DeepL-Auth-Key ${env.deeplKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: texts, source_lang: getLanguage(fromLang).deeplSource, target_lang: getLanguage(toLang).deeplTarget }),
      }),
      RETRY,
    );
    const json = await readJson(res);
    return texts.map((_, i) => json.translations?.[i]?.text ?? '');
  }

  /** Translation WITHOUT telling the source language: DeepL detects it and says which (`detected`, e.g. 'FR', 'ZH'). */
  async translateAuto(text, toLang) {
    const res = await fetchWithRetry('DeepL', ({ signal } = {}) =>
      webFetch(`${env.deeplBaseUrl}/v2/translate`, {
        method: 'POST',
        signal,
        headers: { Authorization: `DeepL-Auth-Key ${env.deeplKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: [text], target_lang: getLanguage(toLang).deeplTarget }),
      }),
      RETRY,
    );
    const json = await readJson(res);
    return { text: json.translations[0].text, detected: String(json.translations[0].detected_source_language ?? '').toUpperCase() };
  }

  /** Open the TLS connection ahead of time so the first real translation skips the handshake. */
  warm() {
    return webFetch(`${env.deeplBaseUrl}/v2/usage`, { headers: { Authorization: `DeepL-Auth-Key ${env.deeplKey}` } });
  }
}
