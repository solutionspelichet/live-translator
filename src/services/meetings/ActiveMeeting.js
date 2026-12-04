import MeetingStore from '../MeetingStore';
import MeetingRecorder from './MeetingRecorder';

/**
 * The meeting being recorded (one at most). It lives outside the screens: leaving the 📝 Réunions tab no longer orphans the recorder
 * (microphone, foreground service and Deepgram kept running with no way to stop or save it). Coming back to the tab shows the
 * ongoing recording with its Stop / Save buttons, and the app asks to stop it before the translator opens the microphone.
 */
class ActiveMeeting {
  constructor() {
    this.recorder = null;
    this.listeners = new Set();
  }

  get active() {
    return Boolean(this.recorder);
  }

  /** Live state of the recorder (clock, level, segments…), or null. */
  state() {
    return this.recorder?.state() ?? null;
  }

  /**
   * @param {{language: string, title: string, settings: object, onUsage: (delta) => void}} opts
   * @returns {Promise<MeetingRecorder>}
   */
  async start(opts) {
    if (this.recorder) return this.recorder;
    const recorder = new MeetingRecorder({ ...opts, onUpdate: () => this.notify() });
    try {
      await recorder.start();
    } catch (error) {
      await recorder.discard().catch(() => {});
      throw error;
    }
    this.recorder = recorder;
    this.notify();
    return recorder;
  }

  /** Stops the recording and saves the meeting. @returns {Promise<object|null>} the saved record */
  async stop() {
    const recorder = this.recorder;
    if (!recorder) return null;
    const record = await recorder.stop();
    this.recorder = null;
    this.notify();
    await MeetingStore.save(record);
    return record;
  }

  /** Throws the recording away. */
  async discard() {
    const recorder = this.recorder;
    if (!recorder) return;
    this.recorder = null;
    this.notify();
    await recorder.discard();
  }

  /** @param {(state: object|null) => void} fn called on every update of the recording (and when it starts / ends) */
  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  notify() {
    const state = this.state();
    this.listeners.forEach((fn) => {
      try {
        fn(state);
      } catch {}
    });
  }
}

export default new ActiveMeeting();
