import { env } from '../../config/env';
import { getLanguage } from '../../config/languages';
import { ApiError, fetchWithRetry, withTimeout } from '../../utils/http';
import { pcm16Base64ToFloat } from '../../utils/pcm';
import TtsStream from '../../utils/ttsStream';
import BackgroundTimers from '../BackgroundTimers';

export const TTS_SAMPLE_RATE = 24000;
const MODEL = 'eleven_turbo_v2_5';
// React Native's fetch / WebSocket have no read timeout of their own: a request or a stream that stops answering would
// hold the sentence (and every sentence queued after it) forever.
const REQUEST_TIMEOUT_MS = 10000;
const BODY_TIMEOUT_MS = 20000; // the whole audio of a sentence
const STREAM_SILENCE_MS = 10000; // stream: no message for this long after the text was sent → failed

/**
 * ElevenLabs Turbo v2.5. We request raw 16-bit PCM @24 kHz (`pcm_24000`): no mp3 decode,
 * lowest latency, and AudioRoutingService can turn it straight into an AudioBuffer.
 */
export default class ElevenLabsClient {
  /** @returns {Promise<{data: ArrayBuffer, sampleRate: number}>} source for AudioRoutingService */
  async synthesize(text, { voiceId, language, model = MODEL, rate = TTS_SAMPLE_RATE }) {
    const url = `${env.elevenLabsBaseUrl}/v1/text-to-speech/${voiceId}?output_format=pcm_${rate}`;
    const res = await fetchWithRetry(
      'ElevenLabs',
      ({ signal } = {}) =>
        fetch(url, {
          method: 'POST',
          signal,
          headers: { 'xi-api-key': env.elevenLabsKey, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            text,
            model_id: model,
            language_code: getLanguage(language).eleven, // avoids wrong-language pronunciation on short phrases
          }),
        }),
      { timeoutMs: REQUEST_TIMEOUT_MS, timers: BackgroundTimers },
    );
    const data = await withTimeout(res.arrayBuffer(), BODY_TIMEOUT_MS, { label: 'ElevenLabs', timers: BackgroundTimers });
    return { data, sampleRate: rate };
  }

  /**
   * Open the ElevenLabs WebSocket NOW, before the text is known (the translation is still being computed):
   * the connection handshake then overlaps with DeepL instead of adding to the delay. Call `.say(text)` on the
   * returned stream once the translation is ready. Audio comes back in pieces while it is generated.
   * @returns {TtsStream & {say(text: string): void}} fails (before any audio) if the socket cannot be used → the caller falls back to synthesize()
   */
  prepareStream({ voiceId, language }) {
    const out = new TtsStream();
    const params = new URLSearchParams({
      model_id: MODEL,
      output_format: `pcm_${TTS_SAMPLE_RATE}`,
      language_code: getLanguage(language).eleven,
      inactivity_timeout: '20',
    });
    const base = env.elevenLabsBaseUrl.replace(/^http/, 'ws');
    // RN's WebSocket accepts a non-standard third argument with headers.
    const ws = new WebSocket(`${base}/v1/text-to-speech/${voiceId}/stream-input?${params}`, undefined, {
      headers: { 'xi-api-key': env.elevenLabsKey },
    });
    out.sampleRate = TTS_SAMPLE_RATE;

    // Watchdog: once the text is sent, the socket must keep answering. A stream that goes quiet (no audio, no isFinal, no
    // close) is failed, so the caller falls back to the classic request or moves on instead of waiting forever.
    let watchdog = null;
    const stopWatchdog = () => {
      BackgroundTimers.clearTimeout(watchdog);
      watchdog = null;
    };
    const armWatchdog = () => {
      stopWatchdog();
      if (out.finished) return;
      watchdog = BackgroundTimers.setTimeout(() => {
        watchdog = null;
        if (out.finished) return;
        out.fail(new ApiError('ElevenLabs', 0, `flux audio muet depuis ${STREAM_SILENCE_MS / 1000} s`));
        try {
          ws.close();
        } catch {}
      }, STREAM_SILENCE_MS);
    };
    out.done.then(stopWatchdog, stopWatchdog);
    out.abortFn = () => {
      stopWatchdog();
      ws.close();
    };

    let opened = false;
    let waiting = null; // text received before the socket was open
    const sendText = (text) => {
      ws.send(JSON.stringify({ text: `${text} `, flush: true })); // generate right away, whole sentence
      ws.send(JSON.stringify({ text: '' })); // end of input
    };
    out.say = (text) => {
      armWatchdog(); // also covers a socket that never opens
      if (!opened) waiting = text;
      else {
        try {
          sendText(text);
        } catch (error) {
          out.fail(new ApiError('ElevenLabs', 0, String(error?.message ?? error)));
        }
      }
    };

    ws.onopen = () => {
      opened = true;
      // Key is also sent in the first message (older API versions only read it there).
      ws.send(JSON.stringify({ text: ' ', xi_api_key: env.elevenLabsKey }));
      if (waiting != null) sendText(waiting);
    };
    ws.onmessage = (e) => {
      if (watchdog) armWatchdog(); // still alive: the silence count starts over
      if (typeof e.data !== 'string') return;
      let msg;
      try {
        msg = JSON.parse(e.data);
      } catch {
        return;
      }
      if (msg.audio) out.push(pcm16Base64ToFloat(msg.audio));
      if (msg.isFinal) out.finish();
      if (msg.error || msg.message) {
        out.fail(new ApiError('ElevenLabs', msg.code ?? 500, String(msg.error ?? msg.message)));
      }
    };
    ws.onerror = () => out.fail(new ApiError('ElevenLabs', 0, 'flux audio interrompu'));
    ws.onclose = (e) => {
      if (out.finished) return;
      // Closed without isFinal: fine if we got audio, otherwise let the caller fall back.
      if (out.gotAudio || e?.code === 1000) out.finish();
      else out.fail(new ApiError('ElevenLabs', e?.code === 1008 ? 401 : 0, e?.reason || 'flux audio fermé'));
    };
    return out;
  }

  /** Same as prepareStream() for a text that is already known. */
  stream(text, opts) {
    const out = this.prepareStream(opts);
    out.say(text);
    return out;
  }

  /** Open the TLS connection ahead of time (saves a few hundred ms on the first sentence). */
  warm() {
    return fetch(`${env.elevenLabsBaseUrl}/v1/models`, { headers: { 'xi-api-key': env.elevenLabsKey } });
  }
}
