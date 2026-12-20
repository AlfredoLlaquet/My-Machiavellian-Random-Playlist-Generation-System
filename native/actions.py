"""Local listening playlists, artist totals, duplicate choices and ratings.

Database.call runs each command in its own transaction. Network requests happen
in Firefox between commands, never while SQLite holds a transaction open.
"""
import json
import random
import re
import secrets
import unicodedata
from array import array
from collections import Counter, defaultdict
from itertools import islice


def setup(db):
    connection = db.db
    for statement in (
        "CREATE TABLE IF NOT EXISTS action_credits(value TEXT PRIMARY KEY, n INTEGER, groups TEXT) WITHOUT ROWID",
        "CREATE TABLE IF NOT EXISTS action_owners(value TEXT PRIMARY KEY, n INTEGER) WITHOUT ROWID",
        "CREATE TABLE IF NOT EXISTS action_subscribed(artist TEXT PRIMARY KEY, channel TEXT) WITHOUT ROWID",
        "CREATE TABLE IF NOT EXISTS action_artists(pos INTEGER PRIMARY KEY, name TEXT, artist TEXT, n INTEGER)",
        "CREATE TABLE IF NOT EXISTS action_duplicates(video TEXT PRIMARY KEY, keeper TEXT, state TEXT DEFAULT 'open')",
        "CREATE INDEX IF NOT EXISTS action_open ON action_duplicates(state,video)",
        "CREATE INDEX IF NOT EXISTS action_multiple ON songs(id) WHERE copies>1",
        "CREATE TABLE IF NOT EXISTS action_memo(seq INTEGER PRIMARY KEY, line TEXT)",
        "CREATE TABLE IF NOT EXISTS action_dirty(value INTEGER PRIMARY KEY)",
    ):
        connection.execute(statement)

    # Count distinct credit combinations, so each new draw and artist list can
    # reuse previous work even after Firefox closes. These counts are per song.
    for table, field in (("action_credits", "artists"), ("action_owners", "owner")):
        # An unavailable or disliked track cannot connect two otherwise
        # unrelated names for the purposes of an artist quota.
        eligible = "NEW.owner IS NOT NULL" if field == "owner" else (
            "NEW.available AND NEW.rating!='dislike' AND NEW.artists!='[]'")
        old_eligible = eligible.replace("NEW.", "OLD.")
        changed = f"OLD.{field} IS NOT NEW.{field} OR ({old_eligible}) != ({eligible})"
        watched = "owner" if field == "owner" else "artists,available,rating"
        add = f"""INSERT INTO {table}(value,n)
            SELECT NEW.{field},1 WHERE {eligible}
            ON CONFLICT(value) DO UPDATE SET n=n+1;"""
        subtract = f"""UPDATE {table} SET n=n-1 WHERE value=OLD.{field} AND ({old_eligible});
            DELETE FROM {table} WHERE value=OLD.{field} AND n=0;"""
        for name, event, body in (
            ("add", "INSERT", add),
            ("subtract", "DELETE", subtract),
            ("change", f"UPDATE OF {watched}", subtract + add),
        ):
            condition = f"WHEN {changed}" if name == "change" else ""
            connection.execute(f"""CREATE TRIGGER IF NOT EXISTS {table}_{name}
                AFTER {event} ON songs {condition} BEGIN {body} END""")
    for event in ("INSERT", "DELETE"):
        connection.execute(f"""CREATE TRIGGER IF NOT EXISTS action_quota_{event}
            AFTER {event} ON action_credits BEGIN
            INSERT INTO action_dirty VALUES(1) ON CONFLICT DO NOTHING; END""")


def clean(name):
    return " ".join(unicodedata.normalize("NFC", name or "").split())


def credit_id(artist):
    value = artist.get("id") or ""
    return value[4:] if value.startswith("MPLAUC") else value


def update_quotas(connection):
    """Match the bookmarklet's conservative quota across aliases and namesakes."""
    if not connection.execute("SELECT 1 FROM action_dirty").fetchone():
        return
    parents = {}

    def root(key):
        parents.setdefault(key, key)
        while parents[key] != key:
            parents[key] = parents[parents[key]]
            key = parents[key]
        return key

    # Iterate distinct credit combinations only. Two appearances of an artist
    # under two different spellings can connect several shared credits.
    def combinations():
        for row in connection.execute("SELECT value FROM action_credits"):
            yield row[0], json.loads(row[0])

    for _, artists in combinations():
        for artist in artists:
            name = clean(artist["name"]).lower()
            channel = credit_id(artist)
            if name and channel:
                parents[root("id:" + channel)] = root("name:" + name)

    def totals():
        keys = {}
        for value, artists in combinations():
            distinct = {root("name:" + clean(a["name"]).lower()) for a in artists if clean(a["name"])}
            numbers = [keys.setdefault(group, len(keys)) for group in distinct]
            yield json.dumps(numbers), value

    connection.executemany("UPDATE action_credits SET groups=? WHERE value=?", totals())
    connection.execute("DELETE FROM action_dirty")


def slots(size):
    """Draw uniform pool positions without replacement, stopping after the last requested track."""
    swaps = {}
    while size:
        # A restrictive quota may send us through the entire catalog. Keep
        # only four bytes per position instead of a large dictionary then.
        if len(swaps) >= 32768:
            remaining = array("I", (swaps.get(i, i) for i in range(1, size + 1)))
            while remaining:
                index = random.randrange(len(remaining))
                value = remaining[index]
                remaining[index] = remaining[-1]
                remaining.pop()
                yield value
            return
        index = random.randint(1, size)
        value = swaps.get(index, index)
        tail = swaps.pop(size, size)
        if index != size:
            swaps[index] = tail
        size -= 1
        yield value


def candidates(connection, size, preferred):
    # Reuse songs that have already passed optional playback checks when
    # replacing unavailable selections. Each returned video is still unique.
    for video in preferred:
        row = connection.execute("""SELECT a.groups FROM pool p JOIN songs s ON s.id=p.video
            JOIN action_credits a ON a.value=s.artists WHERE p.video=?""", (video,)).fetchone()
        if row:
            yield video, tuple(json.loads(row[0]))
    order = slots(size)
    while batch := list(islice(order, 200)):
        placeholders = ",".join("?" * len(batch))
        found = {row[0]: (row[1], row[2]) for row in connection.execute(
            f"""SELECT p.slot,p.video,a.groups FROM pool p JOIN songs s ON s.id=p.video
                JOIN action_credits a ON a.value=s.artists
                WHERE p.slot IN ({placeholders}) AND s.available AND s.rating!='dislike'""", batch)}
        if len(found) != len(batch):
            raise ValueError("The saved drawing pool is incomplete. No playlist was created.")
        for position in batch:
            video, groups = found[position]
            if video not in preferred:
                yield video, tuple(json.loads(groups))


def valid_video(value):
    return isinstance(value, str) and re.fullmatch(r"[a-zA-Z0-9_-]{11}", value)


def integer(value, maximum):
    if type(value) is not int or not 1 <= value <= maximum:
        raise ValueError(f"Enter a whole number from 1 to {maximum:,}.")
    return value


def draw(db, data):
    count = integer(data.get("count"), 5000)
    hundredths = integer(data.get("hundredths"), 10000)
    limit = max(1, (count * hundredths + 5000) // 10000)
    excluded = set(data.get("rejected", []))
    preferred = dict.fromkeys(data.get("preferred", []))
    if len(preferred) > count or not all(map(valid_video, excluded | preferred.keys())):
        raise ValueError("The previous playback results are invalid.")
    size = db.db.execute("SELECT coalesce(max(slot),0) FROM pool").fetchone()[0]
    if size < count:
        raise ValueError(f"Only {size:,} distinct eligible songs are available. Nothing was created.")
    update_quotas(db.db)
    best = []
    for attempt in range(1, 4):
        selected, deferred = [], []
        totals = Counter()
        collaborations = False
        for video, groups in candidates(db.db, size, preferred):
            if video in excluded or not groups:
                continue
            collaborations |= len(groups) > 1
            if any(totals[key] >= limit for key in groups):
                # If no pass satisfies the quota, the randomized rejected
                # songs from the best pass can fill its remaining places.
                if len(deferred) < count:
                    deferred.append((video, groups))
                continue
            totals.update(groups)
            selected.append((video, groups))
            if len(selected) == count:
                break
        if len(selected) + len(deferred) < count:
            raise ValueError("Too few eligible songs remain. No playlist was created.")
        if len(selected) > len(best):
            best, extras = selected, deferred
        if len(best) == count or not collaborations:
            break

    relaxed = len(best) < count
    best.extend(extras[:count - len(best)])
    random.shuffle(best)
    counts = Counter(k for _, groups in best for k in groups)
    return dict(ids=[video for video, _ in best], limit=limit, highest=max(counts.values()),
                relaxed=relaxed, passes=attempt, eligible=size)


def sample_job(db):
    job = db.get("actions.sample")
    if not job:
        return None
    ids, destination = job["ids"], job["destination"]
    if not 1 <= len(ids) <= 5000 or len(set(ids)) != len(ids) or not all(map(valid_video, ids)):
        raise ValueError("The saved listening playlist contains invalid songs.")
    if destination is not None and (not re.fullmatch(r"[a-zA-Z0-9_-]{2,150}", destination)
                                    or destination in job["sources"] or db.playlist(destination)):
        raise ValueError("The listening playlist destination is unsafe. No additions were made.")
    return job


def start_sample(db, data):
    if db.get("actions.sample"):
        raise ValueError("Finish or discard the saved listening playlist first.")
    title = data["title"].strip()
    if not 1 <= len(title) <= 150:
        raise ValueError("Use a playlist title between 1 and 150 characters.")
    if not 1 <= len(data["ids"]) <= 5000 or not all(
        db.db.execute("SELECT 1 FROM pool WHERE video=?", (v,)).fetchone() for v in data["ids"]
    ):
        raise ValueError("An ineligible song was selected. Draw a new selection.")
    db.set("actions.sample", dict(key=secrets.token_hex(12), title=title, ids=data["ids"],
                                  sources=[p["id"] for p in db.playlists()], destination=None,
                                  confirmed=0, sent=min(len(data["ids"]), 50)))
    return sample_job(db)


def advance_sample(db, data):
    job = sample_job(db)
    if not job or job["key"] != data["key"]:
        raise ValueError("The saved listening playlist changed.")
    if job["destination"] is None:
        if not data.get("destination"):
            raise ValueError("The new playlist could not be identified. Check YouTube Music.")
        job["destination"] = data["destination"]
        job["confirmed"] = job["sent"]
    else:
        if job["destination"] != data.get("destination"):
            raise ValueError("The playlist destination changed. No songs were added.")
        confirmed = integer(data.get("confirmed"), len(job["ids"]))
        if not job["confirmed"] <= confirmed <= job["sent"]:
            raise ValueError("The new playlist has an unexpected number of songs. Additions stopped.")
        if data.get("acknowledged") and confirmed != job["sent"]:
            raise ValueError("The addition does not match the saved batch.")
        job["confirmed"] = confirmed
        job["sent"] = confirmed if data.get("acknowledged") else min(len(job["ids"]), confirmed + 50)
        if data.get("complete") and confirmed == len(job["ids"]):
            db.set("actions.sample", None)
            return
    db.set("actions.sample", job)
    return sample_job(db)


def artist_list(db, data):
    """Count distinct tracks by album owner. Ambiguous text credits remain unassigned."""
    minimum = integer(data.get("minimum"), 2147483647)
    known = defaultdict(set)
    totals = defaultdict(Counter)
    ambiguous = 0

    def owners():
        for raw, count in db.db.execute("SELECT value,n FROM action_owners"):
            owner = json.loads(raw)
            name = clean(owner["name"])
            if name:
                yield name, credit_id(owner), count

    for name, channel, count in owners():
        if channel:
            known[name.lower()].add(channel)
    for name, channel, count in owners():
        if not channel and len(known[name.lower()]) > 1:
            ambiguous += count
            continue
        identity = channel or next(iter(known[name.lower()]), None)
        totals[identity or "name:" + name.lower()][name] += count
    listed = []
    for key, names in totals.items():
        count = sum(names.values())
        if count >= minimum:
            display = min(names, key=lambda n: (-names[n], n.lower(), n))
            listed.append((display, None if key.startswith("name:") else key, count))
    listed.sort(key=lambda t: (-t[2], t[0].lower(), t[0]))
    db.db.execute("DELETE FROM action_artists")
    db.db.executemany("INSERT INTO action_artists(name,artist,n) VALUES (?,?,?)", listed)
    total = db.db.execute("SELECT songs FROM totals").fetchone()[0]
    assigned = sum(sum(names.values()) for names in totals.values())
    return dict(count=len(listed), unassigned=total - assigned, ambiguous=ambiguous)


def artist_page(db, data):
    offset = data.get("offset", 0)
    return [dict(row) for row in db.db.execute("""
        SELECT a.name,a.artist AS id,a.n AS count,s.channel FROM action_artists a
        LEFT JOIN action_subscribed s ON s.artist=a.artist
        WHERE a.pos>? ORDER BY a.pos LIMIT 100""", (offset,))]


def subscribed(db, data):
    artist, channel = data["id"], data["channel"]
    if (not re.fullmatch(r"UC[\w-]+", artist, re.ASCII)
            or not re.fullmatch(r"UC[\w-]{22}", channel, re.ASCII)
            or not db.db.execute("SELECT 1 FROM action_artists WHERE artist=?", (artist,)).fetchone()):
        raise ValueError("The subscription could not be matched to a listed artist.")
    db.db.execute("INSERT OR REPLACE INTO action_subscribed VALUES(?,?)", (artist, channel))


def memo(db, line):
    db.db.execute("INSERT INTO action_memo(line) VALUES (?)", (line,))


def begin_duplicates(db, data):
    if db.get("actions.removal"):
        raise ValueError("Check the outstanding deletion before starting another search.")
    db.db.execute("DELETE FROM action_duplicates")
    db.db.execute("DELETE FROM action_memo")
    db.db.execute("INSERT INTO action_duplicates(video) SELECT id FROM songs WHERE copies>1")
    total = db.db.execute("SELECT count(*) FROM action_duplicates").fetchone()[0]
    db.set("actions.duplicates", dict(total=total, done=0, removed=0, skipped=0))
    memo(db, f"Found {total:,} repeated video IDs.")


def copies(db, video):
    return [dict(row) for row in db.db.execute("""
        SELECT e.entry, e.playlist, e.position, e.token, e.removable, p.title, p.revision
        FROM entries e JOIN playlists p ON e.playlist=p.id
        WHERE e.video=? AND p.complete=1 ORDER BY p.number,p.id,e.position""", (video,))]


def identity(copy):
    return dict(playlist=copy["playlist"], token=copy["token"])


def duplicate_status(db, data):
    progress = db.get("actions.duplicates")
    if not progress:
        return None
    status = {**progress, "pending": db.get("actions.removal"), "group": None}
    pending = status["pending"]
    if pending:
        playlist = db.playlist(pending["playlist"])
        pending["refreshed"] = bool(playlist and playlist["revision"] > pending["revision"])
        pending["missing"] = playlist is None
    row = db.db.execute("""SELECT video,keeper FROM action_duplicates
        WHERE state='open' ORDER BY video LIMIT 1""").fetchone()
    if row:
        video, keeper = row
        song = db.song(video) or {}
        occurrences = copies(db, video)
        offset = data.get("offset", 0)
        status["group"] = dict(video=video, title=song.get("title", ""),
                               artists=song.get("artists", []), duration=song.get("duration"),
                               keeper=json.loads(keeper) if keeper else None,
                               total=len(occurrences), copies=occurrences[offset:offset + 200])
    return status


def close_group(db, video, message=None):
    if message:
        memo(db, f"{video} — {message}")
    db.db.execute("UPDATE action_duplicates SET state=? WHERE video=?",
                  ("skipped" if message else "done", video))
    progress = db.get("actions.duplicates")
    progress["done"] += 1
    if message:
        progress["skipped"] += 1
    db.set("actions.duplicates", progress)


def prepare_removal(db, data):
    """Record the exact keeper and up to 50 distinct playlist entries before sending a deletion."""
    status = duplicate_status(db, {})
    if not status or status["pending"]:
        raise ValueError("A previous deletion still needs attention.")
    group = status["group"]
    if not group or group["video"] != data["video"]:
        raise ValueError("The chosen group has changed. No entries were deleted.")
    video = group["video"]
    if data.get("skip"):
        close_group(db, video, "Skipped by choice.")
        return
    keep = group["keeper"] or data.get("keep")
    entries = copies(db, video)
    if len(entries) < 2:
        close_group(db, video)
        return
    if not keep or not keep.get("token") or not any(identity(c) == keep for c in entries):
        close_group(db, video, "Could not identify the copy to keep. No further entries were removed.")
        return
    counts = Counter((c["playlist"], c["token"]) for c in entries)
    if counts[(keep["playlist"], keep["token"])] != 1:
        close_group(db, video, "Several entries have the same identifier. No further entries were removed.")
        return
    if not group["keeper"]:
        db.db.execute("UPDATE action_duplicates SET keeper=? WHERE video=?", (json.dumps(keep), video))
        memo(db, f"{video} — Keeping {keep['token']} in {keep['playlist']}.")
    removable = [c for c in entries if c["removable"] and c["token"] and identity(c) != keep
                 and counts[(c["playlist"], c["token"])] == 1]
    if not removable:
        close_group(db, video, "Other copies are read-only or lack a unique entry identifier.")
        return
    target = removable[0]
    tokens = [c["token"] for c in removable if c["playlist"] == target["playlist"]][:50]
    pending = dict(key=secrets.token_hex(12), video=video, playlist=target["playlist"],
                   title=target["title"], revision=target["revision"], tokens=tokens, keep=keep)
    db.set("actions.removal", pending)
    memo(db, f"{video} — Requested removal from {target['title']} ({target['playlist']}): {', '.join(tokens)}.")
    return pending


def finish_removal(db, data):
    pending = db.get("actions.removal")
    if not pending or pending["key"] != data["key"]:
        raise ValueError("This deletion no longer matches the saved request.")
    video, playlist, tokens = pending["video"], pending["playlist"], pending["tokens"]
    target = db.playlist(playlist)
    if data.get("unsent"):
        memo(db, f"{video} — Stopped before Music received the request.")
        db.set("actions.removal", None)
        return
    if data.get("skipMissing"):
        if target:
            raise ValueError("The playlist is back in the collection. Check the removal before continuing.")
        close_group(db, video, "The playlist left the collection. The last removal remains unconfirmed.")
        db.set("actions.removal", None)
        return
    entries = copies(db, video)
    matched = [c for c in entries if c["playlist"] == playlist and c["token"] in tokens]
    closed = False
    if data.get("afterRefresh"):
        if not target or target["revision"] <= pending["revision"]:
            raise ValueError(f"Refresh {pending['title']} in Collection before checking this deletion.")
        # Missing or ambiguous tokens cannot safely authorize a retry.
        unknown = any(c["playlist"] == playlist and not c["token"] for c in entries)
        absent = 0 if unknown else len(tokens) - len(matched)
        memo(db, f"{video} — Checked {pending['title']}. {absent} confirmed absent. No automatic retry.")
        if unknown or matched:
            close_group(db, video, "Remaining or unidentified copies were left alone.")
            closed = True
    else:
        if (not target or target["revision"] != pending["revision"] or len(matched) != len(tokens)
                or {c["token"] for c in matched} != set(tokens)
                or not any(identity(c) == pending["keep"] for c in entries)
                or any(identity(c) == pending["keep"] for c in matched)):
            raise ValueError("The saved entries changed during deletion. Review the affected playlist.")
        for copy in matched:
            db.remove(copy["entry"])
        absent = len(matched)
        memo(db, f"{video} — Removed {absent} from {pending['title']}.")
    if not closed and len(entries) - (0 if data.get("afterRefresh") else absent) < 2:
        close_group(db, video)
    progress = db.get("actions.duplicates")
    progress["removed"] += absent
    db.set("actions.duplicates", progress)
    db.set("actions.removal", None)


def memo_page(db, data):
    lines, size = [], 0
    for line, in db.db.execute(
            "SELECT line FROM action_memo WHERE seq>? ORDER BY seq LIMIT 500", (data.get("offset", 0),)):
        lines.append(line)
        size += len(json.dumps(line))
        if size > 600000:
            break
    return lines


def start_likes(db, data):
    order = [p["id"] for p in db.playlists()]
    random.shuffle(order)
    job = dict(order=order, index=0, position=0, liked=0, skipped=0)
    db.set("actions.likes", job)
    return job


def next_like(db, data):
    """Read one eligible song at a time in a saved random playlist order."""
    job = db.get("actions.likes")
    if not job:
        return None
    while job["index"] < len(job["order"]):
        playlist = job["order"][job["index"]]
        row = db.db.execute("""
            SELECT e.position,e.video,s.title FROM entries e JOIN songs s ON e.video=s.id
            WHERE e.playlist=? AND e.position>? AND s.available AND s.rating='unrated'
            ORDER BY e.position LIMIT 1""", (playlist, job["position"])).fetchone()
        if row:
            return dict(index=job["index"], total=len(job["order"]), liked=job["liked"], skipped=job["skipped"],
                        playlist=playlist, playlistTitle=db.playlist(playlist)["title"], **dict(row))
        job["position"] = 0
        job["index"] += 1
        db.set("actions.likes", job)
    return dict(done=True, liked=job["liked"], skipped=job["skipped"])


def record_like(db, data):
    row = next_like(db, {})
    if not row or row.get("done") or any(data[k] != row[k] for k in ("video", "playlist", "position")):
        raise ValueError("This rating does not match the saved song. No rating was changed locally.")
    job = db.get("actions.likes")
    if data.get("skipped"):
        job["skipped"] += 1
    else:
        db.like(row["video"])
        job["liked"] += 1
    job["position"] = row["position"]
    db.set("actions.likes", job)


COMMANDS = {
    "draw": draw, "sampleStart": start_sample, "sampleAdvance": advance_sample,
    "list": artist_list, "artists": artist_page, "subscribed": subscribed,
    "duplicatesStart": begin_duplicates, "duplicates": duplicate_status,
    "remove": prepare_removal, "removed": finish_removal, "memo": memo_page,
    "likesStart": start_likes, "nextLike": next_like, "liked": record_like,
}


def handle(db, op, data):
    if op == "actions.sample":
        return sample_job(db)
    if op == "actions.discardSample":
        db.set("actions.sample", None)
        return
    if op == "actions.likeStatus":
        return db.get("actions.likes")
    if op == "actions.duplicates" and not db.ready:
        return None
    action = COMMANDS.get(op.removeprefix("actions."))
    if action is None or not op.startswith("actions."):
        return NotImplemented
    db.require_ready()
    return action(db, data)

