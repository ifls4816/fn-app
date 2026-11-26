'use strict';

const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const test = require('node:test');
const { syncTimer } = require('../app/service/lib/system-timer');
const { validateConfig } = require('../app/service/lib/config');

const TIMER_PATH = '/run/systemd/system/fnhdsleep-plan.timer';
const enabled = validateConfig({ enabled: true, start: '22:00', end: '08:00' });
const disabled = { ...enabled, enabled: false };

// 只拦截定时器文件和 systemctl，其余文件操作照常进行。
function fakeSystem(t, installed) {
  let file = installed;
  const calls = [];
  const realRead = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (target, ...rest) => {
    if (target !== TIMER_PATH) return realRead(target, ...rest);
    if (file === null) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    return file;
  });
  t.mock.method(fs, 'writeFileSync', (_target, content) => { calls.push('write'); file = content; });
  t.mock.method(fs, 'renameSync', () => {});
  t.mock.method(fs, 'rmSync', (target) => { if (target === TIMER_PATH) { calls.push('rm'); file = null; } });
  t.mock.method(childProcess, 'execFileSync', (_command, args) => { calls.push(args.join(' ')); });
  return { calls, file: () => file };
}

test('disabling the plan stops and removes the timer without reloading systemd', (t) => {
  const installed = fakeSystem(t, null);
  syncTimer(enabled);
  const timer = installed.file();
  assert.ok(timer.includes('OnCalendar='));

  const system = fakeSystem(t, timer);
  syncTimer(disabled);
  assert.deepEqual(system.calls, ['stop fnhdsleep-plan.timer', 'rm']);
});

test('installing a timer reloads systemd once and restarts it', (t) => {
  const system = fakeSystem(t, null);
  syncTimer(enabled);
  assert.deepEqual(system.calls, ['write', 'daemon-reload', 'restart fnhdsleep-plan.timer']);
});

test('an unchanged plan does nothing unless the app is starting', (t) => {
  const first = fakeSystem(t, null);
  syncTimer(enabled);
  const system = fakeSystem(t, first.file());
  syncTimer(enabled);
  assert.deepEqual(system.calls, []);
});

test('startup always reloads systemd once, even without a timer, so new service units load', (t) => {
  const system = fakeSystem(t, null);
  syncTimer(disabled, { force: true });
  assert.deepEqual(system.calls, ['daemon-reload']);

  const withPlan = fakeSystem(t, null);
  syncTimer(enabled, { force: true });
  assert.deepEqual(withPlan.calls, ['write', 'daemon-reload', 'restart fnhdsleep-plan.timer']);
});
