"""Offline collection, recovery and installed native messaging checks."""

from contextlib import closing
from datetime import datetime
import io
import json
import os
from pathlib import Path
import shutil
import sqlite3
import struct
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch
import zipfile


NATIVE = Path(__file__).resolve().parents[1] / "native"
sys.path.insert(0, str(NATIVE))
from database import Database, roman
from host import encode, failure, serve


def playlist(number):
    return {"id": f"PL_{number}", "title": f"Alfredo's __{roman(number)}__", "owned": True}


def track(number, **overrides):
    artist = number % 10000
    return {
        "id": f"V{number:010d}", "title": f"Song {number}", "duration": "3:27",
        "album": {"id": f"MPRE{number // 10}", "name": f"Album {number // 10}"},
        "artists": [{"id": f"UC{artist:022d}", "name": f"Artist {artist}"}],
        "available": True, "rating": "unrated", "setVideoId": f"token_{number}", **overrides
    }


@unittest.skipUnless(os.environ.get("MMRPGS_SCALE_TEST") == "1", "Set MMRPGS_SCALE_TEST=1 for the large collection.")
class Scale(unittest.TestCase):
    def reopen_near_completion(self, database, directory, last):
        plan = database.status()["refresh"]
        database.call("refresh.failed", {"job": plan["job"], "id": last["id"], "reason": "temporary"})
        database.close()
        started = time.monotonic()
        database = Database(directory, "synthetic")
        statements = intervals = 0

        def trace(_statement):
            nonlocal statements
            statements += 1

        def every_hundred_steps():
            nonlocal intervals
            intervals += 1
            return 0

        database.db.set_trace_callback(trace)
        database.db.set_progress_handler(every_hundred_steps, 100)
        try:
            status = database.call("collection.status")
            resumed = database.call("refresh.resume", {"job": status["refresh"]["job"]})
            reply = encode({"id": 1, "ok": True, "result": resumed})
            elapsed = time.monotonic() - started
            self.assertEqual([p["id"] for p in resumed["refresh"]["remaining"]], [last["id"]])
            self.assertLess(len(reply), 250_000)
            # A walk through the 1.53 million songs would exceed this bound
            # even if each song required only one SQLite instruction.
            self.assertLess(intervals, 2_000)
            print(f"Reopened after 340 playlists and resumed the last one in {elapsed:.3f} seconds. "
                  f"Status and resume used {statements} SQL statements and fewer than {(intervals+1)*100:,} "
                  f"SQLite instructions. The resume reply occupied {len(reply):,} bytes.", flush=True)
        except BaseException:
            database.close()
            raise
        database.db.set_progress_handler(None, 0)
        database.db.set_trace_callback(None)
        return database

    def test_large_collection(self):
        # Keep this test on a disk with ample space, even if /tmp is in memory.
        with tempfile.TemporaryDirectory(dir=".") as directory:
            started = time.monotonic()
            db = Database(directory, "synthetic")
            try:
                playlists = [playlist(i) for i in range(1, 342)]
                db.call("refresh.begin", {"mode": "all", "playlists": playlists, "includeAlbums": True})
                for i, record in enumerate(playlists):
                    if i == len(playlists) - 1:
                        db = self.reopen_near_completion(db, directory, record)
                    rows = [track(n) for n in range(i * 4500, (i + 1) * 4500)]
                    result = db.call("refresh.playlist", {**record, "rows": rows})
                    if (i + 1) % 25 == 0:
                        print(f"Saved {i + 1} of {len(playlists)} playlists.", flush=True)
                self.assertEqual(result["recovered"], 1)
                job = db.status()["refresh"]["job"]
                queue = db.call("albums.start", {"job": job, "now": 1})
                status = db.call("refresh.finish")
                for key in ("songs", "entries", "eligible"):
                    self.assertEqual(status[key], 1_534_500)
                self.assertEqual(status["unresolved"], 153_450)
                print(f"\nSaved {status['songs']:,} distinct synthetic tracks in {len(playlists)} playlists "
                      f"in {time.monotonic() - started:.2f} seconds.", flush=True)
                started = time.monotonic()
                self.assertEqual(queue["remaining"], status["albums"])
                maximum = 0
                # Exercise the same three responses per transaction and
                # indexed, 24-item lookahead as the Firefox dashboard.
                while queue["batch"]:
                    results = [{**item, "outcome": "saved", "artist": track(int(item["id"][4:]))["artists"][0]}
                               for item in queue["batch"][:3]]
                    queue = db.call("albums.record", {"session": queue["session"], "now": 1, "results": results})
                    if queue["saved"] % 25000 < 3 or not queue["remaining"]:
                        maximum = max(maximum, len(encode({"id": 1, "ok": True, "result": queue})))
                        print(f"Resolved {queue['saved']:,} of {status['albums']:,} albums.", flush=True)
                self.assertEqual(queue["saved"], status["albums"])
                self.assertEqual(queue["attempts"], status["albums"])
                self.assertLess(maximum, 8192)
                print(f"The largest sampled album reply occupied {maximum:,} bytes.", flush=True)
                self.assertEqual(db.status()["unresolved"], 0)
                print(f"Saved {status['albums']:,} album credits in {time.monotonic() - started:.2f} seconds. "
                      f"Database size {db.path.stat().st_size:,} bytes.", flush=True)
                db.close()
                db = Database(directory, "synthetic")
                for size, limit in ((2000, 20), (2000, 20), (5000, 100)):
                    started = time.monotonic()
                    result = db.call("actions.draw", {"count": size, "hundredths": limit})
                    self.assertEqual(len(set(result["ids"])), size)
                    self.assertLessEqual(result["highest"], result["limit"])
                    print(f"Local selection of {size:,} songs took {time.monotonic() - started:.3f} seconds.", flush=True)
                started = time.monotonic()
                result = db.call("actions.list", {"minimum": 15})
                self.assertEqual(result["count"], 10000)
                self.assertEqual(result["unassigned"], 0)
                print(f"Listing {result['count']:,} artists took {time.monotonic() - started:.3f} seconds.")
                self.assertTrue(db.contains(rows[-1]["id"]))
                self.assertEqual(db.call("collection.search", {"query": "Song 1534499"})["rows"][0]["video"],
                                 rows[-1]["id"])
                db.append("PL_341", [track(1_534_500)])
                self.assertEqual(db.status()["songs"], 1_534_501)
            finally:
                db.close()


class SavedCollection(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.directory = Path(temporary.name)
        self.open()

    def open(self):
        self.db = Database(self.directory, "account A")
        self.addCleanup(self.db.close)
        self.call = self.db.call

    def begin(self, *numbers, mode="all"):
        return self.call("refresh.begin", {"playlists": [playlist(i) for i in numbers], "mode": mode})

    def test_only_the_last_report_survives_per_account(self):
        prefix = "MMRPGS diagnostic report\n"
        self.assertIsNone(self.call("diagnostics.load"))
        self.call("diagnostics.save", {"text": prefix + "First warning"})
        self.call("diagnostics.save", {"text": prefix + "Latest report"})
        for invalid in ("", "raw message", None, prefix + "é" * 50_000):
            with self.assertRaises(ValueError):
                self.call("diagnostics.save", {"text": invalid})
        self.db.close()
        self.open()
        self.assertEqual(self.call("diagnostics.load"), prefix + "Latest report")
        other = Database(self.directory, "account B")
        self.addCleanup(other.close)
        self.assertIsNone(other.call("diagnostics.load"))

    def save(self, number, *rows, owned=True):
        return self.call("refresh.playlist", {**playlist(number), "owned": owned, "rows": list(rows)})

    def test_resume_between_playlists_and_before_finish(self):
        self.begin(1, 2)
        self.assertIsNone(self.db.status()["lastRefresh"])
        self.save(1, track(1))
        self.db.close()
        self.open()
        self.assertEqual(self.db.get("refresh")["remaining"][0]["id"], "PL_2")
        with self.assertRaises(ValueError):
            self.call("refresh.finish")
        with self.assertRaises(ValueError):
            self.db.require_ready()
        self.save(2, track(2))
        self.db.close()
        self.open()
        self.assertEqual(self.db.status()["refresh"]["remaining"], [])
        self.assertFalse(self.db.ready)
        status = self.call("refresh.finish")
        self.assertTrue(status["ready"])
        self.assertEqual(datetime.fromisoformat(status["lastRefresh"]).utcoffset().total_seconds(), 0)
        self.assertEqual(status["entries"], 2)
        self.assertEqual(status["songs"], 2)
        self.assertEqual(status["eligible"], 2)
        self.assertEqual(status["unresolved"], 1)
        self.assertTrue(self.db.contains(track(1)["id"]))

    def test_header_count_reserves_capacity_without_inventing_tracks(self):
        self.begin(1)
        self.call("refresh.playlist", {**playlist(1), "count": 5000, "rows": [track(1), track(2)]})
        status = self.call("refresh.finish")
        self.assertEqual((status["entries"], status["hidden"], status["songs"]), (5000, 4998, 2))
        with self.assertRaises(ValueError):
            self.db.append("PL_1", [track(3)])
        self.db.remove(1)
        self.db.append("PL_1", [track(3)])
        self.assertEqual(self.db.playlist("PL_1")["count"], 5000)
        self.begin(1, mode="selected")
        self.save(1, track(2), track(3))
        updated = self.call("refresh.finish")
        self.assertEqual(updated["lastRefresh"], status["lastRefresh"])
        self.assertEqual(updated["hidden"], 0)
        self.assertEqual(updated["entries"], 2)

    def test_rejected_playlist_does_not_replace_previous_data(self):
        self.begin(1)
        self.save(1, track(1))
        self.call("refresh.finish")
        previous = self.db.playlist("PL_1")
        self.begin(1, mode="selected")
        with self.assertRaises(ValueError):
            self.save(1, track(2), track(3, setVideoId=track(2)["setVideoId"]))
        self.assertEqual(self.db.playlist("PL_1"), previous)
        self.assertTrue(self.db.contains(track(1)["id"]))
        self.assertFalse(self.db.contains(track(2)["id"]))
        self.assertEqual(len(self.db.status()["refresh"]["remaining"]), 1)
        self.db.close()
        self.open()
        self.save(1, track(3))
        self.call("refresh.finish")
        self.assertGreater(self.db.playlist("PL_1")["revision"], previous["revision"])
        self.assertEqual(self.db.status()["songs"], 1)
        self.assertFalse(self.db.contains(track(1)["id"]))
        self.assertTrue(self.db.contains(track(3)["id"]))

    def test_playlist_catalog_only_and_adoption_by_id(self):
        self.begin(1)
        self.save(1, track(1))
        self.call("refresh.finish")
        status = self.begin(1, 2, mode="list")
        self.assertFalse(status["ready"])
        self.assertFalse(self.db.playlist("PL_2")["complete"])
        self.assertTrue(self.db.contains(track(1)["id"]))
        self.begin(2, mode="selected")
        self.save(2, track(1), track(2))
        self.assertTrue(self.call("refresh.finish")["ready"])
        status = self.begin(2, mode="list")
        self.assertEqual(status["songs"], 2)
        self.assertEqual(status["entries"], 2)
        self.assertEqual(self.db.song(track(1)["id"])["copies"], 1)
        self.assertIsNone(self.db.playlist("PL_1"))
        with self.assertRaises(ValueError):
            self.begin(2, mode="add")
        self.begin(3, mode="add")
        self.save(3, track(4))
        status = self.call("refresh.finish")
        self.assertEqual(status["entries"], 3)
        self.assertTrue(status["ready"])
        with self.assertRaises(ValueError):
            self.call("refresh.begin", {"playlists": [dict(id="PL_4", title="Alfredo's __IIII__")], "mode": "all"})
        self.assertTrue(self.db.ready)

    def test_cancel_never_promotes_a_partial_initial_scan(self):
        self.begin(1, 2)
        self.save(1, track(1))
        self.assertFalse(self.call("refresh.cancel")["initialized"])
        self.begin(1, 2)
        self.save(1, track(2))
        self.save(2, track(3))
        self.call("refresh.finish")
        self.begin(2)
        self.call("refresh.cancel")
        self.assertTrue(self.db.ready)
        self.assertTrue(self.db.contains(track(2)["id"]))
        self.begin(2)
        self.save(2, track(3))
        self.call("refresh.finish")
        self.assertFalse(self.db.contains(track(2)["id"]))

    def test_incomplete_discovery_can_initialize_without_claiming_a_full_read(self):
        for mode in ("partial", "partial-list"):
            with self.assertRaises(ValueError):
                self.begin(mode=mode)
        self.assertIsNone(self.db.status()["incompleteList"])
        self.begin(1, 2, mode="partial")
        self.save(1, track(1))
        self.assertFalse(self.call("refresh.cancel")["initialized"])
        self.begin(2, mode="partial")
        self.save(2, track(12))
        self.db.close()
        self.open()
        status = self.call("refresh.finish")
        self.assertTrue(status["ready"])
        self.assertIsNone(status["lastRefresh"])
        self.assertEqual(status["incompleteList"], {"scanned": 1, "matched": 1, "retained": 1})
        self.assertEqual(status["songs"], 2)

    def test_partial_refresh_preserves_other_playlists_and_credits_through_cancel_and_restart(self):
        self.begin(1, 2)
        self.save(1, track(1))
        self.save(2, track(12))
        self.call("refresh.finish")
        self.call("albums.save", {"albums": [{"id": "MPRE0", "artist": {"name": "First artist"}}]})
        previous = self.db.status()
        self.begin(2, 3, mode="partial")
        self.save(2, track(13))
        self.call("refresh.cancel")
        self.assertTrue(self.db.contains(track(1)["id"]))
        self.assertTrue(self.db.contains(track(13)["id"]))
        self.begin(3, mode="partial-list")
        self.db.close()
        self.open()
        self.assertEqual(self.db.status()["incompleteList"]["retained"], 2)
        self.assertFalse(self.db.ready)
        self.begin(3, mode="partial")
        self.save(3, track(14))
        status = self.call("refresh.finish")
        self.assertTrue(status["ready"])
        self.assertEqual(status["lastRefresh"], previous["lastRefresh"])
        self.assertEqual(status["playlists"][0], previous["playlists"][0])
        self.assertEqual(status["unresolved"], previous["unresolved"])
        self.assertEqual(status["songs"], 3)
        self.begin(2, 3)
        self.save(2, track(13))
        self.save(3, track(14))
        status = self.call("refresh.finish")
        self.assertIsNone(status["incompleteList"])
        self.assertFalse(self.db.contains(track(1)["id"]))
        self.assertEqual(status["songs"], 2)

    def test_duplicate_credits_distinct_copies_and_dense_draw_pool(self):
        self.begin(2, 1)
        self.save(2, track(1, rating="dislike"), track(2), track(3))
        self.save(1, track(1), track(2, artists=[{"name": "Jane"}]), track(4))
        self.call("refresh.finish")
        self.assertEqual(self.db.status()["eligible"], 3)
        self.assertEqual(self.db.status()["songs"], 4)
        self.assertEqual(self.db.song(track(1)["id"])["rating"], "dislike")
        self.assertEqual(len(self.db.song(track(2)["id"])["artists"]), 2)
        rows = self.call("collection.search", {"playlist": "PL_2"})["rows"]
        self.db.remove(rows[0]["entry"])
        self.assertEqual(self.db.song(track(1)["id"])["rating"], "unrated")
        self.assertEqual(self.db.status()["eligible"], 4)
        self.db.remove(rows[1]["entry"])
        self.assertEqual(self.db.song(track(2)["id"])["artists"], [{"name": "Jane", "id": None}])
        self.db.remove(rows[2]["entry"])
        self.assertEqual(self.db.status()["eligible"], 3)
        self.assertEqual([x[0] for x in self.db.db.execute("SELECT slot FROM pool ORDER BY slot")], [1, 2, 3])
        self.assertFalse(self.db.contains(track(3)["id"]))
        self.db.like(track(1)["id"])
        self.assertEqual(self.db.song(track(1)["id"])["rating"], "like")
        self.db.append("PL_2", [track(5)])
        self.assertEqual(self.db.status()["eligible"], 4)

    def test_inaccessible_ratings_and_permissions(self):
        self.begin(1, 2)
        self.save(1, track(1, id="", available=False), track(2, artists=[]),
                  track(3, setVideoId="not a token"), track(4, rating="dislike"))
        self.save(2, track(5), owned=False)
        status = self.call("refresh.finish")
        self.assertEqual([status["songs"], status["entries"], status["eligible"]], [4, 5, 2])
        for number in (1, 3, 5):
            with self.assertRaises(ValueError):
                self.db.remove(number)
        with self.assertRaises(ValueError):
            self.db.like(track(4)["id"])
        with self.assertRaises(ValueError):
            self.db.append("PL_2", [track(9)])
        self.assertEqual(self.db.status()["entries"], 5)

    def test_album_resolution_updates_existing_and_new_songs(self):
        regular = {"id": "UC1", "name": "Ella"}
        alias = {"id": "MPLAUC1", "name": "Ella Fitzgerald"}
        other = {"id": "UC2", "name": "Duke"}
        self.begin(1, 2)
        self.save(1, track(1), track(2), track(11))
        self.save(2, track(1, album=track(11)["album"]), track(2, album=track(21)["album"]))
        self.call("refresh.finish")
        self.assertEqual(len(self.call("albums.pending", {"limit": 1})), 1)
        self.call("albums.save", {"albums": [{"id": "MPRE0", "artist": regular}]})
        self.db.close()
        self.open()
        self.assertEqual(self.db.status()["unresolved"], 2)
        self.call("albums.save", {"albums": [{"id": "MPRE1", "various": True},
                                              {"id": "MPRE2", "artist": alias}]})
        self.assertEqual(self.db.status()["unresolved"], 0)
        self.assertEqual(self.db.song(track(1)["id"])["owner"], regular)
        self.assertEqual(self.db.song(track(2)["id"])["owner"]["id"], "UC1")
        self.assertEqual(self.db.song(track(11)["id"])["owner"], track(11)["artists"][0])
        self.call("albums.save", {"albums": [{"id": "MPRE2", "artist": other}]})
        self.assertIsNone(self.db.song(track(2)["id"])["owner"])
        self.db.append("PL_1", [track(3)])
        self.assertEqual(self.db.song(track(3)["id"])["owner"], regular)
        self.call("albums.save", {"albums": [{"id": "MPRE0", "artist": other}]})
        self.assertEqual(self.db.song(track(3)["id"])["owner"], other)
        self.assertEqual(self.db.song(track(2)["id"])["owner"], other)
        listed = self.call("actions.list", {"minimum": 1})
        self.assertEqual(listed["unassigned"], 0)
        self.assertEqual(self.call("actions.artists")[0]["count"], 3)

    def test_unicode_literal_search_and_paging(self):
        self.begin(1)
        self.save(1, track(1, title="Café 100%"), track(2, title="Café 90%"), track(3))
        self.call("refresh.finish")
        matches = self.call("collection.search", {"query": "CAFE\u0301", "limit": 1})
        self.assertTrue(matches["more"])
        more = self.call("collection.search", {"query": "%", "offset": 1, "limit": 1})
        self.assertFalse(more["more"])
        self.assertEqual(more["rows"][0]["title"], "Café 90%")
        self.assertEqual(len(self.call("collection.search", {"query": "album 0"})["rows"]), 3)
        self.assertEqual(len(self.call("collection.search", {"query": "artist 3"})["rows"]), 1)
        with self.assertRaises(ValueError):
            self.call("collection.search", {"limit": -99})

    def test_delete_only_the_selected_backup_and_reject_a_stale_or_unsafe_request(self):
        self.begin(1)
        self.save(1, track(1))
        self.call("refresh.finish")
        first = self.call("collection.backup")
        second = self.call("collection.backup")
        copies = self.call("collection.status")["backupDetails"]
        name = first["name"]
        selected = dict(name=name, token=copies[name]["token"])
        self.assertEqual(copies[name]["reason"], "manual")
        self.assertGreater(copies[name]["size"], 0)
        self.assertTrue(copies[name]["created"].endswith("+00:00"))
        with self.assertRaises(ValueError):
            self.call("collection.deleteBackup", dict(name="../" + name, token=selected["token"]))
        with self.assertRaises(ValueError):
            self.call("collection.deleteBackup", dict(name=second["name"], token=selected["token"]))
        other = Database(self.directory, "account B")
        self.addCleanup(other.close)
        shutil.copyfile(first["path"], other.backups / name)
        with self.assertRaisesRegex(ValueError, "different account"):
            other.call("collection.deleteBackup", dict(name=name, token=other.status()["backupDetails"][name]["token"]))
        path = Path(first["path"])
        path.unlink()
        path.symlink_to(second["path"])
        self.assertNotIn(name, self.db.status()["backups"])
        with self.assertRaises(ValueError):
            self.call("collection.deleteBackup", selected)
        path.unlink()
        shutil.copyfile(second["path"], path)
        with self.assertRaises(ValueError):
            self.call("collection.deleteBackup", selected)
        selected["token"] = self.db.status()["backupDetails"][name]["token"]
        self.call("collection.deleteBackup", selected)
        self.assertEqual(self.db.status()["backups"], [second["name"]])
        self.assertEqual(self.db.status()["songs"], 1)
        self.assertFalse(path.exists())
        self.assertEqual(self.call("collection.restore", second)["songs"], 1)
        self.assertEqual(self.db.status()["backupDetails"][self.db.status()["backups"][0]]["reason"], "restore")

    def test_backups_preserve_progress_and_check_account_and_schema(self):
        self.begin(1, 2)
        self.save(1, track(1))
        self.db.set("example.queue", ["a", "b", "c"])
        backup = self.call("collection.backup")
        self.save(2, track(2))
        self.call("refresh.finish")
        self.db.set("example.queue", [])
        status = self.call("collection.restore", backup)
        self.assertEqual(self.db.get("example.queue"), ["a", "b", "c"])
        self.assertEqual(status["refresh"]["remaining"][0]["id"], "PL_2")
        self.assertEqual(len(status["backups"]), 2)
        safety = status["backups"][0]
        self.assertTrue(self.call("collection.restore", {"name": safety})["ready"])
        with self.assertRaises(ValueError):
            self.call("collection.restore", {"name": "../MMRPGS.sqlite"})
        other = Database(self.directory, "account B")
        self.addCleanup(other.close)
        shutil.copyfile(backup["path"], other.backups / backup["name"])
        with self.assertRaises(ValueError):
            other.call("collection.restore", backup)
        connection = sqlite3.connect(backup["path"])
        connection.execute("CREATE TABLE extra(value INTEGER)")
        connection.close()
        with self.assertRaises(ValueError):
            self.call("collection.restore", backup)
        self.assertEqual(self.db.status()["songs"], 2)

    def test_intervening_edits_need_a_fresh_read_and_do_not_confirm_a_pending_edit(self):
        self.begin(1, 2)
        self.save(1, track(1))
        self.save(2, track(2))
        self.call("refresh.finish")
        plan = self.begin(1)["refresh"]
        stale = plan["remaining"][0]
        before = self.db.playlist("PL_1")
        self.db.append("PL_1", [track(3)])
        self.db.like(track(1)["id"])
        self.assertEqual(self.db.playlist("PL_1")["revision"], before["revision"])
        self.assertGreater(self.db.playlist("PL_1")["change"], before["change"])
        with self.assertRaisesRegex(ValueError, "changed"):
            self.save(1, track(1))
        self.assertTrue(self.db.contains(track(3)["id"]))
        self.call("refresh.resume", {"job": plan["job"]})
        with self.assertRaisesRegex(ValueError, "changed"):
            self.call("refresh.playlist", {**stale, "job": plan["job"], "rows": [track(1)], "owned": True})
        self.save(1, track(1, rating="like"), track(3))
        self.db.append("PL_2", [track(4)])
        self.db.create_playlist(playlist(3))
        self.db.append("PL_3", [track(5)])
        status = self.call("refresh.finish", {"job": plan["job"]})
        self.assertEqual(status["keptChanges"], 1)
        self.assertEqual([p["id"] for p in status["playlists"]], ["PL_1", "PL_2", "PL_3"])
        self.assertEqual(status["songs"], 5)

    def test_failed_items_keep_their_reason_and_album_decision_after_restart(self):
        plan = self.call("refresh.begin", {"playlists": [playlist(1), playlist(2)],
                                           "mode": "all", "includeAlbums": False})["refresh"]
        self.assertFalse(self.db.usable)
        self.save(1, track(1))
        self.assertTrue(self.db.usable)
        self.assertFalse(self.db.can_add)
        for failure in ("timeout", "temporary"):
            self.call("refresh.failed", {"job": plan["job"], "id": "PL_2", "reason": failure, "due": 9876})
        self.db.close()
        self.open()
        saved = self.db.status()["refresh"]
        self.assertEqual(saved["attempts"], 3)
        item, = saved["remaining"]
        self.assertEqual((item["due"], item["position"], item["attempts"]), (9876, 2, 2))
        self.assertEqual((item["reason"], item["firstReason"]), ("temporary", "timeout"))
        resumed = self.call("refresh.resume", {"job": plan["job"], "includeAlbums": True})
        self.assertFalse(resumed["refresh"]["includeAlbums"])
        for operation in ("refresh.failed", "refresh.playlist", "refresh.cancel", "refresh.resume", "refresh.finish"):
            with self.assertRaises(ValueError):
                self.call(operation, {"job": "a-previous-run", "id": "PL_2", "rows": [], "owned": True})
        status = self.call("refresh.one", {**playlist(2), "rows": [track(2)], "change": 0})
        self.assertEqual(status["refresh"]["recovered"], 1)
        self.assertEqual(status["refresh"]["attempts"], 4)
        self.assertTrue(status["canAdd"])
        self.assertIsNone(self.call("refresh.finish")["albumWork"])

    def test_a_full_disk_preserves_the_previous_playlist_and_remaining_work(self):
        self.begin(1)
        self.save(1, track(1))
        self.call("refresh.finish")
        self.begin(1, mode="selected")
        pages = self.db.db.execute("PRAGMA page_count").fetchone()[0]
        self.db.db.execute(f"PRAGMA max_page_count={pages}")
        with self.assertRaises(sqlite3.OperationalError) as caught:
            self.save(1, track(2, title="Large row " * 30000))
        self.assertEqual(caught.exception.sqlite_errorcode, sqlite3.SQLITE_FULL)
        self.db.close()
        self.open()
        self.assertTrue(self.db.contains(track(1)["id"]))
        self.assertFalse(self.db.contains(track(2)["id"]))
        self.assertEqual(self.db.status()["refresh"]["remaining"][0]["id"], "PL_1")
        self.save(1, track(2))
        self.assertTrue(self.call("refresh.finish")["ready"])

    def test_restore_keeps_a_new_destination_and_only_flags_changed_playlists(self):
        self.begin(1, 2)
        self.save(1, track(1))
        self.save(2, track(2))
        self.call("refresh.finish")
        stale = {**playlist(1), "rows": [track(1)], "change": self.db.playlist("PL_1")["change"]}
        original = self.call("collection.backup")
        # A newer read of identical contents changes the read revision alone.
        # It should not prevent edits to an otherwise unchanged playlist.
        self.call("refresh.one", {**playlist(2), "rows": [track(2)], "change": self.db.playlist("PL_2")["change"]})
        self.db.append("PL_1", [track(3)])
        self.db.create_playlist(playlist(3))
        self.db.append("PL_3", [track(4)])
        self.db.db.execute("INSERT INTO action_subscribed(artist,channel) VALUES('artist','channel')")
        status = self.call("collection.restore", original)
        with self.assertRaisesRegex(ValueError, "changed"):
            self.call("refresh.one", stale)
        self.assertEqual(self.db.status()["reviewPlaylists"], ["PL_1", "PL_3"])
        self.assertEqual(status["reviewPlaylists"], ["PL_1", "PL_3"])
        self.assertFalse(status["canAdd"])
        self.assertTrue(status["usable"])
        self.assertFalse(self.db.playlist("PL_3")["complete"])
        self.assertEqual(self.db.db.execute("SELECT channel FROM action_subscribed").fetchone()[0], "channel")
        for identifier, rows in [(1, [track(1), track(3)]), (3, [track(4)])]:
            change = self.db.playlist(playlist(identifier)["id"])["change"]
            status = self.call("refresh.one", {**playlist(identifier), "rows": rows, "change": change})
            self.assertTrue(self.db.contains(rows[-1]["id"]))
        self.assertEqual(status["reviewPlaylists"], [])
        self.assertFalse(status["restoreReview"])
        self.assertTrue(status["canAdd"])

    def test_restore_preserves_the_latest_report_even_if_the_snapshot_has_none(self):
        blank = self.call("collection.backup")
        self.call("diagnostics.save", {"text": "MMRPGS diagnostic report\nFirst failure"})
        older = self.call("collection.backup")
        latest = "MMRPGS diagnostic report\nSecond failure"
        self.call("diagnostics.save", {"text": latest})
        for backup in (older, blank):
            self.call("collection.restore", backup)
            self.assertEqual(self.call("diagnostics.load"), latest)

    def test_restore_cannot_erase_an_uncertain_creation_or_replace_a_job_with_a_late_result(self):
        plan = self.begin(1)["refresh"]
        original = self.call("collection.backup")
        pending = {"kind": "create", "title": playlist(2)["title"], "token": "reservation"}
        self.db.set("imports.pending", pending)
        with self.assertRaisesRegex(ValueError, "Add Songs"):
            self.call("collection.restore", original)
        self.assertEqual(self.db.get("imports.pending"), pending)
        self.db.set("imports.pending", None)
        status = self.call("collection.restore", original)
        self.assertNotEqual(status["refresh"]["job"], plan["job"])
        with self.assertRaises(ValueError):
            self.call("refresh.playlist", {**playlist(1), "job": plan["job"], "rows": [track(1)]})
        self.assertEqual(self.db.status()["songs"], 0)

    def test_single_writer_and_invalid_account(self):
        with self.assertRaises(ValueError):
            Database(self.directory, "account A")
        with self.assertRaises(ValueError):
            Database(self.directory, "")
        with self.assertRaises(ValueError):
            self.call("arbitrarySQL", {"sql": "SELECT 1"})
        self.assertEqual(self.db.path.stat().st_mode & 0o777, 0o600)
        self.assertEqual(self.db.folder.stat().st_mode & 0o777, 0o700)

    def test_incompatible_database_is_never_reinitialized(self):
        path = self.db.path
        self.db.db.execute("PRAGMA user_version=74")
        self.db.close()
        with self.assertRaisesRegex(ValueError, "compatible"):
            self.open()
        with closing(sqlite3.connect(path)) as unchanged:
            self.assertEqual(unchanged.execute("PRAGMA user_version").fetchone()[0], 74)
            self.assertTrue(unchanged.execute("SELECT value FROM settings WHERE key='identity'").fetchone())


def request(op, data=None, identifier=7, account="account A", version="5.4.1"):
    return encode({"op": op, "id": identifier, "account": account, "version": version, "data": data or {}})


def decoded(buffer):
    source = io.BytesIO(buffer)
    results = []
    while header := source.read(4):
        length, = struct.unpack("=I", header)
        results.append(json.loads(source.read(length)))
    return results


class FirefoxConnection(unittest.TestCase):
    def test_large_refresh_plan_arrives_in_order_even_after_restarting_the_helper(self):
        playlists = [dict(playlist(i), id=f"PL{i:032d}") for i in range(1, 4000)]
        with tempfile.TemporaryDirectory() as directory:
            for message in (request("refresh.begin", dict(mode="all", playlists=playlists)),
                            request("collection.status")):
                output = io.BytesIO()
                serve(directory, io.BytesIO(message), output)
                parts = decoded(output.getvalue())
                self.assertGreater(len(parts), 1)
                for index, part in enumerate(parts):
                    self.assertTrue(part["ok"])
                    self.assertEqual((part["id"], part["part"], part["parts"]), (7, index, len(parts)))
                    self.assertLess(len(encode(part)), 1024 * 1024)
                result = json.loads("".join(part["text"] for part in parts))
                self.assertEqual([item["id"] for item in result["refresh"]["remaining"]],
                                 [item["id"] for item in playlists])

    def test_helper_version_precedes_database_access(self):
        with tempfile.TemporaryDirectory() as directory:
            output = io.BytesIO()
            messages = [
                request("helper.version"), request("collection.status", version="3.0.1"),
                encode({"op": "collection.status", "id": 8, "account": "old extension"})
            ]
            serve(directory, io.BytesIO(b"".join(messages)), output)
            handshake, outdated, missing = decoded(output.getvalue())
            self.assertEqual(handshake["result"], {"version": "5.4.1"})
            for failure in (outdated, missing):
                self.assertFalse(failure["ok"])
                self.assertIn("same MMRPGS download", failure["error"])
            self.assertEqual(os.listdir(directory), [])

    def test_upgrade_with_a_custom_folder_backup_and_unfinished_listening_playlist(self):
        for version in ("3.0.2", "3.0.3", "4.0.0", "5.0.0", "5.1.0", "5.2.0", "5.3.0", "5.3.1", "5.3.2", "5.4.0"):
            with self.subTest(version=version), tempfile.TemporaryDirectory() as folder:
                home = Path(folder)
                collection = home / "My existing collection"
                environment = {**os.environ, "HOME": str(home)}
                with zipfile.ZipFile(NATIVE.parent / f"installers/MMRPGS-{version}.zip") as archive:
                    archive.extractall(home)
                old = home / f"MMRPGS-{version}/native"
                launcher = home / ".local/share/mmrpgs/host/start"

                def install(source, *args):
                    subprocess.run([sys.executable, source / "install.py", *args], cwd=home,
                                   env=environment, check=True, capture_output=True)

                def send(*messages):
                    received = subprocess.run([launcher], input=b"".join(messages), check=True,
                                              env=environment, capture_output=True, cwd=home)
                    replies = decoded(received.stdout)
                    self.assertEqual(len(replies), len(messages))
                    self.assertTrue(all(x["ok"] for x in replies), replies)
                    return [x["result"] for x in replies]

                def earlier(op, **data):
                    return request(op, data, version=version)

                install(old, "--directory", collection)
                rows = [track(n) for n in range(52)]
                ids = [row["id"] for row in rows[:51]]
                job = send(earlier("refresh.begin", mode="all", playlists=[playlist(1), playlist(2)]),
                           earlier("refresh.playlist", **playlist(1), rows=rows),
                           earlier("refresh.playlist", **playlist(2), rows=[rows[50]]),
                           earlier("refresh.finish"),
                           earlier("actions.sampleStart", ids=ids, title="Saved mix", limit=1, highest=1))[-1]
                target = dict(key=job["key"], destination="PL_listening")
                report = "MMRPGS diagnostic report\nVersion: " + version
                backup = send(earlier("actions.sampleAdvance", **target, sequence=0),
                              earlier("actions.sampleAdvance", **target, sequence=1, confirmed=50),
                              earlier("diagnostics.save", text=report),
                              earlier("refresh.begin", mode="all", playlists=[playlist(1), playlist(2)], includeAlbums=False),
                              earlier("refresh.playlist", **playlist(1), rows=rows),
                              earlier("collection.backup"))[-1]
                install(NATIVE)
                status, saved, previous = send(request("collection.status"), request("actions.sample"),
                                               request("diagnostics.load"))
                self.assertEqual(previous, report)
                self.assertTrue(Path(status["path"]).is_relative_to(collection))
                self.assertEqual(saved["ids"], ids)
                self.assertEqual(saved["confirmed"], 50)
                self.assertEqual(saved["summary"]["limit"], 1)
                self.assertFalse(status["refresh"]["includeAlbums"])
                self.assertEqual([p["id"] for p in status["refresh"]["remaining"]], ["PL_2"])
                self.assertEqual(send(request("collection.status", account="another"))[0]["songs"], 0)
                dislike = {"ratings": [{"id": ids[-1], "rating": "dislike"}]}
                _, choices, copies = send(request("actions.sampleRatings", dislike),
                                          request("actions.sampleReplacements", dict(ids=ids[:50], count=1, limit=1)),
                                          request("collection.search", dict(query=ids[-1])))
                self.assertEqual(choices["ids"], [rows[51]["id"]])
                self.assertEqual([row["rating"] for row in copies["rows"]], ["dislike", "dislike"])
                revised = send(request("actions.sampleAdvance", dict(**target, sequence=saved["sequence"],
                                                                      confirmed=50, batch=choices["ids"])))[0]
                self.assertEqual(revised["ids"], ids[:50] + choices["ids"])
                name = Path(backup["path"]).name
                token = status["backupDetails"][name]["token"]
                _, recovered = send(request("collection.restore", dict(name=name, token=token)),
                                    request("actions.sample"))
                self.assertEqual(recovered["ids"], revised["ids"])
                self.assertEqual((recovered["confirmed"], recovered["sent"]), (50, 51))
                install(NATIVE, "--uninstall")
                self.assertTrue(Path(backup["path"]).is_file())
                self.assertTrue(Path(status["path"]).is_file())

    def test_upgrade_the_installed_301_helper_with_an_unfinished_refresh_and_edit(self):
        # Use the actual 3.0.1 installer, executable and database in a separate
        # home directory. This process already has the newer modules imported.
        with tempfile.TemporaryDirectory() as folder:
            home = Path(folder)
            collection = home / "Custom location"
            environment = {**os.environ, "HOME": str(home)}
            with zipfile.ZipFile(NATIVE.parent / "installers/MMRPGS-3.0.1.zip") as archive:
                archive.extractall(home)
            old = home / "MMRPGS-3.0.1/native"
            subprocess.run([sys.executable, old / "install.py", "--directory", collection],
                           cwd=home, env=environment, check=True, capture_output=True)
            launcher = home / ".local/share/mmrpgs/host/start"

            def send(*messages):
                result = subprocess.run([launcher], input=b"".join(messages), check=True,
                                        env=environment, capture_output=True, cwd=home)
                replies = decoded(result.stdout)
                self.assertEqual(len(replies), len(messages))
                self.assertTrue(all(x["ok"] for x in replies), replies)
                return [reply["result"] for reply in replies]

            first = {"mode": "all", "playlists": [playlist(1), playlist(2)]}
            artist = track(1)["artists"][0]
            inputs = [{"kind": "name", "value": artist["name"]}]
            start = send(request("refresh.begin", first),
                         request("refresh.playlist", {**playlist(1), "rows": [track(1)]}),
                         request("refresh.playlist", {**playlist(2), "rows": [track(2)]}),
                         request("refresh.finish"), request("imports.start", {"inputs": inputs}))[-1]
            job = start["id"]
            profile = {**artist, "input": artist["name"], "aliases": [artist["id"]]}
            report = "MMRPGS diagnostic report\nA previous issue."
            earlier = send(
                request("imports.stage", dict(job=job, stage="input", item=0, profiles=[profile])),
                request("imports.choose", dict(job=job, decisions=[dict(index=0, id=artist["id"], use=True)])),
                request("imports.artists", dict(job=job, channels=[artist["id"]])),
                request("imports.stage", dict(job=job, stage="artist", item=artist["id"], albums=["MPRE0"])),
                request("imports.stage", dict(job=job, stage="release", item="MPRE0", albums=[], rows=[track(3)])),
                request("imports.finish", dict(job=job)),
                request("imports.start", dict(inputs=inputs, replace=job)),
                request("imports.prepare", dict(job=job)),
                request("refresh.begin", first),
                request("refresh.playlist", {**playlist(2), "rows": [track(2)]}),
                request("diagnostics.save", dict(text=report)),
                request("imports.status"), request("imports.choices"), request("collection.backup"))
            previous, choices, backup = earlier[-3:]
            original = Path(backup["path"]).read_bytes()
            self.assertEqual(previous["pending"]["ids"], [track(3)["id"]])
            self.assertEqual(previous["pending"]["id"], "PL_1")
            self.assertTrue(choices[0]["included"])
            self.assertTrue(previous["scan"]["id"])
            subprocess.run([sys.executable, NATIVE / "install.py"], check=True, cwd=home,
                           env=environment, capture_output=True)
            status, converted, decisions, diagnostics = send(
                request("collection.status"), request("imports.status"),
                request("imports.choices"), request("diagnostics.load"))
            self.assertTrue(Path(status["path"]).is_relative_to(collection))
            self.assertEqual(status["songs"], 2)
            for key in ("scan", "last", "pending"):
                self.assertEqual(converted[key], previous[key])
            self.assertEqual(decisions, choices)
            self.assertEqual(diagnostics, report)
            self.assertTrue(status["usable"])
            self.assertFalse(status["ready"])
            self.assertEqual([item["id"] for item in status["refresh"]["remaining"]], ["PL_1"])
            self.assertIsNone(status["refresh"]["includeAlbums"])
            self.assertIsNone(status["refresh"]["remaining"][0]["position"])
            self.assertEqual(len(status["backups"]), 2)
            safety, = set(status["backups"]) - {backup["name"]}
            with closing(sqlite3.connect(Path(backup["path"]).parent / safety)) as saved:
                self.assertEqual(saved.execute("PRAGMA user_version").fetchone()[0], 1)

            # Interrupt a conversion after the first schema change. Both
            # the database and its safety copy must retain the old format.
            failed = home / "Interrupted upgrade"
            replica = failed / Path(status["path"]).parent.name
            replica.mkdir(parents=True)
            shutil.copyfile(backup["path"], replica / "MMRPGS.sqlite")
            with patch("albums.setup", side_effect=sqlite3.OperationalError("Out of space")):
                with self.assertRaisesRegex(sqlite3.OperationalError, "Out of space"):
                    Database(failed, "account A")
            copies = list(replica.rglob("*.sqlite"))
            self.assertEqual(len(copies), 2)
            for path in copies:
                with closing(sqlite3.connect(path)) as saved:
                    self.assertEqual(saved.execute("PRAGMA user_version").fetchone()[0], 1)
                    self.assertNotIn("change", [row[1] for row in saved.execute("PRAGMA table_info(playlists)")])
                    self.assertEqual(saved.execute("SELECT count(*) FROM songs").fetchone()[0], 2)

            database = Database(collection, "account A")
            self.addCleanup(database.close)
            with self.assertRaisesRegex(ValueError, "Choose whether"):
                database.call("refresh.resume", {"job": status["refresh"]["job"]})
            for choice in (False, True):
                restored = database.call("collection.restore", backup)
                self.assertEqual(Path(backup["path"]).read_bytes(), original)
                self.assertIsNone(restored["refresh"]["includeAlbums"])
                self.assertEqual(database.get("imports.pending")["ids"], [track(3)["id"]])
                resumed = database.call("refresh.resume", {"job": restored["refresh"]["job"],
                                                           "includeAlbums": choice})
                self.assertIs(resumed["refresh"]["includeAlbums"], choice)
            self.assertEqual(database.call("diagnostics.load"), report)
            self.assertEqual(database.db.execute("PRAGMA user_version").fetchone()[0], 2)
            database.close()
            subprocess.run([sys.executable, NATIVE / "install.py", "--uninstall"], check=True,
                           cwd=home, env=environment, capture_output=True)
            self.assertTrue(Path(backup["path"]).is_file())
            self.assertTrue(Path(status["path"]).is_file())

    def test_reports_use_literal_explanations_and_omit_private_paths(self):
        with tempfile.TemporaryDirectory() as directory:
            output = io.BytesIO()
            serve(directory, io.BytesIO(request("unknown.operation")), output)
            reply = decoded(output.getvalue())[0]
            self.assertEqual(reply["error"], reply["diagnostic"]["explanation"])
            self.assertRegex(reply["diagnostic"]["source"], r"^database\.py:\d+$")
        path = "/home/private-account/collection"
        for error in (OSError(13, "Permission denied", path), ValueError(path)):
            detail = decoded(failure(1, str(error), error))[0]["diagnostic"]
            self.assertNotIn(path, str(detail))
            self.assertNotIn("explanation", detail)
            if isinstance(error, OSError):
                self.assertEqual(detail["system"], 13)

    def test_malformed_requests_do_not_reassign_account(self):
        with tempfile.TemporaryDirectory() as directory:
            output = io.BytesIO()
            messages = [
                request("collection.status", account=""), request("collection.status"),
                request("SQL", identifier=8), request("refresh.finish", identifier=9, account="account B"),
                request("collection.status", identifier=10), struct.pack("=I", 6) + b"{}"
            ]
            serve(directory, io.BytesIO(b"".join(messages)), output)
            replies = decoded(output.getvalue())
            self.assertEqual([x["ok"] for x in replies], [False, True, False, False, True])
            self.assertIn("account changed", replies[3]["error"])
            self.assertEqual(replies[1]["result"]["path"], replies[4]["result"]["path"])
            self.assertEqual(len(os.listdir(directory)), 1)
        with self.assertRaises(ValueError):
            encode({"value": "a" * 1_000_000})

    def test_installed_helper_updates_and_uninstalls_without_touching_saved_work(self):
        with tempfile.TemporaryDirectory() as folder:
            home = Path(folder) / "Alfredo's home"
            destination = home / "Music & playlists"
            environment = {**os.environ, "HOME": str(home)}
            host = "org.thecrumbs.mmrpgs"
            extension = "mmrpgs@thecrumbs.org"
            manifest = home / ".mozilla/native-messaging-hosts" / (host + ".json")

            def install(*arguments):
                subprocess.run([sys.executable, str(NATIVE / "install.py"), *arguments],
                               check=True, env=environment, capture_output=True)

            install("--directory", str(destination))
            config = json.loads(manifest.read_text())
            self.assertEqual(config["name"], host)
            self.assertEqual(config["allowed_extensions"], [extension])
            launcher = Path(config["path"])
            self.assertTrue(os.access(launcher, os.X_OK))

            def send(*messages):
                result = subprocess.run([launcher, manifest, extension], input=b"".join(messages), check=True,
                                        env=environment, capture_output=True, cwd=home)
                replies = decoded(result.stdout)
                self.assertEqual(len(replies), len(messages))
                self.assertTrue(all(x["ok"] for x in replies), replies)
                return replies[-1]["result"]

            replies = send(request("refresh.begin", {"mode": "all", "playlists": [playlist(1), playlist(2)]}),
                           request("refresh.playlist", {**playlist(1), "rows": [track(i) for i in range(500)]}),
                           request("collection.status"))
            path = Path(replies["path"])
            self.assertTrue(path.is_relative_to(destination))
            self.assertTrue(path.is_file())
            self.assertEqual(replies["songs"], 500)
            # Update the helper without repeating the custom directory setting.
            install()
            current = send(request("collection.status"))
            self.assertEqual(current, replies)
            current = send(request("refresh.playlist", {**playlist(2), "rows": [track(1000)]}),
                           request("refresh.finish"))
            self.assertTrue(current["ready"])
            self.assertEqual(current["songs"], 501)
            backup = send(request("collection.backup"))
            foreign = subprocess.run([launcher, manifest, "unrelated@example.org"], check=False, env=environment,
                                     input=request("collection.status"), capture_output=True)
            self.assertNotEqual(foreign.returncode, 0)
            self.assertFalse(foreign.stdout)
            install("--uninstall")
            self.assertFalse(manifest.exists())
            self.assertFalse(launcher.exists())
            self.assertTrue(path.is_file())
            self.assertTrue(Path(backup["path"]).is_file())
            install("--directory", str(destination))
            self.assertEqual(send(request("collection.status"))["songs"], 501)
