"""Leave a real dashboard working through missing playlists, then restart Firefox."""

from collections import Counter
from contextlib import closing
import http.server
import json
import os
from pathlib import Path
import resource
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time

from firefox_smoke import ARTIST, Music, ROOT, check_browser, make_test_extension, track

sys.path.insert(0, str(ROOT / "native"))
from database import roman


# The test never changes the extension's clock. Increase the simulated service's
# response time to keep the browser busy for a longer unattended check.
DELAY = float(os.getenv("MMRPGS_RESPONSE_SECONDS", "0.25"))
TIMEOUT = int(1200 + DELAY * 720)
LIBRARY = "FEmusic_liked_playlists"
SOURCES = [f"VLPL{i:03}" for i in range(1, 323)]
FAILURES = {"VLPL002", "VLPL017", "VLPL034"}
CREDITS = {"MPRE" + name[4:] for name in SOURCES if name != "VLPL017"}
SCRIPT = """
const get = selector => document.querySelector(selector);
const button = name => [...document.querySelectorAll("button")].find(
  b => b.textContent === name && !b.disabled && !b.closest("[inert]") && b.getClientRects().length);
async function until(condition) {
  const end = Date.now() + TEST_TIMEOUT;
  while (!condition()) {
    if (get("footer").dataset.state === "circle-x" || Date.now() > end)
      throw Error(get("#message").textContent);
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}
async function run() {
  const start = FIRST_RUN ? "Refresh entire collection" : "Resume refresh";
  await until(() => !get("#sections").hidden && !get("#sections").inert);
  const allow = [...document.querySelectorAll("#collection label")].find(node =>
    node.textContent.includes("Allow changes to the collection")).querySelector("input");
  if (allow.checked || button(start)) throw Error("Collection opened unlocked.");
  allow.click();
  window.confirm = text => text.includes("also read album credits");
  await until(() => button(start));
  const message = get("#message");
  let sawProgress = false;
  new MutationObserver(() => {
    if (message.textContent.includes("3,300 entries read") && !get("#running-warning") &&
        get("footer").dataset.state === "activity") sawProgress = true;
  }).observe(message, {childList:true});
  if (!FIRST_RUN) {
    if (!get("#collection").textContent.includes("321 of 322") || !button("Latest diagnostic report"))
      throw Error("The stopped refresh or report did not survive the restart.");
    await fetch("TEST_SITE/resuming", {method:"POST",body:"resume"});
  }
  button(start).click();
  await until(() => get("#process").hidden && button(FIRST_RUN ? "Resume refresh" : "Refresh entire collection"));
  if (FIRST_RUN) {
    if (!sawProgress || /warning/i.test(message.textContent) || get("footer").dataset.state !== "circle-check" ||
         !message.textContent.includes("321 of 322") ||
        !message.textContent.includes("Resume refresh") || !button("View report"))
      throw Error("Missing progress, completion counts or recovery action. " + message.textContent);
    button("View report").click();
    const text = get("#report-text").value;
    if (!text.includes("Playlists saved: 321") || !text.includes("Playlists recovered: 2") ||
        /Alfredo's|PL034|MPRE|isolated-test|Test artist|SAPISID/.test(text)) throw Error(text);
    get("#close-report").click();
  } else if (!message.textContent.includes("322 of 322") || button("Resume refresh")) {
    throw Error("The final playlist did not finish the saved job. " + message.textContent);
  }
}
const report = body => fetch("TEST_SITE/result", {method:"POST", body});
run().then(() => report("success"), error => report(String(error)));
""".replace("TEST_TIMEOUT", str(TIMEOUT * 1000))


def playlist(number):
    # The second recovered playlist uses an album already present in the queue.
    album = 1 if number == 17 else number
    link = {"text": "Test album", "navigationEndpoint": {"browseEndpoint": {"browseId": f"MPRE{album:03}"}}}
    rows = []
    for position in range(3300 if number == 35 else 1):
        row = track(f"v{number:03}{position:07}", "Test song")
        row["musicResponsiveListItemRenderer"]["flexColumns"].append({
            "musicResponsiveListItemFlexColumnRenderer": {"text": {"runs": [link]}}})
        rows.append(row)
    return {"contents": {"musicPlaylistShelfRenderer": {"playlistId": f"PL{number:03}", "contents": rows}}}


class Refresh(Music):
    def do_POST(self):
        server = self.server
        if self.path == "/result":
            return super().do_POST()
        if self.path == "/resuming":
            server.before_resume = list(server.calls)
            server.resumed = True
            return self.send(b"ready", "text/plain")
        assert self.path.startswith("/youtubei/v1/browse?")
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        name = body["browseId"]
        with server.guard:
            server.calls.append(name)
            attempt = server.calls.count(name)
            if len(server.calls) == 1:
                server.started = time.monotonic()
            if len(server.calls) == 324:
                # Check the durable boundary between the two queues while
                # Firefox is still waiting for its first album response.
                with closing(saved_database(server.home)) as db:
                    server.first_pass = {row[0] for row in db.execute("SELECT id FROM playlists WHERE complete=1")}
                    server.long_playlist = db.execute("SELECT count FROM playlists WHERE id='PL035'").fetchone()[0]
                print(f"SQLite held {len(server.first_pass)} complete playlists before the first album reply.",
                      flush=True)
            if len(server.calls) % 50 == 0 or name in FAILURES or name in ("MPRE001", "MPRE027"):
                print(f"{time.monotonic()-server.started:.1f} seconds, request {len(server.calls)}, "
                      f"{name}, attempt {attempt}.", flush=True)
        time.sleep(DELAY)
        if name == LIBRARY:
            cards = []
            for i in range(1, 425):
                title = "Other" if i > 322 else "Alfredo's __" + roman(1 if i == 2 else i) + "__"
                cards.append({"gridPlaylistRenderer": {"title": {"simpleText": title}, "playlistId": f"PL{i:03}"}})
            data = {"contents": {"gridRenderer": {"items": cards}}}
        elif name in SOURCES:
            if name in FAILURES and not server.resumed and (attempt == 1 or name == "VLPL034"):
                return self.send(b"{}", "application/json")
            data = playlist(int(name[4:]))
        else:
            assert name in CREDITS
            if name in server.bad_albums and attempt == 1:
                return self.send(b"{}", "application/json")
            owner = {"text": "Test artist", "navigationEndpoint": {"browseEndpoint": {"browseId": ARTIST}}}
            data = {"header": {"musicResponsiveHeaderRenderer": {"straplineTextOne": {"runs": [owner]}}}}
        self.send(json.dumps(data).encode(), "application/json")
        server.last_saved_reply = time.monotonic()


def verify(server, first):
    calls = server.calls
    if first:
        assert calls[:323] == [LIBRARY, *SOURCES], calls[:323]
        assert server.first_pass == {name[2:] for name in SOURCES if name not in FAILURES}
        assert server.long_playlist == 3300
        assert set(calls[323:347]) == server.bad_albums
        expected = Counter([LIBRARY, *SOURCES, *FAILURES, "VLPL034", *(CREDITS - {"MPRE034"}), *server.bad_albums])
        assert Counter(calls) == expected, (expected - Counter(calls), Counter(calls) - expected)
    else:
        assert server.resumed and server.before_resume == [], "Music was contacted before the explicit resume."
        assert calls == ["VLPL034", "MPRE034"], calls
    print(f"{len(calls)} requests in {time.monotonic()-server.started:.1f} seconds. "
          f"Last useful reply after {server.last_saved_reply-server.started:.1f} seconds.", flush=True)


def saved_database(home):
    database, = (home / "MMRPGS").glob("*/MMRPGS.sqlite")
    return sqlite3.connect(database.as_uri() + "?mode=ro", uri=True)


def inspect(home, first):
    with closing(saved_database(home)) as db:
        database = Path(db.execute("PRAGMA database_list").fetchone()[2])
        settings = {key: json.loads(value) for key, value in db.execute("SELECT * FROM settings")}
        count = db.execute("SELECT count(*) FROM playlists WHERE complete=1").fetchone()[0]
        albums = db.execute("SELECT count(*) FROM albums WHERE resolved=1 AND artist IS NOT NULL").fetchone()[0]
        assert (count, albums) == ((321, 320) if first else (322, 321)), (count, albums)
        assert bool(settings.get("lastRefresh")) != first
        if first:
            plan = settings["refresh"]
            assert plan["includeAlbums"] and [item["id"] for item in plan["remaining"]] == ["PL034"]
        else:
            assert not settings.get("refresh")
        print(f"SQLite holds {count} complete playlists and {albums} album credits. "
              f"The database occupies {database.stat().st_size:,} bytes.", flush=True)


def main():
    with tempfile.TemporaryDirectory() as work, http.server.ThreadingHTTPServer(("127.0.0.1", 0), Refresh) as server:
        home = Path(work)
        server.home = home
        site = f"http://127.0.0.1:{server.server_port}"
        server.resumed = False
        server.guard = threading.Lock()
        server.bad_albums = set(sorted(CREDITS - {"MPRE002", "MPRE034"})[:24])
        subprocess.run([sys.executable, str(ROOT / "native/install.py")], env=dict(os.environ, HOME=work), check=True)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            for first in (True, False):
                server.calls, server.result = [], None
                archive = make_test_extension(home, site, first, SCRIPT)
                check_browser(home, site, archive, server, first,
                              verify_requests=lambda initial: verify(server, initial), timeout=TIMEOUT)
                inspect(home, first)
        finally:
            server.shutdown()
    children = resource.getrusage(resource.RUSAGE_CHILDREN)
    print(f"Peak resident memory for a child process was {children.ru_maxrss:,} KiB. "
          f"Child CPU time was {children.ru_utime + children.ru_stime:.1f} seconds.")


if __name__ == "__main__":
    main()
