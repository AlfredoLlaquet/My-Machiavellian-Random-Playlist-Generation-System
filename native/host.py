"""Exchange length-prefixed UTF-8 messages over Firefox's private native connection."""

import json
import os
from pathlib import Path
import sqlite3
import struct
import sys


HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))  # The installer starts Python in isolated mode.
from database import Database


LENGTH = struct.Struct("=I")
VERSION = "3.0.3"
MAX_REQUEST = 64 * 1024 * 1024
MAX_REPLY = 950 * 1024


class ReplyTooLarge(ValueError):
    """Firefox needs this result in several messages."""


def encode(reply):
    body = json.dumps(reply, separators=(",", ":"), ensure_ascii=False, allow_nan=False).encode()
    if len(body) > MAX_REPLY:
        raise ReplyTooLarge("The reply is too large for one Firefox message.")
    return LENGTH.pack(len(body)) + body


def success(identifier, result):
    """Send ordinary results in one message, even on a large collection."""
    try:
        return (encode({"id": identifier, "ok": True, "result": result}),)
    except ReplyTooLarge:
        pass
    # Split the serialized result at Unicode character boundaries. Even if
    # every character needs six bytes of escaping, one part fits in Firefox.
    text = json.dumps(result, separators=(",", ":"), ensure_ascii=False, allow_nan=False)
    size = 150_000
    count = (len(text) + size - 1) // size
    return (encode({"id": identifier, "ok": True, "part": index, "parts": count,
                    "text": text[start:start + size]})
            for index, start in enumerate(range(0, len(text), size)))


def failure(identifier, message, error):
    """Keep local paths, private collection data and Python tracebacks out of reports."""
    detail = {"type": type(error).__name__}
    trace = error.__traceback__
    while trace:
        code = trace.tb_frame.f_code
        name = Path(code.co_filename).name
        if name in {"host.py", "database.py", "actions.py", "imports.py", "albums.py"}:
            detail["source"] = f"{name}:{trace.tb_lineno}"
            # Only literal messages from this helper may appear in the report.
            if type(error) is ValueError and message in code.co_consts:
                detail["explanation"] = message
        trace = trace.tb_next
    if isinstance(error, sqlite3.Error):
        detail["sqlite"] = getattr(error, "sqlite_errorcode", None)
    if isinstance(error, OSError):
        detail["system"] = error.errno
    return encode({"id": identifier, "ok": False, "error": message, "diagnostic": detail})


def serve(directory, source, destination):
    database = None
    account = None
    try:
        while True:
            header = source.read(LENGTH.size)
            if len(header) != LENGTH.size:
                break
            length, = LENGTH.unpack(header)
            if not 0 < length <= MAX_REQUEST:
                break
            body = source.read(length)
            if len(body) != length:
                break
            identifier = None
            try:
                request = json.loads(body)
                if not isinstance(request, dict) or type(request.get("id")) is not int:
                    raise ValueError("The extension sent an unreadable request.")
                identifier = request["id"]
                if not 0 <= identifier <= 2**53 - 1:
                    identifier = None
                    raise ValueError("The extension sent an invalid request number.")
                # Check both programs before opening or upgrading any collection.
                if request.get("version") != VERSION:
                    raise ValueError("Install the helper and load the extension from the same MMRPGS download.")
                if database is not None and request.get("account") != account:
                    raise ValueError("The account changed. Reopen MMRPGS for the selected account.")
                if request.get("op") == "helper.version":
                    result = {"version": VERSION}
                else:
                    if database is None:
                        account = request.get("account")
                        database = Database(directory, account)
                    result = database.call(request.get("op"), request.get("data", {}))
                replies = success(identifier, result)
            except (UnicodeError, RecursionError, json.JSONDecodeError) as error:
                replies = (failure(identifier, "The message could not be decoded.", error),)
            except ValueError as error:
                message = str(error)[:1500].encode("utf-8", "replace").decode()
                replies = (failure(identifier, message, error),)
            except (sqlite3.Error, OSError) as error:
                replies = (failure(identifier, f"The helper could not use the collection on disk. {error}", error),)
            except Exception as error:
                # The request may contain private collection data. Never print it to Firefox.
                replies = (failure(identifier, "The helper could not process this request. Check the helper version.", error),)
            for reply in replies:
                destination.write(reply)
            destination.flush()
    finally:
        if database is not None:
            database.close()


if __name__ == "__main__":
    os.umask(0o077)
    if len(sys.argv) > 2 and sys.argv[2] != "mmrpgs@thecrumbs.org":
        sys.exit("Only the MMRPGS extension can start this helper.")
    settings = json.loads((HERE.parent / "settings.json").read_text(encoding="utf-8"))
    try:
        serve(Path(settings["directory"]), sys.stdin.buffer, sys.stdout.buffer)
    except BrokenPipeError:
        pass
