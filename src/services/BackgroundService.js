import { AudioManager, RecordingNotificationManager } from 'react-native-audio-api';

import Power from '../../modules/dualcast-power';

const STEP_TIMEOUT_MS = 4000;

const withTimeout = (promise, label) =>
  Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${label}: pas de réponse`)), STEP_TIMEOUT_MS)),
  ]);

/**
 * Keeps the app alive when it goes to the background or the screen turns off.
 *
 * Android kills microphone access (and often the process) for background apps unless a
 * *foreground service of type "microphone"* is running. react-native-audio-api starts one
 * as soon as a recording notification is shown — that's the permanent "DualCast écoute"
 * notification. It must be started while the app is visible, so we call this at launch.
 * (On iOS the `audio` background mode in Info.plist does the job; the call is harmless.)
 *
 * It is strictly optional: every step has a timeout and failures are swallowed, so this can
 * never prevent the microphone or the translation from working. `status` is shown in the
 * diagnostics panel.
 *
 * Battery: the CPU wake lock and the high-performance Wi-Fi lock are NOT held for the life of the app (up to 12 h) but only
 * while something works — a turn of the translator (App.js takes them when the engine leaves IDLE and gives them back 30 s
 * after it returns to IDLE) or a meeting being recorded (`start()` with the default `locks: true`, released by `stop()`).
 */
const BackgroundService = {
  status: 'inactif',
  lockHeld: false,
  lockWanted: false, // someone needs the locks now (a turn, a meeting): `start()` renews them

  /** Keep the CPU and Wi-Fi awake with the screen off (a foreground service alone doesn't). */
  acquireLocks() {
    this.lockWanted = true;
    try {
      this.lockHeld = Power.acquireWakeLocks();
    } catch {
      this.lockHeld = false;
    }
    if (this.status.startsWith('actif')) this.status = this.lockHeld ? 'actif (veille bloquée)' : 'actif (sans verrou de veille)';
  },

  releaseLocks() {
    this.lockWanted = false;
    try {
      Power.releaseWakeLocks();
    } catch {}
    this.lockHeld = false;
    if (this.status.startsWith('actif')) this.status = 'actif (veille libre au repos)';
  },

  /** @param {{locks?: boolean}} [opts] `locks: false` = the notification / foreground service only (the locks are renewed if wanted) */
  async start({ locks = true } = {}) {
    this.status = 'démarrage…';
    try {
      // Android 13+: without this the notification is hidden, but the service still runs.
      await withTimeout(AudioManager.requestNotificationPermissions(), 'permission notification').catch(() => {});
      await withTimeout(
        RecordingNotificationManager.show({
          title: 'DualCast Translate',
          contentText: 'Traduction active — le micro reste disponible',
        }),
        'notification',
      );
      this.status = 'actif';
      if (locks || this.lockWanted) this.acquireLocks();
      else this.status = 'actif (veille libre au repos)';
    } catch (error) {
      this.status = `erreur: ${String(error.message ?? error)}`;
      console.warn('[BackgroundService] could not start:', error);
    }
  },

  async stop() {
    this.releaseLocks();
    try {
      await withTimeout(RecordingNotificationManager.hide(), 'arrêt');
    } catch {}
    this.status = 'inactif';
  },
};

export default BackgroundService;
