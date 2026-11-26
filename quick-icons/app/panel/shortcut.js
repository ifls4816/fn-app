"use strict";

async function openShortcut() {
  const segments = location.pathname.split("/");
  const ident = segments.pop();
  const route = segments.pop() === "launch" ? "launch" : "shortcuts";
  const response = await fetch("/app/quick-icons/api/" + route + "/" + ident);
  if (!response.headers.get("content-type")?.includes("application/json")) {
    throw new Error("请先登录飞牛管理员账号");
  }
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "无法打开快捷方式");
  const kind = addressKind(location.hostname);
  const address = selectedAddress(data, kind);
  if (!address) throw new Error(kind === "lanUrl" ? "未配置局域网地址" : "未配置反代地址");
  const url = new URL(address, location.href);
  if (window.parent !== window && location.protocol === "https:" && url.protocol === "http:") {
    const link = document.querySelector("#shortcut-external");
    link.href = url.href;
    link.hidden = false;
    throw new Error("HTTPS 页面无法内嵌 HTTP 地址");
  }
  location.replace(url.href);
}

openShortcut().catch(error => {
  document.querySelector("#message").textContent = error.message;
});
