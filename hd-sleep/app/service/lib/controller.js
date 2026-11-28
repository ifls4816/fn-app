'use strict';

const fs = require('node:fs');
const { SettingsError, restoreSettings, isOwnedZero } = require('./settings');
const { phaseAt, nextBoundary, phaseLabel, formatDateTime } = require('./schedule');
const { ConfigError, weeklyForConfig } = require('./config');

class Controller {
  constructor(options) {
    this.configStore = options.configStore;
    this.settingsStore = options.settingsStore;
    this.config = options.config;
    this.current = null;
    this.currentError = null;
    this.lastError = null;
    this.state = 'UNCONFIGURED';
    this.notice = null;
    this.manualOverride = false;
    this.lastPhase = options.lastPhase ?? null;
    this.onScheduleChange = options.onScheduleChange;
    this.onDiagnostic = options.onDiagnostic;
    this.version = options.version || 'unknown';
    this.runtime = options.runtime || 'bun';
    this.runtimeVersion = options.runtimeVersion || '';
  }

  get baseline() {
    return this.config.baseline || null;
  }

  _readSettings() {
    try {
      const current = this.settingsStore.read();
      this.current = current;
      this.currentError = null;
      return current;
    } catch (error) {
      this.current = null;
      this.currentError = {
        code: error.code || 'E_READ',
        message: error.message,
        details: error.details || null,
        at: Date.now(),
      };
      return null;
    }
  }

  _saveConfig(patch) {
    this.config = this.configStore.save({ ...this.config, ...patch });
  }

  _setBaseline(values) {
    const next = { internal: values.internal, external: values.external };
    const previous = this.baseline;
    if (
      previous &&
      previous.internal === next.internal &&
      previous.external === next.external
    ) {
      return;
    }
    this._saveConfig({ baseline: next, baselineUpdatedAt: new Date().toISOString() });
  }

  _setState(state, notice) {
    this.state = state;
    this.notice = notice || null;
  }

  _setError(error) {
    this.lastError = {
      code: error.code || 'E_INTERNAL',
      message: error.message || String(error),
      details: error.details || null,
      at: Date.now(),
    };
    this._setState('ERROR', error.message || String(error));
  }

  _clearError() {
    this.lastError = null;
  }

  _applyTarget(target, phase, reason) {
    if (this.current.internal === target.internal && this.current.external === target.external) {
      this._setState(phase, null);
      return;
    }
    const result = this.settingsStore.write(target.internal, target.external, reason, {
      expected: this.current,
      beforeReplace: phase === 'DAY'
        ? (disabledSettingId) => this._saveConfig({ disabledSettingId })
        : undefined,
    });
    this.current = result.after;
    this._setState(phase, null);
    return result;
  }

  tick(reason = 'manual-apply') {
    this._reconcile(reason);
    return this.getStatus();
  }

  _reconcile(reason, { refreshOnly = false, updateBaseline = true } = {}) {
    let before;
    let phase;
    let target;
    let write;
    try {
      const now = new Date();
      const current = this._readSettings();
      if (!current) {
        const { code, message, details } = this.currentError;
        throw new SettingsError(code, message, details);
      }
      before = current;

      const hasValue = current.internal !== 0 || current.external !== 0;
      const ours = isOwnedZero(this.config, current);
      if (updateBaseline && hasValue) this._setBaseline(current);

      if (!this.config.enabled) {
        if (!refreshOnly) write = this.restore('disable', current);
        this._clearError();
        this.manualOverride = false;
        this.lastPhase = null;
        this._setState('DISABLED', null);
        return;
      }
      if (this.config.paused) {
        if (!refreshOnly) this.lastPhase = null;
        this._clearError();
        this._setState('PAUSED', '已暂停自动管理');
        return;
      }

      phase = phaseAt(now, this.config);
      if (phase === 'UNMANAGED') {
        if (!refreshOnly) {
          write = this.restore('window-end', current);
          this.lastPhase = phase;
        }
        this.manualOverride = false;
        this._clearError();
        this._setState(phase, null);
        return;
      }

      if (!this.baseline) {
        this._clearError();
        this._setState('UNCONFIGURED', '请先在飞牛设置中设置硬盘休眠时长');
        return;
      }

      if (
        phase === 'DAY' &&
        hasValue &&
        !ours &&
        (refreshOnly || this.lastPhase === 'DAY') &&
        reason !== 'resume'
      ) {
        // 禁止休眠期间保留用户的手动更改，首次进入时段时照常执行计划。
        this.manualOverride = true;
        this._clearError();
        this._setState('DAY', '已保留飞牛中的手动设置，计划将在下次切换时继续执行。');
        return;
      }

      if (
        phase === 'NIGHT' &&
        !hasValue &&
        !ours &&
        (refreshOnly || this.lastPhase) &&
        reason !== 'resume'
      ) {
        this.manualOverride = false;
        this._clearError();
        this._setState('PAUSED', '检测到飞牛休眠被手动关闭。点击「恢复计划」继续。');
        return;
      }

      target =
        phase === 'NIGHT'
          ? { internal: this.baseline.internal, external: this.baseline.external }
          : { internal: 0, external: 0 };

      if (refreshOnly) {
        this._setState(hasValue ? 'NIGHT' : 'DAY', null);
      } else {
        write = this._applyTarget(target, phase, reason);
        this.lastPhase = phase;
      }
      this._clearError();
      this.manualOverride = false;
    } catch (error) {
      this._setError(error);
      if (reason === 'refresh') throw error;
    } finally {
      if (!refreshOnly && this.onDiagnostic) {
        const failed = this.state === 'ERROR';
        this.onDiagnostic({
          reason,
          phase,
          state: this.state,
          outcome: failed ? 'error' : write?.changed ? 'verified' : target ? 'unchanged' : 'skipped',
          before: settingValues(before),
          target,
          after: failed ? null : settingValues(this.current),
          detail: this.notice?.slice(0, 256),
          errorCode: failed ? this.lastError.code : undefined,
        });
      }
    }
  }

  getConfig() {
    return { version: this.config.version, ...publicConfig(this.config) };
  }

  // 默认只返回页面用到的字段；GET /api/status 不带 summary=1 时才附带应用和系统信息（供排查）。
  getStatus({ summary = true } = {}) {
    const next = nextBoundary(new Date(), this.config);
    const status = {
      state: this.state,
      stateLabel: stateLabel(this.state),
      notice: this.notice,
      config: this.getConfig(),
      current: this.current
        ? {
            internal: this.current.internal,
            external: this.current.external,
            mtimeMs: this.current.mtimeMs,
            mode: this.current.mode,
          }
        : null,
      currentError: this.currentError,
      lastError: this.lastError,
      manualOverride: this.manualOverride,
      nextAction: next
        ? {
            at: next.at.getTime(),
            atText: formatDateTime(next.at),
            phase: next.phase,
            phaseLabel: phaseLabel(next.phase),
            kind: next.kind,
          }
        : null,
    };
    if (summary) return status;
    return {
      ...status,
      app: {
        name: 'fnhdsleep',
        version: this.version,
        runtime: this.runtime,
        runtimeVersion: this.runtimeVersion || process.version,
        nodeCompat: process.version,
        fnosVersion: readText('/usr/trim/etc/version'),
        kernel: readText('/proc/sys/kernel/osrelease'),
        settingsPath: this.settingsStore.filePath,
        configPath: this.configStore.filePath,
      },
      baseline: this.baseline,
    };
  }

  updateConfig(patch, reason = 'config') {
    let next;
    try {
      next = this.configStore.update(patch, this.config);
    } catch (error) {
      if (error instanceof ConfigError) throw error;
      throw new ConfigError(error.message);
    }
    try {
      this.onScheduleChange?.(next);
    } catch (error) {
      this.configStore.save(this.config);
      throw error;
    }
    if (next.mode !== this.config.mode || next.enabled !== this.config.enabled) this.lastPhase = null;
    this.config = next;
    return this.tick(reason);
  }

  setPaused(paused) {
    return this.updateConfig({ paused }, paused ? 'pause' : 'resume');
  }

  refreshSettings() {
    this._reconcile('refresh', { refreshOnly: true });
    return this.getStatus();
  }

  readStatus(options) {
    this._reconcile('status', { refreshOnly: true, updateBaseline: false });
    return this.getStatus(options);
  }

  applyNow() {
    return this.tick('manual-apply');
  }

  restore(reason = 'stop', current) {
    if (!this.baseline || !this.config.disabledSettingId) return null;
    const result = restoreSettings(this.config, this.settingsStore, current || this.settingsStore.read(), reason);
    if (!result) return null;
    this.current = result.after;
    return result;
  }
}

function settingValues(setting) {
  return setting ? { internal: setting.internal, external: setting.external } : null;
}

function publicConfig(config) {
  return {
    enabled: config.enabled,
    mode: config.mode ?? 'allow',
    days: config.days,
    start: config.start,
    end: config.end,
    weekly: weeklyForConfig(config),
    paused: config.paused,
    baseline: config.baseline,
    baselineUpdatedAt: config.baselineUpdatedAt,
    restoreOnStop: config.restoreOnStop,
  };
}

function stateLabel(state) {
  switch (state) {
    case 'UNCONFIGURED':
      return '未配置';
    case 'DISABLED':
      return '已停用';
    case 'DAY':
      return '休眠设置已关闭';
    case 'NIGHT':
      return '定时休眠已开启';
    case 'UNMANAGED':
      return '由飞牛管理';
    case 'PAUSED':
      return '已暂停';
    case 'ERROR':
      return '执行异常';
    default:
      return state;
  }
}

function readText(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8').trim();
  } catch {
    return null;
  }
}

module.exports = { Controller, stateLabel };
