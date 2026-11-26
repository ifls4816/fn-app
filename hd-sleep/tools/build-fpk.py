#!/usr/bin/env python3
"""不依赖 fnpack 构建 fnhdsleep 的 FPK（Windows / Linux 均可）。

包结构与 fnpack 产物一致：
  app.tgz            app/ 下全部内容 + config/
  cmd/ config/ wizard/ ICON.PNG ICON_256.PNG
  manifest           键对齐，末尾追加 checksum = md5(app.tgz)

用法：python tools/build-fpk.py [输出路径]
默认输出 build/fnhdsleep-<version>.fpk。
"""

import gzip
import hashlib
import io
import sys
import tarfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TEXT_SUFFIXES = {'', '.js', '.html', '.css', '.json', '.service', '.socket', '.md'}
# 无后缀的是脚本和配置（cmd/*、run、manifest、ui/config 等），换行必须是 LF。
LF_ONLY_SUFFIXES = {'', '.service', '.socket'}


def check_text(path):
    # Windows 编辑器可能带入 BOM / CRLF，脚本首行会因此执行失败（升级报 INIT_SCRIPT_EXCEPTION）。
    suffix = path.suffix.lower()
    if suffix not in TEXT_SUFFIXES:
        return
    data = path.read_bytes()
    if data.startswith(b'\xef\xbb\xbf'):
        sys.exit(f'{path.relative_to(ROOT)} 带 UTF-8 BOM，请去掉后再打包')
    if suffix in LF_ONLY_SUFFIXES and b'\r\n' in data:
        sys.exit(f'{path.relative_to(ROOT)} 使用 CRLF 换行，请改为 LF 后再打包')


def walk(base, prefix=''):
    """按 fnpack 的顺序列出目录：目录项在前，子项按名称排序递归。"""
    for path in sorted(base.iterdir(), key=lambda p: p.name):
        name = f'{prefix}{path.name}'
        yield name, path
        if path.is_dir():
            yield from walk(path, f'{name}/')


def add(tar, name, path, mtime, executable=False):
    info = tarfile.TarInfo(name)
    info.uid = info.gid = 0
    info.uname = info.gname = 'root'
    info.mtime = mtime
    if path.is_dir():
        info.type = tarfile.DIRTYPE
        info.mode = 0o755
        tar.addfile(info)
        return
    data = path.read_bytes()
    info.size = len(data)
    info.mode = 0o755 if executable else 0o644
    tar.addfile(info, io.BytesIO(data))


def add_bytes(tar, name, data, mtime):
    info = tarfile.TarInfo(name)
    info.uid = info.gid = 0
    info.uname = info.gname = 'root'
    info.mtime = mtime
    info.mode = 0o644
    info.size = len(data)
    tar.addfile(info, io.BytesIO(data))


def tgz(build):
    raw = io.BytesIO()
    with tarfile.open(fileobj=raw, mode='w', format=tarfile.USTAR_FORMAT) as tar:
        build(tar)
    out = io.BytesIO()
    with gzip.GzipFile(filename='', mode='wb', fileobj=out, mtime=0) as gz:
        gz.write(raw.getvalue())
    return out.getvalue()


def read_manifest():
    entries = []
    for line in (ROOT / 'manifest').read_text(encoding='utf-8').splitlines():
        if not line.strip() or line.lstrip().startswith('#'):
            continue
        key, _, value = line.partition('=')
        key = key.strip()
        if key != 'checksum':
            entries.append((key, value.strip()))
    return entries


def main():
    for _, path in [*walk(ROOT / 'app'), *walk(ROOT / 'cmd'), *walk(ROOT / 'config'),
                    *walk(ROOT / 'wizard'), ('manifest', ROOT / 'manifest')]:
        if path.is_file():
            check_text(path)

    entries = read_manifest()
    version = dict(entries)['version']
    output = Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / 'build' / f'fnhdsleep-{version}.fpk'
    mtime = int(time.time())

    def app_contents(tar):
        for name, path in walk(ROOT / 'app'):
            add(tar, name, path, mtime)
        add(tar, 'config', ROOT / 'config', mtime)
        for name, path in walk(ROOT / 'config', 'config/'):
            add(tar, name, path, mtime)

    app = tgz(app_contents)
    entries.append(('checksum', hashlib.md5(app).hexdigest()))
    width = max(len(key) for key, _ in entries)
    manifest = ''.join(f'{key:<{width}} = {value}\n' for key, value in entries).encode('utf-8')

    def package(tar):
        add_bytes(tar, 'app.tgz', app, mtime)
        for top in ('cmd', 'config'):
            add(tar, top, ROOT / top, mtime)
            for name, path in walk(ROOT / top, f'{top}/'):
                add(tar, name, path, mtime, executable=top == 'cmd')
        for icon in ('ICON.PNG', 'ICON_256.PNG'):
            add(tar, icon, ROOT / icon, mtime)
        add_bytes(tar, 'manifest', manifest, mtime)
        add(tar, 'wizard', ROOT / 'wizard', mtime)
        for name, path in walk(ROOT / 'wizard', 'wizard/'):
            add(tar, name, path, mtime)

    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_bytes(tgz(package))
    digest = hashlib.sha256(output.read_bytes()).hexdigest()
    print(f'FPK 已生成：{output}（{output.stat().st_size} 字节）')
    print(f'sha256：{digest}')


if __name__ == '__main__':
    main()
