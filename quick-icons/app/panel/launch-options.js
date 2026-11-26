"use strict";

function addressKind(hostname) {
  return hostname.startsWith("[") || /^\d+(?:\.\d+){3}$/.test(hostname) ? "lanUrl" : "proxyUrl";
}

function isNasPath(value) {
  return value.startsWith("/") && !value.startsWith("//") && !/[\\\s\u0000-\u001f]/.test(value);
}

function selectedAddress(item, kind) {
  const other = kind === "lanUrl" ? item.proxyUrl : item.lanUrl;
  return item[kind] || (other && (kind === "lanUrl" || isNasPath(other)) ? other : "");
}
