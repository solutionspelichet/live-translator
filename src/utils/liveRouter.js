// Hands-free, upstream routing (pure → unit-tested).
//
// Two sessions used to hear the same microphone, and a filter guessed AFTERWARDS, from the texts, which of the two voices was a
// translation and which one only handed the speech back. Every rule of that filter was right for one meeting and wrong for another.
//
// Here the question is asked once, BEFORE the sessions: which language is spoken now? The microphone goes to the ONE session that
// translates from that language; the other one gets silence, so it has nothing to repeat. When the evidence says the other language
// started (the service announces it, the detector heard it, the transcript is written in the other script), the route is switched and
// the beginning of the sentence, kept aside, is sent again to the right session: it is translated late, not lost.

/**
 * Which session hears the microphone.
 *   push(piece, level, now)        → the index of the session that gets this piece (the others get silence)
 *   evidence(index, now, options)  → null, or { from, to, replay: [pieces], replayMs, since, legitUntil } when the route changes
 */
export default class LiveRouter {
  constructor({ voiceLevel = 0.012, voiceShare = 0.2, gapMs = 300, keepMs = 7000, maxReplayMs = 5000, lateReplayMs = 1500, preRollMs = 250, guardMs = 700, weakWindowMs = 3000, start = 0 } = {}) {
    Object.assign(this, { voiceLevel, voiceShare, gapMs, keepMs, maxReplayMs, lateReplayMs, preRollMs, guardMs, weakWindowMs });
    this.current = start;
    this.peak = 0; // loudest level heard lately (it fades): what « a voice » means depends on the microphone, its gain, the distance
    this.utterances = 0;
    this.ring = []; // { piece, at, ms, voiced }
    this.lastVoiceAt = null;
    this.utterStartAt = null; // when the sentence being said began (after a pause)
    this.prevVoiceEndAt = null; // the last voice BEFORE that sentence: what the current session rightly heard
    this.switchedAt = -Infinity;
    this.confirmedAt = -Infinity; // last time something said « yes, the language of the current session »
    this.weak = { to: null, n: 0, at: 0 };
    this.switches = 0;
    this.evidenceLags = []; // ms between the start of a sentence and the first thing that told its language, the last few
    this.evidenceFor = null;
  }

  /** How long the evidence usually takes to come after a sentence begins (null: not known yet). */
  get evidenceLagMs() {
    if (!this.evidenceLags.length) return null;
    const sorted = [...this.evidenceLags].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
  }

  noteEvidence(now) {
    if (this.utterStartAt === null || this.evidenceFor === this.utterStartAt) return;
    this.evidenceFor = this.utterStartAt;
    const lag = now - this.utterStartAt;
    if (lag < 200 || lag > 6000) return;
    this.evidenceLags.push(lag);
    if (this.evidenceLags.length > 5) this.evidenceLags.shift();
  }

  /** One piece of microphone audio. `ms` is its duration. Returns the index of the session that gets it. */
  push(piece, level, now, ms = 100) {
    this.peak = Math.max(level, this.peak * 0.995);
    const voiced = level >= Math.max(this.voiceLevel, this.peak * this.voiceShare);
    if (voiced) {
      if (this.lastVoiceAt === null || now - this.lastVoiceAt >= this.gapMs) {
        this.utterances++;
        this.prevVoiceEndAt = this.lastVoiceAt;
        this.utterStartAt = now - this.preRollMs;
      }
      this.lastVoiceAt = now;
    }
    this.ring.push({ piece, at: now, ms, voiced, sent: new Set([this.current]) });
    while (this.ring.length && this.ring[0].at < now - this.keepMs) this.ring.shift();
    return this.current;
  }

  /**
   * The language spoken now is the one session `index` translates FROM.
   *   sure: false → a hint that can be wrong (a detector's « probably not », a few function words): two in a row are needed.
   *   from: the session that tells it (a session only knows what IT heard: one that is not listening says nothing new).
   */
  evidence(index, now, { sure = true, from = null } = {}) {
    if (from !== null && from !== this.current) return null;
    if (index === this.current) {
      this.weak = { to: null, n: 0, at: 0 };
      this.confirmedAt = now;
      this.noteEvidence(now);
      return null;
    }
    // Right after a switch the sessions and the detector still talk about what was said BEFORE it.
    if (now - this.switchedAt < this.guardMs) return null;
    if (!sure) {
      this.weak = this.weak.to === index && now - this.weak.at <= this.weakWindowMs ? { to: index, n: this.weak.n + 1, at: now } : { to: index, n: 1, at: now };
      if (this.weak.n < 2) return null;
    }
    this.noteEvidence(now);
    return this.switchTo(index, now);
  }

  switchTo(index, now) {
    const from = this.current;
    // From where is the speech sent again? The sentence being said, from its start; a very long one (somebody cut in without a pause):
    // only its last moments, the time the evidence took to come.
    let since = this.utterStartAt ?? now;
    if (now - since > this.maxReplayMs) since = now - this.lateReplayMs;
    // …and never further back than the evidence usually needs (plus a margin): two people who follow each other without a pause
    // are one long « sentence » for the microphone, and the end of the first one must not be sent to the other session.
    const usual = this.evidenceLagMs;
    if (usual !== null) since = Math.max(since, now - usual - 800);
    // (never twice to a session that already heard it: a route that went away and came back within one sentence)
    const kept = this.ring.filter((e) => e.at >= since && !e.sent.has(index));
    const replay = kept.some((e) => e.voiced) ? kept : [];
    replay.forEach((e) => e.sent.add(index));
    const result = {
      from,
      to: index,
      replay: replay.map((e) => e.piece),
      replayMs: replay.reduce((n, e) => n + e.ms, 0),
      since,
      // what the session we leave rightly heard last (its translation may still be on its way)
      legitUntil: this.utterStartAt !== null && since <= this.utterStartAt ? this.prevVoiceEndAt : this.lastVoiceAt,
    };
    this.current = index;
    this.switchedAt = now;
    this.confirmedAt = now; // the evidence that switched the route is about the sentence being said
    this.weak = { to: null, n: 0, at: 0 };
    this.switches++;
    return result;
  }
}

/**
 * The output side of one direction when the microphone is routed. No guess from the texts: a session that listens translates, its
 * voice is played. The only question left is the session we just LEFT: it may still owe the end of the previous person's translation
 * (played), and it also heard the first second of the new speaker before the switch (a repetition, dropped).
 *   - a translation was already flowing, or is still owed for speech it rightly heard → played until that voice pauses;
 *   - nothing owed → silenced at once, until the microphone comes back to it.
 * Same surface as LiveGate, so the engine drives either.
 */
export class RouteGate {
  constructor({ routed = false, pauseMs = 700, oweMs = 300, oweMaxMs = 15000, drainMaxMs = 12000, streaming = true, router = null, holdMaxMs = 2200, minEvidenceMs = 300, lags = [] } = {}) {
    Object.assign(this, { pauseMs, oweMs, oweMaxMs, drainMaxMs, streaming, router, holdMaxMs, minEvidenceMs });
    this.held = []; // voice kept back until the language of the sentence it answers is known
    this.gaveUpFor = null;
    this.lags = lags; // ms between the start of a sentence and the first voice of its translation, the last few (shared by both directions: same service)
    this.routed = routed;
    this.state = routed ? 'play' : 'mute'; // 'play' | 'drain' | 'mute'
    this.lastOutAt = null;
    this.drain = null;
    this.trace = [];
    this.log = [];
    this.basis = 'aiguillage';
    this.why = routed ? 'le micro est envoyé à ce sens' : 'le micro est envoyé à l\'autre sens';
    this.faithful = null;
  }

  get mode() {
    return this.state === 'mute' ? 'mute' : 'play';
  }

  get playing() {
    return this.state !== 'mute';
  }

  set(state, why, now) {
    const before = this.mode;
    this.state = state;
    this.why = why;
    if (this.mode !== before) this.trace.push({ at: now, mode: this.mode, basis: this.basis, why });
  }

  route(now = Date.now()) {
    this.routed = true;
    this.drain = null;
    this.set('play', 'le micro est envoyé à ce sens', now);
  }

  /** The service's delay, measured: its voice began `ms` after the sentence did. */
  noteLag(ms) {
    if (!(ms >= 150 && ms <= 8000)) return;
    this.lags.push(ms);
    if (this.lags.length > 5) this.lags.shift();
  }

  get lagMs() {
    if (!this.lags.length) return null;
    const sorted = [...this.lags].sort((a, b) => a - b);
    return sorted[Math.floor((sorted.length - 1) / 2)];
  }

  /**
   * The microphone leaves this direction. `legitUntil`: the last voice it rightly heard (null: none). `since`: when the speech it
   * should not have heard began.
   */
  unroute(now = Date.now(), { legitUntil = null, since = null } = {}) {
    this.routed = false;
    this.dropped = this.held.length;
    this.held = []; // it answered a sentence that was not for this direction
    // A service that speaks WHILE it listens answers with a steady delay: what it says for the other person's first words arrives
    // that delay after they began. Until then its voice is the end of the previous translation; after, the repetition.
    if (this.streaming && since !== null && this.lagMs !== null) {
      const until = since + this.lagMs - 100;
      if (now >= until) return this.set('mute', 'l\'autre langue est parlée : la suite ne serait qu\'une répétition', now);
      this.drain = { since: now, started: true, until };
      return this.set('drain', `fin de la traduction précédente (encore ${((until - now) / 1000).toFixed(1)} s, délai mesuré du service ${(this.lagMs / 1000).toFixed(1)} s)`, now);
    }
    // (a service that speaks sentence by sentence sends each one in a row: a short silence already means the sentence is over)
    const flowing = this.lastOutAt !== null && now - this.lastOutAt < this.pauseMs;
    const owed = legitUntil !== null && now - legitUntil <= this.oweMaxMs && (this.lastOutAt === null || this.lastOutAt < legitUntil + this.oweMs);
    if (flowing || owed) {
      this.drain = { since: now, started: flowing };
      this.set('drain', flowing ? 'fin de la traduction en cours' : 'traduction encore attendue pour ce qui a été dit avant', now);
    } else this.set('mute', 'l\'autre langue est parlée : rien à traduire dans ce sens', now);
  }

  /** Called at every output event (voice or text): is the end of the owed translation reached? */
  step(now) {
    if (this.state !== 'drain') return;
    const paused = this.drain.until != null ? now >= this.drain.until : this.drain.started && this.lastOutAt !== null && now - this.lastOutAt >= this.pauseMs;
    if (paused || now - this.drain.since >= this.drainMaxMs) {
      this.set('mute', paused ? 'la traduction due est finie : la suite répète l\'autre langue' : 'plus rien n\'est dû dans ce sens', now);
      this.drain = null;
    }
  }

  /**
   * A new sentence began and nothing has told its language yet: is this voice the answer to it? Then it waits — if the other person
   * is the one speaking, it is only his own words handed back, and it must not be heard at all. The wait ends with the first evidence
   * (it usually comes before the voice does), or after `holdMaxMs` (nothing tells the language: better heard than lost).
   */
  unconfirmed(now) {
    const r = this.router;
    if (!this.routed || !r || r.utterStartAt == null || this.gaveUpFor === r.utterStartAt) return false;
    if (r.confirmedAt >= r.utterStartAt + this.minEvidenceMs) return false;
    // which speech does this voice answer? (a service that speaks while it listens: `lag` earlier)
    const speechAt = this.streaming && this.lagMs !== null ? now - this.lagMs : now;
    return speechAt >= r.utterStartAt - 100;
  }

  /** The voice that waited and can be played now (evidence came, or the wait was long enough). */
  poll(now = Date.now()) {
    if (!this.held.length) return [];
    // as long as the evidence usually takes with this service and this network, plus a margin — never endlessly
    const usual = this.router?.evidenceLagMs;
    const limit = usual == null ? this.holdMaxMs : Math.min(3500, Math.max(1500, usual + 700));
    const expired = now - this.held[0].at >= limit;
    if (!expired && this.unconfirmed(now)) return [];
    if (expired) this.gaveUpFor = this.router?.utterStartAt ?? null;
    this.lastOutAt = now;
    return this.held.splice(0).map((h) => h.samples);
  }

  audio(samples, now = Date.now()) {
    this.step(now);
    if (this.state === 'drain') this.drain.started = true;
    if (this.state === 'mute') return [];
    if (this.held.length || this.unconfirmed(now)) {
      this.held.push({ samples, at: now });
      return this.poll(now);
    }
    this.lastOutAt = now;
    return [samples];
  }

  text(kind, delta, now = Date.now()) {
    if (kind === 'in') {
      this.log.push({ at: now, text: delta });
      this.log = this.log.filter((e) => e.at >= now - 20000);
      return [];
    }
    this.step(now);
    if (this.state === 'drain') this.drain.started = true;
    if (this.state !== 'mute') this.lastOutAt = now;
    return [];
  }

  /** What this session wrote of the speech in the last `ms` (the detector's words are compared with it). */
  reference(now = Date.now(), ms = 8000) {
    return this.log.filter((e) => e.at >= now - ms).map((e) => e.text).join('');
  }

  flush() {
    return [];
  }

  reset() {}

  // LiveGate's evidence inputs: the router has its own.
  hear() {}

  hearSibling() {}

  confirmPeer() {}

  spoken() {}

  detected() {}
}

const CJK = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/;
const NONLATIN = /[\u0400-\u04ff\u0590-\u06ff\u0900-\u097f\u0e00-\u0e7f]/;

/** In which script a piece of transcript is clearly written: 'cjk' (any non-Latin script), 'latin', or null (too short, mixed). */
export function clearScript(text) {
  const chars = [...String(text ?? '')];
  const other = chars.filter((c) => CJK.test(c) || NONLATIN.test(c)).length;
  const latin = chars.filter((c) => /\p{L}/u.test(c) && !CJK.test(c) && !NONLATIN.test(c)).length;
  if (other >= 2 && other * 3 >= latin) return 'cjk';
  if (latin >= 6 && other === 0) return 'latin';
  return null;
}
