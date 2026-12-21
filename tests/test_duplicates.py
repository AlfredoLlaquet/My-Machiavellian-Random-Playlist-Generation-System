"""A backup cannot reverse a deletion on YouTube Music."""

import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

NATIVE = Path(__file__).resolve().parents[1] / "native"
sys.path.insert(0, str(NATIVE))
from database import Database
from imports import reserved_playlists

FIRST = dict(id="PL_one", title="Alfredo's __I__", owned=True)
SECOND = dict(id="PL_two", title="Alfredo's __II__", owned=True)
THIRD = dict(id="PL_three", title="Alfredo's __III__", owned=True)


def song(n):
    return dict(id=f"{n:011d}", title=f"Track {n}", setVideoId=f"token{n}")


def decision(n):
    return dict(video=song(n)["id"], keep=dict(playlist=FIRST["id"], token=song(n)["setVideoId"]))


class DuplicateRecovery(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = folder.name

    def open(self):
        db = Database(self.folder, "synthetic")
        self.addCleanup(db.close)
        return db

    def sample(self):
        db = self.open()
        db.call("refresh.begin", dict(mode="all", playlists=[FIRST, SECOND, THIRD]))
        for playlist, numbers in ((FIRST, [1, 2]), (SECOND, [1]), (THIRD, [2])):
            db.call("refresh.playlist", {**playlist, "rows": [song(n) for n in numbers]})
        db.call("refresh.finish")
        db.call("actions.duplicatesStart")
        return db

    def test_existing_301_pending_removal_survives_conversion_and_backup_restore(self):
        # Run the published helper code in an isolated interpreter.
        archive = NATIVE.parent / "installers/MMRPGS-3.0.1.zip"
        make_old_collection = """
import json, sys
sys.path.insert(0, sys.argv[1] + '/MMRPGS-3.0.1/native')
from database import Database
first, second, rows, decision = json.loads(sys.argv[3])
db = Database(sys.argv[2], 'synthetic')
db.call('refresh.begin', dict(mode='all', playlists=[first, second]))
for playlist in (first, second):
    db.call('refresh.playlist', {**playlist, 'rows': rows})
db.call('refresh.finish')
db.call('actions.duplicatesStart')
batch = db.call('actions.remove', decision)
print(json.dumps([batch, db.call('actions.memo'), db.call('collection.backup')]))
db.close()
"""
        result = subprocess.run([sys.executable, "-I", "-c", make_old_collection, archive, self.folder,
                                 json.dumps([FIRST, SECOND, [song(1), song(2)], decision(1)])],
                                capture_output=True, check=True, text=True)
        batch, memo, backup = json.loads(result.stdout)
        original = Path(backup["path"]).read_bytes()
        db = self.open()
        status = db.call("actions.duplicates")
        self.assertEqual(status["pending"], {**batch, "refreshed": False, "missing": False})
        self.assertEqual(status["group"]["video"], song(2)["id"])
        self.assertEqual(db.call("actions.memo"), memo)
        self.assertEqual(reserved_playlists(db), {FIRST["id"], SECOND["id"]})
        db.call("collection.restore", backup)
        earlier = db.call("actions.duplicates")["pending"]
        db.call("collection.restore", backup)
        restored = db.call("actions.duplicates")
        self.assertNotEqual(restored["pending"]["key"], earlier["key"])
        self.assertEqual(restored["pending"]["keep"], batch["keep"])
        self.assertEqual(restored["pending"]["tokens"], batch["tokens"])
        self.assertNotEqual(restored["pending"]["key"], batch["key"])
        self.assertEqual(Path(backup["path"]).read_bytes(), original)
        with self.assertRaisesRegex(ValueError, "no longer matches"):
            db.call("actions.removed", dict(key=batch["key"]))
        db.call("refresh.one", dict(**SECOND, rows=[song(2)], change=db.playlist(SECOND["id"])["change"]))
        db.call("actions.removed", dict(key=restored["pending"]["key"], afterRefresh=True))
        self.assertEqual(db.call("actions.duplicates")["removed"], 1)
        self.assertEqual(db.call("actions.memo")[:len(memo)], memo)

    def test_every_destination_and_keeper_survives_pruning_and_blocks_conflicting_additions(self):
        db = self.sample()
        before = db.call("collection.backup")
        db.call("actions.remove", decision(1))
        first = db.call("collection.backup")
        db.call("actions.remove", decision(2))
        self.assertEqual(reserved_playlists(db), {FIRST["id"], SECOND["id"], THIRD["id"]})
        status = db.call("refresh.begin", dict(mode="list", playlists=[SECOND]))
        self.assertEqual(status["keptChanges"], 2)
        for backup in [before, first]:
            with self.assertRaisesRegex(ValueError, "unfinished removals"):
                db.call("collection.restore", backup)
        self.assertEqual(db.call("actions.duplicates")["pendingCount"], 2)
        self.assertEqual(db.call("collection.status")["entries"], 4)

    def test_a_restored_search_cannot_replay_a_later_deletion_or_block_an_independent_one(self):
        db = self.sample()
        before = db.call("collection.backup")
        batch = db.call("actions.remove", decision(1))
        db.call("actions.removed", dict(key=batch["key"]))
        status = db.call("collection.restore", before)
        self.assertEqual(status["reviewPlaylists"], [SECOND["id"]])
        self.assertIsNone(db.call("actions.remove", decision(1)))
        self.assertEqual(db.call("actions.duplicates")["incomplete"], 1)
        independent = db.call("actions.remove", decision(2))
        self.assertEqual(independent["playlist"], THIRD["id"])
        self.assertEqual(independent["tokens"], ["token2"])

    def test_a_backup_cannot_confirm_a_deletion_from_its_own_saved_read(self):
        db = self.sample()
        batch = db.call("actions.remove", decision(1))
        db.call("refresh.one", dict(**SECOND, rows=[], change=db.playlist(SECOND["id"])["change"]))
        self.assertTrue(db.call("actions.duplicates")["pending"]["refreshed"])
        backup = db.call("collection.backup")
        db.call("actions.removed", dict(key=batch["key"], afterRefresh=True))
        db.call("collection.restore", backup)
        pending = db.call("actions.duplicates")["pending"]
        self.assertFalse(pending["refreshed"])
        with self.assertRaisesRegex(ValueError, "Refresh"):
            db.call("actions.removed", dict(key=pending["key"], afterRefresh=True))

    def test_a_keeper_reserved_for_an_addition_or_confirmed_removal_is_not_trusted(self):
        db = self.sample()
        db.set("imports.pending", dict(kind="add", id=FIRST["id"]))
        self.assertIsNone(db.call("actions.remove", decision(1)))
        db.set("imports.pending", None)
        db.call("refresh.begin", dict(mode="all", playlists=[SECOND, THIRD]))
        self.assertIsNone(db.call("actions.remove", decision(2)))
        self.assertEqual(db.call("actions.duplicates")["incomplete"], 2)
        self.assertEqual(db.call("collection.status")["entries"], 4)
