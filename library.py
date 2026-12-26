"""Turns the CD jukebox spreadsheet into the list of discs the app shows.

The Tracks tab is the main source: every song, artist and album comes from it.
The Albums tab only fills gaps (year, genre, cover link, and the discs that
have no songs listed in Tracks yet).
"""

from __future__ import annotations

import csv
import datetime as dt
import re
import unicodedata
from collections import defaultdict
from pathlib import Path

import openpyxl

SHEET_TRACKS = "Tracks"
SHEET_ALBUMS = "Albums"


# ---------------------------------------------------------------- cell cleanup

def cell_text(cell) -> str:
    """Read a cell the way it was typed.

    Excel turned a few names into numbers and clock times: the band 311, the
    Sugar Ray album "14:59" and the Matchbox Twenty song "3 AM".
    """
    value = cell.value
    if value is None:
        return ""
    if isinstance(value, dt.datetime):
        return value.strftime("%Y-%m-%d")
    if isinstance(value, dt.time):
        if "am/pm" in (cell.number_format or "").lower():
            hour = value.hour % 12 or 12
            suffix = "AM" if value.hour < 12 else "PM"
            minutes = f":{value.minute:02d}" if value.minute else ""
            return f"{hour}{minutes} {suffix}"
        return f"{value.hour}:{value.minute:02d}"
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return str(value).strip()


def cell_int(cell) -> int | None:
    try:
        return int(float(cell.value))
    except (TypeError, ValueError):
        return None


def simplify(text: str) -> str:
    """Lower case, no accents, no punctuation. Used to compare names."""
    text = text.replace("\u00c6", "AE").replace("\u00e6", "ae").replace("\u00f8", "o").replace("\u00d8", "O")
    text = unicodedata.normalize("NFKD", text)
    text = "".join(c for c in text if not unicodedata.combining(c)).lower()
    text = text.replace("$", "s").replace("&", " and ")
    text = re.sub(r"['\u2018\u2019`\u00b4.]", "", text)
    return re.sub(r"[^a-z0-9]+", " ", text).strip()


GENRE_RULES = [
    ("Soundtrack", ("soundtrack",)),
    ("Hip-hop", ("hip hop", "hip-hop", "rap")),
    ("R&B and soul", ("r&b", "soul", "funk")),
    ("Jazz", ("jazz",)),
    ("Country", ("country",)),
    ("Reggae", ("reggae",)),
    ("Dance", ("dance", "electronic", "disco")),
    ("Alternative", ("alternative", "indie", "grunge", "new wave", "punk")),
    ("Hard rock", ("hard rock", "metal")),
    ("Rock", ("rock",)),
    ("Pop", ("pop",)),
    ("Singer-songwriter", ("singer", "folk")),
]


def genre_group(raw: str) -> str:
    """Collapse the sheet's 50-odd genre tags into a dozen shelves."""
    first = (raw or "").split(",")[0].split(";")[0].lower()
    if not first:
        return ""
    for name, words in GENRE_RULES:
        if any(word in first for word in words):
            return name
    return "Other"


# ------------------------------------------------------------ reading the file

def _rows(sheet):
    """Yield each row as {header: cell}, so column order does not matter."""
    rows = sheet.iter_rows()
    try:
        headers = [str(c.value or "").strip() for c in next(rows)]
    except StopIteration:
        return
    for row in rows:
        yield dict(zip(headers, row))


def _find_sheet(book, wanted: str):
    for name in book.sheetnames:
        if name.strip().lower() == wanted.lower():
            return book[name]
    return None


def read_corrections(path: Path) -> dict[int, dict]:
    """Read corrections.csv, which overrides the spreadsheet for single discs."""
    if not path.exists():
        return {}
    fixes: dict[int, dict] = {}
    with open(path, encoding="utf-8-sig", newline="") as handle:
        for row in csv.DictReader(handle):
            row = {(k or "").strip(): (v or "").strip() for k, v in row.items() if k}
            if not row.get("CD Number", "").isdigit():
                continue
            fixes[int(row["CD Number"])] = {
                "artist": row.get("Artist", ""),
                "album": row.get("Album", ""),
                "year": int(row["Year"]) if row.get("Year", "").isdigit() else None,
                "set_disc": int(row["Set Disc"]) if row.get("Set Disc", "").isdigit() else None,
                "wrong_songs": row.get("Wrong Songs In Sheet", "").lower() in ("yes", "y", "true"),
                "cover": row.get("Cover URL", ""),
                "search_album": row.get("Search Album", ""),
            }
    return fixes


def usable_cover(url: str) -> str:
    """Keep links to pictures. The sheet also has links to Discogs web pages."""
    if url.startswith("https://") and "discogs.com" not in url:
        return url
    return ""


def load_library(workbook_path: Path, corrections_path: Path | None = None) -> list[dict]:
    book = openpyxl.load_workbook(workbook_path, data_only=True)
    tracks_sheet = _find_sheet(book, SHEET_TRACKS)
    if tracks_sheet is None:
        raise ValueError(f'The spreadsheet has no tab called "{SHEET_TRACKS}".')

    fixes = read_corrections(corrections_path) if corrections_path else {}

    # 1. Songs, from the Tracks tab.
    songs: dict[int, list] = defaultdict(list)
    names: dict[int, tuple[str, str]] = {}
    for row in _rows(tracks_sheet):
        number = cell_int(row["CD Number"]) if "CD Number" in row else None
        title = cell_text(row["Title"]) if "Title" in row else ""
        if number is None or not title:
            continue
        names.setdefault(number, (cell_text(row["Artist"]), cell_text(row["Album"])))
        part = cell_int(row["Disc"]) if "Disc" in row else None
        track = cell_int(row["Track"]) if "Track" in row else None
        length = cell_int(row["Length (ms)"]) if "Length (ms)" in row else None
        songs[number].append([title, part or 1, track or len(songs[number]) + 1, length or 0])

    # 2. Extra details, from the Albums tab. The app still works without it.
    details: dict[int, dict] = {}
    albums_sheet = _find_sheet(book, SHEET_ALBUMS)
    if albums_sheet is not None:
        for row in _rows(albums_sheet):
            number = cell_int(row["CD Number"]) if "CD Number" in row else None
            if number is None:
                continue

            def get(header):
                return cell_text(row[header]) if header in row else ""

            details[number] = {
                "artist": get("Artist"),
                "album": get("Album"),
                "year": cell_int(row["Year"]) if "Year" in row else None,
                "genre": get("Genre"),
                "cover": usable_cover(get("Cover URL")),
                "typed_artist": get("Artist as entered"),
                "typed_album": get("Album as entered"),
            }

    # 3. One entry per disc in the changer.
    repeated = defaultdict(list)
    for number, (artist, album) in names.items():
        repeated[(simplify(artist), simplify(album))].append(number)

    discs = []
    for number in sorted(set(names) | {n for n, d in details.items() if d["artist"] or d["album"]}):
        info = details.get(number, {})
        fix = fixes.get(number, {})
        sheet_artist, sheet_album = names.get(number, ("", ""))
        artist = fix.get("artist") or sheet_artist or info.get("artist", "")
        album = fix.get("album") or sheet_album or info.get("album", "")

        # Two slots holding "30 Greatest Hits" are Disc 1 and Disc 2 of a set.
        # The name typed in originally says which is which.
        twins = repeated.get((simplify(sheet_artist), simplify(sheet_album)), [])
        if len(twins) > 1 and not fix.get("album") and info.get("typed_album"):
            album = info["typed_album"]

        disc_songs = sorted(songs.get(number, []), key=lambda s: (s[1], s[2]))
        named_disc = re.search(r"\bdisc (\d)$", album, re.I)
        set_disc = fix.get("set_disc") or (int(named_disc.group(1)) if named_disc else None)
        whole_set = bool(set_disc and len(twins) > 1 and len({s[1] for s in disc_songs}) == 1)
        if set_disc and len({s[1] for s in disc_songs}) > 1:
            disc_songs = [[s[0], 1, s[2], s[3]] for s in disc_songs if s[1] == set_disc]

        wrong = bool(fix.get("wrong_songs") and disc_songs)
        discs.append({
            "n": number,
            "artist": artist or "Unknown artist",
            "album": album,
            "year": fix.get("year") or (None if wrong else info.get("year")),
            "genre": "" if wrong else genre_group(info.get("genre", "")),
            "cover": fix.get("cover") or ("" if wrong else info.get("cover", "")),
            "songs": disc_songs,
            "from": "sheet" if disc_songs else "none",
            # What the Tracks tab called it, when that is a different album.
            "sheet_album": sheet_album if wrong else "",
            # Other names the disc should be findable under.
            "also": f"{info.get('typed_artist', '')} {info.get('typed_album', '')}".strip(),
            # Two slots share one song list and the sheet does not say which is which.
            "whole_set": whole_set,
            "set_disc": set_disc,
            "wrong_songs": wrong,
            "search_album": fix.get("search_album") or album,
        })
    return discs


# ----------------------------------------------------- adding what is online

def lookup_list(discs: list[dict]) -> dict[int, dict]:
    """The discs that still need a cover, a song list, or both."""
    wants = {}
    for disc in discs:
        if not disc["album"]:
            continue
        needs_songs = not disc["songs"] or disc["wrong_songs"]
        if needs_songs or not disc["cover"]:
            wants[disc["n"]] = {
                "artist": disc["artist"],
                "album": disc["search_album"],
                "year": disc["year"] if disc["wrong_songs"] else None,
                "needs_songs": needs_songs,
            }
    return wants


def apply_online(discs: list[dict], found: dict[int, dict]) -> list[dict]:
    """Fill gaps with what the cover finder brought back. The sheet wins ties."""
    merged = []
    for disc in discs:
        extra = found.get(disc["n"])
        if extra:
            disc = dict(disc)
            disc["cover"] = disc["cover"] or extra.get("cover", "")
            disc["year"] = disc["year"] or extra.get("year")
            disc["genre"] = disc["genre"] or genre_group(extra.get("genre", ""))
            songs = extra.get("songs") or []
            if songs and (not disc["songs"] or disc["wrong_songs"]):
                parts = {s[1] for s in songs}
                if disc["set_disc"] in parts and len(parts) > 1:
                    songs = [[s[0], 1, s[2], s[3]] for s in songs if s[1] == disc["set_disc"]]
                disc["songs"] = songs
                disc["from"] = "online"
        merged.append(disc)
    return merged


def for_browser(discs: list[dict]) -> list[dict]:
    """Only the fields the screens use."""
    keep = ("n", "artist", "album", "year", "genre", "cover", "songs", "from", "sheet_album", "whole_set", "also")
    return [{k: d[k] for k in keep} for d in discs]
