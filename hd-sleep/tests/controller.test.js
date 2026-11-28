'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { Controller } = require('../app/service/lib/controller');
const { ConfigStore } = require('../app/service/lib/config');
const { SettingsStore } = require('../app/service/lib/settings');

function fixture(t, initial = '45\n5', {
  clock = new Date(2026, 10, 24, 12),
} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fnhdsleep-controller-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const target = path.join(dir, 'disk_idle');
  fs.writeFileSync(target, initial);
  const configStore = new ConfigStore({ filePath: path.join(dir, 'config.json') });
  const settingsStore = new SettingsStore({ filePath: target, backupDir: dir });
  t.mock.timers.enable({ apis: ['Date'], now: clock });
  configStore.save({ ...configStore.load(), enabled: true });
  function start(options = {}) {
    return new Controller({ config: configStore.load(), configStore, settingsStore, ...options });
  }
  return { dir, target, configStore, settingsStore, start, read: () => fs.readFileSync(target, 'utf8') };
}

test('day tick keeps the current setting and retries when saving its baseline fails', (t) => {
  const f = fixture(t);
  const events = [];
  const controller = f.start({ onDiagnostic: (event) => events.push(event) });
  const originalSave = f.configStore.save.bind(f.configStore);
  let fail = true;
  t.mock.method(f.configStore, 'save', (config) => {
    if (fail) throw new Error('simulated config write failure');
    return originalSave(config);
  });

  const error = controller.tick();
  assert.equal(error.state, 'ERROR');
  assert.match(error.lastError.message, /simulated/);
  assert.equal(error.config.baseline, null);
  assert.equal(f.read(), '45\n5');
  assert.equal(f.configStore.load().baseline, null);

  fail = false;
  assert.equal(controller.tick().state, 'DAY');
  assert.equal(f.read(), '0\n0');
  const config = f.configStore.load();
  assert.deepEqual(config.baseline, { internal: 45, external: 5 });
  assert.equal(config.disabledSettingId, f.settingsStore.read().id);

  controller.readStatus();
  controller.refreshSettings();
  assert.deepEqual(events.map((event) => [event.outcome, event.before, event.after]), [
    ['error', { internal: 45, external: 5 }, null],
    ['verified', { internal: 45, external: 5 }, { internal: 0, external: 0 }],
  ]);
});

test('day tick only writes zero after persisting the replacement identity', (t) => {
  const f = fixture(t);
  const controller = f.start();
  const originalSave = f.configStore.save.bind(f.configStore);
  t.mock.method(f.configStore, 'save', (config) => {
    if (config.disabledSettingId) throw new Error('simulated identity write failure');
    return originalSave(config);
  });

  assert.equal(controller.tick().state, 'ERROR');
  assert.equal(f.read(), '45\n5');
  assert.deepEqual(f.configStore.load().baseline, { internal: 45, external: 5 });
  assert.equal(f.configStore.load().disabledSettingId, undefined);
  assert.equal(fs.readdirSync(f.dir).some((name) => name.startsWith('.disk_idle.tmp-')), false);
});

test('disabling preserves a failed restoration for retry after restart', (t) => {
  const f = fixture(t);
  const controller = f.start();
  controller.tick();
  const originalWrite = f.settingsStore.write.bind(f.settingsStore);
  let fail = true;
  t.mock.method(f.settingsStore, 'write', (...args) => {
    if (fail) throw new Error('simulated settings write failure');
    return originalWrite(...args);
  });

  const failed = controller.updateConfig({ enabled: false });
  assert.equal(failed.config.enabled, false);
  assert.equal(failed.state, 'ERROR');
  assert.match(failed.lastError.message, /simulated/);
  assert.equal(f.read(), '0\n0');

  fail = false;
  const afterRestart = f.start().tick('startup');
  assert.equal(afterRestart.state, 'DISABLED');
  assert.equal(afterRestart.lastError, null);
  assert.equal(f.read(), '45\n5');
});

test('manually written zeros are preserved even when they match prior app values', (t) => {
  const f = fixture(t);
  const controller = f.start();
  controller.tick();
  const oldId = f.settingsStore.read().id;

  fs.writeFileSync(f.target, '0\n0');
  const editedAt = new Date(2026, 10, 24, 11);
  fs.utimesSync(f.target, editedAt, editedAt);
  assert.notEqual(f.settingsStore.read().id, oldId);

  const afterRestart = f.start();
  assert.equal(afterRestart.tick('startup').state, 'DAY');
  assert.equal(afterRestart.restore('shutdown'), null);
  assert.equal(afterRestart.updateConfig({ enabled: false }).state, 'DISABLED');
  assert.equal(f.read(), '0\n0');
});

test('CLI restore uses the persisted identity and is idempotent', (t) => {
  const f = fixture(t);
  const service = path.resolve(__dirname, '../app/service/server.js');
  const restore = () => spawnSync(process.execPath, [service, '--restore'], {
    env: { ...process.env, TRIM_PKGETC: f.dir, FNHDSLEEP_SETTINGS: f.target },
    encoding: 'utf8',
  });
  f.start().tick();
  assert.equal(f.read(), '0\n0');

  const owned = restore();
  assert.equal(owned.status, 0, owned.stderr);
  assert.equal(f.read(), '45\n5');

  fs.writeFileSync(f.target, '0\n0');
  const manual = restore();
  assert.equal(manual.status, 0, manual.stderr);
  assert.equal(f.read(), '0\n0');
});

test('legacy configs preserve unowned zero settings when disabled', (t) => {
  const f = fixture(t, '0\n0');
  f.configStore.save({ ...f.configStore.load(), enabled: false, baseline: { internal: 30, external: 5 } });
  const controller = f.start();
  assert.equal(controller.tick('startup').state, 'DISABLED');
  assert.equal(controller.restore('shutdown'), null);
  assert.equal(f.read(), '0\n0');
});

test('a new manual value takes precedence over an in-progress write', (t) => {
  const f = fixture(t);
  const original = f.settingsStore.read();
  assert.throws(() => f.settingsStore.write(0, 0, 'test', {
    expected: original,
    beforeReplace() {
      fs.writeFileSync(f.target, '60\n5');
    },
  }), { code: 'E_CONFLICT' });
  assert.equal(f.read(), '60\n5');
});

test('an explicit resume restores the schedule after a manual zero inside a time window', (t) => {
  const f = fixture(t);
  const controller = f.start();
  assert.equal(controller.updateConfig({ start: '08:00', end: '20:00' }).state, 'NIGHT');

  fs.writeFileSync(f.target, '0\n0');
  assert.equal(controller.tick().state, 'PAUSED');
  assert.equal(controller.setPaused(false).state, 'NIGHT');
  assert.equal(f.read(), '45\n5');
});

test('scheduled executions for the legacy allow rule restore and prohibit sleep', (t) => {
  const f = fixture(t, '45\n5', {
    clock: new Date(2026, 10, 24, 11, 59, 57),
  });
  f.start().updateConfig({ start: '12:00', end: '12:01' });
  assert.equal(f.read(), '0\n0');
  t.mock.timers.setTime(new Date(2026, 10, 24, 12).getTime());
  assert.equal(f.start({ lastPhase: 'DAY' }).tick('boundary').state, 'NIGHT');
  assert.equal(f.read(), '45\n5');
  t.mock.timers.setTime(new Date(2026, 10, 24, 12, 1).getTime());
  assert.equal(f.start({ lastPhase: 'NIGHT' }).tick('boundary').state, 'DAY');
  assert.equal(f.read(), '0\n0');
});

test('opening the page inspects settings without changing the baseline or starting a plan', (t) => {
  const f = fixture(t);
  const write = t.mock.method(f.settingsStore, 'write');
  const status = f.start().readStatus();
  assert.deepEqual(status.config.baseline, null);
  assert.equal(status.current.internal, 45);
  assert.equal(f.read(), '45\n5');
  assert.equal(write.mock.callCount(), 0);
  assert.equal(status.nextAction.atText, '2026-11-24 22:00');
});

test('weekend prevention writes only at scheduled boundaries and restores 30 minutes', (t) => {
  const f = fixture(t, '30\n30', {
    clock: new Date(2026, 10, 27, 12),
  });
  f.configStore.update({ mode: 'prevent', days: [0, 6], start: '08:00', end: '22:00' }, f.configStore.load());
  const write = t.mock.method(f.settingsStore, 'write');
  assert.equal(f.start().tick('startup').state, 'UNMANAGED');
  assert.equal(f.read(), '30\n30');
  assert.equal(write.mock.callCount(), 0);

  for (const day of [28, 29]) {
    t.mock.timers.setTime(new Date(2026, 10, day, 8).getTime());
    assert.equal(f.start({ lastPhase: 'UNMANAGED' }).tick('boundary').state, 'DAY');
    assert.equal(f.read(), '0\n0');
    t.mock.timers.setTime(new Date(2026, 10, day, 22).getTime());
    assert.equal(f.start({ lastPhase: 'DAY' }).tick('boundary').state, 'UNMANAGED');
    assert.equal(f.read(), '30\n30');
  }
  t.mock.timers.setTime(new Date(2026, 10, 30, 12).getTime());
  assert.equal(f.start().readStatus().state, 'UNMANAGED');
  assert.equal(f.read(), '30\n30');
  assert.equal(write.mock.callCount(), 4);
});

test('the end of a prevention window preserves a manual change made in fnOS', (t) => {
  const f = fixture(t, '30\n30', { clock: new Date(2026, 10, 28, 12) });
  f.configStore.update({ mode: 'prevent', days: [6], start: '08:00', end: '22:00' }, f.configStore.load());
  const controller = f.start();
  assert.equal(controller.tick('startup').state, 'DAY');
  assert.equal(f.read(), '0\n0');

  fs.writeFileSync(f.target, '45\n15');
  const write = t.mock.method(f.settingsStore, 'write');
  t.mock.timers.setTime(new Date(2026, 10, 28, 22, 1).getTime());
  assert.equal(controller.tick('boundary').state, 'UNMANAGED');
  assert.equal(f.read(), '45\n15');
  assert.equal(write.mock.callCount(), 0);
  assert.deepEqual(f.configStore.load().baseline, { internal: 45, external: 15 });
});

test('manual refresh keeps the source settings and updates the inherited value', (t) => {
  const f = fixture(t);
  const controller = f.start();
  controller.tick('startup');

  fs.writeFileSync(f.target, '60\n10');
  assert.equal(controller.getStatus().current.internal, 0);
  const write = t.mock.method(f.settingsStore, 'write');
  const refreshed = controller.refreshSettings();
  assert.equal(refreshed.current.internal, 60);
  assert.equal(refreshed.manualOverride, true);
  assert.deepEqual(f.configStore.load().baseline, { internal: 60, external: 10 });

  fs.writeFileSync(f.target, '0\n0');
  assert.equal(controller.refreshSettings().current.internal, 0);
  assert.equal(write.mock.callCount(), 0);
  assert.deepEqual(f.configStore.load().baseline, { internal: 60, external: 10 });
});

test('a new process can retry a failed restore after a manual refresh', (t) => {
  const f = fixture(t);
  const controller = f.start();
  controller.tick('startup');
  const originalWrite = f.settingsStore.write.bind(f.settingsStore);
  let fail = true;
  t.mock.method(f.settingsStore, 'write', (...args) => {
    if (fail) throw new Error('simulated restore failure');
    return originalWrite(...args);
  });

  assert.equal(controller.updateConfig({ enabled: false }).state, 'ERROR');
  controller.refreshSettings();
  assert.equal(f.read(), '0\n0');
  fail = false;
  assert.equal(f.start().tick('boundary').state, 'DISABLED');
  assert.equal(f.read(), '45\n5');
});

test('registration failure rolls back the plan before changing disk settings', (t) => {
  const f = fixture(t);
  const controller = f.start({ onScheduleChange() { throw new Error('timer failed'); } });
  assert.throws(() => controller.updateConfig({ enabled: false }), /timer failed/);
  assert.equal(f.configStore.load().enabled, true);
  assert.equal(f.read(), '45\n5');
});
