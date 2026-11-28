'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { ConfigStore, ConfigError, defaultConfig } = require('./lib/config');
const { SettingsStore, SettingsError, restoreSettings } = require('./lib/settings');
const { Controller, stateLabel } = require('./lib/controller');

// 按需加载：页面服务进程用不到 systemd 定时器，加锁子进程和定时任务用不到 HTTP 服务。
const systemTimer = () => require('./lib/system-timer');
const diagnostics = () => new (require('./lib/diagnostics').Diagnostics)(path.join(CONF_DIR, 'diagnostics'));

const APP_ROOT = process.env.TRIM_APPDEST || path.resolve(__dirname, '..');
const SERVICE_DIR = __dirname;
const PUBLIC_DIR = path.join(SERVICE_DIR, 'public');
const CONF_DIR = process.env.TRIM_PKGETC || path.join(APP_ROOT, 'etc');
// 安装目录里 manifest 与 target 同级；运行目录下由 cmd/main 链接到同样的相对位置。
const MANIFEST_PATH = path.join(APP_ROOT, '..', 'manifest');
const RUNTIME_DIR = process.env.FNHDSLEEP_RUNTIME_DIR;
const STATE_FILE = RUNTIME_DIR && path.join(RUNTIME_DIR, 'state.json');
const SOCKET_PATH = process.env.FNHDSLEEP_SOCKET || path.join(APP_ROOT, 'app.sock');
const SETTINGS_PATH = process.env.FNHDSLEEP_SETTINGS || '/usr/trim/etc/disk_idle';
const DEV_PORT = process.env.FNHDSLEEP_PORT ? Number(process.env.FNHDSLEEP_PORT) : 0;
const DEV_HOST = process.env.FNHDSLEEP_HOST || '127.0.0.1';
const DEV_MODE = process.env.FNHDSLEEP_DEV === '1';
const GATEWAY_PREFIX = process.env.FNHDSLEEP_GATEWAY_PREFIX || '/app/fnhdsleep';
const IS_BUN = typeof Bun !== 'undefined';
const RUNTIME = IS_BUN ? 'bun' : 'node';
const RUNTIME_VERSION = IS_BUN ? Bun.version : process.version;
// 加锁子进程沿用与服务进程相同的低内存模式（见 service/systemd/run）。
const CHILD_RUNTIME_FLAGS = IS_BUN ? ['--smol'] : [];
// 只读请求不改设置，直接在本进程执行；写操作要和定时任务串行，交给加锁的子进程。
const READ_ONLY_REQUESTS = new Set(['getStatus', 'getConfig']);
// flock 最多等锁 15 秒，再给子进程留出执行时间。
const REQUEST_TIMEOUT_MS = 25_000;

let version;

function appVersion() {
  if (version === undefined) {
    try {
      version = /^version=(.+)$/m.exec(fs.readFileSync(MANIFEST_PATH, 'utf8'))?.[1].trim() || 'unknown';
    } catch {
      version = 'unknown';
    }
  }
  return version;
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
}

function makeStores() {
  ensureDir(CONF_DIR);
  const configStore = new ConfigStore({
    filePath: path.join(CONF_DIR, 'config.json'),
  });
  const settingsStore = new SettingsStore({
    filePath: SETTINGS_PATH,
    backupDir: CONF_DIR,
  });
  return { configStore, settingsStore };
}

function initConfig() {
  const { configStore, settingsStore } = makeStores();
  const configPath = configStore.filePath;
  const config = fs.existsSync(configPath)
    ? configStore.load()
    : configStore.save(defaultConfig());
  let current;
  try {
    current = settingsStore.read();
  } catch {
    return;
  }
  const orig = path.join(CONF_DIR, 'disk_idle.orig');
  if (!fs.existsSync(orig)) {
    fs.writeFileSync(orig, current.raw, { mode: 0o600 });
  }
  if (!config.baseline && (current.internal !== 0 || current.external !== 0)) {
    config.baseline = { internal: current.internal, external: current.external };
    config.baselineUpdatedAt = new Date().toISOString();
    configStore.save(config);
  }
}

function restoreOnStop() {
  const { configStore, settingsStore } = makeStores();
  const config = configStore.load();
  if (config.restoreOnStop === false && process.env.FNHDSLEEP_FORCE_RESTORE !== '1') {
    return 0;
  }
  // 没有需要恢复的内容时不读 disk_idle，避免文件缺失导致停止/卸载失败。
  if (!config.baseline || !config.disabledSettingId) {
    return 0;
  }
  try {
    const before = settingsStore.read();
    const result = restoreSettings(config, settingsStore, before, 'cli');
    diagnostics().append({
      reason: 'stop', state: 'UNMANAGED', outcome: result?.changed ? 'verified' : 'skipped',
      before: { internal: before.internal, external: before.external },
      after: result ? { internal: result.after.internal, external: result.after.external } : null,
    });
    return 0;
  } catch (error) {
    recordDiagnosticError('stop', error);
    console.error(`恢复失败: ${error.message}`);
    return 1;
  }
}

function recordDiagnosticError(reason, error) {
  diagnostics().append({
    reason, state: 'ERROR', outcome: 'error', errorCode: error.code,
    detail: String(error.message || error).slice(0, 256),
  });
}

function readState() {
  if (!STATE_FILE) return {};
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return {};
    throw error;
  }
}

function saveState(controller, previous) {
  if (!STATE_FILE) return;
  const next = JSON.stringify({ lastPhase: controller.lastPhase, lastError: controller.lastError });
  if (next !== JSON.stringify(previous)) {
    fs.writeFileSync(`${STATE_FILE}.tmp`, next, { mode: 0o600 });
    fs.renameSync(`${STATE_FILE}.tmp`, STATE_FILE);
  }
}

function makeController(previous) {
  const { configStore, settingsStore } = makeStores();
  return new Controller({
    configStore,
    settingsStore,
    config: configStore.load(),
    version: appVersion(),
    runtime: RUNTIME,
    runtimeVersion: RUNTIME_VERSION,
    lastPhase: previous.lastPhase,
    onScheduleChange: RUNTIME_DIR ? (config) => systemTimer().syncTimer(config) : undefined,
    onDiagnostic: (event) => diagnostics().append(event),
  });
}

function overlayFailure(status, previous) {
  if (!previous.lastError || status.state === 'ERROR') return status;
  const { lastError } = previous;
  return { ...status, state: 'ERROR', stateLabel: stateLabel('ERROR'), lastError, notice: lastError.message };
}

function performRequest(method, argument) {
  if (method === 'clearDiagnostics') {
    diagnostics().clear();
    return { cleared: true };
  }
  const previous = readState();
  const controller = makeController(previous);
  switch (method) {
    case 'getStatus':
      return overlayFailure(controller.readStatus(argument), previous);
    case 'getConfig':
      return controller.getConfig();
    case 'refreshSettings':
      return overlayFailure(controller.refreshSettings(), previous);
    case 'updateConfig':
    case 'applyNow':
    case 'setPaused': {
      let status;
      try {
        status = controller[method](argument);
      } catch (error) {
        const reason = method === 'setPaused' ? (argument ? 'pause' : 'resume') : 'config';
        recordDiagnosticError(reason, error);
        throw error;
      }
      saveState(controller, previous);
      if (RUNTIME_DIR && status.state === 'ERROR' &&
          (status.config.enabled ? !status.config.paused : controller.config.disabledSettingId)) {
        systemTimer().requestRetry();
      }
      return status;
    }
    default:
      throw new Error('未知请求');
  }
}

function unwrapResponse(stdout) {
  let result;
  try {
    result = JSON.parse(stdout);
  } catch {
    throw new Error('设置服务返回异常，请重试');
  }
  if (!result.error) return result.data;
  const { name, code, message, details } = result.error;
  if (name === 'ConfigError') throw new ConfigError(message, details);
  if (name === 'SettingsError') throw new SettingsError(code, message, details);
  throw new Error(message);
}

function request(method, argument) {
  if (!RUNTIME_DIR || READ_ONLY_REQUESTS.has(method)) {
    return new Promise((resolve) => resolve(performRequest(method, argument)));
  }
  return new Promise((resolve, reject) => {
    const child = execFile('/usr/bin/flock', [
      '-x', '-w', '15', '-F', path.join(RUNTIME_DIR, 'settings.lock'),
      process.execPath, ...CHILD_RUNTIME_FLAGS, __filename, '--request', method,
    ], { encoding: 'utf8', timeout: REQUEST_TIMEOUT_MS, killSignal: 'SIGKILL' }, (error, stdout, stderr) => {
      if (!error) {
        try {
          resolve(unwrapResponse(stdout));
        } catch (failure) {
          reject(failure);
        }
      } else if (error.killed || error.signal) {
        reject(new Error('设置更新超时，请重试'));
      } else if (typeof error.code === 'number') {
        reject(new Error(stderr.trim() || '设置正在更新，请重试'));
      } else {
        reject(error);
      }
    });
    child.stdin.on('error', () => {
      // 子进程提前退出时写 stdin 会 EPIPE，结果以退出回调为准。
    });
    child.stdin.end(JSON.stringify(argument ?? null));
  });
}

async function serve() {
  const http = require('node:http');
  const { createHandler } = require('./lib/http');
  const controller = {
    getStatus: (options) => request('getStatus', options),
    getConfig: () => request('getConfig'),
    updateConfig: (patch) => request('updateConfig', patch),
    refreshSettings: () => request('refreshSettings'),
    applyNow: () => request('applyNow'),
    setPaused: (paused) => request('setPaused', paused),
    getDiagnostics: (day) => diagnostics().list(day),
    clearDiagnostics: () => request('clearDiagnostics'),
  };
  const handler = createHandler({
    controller,
    publicDir: PUBLIC_DIR,
    gatewayPrefix: GATEWAY_PREFIX,
    devMode: DEV_MODE,
  });

  const server = http.createServer((req, res) => {
    if (RUNTIME_DIR) res.setHeader('Connection', 'close');
    handler(req, res).catch(() => {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      }
      res.end('internal error');
    });
  });

  let listenTarget;
  if (DEV_PORT) {
    listenTarget = { port: DEV_PORT, host: DEV_HOST };
  } else {
    ensureDir(path.dirname(SOCKET_PATH));
    if (fs.existsSync(SOCKET_PATH)) fs.unlinkSync(SOCKET_PATH);
    listenTarget = { path: SOCKET_PATH };
  }

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(listenTarget, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  if (!DEV_PORT) fs.chmodSync(SOCKET_PATH, 0o660);

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    await new Promise((resolve) => server.close(resolve));
    if (!DEV_PORT) {
      try {
        fs.unlinkSync(SOCKET_PATH);
      } catch {
        // ignore
      }
    }
    process.exit(0);
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  return 0;
}

async function main() {
  const [command, operation] = process.argv.slice(2);
  switch (command) {
    case '--init-config':
      initConfig();
      return 0;
    case '--restore':
      return restoreOnStop();
    case '--request': {
      let response;
      try {
        const argument = JSON.parse(fs.readFileSync(0, 'utf8'));
        response = { data: performRequest(operation, argument) };
      } catch ({ name, code, message, details }) {
        response = { error: { name, code, message, details } };
      }
      process.stdout.write(JSON.stringify(response));
      return 0;
    }
    case '--start':
    case '--scheduled': {
      if (command === '--start') initConfig();
      const previous = readState();
      const controller = makeController(previous);
      // 启动时强制同步定时器，其中的 daemon-reload 也会加载 cmd/main 刚装好的服务单元。
      if (command === '--start') systemTimer().syncTimer(controller.config, { force: true });
      if (!controller.config.enabled && !controller.config.disabledSettingId) return 0;
      const status = controller.tick(command === '--start' ? 'startup' : 'boundary');
      saveState(controller, previous);
      if (status.state !== 'ERROR') return 0;
      console.error(status.lastError.message);
      if (command === '--scheduled') return 1;
      systemTimer().requestRetry();
      return 0;
    }
    default:
      return serve();
  }
}

main()
  .then((code) => {
    if (code) process.exitCode = code;
  })
  .catch((error) => {
    console.error(error?.message || String(error));
    process.exit(1);
  });
