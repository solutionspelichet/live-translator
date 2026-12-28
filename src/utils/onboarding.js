// (pure → unit-tested) First launch: what the welcome screen offers, in plain words. The full form (SetupScreen) stays for everything else.
import { LIVE_OUTPUT_LANGUAGES, getLanguage } from '../config/languages.js';
import { doubaoCode, doubaoPairProblem } from './doubao.js';

/** The services, the simplest first. `keys`: the fields to fill in, each with the page where the key is created. */
export const ONBOARDING_SERVICES = Object.freeze([
  {
    id: 'gemini',
    title: 'Gemini',
    badge: 'Conseillé',
    text: 'Une seule clé, toutes les langues, le moins cher.',
    keys: [{ name: 'EXPO_PUBLIC_GEMINI_API_KEY', label: 'Clé Gemini', url: 'https://aistudio.google.com/apikey' }],
  },
  {
    id: 'openai',
    title: 'OpenAI',
    text: 'Une seule clé, 13 langues parlées.',
    keys: [{ name: 'EXPO_PUBLIC_OPENAI_API_KEY', label: 'Clé OpenAI', url: 'https://platform.openai.com/api-keys' }],
  },
  {
    id: 'doubao',
    title: 'Doubao',
    text: 'Fonctionne en Chine. Le chinois ou l\'anglais d\'un côté, avec votre voix clonée.',
    keys: [
      { name: 'EXPO_PUBLIC_BYTEPLUS_API_KEY', label: 'Clé BytePlus (Seed Speech)', url: 'https://console.byteplus.com/' },
      { name: 'EXPO_PUBLIC_DOUBAO_SPEAKER_ID', label: 'Identifiant de la voix clonée (speaker_id)', plain: true },
    ],
    settings: { doubaoVoiceKind: 'clone' }, // the only kind proven with this client; the voices of the list are in the settings
  },
  {
    id: 'mistral',
    title: 'Mistral',
    text: 'Une seule clé, hébergé en Europe. Voix en 9 langues.',
    keys: [{ name: 'EXPO_PUBLIC_MISTRAL_API_KEY', label: 'Clé Mistral', url: 'https://console.mistral.ai/api-keys' }],
  },
  {
    id: 'classic',
    title: 'Classique',
    text: 'Trois services et vos propres voix : le plus long à préparer.',
    keys: [
      { name: 'EXPO_PUBLIC_DEEPGRAM_API_KEY', label: 'Clé Deepgram', url: 'https://console.deepgram.com/' },
      { name: 'EXPO_PUBLIC_DEEPL_API_KEY', label: 'Clé DeepL', url: 'https://www.deepl.com/your-account/keys' },
      { name: 'EXPO_PUBLIC_ELEVENLABS_API_KEY', label: 'Clé ElevenLabs', url: 'https://elevenlabs.io/app/settings/api-keys' },
      { name: 'EXPO_PUBLIC_ELEVENLABS_VOICE_A', label: 'Voice ID ElevenLabs — langue A (gauche)', plain: true },
      { name: 'EXPO_PUBLIC_ELEVENLABS_VOICE_B', label: 'Voice ID ElevenLabs — langue B (droite)', plain: true },
    ],
  },
]);

export const onboardingService = (id) => ONBOARDING_SERVICES.find((s) => s.id === id) ?? ONBOARDING_SERVICES[0];

/**
 * Why this pair of languages cannot be used with this service (null: it can). `{ key, vars }` to translate.
 * Only what makes the service unusable: a language shown without a voice (Mistral) is not a problem.
 */
export function pairProblem(strategy, languages) {
  const label = (code) => getLanguage(code).label;
  if (languages.A === languages.B) return { key: 'Choisissez deux langues différentes.' };
  if (strategy === 'openai') {
    const bad = [languages.A, languages.B].filter((c) => !LIVE_OUTPUT_LANGUAGES.includes(c));
    if (bad.length) return { key: '{langs} : cette langue ne peut pas être parlée par OpenAI. Choisissez-en une autre, ou un autre service.', vars: { langs: bad.map(label).join(', ') } };
  }
  if (strategy === 'doubao') {
    const [a, b] = [doubaoCode(languages.A), doubaoCode(languages.B)];
    if (!a || !b) return { key: "{lang} n'est pas prise en charge par Doubao", vars: { lang: label(!a ? languages.A : languages.B) } };
    const problem = doubaoPairProblem(a, b);
    if (problem) return { key: problem };
  }
  return null;
}

/** What still keeps the user from starting: the first empty key, else the problem of the pair, else null. */
export function onboardingBlocker(strategy, languages, values) {
  const missing = onboardingService(strategy).keys.find((k) => !String(values[k.name] ?? '').trim());
  if (missing) return { key: 'Il manque : {what}', vars: { what: missing.label }, field: missing.name };
  return pairProblem(strategy, languages);
}
