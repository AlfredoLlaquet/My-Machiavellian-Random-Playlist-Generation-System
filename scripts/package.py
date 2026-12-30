"""Build the ready-to-load Firefox extension and its companion helper, or check the shipped copy."""

import argparse
import hashlib
import json
from pathlib import Path
import re
import zipfile


ROOT = Path(__file__).resolve().parents[1]
FILES = [
    "LICENSE",
    "extension/manifest.json", "extension/record.svg", "extension/background.js",
    "extension/app.html", "extension/app.js", "extension/app.css", "extension/music.js",
    "extension/connection.js", "extension/collection.js", "extension/imports.js", "extension/artist-search.js", "extension/import-progress.js",
    "extension/diagnostics.js", "extension/report-messages.js", "extension/albums.js",
    "extension/actions.js", "extension/playlist-check.js", "extension/ratings.js", "extension/cores.js", "extension/icons/LICENSE.txt",
    "native/install.py", "native/host.py", "native/database.py", "native/imports.py", "native/actions.py",
    "native/albums.py",
]
FILES.extend(f"extension/icons/{name}.svg" for name in (
    "library", "list-plus", "shuffle", "users", "copy-minus", "heart",
    "activity", "circle-check", "circle-x", "pause", "circle-stop",
))
START = """MMRPGS {version} for Firefox

Install the helper once per version

Close any open MMRPGS dashboards before updating. Extract the entire ZIP
into its own folder. Keep the MMRPGS-{version} folder. Firefox loads the
extension from there.

On FreeBSD and Linux, use Firefox 128 or later and Python 3.11 or later
with SQLite 3.26 or later. On a supported release of FreeBSD 14.x or 15.x, open a
terminal as root and install any missing packages.

    pkg install firefox python311 py311-sqlite3

On Linux, see the Linux section of the README linked below for package
commands. Use python3 in place of python3.11 below if that is the name
of your Python 3.11 or newer interpreter.

Use your ordinary desktop login. Open a terminal in MMRPGS-{version},
the folder containing START-HERE.txt, extension and native. Run

    python3.11 native/install.py

The installer prints the helper and collection locations. When updating,
omit --directory to keep your current collection folder. On first opening
an older database, the helper makes a safety copy before converting it.
Allow room for the extra copy on disk.

For a new installation, the default collection folder is ~/MMRPGS. To
choose a different folder, replace the example path and run this command
instead of the one above. Changing folders does not move an old collection.

    python3.11 native/install.py --directory "$HOME/Music/Collection"

Open the dashboard each time you start Firefox

1. Enter about:debugging#/runtime/this-firefox in the Firefox address bar.
   If a previous MMRPGS version is still listed under Temporary Extensions,
   click Remove beside that version.
2. Choose Load Temporary Add-on and select extension/manifest.json in
   MMRPGS-{version}.
3. Open https://music.youtube.com/ and select the account you want to use.
   When Music has loaded, click the MMRPGS record icon on the Firefox
   toolbar or in the Extensions menu. Firefox opens the dashboard in
   another tab and starts the helper automatically.

You can close the terminal. Leave both tabs open and the computer awake
while MMRPGS works. Closing Firefox stops the work. The saved results
stay on your computer. Repeat steps 1 through 3 after restarting Firefox.

Read your numbered playlists

In Collection, check Allow changes to the collection. For a first
read, choose Refresh entire collection and confirm your choice.
MMRPGS recognizes names such as Alfredo's __I__ and Alfredo's __II__.
Leave Read album credits for List Artists checked to include the credits.
Reading them can take hours. Clear the checkbox to read them later.

Already have a collection? MMRPGS uses your saved songs. You can pick up
unfinished work without starting a new refresh. If an older refresh did
not save your album choice, choose whether to read credits before resuming.
A refresh, a playlist address, missing credits and a backup restore all
need permission and confirmation. Reopening or reconnecting starts
locked. You can still search, back up, delete a backup or end a refresh.

Back up now is optional. In Database and backups, choose a copy by its
local date and time. Delete backup permanently removes the selected copy
after you confirm the filename. The current collection stays in place.

Add Songs

Choose Add missing songs once. As soon as Add Songs identifies a selected
artist, it reads that artist's releases and can add songs credited to
that channel. It checks credits that give only a name after looking up
all the artists. Two different artists can share a name.

A message beside the results does not stop Add Songs from using an
exact artist match. If two searches return only a message, Add Songs
checks the general search results for an artist with the same name.
Both searches use the country setting in your YouTube Music tab.

If a missing page could hide another artist with the same name, Add
Songs retries the search. If the only lookup fails, Add Songs keeps your
previous scan. Resume Add Songs gives the saved name up to three more
attempts, even if an earlier version stopped looking it up.

Add Songs keeps usable entries when a link or track is missing. The progress
panel shows how many songs Music has confirmed. Copy entire log includes
the whole current run, including artist and playlist names.

To finish a stopped request from an earlier version, choose Resume Add
Songs. Add Songs reuses the saved releases and compares the songs with
your local collection. For a completed scan with songs still waiting,
choose Resume additions. If Music may have accepted an edit, check that
edit in Add Songs before continuing.

Making a random playlist

Random Songs suggests Music Taste YYYY-MM-DD using your computer's local
date. You can change the name before creating the playlist. A playlist
you resume keeps its saved name.

Choose Create playlist to request 2,000 distinct songs in a private
playlist. At 0.15%, each artist can appear on at most three songs,
including guest appearances. At 0.10%, the maximum is two. Edit either
field to see the new maximum. If the initial draw cannot meet the limit,
MMRPGS reports the shortfall and creates no playlist.

Random Songs asks YouTube Music for your ratings before it adds each
group of songs. It tries to replace songs you disliked. If Music leaves
out a rating or the check fails, Random Songs keeps the song. You do
not need to refresh the collection or turn on playback checks.

Random Songs checks the playlist in any order. If Music uses a different
video ID, MMRPGS accepts the song when the title and artists match and
the durations differ by no more than 15 seconds.

Music can take a moment to show the new playlist. Random Songs waits
and checks again automatically. If the playlist is still unavailable,
choose Finish saved playlist later. If songs are missing, unexpected or
repeated, MMRPGS lists the counts and keeps your selection. Open playlist
takes you to the playlist in YouTube Music.

If the creation reply went missing, find the playlist in Music, paste
its address and choose Check this listening playlist. Create saved
playlist is available only if the request was refused or never sent.

Listing artists

List Artists counts songs on your computer. To subscribe to artists who
meet the minimum, select Subscribe to qualifying artists on YouTube Music
before choosing List artists. The checkbox starts clear.

Following a long run

Add Songs, Random Songs, artist subscriptions, automatic duplicate
removal and Like Songs show live counts and a private operation log.
Pause scrolling holds your place while work continues. Show latest
returns to the newest line. Copy entire log includes the whole run.
Use the diagnostic report to share an error without private details.

If a playlist fails

While the dashboard shows progress or an automatic wait, let it work.
MMRPGS saves each complete playlist, keeps earlier copies when a read
fails and retries temporary failures. Even if several reads fail, the
requested album work starts after the first pass through the playlists.
An incomplete library list leaves previously saved playlists in place.

Pause and Resume control the current run. Cancel stops the run and keeps
your progress. When the run stops, open Collection. Resume refresh retries
unfinished playlists and continues any requested credits. Read missing
album credits works separately without reading playlists. End refresh
discards the remaining refresh instructions and keeps completed results.

During a run, click Latest diagnostic report in the sidebar to see
which requests are still waiting for an answer. Close the preview and
open it again to see the latest progress. After a warning, cancellation
or error, click View report. Use Copy diagnostic report or Save diagnostic
report as a text file before reconnecting if the helper stopped answering.
For Add Songs, the report shows which search attempts failed, where
messages appeared and how many exact matches had profile links. The
private operation log can also show the words YouTube Music displayed.
MMRPGS sends nothing automatically.

For the five tools and their recovery controls, see the full guide at
https://github.com/AlfredoLlaquet/My-Machiavellian-Random-Playlist-Generation-System/blob/v{version}/README.md
"""


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="Verify every member and the published checksum.")
    args = parser.parse_args()
    version = json.loads((ROOT / "extension/manifest.json").read_text())["version"]
    if not re.fullmatch(r"\d+\.\d+\.\d+", version):
        raise SystemExit("Set the three numeric parts of the extension version before packaging.")
    helper = (ROOT / "native/host.py").read_text(encoding="utf-8")
    if re.findall(r'^VERSION = "([^"]+)"$', helper, re.MULTILINE) != [version]:
        raise SystemExit("Set the same version in native/host.py and extension/manifest.json.")
    folder = f"MMRPGS-{version}"
    path = ROOT / "installers" / (folder + ".zip")
    checksum = path.with_suffix(".zip.sha256")
    files = {f"{folder}/{name}": (ROOT / name).read_bytes() for name in FILES}
    files[f"{folder}/START-HERE.txt"] = START.format(version=version).encode()
    if not args.check:
        with zipfile.ZipFile(path, "w") as archive:
            for name in sorted(files):
                info = zipfile.ZipInfo(name, (2026, 1, 1, 0, 0, 0))
                info.create_system = 3
                info.external_attr = 0o100644 << 16
                archive.writestr(info, files[name], compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)
    with zipfile.ZipFile(path) as archive:
        if archive.namelist() != sorted(files) or archive.testzip() is not None:
            raise SystemExit(f"Unexpected files or damaged data in {path.name}.")
        for name, data in files.items():
            if archive.read(name) != data:
                raise SystemExit(f"Rebuild {path.name}. The bundled copy of {name} has changed.")
    digest = hashlib.sha256(path.read_bytes()).hexdigest() + "  " + path.name + "\n"
    if not args.check:
        checksum.write_bytes(digest.encode())
    if checksum.read_bytes() != digest.encode():
        raise SystemExit(f"The digest in {checksum.name} does not match the archive.")
    print("Verified", len(files), "files.", digest.strip())


if __name__ == "__main__":
    main()
