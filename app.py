"""CD Jukebox: find the disc number for any song or album in the changer.

Run it with:  streamlit run app.py
"""

from pathlib import Path

import streamlit as st
import streamlit.components.v1 as components

from covers import CoverFinder
from folders import FolderStore
from library import apply_online, for_browser, load_library, lookup_list

HERE = Path(__file__).parent
WORKBOOK = HERE / "CD_Juke_Box.xlsx"
CORRECTIONS = HERE / "corrections.csv"

st.set_page_config(page_title="CD Jukebox", page_icon=str(HERE / "frontend" / "icon.png"), layout="wide")

# The screens fill the whole window, so Streamlit's own margins are removed.
st.markdown(
    """
    <style>
      header, footer, [data-testid="stToolbar"], [data-testid="stStatusWidget"] { display: none !important; }
      .stApp, .stMain { background: #000 !important; overflow: hidden !important; }
      .block-container, [data-testid="stMainBlockContainer"] { padding: 0 !important; max-width: none !important; }
      [data-stale] { opacity: 1 !important; transition: none !important; }
      iframe { position: fixed; inset: 0; width: 100vw !important; height: 100vh !important; height: 100dvh !important; border: 0; z-index: 10; }
    </style>
    """,
    unsafe_allow_html=True,
)

jukebox = components.declare_component("jukebox", path=str(HERE / "frontend"))


@st.cache_data(show_spinner="Reading the spreadsheet")
def read_library(workbook_changed: float, corrections_changed: float) -> list[dict]:
    """Read again only when one of the two files has been saved."""
    return load_library(WORKBOOK, CORRECTIONS)


@st.cache_resource
def get_folders() -> FolderStore:
    return FolderStore(HERE / "folders.json")


@st.cache_resource
def get_finder() -> CoverFinder:
    return CoverFinder(HERE / "found_online.json")


def changed(path: Path) -> float:
    return path.stat().st_mtime if path.exists() else 0.0


try:
    discs = read_library(changed(WORKBOOK), changed(CORRECTIONS))
except FileNotFoundError:
    st.error(f"Put the spreadsheet in the same folder as this app and name it {WORKBOOK.name}, then refresh this page.")
    st.stop()
except PermissionError:
    st.error("The spreadsheet is open in Excel. Close it there, then refresh this page.")
    st.stop()

folders = get_folders()
finder = get_finder()
finder.request(lookup_list(discs))


def save_changes(message) -> int:
    """Save hearts and folder edits sent by the screens."""
    if not isinstance(message, dict):
        return 0
    return folders.apply(message.get("client", ""), message.get("ops", []))


message = st.session_state.get("jukebox")
save_changes(message)

status = finder.status()
reply = jukebox(
    catalog=for_browser(apply_online(discs, finder.results())),
    version=f"{changed(WORKBOOK)}-{changed(CORRECTIONS)}-{status['version']}",
    folders=folders.snapshot(),
    saved=folders.last_seen(message.get("client", "")) if isinstance(message, dict) else 0,
    lookup=status,
    key="jukebox",
    default=None,
)
if save_changes(reply):
    st.rerun()
