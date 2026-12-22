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
            self.assertIn(video(5), result["ids"])
            self.assertEqual(result["highest"], 1)
        self.assertFalse(any("FROM entries" in s or "SELECT value FROM action_credits" in s for s in statements))
        result = self.action("draw", count=5, hundredths=100)
        self.assertEqual(result["highest"], 1)
        self.assertEqual(len(result["ids"]), 2)
        self.assertEqual(self.action("draw", count=6, hundredths=1)["eligible"], 5)
        self.refresh(SECOND, [song(8, C)])
        self.assertEqual(self.action("draw", count=6, hundredths=1)["eligible"], 6)

    def test_an_alias_survives_loss_of_the_original_artist_and_an_intermediate_spelling(self):
        bridge = {**A, "name": "Former name"}
        alias = {**B, "name": "Former name"}
        self.db.append(FIRST["id"], [song(1), song(2, bridge), song(3, alias), song(4, B), song(5, C)])
        job = self.action("sampleStart", title="Mix", ids=[video(1), video(5)], limit=1)
        self.action("sampleAdvance", key=job["key"], sequence=0, refused=True)
        self.refresh(FIRST, [song(4, B), song(5, C)])
        self.reopen()
        choices = self.action("sampleReplacements", ids=[video(1)], count=1, limit=1, rejected=[video(5)])
        self.assertEqual(choices, {"ids": [], "highest": 1})
        with self.assertRaisesRegex(ValueError, "exceeds the saved artist limit"):
            self.action("sampleAdvance", key=job["key"], sequence=1, retryCreation=True,
                        replacedCount=2, batch=[video(1), video(4)])
        self.assertEqual(self.action("sample")["ids"], [video(1), video(5)])

    def test_collaborations_and_playback_replacements(self):
        self.db.append("PL_1", [song(1, artists=[A, B]), song(2), song(3, B), song(4, C)])
        result = self.action("draw", count=2, hundredths=1, preferred=[video(1)])
        self.assertEqual(set(result["ids"]), {video(1), video(4)})
        result = self.action("draw", count=2, hundredths=10000, rejected=[video(2), video(3)])
        self.assertEqual(set(result["ids"]), {video(1), video(4)})
        short = self.action("draw", count=3, hundredths=10000, rejected=[video(1), video(2)])
        self.assertEqual(set(short["ids"]), {video(3), video(4)})
        for kw in (dict(count=0), dict(count=5001), dict(hundredths=0), dict(hundredths=10001)):
            with self.assertRaises(ValueError):
                self.action("draw", **{"count": 1, "hundredths": 100, **kw})

    def test_sample_ratings_update_all_copies_and_keep_pending_likes(self):
        self.db.append("PL_1", [song(1), song(2, rating="like"), song(3, rating="dislike"),
                                 song(4, available=False), song(5, artists=[])])
        self.db.append("PL_2", [song(1), song(2), song(3, rating="unknown")])
        self.action("likesStart")
        pending = self.action("nextLike")
        self.assertEqual(pending["video"], video(1))
        self.action("liked", **pending, result="uncertain")
        held = self.action("likeReview")
        self.db.call("refresh.begin", dict(mode="selected", playlists=[FIRST]))
        before = self.db.playlists()
        ratings = [{"id": video(n), "rating": rating} for n, rating in
                   [(1, "dislike"), (2, "like"), (3, "unrated"), (4, "like"), (5, "like"), (99, "like")]]
        self.action("sampleRatings", ratings=ratings)
        self.reopen()
        self.assertEqual(self.action("likeReview"), held)
        self.assertEqual(self.db.playlists(), [{**p, "change": p["change"] + 1} for p in before])
        for item in ratings[:-1]:
            self.assertEqual(self.db.song(item["id"])["rating"], item["rating"])
            values = self.db.db.execute("SELECT rating FROM entries WHERE video=?", (item["id"],))
            self.assertEqual({row[0] for row in values}, {item["rating"]})
        self.assertIsNone(self.db.song(video(99)))
        self.assertEqual(set(self.action("draw", count=2, hundredths=10000)["ids"]), {video(2), video(3)})
        self.assertEqual(self.action("sampleStatus")["eligible"], 2)
        with self.assertRaisesRegex(ValueError, "changed during"):
            self.db.call("refresh.playlist", {**FIRST, "rows": [song(1)]})
        changes = self.db.db.total_changes
        self.action("sampleRatings", ratings=ratings)
        self.assertEqual(self.db.db.total_changes, changes)

    def test_invalid_or_interrupted_rating_batch_changes_nothing(self):
        self.db.append("PL_1", [song(1), song(2)])
        before = self.db.playlists()
        row = dict(id=video(1), rating="dislike")
        for ratings in ([], [row, row], [row, {"id": video(2), "rating": "unknown"}],
                        [row, {"id": "", "rating": "like"}], [row] * 51):
            with self.assertRaises(ValueError):
                self.action("sampleRatings", ratings=ratings)
        with patch.object(self.db, "_sync", side_effect=RuntimeError("Interrupted")):
            with self.assertRaisesRegex(RuntimeError, "Interrupted"):
                self.action("sampleRatings", ratings=[row])
        self.assertEqual(self.db.playlists(), before)
        self.assertEqual(self.db.song(video(1))["rating"], "unrated")
        self.assertEqual(self.db.db.execute("SELECT count(*) FROM entries WHERE rating='unrated'").fetchone()[0], 2)
        self.assertEqual(self.action("sampleStatus")["eligible"], 2)

    def test_replacements_count_retained_duets_and_return_only_available_alternatives(self):
        alias = {**A, "id": "MPLA" + A["id"], "name": "Alias"}
        self.db.append("PL_1", [song(1, artists=[A, B]), song(2, alias), song(3, B), song(4, C), song(5, C),
                                 song(6, C, rating="dislike"), song(7, C, available=False)])
        options = dict(ids=[video(1)], rejected=[video(5)], limit=1)
        for _ in range(5):
            self.assertEqual(self.action("sampleReplacements", count=1, **options),
                             {"ids": [video(4)], "highest": 1})
        result = self.action("sampleReplacements", count=4, **options)
        self.assertEqual(result["ids"], [video(4)])
        self.assertEqual(result["highest"], 1)
        self.assertEqual(self.action("sampleReplacements", ids=[video(1), video(4)], rejected=[video(5)],
                                     limit=1, count=2)["highest"], 1)
        self.assertEqual(self.action("sampleReplacements", ids=[], rejected=list(map(video, range(1, 6))),
                                     limit=1, count=2), {"ids": [], "highest": 0})

    def test_changed_creation_batch_is_saved_only_after_a_definite_refusal(self):
        self.db.append("PL_1", [song(i) for i in range(65)])
        ids = list(map(video, range(60)))
        job = self.action("sampleStart", title="Mix", ids=ids, requested=61, firstCount=49,
                          checkPlayback=True, limit=60, highest=60, disliked=1)
        self.assertEqual(job["sent"], 49)
        self.assertTrue(job["checkPlayback"])
        batch = [video(61), *ids[2:50]]
        retry = dict(key=job["key"], retryCreation=True, batch=batch, summary={"highest": 3, "disliked": 3})
        with self.assertRaisesRegex(ValueError, "may have succeeded"):
            self.action("sampleAdvance", **retry, sequence=0)
        self.assertEqual(self.action("sample"), job)
        job = self.action("sampleAdvance", key=job["key"], refused=True, sequence=0)
        for invalid in ([], batch + [video(62), video(63)], [video(64), video(64)], [video(99)], [video(59)]):
            with self.assertRaises(ValueError):
                self.action("sampleAdvance", **{**retry, "batch": invalid}, sequence=1)
            self.assertEqual(self.action("sample"), job)
        self.action("sampleAdvance", **retry, sequence=1)
        self.reopen()
        retried = self.action("sample")
        self.assertEqual(retried["ids"], batch + ids[50:])
        self.assertEqual(retried["sent"], len(batch))
        self.assertEqual(retried["summary"], dict(highest=59, limit=60, requested=61, disliked=3))
        self.assertFalse(retried.get("creationReady"))

    def test_replacements_preserve_confirmed_and_future_songs_across_restarts(self):
        self.db.append("PL_1", [song(i) for i in range(160)])
        ids = list(map(video, range(154)))
        job = self.action("sampleStart", title="Mix", ids=ids)
        target = dict(key=job["key"], destination="PL_new")
        self.action("sampleAdvance", **target, sequence=0)
        for invalid in (dict(confirmed=51), dict(confirmed=50, batch=[video(0)]),
                        dict(confirmed=50, batch=[video(125)]), dict(confirmed=50, acknowledged=True),
                        dict(confirmed=50, batch=[]), dict(confirmed=50, replacedCount=105)):
            with self.assertRaises(ValueError):
                self.action("sampleAdvance", **target, sequence=1, **{"batch": [video(159)], **invalid})
        batch = [video(100), video(159)]
        self.action("sampleAdvance", **target, sequence=1, confirmed=50, replacedCount=100, batch=batch)
        self.reopen()
        pending = self.action("sample")
        self.assertEqual(pending["ids"], ids[:50] + batch + ids[150:])
        self.assertEqual((pending["confirmed"], pending["sent"]), (50, 52))
        with self.assertRaisesRegex(ValueError, "changed"):
            self.action("sampleAdvance", **target, sequence=1, confirmed=50, batch=[video(158)])
        pending = self.action("sampleAdvance", **target, sequence=2, confirmed=52, batch=[])
        self.assertEqual(pending["ids"], ids[:50] + batch)
        self.assertEqual((pending["confirmed"], pending["sent"]), (52, 52))
        self.action("sampleAdvance", **target, sequence=3, confirmed=52, complete=True)
        self.assertIsNone(self.action("sample"))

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

