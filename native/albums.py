"""Schedule album lookups without making a complete playlist refresh a prerequisite."""

import uuid

from database import credit, number_in, packed


def setup(db):
    # Keep counters on the active request. Counting the entire queue after
    # each batch would make the cost grow with the square of its size.
    for statement in (
        """CREATE TABLE IF NOT EXISTS album_work(
            singleton INTEGER PRIMARY KEY CHECK(singleton=1), job TEXT, session TEXT,
            seeded INTEGER DEFAULT 0, fresh INTEGER DEFAULT 0, active INTEGER DEFAULT 0,
            remaining INTEGER DEFAULT 0, failed INTEGER DEFAULT 0, attempts INTEGER DEFAULT 0,
            saved INTEGER DEFAULT 0, recovered INTEGER DEFAULT 0, compilations INTEGER DEFAULT 0,
            unavailable INTEGER DEFAULT 0, unidentified INTEGER DEFAULT 0)""",
        """CREATE TABLE IF NOT EXISTS album_reads(
            id TEXT PRIMARY KEY REFERENCES albums(id) ON DELETE CASCADE,
            due INTEGER DEFAULT 0, attempt INTEGER DEFAULT 0, reason TEXT, outcome TEXT
        ) WITHOUT ROWID""",
        """CREATE INDEX IF NOT EXISTS album_schedule ON album_reads(due,id) WHERE outcome IS NULL""",
        """CREATE INDEX IF NOT EXISTS album_failures ON album_reads(id)
           WHERE outcome IS NULL AND reason IS NOT NULL""",
        """CREATE TRIGGER IF NOT EXISTS album_queued AFTER INSERT ON album_reads BEGIN
            UPDATE album_work SET remaining=remaining+1;
        END""",
        # A playlist replacement can remove the last song from a pending album.
        """CREATE TRIGGER IF NOT EXISTS album_unneeded AFTER DELETE ON album_reads
            WHEN old.outcome IS NULL BEGIN
            UPDATE album_work SET remaining=remaining-1, failed=failed-(old.due IS NULL);
        END""",
    ):
        db.db.execute(statement)


def _new(db, job=None):
    db.db.execute("DELETE FROM album_work")
    db.db.execute("DELETE FROM album_reads")
    db.db.execute("INSERT INTO album_work(singleton,job,active) VALUES(1,?,?)", (job, job is not None))


def begin(db, plan):
    if plan.get("includeAlbums") and plan["mode"] in ("all", "partial"):
        _new(db, plan["job"])


def _seed(db, job, fresh):
    work = db.db.execute("SELECT * FROM album_work").fetchone()
    if not work or (job is not None and work["job"] != job) or (job is None and not work["remaining"]):
        _new(db, job)
        work = db.db.execute("SELECT * FROM album_work").fetchone()
    if fresh and not work["fresh"]:
        # An explicit missing-credit pass may have run before the first
        # playlist pass finished. Keep the results of those earlier checks.
        db.db.execute("INSERT OR IGNORE INTO album_reads(id) SELECT id FROM albums")
        db.db.execute("UPDATE album_work SET fresh=1, seeded=1")
    elif not work["seeded"]:
        db.db.execute("INSERT INTO album_reads(id) SELECT id FROM albums WHERE resolved=0")
        db.db.execute("UPDATE album_work SET seeded=1")


def changed(db, album_ids):
    """Include new albums in the same transaction that saves the playlist."""
    work = db.db.execute("SELECT * FROM album_work WHERE seeded=1 AND (active OR remaining>0)").fetchone()
    if not work:
        return
    # Do not put an album already checked in this job back in the queue.
    db.db.executemany("""INSERT OR IGNORE INTO album_reads(id)
                          SELECT id FROM albums WHERE id=? AND resolved=0""",
                      ((identifier,) for identifier in album_ids if identifier))
    if not work["fresh"]:
        # Add Songs can supply a credit directly while a missing-credit
        # request is stopped. That album no longer needs a network request.
        db.db.executemany("""DELETE FROM album_reads WHERE id=? AND outcome IS NULL
                             AND EXISTS(SELECT 1 FROM albums WHERE id=? AND resolved=1)""",
                          ((identifier, identifier) for identifier in album_ids if identifier))


def finish(db, plan):
    if plan.get("includeAlbums") and plan["mode"] in ("all", "partial"):
        _seed(db, plan["job"], plan["mode"] == "all")
        db.db.execute("UPDATE album_work SET active=0")


def cancel(db):
    if db.db.execute("SELECT 1 FROM album_work WHERE active=1").fetchone():
        db.db.execute("DELETE FROM album_work")
        db.db.execute("DELETE FROM album_reads")


def status(db):
    work = db.db.execute("SELECT * FROM album_work WHERE seeded=1").fetchone()
    if not work:
        return None
    result = {key: work[key] for key in ("remaining", "failed", "attempts", "saved", "recovered",
                                         "compilations", "unavailable", "unidentified")}
    result["skipped"] = result["unavailable"] + result["unidentified"]
    result["processed"] = result["saved"] + result["skipped"]
    result["nextDue"] = db.db.execute(
        "SELECT min(due) FROM album_reads WHERE outcome IS NULL AND due IS NOT NULL").fetchone()[0]
    return result


def _start(db, data):
    plan = db.get("refresh") or {}
    automatic = data.get("job") is not None
    job = plan.get("job") if plan.get("includeAlbums") else None
    if automatic and (job != data["job"] or plan.get("mode") not in ("all", "partial")):
        raise ValueError("The saved refresh does not request these album credits.")
    _seed(db, job, automatic and plan["mode"] == "all")
    # A new click may retry exhausted items. Preserve future deadlines and
    # let the zero deadlines of never-tried albums take precedence.
    if not automatic or data.get("resume"):
        db.db.execute("UPDATE album_reads SET attempt=0, due=1 WHERE outcome IS NULL AND due IS NULL")
        db.db.execute("UPDATE album_work SET failed=0")
    session = uuid.uuid4().hex
    db.db.execute("UPDATE album_work SET session=?", (session,))
    return session


def _record(db, data, now):
    results = data.get("results")
    if not isinstance(results, list) or not 1 <= len(results) <= 24:
        raise ValueError("Save the album results in groups of up to 24.")
    credits = []
    for result in results:
        if not isinstance(result, dict) or type(result.get("attempt")) is not int:
            raise ValueError("The album result is missing its attempt number.")
        identifier = result.get("id")
        row = db.db.execute("""SELECT r.attempt,r.reason,a.artist,a.various,a.resolved
                               FROM album_reads r JOIN albums a ON a.id=r.id
                               WHERE r.id=? AND r.outcome IS NULL AND r.due<=?""", (identifier, now)).fetchone()
        if not row or row["attempt"] != result.get("attempt"):
            raise ValueError("This album is no longer waiting for that result.")
        outcome = result.get("outcome")
        reason = result.get("reason")
        due = None
        if outcome is None:
            if reason not in ("temporary", "malformed"):
                raise ValueError("The album request has an unknown failure.")
            if row["attempt"] < 2:
                due = number_in(result, "due", None, 1, 2**53 - 1)
        elif outcome in ("unavailable", "unidentified"):
            # A missing or ambiguous replacement cannot erase a good credit.
            db.db.execute("UPDATE albums SET resolved=1 WHERE id=? AND resolved=0", (identifier,))
            reason = outcome
        elif outcome in ("saved", "compilation"):
            artist = credit(result.get("artist")) if outcome == "saved" else None
            if outcome == "saved" and not artist:
                raise ValueError("The album artist has no readable name.")
            various = outcome == "compilation"
            if not row["resolved"] or row["artist"] != (packed(artist) if artist else None) or row["various"] != various:
                credits.append({"id": identifier, "artist": artist, "various": various})
            reason = None
        else:
            raise ValueError("The album result is not recognized.")
        db.db.execute("""UPDATE album_reads SET attempt=attempt+1, due=?, reason=coalesce(reason,?), outcome=?
                         WHERE id=?""", (due, reason, outcome, identifier))
        saved = outcome in ("saved", "compilation")
        db.db.execute("""UPDATE album_work SET attempts=attempts+1, remaining=remaining-?,
                        failed=failed+?, saved=saved+?, recovered=recovered+?, compilations=compilations+?,
                        unavailable=unavailable+?, unidentified=unidentified+?""",
                      (outcome is not None, outcome is None and due is None, saved,
                       saved and row["reason"] is not None, outcome == "compilation",
                       outcome == "unavailable", outcome == "unidentified"))
    if credits:
        db.save_albums({"albums": credits})


def handle(db, op, data):
    if op == "albums.pending":
        limit = number_in(data, "limit", 100, 1, 500)
        return [dict(row) for row in db.db.execute(
            "SELECT id,name FROM albums WHERE resolved=0 ORDER BY id LIMIT ?", (limit,))]
    if op == "albums.save":
        return db.save_albums(data)
    if op not in ("albums.start", "albums.progress", "albums.record"):
        return NotImplemented
    now = number_in(data, "now", None, 0, 2**53 - 1)
    state = {}
    if op == "albums.start":
        session = _start(db, data)
        # A newly eligible album is not a warning just because another
        # album recovered yesterday. Report only unresolved problems.
        earlier = db.db.execute("""SELECT reason FROM album_reads
            WHERE outcome IS NULL AND reason IS NOT NULL ORDER BY id LIMIT 1""").fetchone()
        if earlier:
            state["firstReason"] = earlier[0]
    else:
        session = data.get("session")
        if not db.db.execute("SELECT 1 FROM album_work WHERE session=?", (session,)).fetchone():
            raise ValueError("This album request has ended or has been replaced.")
        if op == "albums.record":
            _record(db, data, now)
    batch = [dict(row) for row in db.db.execute("""SELECT id,attempt FROM album_reads
        WHERE outcome IS NULL AND due<=? ORDER BY due,id LIMIT 24""", (now,))]
    return {**status(db), **state, "session": session, "batch": batch, "ready": len(batch)}
