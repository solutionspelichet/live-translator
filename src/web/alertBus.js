// Web: react-native-web's Alert.alert does nothing, and the app reports every error with it. This replaces it with a dialog that the
// app shows (AlertHost): Alert.alert(title, message, buttons) keeps its meaning, the buttons' onPress run when they are tapped.
// Alerts are queued: a second one waits until the first is dismissed instead of replacing it.
const listeners = new Set();
const queue = [];

const current = () => queue[0] ?? null;
const notify = () => listeners.forEach((fn) => fn(current()));

export function installWebAlert(Alert) {
  Alert.alert = (title, message, buttons) => {
    const list = Array.isArray(buttons) && buttons.length ? buttons : [{ text: 'OK' }];
    queue.push({ title: title ?? '', message: message ?? '', buttons: list });
    if (queue.length === 1) notify();
  };
}

export const subscribeAlert = (fn) => {
  listeners.add(fn);
  if (current()) fn(current());
  return () => listeners.delete(fn);
};

/** Closes the alert on screen; the next one in the queue (if any) shows. */
export const dismissAlert = () => {
  queue.shift();
  notify();
};
