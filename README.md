# CD Jukebox

Find the disc number for any song, album or artist in the 400-disc changer.

## Start it

You need Python 3.11 or newer (python.org).

- Windows: double-click `Start Jukebox.bat`
- Mac: right-click `Start Jukebox.command`, choose Open
- Or in a terminal, from this folder:

      pip install -r requirements.txt
      streamlit run app.py

The first start installs what it needs and takes longer. The app then opens in the browser.

To use it on a phone, keep the app running on the computer, join the same Wi-Fi, and open the "Network URL" shown in the black window.

## Covers and missing songs

Most covers use the links already in the spreadsheet. The first time the app runs it looks up the rest on Deezer and iTunes in the background, along with song lists for discs that have none. It says how many are left at the bottom of the left column. Results are saved in `found_online.json`, so this happens once. Any disc with no cover gets a plain sleeve with its name on it.

## Adding or moving CDs

1. Open `CD_Juke_Box.xlsx` and edit the Tracks tab: one row per song, with the CD Number.
2. If you do not want to type the songs, add only the artist and album in the Albums tab. The app looks the songs up.
3. Save, close Excel, and refresh the page.

## Fixing one disc

`corrections.csv` overrides the spreadsheet for single discs. Open it in Excel.

| Column | What it does |
| --- | --- |
| CD Number | The slot to fix |
| Artist, Album, Year | The right details |
| Set Disc | Which CD of a set is in this slot |
| Search Album | Name to look up online, if different from Album |
| Wrong Songs In Sheet | `yes` replaces the spreadsheet's songs with the list found online |
| Cover URL | A link to a picture, for discs like the wedding CD |
| Why | A note for you. The app ignores it |

Delete a row to go back to what the spreadsheet says.

## Files

| File | What it is |
| --- | --- |
| `app.py` | The Streamlit app |
| `library.py` | Reads the spreadsheet |
| `covers.py` | Finds covers and song lists online |
| `folders.py` | Saves Favorites and folders |
| `frontend/` | The screens (HTML, CSS, JavaScript) |
| `folders.json` | Your saved folders. Appears after the first heart. Back this one up |

If you put this on Streamlit Community Cloud, `folders.json` is erased whenever the app restarts there. Running it at home keeps it.
