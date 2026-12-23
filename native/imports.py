"""Save each discovery and each confirmed addition in the same resumable request."""

import json
import re
import unicodedata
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
    migrate(db)


def migrate(db):
    # Older drafts only read releases once all artist choices were final.
    # Their saved tracks stay intact when these empty tables are added.
    for definition in (
        """import_routes (
            job TEXT, channel TEXT, artist TEXT, PRIMARY KEY(job,channel))""",
        """import_credits (
            job TEXT, credit TEXT, PRIMARY KEY(job,credit))""",
        """import_candidates (
            serial INTEGER PRIMARY KEY, job TEXT, album TEXT, video TEXT, credit TEXT, track TEXT)""",
        """import_retries (
            job TEXT, stage TEXT, item TEXT, failures INTEGER, due INTEGER, reason TEXT,
            PRIMARY KEY(job,stage,item))""",
    ):
        db.db.execute("CREATE TABLE IF NOT EXISTS " + definition)
    db.db.execute("CREATE INDEX IF NOT EXISTS import_candidates_by_job ON import_candidates(job,serial)")
    db.db.execute("CREATE INDEX IF NOT EXISTS import_routes_by_artist ON import_routes(job,artist)")


def index_artist_lookups(db):
    # Earlier collections and backups already have these tables. Give them
    # the same indexes as a new collection before comparing the two schemas.
    db.db.execute("CREATE INDEX IF NOT EXISTS import_candidates_by_credit ON import_candidates(job,credit)")
    db.db.execute("CREATE INDEX IF NOT EXISTS import_artists_left ON import_artists(job,channel) WHERE finished=0")


def require(valid, message="The saved Add Songs operation no longer matches this request."):
    if not valid:
        raise ValueError(message)


def encode(value):
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False)


def identifier(value, pattern):
    require(isinstance(value, str) and re.fullmatch(pattern, value), "An identifier from YouTube Music is invalid.")
    return value


def discard(db, job):
    for table in ("inputs", "artists", "releases", "tracks", "issues", "routes", "credits", "candidates", "retries"):
        db.db.execute(f"DELETE FROM import_{table} WHERE job=?", (job["id"],))


def same_job(job, data):
    require(job and job["id"] == data.get("job"), "This request has changed. Reopen Add Songs to see the current request.")
    return job["id"]


def start(db, data, scan, last):
    require(not scan, "Finish or discard the unfinished Add Songs operation first.")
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
                artistsRead=0, releases=0, releasesRead=0, found=0, attempts=0,
                recovered=0, skipped=0, unfinished=0)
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
    require(row and isinstance(profiles, list))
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
    # Rebuild the eligible credits before completing any changed selection.
    scan["matched"] = None


def queue_albums(db, scan, albums):
    require(isinstance(albums, list))
    new = db.db.executemany("INSERT OR IGNORE INTO import_releases(job,album) VALUES(?,?)",
                            ((scan["id"], identifier(album, r"MPRE[A-Za-z0-9_-]+")) for album in albums))
    scan["releases"] += max(0, new.rowcount)


def select_artists(db, scan, data):
    """Update just the affected groups during discovery, then reconcile the full selection."""
    job = scan["id"]
    complete = scan["resolved"] == scan["requested"]
    extend = data.get("extend") is True
    require(not extend or not complete)
    groups = data.get("groups")
    if groups is None:
        groups = [dict(id=channel, routes=[channel], aliases=[channel]) for channel in data["channels"]]
    routes, credits = {}, set()
    for group in groups:
        artist = identifier(group["id"], r"UC[A-Za-z0-9_-]+")
        require(group["routes"] and artist in group["aliases"])
        for channel in group["routes"]:
            require(channel in group["aliases"] and channel not in routes)
            routes[identifier(channel, r"UC[A-Za-z0-9_-]+")] = artist
        credits.update("id:" + identifier(alias, r"UC[A-Za-z0-9_-]+") for alias in group["aliases"])
        # A later profile might have the same name. Only channel IDs can
        # qualify a song while there are still artists to look up.
        if complete:
            credits.update("name:" + name for name in group.get("creditNames", []))
    require(len(set(routes.values())) == len(groups))
    existing, legacy = {}, False
    if not extend:
        existing = dict(db.db.execute("SELECT channel,finished FROM import_artists WHERE job=?", (job,)))
        require(existing.keys() <= routes.keys(), "The artist selection no longer includes a saved catalog.")
        # In 3.0.1 one completed artist row represented every route for that group.
        legacy = existing and not db.db.execute(
            "SELECT 1 FROM import_routes WHERE job=? LIMIT 1", (job,)).fetchone()
    db.db.executemany("INSERT OR IGNORE INTO import_artists(job,channel,finished) VALUES(?,?,?)",
                      ((job, route, existing.get(artist, 0) if legacy else 0) for route, artist in routes.items()))
    db.db.executemany("INSERT OR REPLACE INTO import_routes VALUES(?,?,?)",
                      ((job, route, artist) for route, artist in routes.items()))
    count_artists(db, scan)
    if complete:
        scan["deferredNames"] = 0
    if extend or scan.get("streaming"):
        # A confirmed selection can only grow. Look up newly eligible credits
        # on shared releases without walking the entire catalog for each artist.
        new = [credit for credit in sorted(credits) if db.db.execute(
            "INSERT OR IGNORE INTO import_credits VALUES(?,?)", (job, credit)).rowcount]
        if new:
            after = db.db.execute("SELECT coalesce(MAX(serial),0) FROM import_tracks").fetchone()[0]
            found = db.db.executemany("""
                INSERT OR IGNORE INTO import_tracks(job,video,track)
                SELECT job,video,track FROM import_candidates WHERE job=? AND credit=? ORDER BY serial
                """, ((job, credit) for credit in new)).rowcount
            scan["found"] += found
            if found and scan.get("streaming"):
                scan["remaining"] += found
                compare_saved_tracks(db, scan, after)
        return
    previous = {row[0] for row in db.db.execute("SELECT credit FROM import_credits WHERE job=?", (job,))}
    if previous != credits:
        db.db.execute("DELETE FROM import_credits WHERE job=?", (job,))
        db.db.executemany("INSERT INTO import_credits VALUES(?,?)", ((job, key) for key in credits))
        # An older draft can contain tentative name matches. Reconsider them
        # only when the scan has never sent an edit.
        if db.db.execute("SELECT 1 FROM import_candidates WHERE job=? LIMIT 1", (job,)).fetchone():
            db.db.execute("DELETE FROM import_tracks WHERE job=?", (job,))
            scan["found"] = db.db.execute("""
                INSERT OR IGNORE INTO import_tracks(job,video,track)
                SELECT job,video,track FROM import_candidates JOIN import_credits USING(job,credit)
                WHERE job=? ORDER BY serial""", (job,)).rowcount


def count_artists(db, scan):
    # All routes of one artist have to finish before the artist is counted.
    matched, complete, partial = db.db.execute("""
        SELECT COUNT(*), coalesce(SUM(ready),0), coalesce(SUM(ready AND worst=2),0) FROM (
            SELECT MIN(finished)>0 AS ready, MAX(finished) AS worst
            FROM import_routes JOIN import_artists USING(job,channel) WHERE job=? GROUP BY artist
        )""", (scan["id"],)).fetchone()
    scan.update(matched=matched, artistsRead=complete - partial, artistsPartial=partial)


def compare_saved_tracks(db, scan, after=0):
    # Also handles large 3.x drafts. Keep the comparison in SQLite so Firefox
    # never has to receive a list of all the video IDs.
    existing = db.db.execute("""
        UPDATE import_tracks SET state='existing' WHERE job=? AND state='missing' AND serial>?
        AND EXISTS(SELECT 1 FROM songs WHERE songs.id=import_tracks.video)
    """, (scan["id"], after)).rowcount
    scan["existing"] += existing
    scan["remaining"] -= existing


def begin_additions(db, scan):
    if not scan.get("streaming"):
        scan.update(streaming=True, existing=0, added=0, remaining=scan["found"], created=0, destination=None)
        compare_saved_tracks(db, scan)
        scan["releasesSkipped"] = db.db.execute(
            "SELECT count(*) FROM import_releases WHERE job=? AND finished=2", (scan["id"],)).fetchone()[0]


def save_candidates(db, scan, album, rows):
    job = scan["id"]
    for row in rows:
        video = identifier(row.get("id"), r"[A-Za-z0-9_-]{11}")
        require(row.get("available", True) is True)
        owner = row.get("owner") or {}
        if owner.get("id"):
            key = "id:" + owner["id"].removeprefix("MPLA")
        elif owner.get("name"):
            key = "name:" + " ".join(unicodedata.normalize("NFC", owner["name"]).split()).lower()
        else:
            continue
        # The destination supplies its own entry ID after the addition.
        track = encode({key: row[key] for key in ("id", "title", "artists", "owner", "album", "duration",
                                                  "available", "rating") if key in row})
        matches = db.db.execute("SELECT 1 FROM import_credits WHERE job=? AND credit=?", (job, key)).fetchone()
        looking_up = scan["resolved"] < scan["requested"]
        if not scan.get("streaming") or (not matches and (looking_up or scan["undecided"])):
            db.db.execute("INSERT INTO import_candidates(job,album,video,credit,track) VALUES(?,?,?,?,?)",
                          (job, album, video, key, track))
            if looking_up and key.startswith("name:"):
                scan["deferredNames"] = scan.get("deferredNames", 0) + 1
        if not matches:
            continue
        existing = scan.get("streaming") and db.contains(video)
        saved = db.db.execute("INSERT OR IGNORE INTO import_tracks(job,video,track,state) VALUES(?,?,?,?)",
                              (job, video, track, "existing" if existing else "missing"))
        if saved.rowcount:
            scan["found"] += 1
            if scan.get("streaming"):
                scan["existing" if existing else "remaining"] += 1


def save_stage(db, scan, data):
    job, stage, item = scan["id"], data["stage"], data["item"]
    require(stage in ("input", "artist", "release"))
    key = (job, stage, item)
    previous = db.db.execute("SELECT skipped FROM import_issues WHERE job=? AND stage=? AND item=?", key).fetchone()
    require(not previous or not previous["skipped"])
    if not data.get("skip"):
        scan["attempts"] = scan.get("attempts", 0) + 1
    if data.get("error"):
        # A late failure cannot reopen a finished item or introduce work
        # that never belonged to this request.
        pending = {
            "input": "SELECT 1 FROM import_inputs WHERE job=? AND serial=? AND profiles IS NULL",
            "artist": "SELECT 1 FROM import_artists WHERE job=? AND channel=? AND finished=0",
            "release": "SELECT 1 FROM import_releases WHERE job=? AND album=? AND finished=0"
        }
        require(db.db.execute(pending[stage], (job, item)).fetchone())
        if not previous:
            scan["unfinished"] = scan.get("unfinished", 0) + 1
        db.db.execute("INSERT OR REPLACE INTO import_issues VALUES(?,?,?,?,0)",
                      (job, stage, item, str(data["error"])[:1000]))
        reason = data.get("reason", "unreadable")
        require(reason in ("unreadable", "unavailable", "temporary", "protected"))
        status = data.get("httpStatus")
        if type(status) is not int or not 100 <= status <= 599:
            status = None
        scan.setdefault("firstFailure", dict(stage=stage, reason=reason, httpStatus=status))
        due = data.get("due", 0)
        require(type(due) is int and 0 <= due <= 2**53 - 1)
        db.db.execute("""
            INSERT INTO import_retries VALUES(?,?,?,1,?,?)
            ON CONFLICT(job,stage,item) DO UPDATE SET failures=failures+1, due=excluded.due""",
            (*key, due, reason))
        if stage == "artist":
            queue_albums(db, scan, data.get("albums", []))
        return
    for field in ("missingLinks", "unreadableTracks", "linksChecked", "tracksChecked"):
        count = data.get(field, 0)
        require(type(count) is int and count >= 0)
        scan[field] = scan.get(field, 0) + count
    skipped = bool(data.get("warning"))
    if stage == "input":
        store_profiles(db, scan, dict(index=item, profiles=data["profiles"]))
        scan["matched"] = None
    elif stage == "artist":
        saved = db.db.execute("UPDATE import_artists SET finished=? WHERE job=? AND channel=? AND finished=0",
                              (2 if skipped else 1, job, item))
        require(saved.rowcount == 1)
        count_artists(db, scan)
        queue_albums(db, scan, data["albums"])
    else:
        saved = db.db.execute("UPDATE import_releases SET finished=? WHERE job=? AND album=? AND finished=0",
                              (2 if skipped else 1, job, item))
        require(saved.rowcount == 1)
        if not skipped:
            scan["releasesRead"] += 1
        else:
            scan["releasesSkipped"] = scan.get("releasesSkipped", 0) + 1
        queue_albums(db, scan, data["albums"])
        save_candidates(db, scan, item, data["rows"])
    if previous:
        scan["unfinished"] = max(0, scan.get("unfinished", 0) - 1)
        if not skipped:
            scan["recovered"] = scan.get("recovered", 0) + 1
        db.db.execute("DELETE FROM import_retries WHERE job=? AND stage=? AND item=?", key)
    if skipped:
        scan["skipped"] = scan.get("skipped", 0) + 1
        db.db.execute("INSERT OR REPLACE INTO import_issues VALUES(?,?,?,?,1)",
                      (job, stage, item, str(data["warning"])[:1000]))
    else:
        db.db.execute("DELETE FROM import_issues WHERE job=? AND stage=? AND item=?", (job, stage, item))


def finish_scan(db, scan, last):
    job = scan["id"]
    require(scan["resolved"] == scan["requested"] and not scan["undecided"]
            and scan["matched"] is not None
            and not db.db.execute("SELECT 1 FROM import_artists WHERE job=? AND finished=0", (job,)).fetchone()
            and not db.db.execute("SELECT 1 FROM import_releases WHERE job=? AND finished=0", (job,)).fetchone(),
            "Finish reading the requested artists and releases before completing the scan.")
    require(not db.db.execute("SELECT 1 FROM import_issues WHERE job=? AND skipped=0", (job,)).fetchone(),
            "Retry the failed reads or choose to skip them before finishing this scan.")
    if db.get("imports.pending"):
        scan["finishedReading"] = True
        db.set("imports.scan", scan)
        return None
    begin_additions(db, scan)
    scan.pop("streaming", None)
    scan.pop("finishedReading", None)
    db.db.execute("DELETE FROM import_candidates WHERE job=?", (job,))
    db.db.execute("DELETE FROM import_credits WHERE job=?", (job,))
    if last:
        discard(db, last)
    db.set("imports.last", scan)
    db.set("imports.scan", None)
    return scan


def reserved_playlists(db):
    """Keep additions away from a pending removal, its keeper and the listening playlist."""
    reserved = set((db.get("refresh") or {}).get("removals", {}))
    reserved.update(db.modules["actions"].removal_playlists(db))
    sample = db.get("actions.sample")
    if sample and sample["destination"]:
        reserved.add(sample["destination"])
    return reserved


def destination_for(db, last, unavailable):
    if last["destination"] and last["destination"] not in unavailable:
        selected = db.playlist(last["destination"])
        if selected and selected["owned"] and selected["complete"] and selected["count"] < 5000:
            return selected
    return next((p for p in db.playlists() if p["id"] not in unavailable
                 and p["owned"] and p["complete"] and p["count"] <= 4500), None)


def mark(db, last, video, state):
    changed = db.db.execute("UPDATE import_tracks SET state=? WHERE job=? AND video=? AND state='missing'",
                            (state, last["id"], video))
    require(changed.rowcount == 1, "The addition queue changed. No batch was repeated.")
    last[state] += 1
    last["remaining"] -= 1


def prepare(db, last, data, key):
    require(not db.get("imports.pending"), "Check the unconfirmed operation before trying another batch.")
    if not last["remaining"]:
        return None
    require(db.can_add, "Finish checking the collection for existing songs before resuming additions.")
    # An explicit refusal leaves the affected songs in their original order.
    # Only the current run skips past them. Resume additions starts at the front.
    after = data.get("after", 0)
    refused = data.get("refused", [])
    require(type(after) is int and 0 <= after <= 2**53 - 1 and isinstance(refused, list))
    unavailable = reserved_playlists(db)
    unavailable.update(identifier(value, r"[A-Za-z0-9_-]{2,150}") for value in refused)
    dest = destination_for(db, last, unavailable)
    if not dest and refused:
        # A refusal does not authorize creating a replacement for that playlist.
        return None
    while last["remaining"]:
        limit = min(50, 5000 - dest["count"]) if dest else 50
        rows = db.db.execute("""
            SELECT video,serial FROM import_tracks
            WHERE job=? AND state='missing' AND serial>? ORDER BY serial LIMIT ?
            """, (last["id"], after, limit)).fetchall()
        if not rows and after:
            break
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
            pending = dict(job=last["id"], token=token, kind="create", title=f"Alfredo's __{roman(number)}__",
                           number=number, revision=db.get("revision", 0))
        else:
            last["destination"] = dest["id"]
            pending = dict(job=last["id"], token=token, kind="add", id=dest["id"], title=dest["title"],
                           revision=dest["revision"], change=dest["change"], count=dest["count"],
                           ids=ids, through=rows[-1]["serial"])
        db.set("imports.pending", pending)
        db.set(key, last)
        return pending
    db.set(key, last)
    return None


def confirm(db, last, pending, data):
    require(not db.get("restoreReview"), "Check the affected playlists in Collection after restoring a backup.")
    if pending["kind"] == "create":
        playlist = identifier(data.get("id"), r"[A-Za-z0-9_-]{2,150}")
        require(not db.playlist(playlist) and playlist not in reserved_playlists(db),
                "YouTube Music returned an existing playlist ID. No songs were added.")
        db.create_playlist(dict(id=playlist, title=pending["title"], number=pending["number"], owned=True))
        last["destination"] = playlist
        last["created"] += 1
        return
    dest = db.playlist(pending["id"])
    require(dest and dest["owned"] and dest["complete"] and dest["revision"] == pending["revision"]
            and dest["change"] == pending.get("change", dest["change"])
            and dest["count"] == pending["count"] and pending["id"] == last["destination"],
            "The saved destination changed. Use Check this playlist before continuing.")
    tokens = data.get("tokens", {})
    ids = pending["ids"]
    require(0 < len(ids) <= 50 and len(set(ids)) == len(ids) and isinstance(tokens, dict)
            and set(tokens).issubset(ids) and all(isinstance(value, str) for value in tokens.values()))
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


def adopt(db, last, data, creation=None):
    """Use only the numbered playlist read at the requested address."""
    dest = db.playlist(data["id"])
    require(dest and dest["owned"] and dest["complete"] and dest["count"] <= 4500
            and dest["id"] not in reserved_playlists(db),
            "Choose a numbered playlist you can edit with at least 500 free places and no pending removals.")
    require(dest["revision"] > (creation.get("revision", 0) if creation else 0),
            "Use Read and use this playlist to check the destination first.")
    if creation:
        require(dest["number"] == creation["number"], "That playlist has a different number from the one requested.")
        last["created"] += 1
    last["destination"] = dest["id"]


def resolve(db, last, pending, data):
    # A local edit, including a Like, cannot prove which songs reached Music.
    # Only a later complete Music read of this exact destination can do that.
    if pending["kind"] == "create":
        adopt(db, last, data, pending)
        return
    dest = db.playlist(pending["id"])
    require(dest and dest["complete"] and dest["revision"] > pending["revision"]
            and pending["id"] == last["destination"] and data.get("id", dest["id"]) == dest["id"],
            "Refresh this destination before resolving the last addition.")
    found = [video for video in pending["ids"] if db.db.execute(
        "SELECT 1 FROM entries WHERE playlist=? AND video=?", (dest["id"], video)).fetchone()]
    if len(found) != len(pending["ids"]):
        require(not dest["hidden"] and not db.db.execute(
            "SELECT 1 FROM entries WHERE playlist=? AND video IS NULL LIMIT 1", (dest["id"],)).fetchone(),
            "YouTube Music hid some songs. MMRPGS cannot tell which additions arrived. "
            "The batch is saved. Use Check this playlist again when Music can show all the songs.")
    for video in found:
        mark(db, last, video, "added")


def handle(db, op, data):
    if not op.startswith("imports."):
        return NotImplemented
    op = op.removeprefix("imports.")
    scan, last = db.get("imports.scan"), db.get("imports.last")
    pending = db.get("imports.pending")
    if op == "status":
        return dict(scan=scan, last=last, pending=pending,
                    canAdd=db.can_add, restoreReview=bool(db.get("restoreReview")),
                    initialized=bool(db.get("initialized")), incompleteList=bool(db.get("incompleteList")),
                    hasRefresh=bool(db.get("refresh")),
                    destination=db.playlist(last["destination"]) if last and last["destination"] else None)
    if op == "start":
        return start(db, data, scan, last)
    if op == "choices":
        return [dict(row) for row in db.db.execute(
            "SELECT input,channel,included FROM import_choices ORDER BY name,channel LIMIT 100 OFFSET ?",
            (data.get("offset", 0),))]
    if op == "forget":
        require(not scan, "Finish or discard the current Add Songs operation before changing saved choices.")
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
                SELECT stage,item,detail,skipped,failures,due,reason FROM import_issues
                LEFT JOIN import_retries USING(job,stage,item)
                WHERE job=? ORDER BY skipped,stage,item LIMIT 100 OFFSET ?
                """, (job, data.get("offset", 0)))]
        return [dict(json.loads(row["track"]), state=row["state"]) for row in db.db.execute(
            "SELECT track,state FROM import_tracks WHERE job=? ORDER BY serial LIMIT 50 OFFSET ?",
            (job, data.get("offset", 0)))]
    if op == "protected":
        return bool(db.playlist(data["id"]))
    if op in ("discard", "stage", "choose", "artists", "discover", "stream", "releases", "finish", "skip"):
        job = same_job(scan, data)
        if op == "discard":
            require(not pending or pending["job"] != job, "Check the unconfirmed edit before discarding this request.")
            discard(db, scan)
            db.set("imports.scan", None)
            return True
        require(not scan.get("finishedReading") or op == "finish",
                "The artist scan has already finished. Check the previous edit before using these songs.")
        if op == "stream":
            require(scan["matched"] is not None)
            require(not pending or pending["job"] != job, "Check the unconfirmed edit before resuming.")
            begin_additions(db, scan)
        if op == "discover":
            require(db.db.execute("SELECT 1 FROM import_artists WHERE job=? AND channel=? AND finished=0",
                                  (job, data["channel"])).fetchone())
            queue_albums(db, scan, data["albums"])
        if op == "stage":
            previous = scan["found"]
            save_stage(db, scan, data)
            db.set("imports.scan", scan)
            # Other reads can finish between a Firefox request and its reply.
            # Report only the songs this transaction added to the queue.
            if data["stage"] == "release":
                return dict(scan, newlyFound=scan["found"] - previous)
            return scan
        if op == "choose":
            choose_profiles(db, scan, data)
        if op == "artists":
            if not data.get("after"):
                select_artists(db, scan, data)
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
                                          skip=True, albums=[], rows=[], profiles=[]))
        if op == "finish":
            return finish_scan(db, scan, last)
        db.set("imports.scan", scan)
        return scan
    if op not in ("prepare", "confirm", "resolve", "rejected", "use"):
        return NotImplemented
    # An unconfirmed edit always belongs to exactly one request. A newer
    # request may be reading while the earlier edit awaits verification.
    key = "imports.last"
    if scan and scan.get("streaming") and scan["id"] == data.get("job"):
        last, key = scan, "imports.scan"
    same_job(last, data)
    if op == "prepare":
        return prepare(db, last, data, key)
    if op == "use":
        require(not pending and last["remaining"], "Check the outstanding addition before changing the destination.")
        adopt(db, last, data)
    else:
        require(pending and pending["job"] == last["id"] and pending["token"] == data["token"])
        if op == "confirm":
            confirm(db, last, pending, data)
        elif op == "resolve":
            resolve(db, last, pending, data)
        # Rejections release a reservation only if the caller knows the
        # operation was never sent, refused or explicitly ruled out by hand.
        db.set("imports.pending", None)
    db.set(key, last)
    return last
