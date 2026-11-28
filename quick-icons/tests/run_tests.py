"""Local tests for quick-icons, run from the quick-icons folder: python tests/run_tests.py

Runs app/server.py's request handler over TCP against a copy of app/ in a temp folder.
Docker is a fake Engine API server; psql and systemctl are stubbed; data starts in the 0.5.5
format so both migrations are exercised (embedded icons -> files, container ids -> Compose
projects). Prints PASS/FAIL per check and exits 1 on any failure.
"""
import atexit
import base64
import hashlib
import http.client
import json
import shutil
import socket
import socketserver
import struct
import subprocess
import sys
import tempfile
import threading
import time
import zlib
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit

SOURCE = Path(__file__).resolve().parent.parent / "app"
WORK = Path(tempfile.mkdtemp(prefix="qi-test-"))
atexit.register(shutil.rmtree, WORK, ignore_errors=True)
APP = WORK / "app"
shutil.copytree(SOURCE, APP, ignore=shutil.ignore_patterns("__pycache__", ".DS_Store"))
sys.path.insert(0, str(APP))
import desktop  # noqa: E402
import server  # noqa: E402
from store import Store  # noqa: E402

failures = []


def check(cond, label):
    print(("PASS " if cond else "FAIL ") + label)
    if not cond:
        failures.append(label)


def png(side, shade):
    raw = b"".join(b"\x00" + bytes([shade, 80, 160, 255]) * side for _ in range(side))
    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", side, side, 8, 6, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b""))


def pair(shade):
    return {"64": base64.b64encode(png(64, shade)).decode(), "256": base64.b64encode(png(256, shade)).decode()}


def old_digest(icons):
    return hashlib.sha256(json.dumps(icons, sort_keys=True).encode()).hexdigest()[:12]


# ---- fake Docker Engine API (TCP stand-in for /var/run/docker.sock) ---------------------------

def member(ident, name, project, service, state, depends="", oneoff="False"):
    return {"id": ident, "name": name, "state": state, "labels": {
        "com.docker.compose.project": project, "com.docker.compose.service": service,
        "com.docker.compose.depends_on": depends, "com.docker.compose.oneoff": oneoff}}


C1, W_DB = "a" * 64, "b" * 64                              # project "web": app depends on db
M_APP, M_DB, M_CACHE, M_RUN = "1" * 64, "2" * 64, "3" * 64, "4" * 64  # project "media"
N_WEB, N_OLD = "5" * 64, "e" * 64                          # project "notes"; N_OLD is a pre-update id
PLAIN = "f" * 64                                           # `docker run`, no Compose labels
containers = {c["id"]: c for c in [
    member(C1, "web-app-1", "web", "app", "running", "db:service_started:false"),
    member(W_DB, "web-db-1", "web", "db", "running"),
    member(M_APP, "media-app-1", "media", "app", "exited", "db:service_started:false,cache:service_healthy:true"),
    member(M_DB, "media-db-1", "media", "db", "exited"),
    member(M_CACHE, "media-cache-1", "media", "cache", "running"),
    member(M_RUN, "media-app-run-1a2b", "media", "app", "exited", oneoff="True"),
    member(N_WEB, "notes-web-1", "notes", "web", "exited"),
    {"id": PLAIN, "name": "plain", "state": "running", "labels": {}},
]}
engine_calls = []
engine_fail = {"on": False}


class Engine(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, status, data=None):
        body = b"" if data is None else json.dumps(data).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        engine_calls.append(("GET", self.path))
        if engine_fail["on"]:
            return self.reply(500, {"message": "boom"})
        parts = urlsplit(self.path)
        query = parse_qs(parts.query)
        assert parts.path == "/containers/json" and query["all"] == ["1"], self.path
        filters = json.loads(query["filters"][0]) if "filters" in query else {}
        assert set(filters) <= {"label"}, self.path

        def wanted(c):
            return all(c["labels"].get(key) == value
                       for key, _, value in (f.partition("=") for f in filters.get("label", [])))

        records = [{"Id": c["id"], "Names": ["/" + c["name"]] + (["/other/alias-" + c["name"]] if c["id"] == C1 else []),
                    "State": c["state"], "Status": "Up", "Image": "x", "Labels": c["labels"]}
                   for c in list(containers.values()) if wanted(c)]
        self.reply(200, records)

    def do_POST(self):
        engine_calls.append(("POST", self.path))
        parts = urlsplit(self.path)
        _, _, ident, action = parts.path.split("/")
        if ident not in containers:
            return self.reply(404, {"message": "no such container"})
        if action == "stop":
            assert parse_qs(parts.query) == {"t": ["4"]}, self.path
            time.sleep(2)
            containers[ident]["state"] = "exited"
        else:
            containers[ident]["state"] = "running"
        self.reply(204)


engine = ThreadingHTTPServer(("127.0.0.1", 0), Engine)
engine.daemon_threads = True
threading.Thread(target=engine.serve_forever, daemon=True).start()


def tcp_connect(self):
    self.sock = socket.create_connection(("127.0.0.1", engine.server_address[1]), self.timeout)


def posts():
    return [path.split("/")[2] for method, path in engine_calls if method == "POST"]


server.DockerConnection.connect = tcp_connect
registry_calls = []
desktop.sync_registry = lambda rows: registry_calls.append(rows) or False
processes = []  # every subprocess.run, from server or desktop
desktop.subprocess.run = lambda cmd, **kw: processes.append(cmd)
desktop.nas_addresses = lambda: {"192.168.10.130"}
images = WORK / "images"
images.mkdir()
desktop.IMAGES = images

# ---- legacy 0.5.5 data -------------------------------------------------------------------
var = WORK / "var"
var.mkdir()
legacy_icons = pair(10)
legacy = [
    {"id": C1, "kind": "docker", "name": "web-app-1", "lanUrl": "http://192.168.10.130:8080", "proxyUrl": "",
     "weight": 5, "alias": "", "openMode": "tab", "desktop": True, "icons": legacy_icons},
    {"id": "c" * 64, "kind": "link", "name": "router", "lanUrl": "http://192.168.10.1", "proxyUrl": "",
     "weight": 1, "alias": "", "openMode": "tab", "desktop": False, "icons": None},
    # Added in 0.5.x, then the container was recreated by an update: the id is gone, the name is not.
    {"id": N_OLD, "kind": "docker", "name": "notes-web-1", "lanUrl": "http://192.168.10.130:8081", "proxyUrl": "",
     "weight": 4, "alias": "笔记", "openMode": "tab", "desktop": False, "icons": None},
    {"id": PLAIN, "kind": "docker", "name": "plain", "lanUrl": "http://192.168.10.130:9000", "proxyUrl": "",
     "weight": 0, "alias": "Plain", "openMode": "tab", "desktop": False, "icons": None},
]
(var / "favorites.json").write_text(json.dumps(legacy), encoding="utf-8")

store = Store(var / "favorites.json")
store.migrate()
saved = json.loads((var / "favorites.json").read_text(encoding="utf-8"))
rev = old_digest(legacy_icons)
check(all("icons" not in item for item in saved), "migrate: no embedded icons left in favorites.json")
check(saved[0]["icon"] == rev and saved[1]["icon"] is None, "migrate: revision equals 0.5.5 desktop digest")
check((var / "icons" / f"{C1}-{rev}_256.png").read_bytes() == png(256, 10), "migrate: 256 icon file written")
check((var / "favorites.json").stat().st_size < 2000, "migrate: favorites.json is small now")

desktop.restore_icons(store)
check(sorted(p.name for p in images.iterdir()) == [f"shortcut-{C1}-{rev}_256.png", f"shortcut-{C1}-{rev}_64.png"],
      "restore: desktop images recreated with the 0.5.5 file names")

# ---- HTTP ----------------------------------------------------------------------------------
httpd = socketserver.ThreadingTCPServer(("127.0.0.1", 0), server.Handler)
httpd.daemon_threads = True
httpd.store = store
wakeups = []
httpd.service_actions = lambda: wakeups.append(time.monotonic())
threading.Thread(target=lambda: httpd.serve_forever(poll_interval=None), daemon=True).start()
PORT = httpd.server_address[1]


def call(method, path, body=None, admin=True, control=True):
    conn = http.client.HTTPConnection("127.0.0.1", PORT, timeout=30)
    headers = {"Host": "192.168.10.130:5666"}
    if admin:
        headers["X-Trim-Isadmin"] = "true"
    if control and method != "GET":
        headers["X-Docker-Quick-Control"] = "1"
    data = None
    if body is not None:
        data = json.dumps(body).encode()
        headers["Content-Type"] = "application/json"
    conn.request(method, "/app/quick-icons" + path, body=data, headers=headers)
    response = conn.getresponse()
    payload = response.read()
    conn.close()
    return response.status, dict(response.getheaders()), payload


def items(payload):
    return {item["id"]: item for item in json.loads(payload)["items"]}


def summary(row):
    return row.get("state"), row.get("running"), row.get("total")


# The first API request ties the 0.5.x container entries to their Compose projects.
status, _, body = call("GET", "/api/favorites")
rows = items(body)
check(status == 200 and (rows[C1]["kind"], rows[C1]["project"], rows[C1]["name"]) == ("docker", "web", "web"),
      "upgrade: container id -> its Compose project")
check(summary(rows[C1]) == ("running", 2, 2), "upgrade: project state counts every container")
check((rows[N_OLD]["project"], rows[N_OLD]["alias"], summary(rows[N_OLD])) == ("notes", "笔记", ("exited", 0, 1)),
      "upgrade: recreated container found by name, alias kept")
check((rows[PLAIN]["kind"], rows[PLAIN]["name"], rows[PLAIN]["alias"], rows[PLAIN]["lanUrl"]) == ("link", "Plain", "", "http://192.168.10.130:9000"),
      "upgrade: container outside Compose becomes a custom shortcut with its address")
saved = json.loads((var / "favorites.json").read_text(encoding="utf-8"))
check(all(item["kind"] == "link" or item.get("project") for item in saved), "upgrade: saved, no id-based entries left")
engine_calls.clear()
call("GET", "/api/favorites")
check(len(engine_calls) == 1, "upgrade: done once, later requests list containers once")

check(rows[C1]["iconUrl"] == f"/app/quick-icons/api/icons/{C1}/{rev}", "GET favorites: iconUrl uses stored revision")
check("icon" not in rows[C1] and "icons" not in rows[C1], "GET favorites: no raw icon fields leak")
check("iconUrl" not in rows["c" * 64], "GET favorites: no icon for link")

status, headers, body = call("GET", f"/api/icons/{C1}/{rev}")
check(status == 200 and body == png(256, 10), "GET icon: serves file bytes")
check(headers.get("Cache-Control") == "private, max-age=31536000, immutable", "GET icon: immutable cache header")
check(call("GET", f"/api/icons/{C1}/{'0' * 12}")[0] == 404, "GET icon: unknown revision -> 404")
check(call("GET", "/panel.css")[1].get("Cache-Control") == "private, no-cache", "static assets: private, no-cache (revalidate)")
check(call("GET", "/api/favorites", admin=False)[0] == 403, "non-admin -> 403")
check(call("DELETE", f"/api/favorites/{C1}", control=False)[0] == 403, "missing control header -> 403")

# PUT with a new icon: new revision, old files pruned
new_icons = pair(200)
new_rev = old_digest(new_icons)
status, _, body = call("PUT", f"/api/favorites/{C1}", {"weight": 5, "lanUrl": "http://192.168.10.130:8080", "proxyUrl": "", "desktop": True, "openMode": "tab", "icons": new_icons})
check(status == 200 and items(body)[C1]["iconUrl"].endswith(new_rev), "PUT icon: new revision returned")
check(sorted(p.name for p in (var / "icons").iterdir()) == [f"{C1}-{new_rev}_256.png", f"{C1}-{new_rev}_64.png"], "PUT icon: old icon files pruned")
check(call("GET", f"/api/icons/{C1}/{rev}")[0] == 404 and call("GET", f"/api/icons/{C1}/{new_rev}")[0] == 200, "PUT icon: old URL 404, new URL 200")

# PUT without icons key keeps icon; PUT icons:null removes
status, _, body = call("PUT", f"/api/favorites/{C1}", {"weight": 7, "alias": "Web", "lanUrl": "", "proxyUrl": ""})
check(items(body)[C1]["iconUrl"].endswith(new_rev) and items(body)[C1]["alias"] == "Web", "PUT without icons keeps icon")
check(next(item for item in store.load() if item["id"] == C1)["project"] == "web", "PUT keeps the project")
status, _, body = call("PUT", f"/api/favorites/{C1}", {"weight": 7, "lanUrl": "http://192.168.10.130:8080", "proxyUrl": "", "icons": None})
check("iconUrl" not in items(body)[C1] and not list((var / "icons").iterdir()), "PUT icons:null removes icon + files")
check(call("PUT", f"/api/favorites/{C1}", {"weight": 1, "lanUrl": "", "proxyUrl": "", "icons": {"64": "x", "256": "y"}})[0] == 400, "PUT bad icon -> 400")
check(call("PUT", f"/api/favorites/{'d' * 64}", {"weight": 1})[0] == 404, "PUT unknown id -> 404")
check(call("GET", f"/api/favorites/{C1}")[0] == 405, "GET favorites/<id> -> 405")
check(call("POST", f"/api/favorites/{C1}")[0] == 405, "POST favorites/<id> -> 405")

# Add a Compose project with an icon
status, _, body = call("GET", "/api/projects")
check(status == 200 and json.loads(body)["items"] == [{"project": "media", "state": "partial", "running": 1, "total": 3}],
      "GET projects: added projects, one-off run containers and plain containers left out")
status, _, body = call("POST", "/api/favorites", {"kind": "docker", "project": "media", "weight": 3, "lanUrl": "", "proxyUrl": "/cgi/ThirdParty/media/", "desktop": True, "openMode": "window", "icons": pair(50)})
M = next((item["id"] for item in json.loads(body)["items"] if item.get("project") == "media"), "") if status == 200 else ""
check(M and items(body)[M]["name"] == "media" and summary(items(body)[M]) == ("partial", 1, 3), "POST docker: project added with live state")
check(M not in containers, "POST docker: shortcut id is not a container id")
check(call("POST", "/api/favorites", {"kind": "docker", "project": "media", "weight": 3})[0] == 409, "POST docker duplicate project -> 409")
check(call("POST", "/api/favorites", {"kind": "docker", "project": "nope", "weight": 3})[0] == 404, "POST docker unknown project -> 404")
check(call("POST", "/api/favorites", {"kind": "docker", "project": 5, "weight": 3})[0] == 400, "POST docker bad project -> 400")
check(json.loads(call("GET", "/api/projects")[2])["items"] == [], "GET projects excludes added ones")

# Editing can change the kind and the project; the shortcut id (icon, desktop entry) stays.
check(call("PUT", f"/api/favorites/{PLAIN}", {"kind": "docker", "project": "media", "weight": 0})[0] == 409, "PUT link -> taken project -> 409")
check(call("PUT", f"/api/favorites/{PLAIN}", {"kind": "docker", "project": "nope", "weight": 0})[0] == 404, "PUT link -> unknown project -> 404")
check(call("PUT", f"/api/favorites/{PLAIN}", {"kind": "docker", "weight": 0})[0] == 400, "PUT link -> docker without project -> 400")
check(call("PUT", f"/api/favorites/{N_OLD}", {"kind": "link", "weight": 4, "lanUrl": "", "proxyUrl": ""})[0] == 400, "PUT docker -> link without address -> 400")
status, _, body = call("PUT", f"/api/favorites/{N_OLD}", {"kind": "link", "name": "笔记", "weight": 4, "lanUrl": "http://192.168.10.130:8081", "proxyUrl": ""})
row = items(body).get(N_OLD, {})
check(status == 200 and (row.get("kind"), row.get("name"), row.get("alias"), row.get("state")) == ("link", "笔记", "", "link") and "project" not in row,
      "PUT docker -> link: project dropped, custom name kept")
check(json.loads(call("GET", "/api/projects")[2])["items"] == [{"project": "notes", "state": "exited", "running": 0, "total": 1}],
      "PUT docker -> link: project listed as free again")
status, _, body = call("PUT", f"/api/favorites/{PLAIN}", {"kind": "docker", "project": "notes", "alias": "Plain", "weight": 0, "lanUrl": "http://192.168.10.130:9000", "proxyUrl": ""})
row = items(body).get(PLAIN, {})
check(status == 200 and (row.get("kind"), row.get("project"), row.get("name"), row.get("alias")) == ("docker", "notes", "notes", "Plain")
      and summary(row) == ("exited", 0, 1), "PUT link -> docker: bound to the chosen project, live state returned")
status, _, body = call("PUT", f"/api/favorites/{PLAIN}", {"kind": "docker", "project": "notes", "alias": "Plain", "weight": 0, "lanUrl": "http://192.168.10.130:9000", "proxyUrl": ""})
check(status == 200, "PUT same project again: no duplicate conflict with itself")

# 20 concurrent link adds must all survive (lock around read-modify-write)
def add_link(n):
    return call("POST", "/api/favorites", {"kind": "link", "name": f"link{n}", "lanUrl": f"http://192.168.10.{n}", "weight": n, "icons": pair(n)})[0]

with ThreadPoolExecutor(20) as pool:
    codes = list(pool.map(add_link, range(20)))
saved = json.loads((var / "favorites.json").read_text(encoding="utf-8"))
check(codes == [200] * 20 and sum(1 for item in saved if item["name"].startswith("link")) == 20, "20 concurrent adds: none lost")
check(len(list((var / "icons").iterdir())) == 2 * 21, "20 concurrent adds: every icon pair kept")

# A slow stop must not block other requests
engine_calls.clear()
results = {}
def slow_stop():
    results["stop"] = call("POST", f"/api/favorites/{C1}/stop")
t = threading.Thread(target=slow_stop)
t.start()
time.sleep(0.3)
start = time.monotonic()
css = call("GET", "/panel.css")[0]
listing = call("GET", "/api/favorites")[0]
elapsed = time.monotonic() - start
t.join()
check(css == 200 and listing == 200 and elapsed < 1.0, f"requests during 2s docker stop answered in {elapsed:.2f}s")
check(results["stop"][0] == 200 and summary(items(results["stop"][2])[C1]) == ("exited", 0, 2), "stop: whole project stopped")
check(posts() == [C1, W_DB], "stop: dependent (app) before its dependency (db)")
check(("POST", f"/containers/{W_DB}/stop?t=4") in engine_calls, "stop -> POST /containers/<id>/stop?t=4")
check(call("POST", f"/api/favorites/{C1}/stop")[0] == 409, "stop while stopped -> 409")
engine_calls.clear()
status, _, body = call("POST", f"/api/favorites/{C1}/start")
check(status == 200 and summary(items(body)[C1]) == ("running", 2, 2), "start: whole project running, state refreshed")
check(posts() == [W_DB, C1] and ("POST", f"/containers/{W_DB}/start") in engine_calls, "start: dependency (db) before app")
check(call("POST", f"/api/favorites/{C1}/start")[0] == 409, "start while running -> 409")

engine_calls.clear()
status, _, body = call("POST", f"/api/favorites/{M}/start")
check(status == 200 and summary(items(body)[M]) == ("running", 3, 3), "partial project start: rest of the project started")
check(posts() == [M_DB, M_APP], "partial project start: running and one-off containers left alone")
engine_calls.clear()
start = time.monotonic()
status, _, body = call("POST", f"/api/favorites/{M}/stop")
elapsed = time.monotonic() - start
check(status == 200 and posts()[0] == M_APP and sorted(posts()[1:]) == sorted([M_DB, M_CACHE]), "project stop: dependents first")
check(elapsed < 5.0, f"project stop: independent containers stop side by side ({elapsed:.1f}s for 3 x 2s)")
check(call("GET", f"/api/launch/{M}")[0] == 409, "stopped project -> open check 409")

# Delete prunes icons
link_id = next(item["id"] for item in saved if item["name"] == "link3")
link_rev = next(item["icon"] for item in saved if item["name"] == "link3")
check(call("DELETE", f"/api/favorites/{link_id}")[0] == 200 and not (var / "icons" / f"{link_id}-{link_rev}_64.png").exists(), "DELETE prunes icon files")

# Desktop publish
status, _, body = call("POST", "/api/desktop")
m_rev = json.loads((var / "favorites.json").read_text(encoding="utf-8"))
m_rev = next(item["icon"] for item in m_rev if item["id"] == M)
check(status == 200 and len(registry_calls) == 1 and (var / "desktop-sync").is_file(), "publish: registry synced, marker in var dir")
check(len(processes) == 1 and "trim_app_center.service" in processes[0], "publish: app center restarted once")
check(sorted(p.name for p in images.iterdir()) == [f"shortcut-{M}-{m_rev}_256.png", f"shortcut-{M}-{m_rev}_64.png"], "publish: images = current desktop icons, stale ones pruned")
check(items(body)[M].get("desktopEntry") == desktop.shortcut_name(M), "publish: window entry exposed after sync")
check(next(row for row in registry_calls[0] if row["entry"] == desktop.shortcut_name(C1))["title"] == "Web", "publish: desktop title is alias or project name")
published_rows = registry_calls.pop()
check(call("POST", "/api/desktop")[0] == 200 and registry_calls == [published_rows] and len(processes) == 2,
      "publish again: restores missing registrations even with an unchanged marker")

def fail_restart(cmd, **kwargs):
    raise subprocess.CalledProcessError(1, cmd)


run_process = desktop.subprocess.run
desktop.subprocess.run = fail_restart
status, _, body = call("POST", "/api/desktop")
check(status == 503 and "应用中心重启失败" in json.loads(body)["error"],
      "publish: restart failure is visible in the API")
desktop.subprocess.run = run_process
check(call("POST", "/api/desktop")[0] == 200 and len(processes) == 3, "publish: retry restarts the app center")

# Simulated upgrade: app folder images wiped, var dir kept
for image in images.iterdir():
    image.unlink()
desktop.restore_icons(Store(var / "favorites.json"))
check(sorted(p.name for p in images.iterdir()) == [f"shortcut-{M}-{m_rev}_256.png", f"shortcut-{M}-{m_rev}_64.png"], "upgrade: images restored at startup")
check(desktop.is_pending(store.load(), store) is False, "upgrade: sync state survives (not pending)")

# ---- Docker API details --------------------------------------------------------------------
engine_calls.clear()
call("GET", f"/launch/{C1}")
status, _, body = call("GET", f"/api/launch/{C1}")
check(status == 200 and len(engine_calls) == 1 and "com.docker.compose.project=web" in unquote(engine_calls[0][1]),
      "open check lists only the project's containers (label filter)")

# `docker compose up` after an image update recreates the container with a new id.
containers.pop(C1)
containers["6" * 64] = member("6" * 64, "web-app-1", "web", "app", "running", "db:service_started:false")
status, _, body = call("GET", "/api/favorites")
check(summary(items(body)[C1]) == ("running", 2, 2), "recreated container: shortcut keeps working")
check(call("GET", f"/api/launch/{C1}")[0] == 200, "recreated container: address opens")

# `docker compose down` removes the containers; only the Docker app can bring them back.
containers.pop(N_WEB)
status, _, body = call("GET", "/api/favorites")
check(summary(items(body)[PLAIN]) == ("missing", 0, 0), "project down: shows no containers")
check(call("POST", f"/api/favorites/{PLAIN}/start")[0] == 404, "project down: start -> 404")
check(call("PUT", f"/api/favorites/{PLAIN}", {"kind": "docker", "project": "notes", "weight": 2, "lanUrl": "", "proxyUrl": ""})[0] == 200,
      "project down: shortcut still editable")

engine_fail["on"] = True
status, _, body = call("GET", "/api/favorites")
check(status == 503 and "error" in json.loads(body), "Docker API error -> 503 JSON")
# A 0.5.x entry that cannot be upgraded yet must not break requests that do not need Docker.
with store.lock:
    favorites = store.load()
    favorites.append({"id": "9" * 64, "kind": "docker", "name": "web-db-1", "lanUrl": "", "proxyUrl": "",
                      "weight": 0, "alias": "", "openMode": "tab", "desktop": False, "icon": None})
    store.save(favorites)
status, _, body = call("PUT", f"/api/favorites/{'c' * 64}", {"weight": 1, "name": "router", "lanUrl": "http://192.168.10.1", "proxyUrl": ""})
check(status == 200, "Docker down: edits still work while an entry waits for upgrade")
engine_fail["on"] = False
status, _, body = call("GET", "/api/favorites")
check(status == 200 and items(body)["9" * 64]["project"] == "web", "Docker back: pending entry upgraded on the next request")
check(not [cmd for cmd in processes if "docker" in str(cmd)], "no docker CLI process started")

# ---- static asset caching -------------------------------------------------------------------
status, headers, body = call("GET", "/")
etag = headers.get("ETag")
check(status == 200 and etag and headers.get("Cache-Control") == "private, no-cache", "index.html: ETag + private, no-cache")

def conditional(path, tag):
    c = http.client.HTTPConnection("127.0.0.1", PORT, timeout=10)
    c.request("GET", "/app/quick-icons" + path, headers={"X-Trim-Isadmin": "true", "If-None-Match": tag})
    r = c.getresponse()
    data = r.read()
    c.close()
    return r.status, dict(r.getheaders()), data


status, headers, body = conditional("/", etag)
check(status == 304 and body == b"" and headers.get("ETag") == etag, "index.html: matching If-None-Match -> 304, empty body")
check(conditional("/", "W/" + etag)[0] == 304, "weak validator (gateway-compressed) still -> 304")
check(conditional("/", f'"zzz", {etag}')[0] == 304, "ETag inside a list -> 304")
check(conditional("/", '"stale"')[0] == 200, "stale ETag -> 200")
status, headers, body = call("GET", "/trim-web-app-0.7.0.js")
check(status == 200 and headers.get("Cache-Control") == "private, max-age=31536000, immutable", "versioned trim-web-app: immutable")
status, headers, body = call("GET", f"/shortcut/{C1}")
check(status == 200 and b"shortcut.js" in body and headers.get("ETag"), "shortcut page served from memory with ETag")
etags = {call("GET", p)[1].get("ETag") for p in ("/", "/panel.js", "/panel.css", "/shortcut.js", "/launch-options.js")}
check(len(etags) == 5, "each asset has its own ETag")

# ---- idle wakeups ---------------------------------------------------------------------------
before = len(wakeups)
time.sleep(3)
check(len(wakeups) == before, f"idle 3 s with poll_interval=None: {len(wakeups) - before} wakeups")
check("serve_forever(poll_interval=None)" in (APP / "server.py").read_text(encoding="utf-8"), "server.py main blocks while idle")

print(f"\n{len(failures)} failure(s)")
sys.exit(1 if failures else 0)
