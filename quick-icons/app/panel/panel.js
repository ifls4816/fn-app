"use strict";

const PREFIX = "/app/quick-icons/api";
const states = {
  running: "运行中", created: "已创建", exited: "已停止", restarting: "重启中", partial: "部分运行",
  paused: "已暂停", removing: "正在移除", dead: "异常", missing: "没有容器", unknown: "未知",
};
const list = document.querySelector("#favorites");
const shortcutArea = document.querySelector("#shortcut-area");
const unavailable = document.querySelector("#unavailable");
const unavailableItems = document.querySelector("#unavailable-items");
const template = document.querySelector("#favorite-row");
const editor = document.querySelector("#editor");
const picker = document.querySelector("#project");
const kindPicker = document.querySelector("#kind");
const customName = document.querySelector("#custom-name");
const openMode = document.querySelector("#open-mode");
const lan = document.querySelector("#lan-url");
const proxy = document.querySelector("#proxy-url");
const weight = document.querySelector("#weight");
const alias = document.querySelector("#alias");
const desktop = document.querySelector("#desktop");
const iconFile = document.querySelector("#icon-file");
const iconPreview = document.querySelector("#icon-preview");
const iconPlaceholder = document.querySelector("#icon-placeholder");
const clearIcon = document.querySelector("#clear-icon");
const syncButton = document.querySelector("#sync-desktop");
const message = document.querySelector("#message");
const editorError = document.querySelector("#editor-error");
const addButton = document.querySelector("#add");
const saveButton = document.querySelector("#save");
const cancelButton = document.querySelector("#cancel");

let items = [];
let activeEditor = null;
let busy = false;
let loaded = false;
let syncingDesktop = false;
let iconChange;
let readingIcon = false;
let iconSelection = 0;
let desktopConnection;
let messageTimer;

const entry = addressKind(window.location.hostname);
const entryLabel = entry === "lanUrl" ? "局域网地址" : "反代地址";
document.querySelector("#entry-kind").textContent = entry === "lanUrl" ? "局域网入口" : "反代入口";

async function request(path, options = {}) {
  const {method = "GET", body} = options;
  const headers = method === "GET" ? {} : {"X-Docker-Quick-Control": "1"};
  if (body) headers["Content-Type"] = "application/json";
  const response = await fetch(PREFIX + path, {method, headers, body: body ? JSON.stringify(body) : undefined});
  if (!response.headers.get("content-type")?.includes("application/json")) {
    throw new Error("请重新打开飞牛桌面并确认管理员会话有效");
  }
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "操作失败");
  return data.items.map(item => {
    // Edits answer without live Docker state; keep what the last listing showed.
    if (item.kind !== "docker" || item.state !== undefined) return item;
    const previous = items.find(current => current.id === item.id);
    return {...item, state: previous?.state || "unknown", running: previous?.running, total: previous?.total};
  });
}

function show(element, value, failed = false) {
  element.hidden = !value;
  element.textContent = value;
  element.classList.toggle("error", failed);
  if (element === message) {
    clearTimeout(messageTimer);
    if (value) messageTimer = setTimeout(() => show(message, ""), failed ? 7000 : 4500);
  }
}

function setBusy(value) {
  busy = value;
  addButton.disabled = value;
  saveButton.disabled = value || readingIcon;
  cancelButton.disabled = value;
  for (const button of shortcutArea.querySelectorAll("button[data-action]")) {
    button.disabled = value || button.dataset.unavailable === "true";
  }
}

function closeMenus(except = null) {
  for (const menu of shortcutArea.querySelectorAll(".item-menu[open]")) {
    if (menu !== except) menu.open = false;
  }
}

async function openWindow(item, title) {
  if (window.parent === window) {
    show(message, "请从飞牛桌面打开快捷图标，再使用窗口模式。", true);
    return;
  }
  try {
    desktopConnection ??= import("/app/quick-icons/trim-web-app-0.7.0.js").then(async ({TrimApp}) => {
      const app = new TrimApp();
      await app.ready();
      if (!app.isWeb || app.isStandaloneWeb) throw new Error("桌面连接不可用");
      return app;
    }).catch(error => {
      desktopConnection = undefined;
      throw error;
    });
    const trimApp = await desktopConnection;
    const appName = item.desktopEntry || "quick-icons.Window" + item.id.slice(0, 24);
    const route = item.desktopEntry ? "shortcut" : "launch";
    // The host uses the registered entry first and this descriptor while its registry loads.
    await trimApp.openCustomApp(appName, {
      app: {
        appName,
        name: title,
        icon: item.iconUrl || "/app-center-static/serviceicon/quick-icons/ui/images/quick_icons_dpanel_{0}.png?size=256",
        type: "third-party",
        iframe: true,
        url: new URL("/app/quick-icons/" + route + "/" + item.id, location.origin).href,
      },
    });
  } catch {
    show(message, "无法连接飞牛窗口服务。请刷新飞牛桌面，再打开快捷图标重试。", true);
  }
}

function render() {
  document.querySelector("#empty").hidden = !loaded || items.length !== 0;
  const visibleRows = [];
  const unavailableRows = [];
  for (const item of items) {
    const row = template.content.firstElementChild.cloneNode(true);
    const custom = item.kind === "link";
    row.dataset.kind = item.kind;
    const labelName = item.alias || item.name;
    row.querySelector("strong").textContent = labelName;
    const initial = row.querySelector(".container-icon span");
    initial.textContent = Array.from(labelName.trim())[0]?.toUpperCase() || "◇";
    const icon = row.querySelector(".container-icon img");
    if (item.iconUrl) {
      icon.src = item.iconUrl;
      icon.hidden = false;
      initial.hidden = true;
    }
    const state = row.querySelector(".state");
    let stateText = custom ? "快捷方式" : states[item.state] || item.state;
    if (!custom && item.total) stateText += " " + item.running + "/" + item.total;
    state.textContent = stateText;
    state.dataset.state = item.state;
    if (!custom) state.title = "Compose 项目 " + item.project;
    const address = selectedAddress(item, entry);
    const addressLabel = row.querySelector(".address");
    addressLabel.textContent = address || "未配置" + entryLabel;
    if (address) addressLabel.title = address;

    // A partly running project offers to start the rest; stopping it is in the menu.
    const startable = ["created", "exited", "partial"].includes(item.state);
    const stoppable = ["running", "restarting"].includes(item.state);
    const power = row.querySelector(".power");
    power.hidden = custom;
    const operation = stoppable ? "stop" : "start";
    const label = stoppable ? "停止" : "启动";
    power.textContent = label;
    power.setAttribute("aria-label", label + " " + labelName);
    power.dataset.action = operation;
    power.dataset.unavailable = String(!startable && !stoppable);
    power.classList.toggle("start", startable);
    power.addEventListener("click", () => switchPower(item, operation));

    // Some services may be optional, so one running container is enough to open the address.
    const canOpen = Boolean(address) && (custom || ["running", "partial"].includes(item.state));
    const inWindow = item.openMode === "window";
    const link = row.querySelector(".open");
    link.hidden = !canOpen || inWindow;
    if (canOpen && !inWindow) {
      link.href = address;
      link.setAttribute("aria-label", "打开 " + labelName + " 的地址");
    }
    const windowButton = row.querySelector(".open-window");
    windowButton.hidden = !canOpen || !inWindow;
    windowButton.setAttribute("aria-label", "在窗口打开 " + labelName);
    windowButton.addEventListener("click", () => openWindow(item, labelName));
    row.querySelector(".open-disabled").hidden = canOpen;
    const menu = row.querySelector(".item-menu");
    const summary = menu.querySelector("summary");
    summary.setAttribute("aria-label", labelName + " 的更多操作");
    summary.addEventListener("click", event => {
      if (busy) {
        event.preventDefault();
        return;
      }
      closeMenus(menu);
    });
    const stopAll = menu.querySelector(".stop-all");
    stopAll.hidden = item.state !== "partial";
    stopAll.dataset.action = "stop-all";
    stopAll.setAttribute("aria-label", "停止 " + labelName + " 的全部容器");
    stopAll.addEventListener("click", () => {
      menu.open = false;
      summary.focus();
      switchPower(item, "stop");
    });
    const edit = menu.querySelector(".edit");
    edit.dataset.action = "edit";
    edit.setAttribute("aria-label", "编辑 " + labelName + " 的设置");
    edit.addEventListener("click", () => {
      menu.open = false;
      summary.focus();
      showEditor(item);
    });
    const remove = menu.querySelector(".remove");
    remove.dataset.action = "remove";
    remove.setAttribute("aria-label", "删除 " + labelName + " 的快捷方式");
    remove.addEventListener("click", () => {
      menu.open = false;
      summary.focus();
      if (!window.confirm("删除「" + labelName + "」快捷方式？")) return;
      run(async () => {
        items = await request("/favorites/" + item.id, {method: "DELETE"});
        render();
        show(message, "已删除「" + labelName + "」快捷方式");
      });
    });
    (entry === "proxyUrl" && !address ? unavailableRows : visibleRows).push(row);
  }
  list.replaceChildren(...visibleRows);
  list.hidden = visibleRows.length === 0;
  unavailableItems.replaceChildren(...unavailableRows);
  unavailable.hidden = unavailableRows.length === 0;
  if (!unavailableRows.length) unavailable.open = false;
  document.querySelector("#unavailable-count").textContent = unavailableRows.length + " 项";
  setBusy(busy);
}

function switchPower(item, operation) {
  run(async () => {
    try {
      items = await request("/favorites/" + item.id + "/" + operation, {method: "POST"});
    } catch (error) {
      items = await request("/favorites").catch(() => items);
      render();
      throw error;
    }
    render();
  });
}

async function run(operation, feedback = message) {
  if (busy) return;
  setBusy(true);
  show(feedback, "");
  try {
    await operation();
  } catch (error) {
    show(feedback, error.message, true);
  } finally {
    setBusy(false);
  }
}

function editorKindChanged() {
  const custom = kindPicker.value === "link";
  document.querySelector("#container-field").hidden = custom;
  document.querySelector("#name-field").hidden = !custom;
  document.querySelector("#alias-field").hidden = custom;
}

kindPicker.addEventListener("change", editorKindChanged);

// Lists the projects not taken by other shortcuts, so an edit can also switch kind or project.
function showEditor(item = null) {
  run(async () => {
    let options = [];
    let unavailable = false;
    try {
      options = await request("/projects");
    } catch {
      unavailable = true;
    }
    if (item?.kind === "docker" && item.project && !options.some(option => option.project === item.project)) {
      options.unshift({project: item.project, total: item.total});
    }
    picker.replaceChildren(...options.map(option => new Option(
      option.total === undefined ? option.project : option.project + "（" + option.total + " 个容器）",
      option.project,
    )));
    kindPicker.querySelector('[value="docker"]').disabled = !options.length;
    openEditor(item);
    if (unavailable) {
      show(editorError, "Docker Compose 项目列表暂不可用，可以继续" + (item ? "编辑其他设置" : "添加自定义快捷方式"));
    }
  });
}

function openEditor(item = null) {
  activeEditor = item;
  document.querySelector("#editor-title").textContent = item ? "编辑 " + (item.alias || item.name) : "添加快捷方式";
  kindPicker.value = item ? item.kind : picker.options.length ? "docker" : "link";
  if (item?.kind === "docker" && item.project) picker.value = item.project;
  editorKindChanged();
  saveButton.textContent = item ? "保存" : "添加";
  show(editorError, "");
  lan.value = item?.lanUrl || "";
  proxy.value = item?.proxyUrl || "";
  weight.value = item?.weight ?? 0;
  alias.value = item?.alias || "";
  // Switching a project to a custom shortcut starts from the name the card showed.
  customName.value = item ? (item.kind === "link" ? item.name : item.alias || item.name) : "";
  openMode.value = item?.openMode || "tab";
  desktop.checked = item?.desktop === true;
  iconFile.value = "";
  iconChange = undefined;
  iconSelection++;
  readingIcon = false;
  showIcon(item?.iconUrl);
  editor.showModal();
}

function showIcon(url) {
  if (url) iconPreview.src = url;
  else iconPreview.removeAttribute("src");
  iconPreview.hidden = !url;
  iconPlaceholder.hidden = Boolean(url);
  clearIcon.hidden = !url;
}

async function readIcon(file) {
  if (!["image/png", "image/jpeg", "image/webp"].includes(file.type) || file.size > 8 * 1024 * 1024) {
    throw new Error("请选择不超过 8 MB 的 PNG、JPEG 或 WebP 图片");
  }
  const objectUrl = URL.createObjectURL(file);
  const image = new Image();
  try {
    image.src = objectUrl;
    await image.decode();
    const result = {};
    for (const side of [64, 256]) {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = side;
      const scale = side / Math.max(image.naturalWidth, image.naturalHeight);
      const iw = Math.round(image.naturalWidth * scale);
      const ih = Math.round(image.naturalHeight * scale);
      canvas.getContext("2d").drawImage(image, (side - iw) / 2, (side - ih) / 2, iw, ih);
      result[side] = canvas.toDataURL("image/png").split(",")[1];
    }
    return result;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

iconFile.addEventListener("change", async () => {
  const file = iconFile.files[0];
  if (!file) return;
  const selection = ++iconSelection;
  readingIcon = true;
  setBusy(busy);
  show(editorError, "");
  try {
    const icons = await readIcon(file);
    if (selection !== iconSelection) return;
    iconChange = icons;
    showIcon("data:image/png;base64," + icons[64]);
  } catch (error) {
    if (selection === iconSelection) {
      iconFile.value = "";
      show(editorError, error.message || "无法读取图片", true);
    }
  } finally {
    if (selection === iconSelection) {
      readingIcon = false;
      setBusy(busy);
    }
  }
});

clearIcon.addEventListener("click", () => {
  iconSelection++;
  readingIcon = false;
  iconChange = null;
  iconFile.value = "";
  showIcon();
  setBusy(busy);
});

document.addEventListener("pointerdown", event => {
  if (!event.target.closest(".item-menu")) closeMenus();
});
document.addEventListener("keydown", event => {
  if (event.key === "Escape" && !editor.open) {
    const menu = shortcutArea.querySelector(".item-menu[open]");
    if (menu) {
      closeMenus();
      menu.querySelector("summary").focus();
    }
  }
});

addButton.addEventListener("click", () => showEditor());

syncButton.addEventListener("click", async () => {
  if (syncingDesktop) return;
  syncingDesktop = true;
  syncButton.disabled = true;
  show(message, "正在同步桌面图标…");
  const previous = items;
  try {
    const updated = await request("/desktop", {method: "POST"});
    if (items === previous && loaded) {
      items = updated;
      render();
    }
    show(message, "已同步图标，刷新飞牛桌面后查看。");
  } catch (error) {
    show(message, `桌面图标同步失败：${error.message}`, true);
  } finally {
    syncingDesktop = false;
    syncButton.disabled = false;
  }
});

function supportedAddress(input) {
  const value = input.value.trim();
  if (!value || isNasPath(value)) return true;
  if (/[\\\s\u0000-\u001f]/.test(value) || !/^https?:\/\//i.test(value)) return false;
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password;
  } catch {
    return false;
  }
}

function save() {
  if (readingIcon) return;
  const invalid = [lan, proxy].find(input => !supportedAddress(input));
  if (invalid) {
    show(editorError, "请输入 HTTP、HTTPS 地址或以 / 开头的飞牛站内路径", true);
    invalid.focus();
    return;
  }
  if (!Number.isSafeInteger(weight.valueAsNumber)) {
    show(editorError, "排序权重必须是有效的整数", true);
    weight.focus();
    return;
  }
  const custom = kindPicker.value === "link";
  if (!custom && !picker.value) {
    show(editorError, "请选择 Docker Compose 项目", true);
    picker.focus();
    return;
  }
  if (custom && !customName.value.trim()) {
    show(editorError, "请输入自定义名称", true);
    customName.focus();
    return;
  }
  if (custom && !lan.value.trim() && !proxy.value.trim()) {
    show(editorError, "请至少填写一个访问地址", true);
    lan.focus();
    return;
  }
  const saved = activeEditor;
  const body = {
    lanUrl: lan.value.trim(), proxyUrl: proxy.value.trim(), weight: weight.valueAsNumber,
    alias: custom ? "" : alias.value.trim(), desktop: desktop.checked, openMode: openMode.value,
  };
  if (custom) body.name = customName.value.trim();
  else body.project = picker.value;
  if (iconChange !== undefined) body.icons = iconChange;
  body.kind = kindPicker.value;
  run(async () => {
    items = await request(saved ? "/favorites/" + saved.id : "/favorites", {method: saved ? "PUT" : "POST", body});
    editor.close();
    loaded = true;
    render();
    show(message, saved ? "已保存 " + (body.name || body.alias || body.project) : "已添加快捷方式");
  }, editorError);
}

saveButton.addEventListener("click", save);
cancelButton.addEventListener("click", () => editor.close());
editor.addEventListener("cancel", event => {
  if (busy) event.preventDefault();
});
for (const input of [customName, alias, lan, proxy, weight]) {
  input.addEventListener("keydown", event => {
    if (event.key === "Enter") {
      event.preventDefault();
      save();
    }
  });
}
run(async () => {
  items = await request("/favorites");
  loaded = true;
  render();
});
