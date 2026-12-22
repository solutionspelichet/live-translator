import { requireOptionalNativeModule } from 'expo';

// Android-only native helper (see android/…/DualcastPowerModule.kt). On iOS, or if the module is
// missing, every call is a harmless no-op.
type Native = {
  acquireWakeLocks(): boolean;
  releaseWakeLocks(): boolean;
  isIgnoringBatteryOptimizations(): boolean;
  requestIgnoreBatteryOptimizations(): boolean;
  startCapture(source: string, deviceId: number, agc: boolean, ns: boolean): string;
  stopCapture(): boolean;
  isCapturing?(): boolean;
  speakerOpen(sampleRate: number): string;
  speakerWrite(base64Pcm16: string): boolean;
  speakerDrain(timeoutMs: number): Promise<boolean>;
  speakerStop(): boolean;
  setTimer(id: number, delayMs: number): boolean;
  clearTimer(id: number): boolean;
  addListener(event: 'onAudio', listener: (e: { data: string }) => void): { remove(): void };
  addListener(event: 'onTimer', listener: (e: { id: number }) => void): { remove(): void };
  addListener(event: 'onCaptureError', listener: (e: { code: number }) => void): { remove(): void };
};

const native = requireOptionalNativeModule<Native>('DualcastPower');

const safe = <T>(fn: (n: Native) => T, fallback: T): T => {
  try {
    return native ? fn(native) : fallback;
  } catch {
    return fallback;
  }
};

// Timers that survive the screen turning off (JS setTimeout is suspended in the background): the native side schedules
// them and reports back with an "onTimer" event, like the audio chunks.
const timerCallbacks = new Map<number, () => void>();
let timerSubscription: { remove(): void } | null = null;

const nativeTimers =
  native != null && typeof (native as Partial<Native>).setTimer === 'function'
    ? {
        setTimer(id: number, ms: number, callback: () => void) {
          if (!timerSubscription) {
            timerSubscription = native.addListener('onTimer', (e) => {
              const cb = timerCallbacks.get(e.id);
              if (cb) {
                timerCallbacks.delete(e.id);
                cb();
              }
            });
          }
          timerCallbacks.set(id, callback);
          native.setTimer(id, ms);
          return true;
        },
        clearTimer(id: number) {
          timerCallbacks.delete(id);
          native.clearTimer(id);
        },
      }
    : null;

export default {
  available: native != null,
  nativeTimers,
  acquireWakeLocks: () => safe((n) => n.acquireWakeLocks(), false),
  releaseWakeLocks: () => safe((n) => n.releaseWakeLocks(), false),
  isIgnoringBatteryOptimizations: () => safe((n) => n.isIgnoringBatteryOptimizations(), false),
  requestIgnoreBatteryOptimizations: () => safe((n) => n.requestIgnoreBatteryOptimizations(), false),

  /**
   * Phone SPEAKER stream (Android): mono PCM16 sent to the built-in speaker even when a headset is connected.
   * `speakerAvailable` is false on iOS / when the native side is older.
   */
  speakerAvailable: native != null && typeof (native as Partial<Native>).speakerOpen === 'function',
  speakerOpen: (sampleRate: number) => safe((n) => n.speakerOpen(sampleRate), 'unavailable'),
  speakerWrite: (base64Pcm16: string) => safe((n) => n.speakerWrite(base64Pcm16), false),
  speakerDrain: async (timeoutMs: number) => {
    try {
      return native ? await native.speakerDrain(timeoutMs) : true;
    } catch {
      return true;
    }
  },
  speakerStop: () => safe((n) => n.speakerStop(), false),

  /**
   * Native microphone capture (Android): 16 kHz mono PCM16 chunks of 100 ms, base64 encoded, with a
   * choice of the audio SOURCE and the phone's own gain control / noise suppression.
   * Returns { ok, status, stop }: on failure `ok` is false and `status` is the error code.
   * `onError` (optional) is told when the capture stops by itself (read error code), instead of silently going quiet.
   */
  startCapture(
    options: { source: string; deviceId: number; agc: boolean; ns: boolean },
    onChunk: (base64Pcm16: string) => void,
    onError?: (code: number) => void,
  ): { ok: boolean; status: string; stop: () => void } {
    if (!native) return { ok: false, status: 'unavailable', stop: () => {} };
    const subscriptions: { remove(): void }[] = [];
    const unsubscribe = () => {
      for (const s of subscriptions.splice(0)) {
        try {
          s.remove();
        } catch {}
      }
    };
    try {
      subscriptions.push(native.addListener('onAudio', (e) => onChunk(e.data)));
      if (onError) {
        try {
          subscriptions.push(native.addListener('onCaptureError', (e) => onError(e?.code ?? 0)));
        } catch {} // older native side without the event
      }
      const status = native.startCapture(options.source, options.deviceId, options.agc, options.ns);
      const stop = () => {
        unsubscribe();
        try {
          native.stopCapture();
        } catch {}
      };
      if (!status.startsWith('ok')) {
        stop();
        return { ok: false, status, stop: () => {} };
      }
      return { ok: true, status, stop };
    } catch (error) {
      unsubscribe(); // startCapture threw: don't leave the listeners attached
      return { ok: false, status: String((error as Error)?.message ?? error), stop: () => {} };
    }
  },

  /** True while the native capture runs (false once it stopped, even by itself). True when the native side cannot tell. */
  isCapturing: () => safe((n) => (typeof n.isCapturing === 'function' ? n.isCapturing() : true), false),
};
