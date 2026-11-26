import base64
import hashlib
import json
import os
import tempfile
import threading
from pathlib import Path

SIDES = ("64", "256")


def atomic_write(path, data, mode=0o600):
    stream = tempfile.NamedTemporaryFile(dir=path.parent, delete=False)
    temporary = Path(stream.name)
    try:
        with stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        temporary.chmod(mode)
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


def icon_revision(icons):
    # Same digest that names the desktop icon files, so registered entries keep working across versions.
    return hashlib.sha256(json.dumps(icons, sort_keys=True).encode()).hexdigest()[:12]


class Store:
    """Favorites list plus icon files, kept in the package's var folder so upgrades leave them alone."""

    def __init__(self, path):
        self.path = Path(path)
        self.icons = self.path.parent / "icons"
        self.marker = self.path.parent / "desktop-sync"
        # Serializes read-modify-write of the favorites file; plain reads need no lock.
        self.lock = threading.Lock()
        self.icons.mkdir(exist_ok=True)
        self.icons.chmod(0o700)

    def load(self):
        try:
            return json.loads(self.path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return []

    def save(self, favorites):
        atomic_write(self.path, (json.dumps(favorites, ensure_ascii=False, indent=2) + "\n").encode())
        keep = {
            f"{item['id']}-{item['icon']}_{side}.png"
            for item in favorites if item.get("icon") for side in SIDES
        }
        for image in self.icons.glob("*.png"):
            if image.name not in keep:
                image.unlink(missing_ok=True)

    def icon_path(self, ident, revision, side):
        return self.icons / f"{ident}-{revision}_{side}.png"

    def write_icons(self, ident, icons):
        """Stores a validated {"64": base64, "256": base64} pair and returns its revision."""
        revision = icon_revision(icons)
        for side in SIDES:
            path = self.icon_path(ident, revision, side)
            if not path.exists():
                atomic_write(path, base64.b64decode(icons[side], validate=True))
        return revision

    def migrate(self):
        """Moves icons that 0.5.5 and earlier embedded in favorites.json into icon files."""
        with self.lock:
            favorites = self.load()
            legacy = [item for item in favorites if "icons" in item]
            for item in legacy:
                icons = item.pop("icons")
                item["icon"] = self.write_icons(item["id"], icons) if icons else None
            if legacy:
                self.save(favorites)
