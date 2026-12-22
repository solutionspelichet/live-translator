import { getLanguage, PAN, SIDE } from '../config/languages.js';
import LiveGate, { latinLanguageOf, scriptOf, tailText, toLiveAudio, transcriptMatch } from '../utils/live.js';
import LiveRouter, { clearScript, RouteGate } from '../utils/liveRouter.js';
import SendGate from '../utils/sendGate.js';
import { micProblem } from '../utils/micHealth.js';
import { OPENAI_LIVE } from './liveProfiles.js';
import { rmsLevel } from '../utils/pcm.js';
import { defaultTimers } from '../utils/timers.js';
import TtsStream from '../utils/ttsStream.js';
import { AUTO, STATE } from './TranslationEngine.js';

// The service may stream silence between phrases: below this level a piece of audio is not a voice (see onAudio).
const SILENCE_LEVEL = 0.02;
// Continuous speech never leaves a gap: cut a history segment (and a journal line) every so many translated characters.
const SEGMENT_MAX_CHARS = 220;
// A microphone restart that never answers must not block the stall monitor for the rest of the turn.
const MIC_RESTART_TIMEOUT_MS = 5000;

const excerpt = (text) => (text.length <= 100 ? text : `${text.slice(0, 50)} … ${text.slice(-50)}`);
const clock = (ms) => (ms ? new Date(ms).toTimeString().slice(0, 8) + '.' + String(ms % 1000).padStart(3, '0') : '—');

const other = (side) => (side === SIDE.A ? SIDE.B : SIDE.A);
// « cmn-Hans-CN », « zh-CN », « yue » → zh ; « en-US » → en
const langBase = (code) => {
  const base = String(code ?? '').toLowerCase().split(/[-_]/)[0];
  return base === 'cmn' || base === 'yue' ? 'zh' : base;
};

/**
 * "Live" strategy: ONE service turns speech into translated speech (OpenAI `gpt-realtime-translate` or Gemini Live Translate) instead of the
 * Deepgram → DeepL → ElevenLabs chain. Same public surface as TranslationEngine (the screen does not care which one it holds).
 *
 *   mic ─▶ 24 kHz PCM16 ─▶ session (target = the OTHER language) ─▶ translated audio ─▶ panned to the listener's ear
 *
 *   tap zone X          → one session translating X → other, until the next tap (the service flushes what it still has)
 *   hands-free (AUTO)   → two sessions on the same microphone (A→B and B→A). The one whose target is the language
 *                         ALREADY spoken just repeats it: a LiveGate compares its transcripts and drops that audio.
 *
 * The service paces itself (no turn detection), so a "burst" here is just a run of events followed by `burstGapMs` of
 * silence: it becomes one history segment and one continuous voice stream.
 *
 * @param {object} deps
 * @param {{A: string, B: string}} deps.languages
 * @param {object} deps.mic  MicrophoneStreamer-like
 * @param {{playStream(stream, pan): Promise<void>, stopAll(): void}} deps.audio
 * @param {(opts) => {connect(), sendAudio(b64), close(): Promise<void>, abort(), status}} deps.createSession
 */
const LOOP_WINDOW_MS = 45000;
/** Words only (no case, spaces or punctuation): the same passage said again compares equal. */
const loopKey = (text) => String(text ?? '').toLowerCase().replace(/[\s\p{P}]+/gu, '');

export default class LiveTranslationEngine {
  constructor({ languages, mic, audio, createSession, profile = OPENAI_LIVE, timers = defaultTimers, idleStopMs = 300000, stallMs = 3000, noAudioMs = 1500, muteWhilePlaying = false, burstGapMs = 1500, tailMs = 200, gate = {}, lowBandwidth = false, sendGateOptions = {}, createSpotter = null, routing = false, router = {} }) {
    Object.assign(this, { routing, routerOptions: router, createSpotter, lowBandwidth, sendGateOptions, languages, mic, audio, createSession, profile, timers, idleStopMs, stallMs, noAudioMs, muteWhilePlaying, burstGapMs, tailMs, gateOptions: gate });
    this.autoStop = true; // not used here (the service has no turn detection); the screen sets it
    this.state = STATE.IDLE;
    this.listeners = new Set();
    this.turnId = 0;
    this.turn = null;
    this.playingCount = 0;
    this.pendingUsage = null;
    this.usageTimer = null;
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(event) {
    this.listeners.forEach((l) => l(event));
  }

  setState(state) {
    const was = this.state;
    this.state = state;
    this.emit({ type: 'state', state, side: this.turn?.side ?? null });
    // A turn ended, whatever the way (end, tap-stop, cancel, error): the next connection is prepared at once (Mistral).
    if (state === STATE.IDLE && was !== STATE.IDLE) this.warmConnections();
  }

  recordUsage(delta) {
    this.pendingUsage = { ...(this.pendingUsage ?? {}) };
    for (const [key, value] of Object.entries(delta)) this.pendingUsage[key] = (this.pendingUsage[key] ?? 0) + value;
    if (this.usageTimer) return;
    this.usageTimer = this.timers.setTimeout(() => this.flushUsage(), 3000);
    this.usageTimer.unref?.();
  }

  flushUsage() {
    this.timers.clearTimeout(this.usageTimer);
    this.usageTimer = null;
    if (!this.pendingUsage) return;
    const delta = this.pendingUsage;
    this.pendingUsage = null;
    this.emit({ type: 'usage', delta });
  }

  warmUp() {
    return this.mic.open().then(() => this.warmConnections()).catch((error) => this.emit({ type: 'error', error }));
  }

  /** Services that can open their connection before the tap (Mistral) do it here; called at start and after every turn. */
  warmConnections() {}

  sleep() {
    this.cancel();
    return this.mic.close().catch(() => {});
  }

  /** A tap while listening stops (hands-free: hard stop; zone: lets the service flush its last words), otherwise starts. */
  toggle(side) {
    const recording = this.state === STATE.STARTING || this.state === STATE.LISTENING;
    if (recording) return this.turn?.auto ? this.cancel() : this.endTurn();
    return this.startTurn(side);
  }

  async startTurn(side) {
    this.cancel();
    const id = ++this.turnId;
    const auto = side === AUTO;
    const pairs = auto ? [[SIDE.A, SIDE.B], [SIDE.B, SIDE.A]] : [[side, other(side)]];
    for (const [from, to] of pairs) {
      const pairProblem = this.profile.pairProblem?.(this.profile.outputCode(this.languages[from]), this.profile.outputCode(this.languages[to]));
      if (pairProblem) {
        this.emit({ type: 'error', error: new Error(`${this.profile.label} : ${pairProblem}. Changez de langue ou de stratégie.`) });
        return;
      }
      if (!this.profile.outputCode(this.languages[to])) {
        this.emit({
          type: 'error',
          error: new Error(
            `« ${getLanguage(this.languages[to]).label} » n'est pas disponible en sortie avec ${this.profile.label} (voix possibles : ${this.profile.speakable.map((c) => getLanguage(c).label).join(', ')}). Changez de langue ou repassez en mode classique.`,
          ),
        });
        return;
      }
    }

    const turn = {
      id,
      startedAt: Date.now(),
      side,
      auto,
      live: false,
      ended: false,
      closed: false, // its sessions are closed (or cancelled): what they still send is ignored
      streams: new Set(),
      quietUntil: 0,
      quietUntilSpeaker: 0,
      dirs: [],
    };
    this.turn = turn;
    this.playingCount = 0;
    this.speakerCount = 0;
    this.setState(STATE.STARTING);
    // Where the voices go is not obvious from the rest of the journal: say it at every start.
    this.emit({ type: 'note', text: `sortie audio : ${this.audio.outputMode === 'split' ? 'casque + haut-parleur (moi dans le casque, l\'autre sur le haut-parleur)' : 'casque stéréo (A à gauche, B à droite)'} · voix ×${Number(this.audio.voiceSpeed ?? 1).toFixed(2)}, volume ×${this.audio.voiceVolume ?? '?'}, pas de rattrapage avec ce service${this.audio.speaker && !this.audio.speaker.available ? ' · haut-parleur natif indisponible' : ''}` });

    const wantRouting = auto && this.routing && this.profile.gate && !this.profile.usage.shared;
    // Language of the sound, spotted apart (Doubao): every gate gets it like the language a service announces.
    if (this.createSpotter && (this.profile.ownTranscript || wantRouting)) {
      // A help only: if it cannot even start, the turn goes on without it (it must not stay on « Préparation… »).
      try {
        turn.spotter = this.createSpotter({ languages: this.languages, onLanguage: (code, strong) => this.onSpokenLanguage(turn, code, strong), onTranscript: (text, final) => this.onSpotterText(turn, text, final), onNote: (text) => this.emit({ type: 'note', text }) }) ?? null;
        turn.spotter?.connect();
      } catch (error) {
        try {
          turn.spotter?.abort();
        } catch {}
        turn.spotter = null;
        this.emit({ type: 'note', text: `détection de la langue sur le son impossible à démarrer (${error?.message ?? error}) : le tour continue sans elle` });
      }
    }

    // Hands-free: the microphone goes to ONE session at a time (utils/liveRouter.js). A service whose sessions cannot tell the language
    // themselves (Doubao: one fixed language each) needs the detector for it; without it, the previous way (both listen, a filter on the texts).
    if (wantRouting && (!this.profile.ownTranscript || turn.spotter)) turn.router = new LiveRouter(this.routerOptions);
    if (auto && this.profile.gate) this.emit({ type: 'note', text: turn.router ? `mains libres : aiguillage en amont — le micro est envoyé à un seul sens à la fois, selon la langue parlée${turn.spotter ? ' (détecteur Deepgram « ' + turn.spotter.code + ' » en appui)' : ''}` : `mains libres : les deux sens écoutent, filtre sur les textes${wantRouting ? ' (aiguillage impossible sans le détecteur de langue : clé Deepgram absente)' : ''}` });

    for (const [index, [from, to]] of pairs.entries()) {
      const d = { from, to, transcriber: index === 0, gate: null, inText: '', outText: '', stream: null, timer: null, rate: 24000, session: null, stats: { audio: 0, loud: 0, inChars: 0, outChars: 0 }, delays: [] };
      const label = `${from}→${to}`;
      const baseOf = (k) => langBase(this.profile.outputCode(this.languages[k]));
      // whose transcript says what was really said (Doubao: only the session of the anchor language, Chinese else English)
      d.faithful = !this.profile.ownTranscript || baseOf(from) === ([baseOf(from), baseOf(to)].includes('zh') ? 'zh' : 'en');
      d.session = this.createSession({
        target: this.profile.outputCode(this.languages[to]),
        source: this.profile.outputCode(this.languages[from]), // services whose source language is fixed per session (Doubao)
        // The speech is the same for both directions: ONE transcription of it (shared below) is enough, and it is what lets
        // the gate tell a translation from a repetition (without it both directions were played).
        transcribeInput: index === 0 || Boolean(turn.router), // routed: each session writes what IT hears (only one hears the speech)
        onAudio: (samples, rate) => this.onAudio(turn, d, samples, rate),
        onInputText: (text) => this.onText(turn, d, 'in', text),
        onOutputText: (text) => this.onText(turn, d, 'out', text),
        onInputLanguage: (code) => this.onSpokenLanguage(turn, code, false, d),
        onStatus: (status) => {
          d.status = status;
          this.checkHealth(turn);
          if (status === 'connecting') return;
          if (status === 'open') d.openedAt = Date.now();
          this.emit({ type: 'note', text: `${this.profile.label} ${label} : ${status}` });
        },
        onNote: (text) => this.emit({ type: 'note', text }),
        onWarning: (text) => this.emit({ type: 'warning', text }), // something to tell the user, without stopping the turn
        onTiming: (ms) => d.delays.push(ms), // pipelines that know how long a sentence took (Mistral): shown in the history
        onUsage: (delta) => this.recordUsage(delta), // services that bill by something else than audio seconds (Mistral voice: characters)
        onError: (error) => this.fail(id, error),
      });
      // `ownTranscript` services (Doubao) hear ONE fixed language per session and give each session its own transcript, so the
      // gate also works in tap mode: with the phone's speaker (no earphones) the translated voice goes back into the mic.
      if (turn.router) d.gate = new RouteGate({ routed: index === turn.router.current, pauseMs: this.profile.drainPauseMs ?? 700, streaming: !this.profile.drainPauseMs, router: turn.router, lags: (turn.voiceLags ??= []) });
      else if ((auto || this.profile.ownTranscript) && this.profile.gate) {
        // Nothing to compare with (the source transcript can be sparse or wrong): a direction is silenced only when its sibling
        // was chosen on EVIDENCE as the real one. Otherwise both speak: in the intended use (two people, one earbud each) the
        // repetition only reaches the speaker's own ear, while a wrong silence kills the translation for the listener.
        d.gate = new LiveGate({
          scriptRule: (() => {
            const a = scriptOf(this.profile.outputCode(this.languages[from]));
            const b = scriptOf(this.profile.outputCode(this.languages[to]));
            return !!a && !!b && a !== b;
          })(),
          // Speech in a third Latin language (English in a French↔Chinese pair) is translated for the user only.
          foreignRule: (() => {
            const codes = [from, to].map((k) => this.profile.outputCode(this.languages[k]));
            const latin = codes.find((c) => scriptOf(c) === 'latin');
            return latin && codes.some((c) => scriptOf(c) === 'cjk') ? { code: latin, toUser: to === 'A' } : null;
          })(),
          // Doubao (one fixed language per session): the session whose language is Chinese (else English) writes what was really said.
          faithful: (() => {
            if (!this.profile.ownTranscript) return null;
            const base = (k) => String(this.profile.outputCode(this.languages[k]) ?? '').split('-')[0];
            const anchor = [base(from), base(to)].includes('zh') ? 'zh' : 'en';
            return base(from) === anchor;
          })(),
          // the languages of this direction (service codes, base only), to compare with the language the service says is spoken
          peerNeedsOutput: this.profile.ownTranscript && (() => { const b = (k) => String(this.profile.outputCode(this.languages[k]) ?? '').split('-')[0]; const anchor = [b(from), b(to)].includes('zh') ? 'zh' : 'en'; return b(from) !== anchor; })(),
          sourceBase: String(this.profile.outputCode(this.languages[from]) ?? '').split('-')[0],
          targetBase: String(this.profile.outputCode(this.languages[to]) ?? '').split('-')[0],
          ...this.gateOptions,
          fallback: () => {
            const sibling = turn.dirs.find((x) => x !== d);
            return !(sibling?.gate?.mode === 'play' && sibling.gate.basis === 'compare');
          },
        });
      }
      turn.dirs.push(d);
      d.session.connect();
    }
    const onChunk = ({ pcm16, sampleRate, level }) => {
      if (this.turnId !== id) return;
      if (!turn.live) {
        turn.live = true;
        this.setState(STATE.LISTENING);
        this.armIdleStop(turn);
        this.watchSessions(turn);
        this.armStallMonitor(turn, onChunk);
      }
      // Optional echo guard: silence instead of the microphone while our own voice plays.
      // Echo guard: optional while any voice plays; and always, for services without a text echo filter, while the voice
      // comes out of the phone's SPEAKER (it goes straight back into the microphone; the headset does not).
      const speakerOn = this.profile.muteOnSpeaker && (this.speakerCount > 0 || Date.now() < turn.quietUntilSpeaker);
      const silent = (this.muteWhilePlaying && (this.playingCount > 0 || Date.now() < turn.quietUntil)) || speakerOn;
      // What the service did NOT hear because of the echo guard: the journal says how much (a continuous speaker loses it).
      turn.heardSec = (turn.heardSec ?? 0) + pcm16.byteLength / 2 / sampleRate;
      if (silent) {
        turn.mutedSec = (turn.mutedSec ?? 0) + pcm16.byteLength / 2 / sampleRate;
        if (!turn.mutedNoted) {
          turn.mutedNoted = true;
          this.emit({ type: 'note', text: 'option « couper le micro pendant la voix traduite » active : pendant la lecture, ce qui est dit n\'est PAS envoyé au service' });
        }
      }
      if (level > 0.1 && !silent) {
        (turn.voiced ??= []).push(Date.now()); // the microphone really heard a voice (see watchSessions)
        if (turn.voiced.length > 400) turn.voiced.shift();
      }
      const audio = toLiveAudio(pcm16, sampleRate, { silence: silent, rate: this.profile.inputRate });
      // Low bandwidth: nothing is sent while nobody speaks (a short hangover, a pre-roll and a keep-alive excepted).
      if (this.lowBandwidth && !turn.sendGate) turn.sendGate = new SendGate(this.sendGateOptions);
      const toSend = turn.sendGate ? turn.sendGate.step(audio, () => toLiveAudio(pcm16, sampleRate, { silence: true, rate: this.profile.inputRate }), level) : [audio];
      // The detector the routing relies on is gone (Doubao): nothing tells the language any more. Both sessions listen again and both
      // voices are played — a repetition in one ear rather than a person who is no longer translated.
      if (turn.router && !turn.router.broadcast && this.profile.ownTranscript && turn.spotter?.dead) {
        turn.router.broadcast = true;
        for (const d of turn.dirs) d.gate.route();
        this.emit({ type: 'note', text: 'aiguillage : le détecteur de langue est arrêté → les deux sens écoutent et parlent de nouveau (une répétition est possible)' });
      }
      if (turn.router) this.pollHeld(turn);
      if (Date.now() - (turn.healthAt ?? 0) >= 1000) this.checkHealth(turn);
      let quiet = null;
      for (const piece of toSend) {
        if (turn.router && !turn.router.broadcast) {
          const r = turn.router;
          const to = r.push(piece, silent ? 0 : level, Date.now(), (pcm16.byteLength / 2 / sampleRate) * 1000);
          if (r.utterStartAt !== turn.lagSeen) {
            // a sentence begins after a long silence: the session owes nothing, its next voice measures its delay
            turn.lagSeen = r.utterStartAt;
            turn.dirs[to].lagRef = r.prevVoiceEndAt == null || r.utterStartAt - r.prevVoiceEndAt >= 2500 ? r.utterStartAt : null;
          }
          quiet ??= toLiveAudio(pcm16, sampleRate, { silence: true, rate: this.profile.inputRate });
          turn.dirs.forEach((d, i) => d.session.sendAudio(i === to ? piece : quiet));
        } else for (const d of turn.dirs) d.session.sendAudio(piece);
        turn.spotter?.sendAudio(piece);
      }
      // The service bills the audio it receives, per session.
      const seconds = (pcm16.byteLength / 2 / sampleRate) * toSend.length;
      const { send, transcribe } = this.profile.usage;
      if (seconds > 0) this.recordUsage({ [send]: seconds * (this.profile.usage.shared ? 1 : turn.dirs.length), ...(transcribe ? { [transcribe]: seconds } : {}), ...(turn.spotter ? { dgNova3Sec: seconds } : {}) });
      this.emit({ type: 'level', level });
    };

    // A mic released at rest (micIdle.js) is reopened here: say how long it took, and watch that audio really comes.
    const wasClosed = !this.mic.running;
    const openStart = Date.now();
    this.mic.resetTurnStats?.();
    turn.startup = this.mic
      .open()
      .then(() => {
        if (this.turnId !== id) return;
        if (wasClosed) this.emit({ type: 'note', text: `micro rouvert au premier appui en ${Date.now() - openStart} ms` });
        this.mic.setSink(onChunk);
        this.armWatchdog(turn, onChunk);
      })
      .catch((error) => this.fail(id, error));
    await turn.startup;
  }

  /**
   * If no audio arrives shortly after the tap, the recorder (warm, or just reopened) delivers nothing: restart it once, and if it
   * is still silent, say so instead of leaving the user on « Préparation… » forever (same safety net as the classic engine).
   */
  armWatchdog(turn, onChunk, retried = false) {
    turn.watchdog = this.timers.setTimeout(async () => {
      const id = turn.id;
      if (this.turnId !== id || turn.live || turn.ended) return;
      this.emit({ type: 'note', text: `micro : aucun son reçu ${Math.round(this.noAudioMs)} ms après l'appui${retried ? ' (2ᵉ essai)' : ''} → ${retried ? 'abandon' : 'redémarrage'}` });
      if (retried) {
        return this.fail(id, new Error("Le micro ne renvoie aucun son. Vérifiez la permission Micro de l'app dans les réglages du téléphone."));
      }
      try {
        await this.mic.restart();
        if (this.turnId !== id || turn.live || turn.ended) return;
        this.mic.setSink(onChunk);
        this.armWatchdog(turn, onChunk, true);
      } catch (error) {
        this.fail(id, error);
      }
    }, this.noAudioMs);
    turn.watchdog.unref?.();
  }

  /** The service tells which language the speaker uses: every direction's gate knows it (a direction that outputs it only repeats). */
  /** The turn whose sessions call back is still the current one, and its sessions are not closed (late events are ignored). */
  alive(turn) {
    return this.turnId === turn.id && !turn.closed;
  }

  onSpokenLanguage(turn, code, strong = false, d = null) {
    if (!this.alive(turn)) return;
    for (const x of turn.dirs) x.gate?.spoken(code, Date.now(), turn.spotter?.code, strong);
    if (!turn.router || turn.router.broadcast) return;
    // Which direction translates FROM the language spoken? `code` null: « not the language the detector knows », so the other one.
    const from = (x) => langBase(this.profile.outputCode(this.languages[x.from]));
    const said = code ? langBase(code) : null;
    const spotted = langBase(turn.spotter?.code);
    const index = said ? turn.dirs.findIndex((x) => from(x) === said) : spotted ? turn.dirs.findIndex((x) => from(x) !== spotted) : -1;
    if (index < 0) return; // a third language: the route stays
    const why = d ? `le service annonce « ${said} »` : said ? `le détecteur entend « ${said} »` : `le détecteur n'entend pas « ${spotted} »`;
    this.applyRoute(turn, turn.router.evidence(index, Date.now(), { sure: Boolean(said) || strong, from: d ? turn.dirs.indexOf(d) : null }), why);
    this.pollHeld(turn);
  }

  /**
   * What the user must know while the turn goes on, in a few words (null: all is well). It was only written in the journal: a
   * connection being replaced or a voice 8 s behind looked like an app that had stopped working.
   */
  checkHealth(turn) {
    if (this.turnId !== turn.id || turn.closed) return;
    turn.healthAt = Date.now();
    const behind = Math.max(0, ...[...turn.streams].map((s) => s.waiting ?? 0));
    const vars = { s: Math.round(behind) };
    let text = null;
    if (turn.dirs.some((d) => /^reconnecting/.test(d.status ?? ''))) text = 'Reconnexion au service…';
    else if (behind >= 4) text = 'Voix en retard de {s} s';
    else if (turn.router?.broadcast) text = 'Détection de langue arrêtée : une répétition est possible';
    const key = text ? `${text}${text.includes('{s}') ? vars.s : ''}` : null;
    if (key === (turn.health ?? null)) return;
    turn.health = key;
    this.emit({ type: 'health', text, vars });
  }

  /** Voice that waited for the language of its sentence to be known (RouteGate.unconfirmed): played as soon as it is. */
  pollHeld(turn) {
    for (const d of turn.dirs) {
      const ready = d.gate?.poll?.() ?? [];
      if (!ready.length) continue;
      ready.forEach((samples) => this.play(turn, d, samples));
      this.armBurst(turn, d);
    }
  }

  /** What the session that listens wrote is in the OTHER language (the script of its target, or its function words): the speaker changed. */
  textEvidence(turn, d) {
    if (!turn.router || turn.router.broadcast || !d.faithful || turn.dirs[turn.router.current] !== d) return;
    const index = turn.dirs.indexOf(d);
    const [from, to] = [d.from, d.to].map((k) => this.profile.outputCode(this.languages[k]));
    // Only what was written since the sentence being said began: the words of the previous one say nothing about who speaks now.
    // The transcript is late (0.5 s, sometimes 1.5 s): what arrives right after a sentence begins still describes the previous one.
    const begun = turn.router.utterStartAt;
    const r = turn.router;
    if (begun != null && turn.textLagOf !== begun && r.switchedAt < begun && (r.prevVoiceEndAt == null || begun - r.prevVoiceEndAt >= 3000)) {
      // the first words after a long silence: how late this service writes (measured, not assumed)
      turn.textLagOf = begun;
      const lag = Date.now() - begun;
      if (lag >= 150 && lag <= 5000) {
        (turn.textLags ??= []).push(lag);
        if (turn.textLags.length > 5) turn.textLags.shift();
      }
    }
    const lags = [...(turn.textLags ?? [])].sort((a, b) => a - b);
    const late = Math.max(400, 0.8 * (lags[Math.floor(lags.length / 2)] ?? 0));
    const written = d.gate.reference(Date.now(), begun == null ? 5000 : Math.min(5000, Date.now() - begun - late));
    if (!written.trim()) return;
    let sure = false;
    let why = '';
    if (scriptOf(from) && scriptOf(to) && scriptOf(from) !== scriptOf(to)) {
      const script = clearScript(tailText(written, 5));
      if (script && script === scriptOf(from)) turn.router.evidence(index, Date.now(), { from: index }); // its own language: confirmed
      if (script !== scriptOf(to)) return this.pollHeld(turn);
      sure = script === 'cjk'; // a few Latin words in a row can be names inside Chinese: two hints are needed
      why = `le texte entendu est écrit en ${script === 'cjk' ? 'caractères non latins' : 'lettres latines'}`;
    } else {
      const lang = latinLanguageOf(tailText(written, 8));
      if (lang && lang === langBase(from)) turn.router.evidence(index, Date.now(), { from: index });
      if (!lang || lang !== langBase(to)) return this.pollHeld(turn);
      why = `les derniers mots entendus sont en « ${lang} »`;
    }
    this.applyRoute(turn, turn.router.evidence(1 - index, Date.now(), { sure, from: index }), why);
    this.pollHeld(turn);
  }

  /** The route changed: the start of the sentence goes to the right session, the one we leave only finishes what it owes. */
  applyRoute(turn, change, why) {
    if (!change) return;
    const now = Date.now();
    const [left, next] = [turn.dirs[change.from], turn.dirs[change.to]];
    for (const piece of change.replay) next.session.sendAudio(piece);
    // what the direction we leave translated so far is a passage of its own (kept in the history as read)
    if (left.outText.trim() && left.gate.playing) this.emitSegment(turn, left, true);
    left.gate.unroute(now, { legitUntil: change.legitUntil, since: change.since });
    left.lagRef = null;
    next.lagRef = change.replayMs && (next.gate.lastOutAt == null || now - next.gate.lastOutAt >= 2500) ? now : null;
    next.gate.route(now);
    if (change.replayMs) this.recordUsage({ [this.profile.usage.send]: change.replayMs / 1000 });
    this.emit({ type: 'note', text: `aiguillage : le micro passe de ${left.from}→${left.to} à ${next.from}→${next.to} (${why})${change.replayMs ? ` · ${(change.replayMs / 1000).toFixed(1)} s de parole renvoyées au bon sens` : ''}${left.gate.dropped ? ` · ${left.gate.dropped} morceaux de voix retenus puis écartés (répétition)` : ''} · ${left.from}→${left.to} : ${left.gate.why}` });
    this.render(next);
  }

  /**
   * The detector wrote words (it knows only the spotted language). When the session that starts from that language wrote nearly the same
   * words, that language IS spoken; when it wrote something else (a made-up text from foreign speech), it is NOT. Decides where the
   * confidence of the detector alone could not (« not French » flickers on quiet French, nothing is said on a short sentence).
   */
  onSpotterText(turn, text, final) {
    if (!this.alive(turn)) return;
    const code = turn.spotter?.code;
    if (!code) return;
    const now = Date.now();
    const log = (turn.spotLog ??= []);
    if (final) {
      log.push({ at: now, text });
      turn.spotFresh = true; // a new final text: the verdict may be told again (see checkSpotted)
    } else turn.spotInterim = { at: now, text };
    while (log.length && log[0].at < now - 12000) log.shift();
    for (const x of turn.dirs) x.gate?.detected(text, final, now);
    this.checkSpotted(turn, now);
  }

  checkSpotted(turn, now = Date.now()) {
    const code = turn.spotter?.code;
    const own = turn.dirs.find((x) => String(this.profile.outputCode(this.languages[x.from]) ?? '').split('-')[0] === code);
    if (!own?.gate || !turn.spotLog) return;
    // routed: a session that is not listening wrote nothing to compare the detector's words with
    if (turn.router && !turn.router.broadcast && turn.dirs[turn.router.current] !== own) return;
    const detected = [...turn.spotLog.filter((e) => e.at >= now - 8000).map((e) => e.text), turn.spotInterim && turn.spotInterim.at >= now - 3000 ? turn.spotInterim.text : ''].join(' ');
    const written = own.gate.reference(now, 8000);
    const ratio = transcriptMatch(detected, written);
    if (ratio === null) return;
    const verdict = ratio >= 0.5 ? code : ratio <= 0.2 ? null : undefined;
    if (verdict === undefined) return;
    const changed = turn.textVerdict !== verdict;
    if (changed) {
      turn.textVerdict = verdict;
      this.emit({ type: 'note', text: `langue du son d'après le texte : ${verdict ?? 'autre que ' + code} (le détecteur et la session « ${code} » ${verdict ? 'ont écrit les mêmes mots' : 'ont écrit des mots différents'}, ${Math.round(ratio * 100)} %)` });
    }
    // The same verdict is told again only on new evidence (a final text of the detector): re-telling it at every event re-stamped an
    // 8 s old verdict with « now », and the previous speaker's language stayed fresh after the other one had started.
    if (!changed && !turn.spotFresh) return;
    turn.spotFresh = false;
    this.onSpokenLanguage(turn, verdict, verdict === null);
  }

  onText(turn, d, kind, delta) {
    if (!this.alive(turn)) return;
    (d.events ??= []).push(Date.now()); // when this direction last heard / said something (see watchSessions)
    if (d.events.length > 40) d.events.shift();
    // ONE session transcribes the speech and shares it; a service that sends its transcript anyway (Gemini does, from every
    // session) must not be counted twice: the history and the gate would get every piece doubled.
    if (kind === 'in' && (this.profile.ownTranscript || turn.router)) {
      // This session's own transcript of what IT heard (not shared: another session hears another language).
      d.stats.inChars += delta.length;
      this.armIdleStop(turn);
      d.inText += delta;
      if (turn.spotter) this.checkSpotted(turn);
      for (const x of turn.dirs) if (x !== d) x.gate?.hearSibling?.(delta); // every text counts for « Chinese is spoken right now »
      if (d.gate?.faithful !== false) for (const x of turn.dirs) if (x !== d) x.gate?.hear(delta); // only a faithful transcript tells the language spoken
      const released = d.gate ? d.gate.text('in', delta) : [];
      released.forEach((samples) => this.play(turn, d, samples));
      this.textEvidence(turn, d);
      this.armBurst(turn, d);
      this.render(d);
      return;
    }
    if (kind === 'in' && !d.transcriber) return;
    d.stats[kind === 'in' ? 'inChars' : 'outChars'] += delta.length;
    if (kind === 'in') {
      // The source transcript describes the speech, not one direction: every direction (and its gate) gets it.
      this.armIdleStop(turn);
      for (const x of turn.dirs) {
        x.inText += delta;
        const released = x.gate ? x.gate.text('in', delta) : [];
        released.forEach((samples) => this.play(turn, x, samples));
        this.armBurst(turn, x);
        this.render(x);
      }
      return;
    }
    d.firstOutAt ??= Date.now();
    d.outText += delta;
    if (this.checkLoop(turn, d)) return;
    // a translation exists: the transcript this session wrote is a real one (see LiveGate.confirmPeer)
    if (this.profile.ownTranscript && d.gate?.faithful !== false && delta.trim()) for (const x of turn.dirs) if (x !== d) x.gate?.confirmPeer?.();
    const released = d.gate ? d.gate.text('out', delta) : [];
    released.forEach((samples) => this.play(turn, d, samples));
    this.armBurst(turn, d);
    this.render(d);
    // Long passage: cut a history segment now (not while the gate is still undecided: it needs the text).
    if (d.outText.length >= SEGMENT_MAX_CHARS && (!d.gate || d.gate.mode !== 'undecided')) this.emitSegment(turn, d, true);
  }

  onAudio(turn, d, samples, rate) {
    if (!this.alive(turn)) return;
    if (d.looping) return this.armBurst(turn, d); // the service is saying the previous passage again: nothing of it is played
    d.rate = rate;
    d.stats.audio++;
    if (this.profile.usage.receive) this.recordUsage({ [this.profile.usage.receive]: samples.length / rate });
    if (rmsLevel(samples) < SILENCE_LEVEL) {
      // Silence: it only keeps the cadence of a voice that is already playing. It must not open a burst, be held by the
      // gate or keep a finished burst alive (the service may stream silence all the time).
      if (d.stream) d.stream.push(samples);
      return;
    }
    d.stats.loud++;
    // Routed: how long this service takes between the start of a sentence and the first voice of its translation (see RouteGate.unroute).
    // `lagRef` is set when a sentence reaches a session that owed nothing: this voice can only be its answer.
    if (d.lagRef != null) {
      d.gate?.noteLag?.(Date.now() - d.lagRef);
      d.lagRef = null;
    }
    d.firstAudioAt ??= Date.now();
    const chunks = d.gate ? d.gate.audio(samples) : [samples];
    chunks.forEach((chunk) => this.play(turn, d, chunk));
    this.armBurst(turn, d);
  }

  /** What the screen shows: the speaker's words on his side, the translation on the listener's. Only for the real direction. */
  render(d) {
    if (d.gate && !d.gate.playing) return;
    if (d.inText.trim()) this.emit({ type: 'interim', side: d.from, text: d.inText.trim() });
    if (d.outText.trim()) this.emit({ type: 'translation', side: d.to, text: d.outText.trim() });
  }

  play(turn, d, samples) {
    if (!d.stream) {
      const stream = new TtsStream();
      stream.sampleRate = d.rate;
      stream.pushed = 0;
      d.stream = stream;
      turn.streams.add(stream);
      this.playingCount++;
      const startedAt = Date.now(); // the burst begins here: a wait before its voice can start means the voice is behind
      const toSpeaker = this.audio.routeOf?.(PAN[d.to]) === 'speaker';
      if (toSpeaker) this.speakerCount++;
      // In order PER DIRECTION (the next burst of this ear waits for this one); the two ears play independently.
      d.chain = (d.chain ?? Promise.resolve())
        .then(async () => {
          if (this.turnId !== turn.id) return null;
          const state = this.audio.ctx?.state;
          if (state && state !== 'running') {
            // The audio engine of the phone can be suspended (another app took the sound): wake it up, WAIT until it really runs
            // (a voice started on a suspended engine is silent or garbled), and say what came out of it.
            this.emit({ type: 'note', text: `lecture ${d.from}→${d.to} : moteur audio « ${state} » → réveil` });
            try {
              const after = this.audio.ensureRunning ? await this.audio.ensureRunning() : (await this.audio.ctx.resume?.(), this.audio.ctx?.state);
              if (after !== 'running') this.emit({ type: 'note', text: `lecture ${d.from}→${d.to} : moteur audio après le réveil : ${after}` });
            } catch (error) {
              this.emit({ type: 'note', text: `lecture ${d.from}→${d.to} : réveil du moteur audio impossible (${error?.message ?? error})` });
            }
          }
          this.emit({ type: 'note', text: `lecture ${d.from}→${d.to} démarrée sur ${toSpeaker ? 'le haut-parleur' : 'le casque'}${toSpeaker ? '' : ` (moteur audio : ${this.audio.ctx?.state ?? '?'})`}${Date.now() - startedAt > 1500 ? ` · en attente depuis ${((Date.now() - startedAt) / 1000).toFixed(1)} s` : ''}` });
          if (toSpeaker && this.profile.muteOnSpeaker && !turn.speakerMuteNoted) {
            turn.speakerMuteNoted = true;
            this.emit({ type: 'note', text: 'haut-parleur : le micro est coupé pendant sa lecture (évite que le téléphone se réécoute)' });
          }
          // lagMs: how long this burst waited for the previous one. The audio piled up meanwhile is what the catch-up can speed through
          // (it only speeds up while audio is waiting, so it never runs the voice dry)
          // A burst that waited more than 3 s behind the previous one (a long speech: the translated voice lasts longer than the speech and
          // the queue only grows — 22 s behind after a minute and a half) is read up to ×1.3 faster until the voice is back on time.
          return this.audio.playStream(stream, PAN[d.to], { lagMs: Math.max(0, Date.now() - startedAt - 300), catchUp: true, minLagMs: 3000, whenBehind: true, adaptiveOptions: { upAt: 3, maxBoost: 0.3, cap: 1.5 } });
        })
        .catch((error) => this.emit({ type: 'note', text: `lecture du flux live impossible : ${error?.message ?? error}` }))
        .then(() => {
          this.emit({ type: 'note', text: `lecture ${d.from}→${d.to} terminée : ${(stream.pushed / stream.sampleRate).toFixed(1)} s de voix reçues${stream.maxWaiting != null ? ` · réserve de voix max ${stream.maxWaiting.toFixed(1)} s` : ''}${stream.maxSpeed > 1.02 ? ` · accélérée jusqu'à ×${stream.maxSpeed.toFixed(2)}` : ''}` });
          turn.streams.delete(stream);
          this.playingCount = Math.max(0, this.playingCount - 1);
          turn.quietUntil = Date.now() + 600;
          if (toSpeaker) {
            this.speakerCount = Math.max(0, this.speakerCount - 1);
            turn.quietUntilSpeaker = Date.now() + 700;
          }
          this.syncState(turn);
        });
      this.syncState(turn);
    }
    d.stream.pushed += samples.length;
    d.stream.push(samples);
  }

  armBurst(turn, d) {
    this.timers.clearTimeout(d.timer);
    d.timer = this.timers.setTimeout(() => this.endBurst(turn, d), this.burstGapMs);
    d.timer.unref?.();
  }

  /** A run of speech is over: close its voice stream and keep it in the history. */
  endBurst(turn, d) {
    this.timers.clearTimeout(d.timer);
    if (this.turnId !== turn.id) return;
    if (d.gate) d.gate.flush().forEach((samples) => this.play(turn, d, samples));
    d.stream?.finish();
    d.stream = null;
    this.emitSegment(turn, d);
    d.gate?.reset();
  }

  /**
   * Gemini 4 got stuck in a meeting: after the speaker switched language it said the SAME passage (same words heard, same translation,
   * same 5.8 s of voice) every 10 s, three times, instead of translating what was said. A passage that repeats the previous one of this
   * direction word for word (long enough not to be a real « yes, yes »), within 45 s, is that loop: its voice is cut and the session is
   * replaced by a fresh one.
   */
  checkLoop(turn, d) {
    if (d.looping) return true;
    const last = d.lastPassage;
    if (!last || Date.now() - last.at > LOOP_WINDOW_MS) return false;
    const heard = loopKey(d.inText);
    const said = loopKey(d.outText);
    if (heard.length < 20 || said.length < 15) return false;
    if (!last.heard.startsWith(heard) || !last.said.startsWith(said)) return false;
    d.looping = true;
    d.stream?.abort();
    d.stream = null;
    this.emit({ type: 'note', text: `${this.profile.label} ${d.from}→${d.to} : le service répète le passage précédent mot pour mot (boucle) → son coupé, session remplacée` });
    if (typeof d.session?.restart === 'function') d.session.restart('boucle : le même passage répété');
    return true;
  }

  /** The words of the current passage go to the history and the journal; the voice carries on (no gap needed). */
  emitSegment(turn, d, soft = false) {
    if (d.looping) {
      if (!soft) {
        this.emit({ type: 'note', text: `passage ${d.from}→${d.to} non lu (répétition du passage précédent par le service) : « ${excerpt(d.inText.trim())} »` });
        d.gate?.trace.splice(0);
        d.lastPassage.at = Date.now(); // a loop goes on: the next turn of it is caught too
        d.looping = false;
        d.delays = [];
        d.inText = '';
        d.outText = '';
        d.firstOutAt = null;
        d.firstAudioAt = null;
      }
      return;
    }
    const real = !d.gate || d.gate.playing;
    const source = d.inText.trim();
    const translated = d.outText.trim();
    if (!soft && source && translated) d.lastPassage = { heard: loopKey(source), said: loopKey(translated), at: Date.now() };
    if ((source || translated) && (real || !soft)) {
      this.emit({
        type: 'note',
        text: `passage ${d.from}→${d.to} ${real ? 'lu' : 'non lu (répétition ou rien à traduire)'} [texte dès ${clock(d.firstOutAt)}, son dès ${clock(d.firstAudioAt)}] : « ${excerpt(source)} » → « ${excerpt(translated)} »`,
      });
      const decisions = d.gate?.trace.splice(0) ?? [];
      if (decisions.length) {
        this.emit({
          type: 'note',
          text: `  filtre ${d.from}→${d.to} : ${decisions.map((x) => `${clock(x.at)} ${x.mode === 'play' ? 'lit' : 'coupe'} (${x.basis}, ${x.why})`).join(' ; ')}`,
        });
      }
    }
    if (real && source && translated) {
      this.emit({
        type: 'segment',
        from: d.from,
        to: d.to,
        fromLang: this.languages[d.from],
        toLang: this.languages[d.to],
        source,
        translated,
        at: Date.now(),
        service: this.profile.label,
        delayMs: d.delays.length ? Math.round(d.delays.reduce((a, b) => a + b, 0) / d.delays.length) : undefined,
      });
    }
    d.delays = [];
    d.inText = '';
    d.outText = '';
    d.firstOutAt = null;
    d.firstAudioAt = null;
  }

  syncState(turn) {
    if (!turn.ended || this.turnId !== turn.id) return;
    if (turn.closed && this.state === STATE.IDLE) return; // the turn is over: nothing brings it back out of rest
    const next = this.playingCount > 0 ? STATE.SPEAKING : STATE.PROCESSING;
    if (this.state !== next) this.setState(next);
  }

  /**
   * A Doubao session can go mute (the service keeps the socket open but answers nothing) while the other direction still hears the
   * speech: the English translation was missing for 40 s in a meeting. When one direction got no text for 15 s while its sibling got
   * at least 4, the mute session is replaced (at most once every 30 s).
   */
  watchSessions(turn) {
    if (!(this.profile.ownTranscript || turn.router) || turn.sessionWatch) return;
    const WINDOW = this.watchWindowMs ?? 9000;
    const MIN_VOICED = this.watchMinVoiced ?? 30; // microphone chunks (100 ms each) with a voice: 3 s
    turn.sessionWatch = this.timers.setInterval(() => {
      if (this.turnId !== turn.id) return;
      const now = Date.now();
      const count = (x) => (x.events ?? []).filter((t) => now - t <= WINDOW).length;
      const opened = (d) => now - (d.openedAt ?? turn.startedAt ?? now) >= WINDOW + 5000;
      const restartable = (d) => typeof d.session?.restart === 'function' && opened(d) && now - (d.lastRestartAt ?? 0) >= 30000;
      // 1. everybody is mute although the microphone hears a voice: the connections are dead (the service only says so ~2 minutes later,
      // « Timeout waiting next packet »), replace them all now.
      const voicedAt = (turn.voiced ?? []).filter((t) => now - t <= WINDOW);
      const voiced = voicedAt.length;
      const heard = turn.dirs.reduce((n, d) => n + count(d), 0);
      // the voice has to be there since (almost) the start of the window, not just have begun: a service takes a moment to answer a first sentence
      const sinceStart = voiced > 0 ? now - voicedAt[0] >= WINDOW * 0.8 : false;
      if (voiced >= MIN_VOICED && sinceStart && heard === 0 && turn.dirs.every(restartable)) {
        this.emit({ type: 'note', text: `${this.profile.label} : aucun texte depuis ${Math.round(WINDOW / 1000)} s alors que le micro entend une voix (${(voiced / 10).toFixed(0)} s) → connexions remplacées` });
        for (const d of turn.dirs) {
          d.lastRestartAt = now;
          d.session.restart('connexion morte');
        }
        // The network keeps dropping: send only the speech from now on (silence is the biggest part of a conversation), the low-bandwidth mode.
        turn.deadCount = (turn.deadCount ?? 0) + 1;
        if (turn.deadCount >= 3 && !turn.sendGate) {
          turn.sendGate = new SendGate(this.sendGateOptions);
          this.emit({ type: 'note', text: `${this.profile.label} : réseau instable (${turn.deadCount} connexions mortes) → mode faible débit : seule la parole est envoyée` });
        }
        return;
      }
      // 2. one direction is mute while its sibling still hears the speech: replace the mute one.
      if (turn.router && !turn.router.broadcast) return; // routed: the direction that does not listen is rightly mute
      for (const d of turn.dirs) {
        const sibling = turn.dirs.find((x) => x !== d);
        if (!sibling || !restartable(d)) continue;
        if (count(sibling) >= 4 && count(d) === 0) {
          d.lastRestartAt = now;
          this.emit({ type: 'note', text: `${this.profile.label} ${d.from}→${d.to} : aucun texte depuis ${Math.round(WINDOW / 1000)} s alors que l'autre sens en reçoit (${count(sibling)}) → session remplacée` });
          d.session.restart('session muette');
        }
      }
    }, 3000);
    turn.sessionWatch.unref?.();
  }

  armIdleStop(turn) {
    this.timers.clearTimeout(turn.idleStopTimer);
    if (!this.idleStopMs) return;
    turn.idleStopTimer = this.timers.setTimeout(() => {
      if (this.turnId !== turn.id || turn.ended) return;
      this.emit({ type: 'idle-stop', minutes: Math.round(this.idleStopMs / 60000) });
      this.cancel();
    }, this.idleStopMs);
    turn.idleStopTimer.unref?.();
  }

  /** Android can silence a background app's microphone: restart the capture and re-attach to the turn. */
  armStallMonitor(turn, onChunk) {
    this.timers.clearInterval(turn.stallTimer);
    turn.stallTimer = this.timers.setInterval(async () => {
      if (this.turnId !== turn.id || turn.ended || turn.restarting) return;
      const problem = micProblem(this.mic.stats, Date.now(), { stallMs: this.stallMs });
      if (!problem && turn.stuck && Date.now() - (turn.lastRestartAt ?? 0) > 3000) {
        this.emit({ type: 'note', text: `micro de nouveau audible après ${turn.stuck} tentative(s)` });
        turn.stuck = 0;
      }
      if (!problem || Date.now() - (turn.lastRestartAt ?? 0) < 10000) return;
      turn.lastRestartAt = Date.now();
      turn.restarting = true;
      // The same silence after several restarts (screen off: Android keeps the background microphone muted): escalate instead of
      // repeating the same restart for minutes — another audio source, and the app is told so it can renew its foreground service.
      turn.stuck = (turn.stuck ?? 0) + 1;
      this.emit({ type: 'note', text: `${problem} → redémarrage${turn.stuck > 1 ? ` (${turn.stuck}ᵉ tentative)` : ''}` });
      try {
        if (turn.stuck >= 3) {
          const sources = ['voice_recognition', 'mic', 'camcorder', 'unprocessed'];
          const current = this.mic.config?.source ?? 'voice_recognition';
          const next = sources[(Math.max(0, sources.indexOf(current)) + 1) % sources.length];
          this.mic.setSource?.(next);
          this.emit({ type: 'note', text: `micro toujours muet : essai avec la source « ${next} » et renouvellement du service d'arrière-plan` });
          this.emit({ type: 'mic-stuck', attempt: turn.stuck });
        }
        const limitMs = this.micRestartTimeoutMs ?? MIC_RESTART_TIMEOUT_MS;
        await this.withTimeout(this.mic.restart(), limitMs, `pas de réponse en ${Math.round(limitMs / 1000)} s`);
        if (this.turnId === turn.id && !turn.ended) this.mic.setSink(onChunk);
        this.emit({ type: 'note', text: 'micro redémarré' });
      } catch (error) {
        this.emit({ type: 'note', text: `redémarrage du micro impossible : ${error?.message ?? error}` });
      }
      turn.restarting = false;
    }, Math.max(100, Math.min(1000, this.stallMs)));
    turn.stallTimer.unref?.();
  }

  /** `promise`, or a rejection with `message` after `ms` (the promise itself is left to settle on its own). */
  withTimeout(promise, ms, message) {
    let timer;
    const limit = new Promise((_, reject) => {
      timer = this.timers.setTimeout(() => reject(new Error(message)), ms);
      timer?.unref?.();
    });
    Promise.resolve(promise).catch(() => {}); // given up on time-out: nobody listens any more
    return Promise.race([promise, limit]).finally(() => this.timers.clearTimeout(timer));
  }

  /** Tap on a zone while listening: stop sending, let the service flush the last words, play them, go idle. */
  async endTurn() {
    const turn = this.turn;
    if (!turn || turn.id !== this.turnId) return;
    if (this.state !== STATE.STARTING && this.state !== STATE.LISTENING) return;
    const { id } = turn;
    try {
      await turn.startup;
      if (this.turnId !== id) return;
      turn.ended = true;
      this.clearTimers(turn);
      this.setState(STATE.PROCESSING);
      if (this.tailMs > 0) await new Promise((r) => this.timers.setTimeout(r, this.tailMs));
      this.mic.setSink(null);
      if (this.turnId !== id) return;
      turn.spotter?.abort();
      await Promise.all(turn.dirs.map((d) => d.session.close()));
      turn.closed = true; // a session that still calls back now (late audio or text) must not open a voice or wake the turn up
      if (this.turnId !== id) return;
      turn.dirs.forEach((d) => this.endBurst(turn, d));
      this.reportStats(turn);
      this.flushUsage();
      await Promise.all(turn.dirs.map((x) => x.chain));
      if (this.turnId === id) {
        this.setState(STATE.IDLE);
        this.warmConnections();
      }
    } catch (error) {
      this.fail(id, error);
    }
  }

  /** One line per direction in the journal: what the service really sent during the turn. */
  reportStats(turn) {
    const m = this.mic.stats;
    if (m && turn?.live) {
      if (turn.sendGate) this.emit({ type: 'note', text: `faible débit : ${Math.round(turn.sendGate.ratio_sent * 100)} % du son envoyé au service (le reste était du silence)` });
      this.emit({ type: 'note', text: `micro : ${m.chunks} paquets au total, crête ${(m.peak ?? 0).toFixed(3)}, gain ×${Number(m.gain ?? 1).toFixed(1)}, ${m.zeroChunks ?? 0} paquets à zéro (${m.backend ?? '—'})` });
    }
    if (this.muteWhilePlaying && turn?.heardSec) {
      const share = Math.round(((turn.mutedSec ?? 0) / turn.heardSec) * 100);
      this.emit({ type: 'note', text: `micro coupé pendant la lecture (option active) : ${(turn.mutedSec ?? 0).toFixed(1)} s sur ${turn.heardSec.toFixed(1)} s (${share} %) non envoyées au service` });
    }
    if (turn?.router) {
      const r = turn.router;
      const lags = [...(turn.voiceLags ?? [])].sort((a, b) => a - b);
      this.emit({ type: 'note', text: `aiguillage : ${r.switches} changements de sens pour ${r.utterances} prises de parole · indice de langue ${r.evidenceLagMs == null ? 'jamais reçu' : `${(r.evidenceLagMs / 1000).toFixed(1)} s après le début d'une phrase`} · délai de la voix ${lags.length ? (lags[Math.floor((lags.length - 1) / 2)] / 1000).toFixed(1) + ' s' : 'non mesuré'} · crête du micro ${r.peak.toFixed(3)}${r.broadcast ? ' · fini avec les deux sens à l\'écoute (détecteur arrêté)' : ''}` });
    }
    for (const d of turn?.dirs ?? []) {
      this.emit({
        type: 'note',
        text: `${this.profile.label} ${d.from}→${d.to} : ${d.stats.audio} morceaux audio reçus (${d.stats.loud} avec de la voix), ${d.stats.inChars} car. entendus, ${d.stats.outChars} car. traduits`,
      });
    }
  }

  fail(id, error) {
    if (this.turnId !== id) return;
    this.cancel();
    this.emit({ type: 'error', error });
  }

  cancel() {
    this.turnId++;
    const turn = this.turn;
    if (turn?.live && !turn.ended) {
      // A hard stop must not lose the passage in progress: it goes to the history like any other.
      turn.dirs.forEach((d) => {
        d.gate?.flush();
        this.emitSegment(turn, d);
      });
      this.reportStats(turn);
    }
    this.clearTimers(turn);
    if (turn) turn.closed = true;
    turn?.spotter?.abort();
    turn?.dirs.forEach((d) => d.session.abort());
    turn?.streams.forEach((stream) => stream.abort());
    this.mic.setSink(null);
    this.audio.stopAll();
    this.flushUsage();
    this.playingCount = 0;
    this.turn = null;
    if (this.state !== STATE.IDLE) this.setState(STATE.IDLE);
  }

  clearTimers(turn) {
    if (!turn) return;
    this.timers.clearTimeout(turn.idleStopTimer);
    this.timers.clearTimeout(turn.watchdog);
    this.timers.clearInterval(turn.stallTimer);
    this.timers.clearInterval(turn.sessionWatch);
    turn.dirs.forEach((d) => this.timers.clearTimeout(d.timer));
  }

  diagnostics() {
    const mic = this.mic.stats ?? {};
    return {
      state: this.state,
      micRunning: Boolean(this.mic.running),
      chunks: mic.chunks ?? 0,
      msSinceChunk: mic.lastChunkAt ? Date.now() - mic.lastChunkAt : null,
      sampleRate: mic.sampleRate ?? 0,
      gain: mic.gain ?? 1,
      backend: mic.backend ?? '—',
      micError: mic.lastError ?? null,
      stt: this.turn ? this.turn.dirs.map((d) => `${d.from}→${d.to} ${d.session.status}`).join(' · ') : null,
      sttLabel: this.profile.label,
    };
  }
}
