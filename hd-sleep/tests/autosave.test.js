'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../app/service/public/app.js'), 'utf8');
const settle = () => new Promise((resolve) => setImmediate(resolve));

function element() {
  const classes = new Set();
  const children = [];
  const listeners = new Map();
  return {
    value: '',
    checked: false,
    open: false,
    children,
    classList: {
      toggle(name, enabled) { if (enabled) classes.add(name); else classes.delete(name); },
      contains: (name) => classes.has(name),
      add: (name) => classes.add(name),
      remove: (name) => classes.delete(name),
    },
    setAttribute() {},
    focus() {},
    showModal() { this.open = true; },
    appendChild: (child) => children.push(child),
    append: (...nodes) => children.push(...nodes),
    replaceChildren: (...nodes) => children.splice(0, children.length, ...nodes),
    addEventListener: (event, listener) => listeners.set(event, listener),
    fire: (event) => listeners.get(event)(),
  };
}

function editor(enabled = false, diagnosticRequest) {
  const elements = new Map();
  const timers = new Map();
  let nextTimer = 0;
  const writes = [];
  let config = {
    enabled,
    weekly: Array.from({ length: 7 }, () => ({ mode: 'allow', start: '22:00', end: '08:00' })),
  };
  function get(id) {
    if (!elements.has(id)) elements.set(id, element());
    return elements.get(id);
  }
  function row() {
    const root = element();
    const controls = new Map();
    root.querySelector = (selector) => {
      if (!controls.has(selector)) controls.set(selector, element());
      return controls.get(selector);
    };
    return root;
  }
  get('weekly-row').content = { firstElementChild: { cloneNode: row } };
  get('diagnostics-day').value = '0';
  function response(cfg) {
    return { ok: true, json: async () => ({ ok: true, data: { config: cfg, state: 'DISABLED' } }) };
  }
  vm.runInNewContext(source, {
    window: { location: { pathname: '/app/fnhdsleep/' }, addEventListener() {} },
    document: { hidden: false, getElementById: get, createElement: element, addEventListener() {} },
    fetch(url, options) {
      if (url.includes('/api/diagnostics')) return Promise.resolve(diagnosticRequest(url, options.method));
      if (options.method === 'GET') return Promise.resolve(response(config));
      const body = JSON.parse(options.body);
      return new Promise((resolve, reject) => writes.push({
        body,
        resolve() {
          config = { ...config, ...body };
          resolve(response(config));
        },
        reject: () => reject(new Error('模拟断线')),
      }));
    },
    setTimeout(fn) { timers.set(++nextTimer, fn); return nextTimer; },
    clearTimeout(id) { timers.delete(id); },
    setInterval() {},
    clearInterval() {},
  });
  function runSaveTimer() {
    const [id, run] = timers.entries().next().value;
    timers.delete(id);
    run();
  }
  return { get, writes, runSaveTimer };
}

test('opening diagnostics fetches the selected day and clearing asks for confirmation', async () => {
  const requests = [];
  const { get } = editor(false, (url, method) => {
    requests.push([url, method]);
    return { ok: true, json: async () => ({ data: { date: '2026-11-28', events: [
      { kind: 'disk', action: 'DiskSpindown', disk: 'sdd', time: '2026-11-28 12:06:14' },
    ] } }) };
  });
  await settle();
  assert.deepEqual(requests, []);
  get('btn-diagnostics').fire('click');
  await settle();
  assert.equal(get('diagnostics').open, true);
  assert.match(get('diagnostics-events').children[0].children[1].children[0].textContent, /sdd 进入休眠/);

  get('diagnostics-clear').fire('click');
  assert.equal(get('diagnostics-confirm').hidden, false);
  assert.equal(requests.length, 1);
  get('diagnostics-delete').fire('click');
  await settle();
  assert.deepEqual(requests.map(([, method]) => method), ['GET', 'DELETE', 'GET']);
  assert.match(get('diagnostics-status').textContent, /已清除日志/);
});

test('a weekday edit turns off an in-flight enable and only a new click activates the latest times', async () => {
  const { get, writes } = editor();
  await settle();

  get('cfg-enabled').checked = true;
  get('cfg-enabled').fire('change');
  assert.equal(writes.length, 1);

  const monday = get('weekly-rows').children[0];
  const endHour = monday.querySelector('.end-hour');
  endHour.value = '09';
  monday.fire('change');
  assert.equal(get('cfg-enabled').checked, false);
  assert.equal(get('cfg-enabled').disabled, true);
  assert.equal(writes.length, 1);

  writes[0].resolve();
  await settle();
  assert.equal(endHour.value, '09');
  assert.equal(writes[1].body.enabled, false);
  assert.equal(writes[1].body.weekly[1].end, '09:00');
  assert.equal(writes[1].body.weekly[2].end, '08:00');
  writes[1].resolve();
  await settle();
  assert.equal(get('cfg-enabled').checked, false);
  assert.equal(get('cfg-enabled').disabled, false);
  assert.equal(get('save-state').textContent, '');

  get('cfg-enabled').checked = true;
  get('cfg-enabled').fire('change');
  assert.equal(writes[2].body.enabled, true);
  assert.equal(writes[2].body.weekly[1].end, '09:00');
  writes[2].resolve();
  await settle();
  assert.equal(get('save-state').textContent, '');
});

test('changing one day’s rule stops the plan until the next explicit enable', async () => {
  const { get, writes } = editor(true);
  await settle();

  const saturday = get('weekly-rows').children[5];
  const mode = saturday.querySelector('.day-mode');
  assert.equal(mode.value, 'allow');
  mode.value = 'prevent';
  saturday.fire('change');
  assert.equal(get('cfg-enabled').checked, false);
  assert.equal(writes[0].body.weekly[6].mode, 'prevent');
  assert.equal(writes[0].body.weekly[5].mode, 'allow');
  assert.equal(writes[0].body.enabled, false);
  writes[0].resolve();
  await settle();

  get('cfg-enabled').checked = true;
  get('cfg-enabled').fire('change');
  assert.equal(writes[1].body.weekly[6].mode, 'prevent');
  assert.equal(writes[1].body.enabled, true);
  writes[1].resolve();
  await settle();
  assert.equal(get('cfg-enabled').checked, true);
});

test('auto-save retries the latest draft without enabling a disabled plan', async () => {
  const { get, writes, runSaveTimer } = editor();
  await settle();

  const monday = get('weekly-rows').children[0];
  const endHour = monday.querySelector('.end-hour');
  endHour.value = '09';
  monday.fire('change');
  runSaveTimer();
  assert.equal(writes.length, 1);

  writes[0].reject();
  await settle();
  assert.equal(endHour.value, '09');
  assert.match(get('save-state').textContent, /保存失败/);
  assert.equal(get('btn-retry-save').classList.contains('hidden'), false);

  get('btn-retry-save').fire('click');
  assert.deepEqual(writes[1].body, writes[0].body);
  assert.equal(writes[1].body.enabled, false);
  writes[1].resolve();
  await settle();
  assert.equal(get('save-state').textContent, '');
});

test('an invalid time edit still disables an active plan and preserves the unsaved edit', async () => {
  const { get, writes, runSaveTimer } = editor(true);
  await settle();

  const monday = get('weekly-rows').children[0];
  const endHour = monday.querySelector('.end-hour');
  endHour.value = '22';
  monday.fire('change');
  assert.deepEqual(writes[0].body, { enabled: false });
  writes[0].reject();
  await settle();
  assert.equal(get('cfg-enabled').disabled, true);
  assert.match(get('save-state').textContent, /停用计划失败/);

  get('btn-retry-save').fire('click');
  assert.deepEqual(writes[1].body, { enabled: false });
  writes[1].resolve();
  await settle();
  assert.equal(endHour.value, '22');
  assert.equal(get('cfg-enabled').checked, false);
  assert.match(get('save-state').textContent, /开始和结束时间不能相同/);

  get('cfg-enabled').checked = true;
  get('cfg-enabled').fire('change');
  assert.equal(get('cfg-enabled').checked, false);
  assert.equal(writes.length, 2);

  endHour.value = '09';
  monday.fire('change');
  runSaveTimer();
  assert.equal(writes[2].body.enabled, false);
  assert.equal(writes[2].body.weekly[1].end, '09:00');
  writes[2].resolve();
  await settle();
  assert.equal(get('save-state').textContent, '');
});

test('a time edit keeps a pending manual disable queued if the first request fails', async () => {
  const { get, writes } = editor(true);
  await settle();

  get('cfg-enabled').checked = false;
  get('cfg-enabled').fire('change');
  assert.equal(writes[0].body.enabled, false);

  const monday = get('weekly-rows').children[0];
  monday.querySelector('.end-hour').value = '22';
  monday.fire('change');
  writes[0].reject();
  await settle();

  assert.deepEqual(writes[1].body, { enabled: false });
  writes[1].resolve();
  await settle();
  assert.equal(get('cfg-enabled').checked, false);
  assert.match(get('save-state').textContent, /开始和结束时间不能相同/);
});
