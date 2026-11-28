'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { Diagnostics } = require('../app/service/lib/diagnostics');

const timestamp = (day, hour = 0) => new Date(2026, 10, day, hour).getTime();

function diskRow(at, template = 'DiskSpindown') {
  return JSON.stringify({
    __REALTIME_TIMESTAMP: String(at * 1000),
    MESSAGE: `MAINEVENT:${JSON.stringify({ template, disk: 'sdd', serial: 'PRIVATE' })}`,
  });
}

function fixture(t, journal) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fnhdsleep-diagnostics-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return new Diagnostics(directory, journal);
}

test('merges verified settings and disk events for a NAS date without exposing disk serials', async (t) => {
  const calls = [];
  const log = fixture(t, async (...bounds) => {
    calls.push(bounds);
    return [diskRow(timestamp(28, 12)), diskRow(timestamp(28, 13), 'DiskWakeup'),
      diskRow(timestamp(27, 12)), diskRow(timestamp(28, 14), 'OtherEvent'), '{partial'].join('\n');
  });
  log.append({ reason: 'boundary', outcome: 'verified', after: { internal: 0, external: 0 } }, timestamp(28, 8));
  assert.deepEqual(calls, [], 'normal plan writes do not query system logs');

  const timeline = await log.list(0, timestamp(28, 15));
  assert.deepEqual(calls, [[timestamp(28), timestamp(28, 15)]]);
  assert.equal(timeline.date, '2026-11-28');
  assert.deepEqual(timeline.events.map(({ time, kind }) => [time, kind]), [
    ['2026-11-28 13:00:00', 'disk'], ['2026-11-28 12:00:00', 'disk'], ['2026-11-28 08:00:00', 'plan'],
  ]);
  assert.equal(timeline.events[0].action, 'DiskWakeup');
  assert.deepEqual(timeline.events[2].after, { internal: 0, external: 0 });
  assert.doesNotMatch(JSON.stringify(timeline), /PRIVATE/);
});

test('prunes old dates and clears the timeline without modifying the journal', async (t) => {
  const journal = async () => `${diskRow(timestamp(28, 11))}\n${diskRow(timestamp(28, 12), 'DiskWakeup')}`;
  const log = fixture(t, journal);
  for (const day of [21, 22, 28]) log.append({ reason: 'boundary' }, timestamp(day, 8));
  assert.deepEqual(fs.readdirSync(log.directory).sort(), ['2026-11-22.jsonl', '2026-11-28.jsonl']);
  assert.equal((await log.list(6, timestamp(28, 15))).events.length, 1);

  log.clear(timestamp(28, 11));
  assert.deepEqual(fs.readdirSync(log.directory), ['cleared-at']);
  const restarted = new Diagnostics(log.directory, journal);
  assert.deepEqual((await restarted.list(6, timestamp(28, 15))).events, []);
  assert.deepEqual((await restarted.list(0, timestamp(28, 15))).events.map((event) => event.action), ['DiskWakeup']);
  restarted.append({ reason: 'boundary' }, timestamp(28, 13));
  assert.deepEqual((await restarted.list(0, timestamp(28, 15))).events.map((event) => event.kind), ['plan', 'disk']);
});

test('system log failure leaves application records available', async (t) => {
  const log = fixture(t, async () => { throw new Error('journal unavailable'); });
  log.append({ reason: 'boundary', outcome: 'error' }, timestamp(28, 8));
  const data = await log.list(0, timestamp(28, 15));
  assert.equal(data.journalUnavailable, true);
  assert.equal(data.events[0].outcome, 'error');
});
