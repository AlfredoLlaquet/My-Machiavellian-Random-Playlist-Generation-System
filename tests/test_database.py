"""Offline collection, recovery and installed native messaging checks."""

import io
from datetime import datetime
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
    def test_large_collection(self):
        # Keep this test on a disk with ample space, even if /tmp is in memory.
        with tempfile.TemporaryDirectory(dir=".") as directory:
            started = time.monotonic()
            db = Database(directory, "synthetic")
            try:
                playlists = [playlist(i) for i in range(1, 342)]
                db.call("refresh.begin", {"mode": "all", "playlists": playlists})
                for i, record in enumerate(playlists):
                    rows = [track(n) for n in range(i * 4500, (i + 1) * 4500)]
                    db.call("refresh.playlist", {**record, "rows": rows})
                status = db.call("refresh.finish")
                for key in ("songs", "entries", "eligible"):
                    self.assertEqual(status[key], 1_534_500)
                self.assertEqual(status["unresolved"], 153_450)
                print(f"\nSaved {status['songs']:,} distinct synthetic tracks in {len(playlists)} playlists "
                      f"in {time.monotonic() - started:.2f} seconds.")
                started = time.monotonic()
                while pending := db.call("albums.pending", {"limit": 500}):
                    for album in pending:
                        album["artist"] = track(int(album["id"][4:]))["artists"][0]
                    db.call("albums.save", {"albums": pending})
                self.assertEqual(db.status()["unresolved"], 0)
                print(f"Saved {status['albums']:,} album credits in {time.monotonic() - started:.2f} seconds. "
                      f"Database size {db.path.stat().st_size:,} bytes.")
                db.close()
                db = Database(directory, "synthetic")
                for size, limit in ((2000, 20), (2000, 20), (5000, 100)):
                    started = time.monotonic()
                    result = db.call("actions.draw", {"count": size, "hundredths": limit})
                    self.assertEqual(len(set(result["ids"])), size)
                    self.assertFalse(result["relaxed"])
                    self.assertLessEqual(result["highest"], result["limit"])
                    print(f"Local selection of {size:,} songs took {time.monotonic() - started:.3f} seconds.")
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

    def test_single_writer_and_invalid_account(self):
        with self.assertRaises(ValueError):
            Database(self.directory, "account A")
        with self.assertRaises(ValueError):
            Database(self.directory, "")
        with self.assertRaises(ValueError):
            self.call("arbitrarySQL", {"sql": "SELECT 1"})
        self.assertEqual(self.db.path.stat().st_mode & 0o777, 0o600)
        self.assertEqual(self.db.folder.stat().st_mode & 0o777, 0o700)


def request(op, data=None, identifier=7, account="account A"):
    return encode({"op": op, "id": identifier, "account": account, "data": data or {}})


def decoded(buffer):
    source = io.BytesIO(buffer)
    results = []
    while header := source.read(4):
        length, = struct.unpack("=I", header)
        results.append(json.loads(source.read(length)))
    return results


class FirefoxConnection(unittest.TestCase):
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
