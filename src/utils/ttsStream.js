/**
 * Audio of ONE synthesized sentence arriving in pieces (ElevenLabs WebSocket). Chunks are kept while nobody listens, so
 * a consumer that starts late (the previous sentence is still playing) still gets all of them. Once a listener has them they
 * are let go: a live stream can last minutes (hundreds of MB if every piece stayed in memory).
 */
export default class TtsStream {
  constructor() {
    this.chunks = []; // Float32Array pieces, mono, not yet handed to a listener
    this.listeners = new Set();
    this.finished = false;
    this.gotAudio = false;
    this.abortFn = null;
    this.aborted = false;
    this.done = new Promise((resolve, reject) => {
      this.resolveDone = resolve;
      this.rejectDone = reject;
    });
    this.done.catch(() => {}); // the consumer decides what an error means
  }

  push(samples) {
    if (this.finished || !samples.length) return;
    if (!this.gotAudio) this.firstAudioAt = Date.now();
    this.gotAudio = true;
    if (this.listeners.size) this.listeners.forEach((l) => l(samples));
    else this.chunks.push(samples); // kept for the listener to come
  }

  /** Replays what already arrived, then every new piece. Returns an unsubscribe function. */
  onChunk(listener) {
    const queued = this.chunks;
    this.chunks = []; // handed over: not kept any longer
    queued.forEach(listener);
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  finish() {
    if (this.finished) return;
    this.finished = true;
    this.resolveDone();
  }

  fail(error) {
    if (this.finished) return;
    this.finished = true;
    this.rejectDone(error);
  }

  abort() {
    this.aborted = true;
    this.chunks = []; // an aborted sentence is never played
    try {
      this.abortFn?.();
    } catch {}
    this.finish();
  }
}
