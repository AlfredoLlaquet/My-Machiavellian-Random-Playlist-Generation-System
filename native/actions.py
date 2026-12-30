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

    setup_likes(db)
    setup_artists(db)
    setup_duplicates(db)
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


class ArtistGroups:
    """Connect aliases through either a shared name or a shared channel."""

    def __init__(self):
        self.parents = {}

    def root(self, key):
        while key in self.parents and self.parents[key] != key:
            self.parents[key] = self.parents.get(self.parents[key], self.parents[key])
            key = self.parents[key]
        return key

    def link(self, first, second):
        self.parents[self.root(first)] = self.root(second)
        self.parents.setdefault(second, second)


def update_quotas(db):
    """Keep the alias dictionary once per catalog, not once per credit."""
    connection = db.db
    revision = db.get("actions.quotaRevision")
    if revision and not connection.execute("SELECT 1 FROM action_dirty").fetchone():
        if getattr(db, "quota_revision", None) != revision:
            cache_aliases(db, revision, db.get("actions.aliases"))
        return
    groups = ArtistGroups()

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
                groups.link("id:" + channel, "name:" + name)

    # Keep every spelling and channel in the same group. A saved selection
    # must still recognize an alias after its source playlist disappears.
    aliases = defaultdict(list)
    for key in groups.parents:
        aliases[groups.root(key)].append(key)

    def totals():
        for value, artists in combinations():
            distinct = {groups.root("name:" + clean(a["name"]).lower()) for a in artists if clean(a["name"])}
            yield json.dumps(sorted(distinct)), value

    connection.executemany("UPDATE action_credits SET groups=? WHERE value=?", totals())
    connection.execute("DELETE FROM action_dirty")
    revision = secrets.token_hex(12)
    db.set("actions.quotaRevision", revision)
    db.set("actions.aliases", aliases)
    cache_aliases(db, revision, aliases)


def cache_aliases(db, revision, aliases):
    db.quota_revision = revision
    db.aliases = aliases
    db.artist_roots = {key: root for root, keys in aliases.items() for key in keys}


def selection_groups(db, saved):
    # A refresh can remove a link or reveal a new one. Connect the original
    # identities to today's groups without changing the catalog for later draws.
    groups = ArtistGroups()
    for artist, keys in saved.items():
        for key in keys:
            groups.link(db.artist_roots.get(key, key), artist)
    return groups


def remember_aliases(db, groups, used, previous):
    aliases = defaultdict(set)
    for artist in used:
        aliases[artist].update(db.aliases.get(artist, [artist]))
    for artist in groups.parents:
        root = groups.root(artist)
        if root in used:
            aliases[root].update(db.aliases.get(artist, [artist]))
            aliases[root].update(previous.get(artist, []))
    return {artist: sorted(keys) for artist, keys in aliases.items()}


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
    db.draw_aliases = {}
    return select_songs(db, count, limit, excluded, preferred)


def sample_ratings(db, data):
    rows = data.get("ratings")
    if not isinstance(rows, list) or not 1 <= len(rows) <= 50:
        raise ValueError("Save between 1 and 50 song ratings at a time.")
    ratings = {}
    for row in rows:
        if (not isinstance(row, dict) or not valid_video(row.get("id")) or row["id"] in ratings
                or row.get("rating") not in ("like", "dislike", "unrated")):
            raise ValueError("The song ratings are incomplete or repeated. No ratings were saved.")
        ratings[row["id"]] = row["rating"]
    db.save_ratings(ratings)


def selection_credits(db, ids, saved, groups):
    """Reuse the original credits for retained songs. Read only new candidates."""
    credits = {v: saved[v] for v in ids if v in saved}
    missing = [v for v in ids if v not in saved]
    for start in range(0, len(missing), 400):
        batch = missing[start:start + 400]
        for video, value in db.db.execute(f"""SELECT s.id,a.groups FROM songs s
                JOIN action_credits a ON a.value=s.artists
                WHERE s.id IN ({','.join('?' * len(batch))})""", batch):
            credits[video] = json.loads(value)
    if len(credits) != len(ids) or not all(credits.values()):
        raise ValueError("The selection has a repeated song or missing artist credits. MMRPGS stopped before adding more songs.")
    return {video: sorted({groups.root(artist) for artist in artists}) for video, artists in credits.items()}


def artist_counts(credits):
    return Counter(artist for artists in credits.values() for artist in artists)


def verify_selection(db, job):
    summary = job["summary"]
    update_quotas(db)
    previous = job.get("aliases", getattr(db, "draw_aliases", {}))
    groups = selection_groups(db, previous)
    credits = selection_credits(db, job["ids"], job.get("credits", {}), groups)
    totals = artist_counts(credits)
    highest = max(totals.values(), default=0)
    if highest > summary["limit"]:
        raise ValueError("The revised selection exceeds the saved artist limit. MMRPGS stopped before adding more songs.")
    summary["highest"] = highest
    job["credits"] = credits
    job["aliases"] = remember_aliases(db, groups, totals, previous)


def sample_replacements(db, data):
    # Zero means Firefox has finished looking. Count the artists for the
    # actual playlist after leaving out any final dislikes.
    count = data.get("count")
    if type(count) is not int or not 0 <= count <= 50:
        raise ValueError("Choose up to 50 replacement songs at a time.")
    limit = integer(data.get("limit"), 5000)
    retained, rejected = data.get("ids"), data.get("rejected", [])
    if (not isinstance(retained, list) or not isinstance(rejected, list) or len(retained) + count > 5000
            or not all(map(valid_video, retained)) or not all(map(valid_video, rejected))
            or len(set(retained)) != len(retained)):
        raise ValueError("The selection is invalid. No replacement songs were chosen.")
    result = select_songs(db, count, limit, set(retained).union(rejected), {}, retained)
    return {"ids": result["ids"], "highest": result["highest"]}


def select_songs(db, count, limit, excluded, preferred, retained=None):
    size = db.db.execute("SELECT coalesce(max(slot),0) FROM pool").fetchone()[0]
    update_quotas(db)
    fixed = Counter()
    saved = db.get("actions.sample") if retained is not None else None
    previous = (saved or {}).get("aliases", getattr(db, "draw_aliases", {}))
    links = selection_groups(db, previous)
    if retained:
        fixed = artist_counts(selection_credits(db, retained, (saved or {}).get("credits", {}), links))
    if not count:
        return dict(ids=[], highest=max(fixed.values(), default=0))
    best, extras = [], []
    for attempt in range(1, 4):
        # A duet can use the last place for both artists. Carry forward
        # playback approvals on the first pass only. Give a fresh draw a
        # chance, then try the solo recordings kept out by earlier choices.
        if attempt == 2:
            preferred = {}
        if attempt == 3:
            preferred = {video: None for video, groups in extras if len(groups) == 1}
        selected, deferred = [], []
        totals = fixed.copy()
        collaborations = False
        for video, groups in candidates(db.db, size, preferred):
            if video in excluded or not groups:
                continue
            groups = {links.root(key) for key in groups}
            collaborations |= len(groups) > 1
            if any(totals[key] >= limit for key in groups):
                # The last attempt gives solo recordings a head start.
                # Every attempt enforces the same maximum.
                if len(deferred) < count:
                    deferred.append((video, groups))
                continue
            totals.update(groups)
            selected.append((video, groups))
            if len(selected) == count:
                break
        if attempt == 1 or len(selected) > len(best):
            best, extras = selected, deferred
        if len(best) == count or not collaborations:
            break

    random.shuffle(best)
    fixed.update(k for _, groups in best for k in groups)
    if not saved:
        db.draw_aliases = remember_aliases(db, links, fixed, previous)
    return dict(ids=[video for video, _ in best], limit=limit, highest=max(fixed.values(), default=0),
                passes=attempt, eligible=size)


def check_sample_destination(db, job, destination):
    from database import PLAYLIST_ID

    pending = db.get("imports.pending") or {}
    if (not isinstance(destination, str) or not PLAYLIST_ID.fullmatch(destination)
            or destination.startswith(("VL", "RD")) or destination in job["sources"]
            or db.playlist(destination) or db.needs_review(destination)
            or destination == pending.get("id") or destination in removal_playlists(db)):
        raise ValueError("The listening playlist destination is unsafe. No additions were made.")


def sample_job(db, overview=False, *, internal=False):
    from database import PLAYLIST_ID

    job = db.get("actions.sample")
    if not job:
        return None
    ids, sources = job.get("ids"), job.get("sources")
    if (not isinstance(ids, list) or not 1 <= len(ids) <= 5000 or not all(map(valid_video, ids))
            or len(set(ids)) != len(ids)):
        raise ValueError("The saved listening playlist contains invalid songs.")
    # Version 3.0.1 saved the selection and batch boundaries, but no
    # sequence number. Its first verified update starts at zero.
    job.setdefault("sequence", 0)
    if (not isinstance(sources, list) or not sources
            or not all(isinstance(s, str) and PLAYLIST_ID.fullmatch(s) for s in sources)
            or not isinstance(job.get("key"), str) or not job["key"]
            or not isinstance(job.get("title"), str) or not 1 <= len(job["title"].strip()) <= 150
            or not all(type(job.get(k)) is int for k in ("sent", "confirmed", "sequence"))
            or job["sequence"] < 0 or "destination" not in job
            or not 0 <= job["confirmed"] <= job["sent"] <= min(len(ids), job["confirmed"] + 50)):
        raise ValueError("The saved listening playlist is incomplete. MMRPGS stopped before adding more songs.")
    if job["destination"] is None:
        if job["confirmed"] or not job["sent"]:
            raise ValueError("The saved creation request is incomplete. Check your playlists in YouTube Music.")
    else:
        try:
            check_sample_destination(db, job, job["destination"])
        except ValueError:
            if overview:
                # The dashboard can still offer to discard a selection if
                # the listening playlist has since joined the collection.
                return dict(key=job["key"], title=job["title"], unsafe=True)
            raise
    if not internal:
        job.pop("credits", None)
        job.pop("aliases", None)
    return job


def sample_details(db, data):
    """Look up only selected songs that Music did not return under their original IDs."""
    job = sample_job(db)
    ids = data.get("ids")
    if (not job or job["key"] != data.get("key") or job["sequence"] != data.get("sequence")
            or not isinstance(ids, list) or not 1 <= len(ids) <= job["sent"]
            or not all(map(valid_video, ids)) or len(set(ids)) != len(ids)
            or not set(ids).issubset(job["ids"][:job["sent"]])):
        raise ValueError("The saved selection changed during the playlist check.")
    rows = []
    for start in range(0, len(ids), 400):
        batch = ids[start:start + 400]
        for video, title, duration, artists in db.db.execute(
                f"SELECT id,title,duration,artists FROM songs WHERE id IN ({','.join('?' * len(batch))})", batch):
            rows.append(dict(id=video, title=title, duration=duration, artists=json.loads(artists)))
    return rows


def restore_samples(db, current):
    # A backup can predate a successful second creation attempt. The live
    # job, when present, was already retained by Database._protect_edits.
    job = db.get("actions.sample")
    if (job and job.get("creationReady")
            and not current.execute("SELECT 1 FROM settings WHERE key='actions.sample'").fetchone()):
        job.pop("creationReady")
        db.set("actions.sample", job)


def sample_status(db, data):
    eligible = db.db.execute("SELECT coalesce(max(slot),0) FROM pool").fetchone()[0]
    return dict(**saved_coverage(db), eligible=eligible, job=sample_job(db, overview=True))


def start_sample(db, data):
    from database import TITLE, NUMERALS

    if db.get("actions.sample"):
        raise ValueError("Finish the playlist or discard the saved selection first.")
    title = data["title"].strip()
    if not 1 <= len(title) <= 150:
        raise ValueError("Use a playlist title between 1 and 150 characters.")
    match = TITLE.fullmatch(title)
    if match and match["numeral"] in NUMERALS:
        raise ValueError("Use a name outside the numbered collection for a listening playlist.")
    if not 1 <= len(data["ids"]) <= 5000 or not all(
        db.db.execute("SELECT 1 FROM pool WHERE video=?", (v,)).fetchone() for v in data["ids"]
    ):
        raise ValueError("An ineligible song was selected. Draw a new selection.")
    summary = {k: data[k] for k in ("limit", "highest", "eligible", "rejected", "failedChecks", "disliked",
                                    "requested", "hundredths", "passes", "read", "unknown", "replacements")
               if type(data.get(k)) is int and data[k] >= 0}
    summary.setdefault("requested", len(data["ids"]))
    summary.setdefault("disliked", 0)
    maximum = min(len(data["ids"]), 50)
    sent = integer(data.get("firstCount", maximum), maximum)
    job = dict(key=secrets.token_hex(12), title=title, ids=data["ids"],
                                  sources=[p["id"] for p in db.playlists()], destination=None,
                                  confirmed=0, sent=sent, sequence=0, summary=summary,
                                  checkPlayback=data.get("checkPlayback") is True)
    requested = integer(summary["requested"], 5000)
    if requested < len(job["ids"]):
        raise ValueError("The selection exceeds the number requested.")
    if "hundredths" in summary:
        percent = integer(summary["hundredths"], 10000)
        summary["limit"] = max(1, (requested * percent + 5000) // 10000)
    if "limit" in summary:
        integer(summary["limit"], 5000)
        verify_selection(db, job)
    db.set("actions.sample", job)
    db.draw_aliases = {}
    return sample_job(db)


def reserve_sample_batch(db, job, data):
    """Save exactly the songs Firefox checked before it asks Music to add them."""
    start = job["confirmed"]
    remaining = len(job["ids"]) - start
    # When every song in a group was disliked and no replacement exists,
    # Firefox can skip the group and prepare the following songs instead.
    replaced = integer(data.get("replacedCount", min(50, remaining)), remaining)
    batch = data["batch"]
    if (not isinstance(batch, list) or len(batch) > min(50, replaced) or not all(map(valid_video, batch))
            or (not batch and (not start or replaced != remaining))):
        raise ValueError("The next group of songs is invalid. MMRPGS stopped before adding more songs.")
    previous = job["ids"][start:start + replaced]
    new = set(batch).difference(previous)
    if any(not db.db.execute("SELECT 1 FROM pool WHERE video=?", (v,)).fetchone() for v in new):
        raise ValueError("A replacement song is no longer eligible. MMRPGS stopped before adding more songs.")
    job["ids"][start:start + replaced] = batch
    job["sent"] = start + len(batch)
    summary = data.get("summary", {})
    job.setdefault("summary", {}).update({k: summary[k] for k in ("highest", "disliked", "failedChecks", "rejected", "read", "unknown", "replacements")
                                          if type(summary.get(k)) is int and summary[k] >= 0})


def verified_selection(job, checked):
    """Keep earlier confirmations and move only the missing part of the last group back into the queue."""
    sent = job["ids"][:job["sent"]]
    if (not isinstance(checked, list) or not 1 <= len(checked) <= len(sent)
            or not all(map(valid_video, checked)) or len(set(checked)) != len(checked)):
        raise ValueError("MMRPGS could not verify the songs in the playlist.")
    found = set(checked)
    if not found.issubset(sent) or not found.issuperset(sent[:job["confirmed"]]):
        raise ValueError("The playlist check did not account for all previously confirmed songs.")
    job["ids"][:len(sent)] = [v for v in sent if v in found] + [v for v in sent if v not in found]
    return len(checked)


def advance_sample(db, data):
    job = sample_job(db, internal=True)
    if (not job or job["key"] != data["key"] or
            data.get("sequence", job["sequence"]) != job["sequence"]):
        raise ValueError("The saved listening playlist changed.")
    if "batch" in data and (data.get("sequence") != job["sequence"] or data.get("acknowledged")
                            or data.get("complete") or (job["destination"] is None and not data.get("retryCreation"))):
        raise ValueError("The saved selection cannot be changed while an edit is unconfirmed.")
    if job["destination"] is None:
        if data.get("retryCreation"):
            if not job.pop("creationReady", False):
                raise ValueError("Creation may have succeeded. Check the playlist in YouTube Music.")
            if "batch" in data:
                reserve_sample_batch(db, job, data)
        elif job.get("creationReady"):
            raise ValueError("Choose Create saved playlist to send the selection.")
        elif data.get("refused"):
            job["creationReady"] = True
        else:
            check_sample_destination(db, job, data.get("destination"))
            if data.get("inspect"):
                return sample_job(db)
            if "checked" in data:
                job["sent"] = job["confirmed"] = verified_selection(job, data["checked"])
                job.setdefault("summary", {})["groups"] = 1
            # A new playlist ID proves creation. Only a read can establish
            # which of the first songs made it into that playlist.
            job["destination"] = data["destination"]
    else:
        if job["destination"] != data.get("destination"):
            raise ValueError("The playlist destination changed. MMRPGS stopped before adding more songs.")
        confirmed = integer(data.get("confirmed"), len(job["ids"]))
        if "checked" in data and (not data.get("verified") or "batch" in data
                                  or verified_selection(job, data["checked"]) != confirmed):
            raise ValueError("The playlist check did not match the saved progress.")
        if not job["confirmed"] <= confirmed <= job["sent"]:
            raise ValueError("The new playlist has an unexpected number of songs. Additions stopped.")
        if data.get("acknowledged") and confirmed != job["sent"]:
            raise ValueError("The addition does not match the saved batch.")
        if confirmed > job["confirmed"]:
            summary = job.setdefault("summary", {})
            # Earlier versions did not count groups. A partial write can
            # contain fewer than 50 songs, so never guess the missing count.
            if not job["confirmed"] or "groups" in summary:
                summary["groups"] = summary.get("groups", 0) + 1
        job["confirmed"] = confirmed
        if "batch" in data:
            reserve_sample_batch(db, job, data)
        else:
            settled = data.get("acknowledged") or data.get("refused") or data.get("verified")
            job["sent"] = confirmed if settled else min(len(job["ids"]), confirmed + 50)
        if data.get("complete") and confirmed == len(job["ids"]):
            db.set("actions.sample", None)
            return
    if "batch" in data and "credits" in job:
        if set(job["ids"]) != job["credits"].keys() or len(job["ids"]) != len(job["credits"]):
            verify_selection(db, job)
        else:
            job["summary"]["highest"] = max(artist_counts(job["credits"]).values())
    job["sequence"] += 1
    db.set("actions.sample", job)
    return sample_job(db)


def setup_artists(db):
    # Music can use one subscription channel for several artist profiles.
    # Keep one reservation per channel even when the next list changes.
    for statement in (
        """CREATE TABLE IF NOT EXISTS action_pending_subscriptions(
            channel TEXT PRIMARY KEY, artist TEXT NOT NULL, name TEXT NOT NULL, token TEXT NOT NULL
        ) WITHOUT ROWID""",
        "CREATE INDEX IF NOT EXISTS action_pending_artist ON action_pending_subscriptions(artist)",
        "CREATE INDEX IF NOT EXISTS action_subscribed_channel ON action_subscribed(channel)",
        "CREATE INDEX IF NOT EXISTS action_listed_artist ON action_artists(artist)",
    ):
        db.db.execute(statement)


def saved_coverage(db):
    plan = db.get("refresh") or {}
    playlists = db.db.execute("SELECT id,complete,hidden FROM playlists").fetchall()
    copies = {row["id"] for row in playlists if row["complete"]}
    return dict(
        saved=len(copies), unread=len(playlists) - len(copies),
        older=sum(item["id"] in copies for item in plan.get("remaining", [])),
        review=len(db.get("reviewPlaylists", [])), incomplete=bool(db.get("incompleteList")),
        hidden=sum(row["hidden"] for row in playlists),
    )


def artist_status(db, data):
    waiting = db.db.execute("SELECT remaining FROM album_work WHERE seeded=1").fetchone()
    return dict(
        **saved_coverage(db),
        unresolved=db.db.execute("SELECT unresolved FROM totals").fetchone()[0],
        waiting=waiting[0] if waiting else 0,
        pending=db.db.execute("SELECT count(*) FROM action_pending_subscriptions").fetchone()[0],
    )


def artist_list(db, data):
    """Count distinct tracks by album owner. Ambiguous text credits remain unassigned."""
    minimum = integer(data.get("minimum", 15), 2147483647)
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
            known[name.casefold()].add(channel)
    for name, channel, count in owners():
        if not channel and len(known[name.casefold()]) > 1:
            ambiguous += count
            continue
        identity = channel or next(iter(known[name.casefold()]), None)
        totals[identity or "name:" + name.casefold()][name] += count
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
    rows = db.db.execute("""
        SELECT a.name,a.artist AS id,a.n AS count,s.channel,
               (SELECT channel FROM action_pending_subscriptions p WHERE p.artist=a.artist) AS pending
        FROM action_artists a
        LEFT JOIN action_subscribed s ON s.artist=a.artist
        WHERE a.pos>? ORDER BY a.pos LIMIT 100""", (offset,))
    return [{**row} if row["pending"] else {key: row[key] for key in ("name", "id", "count", "channel")}
            for row in rows]


def listed_artist(db, data):
    artist, channel = data["id"], data["channel"]
    if (not isinstance(artist, str) or not re.fullmatch(r"UC[\w-]+", artist, re.ASCII)
            or not isinstance(channel, str) or not re.fullmatch(r"UC[\w-]{22}", channel, re.ASCII)):
        raise ValueError("The subscription could not be matched to a listed artist.")
    name = db.db.execute("SELECT name FROM action_artists WHERE artist=?", (artist,)).fetchone()
    if not name:
        raise ValueError("The artist list changed. Make the list again.")
    return artist, channel, name[0]


def subscribed(db, data):
    """Remember a subscription already confirmed by the artist page."""
    artist, channel, _ = listed_artist(db, data)
    if db.db.execute("SELECT 1 FROM action_pending_subscriptions WHERE artist=? OR channel=?",
                     (artist, channel)).fetchone():
        raise ValueError("Choose Check pending subscriptions to verify this channel first.")
    db.db.execute("INSERT OR IGNORE INTO action_subscribed VALUES(?,?)", (artist, channel))


def start_subscription(db, data):
    artist, channel, name = listed_artist(db, data)
    if db.db.execute("SELECT 1 FROM action_pending_subscriptions WHERE artist=? OR channel=?",
                     (artist, channel)).fetchone():
        return {"pending": True}
    previous = db.db.execute("SELECT channel FROM action_subscribed WHERE artist=?", (artist,)).fetchone()
    if previous:
        return {"channel": previous[0]}
    if data.get("subscribed") is True or db.db.execute(
            "SELECT 1 FROM action_subscribed WHERE channel=?", (channel,)).fetchone():
        subscribed(db, data)
        return {"channel": channel}
    if data.get("subscribed") is not False:
        raise ValueError("YouTube Music did not show whether you already subscribe to this artist.")
    token = secrets.token_hex(16)
    db.db.execute("INSERT INTO action_pending_subscriptions VALUES(?,?,?,?)", (channel, artist, name, token))
    return {"token": token}


def finish_subscription(db, data):
    if type(data.get("confirmed")) is not bool:
        raise ValueError("Check whether you subscribe to this artist before continuing.")
    removed = db.db.execute("""DELETE FROM action_pending_subscriptions
                               WHERE artist=? AND channel=? AND token=?""",
                            (data["id"], data["channel"], data["token"]))
    if removed.rowcount != 1:
        raise ValueError("The saved subscription request changed. Check pending subscriptions again.")
    if data["confirmed"]:
        db.db.execute("INSERT OR REPLACE INTO action_subscribed VALUES(?,?)", (data["id"], data["channel"]))


def pending_subscriptions(db, data):
    return [dict(row) for row in db.db.execute("""
        SELECT artist AS id,channel,name,token FROM action_pending_subscriptions
        WHERE channel>? ORDER BY channel LIMIT 100""", (data.get("after", ""),))]


def restore_artists(db, current):
    # The database has already merged confirmed subscriptions from both
    # copies. Keep every other attempt and reject any late pre-restore reply.
    db.db.executemany("INSERT OR REPLACE INTO action_pending_subscriptions VALUES(?,?,?,?)",
                      current.execute("SELECT channel,artist,name,token FROM action_pending_subscriptions"))
    db.db.execute("""DELETE FROM action_pending_subscriptions
                     WHERE channel IN (SELECT channel FROM action_subscribed)""")
    db.db.execute("UPDATE action_pending_subscriptions SET token=lower(hex(randomblob(16)))")


def setup_duplicates(db):
    db.db.execute("""CREATE TABLE IF NOT EXISTS action_removals(
        key TEXT PRIMARY KEY, video TEXT UNIQUE, request TEXT)""")
    db.db.execute("""CREATE TABLE IF NOT EXISTS action_removal_entries(
        playlist TEXT, token TEXT, video TEXT REFERENCES action_removals(video) ON DELETE CASCADE,
        PRIMARY KEY(playlist, token)) WITHOUT ROWID""")
    db.db.execute("CREATE INDEX IF NOT EXISTS removal_song ON action_removal_entries(video)")
    # A previous version allowed only one unresolved deletion per account.
    # Keep it out of the open queue, even if Firefox stopped before sending it.
    previous = db.get("actions.removal")
    if previous:
        reserve_removal(db, previous)
        db.set("actions.removal", None)
    progress = db.get("actions.duplicates")
    if progress and "job" not in progress:
        progress["job"] = secrets.token_hex(12)
        db.set("actions.duplicates", progress)


def reserve_removal(db, request):
    db.db.execute("INSERT INTO action_removals VALUES(?,?,?)",
                  (request["key"], request["video"], json.dumps(request)))
    # A later read could associate a reserved token with a different video.
    # Leave that entry alone until the first request has been checked.
    entries = [(request["playlist"], token, request["video"]) for token in request["tokens"]]
    entries.append((request["keep"]["playlist"], request["keep"]["token"], request["video"]))
    db.db.executemany("INSERT INTO action_removal_entries VALUES(?,?,?)", entries)
    changed = db.db.execute("UPDATE action_duplicates SET state='pending' WHERE video=? AND state='open'",
                            (request["video"],))
    if changed.rowcount != 1:
        raise ValueError("The saved removal has no matching song in the search. No entries were changed.")


def removal_playlists(db):
    """Keep both ends of each unresolved deletion available for an explicit check."""
    return {row[0] for row in db.db.execute("SELECT DISTINCT playlist FROM action_removal_entries")}


def restore_duplicates(db, current):
    def reservations(connection):
        for saved, in connection.execute("SELECT request FROM action_removals"):
            item = json.loads(saved)
            yield item.get("reservation", item["key"])

    restored = set(reservations(db.db))
    for key in reservations(current):
        if key not in restored:
            raise ValueError("Check the unfinished removals in Delete Duplicates before restoring a backup.")
    progress = db.get("actions.duplicates")
    if not progress:
        return
    progress["job"] = secrets.token_hex(12)
    db.set("actions.duplicates", progress)
    # Require a fresh read of each destination. Neither a read saved in a
    # backup nor a late reply from the previous database can settle a removal.
    revision = db.get("revision", 0)
    for rowid, saved in db.db.execute("SELECT rowid, request FROM action_removals ORDER BY rowid"):
        request = json.loads(saved)
        request.setdefault("reservation", request["key"])
        request.update(key=secrets.token_hex(12), revision=revision, restored=True)
        db.db.execute("UPDATE action_removals SET key=?, request=? WHERE rowid=?",
                      (request["key"], json.dumps(request), rowid))


def memo(db, line):
    db.db.execute("INSERT INTO action_memo(line) VALUES (?)", (line,))


def begin_duplicates(db, data):
    if db.db.execute("SELECT 1 FROM action_removals LIMIT 1").fetchone():
        raise ValueError("Check the outstanding removals before starting another search.")
    db.db.execute("DELETE FROM action_duplicates")
    db.db.execute("DELETE FROM action_memo")
    db.db.execute("INSERT INTO action_duplicates(video) SELECT id FROM songs WHERE copies>1")
    total = db.db.execute("SELECT count(*) FROM action_duplicates").fetchone()[0]
    db.set("actions.duplicates", dict(job=secrets.token_hex(12), total=total, done=0,
                                      removed=0, skipped=0, byChoice=0, incomplete=0))
    memo(db, f"Found {total:,} repeated video IDs.")


def copies(db, video, offset=0, limit=200):
    return [dict(row) for row in db.db.execute("""
        SELECT e.entry, e.playlist, e.position, e.token, e.removable, p.title, p.revision
        FROM entries e JOIN playlists p ON e.playlist=p.id
        WHERE e.video=? AND p.complete=1 ORDER BY p.number,p.id,e.position LIMIT ? OFFSET ?""",
        (video, limit, offset))]


def identity(copy):
    return dict(playlist=copy["playlist"], token=copy["token"])


def identified_copy(db, video, keep):
    # A playlist can reuse a token found in another playlist. Within a
    # playlist, SQLite requires every nonempty token to be unique.
    if not isinstance(keep, dict) or set(keep) != {"playlist", "token"} or not keep["token"]:
        return False
    return bool(db.db.execute("""SELECT 1 FROM entries
        WHERE playlist=? AND token=? AND video=?""", (keep["playlist"], keep["token"], video)).fetchone())


def duplicate_status(db, data):
    progress = db.get("actions.duplicates")
    if not progress:
        return None
    count = db.db.execute("SELECT count(*) FROM action_removals").fetchone()[0]
    index = max(0, min(data.get("pendingIndex", 0), count - 1))
    status = {**progress, "pending": None, "pendingCount": count, "pendingIndex": index, "group": None}
    if count:
        record = db.db.execute("SELECT request FROM action_removals ORDER BY rowid LIMIT 1 OFFSET ?", (index,))
        pending = status["pending"] = json.loads(record.fetchone()[0])
        playlist = db.playlist(pending["playlist"])
        pending["refreshed"] = bool(playlist and playlist["revision"] > pending["revision"])
        pending["missing"] = playlist is None
    row = db.db.execute("""SELECT video,keeper FROM action_duplicates
        WHERE state='open' ORDER BY video LIMIT 1""").fetchone()
    if row:
        video, keeper = row
        song = db.song(video) or {}
        total = song.get("copies", 0)
        offset = max(0, min(data.get("offset", 0), (total - 1) // 200 * 200))
        status["group"] = dict(video=video, title=song.get("title", ""),
                               artists=song.get("artists", []), duration=song.get("duration"),
                               keeper=json.loads(keeper) if keeper else None,
                               total=total, offset=offset, copies=copies(db, video, offset))
    return status


def close_group(db, video, message=None, by_choice=False):
    if message:
        memo(db, f"{video} — {message}")
    db.db.execute("UPDATE action_duplicates SET state=? WHERE video=?",
                  ("skipped" if message else "done", video))
    progress = db.get("actions.duplicates")
    progress["done"] += 1
    if message:
        progress["skipped"] += 1
        counter = "byChoice" if by_choice else "incomplete"
        progress[counter] = progress.get(counter, 0) + 1
    db.set("actions.duplicates", progress)


def prepare_removal(db, data):
    """Record the exact keeper and up to 50 distinct playlist entries before sending a deletion."""
    video = data["video"]
    progress = db.get("actions.duplicates")
    if not progress or data.get("job", progress["job"]) != progress["job"]:
        raise ValueError("The duplicate search has changed. Check the current choices before continuing.")
    if db.db.execute("SELECT 1 FROM action_removals WHERE video=?", (video,)).fetchone():
        raise ValueError("An earlier removal for this song still needs attention.")
    group = db.db.execute("""SELECT video,keeper FROM action_duplicates
        WHERE state='open' ORDER BY video LIMIT 1""").fetchone()
    if not group or group["video"] != video:
        raise ValueError("The chosen group has changed. No entries were deleted.")
    if data.get("skip"):
        close_group(db, video, "Skipped by choice.", by_choice=True)
        return
    keep = json.loads(group["keeper"]) if group["keeper"] else data.get("keep")
    if data.get("keep") and keep != data["keep"]:
        raise ValueError("The chosen copy changed. Check the saved choice before continuing.")
    count = (db.song(video) or {}).get("copies", 0)
    if not group["keeper"] and count < 2:
        close_group(db, video)
        return
    if not identified_copy(db, video, keep):
        close_group(db, video, "Could not identify the copy to keep. No further entries were removed.")
        return
    if count < 2:
        close_group(db, video)
        return
    blocked = set(db.get("reviewPlaylists", []))
    blocked.update((db.get("refresh") or {}).get("removals", {}))
    addition = db.get("imports.pending") or {}
    if addition.get("kind") == "add":
        blocked.add(addition["id"])
    if keep["playlist"] in blocked:
        close_group(db, video, "The playlist with the chosen copy needs a check in Collection or Add Songs.")
        return
    if db.db.execute("SELECT 1 FROM action_removal_entries WHERE playlist=? AND token=?",
                     (keep["playlist"], keep["token"])).fetchone():
        close_group(db, video, "The chosen copy shares an identifier with an unconfirmed removal.")
        return
    if not group["keeper"]:
        db.db.execute("UPDATE action_duplicates SET keeper=? WHERE video=?", (json.dumps(keep), video))
        memo(db, f"{video} — Keeping {keep['token']} in {keep['playlist']}.")
    # Other songs in a playlist with an unconfirmed deletion remain safe
    # to process. Each write names the exact video and occurrence, and no
    # decision depends on a position that might have shifted.
    target, tokens = None, []
    for copy in db.db.execute("""
            SELECT e.playlist,e.token,p.title,p.revision,p.change
            FROM entries e JOIN playlists p ON e.playlist=p.id
            WHERE e.video=? AND p.complete=1 AND p.owned=1 AND e.removable=1 AND e.token IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM action_removal_entries r WHERE r.playlist=e.playlist AND r.token=e.token)
            ORDER BY p.number,p.id,e.position""", (video,)):
        if copy["playlist"] in blocked or identity(copy) == keep:
            continue
        if target is None:
            target = copy
        if copy["playlist"] != target["playlist"]:
            break
        tokens.append(copy["token"])
        if len(tokens) == 50:
            break
    if not tokens:
        close_group(db, video, "Other copies are read-only, lack an entry identifier or need a playlist check.")
        return
    pending = dict(key=secrets.token_hex(12), video=video, playlist=target["playlist"],
                   title=target["title"], revision=target["revision"], change=target["change"],
                   keeperChange=db.playlist(keep["playlist"])["change"], tokens=tokens, keep=keep)
    reserve_removal(db, pending)
    memo(db, f"{video} — Awaiting confirmation of removal from {target['title']} "
             f"({target['playlist']}) for {', '.join(tokens)}.")
    return pending


def finish_removal(db, data):
    saved = db.db.execute("SELECT request FROM action_removals WHERE key=?", (data["key"],)).fetchone()
    if not saved:
        raise ValueError("This deletion no longer matches the saved request.")
    pending = json.loads(saved[0])
    video, playlist, tokens = pending["video"], pending["playlist"], pending["tokens"]
    target = db.playlist(playlist)

    def release():
        db.db.execute("DELETE FROM action_removals WHERE key=?", (data["key"],))
        db.db.execute("UPDATE action_duplicates SET state='open' WHERE video=?", (video,))

    if data.get("unsent"):
        memo(db, f"{video} — Music did not apply this removal. The choice of copy to keep is still saved.")
        release()
        return
    if data.get("rejected"):
        release()
        close_group(db, video, "Music refused the removal. The remaining copies were left alone.")
        return
    if data.get("skipMissing"):
        if target and not (pending.get("ambiguous") and pending["revision"] == target["revision"]):
            raise ValueError("The playlist is back in the collection. Check the removal before continuing.")
        release()
        close_group(db, video, "Left alone by choice. The last removal remains unconfirmed.", by_choice=True)
        return
    placeholders = ",".join("?" for _ in tokens)
    matched = db.db.execute(f"""SELECT entry,video,playlist,token FROM entries
        WHERE playlist=? AND token IN ({placeholders})""", (playlist, *tokens)).fetchall()
    keeper = pending["keep"]
    keeper_saved = identified_copy(db, video, keeper)
    changed = any(c["video"] != video or identity(c) == keeper for c in matched)
    issue = None
    if data.get("afterRefresh"):
        if not target or not target["complete"] or target["revision"] <= pending["revision"]:
            raise ValueError(f"Refresh {pending['title']} in Collection before checking this deletion.")
        # A hidden or unidentified entry could still be one of the requested
        # copies. Do not count it as absent or offer the same removal again.
        unknown = len(matched) < len(tokens) and (target["hidden"] or db.db.execute("""
            SELECT 1 FROM entries WHERE playlist=? AND
            (video IS NULL OR (video=? AND token IS NULL)) LIMIT 1""", (playlist, video)).fetchone())
        if changed or unknown:
            pending.update(ambiguous=True, revision=target["revision"])
            db.db.execute("UPDATE action_removals SET request=? WHERE key=?", (json.dumps(pending), data["key"]))
            memo(db, f"{video} — Could not identify every entry in {playlist}. The removal is still unconfirmed.")
            return {"ambiguous": True}
        absent = len(tokens) - len(matched)
        memo(db, f"{video} — Checked {pending['title']} ({playlist}). {absent} confirmed absent. No automatic retry.")
        if not keeper_saved:
            issue = "Could not identify the chosen copy after the check. No further entries were removed."
        elif matched:
            issue = "The copies still present were left alone."
    else:
        if (pending.get("restored") or pending.get("ambiguous") or not target
                or target["revision"] != pending["revision"] or target["change"] != pending.get("change")
                or not keeper_saved or db.playlist(keeper["playlist"])["change"] != pending.get("keeperChange")
                or len(matched) != len(tokens) or changed):
            raise ValueError("The saved entries changed during deletion. Review the affected playlist.")
        for copy in matched:
            db.remove(copy["entry"])
        absent = len(matched)
        memo(db, f"{video} — Removed {absent} from {pending['title']} ({playlist}).")
    release()
    if issue or (db.song(video) or {}).get("copies", 0) < 2:
        close_group(db, video, issue)
    progress = db.get("actions.duplicates")
    progress["removed"] += absent
    db.set("actions.duplicates", progress)
    if not keeper_saved:
        return {"missingKeeper": True}


def memo_page(db, data):
    lines, size = [], 0
    for line, in db.db.execute(
            "SELECT line FROM action_memo WHERE seq>? ORDER BY seq LIMIT 500", (data.get("offset", 0),)):
        lines.append(line)
        size += len(json.dumps(line))
        if size > 600000:
            break
    return lines


def setup_likes(db):
    # Reserve the video itself. A second occurrence in a different playlist
    # must not turn a lost reply into another Like.
    db.db.execute("""CREATE TABLE IF NOT EXISTS action_like_holds(
        video TEXT PRIMARY KEY, token TEXT, playlist TEXT, position INTEGER,
        title TEXT, reason TEXT, status INTEGER) WITHOUT ROWID""")
    # A playlist refreshed between sessions may still show an old rating.
    # A compact set of video IDs prevents a second dispatch in the same run.
    db.db.execute("CREATE TABLE IF NOT EXISTS action_likes_processed(video TEXT PRIMARY KEY) WITHOUT ROWID")
    old = db.get("actions.likes")
    if old and "key" not in old:
        # Version 3.0.1 saved the cursor only after dispatch. The first
        # unrecorded song in the active playlist may already have been liked.
        old["key"] = secrets.token_hex(16)
        if old["index"] < len(old["order"]):
            playlist = old["order"][old["index"]]
            row = db.db.execute("""
                SELECT e.video,e.position,s.title FROM entries e JOIN songs s ON e.video=s.id
                WHERE e.playlist=? AND e.position>? AND s.available AND s.rating='unrated'
                ORDER BY e.position LIMIT 1""", (playlist, old["position"])).fetchone()
            if row:
                reserve_like(db, old, playlist, row, "legacy")
        db.set("actions.likes", old)


def restore_likes(db, current):
    # Neither a backup nor a new random order gives us permission to
    # repeat a Like. An outstanding reply cannot apply to the restored run.
    db.db.executemany("INSERT OR REPLACE INTO action_like_holds VALUES(?,?,?,?,?,?,?)",
                      current.execute("SELECT * FROM action_like_holds"))
    db.db.execute("UPDATE action_like_holds SET token=lower(hex(randomblob(16)))")
    job = db.get("actions.likes")
    if job:
        recent = current.execute("SELECT value FROM settings WHERE key='actions.likes'").fetchone()
        previous = json.loads(recent[0]) if recent else {}
        job.setdefault("reservation", job["key"])
        if job["reservation"] == previous.get("reservation", previous.get("key")):
            db.db.executemany("INSERT OR IGNORE INTO action_likes_processed VALUES(?)",
                              current.execute("SELECT video FROM action_likes_processed"))
        job.pop("pending", None)
        job["key"] = secrets.token_hex(16)
        db.set("actions.likes", job)
    db.set("actions.lastLike", "interrupted")


def like_review(db, data):
    count = db.db.execute("SELECT count(*) FROM action_like_holds").fetchone()[0]
    after = data.get("after", "")
    first = None
    if count:
        query = """SELECT video,token,title,reason,status FROM action_like_holds
                   WHERE video>? ORDER BY video LIMIT 1"""
        first = db.db.execute(query, (after,)).fetchone() or db.db.execute(query, ("",)).fetchone()
    unread = db.db.execute("SELECT count(*) FROM playlists WHERE complete=0").fetchone()[0]
    return dict(held=count, first=dict(first) if first else None, usable=db.usable, unread=unread,
                partial=bool(db.get("incompleteList")), review=len(db.get("reviewPlaylists", [])))


def resolve_like(db, data):
    # Both choices record a manual check. Neither sends a Music request.
    video = data.get("video")
    row = db.db.execute("SELECT token FROM action_like_holds WHERE video=?", (video,)).fetchone()
    if not row or data.get("token") != row[0] or type(data.get("liked")) is not bool:
        raise ValueError("This song is no longer waiting for that decision. Check Like Songs again.")
    job = db.get("actions.likes")
    if job and job.get("pending") == row[0]:
        job.pop("pending")
        db.set("actions.likes", job)
    if data["liked"] and db.contains(video):
        db.like(video)
    # A manual decision never adds another request to a suspended run.
    db.db.execute("DELETE FROM action_like_holds WHERE video=?", (video,))
    db.db.execute("INSERT OR IGNORE INTO action_likes_processed VALUES(?)", (video,))


def start_likes(db, data):
    order = [p["id"] for p in db.playlists() if p["complete"]]
    random.shuffle(order)
    db.db.execute("DELETE FROM action_likes_processed")
    db.set("actions.likes", dict(key=secrets.token_hex(16), order=order, index=0, position=0, liked=0, skipped=0))
    return resume_likes(db, data)


def resume_likes(db, data):
    job = db.get("actions.likes")
    if not job:
        raise ValueError("There is no saved run. Choose Start liking songs.")
    if job.pop("pending", None):
        # The old reservation stays in action_like_holds for manual review.
        # Invalidate the reply even if the same song now has a new position.
        db.set("actions.likes", job)
    return {**job, **like_review(db, {}), "lastLike": db.get("actions.lastLike")}


def reserve_like(db, job, playlist, row, reason="interrupted"):
    job["pending"] = secrets.token_hex(16)
    db.db.execute("INSERT INTO action_like_holds VALUES(?,?,?,?,?,?,NULL)",
                  (row["video"], job["pending"], playlist, row["position"], row["title"], reason))
    db.set("actions.lastLike", "interrupted")


def next_like(db, data):
    """Reserve one eligible song in the saved random playlist order."""
    job = db.get("actions.likes")
    if not job:
        return None
    if job.get("pending") or data.get("key", job["key"]) != job["key"]:
        raise ValueError("Check the saved progress in Like Songs before continuing.")
    review = db.get("reviewPlaylists", [])
    while job["index"] < len(job["order"]):
        playlist = job["order"][job["index"]]
        saved = db.playlist(playlist)
        if saved and saved["complete"] and playlist not in review:
            # A requested refresh can move the next song before the cursor.
            # Start this playlist again, excluding all previous outcomes.
            if job.get("revision", saved["revision"]) != saved["revision"]:
                job["position"] = 0
            job["revision"] = saved["revision"]
            query = """
                SELECT e.position,e.video,s.title FROM entries e JOIN songs s ON e.video=s.id
                WHERE e.playlist=? AND e.position>? AND e.available AND e.rating='unrated'
                    AND s.available AND s.rating='unrated'
                    AND NOT EXISTS (SELECT 1 FROM action_like_holds h WHERE h.video=e.video)
                    AND NOT EXISTS (SELECT 1 FROM action_likes_processed p WHERE p.video=e.video)"""
            values = [playlist, job["position"]]
            if review:
                query += """ AND NOT EXISTS (SELECT 1 FROM entries other WHERE other.video=e.video
                            AND other.playlist IN (SELECT value FROM json_each(?)))"""
                values.append(json.dumps(review))
            row = db.db.execute(query + " ORDER BY e.position LIMIT 1", values).fetchone()
            # Positions can have gaps after duplicate removal. Count only
            # the intervening entries, and never count them again on resume.
            if not row or row["position"] > job["position"] + 1:
                passed = db.db.execute("""SELECT count(*) FROM entries
                    WHERE playlist=? AND position>? AND position<?""",
                    (playlist, job["position"], row["position"] if row else 2**63 - 1)).fetchone()[0]
                job["passed"] = job.get("passed", 0) + passed
            if row:
                job["position"] = row["position"] - 1
                reserve_like(db, job, playlist, row)
                job["change"] = saved["change"]
                db.set("actions.likes", job)
                return dict(index=job["index"], total=len(job["order"]), liked=job["liked"], skipped=job["skipped"],
                            passed=job.get("passed", 0),
                            playlist=playlist, playlistTitle=saved["title"], token=job["pending"], **dict(row))
        job["position"] = 0
        job["index"] += 1
        job.pop("revision", None)
    db.set("actions.likes", job)
    result = dict(done=True, liked=job["liked"], skipped=job["skipped"])
    if data.get("progress"):
        result.update(passed=job.get("passed", 0), total=len(job["order"]), index=job["index"])
    return result


def record_like(db, data):
    job = db.get("actions.likes") or {}
    video, token = data.get("video"), data.get("token")
    row = db.db.execute("SELECT * FROM action_like_holds WHERE video=?", (video,)).fetchone()
    if (not row or not token or job.get("pending") != token or
            any(data.get(k) != row[k] for k in ("token", "playlist", "position")) or
            (db.playlist(row["playlist"]) or {}).get("change") != job.get("change")):
        raise ValueError("This rating does not match the saved song. No rating was changed locally.")
    result = data.get("result", "liked")
    if result not in ("liked", "rejected", "uncertain", "unsent", "refused"):
        raise ValueError("The helper could not identify the result of this Like.")
    if result == "uncertain":
        cause = data.get("cause")
        if cause not in ("timeout", "network", "invalidJson", "session"):
            cause = "unconfirmed"
        status = data.get("status")
        db.db.execute("UPDATE action_like_holds SET reason=?,status=? WHERE video=?",
                      (cause, status if type(status) is int and 100 <= status <= 599 else None, video))
    else:
        db.db.execute("DELETE FROM action_like_holds WHERE video=?", (video,))
    if result in ("liked", "rejected"):
        db.db.execute("INSERT INTO action_likes_processed VALUES(?)", (video,))
    if result == "rejected":
        job["skipped"] += 1
        if data.get("status") in (400, 403, 404, 410, 413, 429):
            job.setdefault("firstStatus", data["status"])
    elif result == "liked":
        db.like(video)
        job["liked"] += 1
    if result not in ("unsent", "refused"):
        job["position"] = row["position"]
    job.pop("pending")
    db.set("actions.lastLike", None if result == "unsent" else data.get("now", "interrupted"))
    db.set("actions.likes", job)


COMMANDS = {
    "draw": draw, "sampleStatus": sample_status, "sampleStart": start_sample, "sampleAdvance": advance_sample,
    "sampleRatings": sample_ratings, "sampleReplacements": sample_replacements, "sampleDetails": sample_details,
    "list": artist_list, "artists": artist_page, "subscribed": subscribed,
    "artistStatus": artist_status, "subscriptionStart": start_subscription,
    "subscriptionFinish": finish_subscription, "pendingSubscriptions": pending_subscriptions,
    "duplicatesStart": begin_duplicates, "duplicates": duplicate_status,
    "remove": prepare_removal, "removed": finish_removal, "memo": memo_page,
    "likesStart": start_likes, "nextLike": next_like, "liked": record_like,
    "resumeLikes": resume_likes, "likeReview": like_review, "resolveLike": resolve_like,
}


def restore(db, current):
    """Keep edits on Music protected even when the backup predates them."""
    restore_artists(db, current)
    restore_duplicates(db, current)
    restore_likes(db, current)
    restore_samples(db, current)


def handle(db, op, data):
    if op == "actions.sample":
        job = sample_job(db)
        if job and data.get("checkRatings"):
            # A previous session may have saved a dislike just before it
            # closed, without having reserved the replacement batch yet.
            job["dislikes"] = [row[0] for row in db.db.execute(
                "SELECT id FROM songs WHERE id IN (SELECT value FROM json_each(?)) AND rating='dislike'",
                (json.dumps(job["ids"][job["confirmed"]:]),))]
        return job
    if op == "actions.discardSample":
        if "key" in data and data["key"] != (db.get("actions.sample") or {}).get("key"):
            raise ValueError("The saved listening playlist changed. Review it before discarding it.")
        db.set("actions.sample", None)
        return
    if op == "actions.likeStatus":
        return db.get("actions.likes")
    action = COMMANDS.get(op.removeprefix("actions."))
    if action is None or not op.startswith("actions."):
        return NotImplemented
    # A missing playlist limits the coverage of local results. An edit
    # checks its own destination, saved selection or occurrence below.
    if not db.usable and op in {"actions.draw", "actions.sampleStart", "actions.likesStart"}:
        raise ValueError("Read at least one playlist in Collection before using its songs.")
    return action(db, data)

