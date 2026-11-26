'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  parseRaw,
  formatRaw,
  SettingsStore,
  SettingsError,
} = require('../app/service/lib/settings');
const { validateConfig, defaultConfig, ConfigStore, weeklyForConfig } = require('../app/service/lib/config');
const { phaseAt, nextBoundary } = require('../app/service/lib/schedule');
const { renderTimer } = require('../app/service/lib/system-timer');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'fnhdsleep-test-'));
}

test('parseRaw: 两行整数，无结尾换行', () => {
  assert.deepEqual(parseRaw('30\n30'), { internal: 30, external: 30 });
  assert.deepEqual(parseRaw('0\n5'), { internal: 0, external: 5 });
  assert.deepEqual(parseRaw('30\n30\n'), { internal: 30, external: 30 });
  assert.deepEqual(parseRaw('30\r\n30\r\n'), { internal: 30, external: 30 });
});

test('parseRaw: 非法内容', () => {
  for (const raw of ['', '30', '30\n', 'a\nb', '30\n30\n40', '-1\n30', '1441\n0', ' 30\n30']) {
    assert.throws(() => parseRaw(raw), SettingsError, `expected invalid: ${JSON.stringify(raw)}`);
  }
});

test('formatRaw: 保持无结尾换行', () => {
  assert.equal(formatRaw(30, 0), '30\n0');
  assert.equal(formatRaw(0, 0), '0\n0');
  assert.throws(() => formatRaw(-1, 0), SettingsError);
  assert.throws(() => formatRaw(1441, 0), SettingsError);
});

test('validateConfig: 默认值与校验', () => {
  const base = defaultConfig();
  assert.equal(base.start, '22:00');
  assert.equal(base.end, '08:00');
  assert.equal(base.enabled, false);
  assert.equal(base.mode, 'allow');

  const next = validateConfig(
    { enabled: true, days: [1, 3, 3], start: '23:30', end: '07:15' },
    base,
  );
  assert.equal(next.enabled, true);
  assert.deepEqual(next.days, [1, 3]);
  assert.equal(next.start, '23:30');
  assert.equal(next.mode, 'allow');
  assert.equal(validateConfig({ mode: 'prevent' }, base).mode, 'prevent');

  assert.throws(() => validateConfig({ days: [] }, base));
  assert.throws(() => validateConfig({ days: [7] }, base));
  assert.throws(() => validateConfig({ start: '24:00' }, base));
  assert.throws(() => validateConfig({ start: '08:00', end: '08:00' }, base));
  assert.throws(() => validateConfig({ enabled: 'yes' }, base));
  assert.throws(() => validateConfig({ mode: 'unknown' }, base));
});

test('schedule: 跨午夜窗口', () => {
  const config = {
    enabled: true,
    paused: false,
    days: [0, 1, 2, 3, 4, 5, 6],
    start: '22:00',
    end: '08:00',
  };
  // 2026-11-24 是周二
  assert.equal(phaseAt(new Date(2026, 10, 24, 23, 0), config), 'NIGHT');
  assert.equal(phaseAt(new Date(2026, 10, 25, 7, 0), config), 'NIGHT');
  assert.equal(phaseAt(new Date(2026, 10, 25, 8, 0), config), 'DAY');
  assert.equal(phaseAt(new Date(2026, 10, 24, 21, 59), config), 'DAY');

  const next = nextBoundary(new Date(2026, 10, 24, 21, 0), config);
  assert.equal(next.kind, 'start');
  assert.equal(next.at.getHours(), 22);

  const end = nextBoundary(new Date(2026, 10, 25, 7, 0), config);
  assert.equal(end.kind, 'end');
  assert.equal(end.at.getHours(), 8);
});

test('schedule: 只选周二，周三凌晨仍属于周二的窗口', () => {
  const config = {
    enabled: true,
    paused: false,
    days: [2],
    start: '22:00',
    end: '08:00',
  };
  assert.equal(phaseAt(new Date(2026, 10, 24, 23, 0), config), 'NIGHT');
  assert.equal(phaseAt(new Date(2026, 10, 25, 7, 0), config), 'NIGHT');
  assert.equal(phaseAt(new Date(2026, 10, 24, 21, 0), config), 'DAY');
  assert.equal(phaseAt(new Date(2026, 10, 25, 12, 0), config), 'UNMANAGED');

  const end = nextBoundary(new Date(2026, 10, 24, 23, 0), config);
  assert.equal(end.kind, 'end');
  assert.equal(end.at.getDate(), 25);
  assert.equal(end.at.getHours(), 8);
});

test('schedule: 同一天窗口', () => {
  const config = {
    enabled: true,
    paused: false,
    days: [0, 1, 2, 3, 4, 5, 6],
    start: '08:00',
    end: '18:00',
  };
  assert.equal(phaseAt(new Date(2026, 10, 24, 12, 0), config), 'NIGHT');
  assert.equal(phaseAt(new Date(2026, 10, 24, 18, 0), config), 'DAY');
});

test('the prevent mode leaves weekdays and weekend nights to fnOS', () => {
  const config = validateConfig({ enabled: true, mode: 'prevent', days: [0, 6], start: '08:00', end: '22:00' });
  const saturday = (hour) => new Date(2026, 10, 28, hour);
  assert.equal(phaseAt(saturday(7), config), 'UNMANAGED');
  assert.deepEqual(nextBoundary(saturday(7), config), { at: saturday(8), kind: 'start', phase: 'DAY' });
  assert.equal(phaseAt(saturday(8), config), 'DAY');
  assert.deepEqual(nextBoundary(saturday(8), config), { at: saturday(22), kind: 'end', phase: 'UNMANAGED' });
  assert.equal(phaseAt(saturday(22), config), 'UNMANAGED');

  const monday = new Date(2026, 10, 30, 12);
  assert.equal(phaseAt(monday, config), 'UNMANAGED');
  assert.deepEqual(nextBoundary(monday, config), { at: new Date(2026, 11, 5, 8), kind: 'start', phase: 'DAY' });

  const overnight = validateConfig({ days: [0], start: '22:00', end: '08:00' }, config);
  assert.equal(phaseAt(new Date(2026, 10, 30, 7), overnight), 'DAY');
  assert.equal(phaseAt(new Date(2026, 10, 30, 8), overnight), 'UNMANAGED');
});

test('weekly schedule expands legacy settings and retains distinct daily hours after saving', (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'config.json');
  fs.writeFileSync(filePath, JSON.stringify({ enabled: true, days: [1, 3], start: '21:15', end: '06:30' }));
  const store = new ConfigStore({ filePath });
  const legacy = store.load();
  assert.equal(legacy.mode, 'allow');
  const weekly = weeklyForConfig(legacy);
  assert.deepEqual(weekly[1], { mode: 'allow', start: '21:15', end: '06:30' });
  assert.deepEqual(weekly[2], { mode: 'unmanaged', start: '21:15', end: '06:30' });
  weekly[3] = { mode: 'prevent', start: '07:45', end: '10:30' };
  store.update({ weekly }, legacy);
  const saved = store.load();
  assert.deepEqual(saved.weekly[3], weekly[3]);
  store.update({ enabled: false }, saved);
  assert.deepEqual(store.load().weekly, weekly);
  assert.throws(() => store.update({ weekly: weekly.map((entry) => ({ ...entry, mode: 'unmanaged' })) }, saved));
  assert.throws(() => store.update({ weekly: weekly.map((entry) => ({ ...entry, mode: null })) }, saved));
  assert.throws(() => store.update({ weekly: weekly.map((entry) => ({ ...entry, end: entry.start })) }, saved));
});

test('0.2.7 prevention plans keep their per-day times and leave unchecked days alone', () => {
  const config = validateConfig({ enabled: true, mode: 'prevent', weekly: Array.from({ length: 7 }, (_, day) => ({
    enabled: [6, 0].includes(day), start: day === 0 ? '09:00' : '08:00', end: '22:00',
  })) });
  assert.deepEqual(config.weekly[0], { mode: 'prevent', start: '09:00', end: '22:00' });
  assert.deepEqual(config.weekly[1], { mode: 'unmanaged', start: '08:00', end: '22:00' });
  const timer = renderTimer(config);
  assert.deepEqual(timer.match(/^OnCalendar=.*$/gm), [
    'OnCalendar=Sun *-*-* 09:00:00', 'OnCalendar=Sun *-*-* 22:00:00',
    'OnCalendar=Sat *-*-* 08:00:00', 'OnCalendar=Sat *-*-* 22:00:00',
  ]);
  assert.equal(renderTimer({ ...config, enabled: false }), null);
  assert.equal(renderTimer({ ...config, paused: true }), null);
});

test('0.2.8 default prevention migrates to fnOS management', () => {
  const weekly = Array.from({ length: 7 }, () => ({ mode: 'never', start: '08:00', end: '22:00' }));
  weekly[6].mode = 'prevent';
  const config = validateConfig({ enabled: true, weekly });
  assert.equal(config.weekly[1].mode, 'unmanaged');
  assert.equal(phaseAt(new Date(2026, 10, 30, 9), config), 'UNMANAGED');
  assert.equal(phaseAt(new Date(2026, 10, 28, 9), config), 'DAY');
  weekly[6].mode = 'never';
  assert.equal(validateConfig({ enabled: true, weekly }).enabled, false);
});

test('mixed daily rules account for midnight and honor explicit overnight prevention', () => {
  const weekly = Array.from({ length: 7 }, () => ({ mode: 'unmanaged', start: '08:00', end: '22:00' }));
  weekly[6] = { mode: 'prevent', start: '22:00', end: '06:00' };
  weekly[0] = { mode: 'allow', start: '05:00', end: '22:00' };
  const config = validateConfig({ enabled: true, weekly });
  const sunday = (hour) => new Date(2026, 10, 29, hour);
  const monday = new Date(2026, 10, 30);
  assert.equal(phaseAt(sunday(5), config), 'DAY');
  assert.deepEqual(nextBoundary(sunday(5), config).at, sunday(6));
  assert.equal(phaseAt(sunday(6), config), 'NIGHT');
  assert.equal(phaseAt(sunday(22), config), 'DAY');
  assert.deepEqual(nextBoundary(sunday(22), config), { at: monday, kind: 'end', phase: 'UNMANAGED' });
  assert.equal(phaseAt(monday, config), 'UNMANAGED');
  assert.deepEqual(renderTimer(config).match(/^OnCalendar=.*$/gm), [
    'OnCalendar=Sun *-*-* 06:00:00', 'OnCalendar=Sun *-*-* 22:00:00',
    'OnCalendar=Mon *-*-* 00:00:00', 'OnCalendar=Sat *-*-* 22:00:00',
  ]);
});

test('weekly schedule skips touching and overlapping boundaries', () => {
  const weekly = weeklyForConfig({ days: [], start: '22:00', end: '08:00' });
  weekly[1] = { enabled: true, start: '22:00', end: '10:00' };
  weekly[2] = { enabled: true, start: '09:00', end: '23:30' };
  const config = validateConfig({ enabled: true, weekly });
  const tuesday = (h, m = 0) => new Date(2026, 10, 24, h, m);
  for (const time of [tuesday(7), tuesday(9), tuesday(10), tuesday(22)]) {
    assert.equal(phaseAt(time, config), 'NIGHT');
    assert.deepEqual(nextBoundary(time, config), { at: tuesday(23, 30), kind: 'end', phase: 'DAY' });
  }
  assert.equal(phaseAt(tuesday(23, 30), config), 'DAY');
  const next = nextBoundary(tuesday(23, 45), config);
  assert.deepEqual(next.at, new Date(2026, 10, 25));

  weekly[2].start = '10:00';
  const adjacent = validateConfig({ enabled: true, weekly });
  assert.deepEqual(nextBoundary(tuesday(9), adjacent).at, tuesday(23, 30));
});

test('SettingsStore: 读写/备份/幂等/不改坏文件', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'disk_idle');
  const backup = path.join(dir, 'conf');
  fs.writeFileSync(file, '30\n30');
  const store = new SettingsStore({ filePath: file, backupDir: backup });
  const before = store.read();
  assert.equal(before.internal, 30);
  assert.equal(before.external, 30);

  const result = store.write(0, 0, 'test');
  assert.equal(result.changed, true);
  assert.equal(fs.readFileSync(file, 'utf8'), '0\n0');
  assert.equal(fs.readFileSync(path.join(backup, 'disk_idle.last'), 'utf8'), '30\n30');

  const again = store.write(0, 0, 'test');
  assert.equal(again.changed, false);

  fs.writeFileSync(file, 'bad');
  assert.throws(() => store.write(5, 5, 'test'), SettingsError);
  assert.equal(fs.readFileSync(file, 'utf8'), 'bad');
});

test('ConfigStore: 保存/加载/损坏隔离', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'config.json');
  const store = new ConfigStore({ filePath: file });
  const config = store.load();
  assert.equal(config.enabled, false);

  config.enabled = true;
  config.start = '21:30';
  store.save(config);
  const loaded = store.load();
  assert.equal(loaded.enabled, true);
  assert.equal(loaded.start, '21:30');

  fs.writeFileSync(file, '{not json');
  const reset = store.load();
  assert.equal(reset.enabled, false);
  assert.ok(fs.readdirSync(dir).some((name) => name.includes('config.json.bad-')));
});

test('ConfigStore: 校验失败时保留恢复飞牛设置所需的字段，隔离副本只留 3 份', (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'config.json');
  const store = new ConfigStore({ filePath: file });
  const broken = {
    enabled: true,
    weekly: 'not a plan',
    baseline: { internal: 45, external: 5 },
    baselineUpdatedAt: '2026-11-24T06:27:44.402Z',
    disabledSettingId: '1:2:3',
  };
  for (let i = 0; i < 5; i += 1) {
    fs.writeFileSync(file, JSON.stringify(broken));
    const salvaged = store.load();
    assert.equal(salvaged.enabled, false);
    assert.deepEqual(salvaged.baseline, { internal: 45, external: 5 });
    assert.equal(salvaged.baselineUpdatedAt, broken.baselineUpdatedAt);
    assert.equal(salvaged.disabledSettingId, '1:2:3');
    assert.deepEqual(store.load(), salvaged);
  }
  const quarantined = fs.readdirSync(dir).filter((name) => name.startsWith('config.json.bad-'));
  assert.ok(quarantined.length >= 1 && quarantined.length <= 3, quarantined.join(','));

  fs.writeFileSync(file, JSON.stringify({ ...broken, baseline: 'bad' }));
  const partial = store.load();
  assert.equal(partial.baseline, null);
  assert.equal(partial.disabledSettingId, '1:2:3');
});
