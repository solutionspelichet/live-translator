import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

// ActiveMeeting with a fake recorder and a fake store (the real ones need the phone's file system and microphone).
const mod = (code) => ({ url: 'data:text/javascript,' + encodeURIComponent(code), shortCircuit: true });
registerHooks({
  resolve(specifier, context, next) {
    if (/\/MeetingStore$/.test(specifier)) return mod('export default { saved: [], async save(m) { this.saved.push(m); } };');
    if (/\/MeetingRecorder$/.test(specifier)) {
      return mod(`
        export default class FakeRecorder {
          constructor(opts) { Object.assign(this, opts); this.log = (globalThis.__recLog ??= []); }
          state() { return { elapsedSec: 1, level: 0, segments: [], interim: '' }; }
          async start() { this.log.push('start'); if (this.language === 'fail') throw new Error('no mic'); this.onUpdate?.(this.state()); }
          async stop() { this.log.push('stop'); return { id: 'm1', title: this.title }; }
          async discard() { this.log.push('discard'); }
        }`);
    }
    return next(specifier, context);
  },
});

const { default: ActiveMeeting } = await import('../src/services/meetings/ActiveMeeting.js');
const log = (globalThis.__recLog ??= []);

test('the recording outlives the screen: one at a time, stop saves it, discard drops it', async () => {
  const seen = [];
  const off = ActiveMeeting.subscribe((s) => seen.push(s ? 'on' : 'off'));
  assert.equal(ActiveMeeting.active, false);
  const rec = await ActiveMeeting.start({ language: 'fr', title: 'Réunion' });
  assert.equal(ActiveMeeting.active, true);
  assert.equal(await ActiveMeeting.start({ language: 'fr', title: 'autre' }), rec, 'no second recorder (no second microphone)');
  const record = await ActiveMeeting.stop();
  assert.deepEqual(record, { id: 'm1', title: 'Réunion' });
  assert.equal(ActiveMeeting.active, false);

  await ActiveMeeting.start({ language: 'fr', title: 'x' });
  await ActiveMeeting.discard();
  assert.equal(ActiveMeeting.active, false);
  assert.deepEqual(log, ['start', 'stop', 'start', 'discard']);
  assert.ok(seen.includes('on') && seen.at(-1) === 'off');
  off();
});

test('a recorder that cannot start is cleaned up and not kept', async () => {
  log.length = 0;
  await assert.rejects(ActiveMeeting.start({ language: 'fail', title: 'x' }), /no mic/);
  assert.equal(ActiveMeeting.active, false);
  assert.deepEqual(log, ['start', 'discard']);
});
