"""Use the published helper to reproduce the interruption that could replay a Like."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
import zipfile


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "native"))
from database import Database


class LikeUpgrade(unittest.TestCase):
    def test_upgrade_holds_the_only_like_that_could_have_been_in_flight(self):
        with tempfile.TemporaryDirectory() as directory:
            with zipfile.ZipFile(ROOT / "installers/MMRPGS-3.0.1.zip") as previous:
                previous.extractall(directory)
            script = """
import json
from database import Database

db = Database(".", "fixture")
playlist = {"id": "PL_one", "title": "Alfredo's __I__", "owned": True}
songs = [{"id": f"{number:011d}", "title": f"Song {number}", "rating": "unrated"} for number in (1, 2, 3)]
db.call("refresh.begin", {"mode": "all", "playlists": [playlist]})
db.call("refresh.playlist", {**playlist, "rows": songs})
db.call("refresh.finish")
db.call("actions.likesStart")
db.call("actions.liked", db.call("actions.nextLike"))
attempt = db.call("actions.nextLike")
db.close()
db = Database(".", "fixture")
print(json.dumps([attempt, db.call("actions.nextLike")]))
db.close()
"""
            native = Path(directory) / "MMRPGS-3.0.1/native"
            original = subprocess.run([sys.executable, "-c", script], cwd=native,
                                      capture_output=True, check=True)
            attempted, repeated = json.loads(original.stdout)
            self.assertEqual(attempted, repeated)
            db = Database(native, "fixture")
            try:
                job = db.call("actions.resumeLikes")
                self.assertEqual(job["liked"], 1)
                self.assertEqual(job["held"], 1)
                self.assertEqual(job["first"]["reason"], "legacy")
                self.assertEqual(job["first"]["video"], attempted["video"])
                next_song = db.call("actions.nextLike")
                self.assertEqual(next_song["position"], 3)
                db.call("actions.liked", next_song)
                self.assertEqual(db.call("actions.nextLike")["liked"], 2)
                self.assertEqual(db.song(attempted["video"])["rating"], "unrated")
                self.assertEqual(len(db.status()["backups"]), 1)
            finally:
                db.close()
