"""Saves Favorites and the other folders to folders.json, next to the app."""

from __future__ import annotations

import json
import os
import threading
import time
from pathlib import Path

FAVORITES = "favorites"


class FolderStore:
    """The screens send small changes ("add this song to that folder").

    Changes are numbered per browser so each one is applied exactly once, and
    two devices open at the same time cannot overwrite each other.
    """

    def __init__(self, path: Path):
        self.path = Path(path)
        self.lock = threading.Lock()
        self.folders: list[dict] = []
        self.seen: dict[str, dict] = {}
        self._load()

    # -------------------------------------------------------------- reading

    def _load(self) -> None:
        if self.path.exists():
            try:
                data = json.loads(self.path.read_text(encoding="utf-8"))
                self.folders = data["folders"]
                self.seen = data.get("seen", {})
            except (ValueError, KeyError, TypeError):
                # Keep the damaged file so nothing is lost, and start fresh.
                self.path.replace(self.path.with_name(f"folders-damaged-{int(time.time())}.json"))
                self.folders, self.seen = [], {}
        if not self._find(FAVORITES):
            self.folders.insert(0, {"id": FAVORITES, "name": "Favorites", "items": []})

    def _find(self, folder_id: str) -> dict | None:
        return next((f for f in self.folders if f["id"] == folder_id), None)

    def snapshot(self) -> list[dict]:
        with self.lock:
            return json.loads(json.dumps(self.folders))

    def last_seen(self, client: str) -> int:
        return self.seen.get(client, {}).get("op", 0)

    # -------------------------------------------------------------- changing

    def apply(self, client: str, ops: list[dict]) -> int:
        """Apply the changes not seen before. Returns how many were applied."""
        if not client:
            return 0
        applied = 0
        with self.lock:
            last = self.last_seen(client)
            for op in sorted(ops, key=lambda o: o.get("id", 0)):
                if op.get("id", 0) <= last:
                    continue
                self._apply_one(op)
                last = op["id"]
                applied += 1
            if applied:
                self.seen[client] = {"op": last, "at": int(time.time())}
                newest = sorted(self.seen.items(), key=lambda kv: kv[1]["at"], reverse=True)[:50]
                self.seen = dict(newest)
                self._save()
        return applied

    def _apply_one(self, op: dict) -> None:
        kind = op.get("op")
        folder = self._find(op.get("folder", ""))
        if kind == "create" and not folder:
            self.folders.append({"id": op["folder"], "name": clean_name(op.get("name")), "items": []})
        elif kind == "restore" and not folder:
            self.folders.append({"id": op["folder"], "name": clean_name(op.get("name")), "items": op.get("items", [])})
        elif not folder:
            return
        elif kind == "add":
            item = op["item"]
            if all(i["key"] != item["key"] for i in folder["items"]):
                folder["items"].append(item)
        elif kind == "remove":
            folder["items"] = [i for i in folder["items"] if i["key"] != op["key"]]
        elif kind == "rename" and folder["id"] != FAVORITES:
            folder["name"] = clean_name(op.get("name"))
        elif kind == "delete" and folder["id"] != FAVORITES:
            self.folders.remove(folder)

    def _save(self) -> None:
        temp = self.path.with_suffix(".tmp")
        text = json.dumps({"folders": self.folders, "seen": self.seen}, indent=1, ensure_ascii=False)
        temp.write_text(text, encoding="utf-8")
        os.replace(temp, self.path)


def clean_name(name: str | None) -> str:
    return (name or "").strip()[:60] or "New folder"
