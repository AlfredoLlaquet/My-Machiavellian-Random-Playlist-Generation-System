"""Install the local MMRPGS helper for the current Firefox user on FreeBSD or Linux."""

import argparse
import json
import os
from pathlib import Path
import shlex
import sys
import tempfile


HOST = "org.thecrumbs.mmrpgs"
ADDON = "mmrpgs@thecrumbs.org"
SOURCE = Path(__file__).resolve().parent
MODULES = ("host.py", "database.py", "imports.py", "actions.py")


def write_file(path, content, mode=0o600):
    """Replace only a complete file, even when updating an existing installation."""
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as handle:
        temporary = Path(handle.name)
        try:
            handle.write(content)
            handle.flush()
            temporary.chmod(mode)
            temporary.replace(path)
        finally:
            temporary.unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    options = parser.add_mutually_exclusive_group()
    options.add_argument("--directory", type=Path,
                         help="Folder for the account databases. The default is ~/MMRPGS.")
    options.add_argument("--uninstall", action="store_true",
                         help="Remove the local program. Keep all collections and backups.")
    args = parser.parse_args()
    os.umask(0o077)
    home = Path.home()
    installation = home / ".local/share/mmrpgs/host"
    manifest = home / ".mozilla/native-messaging-hosts" / (HOST + ".json")
    launcher = installation / "start"
    configuration = installation / "settings.json"
    if args.uninstall:
        manifest.unlink(missing_ok=True)
        for path in (launcher, configuration, *(installation / name for name in MODULES)):
            path.unlink(missing_ok=True)
        print("The MMRPGS helper was removed. Your collections and backups are unchanged.")
        return

    if sys.version_info < (3, 11):
        sys.exit("Install the helper with Python 3.11 or later.")
    try:
        import sqlite3
    except ImportError:
        sys.exit("This Python installation needs SQLite support. On FreeBSD, install "
                 f"py{sys.version_info.major}{sys.version_info.minor}-sqlite3 and try again.")
    if sqlite3.sqlite_version_info < (3, 26, 0):
        sys.exit("This Python installation needs SQLite 3.26 or later.")

    if args.directory:
        directory = args.directory.expanduser().resolve()
    elif configuration.exists():
        directory = Path(json.loads(configuration.read_text(encoding="utf-8"))["directory"])
    else:
        directory = home / "MMRPGS"
    directory.mkdir(parents=True, exist_ok=True)
    installation.mkdir(parents=True, exist_ok=True)
    manifest.parent.mkdir(parents=True, exist_ok=True)
    modules = {name: (SOURCE / name).read_bytes() for name in MODULES}
    for name, content in modules.items():
        compile(content, str(SOURCE / name), "exec")
    for name, content in modules.items():
        write_file(installation / name, content)
    write_file(configuration, json.dumps({"directory": str(directory)}).encode())
    command = shlex.join([sys.executable, "-IB", str(installation / "host.py")])
    write_file(launcher, ('#!/bin/sh\nexec ' + command + ' "$@"\n').encode(), 0o700)
    write_file(manifest, json.dumps({
        "name": HOST,
        "type": "stdio",
        "path": str(launcher),
        "description": "Open the saved YouTube Music collection for MMRPGS.",
        "allowed_extensions": [ADDON],
    }, indent=2).encode())
    print(f"Installed the MMRPGS helper in {installation}.")
    print(f"Firefox will start the helper automatically. Collections will be stored in {directory}.")


if __name__ == "__main__":
    try:
        main()
    except (OSError, KeyError, ValueError, SyntaxError) as error:
        sys.exit(f"Could not finish setting up the MMRPGS helper. {error}")
