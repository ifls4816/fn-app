(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const prefix = '/app/fnhdsleep';
  const base = window.location.pathname.startsWith(prefix) ? prefix : '';
  const saveDelay = 650;
  const dayLabels = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];

  const rows = [];
  let draft;
  let editRevision = 0;
  let savedRevision = 0;
  let saving = false;
  let resuming = false;
  let refreshing = false;
  let mustDisable = false;
  let saveTimer;
  let statusRequest = 0;

  async function api(path, method = 'GET', body) {
    const headers = {
      'Content-Type': 'application/json',
      'X-Requested-With': 'XMLHttpRequest',
    };
    if (!base) headers['X-Debug-Admin'] = 'true';
    const response = await fetch(`${base}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: 'same-origin',
      cache: 'no-store',
    });
    let payload;
    try {
      payload = await response.json();
    } catch {
      throw new Error(`接口返回异常（HTTP ${response.status}）`);
    }
    if (!response.ok || payload.ok === false) {
      throw new Error(payload.error?.message || `请求失败（HTTP ${response.status}）`);
    }
    return payload.data;
  }

  const pad = (value) => String(value).padStart(2, '0');
  const minutes = (value) => value === 0 ? '从不' : `${value} 分钟`;

  function banner(text, kind = 'warn') {
    const el = $('banner');
    el.textContent = text || '';
    el.className = text ? `banner ${kind}` : 'banner hidden';
  }

  function renderStatus(status) {
    $('state-pill').className = `pill pill-${status.state.toLowerCase()}`;
    $('state-text').textContent = status.state === 'DAY' && status.manualOverride
      ? '手动开启'
      : status.stateLabel;
    $('current-internal').textContent = status.current ? minutes(status.current.internal) : '无法读取';
    $('current-external').textContent = status.current ? minutes(status.current.external) : '无法读取';
    const next = status.nextAction;
    $('next-action').textContent = next?.phaseLabel || '暂无切换';
    $('next-time').textContent = next?.atText || '';
    $('btn-resume').classList.toggle('hidden', status.state !== 'PAUSED' || draft?.enabled === false);

    const failure = status.lastError || status.currentError;
    if (status.state === 'ERROR') {
      banner(failure?.message || '执行休眠计划时发生错误', 'error');
    } else {
      banner(status.notice);
    }
  }

  function fillSelect(select, count, label) {
    select.setAttribute('aria-label', label);
    for (let number = 0; number < count; number += 1) {
      const option = document.createElement('option');
      option.value = pad(number);
      option.textContent = option.value;
      select.appendChild(option);
    }
  }

  function sameEntry(first, second) {
    return first.mode === second.mode && first.start === second.start && first.end === second.end;
  }

  function hasHours(entry) {
    return entry.mode === 'allow' || entry.mode === 'prevent';
  }

  function buildRows() {
    for (const day of [1, 2, 3, 4, 5, 6, 0]) {
      const row = $('weekly-row').content.firstElementChild.cloneNode(true);
      const mode = row.querySelector('.day-mode');
      mode.setAttribute('aria-label', `${dayLabels[day]}休眠规则`);
      row.querySelector('.day-name').textContent = dayLabels[day];
      const startHour = row.querySelector('.start-hour');
      const startMinute = row.querySelector('.start-minute');
      const endHour = row.querySelector('.end-hour');
      const endMinute = row.querySelector('.end-minute');
      fillSelect(startHour, 24, `${dayLabels[day]}开始小时`);
      fillSelect(startMinute, 60, `${dayLabels[day]}开始分钟`);
      fillSelect(endHour, 24, `${dayLabels[day]}结束小时`);
      fillSelect(endMinute, 60, `${dayLabels[day]}结束分钟`);
      const controls = { row, mode, startHour, startMinute, endHour, endMinute };
      rows[day] = controls;
      row.addEventListener('change', () => {
        const entry = {
          mode: mode.value,
          start: `${startHour.value}:${startMinute.value}`,
          end: `${endHour.value}:${endMinute.value}`,
        };
        if (sameEntry(draft.weekly[day], entry)) return;
        draft.weekly[day] = entry;
        renderRowState(controls, entry);
        scheduleEdited();
      });
      $('weekly-rows').appendChild(row);
    }
  }

  function renderRowState(controls, entry) {
    const { row, startHour, startMinute, endHour, endMinute } = controls;
    const timed = hasHours(entry);
    const invalid = timed && entry.start === entry.end;
    row.classList.toggle('inactive', !timed);
    row.classList.toggle('invalid', invalid);
    for (const input of [startHour, startMinute, endHour, endMinute]) {
      input.disabled = !timed;
      input.setAttribute('aria-invalid', String(invalid));
    }
    row.querySelector('.overnight').textContent = timed && entry.end < entry.start ? '次日' : '';
  }

  function renderDraft(config) {
    if (draft?.enabled === config.enabled &&
        config.weekly.every((entry, day) => sameEntry(entry, draft.weekly[day]))) return;
    draft = {
      enabled: config.enabled,
      weekly: config.weekly.map((entry) => ({ ...entry })),
    };
    renderToggle();
    draft.weekly.forEach((entry, day) => {
      const controls = rows[day];
      controls.mode.value = entry.mode;
      [controls.startHour.value, controls.startMinute.value] = entry.start.split(':');
      [controls.endHour.value, controls.endMinute.value] = entry.end.split(':');
      renderRowState(controls, entry);
    });
  }

  function renderToggle() {
    const toggle = $('cfg-enabled');
    toggle.checked = draft.enabled;
    toggle.disabled = mustDisable;
  }

  function renderRefreshButton() {
    const button = $('btn-refresh-settings');
    button.disabled = saving || resuming || refreshing;
    button.setAttribute('aria-busy', String(refreshing));
  }

  async function loadStatus({ refresh = false } = {}) {
    if (saving || resuming || refreshing) return;
    if (refresh) {
      refreshing = true;
      renderRefreshButton();
    }
    const request = ++statusRequest;
    try {
      const status = refresh
        ? await api('/api/sync', 'POST')
        : await api('/api/status?summary=1');
      if (request !== statusRequest) return;
      if (!draft) {
        buildRows();
        saveState('');
      }
      if (editRevision === savedRevision) renderDraft(status.config);
      renderStatus(status);
    } catch (error) {
      if (request === statusRequest && (refresh || !draft)) {
        const action = refresh ? '刷新飞牛设置' : '读取计划';
        banner(`${action}失败：${error.message}`, 'error');
      }
    } finally {
      if (refresh) {
        refreshing = false;
        renderRefreshButton();
      }
    }
  }

  function saveState(message, { error = false, retry = false } = {}) {
    $('save-state').textContent = message;
    $('save-state').className = error ? 'error' : 'muted';
    $('btn-retry-save').classList.toggle('hidden', !retry);
  }

  function scheduleSave(delay) {
    editRevision += 1;
    clearTimeout(saveTimer);
    saveTimer = null;
    saveState(mustDisable ? '正在停用计划…' : '等待保存…');
    if (delay) {
      saveTimer = setTimeout(() => {
        saveTimer = null;
        saveDraft();
      }, delay);
    } else {
      saveDraft();
    }
  }

  function scheduleEdited() {
    if (draft.enabled) {
      mustDisable = true;
      draft.enabled = false;
      renderToggle();
      $('btn-resume').classList.toggle('hidden', true);
    }
    scheduleSave(mustDisable ? 0 : saveDelay);
  }

  function draftError(enabling = draft.enabled) {
    const invalidDay = draft.weekly.findIndex((entry) => hasHours(entry) && entry.start === entry.end);
    if (invalidDay !== -1) return `${dayLabels[invalidDay]}的开始和结束时间不能相同`;
    return enabling && draft.weekly.every((entry) => entry.mode === 'unmanaged') ? '至少为一天设置休眠规则' : '';
  }

  async function saveDraft() {
    if (saving || editRevision === savedRevision) return;
    const issue = draftError();
    if (issue && !mustDisable) {
      saveState(issue, { error: true });
      return;
    }

    const revision = editRevision;
    const disabling = mustDisable;
    const body = issue ? { enabled: false } : draft;
    statusRequest += 1;
    saving = true;
    renderRefreshButton();
    saveState(disabling ? '正在停用计划…' : '正在保存…');
    try {
      const status = await api('/api/config', 'PUT', body);
      if (!status.config.enabled) {
        mustDisable = false;
        renderToggle();
      }
      if (!issue) savedRevision = revision;
      renderStatus(status);
      if (editRevision === revision) {
        if (issue) {
          saveState(issue, { error: true });
        } else {
          renderDraft(status.config);
          saveState('');
        }
      }
    } catch (error) {
      if (editRevision === revision) {
        const action = disabling ? '停用计划' : '保存';
        saveState(`${action}失败：${error.message}`, { error: true, retry: true });
      }
    } finally {
      saving = false;
      renderRefreshButton();
      if (editRevision !== revision && !saveTimer) saveDraft();
    }
  }

  async function resumePlan() {
    if (!draft?.enabled) return;
    const button = $('btn-resume');
    button.disabled = true;
    resuming = true;
    renderRefreshButton();
    statusRequest += 1;
    try {
      renderStatus(await api('/api/resume', 'POST'));
    } catch (error) {
      banner(`恢复计划失败：${error.message}`, 'error');
    } finally {
      resuming = false;
      renderRefreshButton();
      button.disabled = false;
    }
  }

  $('btn-resume').addEventListener('click', resumePlan);
  $('btn-refresh-settings').addEventListener('click', () => loadStatus({ refresh: true }));
  $('btn-retry-save').addEventListener('click', saveDraft);
  $('cfg-enabled').addEventListener('change', () => {
    const enable = $('cfg-enabled').checked;
    const issue = enable && draftError(true);
    if (mustDisable || issue) {
      renderToggle();
      if (issue) saveState(issue, { error: true });
      return;
    }
    mustDisable = !enable && draft.enabled;
    draft.enabled = enable;
    renderToggle();
    scheduleSave(0);
  });

  window.addEventListener('pageshow', (event) => {
    if (event.persisted) loadStatus();
  });
  loadStatus();
})();
