'use strict';

const { weeklyForConfig, isTimedMode } = require('./config');

const MINUTES_PER_DAY = 1440;
const MINUTES_PER_WEEK = 7 * MINUTES_PER_DAY;

function parseTime(value) {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(value || ''));
  if (!match) throw new Error(`非法时间: ${value}`);
  return { hours: Number(match[1]), minutes: Number(match[2]) };
}

function addDays(base, days) {
  const date = new Date(base.getFullYear(), base.getMonth(), base.getDate(), 0, 0, 0, 0);
  date.setDate(date.getDate() + days);
  return date;
}

function minuteOfDay(value) {
  const { hours, minutes } = parseTime(value);
  return hours * 60 + minutes;
}

function timedEntry(entry) {
  if (!isTimedMode(entry.mode)) return { mode: entry.mode, start: 0, end: 0 };
  const start = minuteOfDay(entry.start);
  const end = minuteOfDay(entry.end);
  return { mode: entry.mode, start, end: end < start ? end + MINUTES_PER_DAY : end };
}

function periodAt(week, minuteOfWeek) {
  const day = Math.floor(minuteOfWeek / MINUTES_PER_DAY);
  const minute = minuteOfWeek % MINUTES_PER_DAY;
  const today = week[day];
  const yesterday = week[(day + 6) % 7];
  const current = minute >= today.start && minute < today.end ? today.mode : null;
  const overnight = minute + MINUTES_PER_DAY < yesterday.end ? yesterday.mode : null;
  if (current === 'prevent' || overnight === 'prevent') return { phase: 'DAY', inside: true };
  if (current === 'allow' || overnight === 'allow') return { phase: 'NIGHT', inside: true };
  return { phase: today.mode === 'allow' ? 'DAY' : 'UNMANAGED', inside: false };
}

function phaseAt(now, config) {
  if (!config?.enabled || config.paused) return 'UNMANAGED';
  const minute = now.getDay() * MINUTES_PER_DAY + now.getHours() * 60 + now.getMinutes();
  return periodAt(weeklyForConfig(config).map(timedEntry), minute).phase;
}

function weeklyBoundaries(config) {
  if (!config?.enabled || config.paused) return [];
  const week = weeklyForConfig(config).map(timedEntry);
  const candidates = new Set();
  for (const [day, entry] of week.entries()) {
    const midnight = day * MINUTES_PER_DAY;
    candidates.add(midnight);
    if (!isTimedMode(entry.mode)) continue;
    candidates.add(midnight + entry.start);
    candidates.add((midnight + entry.end) % MINUTES_PER_WEEK);
  }
  const boundaries = [];
  for (const minute of [...candidates].sort((a, b) => a - b)) {
    const previous = (minute + MINUTES_PER_WEEK - 1) % MINUTES_PER_WEEK;
    const { phase, inside } = periodAt(week, minute);
    if (phase !== periodAt(week, previous).phase) {
      boundaries.push({
        day: Math.floor(minute / MINUTES_PER_DAY),
        hour: Math.floor(minute % MINUTES_PER_DAY / 60),
        minute: minute % 60,
        kind: inside ? 'start' : 'end',
        phase,
      });
    }
  }
  return boundaries;
}

function nextBoundary(now, config) {
  let next = null;
  for (const { day, hour, minute, kind, phase } of weeklyBoundaries(config)) {
    const offset = (day - now.getDay() + 7) % 7;
    let at = addDays(now, offset);
    at.setHours(hour, minute);
    if (at <= now) {
      at = addDays(now, offset + 7);
      at.setHours(hour, minute);
    }
    if (!next || at < next.at) next = { at, kind, phase };
  }
  return next;
}

function phaseLabel(phase) {
  if (phase === 'UNMANAGED') return '恢复飞牛管理';
  return phase === 'NIGHT' ? '开启休眠' : '关闭休眠';
}

function formatDateTime(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}`;
}

module.exports = {
  phaseAt,
  nextBoundary,
  weeklyBoundaries,
  phaseLabel,
  formatDateTime,
};
