// Network helpers shared by the DeepL / ElevenLabs clients (pure → unit-tested).
import { t } from '../i18n/index.js';

/** An HTTP/network failure of one of the services. `status` is 0 for "no connection". */
export class ApiError extends Error {
  constructor(service, status, detail = '') {
    super(`${service} ${status || 'réseau'}${detail ? `: ${detail}` : ''}`);
    this.name = 'ApiError';
    this.service = service;
    this.status = status;
    this.detail = detail;
  }
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let defaultSleep = wait;
/** Replace the waiting function used between retries (the app gives one that works with the screen off). */
export const setSleep = (fn) => {
  defaultSleep = fn;
};

// 429 (rate limit) and 5xx are usually transient; 4xx/456 (bad key, quota) are not.
const RETRYABLE = (status) => status === 429 || (status >= 500 && status <= 599);

const plainTimers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id),
};

/**
 * Reject when `promise` has not settled after `ms` (0 = never). React Native's fetch (OkHttp) has no read timeout of its
 * own: a request whose answer never comes would otherwise wait forever. `onTimeout` runs first (e.g. abort the request).
 */
export function withTimeout(promise, ms, { label = 'requête', onTimeout, timers = plainTimers } = {}) {
  if (!ms || ms <= 0) return promise;
  let timer;
  const expired = new Promise((_, reject) => {
    timer = timers.setTimeout(() => {
      try {
        onTimeout?.();
      } catch {}
      reject(new Error(`${label} : pas de réponse en ${Math.round(ms / 1000)} s`));
    }, ms);
  });
  return Promise.race([promise, expired]).finally(() => timers.clearTimeout(timer));
}

/**
 * Run `request({ signal })` (→ Response) and retry on a dropped connection or a transient server error,
 * with a short growing delay. Throws an ApiError once the attempts are used up.
 * `timeoutMs` (0 = none): each attempt that gets no response in that time is aborted (`signal`) and counts as a dropped connection.
 */
export async function fetchWithRetry(service, request, { retries = 2, baseDelayMs = 350, sleep = defaultSleep, timeoutMs = 0, timers = plainTimers } = {}) {
  let last;
  let wait = 0; // what the service asked for (Retry-After), when it did
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt > 0) await sleep(wait || baseDelayMs * attempt);
    wait = 0;
    try {
      const controller = timeoutMs > 0 && typeof AbortController !== 'undefined' ? new AbortController() : null;
      const res = await withTimeout(Promise.resolve().then(() => request({ signal: controller?.signal })), timeoutMs, {
        label: service,
        onTimeout: () => controller?.abort(),
        timers,
      });
      if (res.ok) return res;
      last = new ApiError(service, res.status, (await res.text().catch(() => '')).slice(0, 300));
      if (!RETRYABLE(res.status)) throw last;
      const asked = Number(res.headers?.get?.('retry-after'));
      if (Number.isFinite(asked) && asked > 0) wait = Math.min(asked, 5) * 1000;
    } catch (err) {
      if (err instanceof ApiError && !RETRYABLE(err.status)) throw err;
      last = err instanceof ApiError ? err : new ApiError(service, 0, String(err?.message ?? err));
    }
  }
  throw last;
}

const BILLING_URLS = Object.freeze({
  Gemini: 'https://aistudio.google.com/apikey',
  OpenAI: 'https://platform.openai.com/settings/organization/billing/overview',
  ElevenLabs: 'https://elevenlabs.io/app/subscription',
  Deepgram: 'https://console.deepgram.com',
  DeepL: 'https://www.deepl.com/your-account/subscription',
  Mistral: 'https://console.mistral.ai/billing',
  OpenRouter: 'https://openrouter.ai/credits',
  Doubao: 'https://console.byteplus.com',
});

/** Where to top up when the error is « no credit / quota used up » (else null): shown as a button in the alert. */
export function billingUrl(error) {
  if (!(error instanceof ApiError)) return null;
  if (!(error.status === 402 || error.status === 456 || /quota/i.test(error.detail ?? ''))) return null;
  return BILLING_URLS[error.service] ?? null;
}

/** Human-readable (French) explanation of an error, for the alert shown to the user. */
export function describeError(error) {
  if (!(error instanceof ApiError)) return String(error?.message ?? error);
  const { service, status, detail } = error;
  if (status === 0) return t('Pas de connexion à {service}. Vérifiez internet (Wi-Fi / données mobiles) puis réessayez.', { service });
  if (/quota/i.test(detail) || status === 456) return t('Quota {service} épuisé : rechargez le compte ou changez de clé dans les réglages.', { service });
  if (status === 402) {
    const base = t('Crédit {service} insuffisant : rechargez votre compte.', { service });
    const why = String(detail ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
    return why ? `${base}\n\n${t('Réponse du service :')} ${why}` : base;
  }
  if (status === 404 && service === 'OpenRouter') return t('Modèle OpenRouter introuvable : choisissez-en un autre dans la liste.');
  if ((status === 401 || status === 403) && service === 'Doubao') return t('Doubao refuse la connexion ({status}) : clé invalide, quota épuisé ou trop de sessions ouvertes. Vérifiez la clé et le quota dans la console BytePlus, attendez une minute puis réessayez.', { status });
  if (status === 401 || status === 403) return t('Clé {service} refusée (invalide, expirée ou sans les droits nécessaires). Vérifiez-la dans les réglages.', { service });
  if (status === 404 && service === 'ElevenLabs') return t('Voice ID ElevenLabs introuvable : vérifiez les deux identifiants de voix dans les réglages.');
  if (status === 400 && service === 'DeepL') return t('DeepL ne prend pas en charge cette paire de langues avec votre clé. Changez de langue dans les réglages (« Tester mes clés » indique lesquelles posent problème).');
  if (status === 429) return t('{service} : trop de requêtes en même temps. Patientez quelques secondes.', { service });
  if (status >= 500) return t('{service} est momentanément indisponible (erreur {status}). Réessayez dans un instant.', { service, status });
  return `${t('{service} a refusé la demande (erreur {status}).', { service, status })} ${detail}`.trim();
}
