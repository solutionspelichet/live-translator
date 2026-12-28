import { ApiError } from '../../utils/http.js';
import { LIVE_OUTPUT_RATE } from '../../utils/live.js';
import { pcm16Base64ToFloat } from '../../utils/pcm.js';
import { defaultTimers } from '../../utils/timers.js';
import { openSocket } from '../../utils/webProxy.js';

const MAX_PENDING = 100; // audio chunks kept while the socket is (re)connecting
const MAX_ATTEMPTS = 30;

/**
 * One OpenAI Realtime TRANSLATION session (`gpt-realtime-translate`): continuous audio in (24 kHz PCM16, base64),
 * translated audio + transcripts out, for ONE target language. There is no turn detection and no response object:
 * the service paces itself, we just keep sending audio (silence included).
 *
 * Events handled (documented): session.created, session.output_audio.delta, session.output_transcript.delta,
 * session.input_transcript.delta, session.closed. Anything else is ignored; an `error` field fails the session.
 *
 * @param {object} opts
 * @param {string} opts.target  output language code (e.g. "es")
 * @param {boolean} [opts.transcribeInput]  also transcribe the SOURCE speech (gpt-realtime-whisper, +0.017 $/min): needed for session.input_transcript.delta
 * @param {string} opts.apiKey
 * @param {string} opts.url  wss://api.openai.com/v1/realtime/translations
 * @param {(samples: Float32Array, sampleRate: number) => void} opts.onAudio
 * @param {(delta: string) => void} opts.onInputText
 * @param {(delta: string) => void} opts.onOutputText
 * @param {(status: string) => void} [opts.onStatus]
 * @param {(text: string) => void} [opts.onNote]  facts worth a line in the journal
 * @param {(error: Error) => void} opts.onError  fatal (bad key, too many failed reconnections)
 * @param {object} [opts.timers]
 * @param {Function} [opts.WebSocketImpl]
 */
export default class OpenAiLiveSession {
  constructor({ target, transcribeInput = false, apiKey, url, onAudio, onInputText, onOutputText, onStatus, onNote, onError, timers = defaultTimers, WebSocketImpl }) {
    Object.assign(this, { target, transcribeInput, apiKey, url, onAudio, onInputText, onOutputText, onStatus, onNote, onError, timers });
    this.WebSocketImpl = WebSocketImpl ?? globalThis.WebSocket;
    this.ws = null;
    this.ready = false; // socket open and target language sent
    this.pending = [];
    this.closing = false; // we asked for session.close
    this.dead = false;
    this.attempts = 0;
    this.sawAudio = false;
    this.seen = new Set(); // event types already reported in the journal
    this.setStatus('connecting');
  }

  setStatus(status) {
    this.status = status;
    this.onStatus?.(status);
  }

  connect() {
    // A reconnection that was waiting when the turn ended (close / abort) must not open a socket nobody will close.
    if (this.dead || this.closing) return;
    this.timers.clearTimeout(this.retryTimer);
    this.retryTimer = null;
    let ws;
    try {
      // React Native's WebSocket accepts a non-standard third argument with the headers.
      ws = openSocket(this.WebSocketImpl, `${this.url}?model=gpt-realtime-translate`, {
        headers: { Authorization: `Bearer ${this.apiKey}` },
        webProtocols: ['realtime', `openai-insecure-api-key.${this.apiKey}`], // a browser cannot send headers: OpenAI takes the key as a sub-protocol
      });
    } catch (error) {
      return this.lost(String(error?.message ?? error).replace(this.apiKey ?? '', '…'));
    }
    this.ws = ws;
    ws.onopen = () => {
      if (this.ws !== ws) return;
      const audio = { output: { language: this.target } };
      if (this.transcribeInput) audio.input = { transcription: { model: 'gpt-realtime-whisper' } };
      this.send({ type: 'session.update', session: { audio } });
      this.ready = true;
      this.attempts = 0;
      this.setStatus('open');
      const queued = this.pending;
      this.pending = [];
      queued.forEach((audio) => this.sendAudio(audio));
    };
    ws.onmessage = (e) => {
      if (this.ws === ws) this.handle(e.data);
    };
    ws.onerror = () => {};
    ws.onclose = (e) => {
      if (this.ws !== ws) return;
      this.ready = false;
      if (this.closing || this.dead) return this.finishClose();
      // 1008 = policy violation (bad key); anything else is a drop of a long session: reconnect.
      if (e?.code === 1008 || e?.code === 4001 || e?.code === 4003) return this.fail(new ApiError('OpenAI', 401, e?.reason || 'clé refusée'));
      this.lost(`${e?.code ?? ''} ${e?.reason ?? ''}`.trim());
    };
  }

  send(message) {
    try {
      this.ws?.send(JSON.stringify(message));
    } catch {}
  }

  handle(data) {
    if (typeof data !== 'string') return;
    let msg;
    try {
      msg = JSON.parse(data);
    } catch {
      return;
    }
    switch (msg.type) {
      case 'session.output_audio.delta': {
        if (!msg.delta) return;
        if (!this.sawAudio) {
          this.sawAudio = true;
          const bytes = Math.floor((msg.delta.length * 3) / 4);
          this.onNote?.(`OpenAI live : premier morceau audio = ${bytes} octets (≈ ${Math.round((bytes / 2 / LIVE_OUTPUT_RATE) * 1000)} ms à 24 kHz)`);
        }
        this.onAudio(pcm16Base64ToFloat(msg.delta), LIVE_OUTPUT_RATE);
        return;
      }
      case 'session.output_transcript.delta':
        if (msg.delta) this.onOutputText(String(msg.delta));
        return;
      case 'session.input_transcript.delta':
        if (msg.delta) this.onInputText(String(msg.delta));
        return;
      case 'session.closed':
        this.finishClose();
        return;
      default:
        if (msg.error || msg.type === 'error') {
          const detail = msg.error?.message ?? msg.message ?? JSON.stringify(msg.error ?? msg).slice(0, 200);
          this.onNote?.(`OpenAI live : erreur reçue ${JSON.stringify(msg.error ?? msg).slice(0, 300)}`);
          const kind = `${msg.error?.type ?? ''} ${msg.error?.code ?? ''}`;
          if (msg.error?.code === 'invalid_api_key' || /api key|auth/i.test(String(detail))) this.fail(new ApiError('OpenAI', 401, String(detail)));
          // A real server fault: reconnect (a few times) instead of stopping the turn with an alert.
          else if (/server_error|overloaded|unavailable/i.test(kind) || /server (had an error|error)|try again/i.test(String(detail))) {
            const old = this.ws;
            this.ws = null; // its close event must not trigger a second reconnection
            this.ready = false;
            try { old?.close(); } catch {}
            this.lost(`erreur du serveur : ${String(detail).slice(0, 80)}`);
          }
          // Anything else is a refusal of OUR request (a language, a parameter): say what it is, it is not an « outage ».
          else this.fail(new ApiError('OpenAI', 400, String(detail)));
        } else if (msg.type && !this.seen.has(msg.type)) {
          // Events we do not use (session.created, …): the journal shows each kind once, to learn what the service really sends.
          this.seen.add(msg.type);
          this.onNote?.(`OpenAI live : événement « ${msg.type} » ${JSON.stringify(msg).slice(0, 160)}`);
        }
    }
  }

  /** @param {string} base64Pcm16  24 kHz mono PCM16 */
  sendAudio(base64Pcm16) {
    if (this.dead || this.closing) return;
    if (!this.ready) {
      this.pending.push(base64Pcm16);
      if (this.pending.length > MAX_PENDING) this.pending.shift();
      return;
    }
    this.send({ type: 'session.input_audio_buffer.append', audio: base64Pcm16 });
  }

  /** Replace a connection that stays open but answers nothing (the engine sees a voice in the microphone and no text coming back). */
  restart(reason = 'session muette') {
    if (this.dead || this.closing) return false;
    this.onNote?.(`OpenAI live : ${reason} → nouvelle connexion`);
    const old = this.ws;
    this.ws = null; // its close is not a loss to reconnect from
    this.ready = false;
    try {
      old?.close();
    } catch {}
    this.timers.clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.connect();
    return true;
  }

  lost(reason) {
    if (this.dead || this.closing) return;
    if (++this.attempts > MAX_ATTEMPTS) return this.fail(new ApiError('OpenAI', 0, `connexion perdue (${reason})`));
    this.setStatus(`reconnecting (${reason || 'perdue'})`);
    this.timers.clearTimeout(this.retryTimer);
    this.retryTimer = this.timers.setTimeout(() => {
      this.retryTimer = null;
      this.connect();
    }, Math.min(5000, 300 * this.attempts));
  }

  fail(error) {
    if (this.dead) return;
    this.dead = true;
    this.setStatus('failed');
    this.abort();
    this.onError(error);
  }

  /** End of the stream: the service flushes what it still has, then sends session.closed. Resolves when done (or after `timeoutMs`). */
  close(timeoutMs = 6000) {
    if (this.dead && !this.ws) return Promise.resolve();
    if (this.closing) return this.closed;
    this.closing = true;
    if (!this.ready) {
      this.finishClose(); // never opened: nothing to flush
      return Promise.resolve();
    }
    this.closed = new Promise((resolve) => {
      this.resolveClosed = resolve;
      this.send({ type: 'session.close' });
      const timer = this.timers.setTimeout(() => this.finishClose(), timeoutMs);
      timer.unref?.();
      this.closeTimer = timer;
    });
    return this.closed;
  }

  finishClose() {
    this.timers.clearTimeout(this.closeTimer);
    this.timers.clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.setStatus('closed');
    try {
      this.ws?.close();
    } catch {}
    this.resolveClosed?.();
  }

  abort() {
    this.dead = true;
    this.closing = true;
    this.pending = [];
    this.timers.clearTimeout(this.closeTimer);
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
