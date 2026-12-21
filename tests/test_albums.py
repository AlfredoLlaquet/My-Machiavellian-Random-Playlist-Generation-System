"""Check album scheduling, catch-up and transaction boundaries in an isolated database."""

import tempfile
import unittest

from test_database import Database, playlist, track


class AlbumQueue(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.db = Database(temporary.name, "synthetic")
        self.addCleanup(self.db.close)
        self.call = self.db.call
        self.call("refresh.begin", {"mode": "all", "playlists": [playlist(1)]})
        self.call("refresh.playlist", {**playlist(1), "rows": [track(1), track(11)]})
        self.call("refresh.finish")

    def test_delayed_or_invalid_results_cannot_commit_part_of_a_batch(self):
        first = self.call("albums.start", {"now": 100})
        second = self.call("albums.start", {"now": 110})
        records = [{**task, "outcome": "saved", "artist": {"name": "First"}} for task in first["batch"]]
        with self.assertRaisesRegex(ValueError, "ended or has been replaced"):
            self.call("albums.record", {"session": first["session"], "now": 120, "results": records})
        bad = {**second["batch"][1], "reason": "arbitrary private text"}
        for invalid in [bad, records[0]]:
            with self.assertRaises(ValueError):
                self.call("albums.record", {"session": second["session"], "now": 125,
                                            "results": [records[0], invalid]})
            state = self.call("collection.status")
            self.assertEqual(state["unresolved"], 2)
            self.assertEqual(state["albumWork"]["attempts"], 0)
            self.assertEqual(state["albumWork"]["remaining"], 2)
            self.assertIsNone(self.db.song(track(1)["id"])["owner"])

    def test_a_partial_list_never_requests_a_fresh_copy_of_an_existing_credit(self):
        self.call("albums.save", {"albums": [{"id": "MPRE0", "artist": {"name": "First"}}]})
        plan = self.call("refresh.begin", {"mode": "partial", "playlists": [playlist(2)],
                                           "includeAlbums": True})["refresh"]
        work = self.call("albums.start", {"now": 0, "job": plan["job"]})
        self.assertEqual(work["batch"], [{"id": "MPRE1", "attempt": 0}])
        self.call("refresh.cancel", {"job": plan["job"]})
        with self.assertRaises(ValueError):
            self.call("albums.progress", {"now": 1, "session": work["session"]})
        self.assertEqual(self.db.song(track(1)["id"])["owner"]["name"], "First")
        self.assertEqual(self.call("collection.status")["unresolved"], 1)

    def test_removed_albums_leave_the_schedule_even_after_automatic_attempts_end(self):
        work = self.call("albums.start", {"now": 0})
        for now in range(3):
            work = self.call("albums.progress", {"session": work["session"], "now": now})
            work = self.call("albums.record", {"session": work["session"], "now": now,
                "results": [{**task, "reason": "malformed", "due": now + 1} for task in work["batch"]]})
        self.assertEqual(work["failed"], 2)
        self.assertIsNone(work["nextDue"])
        self.db.remove(self.call("collection.search")["rows"][0]["entry"])
        after = self.call("collection.status")["albumWork"]
        self.assertEqual((after["remaining"], after["failed"]), (1, 1))
        manual = self.call("albums.start", {"now": 4})
        self.assertEqual(manual["batch"], [{"id": "MPRE1", "attempt": 0}])

    def test_resume_reaches_the_last_eligible_album_without_walking_the_catalog(self):
        # Give every album except one a future deadline. A scan of the queue
        # would exceed this instruction budget, even on a fast test machine.
        with self.db.db as connection:
            connection.execute("BEGIN")
            connection.executemany("INSERT INTO albums(id,name) VALUES(?,'')",
                                   ((f"MPRE{n}",) for n in range(2, 20002)))
        self.call("albums.start", {"now": 0})
        connection.execute("UPDATE album_reads SET due=5000,attempt=1 WHERE id!='MPRE9999'")
        connection.set_progress_handler(lambda: 1, 10000)
        try:
            state = self.call("albums.start", {"now": 1000})
            self.assertEqual(state["batch"], [{"id": "MPRE9999", "attempt": 0}])
            self.assertEqual(state["remaining"], 20002)
            self.assertEqual(state["nextDue"], 0)
        finally:
            connection.set_progress_handler(None, 0)
