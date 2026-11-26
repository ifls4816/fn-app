'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_PATH = '/usr/trim/etc/disk_idle';
const MAX_MINUTES = 1440;

class SettingsError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'SettingsError';
    this.code = code;
    this.details = details || null;
  }
}

function validateMinutes(value, field) {
  if (!Number.isInteger(value) || value < 0 || value > MAX_MINUTES) {
    throw new SettingsError('E_RANGE', `${field} 必须是 0-${MAX_MINUTES} 的整数`);
  }
}

function parseRaw(raw) {
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new SettingsError('E_FORMAT', 'disk_idle 内容为空');
  }
  // fnOS 写入的格式是 "idleTime\nidleTimeRemovable"，没有结尾换行。
  // 兼容 CRLF 和可选的结尾换行，但拒绝其它任何字符。
  const normalized = raw.replace(/\r\n/g, '\n');
  const match = normalized.match(/^(\d{1,4})\n(\d{1,4})\n?$/);
  if (!match) {
    throw new SettingsError('E_FORMAT', 'disk_idle 不是预期的两行整数', { raw });
  }
  const internal = Number(match[1]);
  const external = Number(match[2]);
  validateMinutes(internal, '内置硬盘分钟数');
  validateMinutes(external, '外接硬盘分钟数');
  return { internal, external };
}

function formatRaw(internal, external) {
  validateMinutes(internal, '内置硬盘分钟数');
  validateMinutes(external, '外接硬盘分钟数');
  return `${internal}\n${external}`;
}

function settingId(stat) {
  return `${stat.dev}:${stat.ino}:${stat.mtimeMs}`;
}

function sameSetting(a, b) {
  return a.id === b.id && a.raw === b.raw;
}

// 当前设置是否就是本应用写入的那份 0/0（按文件身份比对，用户手动写的 0/0 不算）。
function isOwnedZero(config, current) {
  return Boolean(config.disabledSettingId) &&
    current.id === config.disabledSettingId && current.raw === formatRaw(0, 0);
}

function restoreSettings(config, store, current, reason) {
  if (!config.baseline || !isOwnedZero(config, current)) return null;
  const { internal, external } = config.baseline;
  return store.write(internal, external, `restore:${reason}`, { expected: current });
}

class SettingsStore {
  constructor(options = {}) {
    this.filePath = options.filePath || DEFAULT_PATH;
    this.backupDir = options.backupDir || null;
  }

  read() {
    let raw;
    let stat;
    try {
      const fd = fs.openSync(this.filePath, 'r');
      try {
        raw = fs.readFileSync(fd, 'utf8');
        stat = fs.fstatSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        throw new SettingsError('E_NO_FILE', `找不到 ${this.filePath}`, { path: this.filePath });
      }
      if (error && error.code === 'EACCES') {
        throw new SettingsError('E_PERM', `没有权限读取 ${this.filePath}`, { path: this.filePath });
      }
      throw new SettingsError('E_READ', `读取 ${this.filePath} 失败: ${error.message}`, {
        path: this.filePath,
      });
    }
    const values = parseRaw(raw);
    return {
      ...values,
      raw,
      id: settingId(stat),
      mtimeMs: stat.mtimeMs,
      mode: stat.mode & 0o777,
    };
  }

  _backup(raw) {
    if (!this.backupDir) return;
    try {
      fs.mkdirSync(this.backupDir, { recursive: true, mode: 0o755 });
      const backupPath = path.join(this.backupDir, 'disk_idle.last');
      fs.writeFileSync(backupPath, raw, { mode: 0o600 });
    } catch (error) {
      throw new SettingsError('E_BACKUP', `备份当前设置失败: ${error.message}`, {
        backupDir: this.backupDir,
      });
    }
  }

  write(internal, external, reason = '', { expected, beforeReplace } = {}) {
    const targetRaw = formatRaw(internal, external);
    let current = null;
    try {
      current = this.read();
    } catch (error) {
      if (!(error instanceof SettingsError) || error.code !== 'E_NO_FILE') {
        throw error;
      }
      // 文件不存在时不创建：避免在未知版本上凭空造配置。
      throw new SettingsError('E_NO_FILE', `找不到 ${this.filePath}，不创建`, {
        path: this.filePath,
      });
    }

    if (expected && !sameSetting(current, expected)) {
      throw new SettingsError('E_CONFLICT', '飞牛休眠设置已变化，请重试');
    }
    if (current.internal === internal && current.external === external) {
      return {
        changed: false,
        before: current,
        after: current,
        reason,
      };
    }

    this._backup(current.raw);

    const dir = path.dirname(this.filePath);
    const tmpPath = path.join(dir, `.disk_idle.tmp-${crypto.randomUUID()}`);
    let stagedId;
    try {
      const fd = fs.openSync(tmpPath, 'wx', 0o755);
      try {
        fs.writeFileSync(fd, targetRaw, 'utf8');
        fs.chmodSync(tmpPath, 0o755);
        fs.fsyncSync(fd);
        stagedId = settingId(fs.fstatSync(fd));
      } finally {
        fs.closeSync(fd);
      }
      // 先持久化将要替换进去的文件身份。中断时，旧文件不会匹配此记录。
      if (beforeReplace) beforeReplace(stagedId);
      if (!sameSetting(current, this.read())) {
        throw new SettingsError('E_CONFLICT', '飞牛休眠设置已变化，请重试');
      }
      fs.renameSync(tmpPath, this.filePath);
      try {
        const dirFd = fs.openSync(dir, 'r');
        try {
          fs.fsyncSync(dirFd);
        } finally {
          fs.closeSync(dirFd);
        }
      } catch {
        // 目录 fsync 失败不阻断主流程
      }
    } catch (error) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // ignore
      }
      if (error instanceof SettingsError) throw error;
      throw new SettingsError('E_WRITE', `写入 ${this.filePath} 失败: ${error.message}`, {
        path: this.filePath,
      });
    }

    let after;
    try {
      after = this.read();
    } catch (error) {
      throw new SettingsError('E_VERIFY', `写入后校验失败: ${error.message}`, {
        path: this.filePath,
      });
    }
    if (after.raw !== targetRaw || after.id !== stagedId) {
      throw new SettingsError('E_VERIFY', '写入后内容与预期不一致', {
        expected: targetRaw,
        actual: after.raw,
      });
    }
    return { changed: true, before: current, after, reason };
  }
}

module.exports = {
  SettingsStore,
  SettingsError,
  parseRaw,
  formatRaw,
  restoreSettings,
  isOwnedZero,
  DEFAULT_PATH,
};
