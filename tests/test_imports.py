"""Offline recovery tests for the actual per-account Add Songs database."""

from pathlib import Path
import json
import subprocess
import zipfile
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
        # A new read can finish before the old creation reply is accounted
        # for. Preserve both catalogs and the exact recovery record.
        new_job = self.start(job)
        self.call("stage", job=new_job, stage="release", item="MPRE_one", rows=[song(8)], albums=[])
        self.assertIsNone(self.call("finish", job=new_job))
        self.reopen()
        status = self.call("status")
        self.assertTrue(status["scan"]["finishedReading"])
        self.assertEqual(status["last"]["id"], job)
        self.assertEqual(status["pending"], create)
        self.assertEqual(self.call("tracks", job=new_job)[0]["id"], song(8)["id"])
        self.assertEqual(self.call("tracks", job=job)[0]["id"], song(4)["id"])
        with self.assertRaises(ValueError):
            self.call("artists", job=new_job, channels=[CHANNEL, "UC_other"])
        p = playlist(1)
        self.db.call("refresh.begin", dict(mode="add", playlists=[p]))
        self.db.call("refresh.playlist", dict(id=p["id"], owned=True, rows=[]))
        self.db.call("refresh.finish")
        self.call("resolve", job=job, token=create["token"], id=p["id"])
        add = self.call("prepare", job=job)
        self.assertEqual(add["id"], p["id"])
        self.call("rejected", job=job, token=add["token"])
        retried = self.call("prepare", job=job)
        self.assertEqual(retried["id"], p["id"])
        self.call("rejected", job=job, token=retried["token"])
        self.assertEqual(self.call("finish", job=new_job)["id"], new_job)
        self.assertEqual(self.call("prepare", job=new_job)["ids"], [song(8)["id"]])

    def test_scanning_and_reopening_before_the_first_collection_read(self):
        self.reopen("new account")
        saved = self.scan([song(0)])
        self.reopen("new account")
        self.assertFalse(self.call("status")["canAdd"])
        self.assertEqual(self.call("status")["last"], saved)
        with self.assertRaises(ValueError):
            self.call("prepare", job=saved["id"])
        self.assertIsNone(self.call("status")["pending"])
        self.db.call("refresh.begin", dict(mode="all", playlists=[playlist(1)]))
        self.db.call("refresh.playlist", dict(id="PL1", owned=True, rows=[song(0)]))
        self.db.call("refresh.finish")
        self.assertIsNone(self.call("prepare", job=saved["id"]))
        self.assertEqual(self.call("status")["last"]["existing"], 1)

    def test_persistent_failures_do_not_count_as_multiple_items(self):
        job = self.start()
        for attempt in range(3):
            self.call("stage", job=job, stage="release", item="MPRE_one",
                      error="Read failed.", reason="temporary", due=100 if attempt < 2 else 0)
        self.reopen()
        self.assertEqual(self.call("status")["scan"]["unfinished"], 1)
        issue, = self.call("issues", job=job)
        self.assertEqual((issue["failures"], issue["due"]), (3, 0))
        self.call("skip", job=job)
        last = self.call("finish", job=job)
        self.assertEqual((last["releasesRead"], last["skipped"], last["unfinished"]), (0, 1, 0))
        self.assertEqual(last["attempts"], 5)
        self.assertEqual(last["recovered"], 0)
        self.assertEqual(self.call("issues", job=job)[0]["skipped"], 1)

    def test_late_errors_never_reopen_completed_work(self):
        job = self.start()
        self.call("stage", job=job, stage="release", item="MPRE_one", rows=[song(1)], albums=[])
        for stage, item in (("input", 0), ("artist", CHANNEL), ("release", "MPRE_one"),
                            ("release", "MPRE_unrequested")):
            with self.assertRaises(ValueError):
                self.call("stage", job=job, stage=stage, item=item, error="Read failed.")
        self.reopen()
        saved = self.call("finish", job=job)
        self.assertEqual((saved["found"], saved["attempts"], saved["unfinished"]), (1, 3, 0))
        self.assertEqual(self.call("issues", job=job), [])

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

    def test_a_500_lookup_can_resume_and_add_before_the_next_lookup(self):
        self.db.close()
        root = Path(__file__).resolve().parents[1]
        with zipfile.ZipFile(root / 'installers/MMRPGS-5.0.0.zip') as archive:
            archive.extractall(self.temp.name)
        # Stop the previous helper between two lookups, before it read any releases.
        script = """
import sys
from database import Database
db = Database(sys.argv[1], 'first')
channel = sys.argv[2]
db.create_playlist(dict(id='PL1', title="Alfredo's __I__", owned=True, number=1))
inputs = [dict(kind='channelId', value=channel), dict(kind='name', value='Another artist')]
job = db.call('imports.start', dict(inputs=inputs))['id']
profile = dict(id=channel, input=channel, use=True, aliases=[channel], routes=[channel], name='The Trio')
db.call('imports.stage', dict(job=job, stage='input', item=0, profiles=[profile]))
db.close()
"""
        subprocess.run([sys.executable, "-c", script, self.temp.name, CHANNEL],
                       cwd=Path(self.temp.name) / "MMRPGS-5.0.0/native", check=True)
        self.reopen()
        scan = self.call("status")["scan"]
        job = scan["id"]
        self.assertEqual((scan["resolved"], scan["requested"]), (1, 2))
        groups = [dict(id=CHANNEL, aliases=[CHANNEL], routes=[CHANNEL], creditNames=["the trio"])]
        self.assertEqual(self.call("artists", job=job, groups=groups), [CHANNEL])
        self.call("stream", job=job)
        self.call("stage", job=job, stage="artist", item=CHANNEL, albums=["MPRE_one"])
        rows = [song(1), dict(song(2), owner={"name": "The Trio"})]
        self.call("stage", job=job, stage="release", item="MPRE_one", rows=rows, albums=[])
        pending = self.call("prepare", job=job)
        self.assertEqual(pending["ids"], [song(1)["id"]])
        self.reopen()
        with self.assertRaisesRegex(ValueError, "unconfirmed edit"):
            self.call("stream", job=job)
        self.call("confirm", job=job, token=pending["token"])
        self.call("stage", job=job, stage="input", item=1, profiles=[])
        self.assertEqual(self.call("artists", job=job, groups=groups), [])
        self.assertEqual(self.call("prepare", job=job)["ids"], [song(2)["id"]])

    def test_resume_the_actual_303_helper_draft_without_a_second_read_or_edit(self):
        self.db.close()
        root = Path(__file__).resolve().parents[1]
        with zipfile.ZipFile(root / 'installers/MMRPGS-3.0.3.zip') as archive:
            archive.extractall(self.temp.name)
        # Reproduce a partial catalog, saved songs and an outstanding album in
        # the previous helper. It had no counters for edits in an open scan.
        script = """
import json, sys
from database import Database
db = Database(sys.argv[1], 'first')
channel, rows = json.load(sys.stdin)
db.create_playlist(dict(id='PL1', title="Alfredo's __I__", owned=True, number=1))
db.append('PL1', rows[:1])
job = db.call('imports.start', dict(inputs=[dict(kind='channelId', value=channel)]))['id']
profile = dict(id=channel, input=channel, use=True, aliases=[channel])
db.call('imports.stage', dict(job=job, stage='input', item=0, profiles=[profile]))
db.call('imports.artists', dict(job=job, channels=[channel]))
for i in range(3):
    db.call('imports.stage', dict(job=job, stage='artist', item=channel, albums=['MPRE_one','MPRE_two'],
                                  error='Missing link', reason='unreadable'))
db.call('imports.stage', dict(job=job, stage='release', item='MPRE_one', albums=[], rows=rows))
db.close()
"""
        subprocess.run([sys.executable, "-c", script, self.temp.name],
                       cwd=Path(self.temp.name) / "MMRPGS-3.0.3/native", check=True, text=True,
                       input=json.dumps([CHANNEL, [song(1), song(2)]]))
        self.db = Database(self.temp.name, "first")
        job = self.call("status")["scan"]["id"]
        self.assertEqual(self.call("artists", job=job, channels=[CHANNEL]), [CHANNEL])
        scan = self.call("stream", job=job)
        self.assertEqual([scan["existing"], scan["remaining"]], [1, 1])
        self.assertEqual([r["album"] for r in self.call("releases", job=job)], ["MPRE_two"])
        pending = self.call("prepare", job=job)
        self.assertEqual(pending["ids"], [song(2)["id"]])
        self.call("confirm", job=job, token=pending["token"])
        self.reopen()
        self.assertIsNone(self.call("prepare", job=job))
        self.call("stage", job=job, stage="artist", item=CHANNEL, albums=["MPRE_one"], missingLinks=1)
        self.call("stage", job=job, stage="release", item="MPRE_two", albums=[], rows=[song(2), song(3)])
        saved = self.call("finish", job=job)
        self.assertEqual([saved[field] for field in ("found", "existing", "added", "remaining")], [3, 1, 1, 1])
        self.assertEqual(self.call("prepare", job=job)["ids"], [song(3)["id"]])
