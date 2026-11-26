import base64
import binascii
import hashlib
import http.client
import json
import os
import re
import secrets
import socket
import socketserver
import subprocess
import struct
import sys
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler
from pathlib import Path
from urllib.parse import quote, urlencode, urlsplit

import desktop
from store import Store, icon_revision

PREFIX = "/app/quick-icons"
PANEL = Path(__file__).resolve().parent / "panel"
DOCKER_SOCKET = "/var/run/docker.sock"
ACTIONS = {
    "start": "/start",
    "stop": "/stop?t=4",
}
STARTABLE = ("created", "exited")
STOPPABLE = ("running", "restarting")
# Labels Docker Compose puts on every container it creates.
COMPOSE_PROJECT = "com.docker.compose.project"
COMPOSE_SERVICE = "com.docker.compose.service"
COMPOSE_DEPENDS_ON = "com.docker.compose.depends_on"
COMPOSE_ONEOFF = "com.docker.compose.oneoff"
# The file name carries the library version, so browsers may keep it for good.
VERSIONED = {"trim-web-app-0.7.0.js"}
ASSETS = {
    PREFIX: ("index.html", "text/html"),
    PREFIX + "/": ("index.html", "text/html"),
    PREFIX + "/panel.js": ("panel.js", "text/javascript"),
    PREFIX + "/panel.css": ("panel.css", "text/css"),
    PREFIX + "/shortcut.js": ("shortcut.js", "text/javascript"),
    PREFIX + "/launch-options.js": ("launch-options.js", "text/javascript"),
    PREFIX + "/trim-web-app-0.7.0.js": ("trim-web-app-0.7.0.js", "text/javascript"),
}


class RequestError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


class DockerError(Exception):
    pass


class DockerConnection(http.client.HTTPConnection):
    """Talks to the Docker Engine over its unix socket, so no docker CLI process is started."""

    def __init__(self):
        super().__init__("docker", timeout=12)

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect(DOCKER_SOCKET)


def docker(method, path, ok=(200,)):
    connection = DockerConnection()
    try:
        connection.request(method, path)
        response = connection.getresponse()
        body = response.read()
    finally:
        connection.close()
    if response.status not in ok:
        raise DockerError(f"{method} {urlsplit(path).path} returned {response.status}")
    return json.loads(body) if body else None


def list_containers(project=None):
    query = {"all": "1"}
    if project:
        query["filters"] = json.dumps({"label": [f"{COMPOSE_PROJECT}={project}"]})
    containers = {}
    for record in docker("GET", "/containers/json?" + urlencode(query)):
        names = [name.lstrip("/") for name in record.get("Names") or []]
        # Legacy links add "other/alias" names; the one without a slash is the container's own.
        name = next((name for name in names if "/" not in name), names[0] if names else record["Id"][:12])
        labels = record.get("Labels") or {}
        # `docker compose run` leaves one-off containers that are not part of the project's services.
        oneoff = labels.get(COMPOSE_ONEOFF, "").lower() == "true"
        containers[record["Id"]] = {
            "id": record["Id"], "name": name, "state": record["State"],
            "project": "" if oneoff else labels.get(COMPOSE_PROJECT, ""),
            "service": labels.get(COMPOSE_SERVICE, ""),
            # "db:service_started:false,cache:service_healthy:true" -> ["db", "cache"]
            "dependsOn": [part.split(":", 1)[0] for part in labels.get(COMPOSE_DEPENDS_ON, "").split(",") if part],
        }
    return containers


def compose_projects(live):
    projects = {}
    for container in live.values():
        if container["project"]:
            projects.setdefault(container["project"], []).append(container)
    return projects


def project_members(project):
    return compose_projects(list_containers(project)).get(project, []) if project else []


def project_summary(members):
    states = [member["state"] for member in members]
    running = states.count("running")
    if not states:
        state = "missing"
    elif running == len(states):
        state = "running"
    elif "restarting" in states:
        state = "restarting"
    elif running:
        state = "partial"
    elif all(item in STARTABLE for item in states):
        state = "exited"
    else:
        state = next(item for item in states if item not in STARTABLE)
    return {"state": state, "running": running, "total": len(states)}


def dependency_levels(members):
    """Groups a project's containers so each group depends only on earlier groups.

    The Engine API knows nothing about depends_on; Compose records it in a label on each container.
    """
    services = {}
    for member in members:
        services.setdefault(member["service"], []).append(member)
    depth = {}

    def level(service, trail=()):
        if service in trail:  # Compose rejects cycles; this only keeps a bad label from looping.
            return 0
        if service not in depth:
            needs = [name for name in services[service][0]["dependsOn"] if name in services]
            depth[service] = 1 + max((level(name, trail + (service,)) for name in needs), default=-1)
        return depth[service]

    groups = {}
    for service in sorted(services):
        groups.setdefault(level(service), []).extend(services[service])
    return [groups[key] for key in sorted(groups)]


def power_project(project, operation):
    members = project_members(project)
    if not members:
        raise RequestError(404, "此 Compose 项目没有容器，请先在 Docker 应用中启动项目")
    wanted = STARTABLE if operation == "start" else STOPPABLE
    if not any(member["state"] in wanted for member in members):
        raise RequestError(409, "项目当前无法" + ("启动" if operation == "start" else "停止"))
    levels = dependency_levels(members)
    if operation == "stop":
        # Dependents stop first, like `docker compose stop`.
        levels.reverse()
    for group in levels:
        targets = [member["id"] for member in group if member["state"] in wanted]
        if not targets:
            continue
        # Containers in one group do not depend on each other, so they are handled side by side.
        # 304 means a container already reached that state.
        with ThreadPoolExecutor(len(targets)) as pool:
            list(pool.map(
                lambda ident: docker("POST", f"/containers/{ident}{ACTIONS[operation]}", ok=(204, 304)),
                targets,
            ))


def upgrade_containers(store):
    """0.5.x kept single containers by id, which a recreated container no longer has.

    Ties each one to its Compose project instead; containers outside Compose keep their
    addresses as custom shortcuts, since only projects can be started and stopped now.
    """
    if all(item.get("kind") == "link" or "project" in item for item in store.load()):
        return
    try:
        live = list_containers()
    except (OSError, http.client.HTTPException, DockerError):
        # Try again on the next request; until then such entries show as having no containers.
        return
    by_name = {container["name"]: container for container in live.values()}
    with store.lock:
        favorites = store.load()
        legacy = [item for item in favorites if item.get("kind") != "link" and "project" not in item]
        for item in legacy:
            # Compose gives a recreated container the old name, so the name finds it after an update.
            container = live.get(item["id"]) or by_name.get(item.get("name"))
            if container and container["project"]:
                item.update(kind="docker", project=container["project"], name=container["project"])
            else:
                item.update(kind="link", name=item.get("alias") or item["name"], alias="")
        if legacy:
            store.save(favorites)


def load_static():
    """Reads the panel files once; their ETags let browsers revalidate instead of downloading again."""
    static = {}
    for name in {asset[0] for asset in ASSETS.values()} | {"shortcut.html"}:
        body = (PANEL / name).read_bytes()
        static[name] = (body, '"' + hashlib.sha256(body).hexdigest()[:16] + '"')
    return static


STATIC = load_static()


def find(favorites, ident):
    return next((item for item in favorites if item["id"] == ident), None)


def icon_images(value):
    if not isinstance(value, dict) or set(value) != {"64", "256"}:
        raise RequestError(400, "请选择有效的图标图片")
    try:
        for side, encoded in value.items():
            if not isinstance(encoded, str):
                raise ValueError("Invalid icon")
            data = base64.b64decode(encoded, validate=True)
            if (
                not 45 <= len(data) <= (24000 if side == "64" else 300000)
                or not data.startswith(b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR")
                or struct.unpack(">II", data[16:24]) != (int(side), int(side))
                or not data.endswith(b"\x00\x00\x00\x00IEND\xaeB`\x82")
            ):
                raise ValueError("Invalid PNG")
    except (ValueError, binascii.Error) as exc:
        raise RequestError(400, "图标格式或尺寸有误") from exc
    return value


def safe_url(value):
    if not isinstance(value, str) or len(value) > 2048:
        raise RequestError(400, "地址格式有误")
    value = value.strip()
    if not value:
        return ""
    if "\\" in value or any(char.isspace() or ord(char) < 32 for char in value):
        raise RequestError(400, "地址不能包含空白或反斜杠")
    if value.startswith("/") and not value.startswith("//"):
        return value
    try:
        parsed = urlsplit(value)
        port = parsed.port
    except ValueError as exc:
        raise RequestError(400, "地址格式有误") from exc
    if (
        parsed.scheme not in ("http", "https")
        or not parsed.hostname
        or parsed.username is not None
        or port == 0
    ):
        raise RequestError(400, "请输入 HTTP、HTTPS 地址或以 / 开头的飞牛站内路径")
    return value


def tab_destination(entry, host):
    try:
        hostname = urlsplit("//" + host).hostname or ""
    except ValueError:
        hostname = ""
    lan = ":" in hostname or re.fullmatch(r"\d+(?:\.\d+){3}", hostname)
    current, other = ("lanUrl", "proxyUrl") if lan else ("proxyUrl", "lanUrl")
    fallback = entry.get(other, "")
    return safe_url(entry.get(current, "") or (fallback if lan or fallback.startswith("/") else ""))


def check_shortcut_container(entry):
    if entry.get("kind") != "link":
        if not any(member["state"] == "running" for member in project_members(entry.get("project", ""))):
            raise RequestError(409, "项目未运行，请先在快捷图标中启动")


def settings(data, previous=None, *, custom=False):
    """Validates editor input; returns the stored fields and any newly uploaded icon pair."""
    previous = previous or {}
    weight = data.get("weight")
    if type(weight) is not int or not -(2**53 - 1) <= weight <= 2**53 - 1:
        raise RequestError(400, "排序权重必须是有效的整数")
    alias = data.get("alias", previous.get("alias", ""))
    desktop = data.get("desktop", previous.get("desktop", False))
    mode = data.get("openMode", previous.get("openMode", "tab"))
    if not isinstance(alias, str) or len(alias.strip()) > 64 or any(ord(char) < 32 for char in alias):
        raise RequestError(400, "显示别名最多 64 个字符")
    if type(desktop) is not bool:
        raise RequestError(400, "桌面快捷方式设置有误")
    if mode not in ("window", "tab"):
        raise RequestError(400, "请选择打开方式")
    lan_url = safe_url(data.get("lanUrl", ""))
    proxy_url = safe_url(data.get("proxyUrl", ""))
    name = data.get("name", previous.get("name", ""))
    if custom:
        if not isinstance(name, str) or not 1 <= len(name.strip()) <= 64 or any(ord(char) < 32 for char in name):
            raise RequestError(400, "请输入不超过 64 个字符的自定义名称")
        if not (lan_url or proxy_url):
            raise RequestError(400, "请至少填写一个访问地址")
    icon, upload = previous.get("icon"), None
    if "icons" in data:
        upload = icon_images(data["icons"]) if data["icons"] is not None else None
        icon = upload and icon_revision(upload)
    return {
        "lanUrl": lan_url,
        "proxyUrl": proxy_url,
        "weight": weight,
        "alias": "" if custom else alias.strip(),
        "openMode": mode,
        "desktop": desktop,
        "icon": icon,
        **({"name": name.strip()} if custom else {}),
    }, upload


def shortcut_fields(data, favorites, entry=None):
    """Validates an added or edited shortcut.

    Returns its stored fields, any newly uploaded icon pair, and the containers read from Docker (or None).
    """
    previous = entry or {}
    kind = data.get("kind", previous.get("kind", "docker"))
    if kind == "link":
        options, upload = settings(data, previous, custom=True)
        return {"kind": "link", **options}, upload, None
    if kind != "docker":
        raise RequestError(400, "请选择有效的快捷方式类型")
    project = data.get("project", previous.get("project"))
    if not isinstance(project, str) or not 1 <= len(project) <= 128:
        raise RequestError(400, "请选择 Docker Compose 项目")
    options, upload = settings(data, previous)
    live = None
    # Only a newly chosen project must exist: a project that is down stays editable.
    if project != previous.get("project"):
        if any(item.get("kind") != "link" and item.get("project") == project for item in favorites):
            raise RequestError(409, "此 Compose 项目已添加")
        live = list_containers()
        if project not in compose_projects(live):
            raise RequestError(404, "找不到所选 Compose 项目")
    return {"kind": "docker", "project": project, "name": project, **options}, upload, live


class Handler(BaseHTTPRequestHandler):
    timeout = 15

    def log_message(self, _format, *args):
        pass

    def respond(self, status, content_type, body, cache="no-store", etag=None):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", cache)
        if etag:
            self.send_header("ETag", etag)
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header(
            "Content-Security-Policy",
            "default-src 'self'; img-src 'self' blob: data:; "
            "frame-ancestors 'self'; form-action 'none'; "
            "object-src 'none'; base-uri 'none'",
        )
        self.end_headers()
        self.wfile.write(body)

    def json(self, status, data):
        self.respond(status, "application/json; charset=utf-8", json.dumps(data, ensure_ascii=False).encode())

    def send_asset(self, name, mime):
        body, etag = STATIC[name]
        cache = "private, max-age=31536000, immutable" if name in VERSIONED else "private, no-cache"
        known = {tag.strip().removeprefix("W/") for tag in self.headers.get("If-None-Match", "").split(",")}
        if etag in known:
            self.send_response(304)
            self.send_header("ETag", etag)
            self.send_header("Cache-Control", cache)
            self.end_headers()
            return
        self.respond(200, mime + "; charset=utf-8", body, cache=cache, etag=etag)

    def open_tab(self, ident):
        upgrade_containers(self.server.store)
        entry = find(self.server.store.load(), ident)
        if not entry or not entry.get("desktop") or entry.get("openMode", "tab") != "tab":
            raise RequestError(404, "此桌面快捷方式已停用")
        check_shortcut_container(entry)
        host = self.headers.get("Host", "")
        referer = self.headers.get("Referer", "")
        if referer:
            try:
                origin = urlsplit(referer)
                if origin.scheme in ("https", "http") and origin.hostname:
                    host = origin.netloc
            except ValueError:
                pass
        address = tab_destination(entry, host)
        if not address:
            raise RequestError(404, "请先配置当前入口对应的访问地址")
        self.send_response(302)
        self.send_header("Location", quote(address, safe=":/?#[]@!$&'()*+,;=%"))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def json_body(self):
        if self.headers.get_content_type() != "application/json":
            raise RequestError(415, "请求必须使用 JSON")
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 1 <= length <= 450000:
                raise ValueError("Invalid length")
            data = json.loads(self.rfile.read(length))
        except ValueError as exc:
            raise RequestError(400, "设置数据有误") from exc
        if not isinstance(data, dict):
            raise RequestError(400, "设置数据有误")
        return data

    def current_favorites(self, favorites, live=None):
        result = []
        desktop_pending = desktop.is_pending(favorites, self.server.store)
        projects = compose_projects(live) if live else {}
        for entry in sorted(favorites, key=lambda item: item["weight"], reverse=True):
            custom = entry.get("kind") == "link"
            row = dict(entry)
            if icon := row.pop("icon", None):
                row["iconUrl"] = f"{PREFIX}/api/icons/{entry['id']}/{icon}"
            row["kind"] = "link" if custom else "docker"
            if custom:
                row["state"] = "link"
            elif live is not None:
                row.update(project_summary(projects.get(entry.get("project", ""), [])))
            row.setdefault("openMode", "tab")
            if row.get("desktop") and not desktop_pending and row["openMode"] == "window":
                row["desktopEntry"] = desktop.shortcut_name(entry["id"])
            result.append(row)
        return {"items": result}

    def handle_api(self, method, path):
        store = self.server.store
        upgrade_containers(store)
        if method == "GET":
            return self.read_api(path, store.load())
        if method == "POST" and path == "/desktop":
            return self.current_favorites(desktop.publish(store))
        if method == "POST" and path == "/favorites":
            data = self.json_body()
            with store.lock:
                return self.add_favorite(store, store.load(), data)

        match = re.fullmatch(r"/favorites/([a-f0-9]{64})(?:/(start|stop))?", path)
        if not match:
            raise RequestError(404, "找不到该快捷方式")
        ident, operation = match.groups()
        if method == "POST" and operation in ACTIONS:
            return self.power(store, ident, operation)
        if operation or method not in ("PUT", "DELETE"):
            raise RequestError(405, "该操作不可用")
        # Read the body before taking the lock so a slow client cannot hold up other edits.
        data = self.json_body() if method == "PUT" else None
        with store.lock:
            favorites = store.load()
            entry = find(favorites, ident)
            if not entry:
                raise RequestError(404, "找不到该快捷方式")
            live = None
            if method == "DELETE":
                favorites.remove(entry)
            else:
                # The id stays, so the icon files and the desktop entry follow a change of kind.
                fields, upload, live = shortcut_fields(data, favorites, entry)
                if upload:
                    store.write_icons(ident, upload)
                entry.pop("project", None)
                entry.update(fields)
            store.save(favorites)
        return self.current_favorites(favorites, live)

    def read_api(self, path, favorites):
        if path == "/favorites":
            live = list_containers() if any(item.get("kind") != "link" for item in favorites) else {}
            return self.current_favorites(favorites, live)
        if path == "/projects":
            known = {entry.get("project") for entry in favorites if entry.get("kind") != "link"}
            return {"items": sorted(
                ({"project": name, **project_summary(members)}
                 for name, members in compose_projects(list_containers()).items() if name not in known),
                key=lambda record: record["project"].casefold(),
            )}
        if match := re.fullmatch(r"/(shortcuts|launch)/([a-f0-9]{64})", path):
            route, ident = match.groups()
            entry = find(favorites, ident)
            if not entry or (route == "shortcuts" and not entry.get("desktop")):
                raise RequestError(404, "此桌面快捷方式已停用")
            check_shortcut_container(entry)
            return {"lanUrl": entry["lanUrl"], "proxyUrl": entry["proxyUrl"]}
        if re.fullmatch(r"/favorites/[a-f0-9]{64}(?:/(?:start|stop))?", path):
            raise RequestError(405, "该操作不可用")
        raise RequestError(404, "找不到该快捷方式")

    def add_favorite(self, store, favorites, data):
        fields, upload, live = shortcut_fields(data, favorites)
        # The id is the shortcut's own: container ids change whenever Compose recreates them.
        ident = secrets.token_hex(32)
        # Icon files go first so the saved list never points at a missing image.
        if upload:
            store.write_icons(ident, upload)
        favorites.append({"id": ident, **fields})
        store.save(favorites)
        return self.current_favorites(favorites, live)

    def power(self, store, ident, operation):
        entry = find(store.load(), ident)
        if not entry:
            raise RequestError(404, "找不到该快捷方式")
        if entry.get("kind") == "link":
            raise RequestError(405, "自定义快捷方式只提供地址访问")
        power_project(entry.get("project", ""), operation)
        return self.current_favorites(store.load(), list_containers())

    def dispatch(self, method):
        if self.headers.get_all("X-Trim-Isadmin") != ["true"]:
            self.json(403, {"error": "需要飞牛管理员会话"})
            return
        path = urlsplit(self.path).path
        try:
            asset = ASSETS.get(path)
            if not asset and re.fullmatch(PREFIX + r"/(?:shortcut|launch)/[a-f0-9]{64}", path):
                asset = ("shortcut.html", "text/html")
            if method == "GET" and (match := re.fullmatch(PREFIX + r"/open-tab/([a-f0-9]{64})", path)):
                self.open_tab(match[1])
            elif method == "GET" and asset:
                self.send_asset(*asset)
            elif method == "GET" and (match := re.fullmatch(PREFIX + r"/api/icons/([a-f0-9]{64})/([a-f0-9]{12})", path)):
                try:
                    image = self.server.store.icon_path(*match.groups(), "256").read_bytes()
                except FileNotFoundError:
                    raise RequestError(404, "图标不存在") from None
                # The URL carries the content revision, so a cached copy never goes stale.
                self.respond(200, "image/png", image, cache="private, max-age=31536000, immutable")
            elif path.startswith(PREFIX + "/api/"):
                if method != "GET" and self.headers.get_all("X-Docker-Quick-Control") != ["1"]:
                    raise RequestError(403, "请求缺少操作标记")
                self.json(200, self.handle_api(method, path[len(PREFIX) + 4:]))
            else:
                raise RequestError(404, "页面不存在")
        except RequestError as exc:
            self.json(exc.status, {"error": str(exc)})
        except desktop.DesktopError as exc:
            self.json(503, {"error": str(exc)})
        except (OSError, ValueError, subprocess.SubprocessError, http.client.HTTPException, DockerError) as exc:
            print(f"Quick Icons: {type(exc).__name__}", file=sys.stderr)
            self.json(503, {"error": "读取容器、保存设置或执行操作失败"})

    def do_GET(self):
        self.dispatch("GET")

    def do_POST(self):
        self.dispatch("POST")

    def do_PUT(self):
        self.dispatch("PUT")

    def do_DELETE(self):
        self.dispatch("DELETE")


if __name__ == "__main__":
    socket_path, favorites_path = sys.argv[1:]
    os.umask(0o117)
    store = Store(Path(favorites_path))
    store.migrate()
    try:
        desktop.restore_icons(store)
    except (OSError, ValueError, desktop.DesktopError) as exc:
        print(f"Quick Icons: desktop icons not restored: {type(exc).__name__}", file=sys.stderr)

    class Server(socketserver.ThreadingUnixStreamServer):
        # Threads keep the panel responsive while a container stops or the app center restarts.
        daemon_threads = True

    with Server(socket_path, Handler) as server:
        server.store = store
        # The default 0.5 s poll only checks for shutdown(), which is never called: the service
        # stops on SIGTERM. Blocking lets the process sleep until a request arrives.
        server.serve_forever(poll_interval=None)
