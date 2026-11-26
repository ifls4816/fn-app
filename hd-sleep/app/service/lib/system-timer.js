'use strict';

const fs = require('node:fs');
const childProcess = require('node:child_process');
const { weeklyBoundaries } = require('./schedule');

const SERVICE = 'fnhdsleep-plan.service';
const TIMER = 'fnhdsleep-plan.timer';
const TIMER_PATH = `/run/systemd/system/${TIMER}`;
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function renderTimer(config) {
  if (!config.enabled || config.paused) return null;
  const pad = (value) => String(value).padStart(2, '0');
  const calendar = weeklyBoundaries(config).map(({ day, hour, minute }) =>
    `OnCalendar=${DAYS[day]} *-*-* ${pad(hour)}:${pad(minute)}:00`);
  return [
    '[Unit]',
    'Description=Scheduled fnOS disk sleep transitions',
    '',
    '[Timer]',
    'AccuracySec=5s',
    'OnClockChange=yes',
    'OnTimezoneChange=yes',
    ...calendar,
    '',
  ].join('\n');
}

function systemctl(...args) {
  childProcess.execFileSync('systemctl', args, { stdio: ['ignore', 'ignore', 'pipe'], timeout: 8000 });
}

function syncTimer(config, { force = false } = {}) {
  const desired = renderTimer(config);
  let previous = null;
  try {
    previous = fs.readFileSync(TIMER_PATH, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (!force && desired === previous) return;

  // daemon-reload 会让 systemd 重新加载全部单元，只在确实需要时执行：
  // 装入新的定时器时需要；启动时（force）总要执行一次，cmd/main 刚装好的服务单元也靠这次加载。
  // 停用计划只需停掉并删除定时器，不必重载。
  function install(content, existing) {
    if (content) {
      fs.writeFileSync(`${TIMER_PATH}.tmp`, content, { mode: 0o644 });
      fs.renameSync(`${TIMER_PATH}.tmp`, TIMER_PATH);
    } else if (existing) {
      try {
        systemctl('stop', TIMER);
      } finally {
        fs.rmSync(TIMER_PATH, { force: true });
      }
    }
    if (content || force) systemctl('daemon-reload');
    if (content) systemctl('restart', TIMER);
  }

  try {
    install(desired, previous);
  } catch (error) {
    try {
      install(previous, desired);
    } catch {
      // The next start or plan edit can register the timer again.
    }
    throw new Error(`更新系统定时任务失败：${error.stderr?.toString().trim() || error.message}`);
  } finally {
    fs.rmSync(`${TIMER_PATH}.tmp`, { force: true });
  }
}

function requestRetry() {
  systemctl('--no-block', 'start', SERVICE);
}

module.exports = { renderTimer, syncTimer, requestRetry };
