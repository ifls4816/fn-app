import hashlib
import json
import re
import subprocess
import threading
from functools import lru_cache
from pathlib import Path
from urllib.parse import urlsplit

from store import SIDES, atomic_write

APP = "quick-icons"
IMAGES = Path(__file__).resolve().parent / "ui/images"
SHORTCUT_ICON = re.compile(r"shortcut-[0-9a-f]{64}-[0-9a-f]{12}_(?:64|256)\.png")
CONTROL = {
    "show": 0, "showRoute": 0, "auth": 1, "port": 1, "path": 1, "fullUrl": 1,
    "accessPerm": "readonly", "portPerm": "readonly", "pathPerm": "readonly",
    "fullUrlPerm": "readonly",
}
_publishing = threading.Lock()


class DesktopError(RuntimeError):
    pass


def shortcut_name(ident):
    return APP + ".Shortcut" + ident[:24]


@lru_cache(maxsize=1)
def nas_addresses():
    try:
        result = subprocess.run(
            ["/usr/sbin/ip", "-j", "address", "show"], capture_output=True,
            text=True, timeout=2, check=True,
        )
        return {
            address["local"] for interface in json.loads(result.stdout) if interface["ifname"] != "lo"
            for address in interface.get("addr_info", []) if "local" in address
        }
    except (OSError, subprocess.SubprocessError, ValueError, KeyError):
        return set()


def native_local_url(address):
    if address.startswith("/"):
        return "://${host}" + address
    parts = urlsplit(address)
    if parts.hostname not in nas_addresses():
        return ""
    port = parts.port or (443 if parts.scheme == "https" else 80)
    suffix = parts.path or "/"
    if parts.query:
        suffix += "?" + parts.query
    if parts.fragment:
        suffix += "#" + parts.fragment
    return f"{parts.scheme}://${{host}}:{port}{suffix}"


def desired_shortcuts(favorites):
    shortcuts = []
    for item in sorted(favorites, key=lambda row: row["weight"], reverse=True):
        if item.get("desktop"):
            shortcut = {
                "id": item["id"],
                "title": item.get("alias") or item["name"],
                "icon": item.get("icon"),
                "type": "iframe" if item.get("openMode") == "window" else "url",
            }
            shortcut["url"] = f"://${{host}}/app/{APP}/shortcut/{item['id']}"
            shortcut["fullUrl"] = ""
            if shortcut["type"] == "url":
                lan, proxy = item.get("lanUrl", ""), item.get("proxyUrl", "")
                route = f"/app/{APP}/open-tab/{item['id']}"
                local = native_local_url(lan or (proxy if proxy.startswith("/") else ""))
                shortcut["url"] = local or "://${host}" + route
                shortcut["fullUrl"] = proxy or ("" if lan.startswith("/") else route)
            shortcuts.append(shortcut)
    return shortcuts


def registration(shortcuts):
    content = json.dumps(shortcuts, ensure_ascii=False, sort_keys=True).encode()
    return hashlib.sha256(content).hexdigest() + "\n"


def is_pending(favorites, store):
    try:
        return store.marker.read_text() != registration(desired_shortcuts(favorites))
    except FileNotFoundError:
        return bool(desired_shortcuts(favorites))


def icon_base(item):
    return f"shortcut-{item['id']}-{item['icon']}" if item["icon"] else "quick_icons_dpanel"


def service_entries(shortcuts):
    rows = []
    for item in shortcuts:
        if not re.fullmatch(r"[0-9a-f]{64}", item["id"]) or not re.fullmatch(r"[0-9a-f]{12}|", item["icon"] or ""):
            raise DesktopError("快捷方式标识无效")
        rows.append({
            "entry": shortcut_name(item["id"]), "title": item["title"],
            "icon": "ui/images/" + icon_base(item) + "_{0}.png",
            "kind": item["type"], "url": item["url"], "full_url": item["fullUrl"],
            "control": json.dumps(CONTROL | {"fullUrl": int(item["type"] == "url")}),
        })
    return rows


def install_icons(shortcuts, store):
    """Copies custom icons into the app folder the app center serves from; returns the names in use."""
    files = set()
    for item in shortcuts:
        if not item["icon"]:
            continue
        for side in SIDES:
            image = IMAGES / f"{icon_base(item)}_{side}.png"
            files.add(image.name)
            if not image.exists():
                atomic_write(image, store.icon_path(item["id"], item["icon"], side).read_bytes(), 0o644)
    return files


def restore_icons(store):
    """An upgrade replaces the app folder; put back the images that registered entries point at."""
    shortcuts = desired_shortcuts(store.load())
    service_entries(shortcuts)
    install_icons(shortcuts, store)


def sync_registry(rows):
    data = json.dumps(rows).replace("'", "''")
    sql = f"""
SET standard_conforming_strings = on;
WITH owner AS (
    SELECT app.id FROM app
    JOIN app_service AS main ON main.app_id = app.id AND main.service_name = '{APP}.Application'
    WHERE app.app_name = '{APP}'
    FOR UPDATE OF app
), desired AS (
    SELECT * FROM json_to_recordset('{data}')
        AS entry(entry text, title text, icon text, kind text, url text, full_url text, control text)
), current_icons AS (
    SELECT service.id, service.service_name FROM app_service AS service
    JOIN owner ON owner.id = service.app_id
    WHERE service.service_name ~ '^{APP}[.]Shortcut[0-9a-f]{{24}}$'
), updated AS (
    UPDATE app_service AS service SET title = desired.title, icon = desired.icon,
        type = desired.kind, url = desired.url, default_url = desired.url,
        full_url = desired.full_url, control = desired.control, updated_at = now()
    FROM current_icons JOIN desired ON desired.entry = current_icons.service_name
    WHERE service.id = current_icons.id
    RETURNING service.id
), added AS (
    INSERT INTO app_service (app_id, service_name, title, icon, type, url, default_url,
        full_url, is_admin, control, no_display, created_at, updated_at, feature)
    SELECT owner.id, desired.entry, desired.title, desired.icon, desired.kind, desired.url, desired.url,
        desired.full_url, true, desired.control, false, now(), now(), '{{}}'
    FROM owner CROSS JOIN desired
    WHERE NOT EXISTS (SELECT 1 FROM current_icons WHERE service_name = desired.entry)
    RETURNING id
), removed AS (
    DELETE FROM app_service AS service USING current_icons
    WHERE service.id = current_icons.id
      AND NOT EXISTS (SELECT 1 FROM desired WHERE entry = current_icons.service_name)
    RETURNING service.id
)
SELECT (SELECT count(*) FROM owner), (SELECT count(*) FROM updated) + (SELECT count(*) FROM added),
       (SELECT count(*) FROM removed);
"""
    try:
        result = subprocess.run(
            ["/usr/sbin/runuser", "-u", "postgres", "--", "/usr/bin/psql", "-XqAt",
             "-v", "ON_ERROR_STOP=1", "-d", "appcenter"],
            input=sql, capture_output=True, text=True, encoding="utf-8", timeout=10, check=True,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        raise DesktopError("写入飞牛应用中心的桌面登记失败") from exc
    try:
        owner, current, removed = map(int, result.stdout.strip().split("|"))
    except ValueError as exc:
        raise DesktopError("飞牛应用中心返回了无法识别的桌面登记结果") from exc
    if owner != 1 or current != len(rows):
        raise DesktopError("无法将桌面入口登记到快捷图标")
    return bool(removed)


def publish(store):
    """Registers the desktop entries; returns the favorites snapshot that was published."""
    with _publishing:
        # Copy icons under the store lock so an edit cannot prune them mid-copy.
        with store.lock:
            favorites = store.load()
            shortcuts = desired_shortcuts(favorites)
            stamp = registration(shortcuts)
            rows = service_entries(shortcuts)
            try:
                files = install_icons(shortcuts, store)
            except OSError as exc:
                raise DesktopError("复制桌面图标文件失败") from exc

        # An explicit sync also repairs registrations lost outside of Quick Icons.
        removed = sync_registry(rows)
        pending_removal = store.marker.is_file() and store.marker.read_text() != stamp
        if rows or removed or pending_removal:
            try:
                subprocess.run(
                    ["/usr/bin/systemctl", "restart", "trim_app_center.service"],
                    capture_output=True, timeout=25, check=True,
                )
            except (OSError, subprocess.SubprocessError) as exc:
                raise DesktopError("桌面入口已登记，但飞牛应用中心重启失败，请重新同步") from exc
        for image in IMAGES.iterdir():
            if image.name not in files and SHORTCUT_ICON.fullmatch(image.name):
                image.unlink(missing_ok=True)
        atomic_write(store.marker, stamp.encode())
        return favorites
