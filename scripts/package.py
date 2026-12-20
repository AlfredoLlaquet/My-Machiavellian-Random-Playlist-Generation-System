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
    "extension/connection.js", "extension/collection.js", "extension/imports.js",
    "extension/diagnostics.js", "extension/report-messages.js",
    "extension/actions.js", "extension/cores.js", "extension/icons/LICENSE.txt",
    "native/install.py", "native/host.py", "native/database.py", "native/imports.py", "native/actions.py",
]
FILES.extend(f"extension/icons/{name}.svg" for name in (
    "library", "list-plus", "shuffle", "users", "copy-minus", "heart",
    "activity", "circle-check", "circle-x", "triangle-alert",
))
START = """MMRPGS {version} for Firefox

Extract the entire folder and keep it. The extension runs from this folder.
On FreeBSD 15.1, install python311 and py311-sqlite3 if needed. Open a terminal
in the extracted MMRPGS-{version} folder. As your usual desktop user, run

    python3.11 native/install.py

To put the collection somewhere other than ~/MMRPGS, use this command instead
and replace the example folder with your own.

    python3.11 native/install.py --directory "$HOME/Music/Collection"

You only need to run the installer once per version. Firefox starts the helper.
When updating from 3.0.0, close the old dashboard first and install the new
helper as above. It will keep the existing database and folder setting.
Remove the old temporary extension or restart Firefox before loading this one.

Each time you start Firefox, open about:debugging#/runtime/this-firefox
and choose Load Temporary Add-on. Select extension/manifest.json inside the
extracted folder. Open https://music.youtube.com/ and select your account.
Click the MMRPGS record icon in the Extensions menu or on the toolbar.
Leave that Music tab open while using the dashboard.

The first time, choose Refresh entire collection in Collection.
After that, MMRPGS uses your local copy until you request a refresh.
Open Add Songs to resume an interrupted artist scan or the last additions.
If Music cannot confirm that it returned every playlist, MMRPGS keeps the
playlists it found and any previously saved ones. Read the warning when done.
After a warning or error you can copy the diagnostic report or save it as
a text file. Latest diagnostic report opens the last one for this account.

Read the full instructions, including how to recover from an interrupted edit,
at https://github.com/AlfredoLlaquet/My-Machiavellian-Random-Playlist-Generation-System
"""


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="Verify every member and the published checksum.")
    args = parser.parse_args()
    version = json.loads((ROOT / "extension/manifest.json").read_text())["version"]
    if not re.fullmatch(r"\d+\.\d+\.\d+", version):
        raise SystemExit("Set the three numeric parts of the extension version before packaging.")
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
