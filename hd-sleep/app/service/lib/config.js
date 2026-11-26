'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const CONFIG_VERSION = 1;
const WEEKDAYS = [0, 1, 2, 3, 4, 5, 6];
const MODES = ['unmanaged', 'allow', 'prevent'];
const BOOLEAN_FIELDS = ['enabled', 'paused', 'restoreOnStop'];
const TIME_FIELDS = ['start', 'end'];
// 损坏配置的隔离副本只保留最近几份。
const MAX_QUARANTINED = 3;

function defaultConfig() {
  return {
    version: CONFIG_VERSION,
    enabled: false,
    mode: 'allow',
    days: [1, 2, 3, 4, 5, 6, 0],
    start: '22:00',
    end: '08:00',
    paused: false,
    baseline: null,
    baselineUpdatedAt: null,
    restoreOnStop: true,
  };
}

class ConfigError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'ConfigError';
    this.code = 'E_CONFIG';
    this.details = details || null;
  }
}

function isTimeString(value) {
  return typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
}

function validateBaseline(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new ConfigError('baseline 必须是对象或 null');
  }
  const internal = Number(value.internal);
  const external = Number(value.external);
  if (!Number.isInteger(internal) || internal < 0 || internal > 1440) {
    throw new ConfigError('baseline.internal 必须是 0-1440 的整数');
  }
  if (!Number.isInteger(external) || external < 0 || external > 1440) {
    throw new ConfigError('baseline.external 必须是 0-1440 的整数');
  }
  if (internal === 0 && external === 0) return null;
  return { internal, external };
}

function isTimedMode(mode) {
  return mode === 'allow' || mode === 'prevent';
}

function dailyMode(entry, legacyMode) {
  if (entry.mode === 'never') return 'unmanaged';
  if (entry.mode !== undefined) return entry.mode;
  return entry.enabled ? legacyMode : 'unmanaged';
}

function validateWeekly(value, legacyMode) {
  if (!Array.isArray(value) || value.length !== WEEKDAYS.length) {
    throw new ConfigError('请提交完整的每周计划');
  }
  const weekly = WEEKDAYS.map((day) => {
    const entry = value[day];
    if (!entry || (entry.mode === undefined && typeof entry.enabled !== 'boolean') ||
        !isTimeString(entry.start) || !isTimeString(entry.end)) {
      throw new ConfigError('每天的计划都需要有效的开关和起止时间', { day });
    }
    const mode = dailyMode(entry, legacyMode);
    if (!MODES.includes(mode)) throw new ConfigError('请选择有效的休眠计划模式', { day });
    if (isTimedMode(mode) && entry.start === entry.end) {
      throw new ConfigError('开始时间和结束时间不能相同', { day });
    }
    return { mode, start: entry.start, end: entry.end };
  });
  return weekly;
}

function weeklyForConfig(config) {
  if (config.weekly?.every((entry) => MODES.includes(entry.mode))) return config.weekly;
  const legacyMode = config.mode ?? 'allow';
  return WEEKDAYS.map((day) => {
    const entry = config.weekly?.[day] || { enabled: config.days.includes(day), start: config.start, end: config.end };
    return { mode: dailyMode(entry, legacyMode), start: entry.start, end: entry.end };
  });
}

function validateConfig(input, base = defaultConfig()) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new ConfigError('配置必须是 JSON 对象');
  }
  const has = (key) => Object.hasOwn(input, key);
  const merged = { ...base };

  for (const key of BOOLEAN_FIELDS) {
    if (!has(key)) continue;
    if (typeof input[key] !== 'boolean') throw new ConfigError(`${key} 必须是布尔值`);
    merged[key] = input[key];
  }
  if (has('mode')) {
    if (input.mode !== 'allow' && input.mode !== 'prevent') {
      throw new ConfigError('请选择有效的休眠计划模式');
    }
    merged.mode = input.mode;
  }
  for (const key of TIME_FIELDS) {
    if (!has(key)) continue;
    if (!isTimeString(input[key])) throw new ConfigError(`${key} 必须是 HH:MM`);
    merged[key] = input[key];
  }
  if (has('days')) {
    if (!Array.isArray(input.days)) throw new ConfigError('days 必须是数组');
    const days = [...new Set(input.days.map((v) => Number(v)))];
    if (days.some((v) => !WEEKDAYS.includes(v))) {
      throw new ConfigError('days 只能包含 0-6（0=周日）');
    }
    if (days.length === 0) throw new ConfigError('days 至少选择一天');
    merged.days = days.sort((a, b) => a - b);
  }
  if (has('baseline')) {
    merged.baseline = validateBaseline(input.baseline);
  }
  if (has('baselineUpdatedAt')) {
    merged.baselineUpdatedAt = input.baselineUpdatedAt
      ? String(input.baselineUpdatedAt)
      : null;
  }
  if (has('weekly')) {
    merged.weekly = validateWeekly(input.weekly, merged.mode);
    const days = WEEKDAYS.filter((day) => isTimedMode(merged.weekly[day].mode));
    if (days.length) {
      merged.days = days;
      const first = merged.weekly[days[0]];
      merged.start = first.start;
      merged.end = first.end;
    }
  } else if (['days', ...TIME_FIELDS].some(has)) {
    delete merged.weekly;
  }
  if (has('disabledSettingId')) {
    if (typeof input.disabledSettingId === 'string' && input.disabledSettingId.length > 0) {
      merged.disabledSettingId = input.disabledSettingId;
    } else {
      delete merged.disabledSettingId;
    }
  }
  if (merged.start === merged.end) {
    throw new ConfigError('开始时间和结束时间不能相同');
  }
  if (merged.enabled && !weeklyForConfig(merged).some((entry) => entry.mode !== 'unmanaged')) {
    if (!input.weekly?.some((entry) => entry.mode === 'never')) throw new ConfigError('至少为一天设置休眠规则');
    merged.enabled = false;
  }
  if (merged.baseline !== null) {
    merged.baseline = validateBaseline(merged.baseline);
  }
  merged.version = CONFIG_VERSION;
  return merged;
}

/**
 * 从无法通过校验的配置里取回恢复飞牛设置所需的字段，其余回到默认值（计划关闭）。
 * 否则在本应用写入的 0/0 期间重置配置后，硬盘会一直停在「从不休眠」且无法自动恢复。
 */
function salvageConfig(parsed) {
  const fresh = defaultConfig();
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return fresh;
  try {
    fresh.baseline = validateBaseline(parsed.baseline);
    if (fresh.baseline && parsed.baselineUpdatedAt) {
      fresh.baselineUpdatedAt = String(parsed.baselineUpdatedAt);
    }
  } catch {
    // baseline 本身也已损坏，无法取回。
  }
  if (typeof parsed.disabledSettingId === 'string' && parsed.disabledSettingId.length > 0) {
    fresh.disabledSettingId = parsed.disabledSettingId;
  }
  return fresh;
}

class ConfigStore {
  constructor(options = {}) {
    this.filePath = options.filePath;
    if (!this.filePath) throw new Error('ConfigStore requires filePath');
  }

  load() {
    let text;
    try {
      text = fs.readFileSync(this.filePath, 'utf8');
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        return this.save(defaultConfig());
      }
      throw new ConfigError(`读取配置失败: ${error.message}`);
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
      return validateConfig(parsed);
    } catch {
      this._quarantine(text);
      return this.save(salvageConfig(parsed));
    }
  }

  _quarantine(text) {
    const dir = path.dirname(this.filePath);
    const prefix = `${path.basename(this.filePath)}.bad-`;
    try {
      fs.writeFileSync(path.join(dir, `${prefix}${Date.now()}`), text, { mode: 0o600 });
      const stale = fs.readdirSync(dir)
        .filter((name) => name.startsWith(prefix))
        .sort()
        .slice(0, -MAX_QUARANTINED);
      for (const name of stale) fs.rmSync(path.join(dir, name), { force: true });
    } catch {
      // 备份失败不影响恢复配置。
    }
  }

  save(config) {
    const normalized = validateConfig(config, defaultConfig());
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
    const tmp = path.join(dir, `.config.json.tmp-${randomUUID()}`);
    try {
      const fd = fs.openSync(tmp, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, `${JSON.stringify(normalized, null, 2)}\n`, 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmp, this.filePath);
      if (process.platform !== 'win32') {
        const dirFd = fs.openSync(dir, 'r');
        try {
          fs.fsyncSync(dirFd);
        } finally {
          fs.closeSync(dirFd);
        }
      }
    } catch (error) {
      try {
        fs.unlinkSync(tmp);
      } catch {
        // 未创建或已更名。
      }
      throw new ConfigError(`保存配置失败：${error.message}`);
    }
    return normalized;
  }

  update(patch, current) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new ConfigError('配置必须是 JSON 对象');
    }
    const permitted = { ...patch };
    delete permitted.baseline;
    delete permitted.baselineUpdatedAt;
    delete permitted.disabledSettingId;
    const merged = validateConfig(permitted, current);
    return this.save(merged);
  }
}

module.exports = {
  ConfigStore,
  ConfigError,
  defaultConfig,
  validateConfig,
  weeklyForConfig,
  isTimedMode,
};
