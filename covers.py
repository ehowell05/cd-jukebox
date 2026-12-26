"""Finds cover art and missing song lists online.

Looks on Deezer first (fast), then iTunes (limited to about 20 requests a
minute). Neither needs an account or a key. Results are saved in
found_online.json so each disc is only looked up once.
"""

from __future__ import annotations

import json
import os
import re
import threading
import time
from difflib import SequenceMatcher
from pathlib import Path

import requests

from library import simplify

TRY_AGAIN_AFTER = 14 * 24 * 3600  # look again for "not found" discs after two weeks
GOOD_ENOUGH = 0.80


class Busy(Exception):
    """The site asked us to slow down."""


# --------------------------------------------------------- comparing names

BRACKETS = re.compile(r"\s*[\(\[][^\)\]]*[\)\]]")
SET_SUFFIX = re.compile(r"[,\s:\-]*\b(disc|disk|cd)\s*(\d+|one|two)\b.*$", re.I)
ROMAN = {"ii": "2", "iii": "3", "iv": "4", "vi": "6", "vii": "7", "viii": "8"}
# Words that mean "a different version of the album".
VERSION_WORDS = {
    "live", "remix", "remixes", "remixed", "karaoke", "tribute", "acoustic", "instrumental",
    "instrumentals", "single", "ep", "demos", "unplugged", "cover", "covers", "lullaby", "piano",
    "sessions", "interview", "commentary",
}
EDITION_WORDS = {"deluxe", "expanded", "anniversary", "legacy", "super", "bonus", "edition"}


def base_name(album: str) -> str:
    """Album name without "(Remastered)", ", Disc 1" and so on."""
    trimmed = SET_SUFFIX.sub("", album).strip()
    without_brackets = BRACKETS.sub("", trimmed).strip()
    return without_brackets or trimmed or album


def numbers_in(text: str) -> set[str]:
    words = simplify(text).split()
    return {ROMAN.get(w, w) for w in words if w.isdigit() or w in ROMAN}


def closeness(a: str, b: str) -> float:
    a, b = simplify(a), simplify(b)
    if not a or not b:
        return 0.0
    if a == b:
        return 1.0
    score = SequenceMatcher(None, a, b).ratio()
    short, long = sorted((set(a.split()), set(b.split())), key=len)
    if len(short) >= 2 and short <= long:
        score = max(score, 0.92 - 0.01 * (len(long) - len(short)))
    return score


def artist_closeness(wanted: str, found: str) -> float:
    w, f = simplify(wanted), simplify(found)
    if w in ("various artists", "various", "unknown artist"):
        return 1.0 if f in ("various artists", "various") else 0.85
    w, f = re.sub(r"^the ", "", w), re.sub(r"^the ", "", f)
    if w.replace(" ", "") == f.replace(" ", ""):
        return 1.0
    score = SequenceMatcher(None, w, f).ratio()
    if len(w) > 3 and (f.startswith(w + " and ") or w.startswith(f + " and ")):
        score = max(score, 0.92)
    return score


def score_match(want: dict, artist: str, album: str, year: int | None = None, tracks: int | None = None) -> float:
    """0 to 1. Anything under GOOD_ENOUGH is treated as not found."""
    artist_score = artist_closeness(want["artist"], artist)
    if artist_score < 0.74:
        return 0.0
    base = closeness(base_name(want["album"]), base_name(album))
    full = closeness(SET_SUFFIX.sub("", want["album"]), album)
    if max(base, full) < 0.72:
        return 0.0
    score = 0.3 * artist_score + 0.55 * max(base, full) + 0.15 * full

    # "Greatest Hits" is not "Greatest Hits II".
    wanted_name = SET_SUFFIX.sub("", want["album"])
    if numbers_in(base_name(wanted_name)) != numbers_in(base_name(album)):
        score -= 0.25
    wanted_words = set(simplify(want["album"]).split())
    found_words = set(simplify(album).split())
    if (found_words - wanted_words) & VERSION_WORDS:
        score -= 0.30
    if (wanted_words - found_words) & {"live", "unplugged", "remixes"}:
        score -= 0.10
    if (found_words - wanted_words) & EDITION_WORDS:
        score -= 0.03
    if tracks is not None and tracks < 5:
        score -= 0.30
    if want.get("year") and year and abs(want["year"] - year) > 1:
        score -= 0.12  # enough to pick between two albums called "Seal"
    return max(0.0, min(1.0, score))


# --------------------------------------------------------- the two websites

class Site:
    pause = 0.0
    cooldown = 60.0

    def __init__(self, session):
        self.session = session
        self.last_call = 0.0
        self.resting_until = 0.0

    def get(self, url: str, params: dict | None = None) -> dict:
        if time.monotonic() < self.resting_until:
            raise Busy("still waiting after being asked to slow down")
        wait = self.last_call + self.pause - time.monotonic()
        if wait > 0:
            time.sleep(wait)
        self.last_call = time.monotonic()
        reply = self.session.get(url, params=params, timeout=15)
        if reply.status_code in (403, 429) or reply.status_code >= 500:
            self.resting_until = time.monotonic() + self.cooldown
            raise Busy(f"{reply.status_code} from {url}")
        if reply.status_code == 404:
            return {}
        reply.raise_for_status()
        return reply.json()

    def best(self, want: dict) -> dict | None:
        """Search with both names first, then more loosely for misspellings."""
        for params in self.searches(want):
            ranked = []
            for hit in self.search(params):
                score = score_match(want, hit["artist"], hit["album"], hit.get("year"), hit.get("tracks"))
                if score >= GOOD_ENOUGH:
                    ranked.append((score, hit))
            ranked.sort(key=lambda pair: -pair[0])
            if not ranked:
                continue
            if not want.get("year") or ranked[0][1].get("year"):
                return self.details(ranked[0][1])
            # Same-named albums and no year in the search results: open the
            # closest few and keep the one from the right year.
            opened = []
            for score, hit in ranked[:5]:
                if score < ranked[0][0] - 0.12:
                    break
                album = self.details(hit)
                opened.append((score_match(want, album["artist"], album["album"], album["year"]), album))
            return max(opened, key=lambda pair: pair[0])[1]
        return None


class Deezer(Site):
    name = "Deezer"
    pause = 0.25
    root = "https://api.deezer.com"

    def get(self, url, params=None):
        data = super().get(url, params)
        if isinstance(data, dict) and data.get("error"):
            if data["error"].get("code") == 4:
                self.resting_until = time.monotonic() + 6
                raise Busy("Deezer asked us to slow down")
            return {}
        return data

    def searches(self, want):
        album = base_name(want["album"])
        various = simplify(want["artist"]).startswith("various")
        yield {"q": album if various else f"{want['artist']} {album}", "limit": 50}
        if not various:
            yield {"q": want["artist"], "limit": 100}
            yield {"q": album, "limit": 50}

    def search(self, params):
        for hit in self.get(f"{self.root}/search/album", params).get("data", []):
            if hit.get("record_type") in ("single", "ep"):
                continue
            yield {
                "id": hit["id"],
                "artist": (hit.get("artist") or {}).get("name", ""),
                "album": hit.get("title", ""),
                "tracks": hit.get("nb_tracks"),
                "cover": hit.get("cover_big") or hit.get("cover_xl") or "",
            }

    def details(self, hit):
        album = self.get(f"{self.root}/album/{hit['id']}")
        songs = self.get(f"{self.root}/album/{hit['id']}/tracks", {"limit": 300}).get("data", [])
        genres = ((album.get("genres") or {}).get("data")) or []
        return {
            "source": self.name,
            "artist": hit["artist"],
            "album": hit["album"],
            "cover": hit["cover"],
            "year": year_of(album.get("release_date")),
            "genre": genres[0]["name"] if genres else "",
            "songs": [
                [s.get("title", ""), s.get("disk_number") or 1, s.get("track_position") or i, int(s.get("duration") or 0) * 1000]
                for i, s in enumerate(songs, 1)
            ],
        }


class ITunes(Site):
    name = "iTunes"
    pause = 3.2
    root = "https://itunes.apple.com"

    def searches(self, want):
        album = base_name(want["album"])
        common = {"media": "music", "entity": "album", "country": "US"}
        various = simplify(want["artist"]).startswith("various")
        yield {**common, "term": album if various else f"{want['artist']} {album}", "limit": 50}
        if not various:
            yield {**common, "term": want["artist"], "attribute": "artistTerm", "limit": 200}

    def search(self, params):
        for hit in self.get(f"{self.root}/search", params).get("results", []):
            if hit.get("wrapperType") != "collection":
                continue
            yield {
                "id": hit["collectionId"],
                "artist": hit.get("artistName", ""),
                "album": hit.get("collectionName", ""),
                "tracks": hit.get("trackCount"),
                "year": year_of(hit.get("releaseDate")),
                "genre": hit.get("primaryGenreName", ""),
                "cover": re.sub(r"/\d+x\d+bb\.", "/600x600bb.", hit.get("artworkUrl100", "")),
            }

    def details(self, hit):
        rows = self.get(f"{self.root}/lookup", {"id": hit["id"], "entity": "song", "limit": 200}).get("results", [])
        return {
            "source": self.name,
            **{k: hit[k] for k in ("artist", "album", "cover", "year", "genre")},
            "songs": [
                [r.get("trackName", ""), r.get("discNumber") or 1, r.get("trackNumber") or 0, r.get("trackTimeMillis") or 0]
                for r in rows
                if r.get("wrapperType") == "track" and r.get("kind") == "song"
            ],
        }


def year_of(date: str | None) -> int | None:
    match = re.match(r"(\d{4})", date or "")
    year = int(match.group(1)) if match else 0
    return year if year > 1900 else None


# ------------------------------------------------------ the background helper

class CoverFinder:
    """Works through the discs in the background while the app is being used."""

    def __init__(self, cache_path: Path, session=None, sites=None, rest: float = 60.0):
        self.cache_path = Path(cache_path)
        self.session = session or requests.Session()
        self.session.headers.update({"User-Agent": "HomeCDJukebox/1.0 (personal use)"})
        self.sites = sites or {"deezer": Deezer(self.session), "itunes": ITunes(self.session)}
        self.rest = rest
        self.lock = threading.Lock()
        self.wants: dict[int, dict] = {}
        self.todo: list[int] = []
        self.waiting = False
        self.version = 0
        self.thread: threading.Thread | None = None
        try:
            self.cache = json.loads(self.cache_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            self.cache = {}

    @staticmethod
    def signature(want: dict) -> str:
        return "|".join([simplify(want["artist"]), simplify(want["album"]), str(want.get("year") or "")])

    def request(self, wants: dict[int, dict]) -> None:
        """Say which discs need something. Anything already saved is skipped."""
        with self.lock:
            if wants == self.wants:
                return
            self.wants = dict(wants)
            self.todo = [n for n, want in sorted(wants.items()) if not self._settled(want)]
            self.version += 1
            if self.todo and not (self.thread and self.thread.is_alive()):
                self.thread = threading.Thread(target=self._work, daemon=True, name="cover-finder")
                self.thread.start()

    def _settled(self, want: dict) -> bool:
        entry = self.cache.get(self.signature(want))
        if entry is None:
            return False
        return bool(entry.get("found")) or time.time() - entry.get("at", 0) < TRY_AGAIN_AFTER

    def results(self) -> dict[int, dict]:
        with self.lock:
            out = {}
            for number, want in self.wants.items():
                entry = self.cache.get(self.signature(want))
                if entry and entry.get("found"):
                    out[number] = entry["found"]
            return out

    def status(self) -> dict:
        with self.lock:
            return {"left": len(self.todo), "waiting": self.waiting, "version": self.version}

    # ---------------------------------------------------------------- work

    def _work(self) -> None:
        tries: dict[int, int] = {}
        while True:
            with self.lock:
                if not self.todo:
                    self.thread = None
                    return
                number = self.todo[0]
                want = self.wants[number]
            found, answered, failed = self._look_up(want)

            if not found and failed:
                tries[number] = tries.get(number, 0) + 1
                give_up = answered and tries[number] >= 3
                if not give_up:
                    # Put it at the back of the line. Never saved as "not found".
                    with self.lock:
                        self.waiting = not answered
                        if number in self.todo:
                            self.todo.remove(number)
                            self.todo.append(number)
                    time.sleep(self.rest if not answered else min(self.rest, 1.0))
                    continue

            with self.lock:
                self.waiting = False
                # A half-answered search is looked at again tomorrow.
                at = time.time() - (TRY_AGAIN_AFTER - 24 * 3600 if failed and not found else 0)
                self.cache[self.signature(want)] = {"found": found, "at": int(at)}
                if number in self.todo:
                    self.todo.remove(number)
                self.version += 1
                self._save()

    def _look_up(self, want: dict) -> tuple[dict | None, bool, bool]:
        """Returns (album, did any site answer, did any site fail)."""
        # iTunes gives the release year in its search results, which is the best
        # way to tell two albums with the same name apart (Seal, Weezer).
        order = ("itunes", "deezer") if want.get("year") else ("deezer", "itunes")
        answered = failed = False
        for name in order:
            site = self.sites.get(name)
            if site is None:
                continue
            try:
                found = site.best(want)
            except (requests.RequestException, Busy, ValueError):
                failed = True
                continue
            except Exception as problem:  # an odd reply should not stop the rest
                print(f"Cover finder: {name} sent something unexpected for {want['album']}: {problem!r}")
                answered = True
                continue
            answered = True
            if found and (found["songs"] or not want.get("needs_songs")):
                return found, answered, failed
        return None, answered, failed

    def _save(self) -> None:
        temp = self.cache_path.with_suffix(".tmp")
        temp.write_text(json.dumps(self.cache, ensure_ascii=False), encoding="utf-8")
        os.replace(temp, self.cache_path)
