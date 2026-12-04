import { ApiError, fetchWithRetry } from '../../utils/http.js';
import { looksIncomplete, isTierRefusal, restoreBlocks, serializeBlocks, dropRepeats, guardrailCategories, isGuardrail, chunkLevel, cutLongClause, forcedMessages, hasNoLetters, isModelRefusal, isVoiceRefusal, listVoiceCandidates, MISTRAL_INPUT_RATE, modelsForQuality, MISTRAL_STT_MODEL, MISTRAL_TTS_MODEL, base64ToBytes, decodeSpeech, endsSentence, handshakeRefusal, guessDeeplTarget, isFragment, languageFits, notesMessages, parseNotes, looksLikeSpeech, interpreterMessages, isEchoOfOutput, mintRealtimeToken, mistralVoiceLanguage, parseInterpretation, splitSentences } from '../../utils/mistral.js';
import { defaultTimers } from '../../utils/timers.js';
import { openSocket } from '../../utils/webProxy.js';

const MAX_PENDING = 600; // 60 s of audio: a slow start (token + socket took up to 10 s on a weak network) must not cost the first words
const MAX_ATTEMPTS = 8;
const PAUSE_AFTER_SENTENCE_MS = 200; // the text already ends like a sentence: a short pause is enough
const PAUSE_INCOMPLETE_MS = 1500; // the text stops on a word that cannot end a sentence (« and can I »): the rest is coming
const PAUSE_MID_SENTENCE_MS = 800; // no punctuation yet: wait for a real pause before cutting
const PAUSE_MID_SENTENCE_CJK_MS = 950; // Chinese / Japanese come with no punctuation and people hesitate: a longer pause before cutting keeps the sentence whole
const PAUSE_FRAGMENT_MS = 1400; // one or two words alone: wait a little for the rest of the sentence, then translate them anyway (3 s felt like a loss)
const QUIET_MS = 1500;
const NOTES_EVERY = 4; // sentences between two updates of the notes
const NOTES_MIN_GAP_MS = 90000; // 20 000 tokens a minute on some accounts: the notes must not eat the translations’ budget
const NOTES_KEEP_MS = 30 * 60000; // the notes of a conversation are still valid when the listening restarts within half an hour
const REQUEST_TIMEOUT_MS = 12000; // a request that takes longer is given up (a slow network must not freeze every sentence behind it)
const SLOW_VOICE_MS = 6000; // on a slow network a voice later than this is skipped (STALE_VOICE_MS otherwise)
const RATE_GAP_MS = 1100; // spacing between two requests once the plan's limit was hit
const MAX_PARALLEL_CHAT = 2; // more at once triggers the per-second limit of the plans, and one 429 then stalls every sentence behind it
const MAX_MODELS_PER_ROUND = 3;
const MODEL_ROUNDS = 2; // times every model is tried before giving up on a sentence
const ROUND_PAUSE_MS = 1500;
const STALE_VOICE_MS = 12000; // a sentence this old when its turn comes is shown without voice: 20 s of backlog helps nobody
const decodeText = (data) => {
  if (typeof data === 'string') return data;
  const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : data;
  if (typeof TextDecoder !== 'undefined') return new TextDecoder('utf-8').decode(bytes);
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return s;
};
const ECHO_WINDOW_MS = 25000; // what we spoke is kept this long to recognise it coming back into the microphone (see isEchoOfOutput)
const NO_TEXT_AFTER_SEC = 8; // audio sent without a single word back: say so in the journal
const NO_TEXT_VOICE_SEC = 5; // seconds of VOICE sent without a single word back: the transcription is mute, reconnect once

/**
 * ONE Mistral pipeline per turn, shared by the two direction sessions (A→B and B→A) of the engine:
 *   microphone → Voxtral realtime transcription (a single WebSocket) → sentences
 *   → Mistral Small: which language is it (A or B) and its translation (one JSON answer)
 *   → the session of that direction gets the texts, and Voxtral TTS speaks the translation.
 * Sentences are processed concurrently but delivered in order. Our own voice coming back into the microphone (no earphones)
 * is recognised by its text and ignored.
 *
 * @param {object} opts
 * @param {string} opts.apiKey
 * @param {string} opts.baseUrl  https://api.mistral.ai
 * @param {string} opts.wsUrl  wss://api.mistral.ai/v1/audio/transcriptions/realtime
 * @param {(code: string) => string} opts.languageName
 */
/** The answer is one short sentence: asking for 500 tokens whatever the sentence reserves tokens the plan counts (20 000 a minute on some accounts). */
function maxTokensFor(messages) {
  const text = String(messages?.[messages.length - 1]?.content ?? '');
  return Math.min(400, Math.max(120, Math.ceil(text.length * 2.2) + 60));
}

export default class MistralLiveHub {
  /** model → time until which it is known to be refused or limited (shared by the hubs of every turn). */
  static blockedUntil = new Map();
  /** Called with the entries to keep (see serializeBlocks) each time the memory of refused models changes: the phone keeps it between launches. */
  static onBlocksChange = null;

  /** Load what the phone kept: models refused by this account stay left alone after a restart (the tier refusal came back at EVERY start). */
  static restoreBlocks(raw, now = Date.now()) {
    for (const [model, until] of restoreBlocks(raw, now)) if (!(MistralLiveHub.blockedUntil.get(model) > until)) MistralLiveHub.blockedUntil.set(model, until);
  }
  /** The last notes found about the conversation: { text, at }. */
  static sharedNotes = null;

  constructor({ apiKey, baseUrl, wsUrl, languageName = (c) => c, timers = defaultTimers, WebSocketImpl, fetchImpl, quietMs = QUIET_MS, now = Date.now, fallbackSpeak = null, preferFallback = false, quality = 'best', glossary = '', autoContext = true, lowBandwidth = false, deepl = null, translator = 'auto', deeplCode = (c) => c, voiceChoice = {}, voiceTimeoutMs = 10000 }) {
    Object.assign(this, { voiceTimeoutMs, voiceChoice, apiKey, baseUrl, wsUrl, languageName, timers, quietMs, now, fallbackSpeak, preferFallback, userGlossary: glossary, autoContext });
    this.models = modelsForQuality(quality); // the translation models, best first or fastest first // preferFallback: the other voice speaks EVERY language (e.g. one's own cloned voice) // fallbackSpeak(text, target) → { samples, rate } | null: another voice for the languages Mistral cannot speak
    this.WebSocketImpl = WebSocketImpl ?? globalThis.WebSocket;
    this.fetchImpl = fetchImpl ?? ((...args) => fetch(...args));
    this.createdAt = this.now();
    this.sessions = [];
    this.ws = null;
    this.ready = false;
    this.pending = [];
    this.buffer = '';
    this.pauseTimer = null;
    this.tail = Promise.resolve();
    this.lately = []; // sentences queued lately (to stop a transcription that loops)
    this.recent = []; // what we spoke lately: { at, text }
    this.voices = new Map(); // language → Promise<candidate voices>
    this.goodVoice = new Map(); // language → the voice id that worked
    this.failures = 0; // sentences in a row that could not be translated
    this.llmIndex = 0; // which model of MISTRAL_LLM_MODELS translates
    // Notes found by the model itself (topic, names, terms): kept for the next turns of the same conversation.
    const shared = MistralLiveHub.sharedNotes;
    this.autoNotes = shared && this.now() - shared.at < NOTES_KEEP_MS ? shared.text : '';
    this.heard = []; // { source, translation } of the last sentences, to update the notes
    this.sinceNotes = 0;
    this.lastNotesAt = 0;
    this.updatingNotes = false;
    this.textTail = Promise.resolve(); // the translations are SHOWN in order as soon as they are ready, before their voice
    this.lowBandwidth = lowBandwidth;
    // DeepL as the translator: always (translator 'deepl') or as the way out when Mistral refuses the sentence (translator 'auto').
    this.deepl = translator === 'mistral' ? null : deepl;
    this.translatorMode = translator;
    this.deeplCode = deeplCode; // app language → the code DeepL answers with (« detected_source_language »)
    this.deeplFallbackNoted = false;
    this.requestTimeoutMs = lowBandwidth ? REQUEST_TIMEOUT_MS * 2 : REQUEST_TIMEOUT_MS; // low bandwidth: more patience
    this.slow = false; // the network is slow: shorter patience for the voices, no background notes
    this.slowStreak = 0;
    this.fastStreak = 0;
    this.limitedStreak = 0; // sentences in a row refused by the account's rate limit
    this.limitWarned = false;
    this.context = []; // the last sentences heard (source text), given to the translator for context
    this.lastVoiceAt = 0; // last microphone chunk that held a voice (to measure the delay after the last word)
    this.lastFrom = 'A'; // language of the previous sentence (numbers have none of their own)
    this.noVoiceNoted = new Set();
    this.closing = false;
    this.dead = false;
    this.attempts = 0;
    this.lastMessageAt = 0;
    this.sawText = 0;
    this.events = 0; // events received (the first ones are copied to the journal)
    this.sentBytes = 0;
    this.voicedBytes = 0; // of which with a voice in it
    this.peak = 0; // loudest chunk sent
    this.silentRetried = false;
    this.silentNoted = false;
    this.mode = 'token'; // how the socket authenticates: a short-lived token (documented), or the key as a header
    this.connecting = false;
  }

  addSession(session) {
    if (!this.sessions.includes(session)) this.sessions.push(session);
    // A hub opened ahead of time (see `usable`) is already connected: the session starts listening at once.
    if (this.ready) {
      session.onStatus?.('open');
      session.status = 'open';
      this.warmVoices();
    }
  }

  /**
   * A hub opened ahead of the tap that the next turn should take over: ready (token and socket done), or still connecting
   * (taking it over saves what was already spent; replacing it started everything again, which a quick second tap did).
   */
  claimable(maxReadyAgeMs = 60000, maxConnectingMs = 15000) {
    if (this.dead || this.closing) return false;
    if (this.ready) return this.usable(maxReadyAgeMs);
    return this.now() - this.createdAt <= maxConnectingMs && (this.connecting || !!this.ws);
  }

  /** A hub connected ahead of the tap (no session yet) that can still take the next turn: token and socket are already done. */
  usable(maxAgeMs = 60000) {
    return !this.dead && !this.closing && !!this.ws && this.ready && this.now() - (this.readyAt ?? 0) <= maxAgeMs;
  }

  get lead() {
    return this.sessions[0];
  }

  note(text) {
    this.lead?.onNote?.(text);
  }

  /** Something the user must know (shown once, without stopping the turn). */
  warn(text) {
    this.note(text);
    this.lead?.onWarning?.(text);
  }

  setStatus(status) {
    this.status = status;
    this.sessions.forEach((s) => (s.status = status));
    this.lead?.onStatus?.(status);
  }

  // ───────────── transcription ─────────────

  async connect() {
    // A reconnection that was waiting when the turn ended (close / abort) must not open a socket nobody will close.
    if (this.dead || this.closing || this.ws || this.connecting) return;
    this.timers.clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.connecting = true;
    const startedAt = this.now();
    let token = null;
    if (this.mode === 'token') {
      try {
        token = await mintRealtimeToken({ baseUrl: this.baseUrl, apiKey: this.apiKey, fetchImpl: this.fetchImpl });
      } catch (error) {
        if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
          this.connecting = false;
          return this.fail(error);
        }
        this.note(`Mistral live : jeton temps réel indisponible (${error?.message ?? error}) → connexion avec la clé`);
        this.mode = 'header';
      }
    }
    this.connecting = false;
    const mintedMs = this.now() - startedAt;
    if (this.dead || this.closing || this.ws) return; // closed while the token was asked: no socket afterwards
    let ws;
    try {
      const url = `${this.wsUrl}?model=${encodeURIComponent(MISTRAL_STT_MODEL)}`;
      ws = token ? new this.WebSocketImpl(url, ['realtime', token]) : openSocket(this.WebSocketImpl, url, { headers: { Authorization: `Bearer ${this.apiKey}` } });
      ws.binaryType = 'arraybuffer';
    } catch (error) {
      return this.lost(String(error?.message ?? error).replace(this.apiKey ?? '', '…'));
    }
    this.ws = ws;
    ws.onopen = () => this.note(`Mistral live : socket ouvert (${token ? 'jeton' : 'clé en en-tête'}) · jeton ${mintedMs} ms, connexion ${this.now() - startedAt - mintedMs} ms`);
    ws.onmessage = (e) => {
      if (this.ws !== ws) return;
      this.lastMessageAt = Date.now();
      let raw;
      let msg;
      try {
        raw = decodeText(e.data);
        msg = JSON.parse(raw);
      } catch {
        this.note(`Mistral live : message illisible « ${String(raw ?? '').slice(0, 100)} »`);
        return;
      }
      if (this.events++ < 4 && msg.type !== 'transcription.text.delta') this.note(`Mistral live : reçu ${JSON.stringify(msg).slice(0, 400)}`);
      this.onEvent(msg);
    };
    ws.onerror = (e) => {
      if (this.ws === ws && e?.message) this.note(`Mistral live : erreur socket « ${String(e.message).replace(this.apiKey ?? '', '…').slice(0, 140)} »`);
    };
    ws.onclose = (e) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.ready = false;
      if (this.closing || this.dead) return this.finishClose();
      if (!this.sessions.length) {
        this.dead = true; // opened ahead of time and nobody took it: the server closed it, the next turn opens its own
        return;
      }
      const reason = String(e?.reason ?? '').replace(this.apiKey ?? '', '…');
      this.note(`Mistral live : socket fermé (${e?.code ?? '?'} ${reason})`);
      const refused = handshakeRefusal(reason);
      if (refused) {
        // The server refused the handshake: retrying the same thing cannot help. A refused token is tried once with the key itself.
        if (token && this.mode === 'token') {
          this.mode = 'header';
          this.note(`Mistral live : connexion refusée avec le jeton (${refused.status}) → essai avec la clé en en-tête`);
          return this.connect();
        }
        return this.fail(new ApiError('Mistral', refused.status, `transcription refusée (${reason})`));
      }
      if (e?.code === 1008 || e?.code === 4001 || e?.code === 4003) return this.fail(new ApiError('Mistral', 401, reason || 'clé refusée'));
      this.lost(`${e?.code ?? ''} ${reason}`.trim());
    };
  }

  send(message) {
    try {
      this.ws?.send(JSON.stringify(message));
    } catch {}
  }

  onEvent(msg) {
    switch (msg.type) {
      case 'session.created':
        this.ready = true;
        this.readyAt = this.now();
        this.attempts = 0;
        this.send({ type: 'session.update', session: { audio_format: { encoding: 'pcm_s16le', sample_rate: MISTRAL_INPUT_RATE } } });
        this.setStatus('open');
        this.pending.splice(0).forEach((audio) => this.send({ type: 'input_audio.append', audio }));
        this.warmVoices();
        return;
      case 'transcription.text.delta':
        if (typeof msg.text === 'string' && msg.text) this.onDelta(msg.text);
        return;
      case 'transcription.done':
        this.flushBuffer();
        if (this.closing) this.finishClose();
        return;
      case 'error': {
        const detail = msg.error?.message ?? msg.message ?? JSON.stringify(msg).slice(0, 200);
        this.fail(new ApiError('Mistral', /unauthori|api key|credential|forbidden|invalid.*key/i.test(String(detail)) ? 401 : 500, String(detail)));
        return;
      }
      case 'session.updated':
      case 'transcription.language':
      case 'transcription.segment':
        return;
      default:
        this.note(`Mistral live : événement « ${msg.type} » ${JSON.stringify(msg).slice(0, 140)}`);
    }
  }

  onDelta(text) {
    if (this.sawText++ < 3) this.note(`Mistral live : texte reçu « ${text.replace(/\n/g, ' ').slice(0, 60)} »`);
    this.buffer += text;
    const { sentences, rest } = splitSentences(this.buffer);
    this.buffer = rest;
    sentences.forEach((s) => this.enqueue(s));
    // Someone who never stops: cut the run of words (at a comma when there is one) instead of waiting for a full stop.
    for (let cut = cutLongClause(this.buffer); cut; cut = cutLongClause(this.buffer)) {
      this.enqueue(cut.head);
      this.buffer = cut.rest;
    }
    this.timers.clearTimeout(this.pauseTimer);
    if (this.buffer.trim()) {
      this.pauseTimer = this.timers.setTimeout(() => this.flushBuffer(), endsSentence(this.buffer) ? PAUSE_AFTER_SENTENCE_MS : isFragment(this.buffer) || looksIncomplete(this.buffer) ? PAUSE_INCOMPLETE_MS : /[぀-ヿ㐀-鿿가-힯]/u.test(this.buffer) ? PAUSE_MID_SENTENCE_CJK_MS : PAUSE_MID_SENTENCE_MS);
    }
  }

  flushBuffer() {
    this.timers.clearTimeout(this.pauseTimer);
    const text = this.buffer.trim();
    this.buffer = '';
    if (text.length >= 2) this.enqueue(text);
  }

  /** @param {string} base64Pcm16  16 kHz mono PCM16 */
  sendAudio(base64Pcm16) {
    if (this.dead || this.closing) return;
    const bytes = (base64Pcm16.length * 3) / 4;
    const level = chunkLevel(base64Pcm16);
    this.sentBytes += bytes;
    if (level > this.peak) this.peak = level;
    if (level > 0.08) {
      this.lastVoiceAt = this.now();
      this.voicedBytes += bytes;
    }
    if (this.sawText === 0 && this.ready) {
      // Voice went in and not a single word came back: the socket may be dead or stale (opened ahead, then the phone slept):
      // open a fresh one, once, keeping what is waiting to be sent.
      if (!this.silentRetried && this.voicedBytes / 32000 >= NO_TEXT_VOICE_SEC) {
        this.silentRetried = true;
        this.note(`Mistral live : aucun texte reçu après ${NO_TEXT_VOICE_SEC} s de voix envoyée (crête ${this.peak.toFixed(2)}) : la transcription ne répond pas → nouvelle connexion`);
        const old = this.ws;
        this.ws = null;
        this.ready = false;
        try {
          old?.close();
        } catch {}
        this.lost('transcription muette');
      } else if (!this.silentNoted && this.sentBytes / 32000 >= NO_TEXT_AFTER_SEC) {
        this.silentNoted = true;
        this.note(`Mistral live : aucun texte reçu après ${NO_TEXT_AFTER_SEC} s d'audio envoyé, dont ${(this.voicedBytes / 32000).toFixed(1)} s avec une voix (crête du micro ${this.peak.toFixed(2)})${this.voicedBytes / 32000 < 1 ? ' : le micro n\'a presque rien entendu (parole trop faible ou trop loin)' : ''}`);
      }
    }
    if (!this.ready) {
      this.pending.push(base64Pcm16);
      if (this.pending.length > MAX_PENDING) this.pending.shift();
      return;
    }
    this.send({ type: 'input_audio.append', audio: base64Pcm16 });
  }

  lost(reason) {
    if (this.dead || this.closing) return;
    if (++this.attempts > MAX_ATTEMPTS) return this.fail(new ApiError('Mistral', 0, `connexion perdue (${reason})`));
    this.setStatus(`reconnecting (${reason || 'perdue'})`);
    this.timers.clearTimeout(this.retryTimer);
    this.retryTimer = this.timers.setTimeout(() => {
      this.retryTimer = null;
      this.connect();
    }, Math.min(5000, 400 * this.attempts));
  }

  fail(error) {
    if (this.dead) return;
    this.dead = true;
    this.setStatus('failed');
    this.abort();
    this.lead?.onError?.(error);
  }

  // ───────────── sentences: language, translation, voice ─────────────

  /** The pair of the conversation: A = what the first direction hears, B = what it speaks. */
  get pair() {
    const first = this.sessions[0];
    return first ? { a: first.source, b: first.target } : null;
  }

  enqueue(raw) {
    if (this.dead) return;
    // A transcription stuck on one word repeats it endlessly: keep it twice at most, and when it goes on, restart the listening.
    const filtered = dropRepeats(raw, this.lately, this.now());
    const text = filtered.text;
    if (filtered.looping) this.noteLoop();
    if (!text) return;
    // Is the speaker silent as the sentence becomes ready? Then the delay AFTER THE LAST WORD can be measured.
    const readyAt = this.now();
    const meta = { speechEnd: this.lastVoiceAt && readyAt - this.lastVoiceAt >= 250 ? this.lastVoiceAt : null, queuedAt: readyAt };
    // The translated TEXT is shown as soon as it exists (in order), the voice follows when it is ready: on a slow network the
    // reader is not kept waiting for the voice, which is the slowest and heaviest step.
    let showText;
    const textReady = new Promise((resolve) => {
      showText = resolve;
    });
    meta.onTranslated = (result) => showText(result);
    const job = this.process(text, meta).then((result) => {
      if (result) {
        this.failures = 0;
        this.limitedStreak = 0;
      }
      return result;
    }).catch((error) => {
      if (isGuardrail(error)) {
        // The moderation of the Mistral account blocked this sentence: a content matter, not a broken key. Skipped, the turn goes on.
        this.note(`Mistral live : phrase bloquée par la modération de votre compte Mistral (${guardrailCategories(error.detail)}) « ${text.slice(0, 50)} » — à régler dans la console Mistral (garde-fous)`);
        return null;
      }
      if (error instanceof ApiError && (error.status === 401 || error.status === 403)) this.fail(error);
      else {
        this.note(`Mistral live : phrase abandonnée (${error?.message ?? error})`);
        if (error?.timeout) {
          // A slow network is not a broken app either: the sentence is lost, the next ones may pass, and the slow mode starts.
          this.noteNetwork(99999);
          return null;
        }
        if (error?.status === 429) {
          // The plan's rate limit is not a broken app: keep listening (the next sentences go through once the window passes) and
          // slow the requests down, instead of stopping the turn with an alert in the middle of a conversation.
          this.slowDown();
          // Everything refused for several sentences, with no burst of ours to blame: the account itself is out of quota.
          if (++this.limitedStreak >= 3 && !this.limitWarned) {
            this.limitWarned = true;
            this.warn('Mistral refuse toutes les demandes (« Rate limit exceeded ») : la limite ou le quota de votre compte est atteint. Vérifiez votre usage et vos limites sur console.mistral.ai, ou choisissez un autre service dans ⚙︎ (Doubao en appui sur une zone, OpenAI, Gemini). L\'écoute continue : les phrases passeront dès que la limite sera levée.');
          }
          return null;
        }
        // Several in a row: the user must be told (a silent screen looks like a broken app), not left waiting.
        if (++this.failures >= 3) this.fail(new ApiError('Mistral', error?.status || 0, `${error?.detail || error?.message || error}${error?.status === 429 ? ' — limite de débit de votre formule Mistral : vérifiez vos limites sur console.mistral.ai (la formule gratuite est très limitée)' : ''}`));
      }
      return null;
    });
    job.then(() => showText(null), () => showText(null)); // nothing to show (ignored, dropped or failed): do not block the next texts
    this.textTail = this.textTail.then(() => textReady).then((result) => result && this.showText(result));
    this.tail = this.tail.then(() => job).then((result) => result && this.deliver(result));
  }

  noteLoop() {
    const at = this.now();
    this.loopHits = (this.loopHits ?? []).filter((t) => at - t < 15000);
    this.loopHits.push(at);
    if (this.loopHits.length < 6 || at - (this.lastLoopReset ?? 0) < 30000) return;
    this.lastLoopReset = at;
    this.loopHits = [];
    this.buffer = '';
    this.note('Mistral live : la transcription répète le même mot en boucle → répétitions ignorées, écoute relancée');
    this.ws?.close(); // reconnects by itself (onclose → lost)
  }

  /** The translation is displayed (and the delay until it is known is measured). */
  showText(result) {
    if (this.dead || result.textShown) return;
    result.textShown = true;
    result.session.onInputText(`${result.input} `);
    result.session.onOutputText(`${result.output} `);
    const afterLastWord = result.speechEnd ? this.now() - result.speechEnd : null;
    result.session.onTiming?.(afterLastWord ?? this.now() - result.startedAt);
  }

  /** What the translator is told about the conversation: what the user typed, then what was found by itself. */
  get glossary() {
    return [this.userGlossary, this.autoContext ? this.autoNotes : ''].filter((x) => x && String(x).trim()).join(' | ');
  }

  /** Every few sentences, in the background (never in the way of a translation), ask a model to update the notes of the conversation. */
  maybeUpdateNotes() {
    if (!this.autoContext || this.updatingNotes || this.dead || this.closing) return;
    if (this.sinceNotes < NOTES_EVERY || this.now() - this.lastNotesAt < NOTES_MIN_GAP_MS) return;
    if (this.gapMs || this.slow) return; // the plan's limit was hit, or the network is slow: the translations come first
    this.updatingNotes = true;
    this.sinceNotes = 0;
    this.lastNotesAt = this.now();
    this.updateNotes()
      .catch(() => {})
      .finally(() => {
        this.updatingNotes = false;
      });
  }

  async updateNotes() {
    const pair = this.pair;
    if (!pair) return;
    // A small, quick model is enough (and keeps the large ones for the translations): the first of the fast list not known to be limited.
    const now = this.now();
    const model = modelsForQuality('fast').find((m) => !(MistralLiveHub.blockedUntil.get(m) > now)) ?? modelsForQuality('fast')[0];
    const chat = await this.post('/v1/chat/completions', {
      model,
      temperature: 0,
      max_tokens: 300,
      response_format: { type: 'json_object' },
      messages: notesMessages({ a: this.languageName(pair.a), b: this.languageName(pair.b), exchanges: this.heard.slice(-10), previous: this.autoNotes }),
    }, { retries: 0 });
    const notes = parseNotes(chat?.choices?.[0]?.message?.content);
    if (!notes) return;
    this.autoNotes = notes;
    MistralLiveHub.sharedNotes = { text: notes, at: this.now() };
    this.note(`Mistral live : contexte détecté « ${notes.slice(0, 160)}${notes.length > 160 ? '…' : ''} »`);
  }

  /** After a 429 the requests are spaced out for a while (the plans allow about one per second, and a sentence needs two). */
  slowDown() {
    if (!this.gapMs) this.note('Mistral live : limite de débit atteinte : les requêtes sont espacées pendant 90 s (formule limitée — voir console.mistral.ai)');
    this.gapMs = RATE_GAP_MS;
    this.slowUntil = this.now() + 90000;
  }

  async pace() {
    if (this.gapMs && this.now() > (this.slowUntil ?? 0)) this.gapMs = 0;
    if (!this.gapMs) return;
    const slot = Math.max(this.now(), this.nextSlot ?? 0);
    this.nextSlot = slot + this.gapMs;
    const wait = slot - this.now();
    if (wait > 0) await new Promise((resolve) => this.timers.setTimeout(resolve, wait));
  }

  async post(path, body, { retries = 2 } = {}) {
    await this.pace();
    const request = fetchWithRetry(
      'Mistral',
      () => this.fetchImpl(`${this.baseUrl}${path}`, { method: 'POST', headers: { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
      { retries, baseDelayMs: 1000 }, // the plans have per-second limits: wait a second before asking again
    );
    return this.withTimeout(request.then((res) => res.json()));
  }

  /** A very slow network can leave a request hanging for a minute with every sentence behind it: give up after a while. */
  async withTimeout(request, service = 'Mistral') {
    let timer;
    const limit = new Promise((_, reject) => {
      timer = this.timers.setTimeout(() => {
        const error = new ApiError(service, 0, `délai dépassé (${Math.round(this.requestTimeoutMs / 1000)} s) : réseau trop lent`);
        error.timeout = true;
        reject(error);
      }, this.requestTimeoutMs);
    });
    request.catch(() => {}); // the abandoned request may still fail later: nobody listens
    try {
      return await Promise.race([request, limit]);
    } finally {
      this.timers.clearTimeout(timer);
    }
  }

  /**
   * DeepL: no language identification by an LLM. The sentence is translated with source auto-detection towards the most likely
   * language; DeepL says what it detected, which tells the direction (and a third language, translated for person A).
   */
  async translateWithDeepl(text, pair) {
    const code = (c) => this.deeplCode(c);
    const count = (chars) => pair && this.sessions[0]?.onUsage?.({ deeplChars: chars });
    if (hasNoLetters(text)) {
      // A number: no language of its own, the one of the previous sentence.
      const from = this.lastFrom === 'B' ? 'B' : 'A';
      const r = await this.withTimeout(Promise.resolve().then(() => this.deepl.translateAuto(text, from === 'A' ? pair.b : pair.a)), 'DeepL');
      count(text.length);
      return { from, text: r.text, third: false };
    }
    const first = guessDeeplTarget(text, pair.a, pair.b);
    const r1 = await this.withTimeout(Promise.resolve().then(() => this.deepl.translateAuto(text, first)), 'DeepL');
    count(text.length);
    const detected = String(r1.detected || '').toUpperCase();
    const isA = detected === code(pair.a);
    const isB = detected === code(pair.b);
    const want = isA ? pair.b : pair.a; // from A → B, from B or a third language → A
    let out = r1.text;
    if (first !== want) {
      out = (await this.withTimeout(Promise.resolve().then(() => this.deepl.translateAuto(text, want)), 'DeepL')).text;
      count(text.length);
    }
    return { from: isA ? 'A' : isB ? 'B' : 'other', text: out, third: !isA && !isB };
  }

  async process(text, meta = {}) {
    const pair = this.pair;
    if (!pair) return null;
    if (isEchoOfOutput(text, this.recent, this.now())) {
      this.note(`Mistral live : écho de la voix traduite ignoré (« ${text.slice(0, 50)} »)`);
      return null;
    }
    const t0 = this.now();
    let verdict = null;
    let viaDeepl = this.translatorMode === 'deepl' && !!this.deepl;
    if (!viaDeepl) {
      try {
        const chat = await this.interpret(interpreterMessages({ a: this.languageName(pair.a), b: this.languageName(pair.b), text, context: this.context.slice(-3), glossary: this.glossary }));
        verdict = parseInterpretation(chat?.choices?.[0]?.message?.content);
      } catch (error) {
        // Mistral refuses (limits per model, a model not in the subscription…): DeepL translates this sentence instead of losing it.
        if (!this.deepl || !(isModelRefusal(error) || isGuardrail(error) || error?.timeout)) throw error;
        viaDeepl = true;
        if (!this.deeplFallbackNoted) {
          this.deeplFallbackNoted = true;
          this.note(`Mistral live : Mistral refuse la traduction (${error.status ?? 'délai'}) : DeepL traduit à la place`);
        }
      }
    }
    this.context.push(text);
    if (this.context.length > 6) this.context.shift();
    if (viaDeepl) verdict = await this.translateWithDeepl(text, pair);
    if (!viaDeepl && verdict.from === 'other' && hasNoLetters(text)) {
      // A counting, a number: no word tells the language, so it is the one of the previous sentence (the same speaker goes on).
      const from = this.lastFrom === 'B' ? pair.b : pair.a;
      const to = this.lastFrom === 'B' ? pair.a : pair.b;
      const forced = await this.interpret(forcedMessages({ from: this.languageName(from), to: this.languageName(to), text, glossary: this.glossary }));
      const answer = parseInterpretation(forced?.choices?.[0]?.message?.content);
      if (answer.text) verdict = { from: this.lastFrom, text: answer.text };
    }
    if (!viaDeepl && verdict.from === 'other' && !verdict.text && !hasNoLetters(text) && looksLikeSpeech(text)) {
      // The small models answer « other » with an empty text for English in a French↔Chinese pair: translate it for person A anyway.
      const third = await this.interpret(forcedMessages({ from: 'the language of the sentence', to: this.languageName(pair.a), text, glossary: this.glossary }));
      const answer = parseInterpretation(third?.choices?.[0]?.message?.content);
      const same = answer.text.replace(/\W+/g, '').toLowerCase() === text.replace(/\W+/g, '').toLowerCase();
      if (answer.text && !same && languageFits(answer.text, pair.a)) verdict = { from: 'other', text: answer.text, third: true };
    }
    if (!viaDeepl && verdict.from === 'other' && !verdict.text && !hasNoLetters(text) && !looksLikeSpeech(text)) {
      // One or two words (« Hello », « 谢谢 », « Merci ») make the small models answer « other »: translate them anyway, towards the other
      // language of the pair (the model tells nothing about which one it is, so try A first: a word that comes back unchanged is B's).
      for (const [from, to, side] of [[pair.b, pair.a, 'B'], [pair.a, pair.b, 'A']]) {
        const forced = await this.interpret(forcedMessages({ from: this.languageName(from), to: this.languageName(to), text, glossary: this.glossary }));
        const answer = parseInterpretation(forced?.choices?.[0]?.message?.content);
        const same = answer.text.replace(/\W+/g, '').toLowerCase() === text.replace(/\W+/g, '').toLowerCase();
        if (answer.text && !same && languageFits(answer.text, to)) {
          verdict = { from: side, text: answer.text };
          this.note(`Mistral live : mot isolé traduit (${from} → ${to}) « ${text.slice(0, 40)} »`);
          break;
        }
      }
    }
    const llmMs = this.now() - t0;
    if (verdict.from !== 'other') this.lastFrom = verdict.from;
    let thirdLanguage = false;
    if (verdict.from === 'other' && verdict.third && !hasNoLetters(text)) {
      // Speech in a third language (English in a French↔Chinese pair): translated for person A only.
      thirdLanguage = true;
      this.note(`Mistral live : langue tierce, traduite vers ${pair.a} seulement « ${text.slice(0, 50)} »`);
    } else if (verdict.from === 'other') {
      this.note(`Mistral live : phrase ignorée (ni ${pair.a} ni ${pair.b}, ou pas de la parole) « ${text.slice(0, 50)} »`);
      return null;
    }
    if (verdict.from !== 'other' || thirdLanguage) {
      // The small models sometimes « translate » Chinese into Chinese (or mix both languages): ask again, explicitly, then drop it.
      const toCode = thirdLanguage ? pair.a : verdict.from === 'A' ? pair.b : pair.a;
      if (!languageFits(verdict.text, toCode)) {
        const fromCode = thirdLanguage ? null : verdict.from === 'A' ? pair.a : pair.b;
        this.note(`Mistral live : traduction dans la mauvaise langue (« ${verdict.text.slice(0, 40)} ») : nouvel essai vers ${toCode}`);
        if (viaDeepl) return null; // DeepL does not answer in the wrong language: nothing to ask again
        const again = await this.interpret(forcedMessages({ from: fromCode ? this.languageName(fromCode) : 'the language of the sentence', to: this.languageName(toCode), text, glossary: this.glossary }));
        const answer = parseInterpretation(again?.choices?.[0]?.message?.content);
        if (answer.text && languageFits(answer.text, toCode)) verdict = { ...verdict, text: answer.text };
        else {
          this.note(`Mistral live : phrase abandonnée, la traduction reste dans la mauvaise langue « ${text.slice(0, 40)} »`);
          return null;
        }
      }
    }
    const session = thirdLanguage ? this.sessions.find((s) => s.target === pair.a) : this.sessions.find((s) => s.source === (verdict.from === 'A' ? pair.a : pair.b));
    if (!session) return null; // one direction only (tap mode) and the sentence is in the language it already speaks
    this.recent.push({ at: this.now(), text: verdict.text });
    this.recent = this.recent.filter((r) => r.at >= this.now() - ECHO_WINDOW_MS); // isEchoOfOutput looks no further back
    this.heard.push({ source: text, translation: verdict.text });
    if (this.heard.length > 12) this.heard.shift();
    this.sinceNotes++;
    this.maybeUpdateNotes();
    const result = { session, input: text, output: verdict.text, samples: null, rate: 24000, llmMs, ttsMs: 0, startedAt: t0, speechEnd: meta.speechEnd, queuedAt: meta.queuedAt ?? t0 };
    meta.onTranslated?.(result); // the text can be shown now, the voice comes after
    const language = mistralVoiceLanguage(session.target);
    // Another voice (ElevenLabs) speaks the languages Mistral cannot — or every language when the user asked for it (own cloned voice).
    if (this.fallbackSpeak && (!language || this.preferFallback)) {
      const t2 = this.now();
      try {
        // No answer is worse than a refusal: a voice request that hangs left every sentence of the turn without sound and without a word in the journal.
        let timer;
        const limit = new Promise((_, reject) => {
          timer = this.timers.setTimeout(() => reject(Object.assign(new Error(`pas de réponse en ${Math.round(this.voiceTimeoutMs / 1000)} s (réseau ou service)`), { voiceTimeout: true })), this.voiceTimeoutMs);
        });
        const asking = this.fallbackSpeak(verdict.text, session.target);
        asking.catch(() => {}); // abandoned on time-out: nobody listens any more
        let spoken;
        try {
          spoken = await Promise.race([asking, limit]);
        } finally {
          this.timers.clearTimeout(timer);
        }
        if (spoken?.samples?.length) {
          if (!this.noVoiceNoted.has(session.target)) {
            this.noVoiceNoted.add(session.target);
            this.note(`Mistral live : voix ElevenLabs en « ${session.target} »${language ? ' (choisie dans les réglages)' : ' (pas de voix Mistral dans cette langue)'}`);
          }
          result.samples = spoken.samples;
          result.rate = spoken.rate;
          result.ttsMs = this.now() - t2;
          return result;
        }
      } catch (error) {
        if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
          this.note(`Mistral live : voix ElevenLabs refusée (${error.status}) : vérifiez la clé ElevenLabs`);
        } else this.note(`Mistral live : voix ElevenLabs indisponible pour cette phrase (${error?.message ?? error})`);
      }
      if (!language) return result; // no Mistral voice to fall back on: the text only
    }
    if (!language) {
      if (!this.noVoiceNoted.has(session.target)) {
        this.noVoiceNoted.add(session.target);
        this.note(`Mistral live : pas de voix en « ${session.target} » (9 langues seulement) : traduction affichée sans voix — ajoutez une clé ElevenLabs et deux voix dans ⚙︎ pour entendre ces langues`);
      }
      return result;
    }
    const t1 = this.now();
    try {
      const speech = await this.speak(language, verdict.text);
      if (!speech) {
        this.note(`Mistral live : aucune voix utilisable pour « ${language} » : texte seulement`);
        return result;
      }
      const decoded = decodeSpeech(base64ToBytes(String(speech.audio_data ?? '')));
      result.samples = decoded.samples;
      result.rate = decoded.sampleRate;
      session.onUsage?.({ mistralTtsChars: verdict.text.length });
    } catch (error) {
      if (isGuardrail(error)) this.note(`Mistral live : voix bloquée par la modération (${guardrailCategories(error.detail)}) : texte seulement pour cette phrase`);
      else if (error instanceof ApiError && (error.status === 401 || error.status === 403)) throw error;
      if (error?.status === 429) this.slowDown();
      if (!isGuardrail(error)) this.note(`Mistral live : voix indisponible pour cette phrase (${error?.message ?? error})`);
    }
    result.ttsMs = this.now() - t1;
    return result;
  }

  /** The translation call; a model that is rate-limited or refused for this account is replaced by the next one (and remembered). */
  async interpret(messages) {
    await this.acquireChat();
    try {
      let refusal = null;
      for (let round = 0; round < MODEL_ROUNDS; round++) {
        let tried = 0;
        // The models paused after a refusal are left alone until their pause is over (the memory is shared by every turn: without it
        // each start asked again the model refused a minute before). When all of them are paused nothing is asked: the sentence is
        // given up at once, which spares the quota and the user's patience.
        const now = this.now();
        const available = this.models.map((model, index) => ({ model, index })).filter(({ model }) => !(MistralLiveHub.blockedUntil.get(model) > now));
        if (!available.length) throw refusal ?? this.lastRefusal ?? new ApiError('Mistral', 429, 'tous les modèles sont en pause après un refus (limite de débit)');
        if (round > 0) await new Promise((resolve) => this.timers.setTimeout(resolve, ROUND_PAUSE_MS)); // let the per-second window pass
        for (const { model, index } of available) {
          try {
            // No wait-and-retry on the same model: a 429 moves to the next one at once (the first version waited up to 5 s per
            // model and a single sentence could take 33 s, with the whole queue behind it).
            const chat = await this.post('/v1/chat/completions', { model, temperature: 0, max_tokens: maxTokensFor(messages), response_format: { type: 'json_object' }, messages }, { retries: 0 });
            if (index !== this.llmIndex) {
              this.llmIndex = index;
              this.note(`Mistral live : traduction avec le modèle « ${model} »`);
            }
            return chat;
          } catch (error) {
            if (!isModelRefusal(error)) throw error;
            // The limits are per model: 429 = this model for a minute (its tokens a minute or its requests a second), 404/403 = this
            // account cannot use it, much longer. The next model is asked at once; the reason is written once so the journal says why.
            // With DeepL as the way out, a limited model is left alone longer (5 min): asking again every minute wasted three requests
            // and slowed everything down (spacing of 1.1 s) for nothing, the sentences being translated by DeepL meanwhile.
            const pause = error.status === 429 ? (this.deepl ? 5 * 60000 : 60000) : isTierRefusal(error) ? 6 * 3600000 : 30 * 60000;
            const until = this.now() + pause;
            if (!(MistralLiveHub.blockedUntil.get(model) > this.now())) this.note(`Mistral live : modèle « ${model} » refusé (${error.status} : ${String(error.detail ?? '').replace(/\s+/g, ' ').slice(0, 110)}) → ${Math.round(pause / 60000)} min de pause pour ce modèle`);
            MistralLiveHub.blockedUntil.set(model, until);
            try {
              MistralLiveHub.onBlocksChange?.(serializeBlocks(MistralLiveHub.blockedUntil, this.now()));
            } catch {}
            if (!this.deepl) this.slowDown(); // DeepL translates the next sentences: no need to space the Mistral requests (voice, transcription)
            refusal = error;
            this.lastRefusal = error;
            // DeepL is the way out and the limit is the ACCOUNT's (about one request a second, whatever the model): asking the next models
            // at once only drew a 429 from each (4 refusals within 3 s at every start). The sentence goes to DeepL, the next one asks again.
            if (error.status === 429 && this.deepl) throw error;
            if (++tried >= MAX_MODELS_PER_ROUND) break; // a few models are enough: each ask counts against the limits
          }
        }
      }
      throw refusal;
    } finally {
      this.releaseChat();
    }
  }

  acquireChat() {
    this.chatBusy = this.chatBusy ?? 0;
    if (this.chatBusy < MAX_PARALLEL_CHAT) {
      this.chatBusy++;
      return Promise.resolve();
    }
    this.chatWaiting = this.chatWaiting ?? [];
    return new Promise((resolve) => this.chatWaiting.push(resolve));
  }

  releaseChat() {
    const next = this.chatWaiting?.shift();
    if (next) next(); // the slot goes straight to the next sentence
    else this.chatBusy--;
  }

  /** The voice lists are asked while the user starts to speak, not at the first sentence (it cost over a second). */
  warmVoices() {
    for (const session of this.sessions) {
      const language = mistralVoiceLanguage(session.target);
      if (language && !this.voices.has(language)) this.voices.set(language, this.loadVoices(language));
    }
  }

  loadVoices(language) {
    return listVoiceCandidates((path) => this.get(path), language).catch((error) => {
      if (error instanceof ApiError && (error.status === 401 || error.status === 403)) throw error;
      return [];
    });
  }

  /** Voxtral speaks `text`: the voice that worked is remembered; when a voice is refused the next candidate is tried. */
  async speak(language, text) {
    if (!this.voices.has(language)) this.voices.set(language, this.loadVoices(language));
    const candidates = await this.voices.get(language);
    // The voice the user chose for this language comes first (the others only if it is refused); otherwise the one that worked, else the best ranked.
    const chosen = this.voiceChoice?.[language];
    const tried = chosen ? [chosen, ...candidates.slice(0, 4).map((v) => v.id).filter((id) => id !== chosen)] : this.goodVoice.get(language) ? [this.goodVoice.get(language)] : candidates.slice(0, 5).map((v) => v.id);
    let refusal = null;
    for (const id of tried) {
      try {
        const speech = await this.post('/v1/audio/speech', { model: MISTRAL_TTS_MODEL, input: text, voice_id: id, response_format: 'wav', stream: false });
        if (!this.goodVoice.has(language)) {
          this.goodVoice.set(language, id);
          const voice = candidates.find((v) => v.id === id);
          this.note(`Mistral live : voix « ${voice?.name ?? id} » pour « ${language} »`);
        }
        return speech;
      } catch (error) {
        if (!isVoiceRefusal(error)) throw error;
        refusal = error;
        this.goodVoice.delete(language);
      }
    }
    if (refusal) throw refusal;
    return null;
  }

  async get(path) {
    // Same patience as post(): a voice list that never comes must not hold every voice of the turn.
    const request = fetchWithRetry('Mistral', () => this.fetchImpl(`${this.baseUrl}${path}`, { headers: { Authorization: `Bearer ${this.apiKey}` } }), { retries: 2, baseDelayMs: 1000 });
    return this.withTimeout(request.then((res) => res.json()));
  }

  deliver(result) {
    const { session, samples: voice, rate, llmMs, ttsMs, startedAt, speechEnd, queuedAt } = result;
    let samples = voice;
    if (this.dead) return;
    const age = queuedAt ? this.now() - queuedAt : 0;
    if (samples?.length && queuedAt && age > (this.slow ? SLOW_VOICE_MS : STALE_VOICE_MS)) {
      this.note(`Mistral live : phrase trop en retard (${Math.round(age / 1000)} s) : texte seulement, la voix est sautée pour rattraper`);
      samples = null;
    }
    this.showText(result); // already shown in the normal case: no-op
    if (samples?.length) session.onAudio(samples, rate);
    const now = this.now();
    const totalMs = now - startedAt; // from the finished sentence to its voice being handed over
    const afterLastWord = speechEnd ? now - speechEnd : null; // transcription + cut + translation + voice, when the speaker had stopped
    this.noteNetwork(afterLastWord ?? totalMs);
    this.note(`Mistral live : phrase ${session.source}→${session.target} (traduction ${llmMs} ms${samples ? `, voix ${ttsMs} ms` : ', sans voix'}, ${totalMs} ms depuis la phrase${afterLastWord != null ? `, ${afterLastWord} ms après le dernier mot` : ''})`);
  }

  /** Two slow sentences in a row = slow network (shorter patience for the voices); three quick ones = back to normal. */
  noteNetwork(ms) {
    if (ms > 4500) {
      this.fastStreak = 0;
      if (++this.slowStreak >= 2 && !this.slow) {
        this.slow = true;
        this.note(`Mistral live : réseau lent (${Math.round(ms / 1000)} s par phrase) : une voix en retard de plus de ${SLOW_VOICE_MS / 1000} s est sautée, le contexte automatique est suspendu${this.lowBandwidth ? '' : ' — activez « Connexion faible débit » dans ⚙︎'}`);
      }
    } else if (ms < 3000) {
      this.slowStreak = 0;
      if (++this.fastStreak >= 3 && this.slow) {
        this.slow = false;
        this.note('Mistral live : réseau de nouveau rapide');
      }
    }
  }

  // ───────────── end ─────────────

  /** End of the stream: flush the transcription, let the sentences in progress finish, close. */
  close(timeoutMs = 9000) {
    if (this.dead && !this.ws) return Promise.all([this.tail, this.textTail]).catch(() => {});
    if (this.closing) return this.closed;
    this.closing = true;
    this.closed = new Promise((resolve) => {
      this.resolveClosed = resolve;
      if (!this.ready) return this.finishClose();
      this.send({ type: 'input_audio.flush' });
      this.send({ type: 'input_audio.end' });
      this.lastMessageAt = Date.now();
      const startedAt = Date.now();
      const step = Math.max(20, Math.min(250, this.quietMs / 2));
      const check = () => {
        if (this.dead || !this.ws) return;
        const now = Date.now();
        if (now - this.lastMessageAt >= this.quietMs || now - startedAt >= timeoutMs) return this.finishClose();
        this.closeTimer = this.timers.setTimeout(check, step);
      };
      this.closeTimer = this.timers.setTimeout(check, step);
    }).then(async () => {
      this.flushBuffer();
      await Promise.race([Promise.all([this.tail, this.textTail]).catch(() => {}), new Promise((r) => this.timers.setTimeout(r, timeoutMs))]);
    });
    return this.closed;
  }

  finishClose() {
    this.timers.clearTimeout(this.closeTimer);
    this.timers.clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.setStatus('closed');
    const ws = this.ws;
    this.ws = null;
    try {
      ws?.close();
    } catch {}
    this.resolveClosed?.();
  }

  abort() {
    this.dead = true;
    this.closing = true;
    this.pending = [];
    this.timers.clearTimeout(this.closeTimer);
    this.timers.clearTimeout(this.pauseTimer);
    this.timers.clearTimeout(this.retryTimer);
    this.retryTimer = null;
    const ws = this.ws;
    this.ws = null;
    try {
      ws?.close();
    } catch {}
    this.resolveClosed?.();
  }
}
