import { ApiError } from '../../utils/http.js';
import { DOUBAO_PACKET_BYTES, DOUBAO_SAMPLE_RATE, DOUBAO_TTS_RESOURCE, audioPacket, finishSession, parseServerMessage, startSession } from '../../utils/doubao.js';
import { defaultTimers } from '../../utils/timers.js';
import { openSocket } from '../../utils/webProxy.js';

const MAX_PENDING = 100; // packets kept while the service is (re)starting a session
const MAX_REPLAY_AFTER_RECONNECT = 30; // after a lost session only the last 3 s are sent again: an older backlog only delays the live speech
const MAX_ATTEMPTS = 8;
const CONNECT_TIMEOUT_MS = 7000; // a session that is not started after this long is dropped and asked again (a good connection takes 3-4 s; a stuck one never finishes)
const QUIET_MS = 1500;

function uuid() {
  const hex = (n) => Array.from({ length: n }, () => Math.floor(Math.random() * 16).toString(16)).join('');
  return `${hex(8)}-${hex(4)}-4${hex(3)}-${(8 + Math.floor(Math.random() * 4)).toString(16)}${hex(3)}-${hex(12)}`;
}

function base64ToBytes(b64) {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function pcmToFloat(bytes) {
  const even = bytes.length - (bytes.length % 2);
  const view = new DataView(bytes.buffer, bytes.byteOffset, even);
  const out = new Float32Array(even / 2);
  for (let i = 0; i < out.length; i++) out[i] = view.getInt16(i * 2, true) / 32768;
  return out;
}

/**
 * One BytePlus Seed Speech "Live Interpretation" session (AST 2.0, speech → speech) for ONE direction: the source language is
 * FIXED for the whole session (unlike Gemini/OpenAI), so a hands-free exchange needs one session per direction and the audio of
 * the other language is simply not understood by it. Same surface as the other live sessions (the engine holds any of them).
 *
 * Protocol: binary protobuf (utils/doubao.js). The key goes in the `X-Api-Key` header (React Native's WebSocket accepts headers
 * as a third argument). The voice must be a CLONED voice enrolled in the BytePlus console (`speakerId`).
 *
 * @param {object} opts
 * @param {string} opts.target  language to speak (zh, en, fr…)
 * @param {string} opts.source  language that will be heard
 * @param {string} opts.apiKey  Seed Speech API key (not a ModelArk key)
 * @param {string} opts.resourceId  X-Api-Resource-Id
 * @param {string} opts.speakerId  id of the cloned voice
 * @param {string} opts.url  wss://voice.ap-southeast-1.bytepluses.com/api/v4/ast/v2/translate
 */
export default class DoubaoLiveSession {
  constructor({ target, source, apiKey, resourceId, speakerId, ttsResourceId = DOUBAO_TTS_RESOURCE, custom = true, voiceLabel = '', url, onAudio, onInputText, onOutputText, onStatus, onNote, onError, timers = defaultTimers, WebSocketImpl, quietMs = QUIET_MS, connectTimeoutMs = CONNECT_TIMEOUT_MS }) {
    Object.assign(this, { connectTimeoutMs, target, source, apiKey, resourceId, speakerId, ttsResourceId, custom, voiceLabel, url, onAudio, onInputText, onOutputText, onStatus, onNote, onError, timers, quietMs });
    this.WebSocketImpl = WebSocketImpl ?? globalThis.WebSocket;
    this.ws = null;
    this.ready = false; // SessionStarted received
    this.pending = [];
    this.carry = new Uint8Array(0); // audio not yet making a whole packet
    this.closing = false;
    this.dead = false;
    this.attempts = 0;
    this.refusals = 0;
    this.sawAudio = false;
    this.lastMessageAt = 0;
    this.sessionId = null;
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
    this.retryPending = false;
    let ws;
    try {
      ws = openSocket(this.WebSocketImpl, this.url, { headers: { 'X-Api-Key': this.apiKey, 'X-Api-Resource-Id': this.resourceId } });
      ws.binaryType = 'arraybuffer';
    } catch (error) {
      return this.lost(String(error?.message ?? error).replace(this.apiKey ?? '', '…'), null);
    }
    this.ws = ws;
    this.sessionId = uuid();
    const connectedAt = Date.now();
    // Never wait for a connection that hangs: ask again after a few seconds (the OS would give up after a minute or more).
    this.timers.clearTimeout(this.connectTimer);
    this.connectTimer = !Number.isFinite(this.connectTimeoutMs) ? null : this.timers.setTimeout(() => {
      if (this.ws === ws && !this.ready && !this.dead && !this.closing) this.restart(`ouverture trop lente (${Math.round(this.connectTimeoutMs / 1000)} s)`);
    }, this.connectTimeoutMs);
    this.connectTimer?.unref?.();
    let socketMs = null;
    if (!this.announced) {
      this.announced = true;
      this.onNote?.(`Doubao live : session ${this.source}→${this.target}, voix ${this.voiceLabel || '?'} (ressource ${this.ttsResourceId})`);
    }
    ws.onopen = () => {
      if (this.ws !== ws) return;
      socketMs = Date.now() - connectedAt;
      this.connectMs = socketMs;
      this.openedAt = Date.now();
      this.send(startSession({ sessionId: this.sessionId, source: this.source, target: this.target, speakerId: this.speakerId, ttsResourceId: this.ttsResourceId, custom: this.custom }));
    };
    ws.onmessage = (e) => {
      if (this.ws !== ws || typeof e.data === 'string') return; // the service speaks binary only
      this.handle(new Uint8Array(e.data));
    };
    ws.onerror = () => {};
    ws.onclose = (e) => {
      if (this.ws !== ws) return;
      this.ready = false;
      this.timers.clearTimeout(this.connectTimer);
      if (this.closing || this.dead) return this.finishClose();
      const reason = String(e?.reason ?? '').replace(this.apiKey ?? '', '…');
      if (e?.code === 1003 || e?.code === 1008) return this.fail(new ApiError('Doubao', 400, reason || `refusé par le service (${e.code})`));
      this.lost(`${e?.code ?? ''} ${reason}`.trim(), ws);
    };
  }

  send(bytes) {
    try {
      this.ws?.send(bytes);
    } catch {}
  }

  handle(bytes) {
    this.lastMessageAt = Date.now();
    let msg;
    try {
      msg = parseServerMessage(bytes);
    } catch {
      return;
    }
    if (!msg) return;
    switch (msg.type) {
      case 'started': {
        this.timers.clearTimeout(this.connectTimer);
        // The journal says where a slow start comes from: the network (socket) or the service (session start).
        const total = this.openedAt ? Date.now() - this.openedAt : null;
        if (total !== null && (total > 2500 || (this.connectMs ?? 0) > 3000)) this.onNote?.(`Doubao live ${this.source}→${this.target} : démarrage lent (socket ouvert en ${this.connectMs ?? '?'} ms, puis ${(total / 1000).toFixed(1)} s de réponse du service)`);
        this.ready = true;
        this.attempts = 0;
        this.refusals = 0;
        this.setStatus('open');
        // After a lost session, only the most recent audio is sent again (the first start keeps its whole backlog: the first words).
        if (this.everStarted && this.pending.length > MAX_REPLAY_AFTER_RECONNECT) this.pending = this.pending.slice(-MAX_REPLAY_AFTER_RECONNECT);
        this.everStarted = true;
        const queued = this.pending;
        this.pending = [];
        queued.forEach((packet) => this.send(packet));
        return;
      }
      case 'sourceText':
        if (msg.final && msg.text) this.onInputText(msg.text);
        return;
      case 'translationText':
        if (msg.final && msg.text) this.onOutputText(msg.text);
        return;
      case 'audio':
        if (!this.sawAudio) {
          this.sawAudio = true;
          this.onNote?.(`Doubao live : premier morceau audio = ${msg.pcm16.length} octets (≈ ${Math.round((msg.pcm16.length / 2 / DOUBAO_SAMPLE_RATE) * 1000)} ms à 16 kHz)`);
        }
        this.onAudio(pcmToFloat(msg.pcm16), DOUBAO_SAMPLE_RATE);
        return;
      case 'finished':
        if (this.closing) this.finishClose();
        return;
      case 'failed': {
        // The service's own hiccups (55xxxxxx "Server processing timeout", 45000081 and any timeout) end ITS session, not the
        // conversation: start a new session instead of stopping the turn with an alert.
        // A failure with neither code nor message says nothing of a refusal: treated as a hiccup too.
        const transient = msg.code >= 50000000 || msg.code === 45000081 || /timeout|timed out/i.test(String(msg.message ?? '')) || (!msg.code && !msg.message);
        if (!transient) return this.fail(new ApiError('Doubao', msg.code || 500, msg.message || 'session refusée'));
        // The turn is ending: the session is over anyway, close() must resolve (no new session).
        if (this.closing) {
          this.ready = false;
          return this.finishClose();
        }
        this.onNote?.(`Doubao live : session terminée par le service (${msg.code} ${String(msg.message ?? '').slice(0, 80)}) → nouvelle session`);
        const old = this.ws;
        this.ws = null; // the old socket's close is not a second loss
        this.ready = false;
        try {
          old?.close();
        } catch {}
        this.lost(`erreur ${msg.code}`, old);
        return;
      }
      default:
    }
  }

  /** @param {string} base64Pcm16  16 kHz mono PCM16 — regrouped into packets of 100 ms */
  sendAudio(base64Pcm16) {
    if (this.dead || this.closing) return;
    const chunk = base64ToBytes(base64Pcm16);
    const joined = new Uint8Array(this.carry.length + chunk.length);
    joined.set(this.carry);
    joined.set(chunk, this.carry.length);
    let at = 0;
    while (joined.length - at >= DOUBAO_PACKET_BYTES) {
      this.emitPacket(audioPacket(joined.subarray(at, at + DOUBAO_PACKET_BYTES)));
      at += DOUBAO_PACKET_BYTES;
    }
    this.carry = joined.slice(at);
  }

  emitPacket(packet) {
    if (!this.ready) {
      this.pending.push(packet);
      if (this.pending.length > MAX_PENDING) this.pending.shift();
      return;
    }
    this.send(packet);
  }

  /** Drop the socket and open a new session (the engine found this one mute while its sibling still hears speech). */
  restart(reason = 'session muette') {
    if (this.dead || this.closing) return false;
    // A new session is already on its way (waiting for its reconnection delay): nothing to drop, and no second socket.
    if (this.retryPending) return true;
    this.onNote?.(`Doubao live : ${reason} → nouvelle session`);
    const old = this.ws;
    this.ws = null; // the old socket's close is not a second loss
    this.ready = false;
    try {
      old?.close();
    } catch {}
    this.lost(reason, old);
    return true;
  }

  /** @param {object} [socket]  the socket that was lost: a second loss of the same one is not counted (nor reconnected) twice */
  lost(reason, socket = this.ws) {
    if (this.dead || this.closing) return;
    if (socket && socket === this.lostSocket) return;
    if (socket) this.lostSocket = socket;
    this.timers.clearTimeout(this.connectTimer);
    if (this.retryPending) return; // a reconnection is already scheduled
    // The service answers the handshake with 401/403: not a network problem (retrying the same key does not help).
    const refused = /\b(401|403)\b/.exec(String(reason ?? ''));
    if (refused && ++this.refusals >= 3) return this.fail(new ApiError('Doubao', Number(refused[1]), `connexion refusée (${reason})`));
    if (++this.attempts > MAX_ATTEMPTS) return this.fail(new ApiError('Doubao', 0, `connexion perdue (${reason})`));
    this.setStatus(`reconnecting (${reason || 'perdue'})`);
    this.retryPending = true;
    this.retryTimer = this.timers.setTimeout(() => {
      this.retryTimer = null;
      this.retryPending = false;
      this.connect();
    }, Math.min(5000, 400 * this.attempts));
  }

  fail(error) {
    if (this.dead) return;
    this.dead = true;
    this.setStatus('failed');
    this.abort();
    this.onError(error);
  }

  /** End of the stream: FinishSession, wait for SessionFinished (or quiet / timeout), close. */
  close(timeoutMs = 6000) {
    if (this.dead && !this.ws) return Promise.resolve();
    if (this.closing) return this.closed;
    this.closing = true;
    if (!this.ready) {
      this.finishClose();
      return Promise.resolve();
    }
    this.closed = new Promise((resolve) => {
      this.resolveClosed = resolve;
      if (this.carry.length >= 2) this.send(audioPacket(this.carry.slice(0, this.carry.length - (this.carry.length % 2))));
      this.carry = new Uint8Array(0);
      this.send(finishSession(this.sessionId));
      this.lastMessageAt = Date.now();
      const startedAt = Date.now();
      const step = Math.max(20, Math.min(250, this.quietMs / 2));
      const check = () => {
        if (this.dead) return;
        if (!this.ws) return this.finishClose(); // the session ended meanwhile (dropped by the service): nothing more will come
        const now = Date.now();
        if (now - this.lastMessageAt >= this.quietMs || now - startedAt >= timeoutMs) return this.finishClose();
        this.closeTimer = this.timers.setTimeout(check, step);
      };
      this.closeTimer = this.timers.setTimeout(check, step);
    });
    return this.closed;
  }

  finishClose() {
    this.timers.clearTimeout(this.closeTimer);
    this.timers.clearTimeout(this.connectTimer);
    this.timers.clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.retryPending = false;
    this.setStatus('closed');
    try {
      this.ws?.close(1000);
    } catch {}
    this.resolveClosed?.();
  }

  abort() {
    this.dead = true;
    this.closing = true;
    this.pending = [];
    this.timers.clearTimeout(this.closeTimer);
    this.timers.clearTimeout(this.connectTimer);
    this.timers.clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.retryPending = false;
    const ws = this.ws;
    this.ws = null;
    try {
      ws?.close();
    } catch {}
    this.resolveClosed?.();
  }
}
