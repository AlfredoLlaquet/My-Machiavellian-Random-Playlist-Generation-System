"""Exercise the helpers with isolated, synthetic YouTube Music collections."""

import random
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "native"))
from actions import slots
from database import Database


A = {"id": "UC" + "A" * 22, "name": 'Alpha "One"'}
B = {"id": "UC" + "B" * 22, "name": "Beta"}
C = {"id": "UC" + "C" * 22, "name": "Coda"}
FIRST = {"id": "PL_1", "title": "Alfredo's __I__", "owned": True}
SECOND = {"id": "PL_2", "title": "Alfredo's __II__", "owned": True}


def video(index):
    return f"{index:011d}"


def song(index, owner=A, **fields):
    return {"id": video(index), "title": f"Track {index}", "artists": [owner], "owner": owner,
            "rating": "unrated", "setVideoId": f"entry{index}", **fields}


class Actions(unittest.TestCase):
    def setUp(self):
        self.home = tempfile.TemporaryDirectory()
        self.addCleanup(self.home.cleanup)
        self.db = Database(self.home.name, "test-actions")
        self.addCleanup(lambda: self.db.close())
        self.db.call("refresh.begin", dict(mode="all", playlists=[]))
        self.db.call("refresh.finish")
        self.db.create_playlist(FIRST)
        self.db.create_playlist(SECOND)

    def action(self, name, **data):
        return self.db.call("actions." + name, data)

    def reopen(self):
        self.db.close()
        self.db = Database(self.home.name, "test-actions")

    def test_old_dashboard_cannot_discard_a_new_selection(self):
        self.db.append(FIRST["id"], [song(1)])
        saved = self.action("sampleStart", title="Listening", ids=[video(1)])
        self.reopen()
        with self.assertRaisesRegex(ValueError, "changed"):
            self.action("discardSample", key="old-selection")
        self.assertEqual(self.action("sample"), saved)
        self.action("discardSample", key=saved["key"])
        self.assertIsNone(self.action("sample"))

    def refresh(self, playlist, rows):
        self.db.call("refresh.begin", dict(mode="selected", playlists=[playlist]))
        self.db.call("refresh.playlist", {**playlist, "rows": rows})
        self.db.call("refresh.finish")

    def test_draw_uses_pool_and_remembers_aliases_across_restarts(self):
        self.db.append("PL_1", [
            song(1), song(2, {**A, "name": "Alpha Two"}),
            song(3, {**B, "name": "alpha two"}), song(4, B), song(5, C),
            song(6, C, available=False), song(7, C, artists=[]), song(8, C),
        ])
        self.db.append("PL_2", [song(8, C, rating="dislike")])
        self.assertEqual(self.action("draw", count=2, hundredths=1)["eligible"], 5)
        self.reopen()
        statements = []
        self.db.db.set_trace_callback(statements.append)
        for _ in range(10):
            result = self.action("draw", count=2, hundredths=1)
            self.assertFalse(result["relaxed"])
            self.assertIn(video(5), result["ids"])
            self.assertEqual(result["highest"], 1)
        self.assertFalse(any("FROM entries" in s or "SELECT value FROM action_credits" in s for s in statements))
        result = self.action("draw", count=5, hundredths=100)
        self.assertTrue(result["relaxed"])
        self.assertEqual(result["highest"], 4)
        self.assertEqual(set(result["ids"]), {video(i) for i in range(1, 6)})
        with self.assertRaisesRegex(ValueError, "eligible"):
            self.action("draw", count=6, hundredths=1)
        self.refresh(SECOND, [song(8, C)])
        self.assertEqual(self.action("draw", count=6, hundredths=1)["eligible"], 6)

    def test_collaborations_and_playback_replacements(self):
        self.db.append("PL_1", [song(1, artists=[A, B]), song(2), song(3, B), song(4, C)])
        result = self.action("draw", count=2, hundredths=1, preferred=[video(1)])
        self.assertEqual(set(result["ids"]), {video(1), video(4)})
        result = self.action("draw", count=2, hundredths=10000, rejected=[video(2), video(3)])
        self.assertEqual(set(result["ids"]), {video(1), video(4)})
        with self.assertRaisesRegex(ValueError, "Too few"):
            self.action("draw", count=3, hundredths=10000, rejected=[video(1), video(2)])
        for kw in (dict(count=0), dict(count=5001), dict(hundredths=0), dict(hundredths=10001)):
            with self.assertRaises(ValueError):
                self.action("draw", **{"count": 1, "hundredths": 100, **kw})

    def test_every_pool_position_can_be_drawn_exactly_once(self):
        # Exercise the bounded-memory fallback on an unusually restrictive draw.
        with patch("actions.random", random.Random(12)):
            self.assertEqual(sorted(slots(150000)), list(range(1, 150001)))

    def test_playlist_destination_must_be_new_even_after_restart(self):
        self.db.append("PL_1", [song(i) for i in range(55)])
        ids = [video(i) for i in range(55)]
        with self.assertRaisesRegex(ValueError, "invalid"):
            self.action("sampleStart", title="Mix", ids=ids + ids)
        job = self.action("sampleStart", title="Mix", ids=ids)
        self.reopen()
        with self.assertRaisesRegex(ValueError, "unsafe"):
            self.action("sampleAdvance", key=job["key"], destination="PL_2")
        self.assertIsNone(self.action("sample")["destination"])
        with self.assertRaisesRegex(ValueError, "discard"):
            self.action("sampleStart", title="Mix", ids=ids)
        target = dict(key=job["key"], destination="PL_new")
        self.action("sampleAdvance", **target)
        with self.assertRaises(ValueError):
            self.action("sampleAdvance", **target, confirmed=51)
        pending = self.action("sampleAdvance", **target, confirmed=50)
        self.assertEqual(pending["sent"], 55)
        self.reopen()
        self.assertEqual(self.action("sample"), pending)
        self.db.create_playlist(dict(id="PL_new", title="Alfredo's __III__", owned=True))
        with self.assertRaisesRegex(ValueError, "unsafe"):
            self.action("sampleAdvance", **target, confirmed=55, complete=True)
        self.action("discardSample")
        self.assertIsNone(self.action("sample"))

    def test_artist_ownership_compilations_namesakes_and_subscriptions(self):
        twin = {**C, "name": B["name"]}
        self.db.append("PL_1", [song(1), song(2), song(3, B), song(4, twin),
                               song(5, {"name": B["name"]}),
                               song(6, B, album={"id": "comp", "various": True}, artists=[A, B])])
        self.db.append("PL_2", [song(1)])
        result = self.action("list", minimum=1)
        self.assertEqual(result, dict(count=3, unassigned=1, ambiguous=1))
        rows = self.action("artists")
        self.assertEqual(rows[0], {**A, "count": 3, "channel": None})
        self.assertEqual({row["id"] for row in rows[1:]}, {B["id"], C["id"]})
        self.action("subscribed", id=A["id"], channel=C["id"])
        self.reopen()
        self.assertEqual(self.action("list", minimum=2)["count"], 1)
        self.assertEqual(self.action("artists"), [{**A, "count": 3, "channel": C["id"]}])
        self.refresh(FIRST, [song(4, B)])
        self.assertEqual(self.action("list", minimum=1)["count"], 2)
        self.assertEqual([a["count"] for a in self.action("artists")], [1, 1])

    def test_duplicate_keeper_is_pinned_before_deletion_and_persisted(self):
        self.db.append("PL_1", [song(1, setVideoId=f"copy{i}") for i in range(54)])
        self.db.append("PL_2", [song(1, setVideoId="keep")])
        self.action("duplicatesStart")
        choice = dict(video=video(1), keep=dict(playlist="PL_2", token="keep"))
        first = self.action("remove", **choice)
        self.assertEqual(len(first["tokens"]), 50)
        self.reopen()
        self.assertEqual(self.action("duplicates")["pending"], {**first, "refreshed": False, "missing": False})
        with self.assertRaisesRegex(ValueError, "attention"):
            self.action("remove", **choice)
        with self.assertRaisesRegex(ValueError, "Refresh"):
            self.action("removed", key=first["key"], afterRefresh=True)
        self.action("removed", key=first["key"])
        second = self.action("remove", video=video(1))
        self.assertEqual(second["tokens"], [f"copy{i}" for i in range(50, 54)])
        self.action("removed", key=second["key"])
        final = self.action("duplicates")
        self.assertIsNone(final["group"])
        self.assertEqual(final["removed"], 54)
        self.assertEqual(self.db.playlist("PL_1")["count"], 0)
        self.assertEqual(self.db.playlist("PL_2")["count"], 1)
        self.assertIn("Keeping keep in PL_2", "\n".join(self.action("memo")))

    def test_missing_identifiers_and_skips_do_not_remove_entries(self):
        self.db.append("PL_1", [song(1, setVideoId=None), song(2), song(3)])
        self.db.append("PL_2", [song(1), song(2), song(3, setVideoId=None)])
        self.action("duplicatesStart")
        self.assertIsNone(self.action("remove", video=video(1), keep={"playlist": "PL_1", "token": None}))
        self.assertIsNone(self.action("remove", video=video(2), skip=True))
        self.assertIsNone(self.action("remove", video=video(3), keep={"playlist": "PL_1", "token": "entry3"}))
        self.assertEqual(self.action("duplicates")["skipped"], 3)
        self.assertEqual(self.db.status()["entries"], 6)

    def test_uncertain_deletion_requires_the_right_explicit_refresh(self):
        self.db.append("PL_1", [song(1), song(2)])
        self.db.append("PL_2", [song(1), song(2)])
        self.action("duplicatesStart")
        for index in (1, 2):
            keep = dict(playlist="PL_1", token=f"entry{index}")
            batch = self.action("remove", video=video(index), keep=keep)
            self.refresh(FIRST, [song(1), song(2)])
            with self.assertRaisesRegex(ValueError, "Refresh"):
                self.action("removed", key=batch["key"], afterRefresh=True)
            self.refresh(SECOND, [song(2)])
            self.assertTrue(self.action("duplicates")["pending"]["refreshed"])
            self.action("removed", key=batch["key"], afterRefresh=True)
        result = self.action("duplicates")
        self.assertEqual((result["removed"], result["skipped"], result["done"]), (1, 1, 2))
        self.assertEqual(self.db.status()["entries"], 3)

    def test_likes_resume_at_next_unrated_song_and_mark_all_copies(self):
        self.db.append("PL_1", [song(1), song(2, rating="like"), song(3, rating="dislike"),
                                song(4, rating="unknown"), song(5, available=False), song(6)])
        self.db.append("PL_2", [song(1)])
        with patch("actions.random.shuffle"):
            self.action("likesStart")
        first = self.action("nextLike")
        self.assertEqual(first["video"], video(1))
        with self.assertRaisesRegex(ValueError, "match"):
            self.action("liked", **{**first, "video": video(3)})
        self.action("liked", **first)
        self.reopen()
        second = self.action("nextLike")
        self.assertEqual(second["video"], video(6))
        self.action("liked", **second)
        self.assertEqual(self.action("nextLike"), dict(done=True, liked=2, skipped=0))
        self.assertEqual(self.db.song(video(3))["rating"], "dislike")
        self.assertEqual(self.db.db.execute("SELECT count(*) FROM entries WHERE rating='like'").fetchone()[0], 4)

