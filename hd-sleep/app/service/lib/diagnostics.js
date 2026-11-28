'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { formatDateTime } = require('./schedule');

const DAYS = 7;
const DAILY_BYTES = 1024 * 1024;
const DISPLAY_LIMIT = 500;
const PLAN_FILE = /^\d{4}-\d{2}-\d{2}\.jsonl$/;
const run = promisify(execFile);

function midnight(now, offset) {
  const date = new Date(now);
  date.setHours(0, 0, 0, 0);
  date.setDate(date.getDate() + offset);
  return date;
}

function dayKey(date) {
  return formatDateTime(date).slice(0, 10);
}

function rowsFrom(text) {
  return text.split('\n').flatMap((line) => {
    if (!line) return [];
    try {
      const row = JSON.parse(line);
      return row && typeof row === 'object' ? [row] : [];
    } catch {
      // Ignore a partial line left by an interrupted write.
      return [];
    }
  });
}

function readFile(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw error;
  }
}

async function readJournal(since, until) {
  try {
    const { stdout } = await run('journalctl', [
      '--no-pager', '-o', 'json', '--output-fields=MESSAGE',
      '--since', `@${Math.floor(since / 1000)}`, '--until', `@${Math.ceil(until / 1000)}`,
      '--grep', '"template"[[:space:]]*:[[:space:]]*"Disk(Spindown|Wakeup)"',
      '-n', String(DISPLAY_LIMIT + 1), 'SYSLOG_IDENTIFIER=TRIMEVENT',
    ], { encoding: 'utf8', timeout: 5000, maxBuffer: 1024 * 1024 });
    return stdout;
  } catch (error) {
    // journalctl --grep can exit 1 when there are no matching events.
    if (error.code === 1 && !error.stderr?.trim()) return '';
    throw error;
  }
}

function diskEvent(row) {
  const match = /^MAINEVENT:\s*(\{.*\})$/.exec(row.MESSAGE);
  if (!match) return null;
  const [event] = rowsFrom(match[1]);
  const at = Math.floor(Number(row.__REALTIME_TIMESTAMP) / 1000);
  if (!Number.isFinite(at) || !event || typeof event.disk !== 'string' || !event.disk.trim()) return null;
  if (event.template !== 'DiskSpindown' && event.template !== 'DiskWakeup') return null;
  return { at, kind: 'disk', action: event.template, disk: event.disk.slice(0, 64) };
}

class Diagnostics {
  constructor(directory, journal = readJournal) {
    this.directory = directory;
    this.cutoffFile = path.join(directory, 'cleared-at');
    this.journal = journal;
  }

  prune(now) {
    const oldest = dayKey(midnight(now, 1 - DAYS));
    let files;
    try {
      files = fs.readdirSync(this.directory);
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
    return files.filter((name) => {
      if (!PLAN_FILE.test(name)) return false;
      if (name.slice(0, 10) >= oldest) return true;
      fs.rmSync(path.join(this.directory, name), { force: true });
      return false;
    });
  }

  append(event, now = Date.now()) {
    try {
      const name = `${dayKey(new Date(now))}.jsonl`;
      const knownFiles = this.prune(now);
      const file = path.join(this.directory, name);
      if (!knownFiles.length) fs.mkdirSync(this.directory, { mode: 0o700, recursive: true });
      const line = JSON.stringify({ ...event, kind: 'plan', at: now });
      // Bound a noisy day, even if the system retries a failed plan every minute.
      if ((fs.statSync(file, { throwIfNoEntry: false })?.size || 0) < DAILY_BYTES) {
        // A leading newline lets the next append recover after a partial write.
        fs.appendFileSync(file, `\n${line}`, { mode: 0o600 });
      }
    } catch (error) {
      // Diagnostic logging must not change the result of an already-executed plan.
      console.error(`写入诊断日志失败：${error.message}`);
    }
  }

  clear(now = Date.now()) {
    fs.mkdirSync(this.directory, { mode: 0o700, recursive: true });
    const files = this.prune(now);
    const tmp = `${this.cutoffFile}.tmp`;
    fs.writeFileSync(tmp, `${now}\n`, { mode: 0o600 });
    fs.renameSync(tmp, this.cutoffFile);
    for (const file of files) fs.rmSync(path.join(this.directory, file), { force: true });
  }

  async list(day, now = Date.now()) {
    const date = dayKey(midnight(now, -day));
    const afterClear = Number(readFile(this.cutoffFile)) || 0;
    const since = Math.max(midnight(now, -day).getTime(), afterClear + 1);
    const until = Math.min(midnight(now, 1 - day).getTime() - 1, now);
    this.prune(now);

    if (until < since) return { date, events: [], journalUnavailable: false, limited: false };
    const inRange = (row) => row && row.at >= since && row.at <= until;
    const plan = readFile(path.join(this.directory, `${date}.jsonl`));
    const events = rowsFrom(plan).filter(inRange);
    let journalUnavailable = false;
    try {
      const system = await this.journal(since, until);
      events.push(...rowsFrom(system).map(diskEvent).filter(inRange));
    } catch {
      journalUnavailable = true;
    }
    events.sort((a, b) => b.at - a.at);
    return {
      date,
      journalUnavailable,
      limited: events.length > DISPLAY_LIMIT || Buffer.byteLength(plan) >= DAILY_BYTES,
      events: events.slice(0, DISPLAY_LIMIT).map((row) => {
        const time = new Date(row.at);
        return { ...row, time: `${formatDateTime(time)}:${String(time.getSeconds()).padStart(2, '0')}` };
      }),
    };
  }
}

module.exports = { DAYS, Diagnostics };
