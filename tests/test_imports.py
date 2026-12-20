"""Offline recovery tests for the actual per-account Add Songs database."""

from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'native'))
from database import Database, roman


CHANNEL = 'UC' + 'A' * 22


def playlist(number):
    return {"id": f"PL{number}", "owned": True, "title": f"Alfredo's __{roman(number)}__"}


def song(i):
    credit = {"id": CHANNEL, "name": "The Trio"}
    return {"id": f"v{i:010}", "title": "Song " + str(i), "artists": [credit], "owner": credit,
            "rating": "unrated", "album": {"id": "MPRE_one", "artist": credit, "name": "The Record"},
            "setVideoId": "unrelated-album-token"}


class ImportTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.db = Database(self.temp.name, "first")
        self.db.call("refresh.begin", dict(mode="all", playlists=[]))
        self.db.call("refresh.finish")

    def tearDown(self):
        self.db.close()
        self.temp.cleanup()

    def reopen(self, account="first"):
        self.db.close()
        self.db = Database(self.temp.name, account)

    def call(self, operation, **args):
        return self.db.call("imports." + operation, args)

    def start(self, replace=None):
        value = self.call("start", inputs=[dict(kind="channelId", value=CHANNEL)], replace=replace)
        job = value["id"]
        profile = dict(id=CHANNEL, input=CHANNEL, use=True, aliases=[CHANNEL])
        self.call("stage", job=job, stage="input", item=0, profiles=[profile])
        self.call("artists", job=job, channels=[CHANNEL])
        self.call("stage", job=job, stage="artist", item=CHANNEL, albums=["MPRE_one"])
        return job

    def scan(self, tracks, replace=None):
        job = self.start(replace)
        self.call("stage", job=job, stage="release", item="MPRE_one", rows=tracks, albums=[])
        return self.call("finish", job=job)

    def test_completed_catalog_survives_later_partial_scan_and_restart(self):
        self.db.create_playlist(playlist(1))
        self.db.append("PL1", [song(1)])
        old = self.scan([song(1), song(2), song(2)])
        self.assertEqual((old["found"], old["existing"], old["remaining"]), (2, 1, 1))
        with self.assertRaises(ValueError):
            self.start()
        new_id = self.start(old["id"])
        self.call("stage", job=new_id, stage="release", item="MPRE_one", error="Temporarily unavailable.")
        self.reopen("second")
        self.assertIsNone(self.call("status")["last"])
        self.reopen()
        self.assertEqual(self.call("status")["last"], old)
        self.assertEqual(self.call("status")["scan"]["id"], new_id)
        self.assertEqual([x["state"] for x in self.call("tracks", job=old["id"])], ["existing", "missing"])
        with self.assertRaises(ValueError):
            self.call("finish", job=new_id)
        self.call("discard", job=new_id)
        self.assertEqual(self.call("prepare", job=old["id"])["ids"], [song(2)["id"]])

    def test_fill_to_5000_then_resume_without_reading_the_new_playlist(self):
        for number, count in ((340, 4501), (341, 4500)):
            p = playlist(number)
            self.db.create_playlist(p)
            self.db.append(p["id"], [{"available": False}] * count)
        job = self.scan([song(i) for i in range(503)])["id"]
        for batch in range(10):
            add = self.call("prepare", job=job)
            self.assertEqual((add["id"], len(add["ids"])), ("PL341", 50))
            self.call("confirm", job=job, token=add["token"])
            if not batch:
                self.reopen()
        self.assertEqual(self.db.playlist("PL341")["count"], 5000)
        create = self.call("prepare", job=job)
        self.assertEqual(create["title"], "Alfredo's __CCCXLII__")
        self.reopen()
        with self.assertRaises(ValueError):
            self.call("confirm", job=job, token=create["token"], id="PL340")
        with self.assertRaises(ValueError):
            self.call("prepare", job=job)
        self.call("confirm", job=job, token=create["token"], id="PL342")
        self.reopen()
        add = self.call("prepare", job=job)
        self.assertEqual((add["id"], len(add["ids"])), ("PL342", 3))
        with self.assertRaises(ValueError):
            self.call("confirm", job=job, token=add["token"], tokens={v: "duplicate" for v in add["ids"]})
        self.assertEqual(self.db.playlist("PL342")["count"], 0)
        self.assertEqual(self.call("status")["last"]["remaining"], 3)
        self.call("confirm", job=job, token=add["token"], tokens={v: "token-" + v for v in add["ids"]})
        self.assertIsNone(self.call("prepare", job=job))
        self.assertEqual(self.call("status")["last"]["added"], 503)
        self.assertEqual(self.db.playlist("PL342")["count"], 3)
        self.assertEqual(self.db.db.execute("SELECT COUNT(*) FROM entries WHERE removable=1").fetchone()[0], 3)
        self.assertEqual(self.db.status()["eligible"], 503)

    def test_creation_without_an_id_can_use_a_playlist_adopted_by_url(self):
        job = self.scan([song(4)])["id"]
        create = self.call("prepare", job=job)
        self.reopen()
        self.assertEqual(self.call("status")["pending"], create)
        with self.assertRaises(ValueError):
            self.start(job)
        p = playlist(1)
        self.db.call("refresh.begin", dict(mode="add", playlists=[p]))
        self.db.call("refresh.playlist", dict(id=p["id"], owned=True, rows=[]))
        self.db.call("refresh.finish")
        self.call("resolve", job=job, token=create["token"], id=p["id"])
        add = self.call("prepare", job=job)
        self.assertEqual(add["id"], p["id"])
        self.call("rejected", job=job, token=add["token"])
        self.assertEqual(self.call("prepare", job=job)["id"], p["id"])

    def test_lost_response_requires_an_explicit_read_of_the_same_playlist(self):
        p = playlist(1)
        self.db.create_playlist(p)
        self.db.create_playlist(playlist(2))
        job = self.scan([song(0), song(1), song(2)])["id"]
        add = self.call("prepare", job=job)
        self.reopen()
        with self.assertRaises(ValueError):
            self.call("prepare", job=job)
        with self.assertRaises(ValueError):
            self.call("confirm", job=job, token="stale")
        for number in [2, 1]:
            self.db.call("refresh.begin", dict(mode="selected", playlists=[playlist(number)]))
            self.db.call("refresh.playlist", dict(id=f"PL{number}", owned=True, rows=[song(1)]))
            self.db.call("refresh.finish")
            if number == 2:
                with self.assertRaises(ValueError):
                    self.call("resolve", job=job, token=add["token"])
        last = self.call("resolve", job=job, token=add["token"])
        self.assertEqual((last["added"], last["remaining"]), (1, 2))
        self.assertEqual(self.call("prepare", job=job)["ids"], [song(0)["id"], song(2)["id"]])

    def test_failed_release_can_be_skipped_explicitly_without_losing_other_work(self):
        job = self.start()
        self.call("stage", job=job, stage="release", item="MPRE_one", rows=[song(0)], albums=["MPRE_two"])
        self.call("stage", job=job, stage="release", item="MPRE_two", error="Read failed.")
        self.reopen()
        self.assertEqual([x["album"] for x in self.call("releases", job=job)], ["MPRE_two"])
        self.call("skip", job=job)
        last = self.call("finish", job=job)
        self.assertEqual(last["remaining"], 1)
        self.assertEqual(self.call("issues", job=job)[0]["skipped"], 1)
