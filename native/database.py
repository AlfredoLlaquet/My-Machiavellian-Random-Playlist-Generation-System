"""Store the selected Music account's collection and resumable work on disk."""

from collections import defaultdict
from contextlib import contextmanager
from datetime import datetime, timezone
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import tempfile
import unicodedata


SCHEMA_VERSION = 1
PLAYLIST_ID = re.compile(r"[A-Za-z0-9_-]{2,150}")
VIDEO_ID = re.compile(r"[A-Za-z0-9_-]{11}")
TITLE = re.compile(r"[ _]*Alfredo's *__(?P<numeral>[IVXLCDM]+)__")
RATINGS = {"unknown": 0, "unrated": 1, "like": 2, "dislike": 3}
BACKUP = re.compile(r"MMRPGS-\d{8}-\d{6}-\d{6}\.sqlite")


def roman(number):
    if type(number) is not int or not 1 <= number <= 3999:
        raise ValueError("The playlist number must be between 1 and 3,999.")
    result = ""
    for value, digits in ((1000, "M"), (900, "CM"), (500, "D"), (400, "CD"), (100, "C"),
                          (90, "XC"), (50, "L"), (40, "XL"), (10, "X"), (9, "IX"),
                          (5, "V"), (4, "IV"), (1, "I")):
        quantity, number = divmod(number, value)
        result += digits * quantity
    return result


NUMERALS = {roman(number): number for number in range(1, 4000)}


def playlist_record(value):
    if not isinstance(value, dict) or not PLAYLIST_ID.fullmatch(value.get("id") or ""):
        raise ValueError("The playlist has no usable identifier.")
    title = value.get("title") or ""
    match = TITLE.fullmatch(title)
    number = match and NUMERALS.get(match["numeral"])
    if not number or value.get("number", number) != number:
        raise ValueError("Use a numbered collection playlist, such as Alfredo's __I__.")
    return {"id": value["id"], "title": title, "number": number}


def packed(value):
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False, allow_nan=False)


def folded(value):
    return unicodedata.normalize("NFC", value).casefold()


def credit(value):
    if isinstance(value, dict) and isinstance(value.get("name"), str) and value["name"].strip():
        identifier = value.get("id")
        if isinstance(identifier, str) and identifier.startswith("MPLAUC"):
            identifier = identifier[4:]
        return {"id": identifier if isinstance(identifier, str) and identifier else None,
                "name": value["name"].strip()}
    return None


def number_in(data, key, default, minimum, maximum):
    value = data.get(key, default)
    if type(value) is not int or not minimum <= value <= maximum:
        raise ValueError(f"Choose a {key} between {minimum} and {maximum}.")
    return value


# Entries retain each occurrence, including inaccessible tracks with no video ID.
# Songs merge the credits and ratings of duplicate occurrences. The dense pool
# lets a small random draw visit just the selected slots, even on a cold start.
SCHEMA = """
CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE playlists(
    id TEXT PRIMARY KEY, title TEXT NOT NULL, number INTEGER NOT NULL,
    owned INTEGER NOT NULL DEFAULT 0, complete INTEGER NOT NULL DEFAULT 0,
    count INTEGER NOT NULL DEFAULT 0 CHECK(count BETWEEN 0 AND 5000),
    hidden INTEGER NOT NULL DEFAULT 0 CHECK(hidden BETWEEN 0 AND count),
    revision INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;
CREATE TABLE albums(
    id TEXT PRIMARY KEY, name TEXT NOT NULL, artist TEXT,
    various INTEGER NOT NULL DEFAULT 0, resolved INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;
CREATE INDEX unresolved_albums ON albums(id) WHERE resolved=0;
CREATE TABLE entries(
    entry INTEGER PRIMARY KEY AUTOINCREMENT,
    playlist TEXT NOT NULL REFERENCES playlists(id), position INTEGER NOT NULL,
    video TEXT, token TEXT, removable INTEGER NOT NULL, title TEXT NOT NULL,
    duration TEXT NOT NULL, artists TEXT NOT NULL, album TEXT, owner TEXT,
    available INTEGER NOT NULL, rating TEXT NOT NULL, search TEXT NOT NULL,
    UNIQUE(playlist,position), UNIQUE(playlist,token)
);
CREATE INDEX by_video ON entries(video);
CREATE INDEX by_album ON entries(album) WHERE album IS NOT NULL;
CREATE TABLE songs(
    id TEXT PRIMARY KEY, title TEXT NOT NULL, duration TEXT NOT NULL, artists TEXT NOT NULL,
    album TEXT, owner TEXT, available INTEGER NOT NULL, rating TEXT NOT NULL, copies INTEGER NOT NULL
) WITHOUT ROWID;
CREATE TABLE pool(slot INTEGER PRIMARY KEY, video TEXT NOT NULL UNIQUE);
CREATE TABLE totals(songs INTEGER NOT NULL, albums INTEGER NOT NULL, unresolved INTEGER NOT NULL);
INSERT INTO totals VALUES(0,0,0);
CREATE TRIGGER song_added AFTER INSERT ON songs BEGIN UPDATE totals SET songs=songs+1; END;
CREATE TRIGGER song_removed AFTER DELETE ON songs BEGIN UPDATE totals SET songs=songs-1; END;
CREATE TRIGGER album_added AFTER INSERT ON albums BEGIN
    UPDATE totals SET albums=albums+1, unresolved=unresolved+(1-new.resolved);
END;
CREATE TRIGGER album_removed AFTER DELETE ON albums BEGIN
    UPDATE totals SET albums=albums-1, unresolved=unresolved-(1-old.resolved);
END;
CREATE TRIGGER album_changed AFTER UPDATE OF resolved ON albums WHEN new.resolved!=old.resolved BEGIN
    UPDATE totals SET unresolved=unresolved+old.resolved-new.resolved;
END;
"""


class Database:
    """One helper connection holds the account lock until Firefox disconnects."""

    def __init__(self, directory, account):
        if not isinstance(account, str) or not account.strip() or len(account) > 1024:
            raise ValueError("Sign in to a recognizable YouTube Music account.")
        self.identity = hashlib.sha256(account.encode()).hexdigest()
        self.folder = Path(directory).expanduser().resolve() / self.identity
        self.folder.mkdir(parents=True, mode=0o700, exist_ok=True)
        if self.folder.is_symlink() or self.folder.stat().st_uid != os.getuid():
            raise ValueError("The collection folder must belong to your login account.")
        self.folder.chmod(0o700)
        self.path = self.folder / "MMRPGS.sqlite"
        self.backups = self.folder / "backups"
        self.backups.mkdir(mode=0o700, exist_ok=True)
        if self.path.is_symlink() or self.backups.is_symlink():
            raise ValueError("The collection and backup folder cannot be symbolic links.")
        self.db = None
        self.lock = (self.folder / "session.lock").open("a+b")
        try:
            try:
                fcntl.flock(self.lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise ValueError("This collection is already open. Close the other MMRPGS tab first.") from None
            self.db = sqlite3.connect(self.path, isolation_level=None)
            self.path.chmod(0o600)
            self.db.row_factory = sqlite3.Row
            self.db.execute("PRAGMA foreign_keys=ON")
            self.db.execute("PRAGMA trusted_schema=OFF")
            self.db.execute("PRAGMA recursive_triggers=ON")
            self.db.execute("PRAGMA cache_size=-65536")
            self.db.execute("PRAGMA synchronous=FULL")
            import actions
            import imports
            self.modules = {"actions": actions, "imports": imports}
            if not self.db.execute("SELECT 1 FROM sqlite_master LIMIT 1").fetchone():
                self.db.executescript("BEGIN;\n" + SCHEMA)
                for module in self.modules.values():
                    module.setup(self)
                self.set("identity", self.identity)
                self.db.execute(f"PRAGMA user_version={SCHEMA_VERSION}")
                self.db.commit()
            self._validate(self.db)
        except BaseException:
            self.close()
            raise

    def close(self):
        if self.db is not None:
            self.db.close()
            self.db = None
        self.lock.close()

    def _validate(self, connection):
        if connection.execute("PRAGMA user_version").fetchone()[0] != SCHEMA_VERSION:
            raise ValueError("The saved collection needs a compatible version of the MMRPGS helper.")
        stored = connection.execute("SELECT value FROM settings WHERE key='identity'").fetchone()
        if not stored or stored[0] != packed(self.identity):
            raise ValueError("The saved collection belongs to a different account.")

    @contextmanager
    def _transaction(self):
        if self.db.in_transaction:
            yield
        else:
            with self.db:
                self.db.execute("BEGIN")
                yield

    def get(self, key, default=None):
        row = self.db.execute("SELECT value FROM settings WHERE key=?", (key,)).fetchone()
        return json.loads(row[0]) if row else default

    def set(self, key, value):
        if value is None:
            self.db.execute("DELETE FROM settings WHERE key=?", (key,))
        else:
            self.db.execute("INSERT OR REPLACE INTO settings VALUES(?,?)", (key, packed(value)))

    @property
    def ready(self):
        return bool(self.get("initialized") and not self.get("refresh") and
                    not self.db.execute("SELECT 1 FROM playlists WHERE complete=0 LIMIT 1").fetchone())

    def require_ready(self):
        if not self.ready:
            raise ValueError("Finish reading the collection and any unread playlists in Collection first.")

    def playlists(self):
        return [dict(row) for row in self.db.execute("SELECT * FROM playlists ORDER BY number,id")]

    def playlist(self, identifier):
        row = self.db.execute("SELECT * FROM playlists WHERE id=?", (identifier,)).fetchone()
        return dict(row) if row else None

    def create_playlist(self, record):
        value = playlist_record(record)
        if not record.get("owned") or self.playlist(value["id"]):
            raise ValueError("The new destination must be an editable playlist with a new identifier.")
        self.db.execute("INSERT INTO playlists(id,title,number,owned,complete) VALUES(:id,:title,:number,1,1)", value)

    def contains(self, video):
        return bool(self.db.execute("SELECT 1 FROM songs WHERE id=?", (video,)).fetchone())

    def song(self, video):
        row = self.db.execute("SELECT * FROM songs WHERE id=?", (video,)).fetchone()
        if not row:
            return None
        return {**row, "artists": json.loads(row["artists"]), "owner": json.loads(row["owner"] or "null")}

    def like(self, video):
        with self._transaction():
            row = self.db.execute("SELECT rating FROM songs WHERE id=?", (video,)).fetchone()
            if not row or row[0] not in ("unrated", "like"):
                raise ValueError("Only a known unrated song can be marked as liked.")
            self.db.execute("UPDATE entries SET rating='like' WHERE video=?", (video,))
            self.db.execute("UPDATE songs SET rating='like' WHERE id=?", (video,))

    def remove(self, entry):
        with self._transaction():
            row = self.db.execute("SELECT * FROM entries WHERE entry=?", (entry,)).fetchone()
            if not row or not row["token"] or not row["removable"]:
                raise ValueError("The exact playlist entry cannot be removed.")
            self.db.execute("DELETE FROM entries WHERE entry=?", (entry,))
            self.db.execute("UPDATE playlists SET count=count-1 WHERE id=?", (row["playlist"],))
            self._sync({row["video"]})
            self._discard_unused_albums({row["album"]})

    def append(self, playlist_id, rows):
        with self._transaction():
            playlist = self.playlist(playlist_id)
            if not playlist or not playlist["complete"] or not playlist["owned"]:
                raise ValueError("Choose a saved playlist you can edit.")
            if playlist["count"] + len(rows) > 5000:
                raise ValueError("The songs will not fit in this playlist.")
            self._write(playlist, rows, replace=False)
            return len(rows)

    def _write(self, playlist, rows, replace, hidden=0):
        identifier = playlist["id"]
        changed, old_albums = set(), set()
        if replace:
            for video, album in self.db.execute("SELECT video,album FROM entries WHERE playlist=?", (identifier,)):
                changed.add(video)
                old_albums.add(album)
            self.db.execute("DELETE FROM entries WHERE playlist=?", (identifier,))
            position = 0
        else:
            position = self.db.execute(
                "SELECT coalesce(max(position),0) FROM entries WHERE playlist=?", (identifier,)
            ).fetchone()[0]
        albums, records = {}, []
        for offset, row in enumerate(rows, start=1):
            video = row.get("id") or None
            if not isinstance(video, str) or not VIDEO_ID.fullmatch(video):
                if row.get("available", True):
                    raise ValueError("A track has no usable video identifier.")
                video = None
            rating = row.get("rating") or "unknown"
            if rating not in RATINGS:
                raise ValueError("A saved rating is not recognized.")
            token = row.get("setVideoId") or None
            if not isinstance(token, str) or not re.fullmatch(r"[^\x00-\x20\x7f]{1,512}", token):
                token = None
            removable = bool(playlist["owned"] and token and video and row.get("removable", True))
            artists = [artist for item in row.get("artists") or [] if (artist := credit(item))]
            owner = credit(row.get("owner"))
            album = row.get("album") or {}
            album_id = album.get("id") or None
            title = row.get("title") or ""
            if album_id:
                album_artist = credit(album.get("artist"))
                various = bool(album.get("various"))
                if not albums.get(album_id) or album_artist or various:
                    albums[album_id] = (album_id, album.get("name") or "",
                                        packed(album_artist) if album_artist else None,
                                        various, bool(album_artist or various))
            search = folded("\n".join([title, video or "", album.get("name") or "",
                                        *(artist["name"] for artist in artists)]))
            records.append((identifier, position + offset, video, token, removable, title,
                            row.get("duration") or "", packed(artists), album_id,
                            packed(owner) if owner else None, bool(video and row.get("available", True)),
                            rating, search))
            changed.add(video)

        for album_id, name, artist, various, resolved in albums.values():
            before = self.db.execute("SELECT * FROM albums WHERE id=?", (album_id,)).fetchone()
            if before is None:
                self.db.execute("INSERT INTO albums VALUES(?,?,?,?,?)", albums[album_id])
            elif resolved and (before["artist"], before["various"]) != (artist, various):
                self.db.execute("UPDATE albums SET name=?,artist=?,various=?,resolved=1 WHERE id=?",
                                (name or before["name"], artist, various, album_id))
                changed.update(row[0] for row in self.db.execute("SELECT video FROM entries WHERE album=?", (album_id,)))
        try:
            self.db.executemany("""
                INSERT INTO entries(playlist,position,video,token,removable,title,duration,artists,
                                    album,owner,available,rating,search)
                VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)""", records)
        except sqlite3.IntegrityError as error:
            raise ValueError("A playlist entry was repeated or invalid. This playlist was left unchanged.") from error
        if replace:
            # A header may include tracks Music hides entirely. Reserve their
            # space without guessing any missing video IDs or positions.
            self.db.execute("UPDATE playlists SET count=?,hidden=? WHERE id=?",
                            (len(rows) + hidden, hidden, identifier))
        else:
            self.db.execute("UPDATE playlists SET count=count+? WHERE id=?", (len(rows), identifier))
        self._sync(changed)
        self._discard_unused_albums(old_albums - albums.keys())

    def _discard_unused_albums(self, albums):
        self.db.executemany("DELETE FROM albums WHERE id=? AND NOT EXISTS(SELECT 1 FROM entries WHERE album=?)",
                            ((album, album) for album in albums if album))

    def _evict(self, video):
        row = self.db.execute("SELECT slot FROM pool WHERE video=?", (video,)).fetchone()
        if row:
            last = self.db.execute("SELECT max(slot) FROM pool").fetchone()[0]
            self.db.execute("DELETE FROM pool WHERE slot=?", (row[0],))
            if last != row[0]:
                self.db.execute("UPDATE pool SET slot=? WHERE slot=?", (row[0], last))

    @staticmethod
    def _merge(copies):
        # A regular album takes precedence over a compilation. Two distinct
        # owners at equal priority leave the credit unassigned for List Artists.
        owners = [set(), set()]
        credits = {}
        for copy in copies:
            artists = json.loads(copy["artists"])
            for artist in artists:
                credits[(artist["id"], artist["name"])] = artist
            if copy["various"]:
                if artists:
                    owners[1].add(packed(artists[0]))
            elif owner := copy["artist"] or copy["owner"]:
                owners[0].add(owner)
        preferred = owners[0] or owners[1]
        # A channel can use several names. Preserve its exact identifier,
        # including case, and ignore unlinked duplicates of those names.
        candidates = [json.loads(value) for value in sorted(preferred)]
        linked = {item["id"]: item for item in candidates if item["id"]}
        names = {folded(item["name"]) for item in candidates if item["id"]}
        unlinked = {folded(item["name"]): item for item in candidates
                    if not item["id"] and folded(item["name"]) not in names}
        unique = [*linked.values(), *unlinked.values()]
        owner = packed(unique[0]) if len(unique) == 1 else None
        return packed(list(credits.values())), owner

    def _sync(self, videos):
        """Recompute only the songs touched by an edit or a playlist replacement."""
        videos = sorted(v for v in videos if v)
        for start in range(0, len(videos), 400):
            batch = videos[start:start + 400]
            found = defaultdict(list)
            for row in self.db.execute(f"""
                SELECT e.video,e.title,e.duration,e.artists,e.album,e.owner,e.available,e.rating,
                       a.artist,a.various FROM entries e LEFT JOIN albums a ON a.id=e.album
                WHERE e.video IN ({','.join('?' * len(batch))})""", batch):
                found[row["video"]].append(row)
            records, additions = [], []
            for video in batch:
                copies = found.get(video)
                if not copies:
                    self._evict(video)
                    self.db.execute("DELETE FROM songs WHERE id=?", (video,))
                    continue
                if len(copies) == 1:
                    first = copies[0]
                    artists, owner = first["artists"], first["artist"] or first["owner"]
                    if first["various"]:
                        owner = packed(json.loads(artists)[0]) if artists != "[]" else None
                    rating = first["rating"]
                else:
                    first = max(copies, key=lambda x: x["available"])
                    artists, owner = self._merge(copies)
                    rating = max((item["rating"] for item in copies), key=RATINGS.get)
                records.append((video, first["title"], first["duration"], artists,
                                first["album"], owner, first["available"], rating, len(copies)))
                if first["available"] and rating != "dislike" and artists != "[]":
                    additions.append((video,))
                else:
                    self._evict(video)
            self.db.executemany("""
                INSERT INTO songs VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
                    title=excluded.title,duration=excluded.duration,artists=excluded.artists,
                    album=excluded.album,owner=excluded.owner,available=excluded.available,
                    rating=excluded.rating,copies=excluded.copies""", records)
            self.db.executemany("INSERT OR IGNORE INTO pool(video) VALUES(?)", additions)

    def status(self):
        playlists = self.playlists()
        refresh = self.get("refresh")
        if refresh:
            refresh.pop("targets", None)
        return {
            "ready": self.ready, "initialized": bool(self.get("initialized")),
            "lastRefresh": self.get("lastRefresh"), "incompleteList": self.get("incompleteList"),
            "playlists": playlists, "entries": sum(p["count"] for p in playlists),
            "hidden": sum(p["hidden"] for p in playlists),
            "eligible": self.db.execute("SELECT coalesce(max(slot),0) FROM pool").fetchone()[0],
            **dict(self.db.execute("SELECT * FROM totals").fetchone()),
            "path": str(self.path), "refresh": refresh,
            "backups": sorted((p.name for p in self.backups.iterdir()
                               if BACKUP.fullmatch(p.name) and not p.is_symlink() and p.is_file()), reverse=True)
        }

    def _prune(self, keep):
        for playlist in self.playlists():
            if playlist["id"] not in keep:
                self._write(playlist, [], replace=True)
                self.db.execute("DELETE FROM playlists WHERE id=?", (playlist["id"],))

    def _begin(self, data):
        if self.get("refresh"):
            raise ValueError("Resume or end the unfinished collection refresh first.")
        mode = data.get("mode")
        if (mode not in ("all", "list", "partial", "partial-list", "selected", "add")
                or not isinstance(data.get("playlists"), list)):
            raise ValueError("Select the playlists to read.")
        records = [playlist_record(p) for p in data["playlists"]]
        targets = {p["id"] for p in records}
        if len(targets) != len(records):
            raise ValueError("The playlist list contains repeated identifiers.")
        # Older helpers reject these modes instead of treating a partial list as
        # authority to delete a saved playlist. The mode survives a restart.
        if mode in ("partial", "partial-list"):
            if not records:
                raise ValueError("YouTube Music did not return any numbered playlists.")
            self.set("incompleteList", {
                "scanned": number_in(data, "scanned", len(records), len(records), 2**53 - 1),
                "matched": len(records),
                "retained": sum(p["id"] not in targets for p in self.playlists())
            })
        if mode in ("list", "partial-list"):
            if mode == "list":
                self._prune(targets)
                self.set("incompleteList", None)
            self.db.executemany("""
                INSERT INTO playlists(id,title,number) VALUES(:id,:title,:number)
                ON CONFLICT(id) DO UPDATE SET title=excluded.title,number=excluded.number""", records)
        else:
            if mode == "selected" and (not records or any(not self.playlist(i) for i in targets)):
                raise ValueError("Select one or more playlists already in the saved collection.")
            if mode == "add" and (len(records) != 1 or self.playlist(records[0]["id"])):
                raise ValueError("Choose one playlist that is not already in the saved collection.")
            plan = {"mode": mode, "remaining": records, "targets": sorted(targets), "total": len(records)}
            if mode == "partial" and isinstance(data.get("discoveryDetails"), str):
                plan["discoveryDetails"] = data["discoveryDetails"][:2000]
            self.set("refresh", plan)
        return self.status()

    def _save_playlist(self, data):
        plan = self.get("refresh")
        record = plan and next((p for p in plan["remaining"] if p["id"] == data.get("id")), None)
        if not record:
            raise ValueError("This playlist is not waiting for a refresh.")
        rows = data.get("rows")
        if not isinstance(rows, list) or len(rows) > 5000 or type(data.get("owned")) is not bool:
            raise ValueError("The complete playlist and its editing permission are required.")
        count = number_in(data, "count", len(rows), len(rows), 5000)
        revision = self.get("revision", 0) + 1
        self.set("revision", revision)
        self.db.execute("""
            INSERT INTO playlists(id,title,number,owned,complete,revision) VALUES(:id,:title,:number,:owned,1,:revision)
            ON CONFLICT(id) DO UPDATE SET title=excluded.title,number=excluded.number,
                owned=excluded.owned,complete=1,revision=excluded.revision""",
                        {**record, "owned": data["owned"], "revision": revision})
        self._write(self.playlist(record["id"]), rows, replace=True, hidden=count - len(rows))
        plan["remaining"].remove(record)
        self.set("refresh", plan)
        return {"remaining": len(plan["remaining"]), "count": count}

    def _finish(self):
        plan = self.get("refresh")
        if not plan or plan["remaining"]:
            raise ValueError("Save every playlist in the current refresh before finishing.")
        if plan["mode"] == "all":
            self._prune(set(plan["targets"]))
            self.db.execute("UPDATE albums SET resolved=0 WHERE resolved=1")
            self.set("lastRefresh", datetime.now(timezone.utc).isoformat())
            self.set("incompleteList", None)
        if plan["mode"] in ("all", "partial"):
            self.set("initialized", True)
        self.set("refresh", None)
        return self.status()

    def call(self, op, data=None):
        data = {} if data is None else data
        if not isinstance(op, str) or not isinstance(data, dict):
            raise ValueError("The extension sent an unreadable operation.")
        if op == "collection.backup":
            return self.backup()
        if op == "collection.restore":
            return self.restore(data.get("name"))
        with self._transaction():
            if op == "collection.status":
                return self.status()
            if op == "collection.search":
                return self.search(data)
            if op == "diagnostics.load":
                return self.get("diagnostics.latest")
            if op == "diagnostics.save":
                text = data.get("text")
                if (not isinstance(text, str) or not text.startswith("MMRPGS diagnostic report\n")
                        or len(text.encode("utf-8")) > 98_304):
                    raise ValueError("The diagnostic report is missing its heading or is too large.")
                self.set("diagnostics.latest", text)
                return True
            if op == "refresh.begin":
                return self._begin(data)
            if op == "refresh.playlist":
                return self._save_playlist(data)
            if op == "refresh.finish":
                return self._finish()
            if op == "refresh.cancel":
                self.set("refresh", None)
                return self.status()
            if op == "albums.pending":
                limit = number_in(data, "limit", 100, 1, 500)
                return [dict(row) for row in self.db.execute(
                    "SELECT id,name FROM albums WHERE resolved=0 ORDER BY id LIMIT ?", (limit,))]
            if op == "albums.save":
                return self.save_albums(data)
            module = self.modules.get(op.partition(".")[0])
            if module:
                result = module.handle(self, op, data)
                if result is not NotImplemented:
                    return result
            raise ValueError("The helper does not recognize this operation. Check the installed version.")

    def save_albums(self, data):
        values = data.get("albums")
        if not isinstance(values, list) or len(values) > 500:
            raise ValueError("Save the album credits in groups of at most 500.")
        videos = set()
        for value in values:
            identifier = value["id"]
            artist = credit(value.get("artist"))
            if not self.db.execute("UPDATE albums SET artist=?,various=?,resolved=1 WHERE id=?",
                                   (packed(artist) if artist else None, bool(value.get("various")),
                                    identifier)).rowcount:
                raise ValueError("An album no longer belongs to this collection.")
            videos.update(row[0] for row in self.db.execute("SELECT video FROM entries WHERE album=?", (identifier,)))
        self._sync(videos)
        return {"saved": len(values)}

    def search(self, data):
        limit = number_in(data, "limit", 50, 1, 100)
        offset = number_in(data, "offset", 0, 0, 2**31 - 1)
        query = folded((data.get("query") or "").strip())
        playlist = data.get("playlist")
        # Search the saved Unicode text literally. Limit the result before looking
        # up album names, especially when very few tracks match a collection search.
        condition = "playlist=? AND " if playlist else ""
        order = "position" if playlist else "entry"
        values = ([playlist] if playlist else []) + [query, limit + 1, offset]
        matches = self.db.execute(f"""
            SELECT e.entry,e.position,e.playlist,e.video,e.title,e.artists,e.duration,
                   a.name AS album,e.rating,e.available
            FROM (SELECT * FROM entries WHERE {condition}instr(search,?)>0
                  ORDER BY {order} LIMIT ? OFFSET ?) e
            LEFT JOIN albums a ON a.id=e.album ORDER BY e.{order}""", values).fetchall()
        return {"rows": [{**row, "artists": json.loads(row["artists"])} for row in matches[:limit]],
                "more": len(matches) > limit}

    def backup(self):
        # SQLite's backup operation also captures committed pages in any journal.
        name = datetime.now(timezone.utc).strftime("MMRPGS-%Y%m%d-%H%M%S-%f.sqlite")
        target = self.backups / name
        with tempfile.NamedTemporaryFile(dir=self.backups, delete=False) as handle:
            temporary = Path(handle.name)
        try:
            copy = sqlite3.connect(temporary)
            try:
                self.db.backup(copy)
                self._validate(copy)
            finally:
                copy.close()
            temporary.rename(target)
        finally:
            temporary.unlink(missing_ok=True)
        return {"name": name, "path": str(target)}

    def restore(self, name):
        if not isinstance(name, str) or not BACKUP.fullmatch(name):
            raise ValueError("Choose a backup listed for this account.")
        path = self.backups / name
        if not path.is_file() or path.is_symlink():
            raise ValueError("The chosen backup could not be found.")
        copy = sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)
        try:
            copy.execute("PRAGMA trusted_schema=OFF")
            self._validate(copy)
            schema = "SELECT type,name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name"
            current = [tuple(row) for row in self.db.execute(schema)]
            if current != copy.execute(schema).fetchall():
                raise ValueError("This backup was made with an incompatible database format.")
            if copy.execute("PRAGMA quick_check").fetchall() != [("ok",)] or copy.execute("PRAGMA foreign_key_check").fetchone():
                raise ValueError("The backup failed SQLite's consistency checks.")
            self.backup()
            copy.backup(self.db)
        finally:
            copy.close()
        return self.status()
