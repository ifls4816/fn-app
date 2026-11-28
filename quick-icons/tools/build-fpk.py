#!/usr/bin/env python3
"""不依赖 fnpack 构建 quick-icons 的 FPK（Windows / Linux 均可）。

包结构与 fnpack 产物一致（对照 0.5.5 的 fnpack 包）：
  app.tgz            app/ 下全部内容 + config/
  cmd/ config/ wizard/ ICON.PNG ICON_256.PNG
  manifest           末尾追加 checksum = md5(app.tgz)
POSIX ustar，目录名不带结尾的 /，属主 1000/1001 ifls/Users；跳过 .DS_Store 和 __pycache__。

用法：python tools/build-fpk.py [输出路径]
默认输出 build/quick-icons-<version>.fpk。
"""

import gzip
import hashlib
import io
import re
import sys
import tarfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SKIP = {".DS_Store", "__pycache__"}
TEXT_SUFFIXES = {"", ".py", ".js", ".html", ".css", ".json"}
# 无后缀的是脚本和配置（cmd/*、manifest、ui/config 等），包内使用 LF。
LF_ONLY_SUFFIXES = {""}
NOW = int(time.time())


def check_text(path):
    # 脚本的首行不能带 BOM。
    suffix = path.suffix.lower()
    if suffix not in TEXT_SUFFIXES:
        return
    data = path.read_bytes()
    if data.startswith(b"\xef\xbb\xbf"):
        sys.exit(f"{path.relative_to(ROOT)} 带 UTF-8 BOM，请去掉后再打包")


def files(base):
    for path in sorted(base.rglob("*")):
        if path.is_file() and not SKIP.intersection(path.relative_to(base).parts):
            yield path


class Info(tarfile.TarInfo):
    """fnpack 写入的目录名不带结尾的 /，tarfile 默认会加。"""

    def get_info(self):
        info = super().get_info()
        info["name"] = info["name"].rstrip("/")
        return info


def owned(name):
    info = Info(name)
    info.mtime, info.uid, info.gid, info.uname, info.gname = NOW, 1000, 1001, "ifls", "Users"
    return info


def add(tar, source, name, executable=False):
    info = owned(name)
    if source.is_dir():
        info.type, info.mode = tarfile.DIRTYPE, 0o755
        tar.addfile(info)
        for child in sorted(source.iterdir(), key=lambda p: p.name):
            if child.name not in SKIP:
                add(tar, child, f"{name}/{child.name}", executable)
    else:
        data = source.read_bytes()
        if source.suffix.lower() in LF_ONLY_SUFFIXES:
            data = data.replace(b"\r\n", b"\n")
        # 显式设置权限：Windows 上的文件没有可执行位可以继承，cmd/ 脚本必须是 755。
        info.size, info.mode = len(data), 0o755 if executable else 0o644
        tar.addfile(info, io.BytesIO(data))


def add_bytes(tar, name, data):
    info = owned(name)
    info.size, info.mode = len(data), 0o644
    tar.addfile(info, io.BytesIO(data))


def tgz(build):
    raw = io.BytesIO()
    with tarfile.open(fileobj=raw, mode="w", format=tarfile.USTAR_FORMAT) as tar:
        build(tar)
    out = io.BytesIO()
    with gzip.GzipFile(filename="", mode="wb", fileobj=out, mtime=0) as gz:
        gz.write(raw.getvalue())
    return out.getvalue()


def main():
    for top in ("app", "cmd", "config", "wizard"):
        for path in files(ROOT / top):
            check_text(path)
    check_text(ROOT / "manifest")

    manifest = (ROOT / "manifest").read_text(encoding="utf-8")
    version = re.search(r"(?m)^version\s*=\s*(\S+)", manifest)[1]
    output = Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / "build" / f"quick-icons-{version}.fpk"

    def app_contents(tar):
        for child in sorted((ROOT / "app").iterdir(), key=lambda p: p.name):
            if child.name not in SKIP:
                add(tar, child, child.name)
        add(tar, ROOT / "config", "config")  # fnpack 也会把 config 放进 app.tgz

    app = tgz(app_contents)
    manifest = re.sub(r"(?m)^checksum\s*=.*\n?", "", manifest).rstrip("\n") + "\n"
    manifest += f"{'checksum':<22}= {hashlib.md5(app).hexdigest()}\n"

    def package(tar):
        add_bytes(tar, "app.tgz", app)
        add(tar, ROOT / "cmd", "cmd", executable=True)
        add(tar, ROOT / "config", "config")
        add(tar, ROOT / "ICON.PNG", "ICON.PNG")
        add(tar, ROOT / "ICON_256.PNG", "ICON_256.PNG")
        add_bytes(tar, "manifest", manifest.encode())
        wizard = ROOT / "wizard"
        if wizard.is_dir():
            add(tar, wizard, "wizard")
        else:
            info = owned("wizard")
            info.type, info.mode = tarfile.DIRTYPE, 0o755
            tar.addfile(info)

    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_bytes(tgz(package))
    print(f"FPK 已生成：{output}（{output.stat().st_size} 字节）")
    print(f"sha256：{hashlib.sha256(output.read_bytes()).hexdigest()}")


if __name__ == "__main__":
    main()
