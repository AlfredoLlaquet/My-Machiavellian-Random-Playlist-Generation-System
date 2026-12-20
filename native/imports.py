"""Store the artist scan independently of confirmed collection additions."""

import json
import re
import uuid

from database import roman


def setup(db):
    # A new request has its own ID. Its unfinished scan never hides the
    # last complete catalog or its remaining additions after a restart.
    for definition in (
        """import_inputs (
            job TEXT, serial INTEGER, kind TEXT, value TEXT, profiles TEXT,
            PRIMARY KEY(job,serial))""",
        """import_choices (
            name TEXT, channel TEXT, input TEXT, included INTEGER,
            PRIMARY KEY(name,channel))""",
        """import_artists (
            job TEXT, channel TEXT, finished INTEGER DEFAULT 0,
            PRIMARY KEY(job,channel))""",
        """import_releases (
            serial INTEGER PRIMARY KEY, job TEXT, album TEXT, finished INTEGER DEFAULT 0,
            UNIQUE(job,album))""",
        """import_issues (
            job TEXT, stage TEXT, item TEXT, detail TEXT, skipped INTEGER DEFAULT 0,
            PRIMARY KEY(job,stage,item))""",
        """import_tracks (
            serial INTEGER PRIMARY KEY, job TEXT, video TEXT, track TEXT,
            state TEXT DEFAULT 'missing', UNIQUE(job,video))""",
    ):
        db.db.execute("CREATE TABLE IF NOT EXISTS " + definition)
    db.db.execute("CREATE INDEX IF NOT EXISTS import_queue ON import_tracks(job,state,serial)")
    db.db.execute("CREATE INDEX IF NOT EXISTS import_albums_todo ON import_releases(job,finished,serial)")


def require(valid, message="The saved Add Songs operation no longer matches this request."):
    if not valid:
        raise ValueError(message)


def encode(value):
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False)


def identifier(value, pattern):
    require(isinstance(value, str) and re.fullmatch(pattern, value), "An identifier from YouTube Music is invalid.")
    return value


def discard(db, job):
    for table in ("inputs", "artists", "releases", "tracks", "issues"):
        db.db.execute(f"DELETE FROM import_{table} WHERE job=?", (job["id"],))


def same_job(job, data):
    require(job and job["id"] == data.get("job"), "This request has changed. Reopen Add Songs to see the current request.")
    return job["id"]


def start(db, data, scan, last):
    db.require_ready()
    require(not scan, "Finish or discard the unfinished artist scan first.")
    require(not db.get("imports.pending"), "Resolve the previous unconfirmed operation before starting another scan.")
    require(not last or not last["remaining"] or data.get("replace") == last["id"],
            "There are still songs to add from the previous request.")
    entries = data.get("inputs")
    require(isinstance(entries, list) and entries, "Enter at least one artist name or YouTube channel ID.")
    job = uuid.uuid4().hex
    for i, entry in enumerate(entries):
        name, kind = entry["value"], entry["kind"]
        require(kind in ("name", "channelId") and isinstance(name, str) and 0 < len(name) <= 4096,
                "The artist name or YouTube channel ID is invalid.")
        if kind == "channelId":
            identifier(name, r"UC[A-Za-z0-9_-]{22}")
        db.db.execute("INSERT INTO import_inputs(job,serial,kind,value) VALUES(?,?,?,?)", (job, i, kind, name))
    scan = dict(id=job, requested=len(entries), resolved=0, matched=None, undecided=0,
                artistsRead=0, releases=0, releasesRead=0, found=0)
    db.set("imports.scan", scan)
    return scan


def inputs(db, job, data):
    rows = db.db.execute(
        "SELECT * FROM import_inputs WHERE job=? AND serial>=? ORDER BY serial LIMIT 100",
        (job, data.get("offset", 0)))
    page, size = [], 0
    for row in rows:
        item = dict(index=row["serial"], value=row["value"], kind=row["kind"],
                    profiles=json.loads(row["profiles"]) if row["profiles"] else None)
        size += len(json.dumps(item))
        if page and size > 600_000:
            break
        page.append(item)
    return page


def store_profiles(db, scan, data):
    job = scan["id"]
    row = db.db.execute("SELECT kind,value FROM import_inputs WHERE job=? AND serial=? AND profiles IS NULL",
                        (job, data["index"])).fetchone()
    profiles = data["profiles"]
    require(row and isinstance(profiles, list) and scan["matched"] is None)
    for profile in profiles:
        identifier(profile["id"], r"UC[A-Za-z0-9_-]+")
        require(profile["input"] == row["value"] and profile["id"] in profile["aliases"])
        if row["kind"] == "channelId":
            require(profile["id"] == row["value"] and profile.get("use") is True)
        if not isinstance(profile.get("use"), bool):
            scan["undecided"] += 1
    require(len(json.dumps(profiles)) < 600_000, "Too many matches for one name. Use the artist's channel ID.")
    db.db.execute("UPDATE import_inputs SET profiles=? WHERE job=? AND serial=?",
                  (encode(profiles), job, data["index"]))
    scan["resolved"] += 1


def choose_profiles(db, scan, data):
    job = scan["id"]
    require(scan["matched"] is None)
    for choice in data["decisions"]:
        row = db.db.execute("SELECT value,profiles FROM import_inputs WHERE job=? AND serial=? AND kind='name'",
                            (job, choice["index"])).fetchone()
        require(row and row["profiles"] and isinstance(choice["use"], bool))
        profiles = json.loads(row["profiles"])
        target = next((p for p in profiles if p["id"] == choice["id"]), None)
        require(target and not isinstance(target.get("use"), bool))
        target["use"] = choice["use"]
        key = row["value"].lower()
        db.db.executemany("DELETE FROM import_choices WHERE name=? AND channel=?",
                          [(key, alias) for alias in target["aliases"]])
        db.db.execute("INSERT INTO import_choices VALUES(?,?,?,?)", (key, target["id"], row["value"], target["use"]))
        db.db.execute("UPDATE import_inputs SET profiles=? WHERE job=? AND serial=?",
                      (encode(profiles), job, choice["index"]))
        scan["undecided"] -= 1


def queue_albums(db, scan, albums):
    require(isinstance(albums, list))
    new = db.db.executemany("INSERT OR IGNORE INTO import_releases(job,album) VALUES(?,?)",
                            ((scan["id"], identifier(album, r"MPRE[A-Za-z0-9_-]+")) for album in albums))
    scan["releases"] += max(0, new.rowcount)


def save_stage(db, scan, data):
    job, stage, item = scan["id"], data["stage"], data["item"]
    require(stage in ("input", "artist", "release"))
    if data.get("error"):
        db.db.execute("INSERT OR REPLACE INTO import_issues VALUES(?,?,?,?,0)",
                      (job, stage, item, str(data["error"])[:1000]))
        return
    if stage == "input":
        store_profiles(db, scan, dict(index=item, profiles=data["profiles"]))
    elif stage == "artist":
        saved = db.db.execute("UPDATE import_artists SET finished=1 WHERE job=? AND channel=? AND finished=0", (job, item))
        require(saved.rowcount == 1)
        scan["artistsRead"] += 1
        queue_albums(db, scan, data["albums"])
    else:
        saved = db.db.execute("UPDATE import_releases SET finished=1 WHERE job=? AND album=? AND finished=0", (job, item))
        require(saved.rowcount == 1)
        scan["releasesRead"] += 1
        queue_albums(db, scan, data["albums"])
        for row in data["rows"]:
            video = identifier(row.get("id"), r"[A-Za-z0-9_-]{11}")
            require(row.get("available", True) is True)
            # Only the subsequent edit response can supply an entry ID for
            # this destination. Never reuse an album's own playlist token.
            track = {key: row[key] for key in ("id", "title", "artists", "owner", "album", "duration",
                                                "available", "rating") if key in row}
            inserted = db.db.execute("INSERT OR IGNORE INTO import_tracks(job,video,track) VALUES(?,?,?)",
                                     (job, video, encode(track)))
            scan["found"] += inserted.rowcount
    if data.get("warning"):
        db.db.execute("INSERT OR REPLACE INTO import_issues VALUES(?,?,?,?,1)",
                      (job, stage, item, str(data["warning"])[:1000]))
    else:
        db.db.execute("DELETE FROM import_issues WHERE job=? AND stage=? AND item=?", (job, stage, item))


def finish_scan(db, scan, last):
    db.require_ready()
    job = scan["id"]
    require(scan["resolved"] == scan["requested"] and not scan["undecided"]
            and scan["artistsRead"] == scan["matched"] and scan["releasesRead"] == scan["releases"],
            "Finish reading the requested artists and releases before adding songs.")
    require(not db.db.execute("SELECT 1 FROM import_issues WHERE job=? AND skipped=0", (job,)).fetchone(),
            "Retry the failed reads or choose to skip them before finishing this scan.")
    require(not db.get("imports.pending"), "Resolve the unconfirmed operation before replacing the previous request.")
    # Look up the discovered video IDs against the local primary key. Work
    # scales with the new catalog, even for a million-song collection.
    existing = db.db.execute("""
        UPDATE import_tracks SET state='existing' WHERE job=?
        AND EXISTS(SELECT 1 FROM songs WHERE songs.id=import_tracks.video)
    """, (job,)).rowcount
    scan.update(existing=existing, added=0, remaining=scan["found"] - existing, created=0, destination=None)
    if last:
        discard(db, last)
    db.set("imports.last", scan)
    db.set("imports.scan", None)
    return scan


def destination_for(db, last):
    if last["destination"]:
        selected = db.playlist(last["destination"])
        if selected and selected["owned"] and selected["complete"] and selected["count"] < 5000:
            return selected
    return next((p for p in db.playlists() if p["owned"] and p["complete"] and p["count"] <= 4500), None)


def mark(db, last, video, state):
    changed = db.db.execute("UPDATE import_tracks SET state=? WHERE job=? AND video=? AND state='missing'",
                            (state, last["id"], video))
    require(changed.rowcount == 1, "The addition queue changed. No batch was repeated.")
    last[state] += 1
    last["remaining"] -= 1


def prepare(db, last):
    db.require_ready()
    require(not db.get("imports.pending"), "Check the unconfirmed operation before trying another batch.")
    while last["remaining"]:
        dest = destination_for(db, last)
        limit = min(50, 5000 - dest["count"]) if dest else 50
        rows = db.db.execute("SELECT video FROM import_tracks WHERE job=? AND state='missing' ORDER BY serial LIMIT ?",
                             (last["id"], limit)).fetchall()
        require(rows, "The number of songs left to add differs from the saved queue.")
        ids = []
        for row in rows:
            video = identifier(row["video"], r"[A-Za-z0-9_-]{11}")
            if db.contains(video):
                mark(db, last, video, "existing")
            else:
                ids.append(video)
        if not ids:
            continue
        token = uuid.uuid4().hex
        if not dest:
            number = max((p["number"] for p in db.playlists()), default=0) + 1
            require(number <= 3999, "No supported Roman numeral remains for the next playlist.")
            pending = dict(job=last["id"], token=token, kind="create", title=f"Alfredo's __{roman(number)}__", number=number)
        else:
            last["destination"] = dest["id"]
            pending = dict(job=last["id"], token=token, kind="add", id=dest["id"], title=dest["title"],
                           revision=dest["revision"], count=dest["count"], ids=ids)
        db.set("imports.pending", pending)
        db.set("imports.last", last)
        return pending
    db.set("imports.last", last)
    return None


def confirm(db, last, pending, data):
    db.require_ready()
    if pending["kind"] == "create":
        playlist = identifier(data.get("id"), r"[A-Za-z0-9_-]{2,150}")
        require(not db.playlist(playlist), "YouTube Music returned an existing playlist ID. No songs were added.")
        db.create_playlist(dict(id=playlist, title=pending["title"], number=pending["number"], owned=True))
        last["destination"] = playlist
        last["created"] += 1
        return
    dest = db.playlist(pending["id"])
    require(dest and dest["owned"] and dest["complete"] and dest["revision"] == pending["revision"]
            and dest["count"] == pending["count"] and pending["id"] == last["destination"],
            "The saved destination changed. Use Check this playlist before continuing.")
    tokens = data.get("tokens", {})
    ids = pending["ids"]
    require(0 < len(ids) <= 50 and len(set(ids)) == len(ids) and set(tokens).issubset(ids))
    require(len(tokens) == len(set(tokens.values())), "YouTube Music returned conflicting playlist entry IDs.")
    rows = []
    for video in ids:
        record = db.db.execute("SELECT track FROM import_tracks WHERE job=? AND video=? AND state='missing'",
                               (last["id"], video)).fetchone()
        require(record and not db.contains(video))
        row = json.loads(record["track"])
        require(row["id"] == video)
        if video in tokens:
            row.update(setVideoId=identifier(tokens[video], r"[^\x00-\x20\x7f]{1,512}"), removable=True)
        rows.append(row)
        mark(db, last, video, "added")
    require(db.append(dest["id"], rows) == len(rows), "The additions could not be recorded.")


def resolve(db, last, pending, data):
    # The only operation that may have contacted Music here is an explicit
    # single-playlist refresh selected by the person resolving the interruption.
    db.require_ready()
    if pending["kind"] == "create":
        dest = db.playlist(data["id"])
        require(dest and dest["owned"] and dest["complete"] and dest["number"] == pending["number"]
                and dest["count"] <= 4500, "Use the requested numbered, editable playlist with 500 or more free slots.")
        last["destination"] = dest["id"]
        last["created"] += 1
        return
    dest = db.playlist(pending["id"])
    require(dest and dest["complete"] and dest["revision"] > pending["revision"],
            "Refresh this destination before resolving the last addition.")
    for video in pending["ids"]:
        if db.db.execute("SELECT 1 FROM entries WHERE playlist=? AND video=?", (dest["id"], video)).fetchone():
            mark(db, last, video, "added")


def handle(db, op, data):
    if not op.startswith("imports."):
        return NotImplemented
    op = op.removeprefix("imports.")
    scan, last = db.get("imports.scan"), db.get("imports.last")
    pending = db.get("imports.pending")
    if op == "status":
        return dict(scan=scan, last=last, pending=pending,
                    destination=db.playlist(last["destination"]) if last and last["destination"] else None)
    if op == "start":
        return start(db, data, scan, last)
    if op == "choices":
        return [dict(row) for row in db.db.execute(
            "SELECT input,channel,included FROM import_choices ORDER BY name,channel LIMIT 100 OFFSET ?",
            (data.get("offset", 0),))]
    if op == "forget":
        require(not scan, "Finish or discard the current artist scan before changing saved choices.")
        if data.get("name"):
            db.db.execute("DELETE FROM import_choices WHERE name=?", (data["name"].lower(),))
        else:
            require(data.get("all") is True)
            db.db.execute("DELETE FROM import_choices")
        return True
    if op in ("inputs", "issues", "tracks"):
        job = data["job"]
        require(any(info and info["id"] == job for info in (scan, last)))
        if op == "inputs":
            return inputs(db, job, data)
        if op == "issues":
            return [dict(row) for row in db.db.execute("""
                SELECT stage,item,detail,skipped FROM import_issues
                WHERE job=? ORDER BY skipped,stage,item LIMIT 100 OFFSET ?
                """, (job, data.get("offset", 0)))]
        return [dict(json.loads(row["track"]), state=row["state"]) for row in db.db.execute(
            "SELECT track,state FROM import_tracks WHERE job=? ORDER BY serial LIMIT 50 OFFSET ?",
            (job, data.get("offset", 0)))]
    if op == "protected":
        return bool(db.playlist(data["id"]))
    if op in ("discard", "stage", "choose", "artists", "releases", "finish", "skip"):
        job = same_job(scan, data)
        if op == "discard":
            discard(db, scan)
            db.set("imports.scan", None)
            return True
        if op == "stage":
            save_stage(db, scan, data)
        if op == "choose":
            choose_profiles(db, scan, data)
        if op == "artists":
            if scan["matched"] is None:
                require(scan["requested"] == scan["resolved"] and not scan["undecided"])
                db.db.executemany("INSERT INTO import_artists(job,channel) VALUES(?,?)", (
                    (job, identifier(channel, r"UC[A-Za-z0-9_-]+")) for channel in data["channels"]))
                scan["matched"] = len(data["channels"])
                db.set("imports.scan", scan)
            return [row[0] for row in db.db.execute(
                "SELECT channel FROM import_artists WHERE job=? AND finished=0 AND channel>? ORDER BY channel LIMIT 500",
                (job, data.get("after", "")))]
        if op == "releases":
            return [dict(row) for row in db.db.execute("""
                SELECT serial,album FROM import_releases WHERE job=? AND finished=0 AND serial>?
                ORDER BY serial LIMIT 100""", (job, data.get("after", 0)))]
        if op == "skip":
            for issue in db.db.execute("SELECT * FROM import_issues WHERE job=? AND skipped=0", (job,)).fetchall():
                save_stage(db, scan, dict(stage=issue["stage"], item=issue["item"], warning=issue["detail"],
                                          albums=[], rows=[], profiles=[]))
        if op == "finish":
            return finish_scan(db, scan, last)
        db.set("imports.scan", scan)
        return scan
    if op not in ("prepare", "confirm", "resolve", "rejected", "use"):
        return NotImplemented
    same_job(last, data)
    if op == "prepare":
        return prepare(db, last)
    if op == "use":
        db.require_ready()
        dest = db.playlist(data["id"])
        require(not pending and dest and dest["complete"] and dest["owned"] and dest["count"] <= 4500,
                "Choose a complete, editable collection playlist with at least 500 free slots.")
        last["destination"] = dest["id"]
    else:
        require(pending and pending["job"] == last["id"] and pending["token"] == data["token"])
        if op == "confirm":
            confirm(db, last, pending, data)
        elif op == "resolve":
            resolve(db, last, pending, data)
        # Rejections release a reservation only if the caller knows the
        # operation was never sent, refused or explicitly ruled out by hand.
        db.set("imports.pending", None)
    db.set("imports.last", last)
    return last
