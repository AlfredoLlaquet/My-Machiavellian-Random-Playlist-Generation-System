"""Exercise Firefox, the dashboard and the installed helper on an isolated local test site."""

import base64
from contextlib import closing
import http.server
import json
import os
from pathlib import Path
import socket
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
from urllib.parse import parse_qs, urlsplit
import zipfile


ROOT = Path(__file__).resolve().parents[1]
ORIGIN = "https://music.youtube.com"
TITLE = "Alfredo's __I__"
VIDEO = "v1234567890"
ADDED = "v1234567891"
OTHER = "v1234567892"
ARTIST = "UC" + "A" * 22
NEXT_ARTIST = "UC" + "B" * 22


def track(video, name):
    credit = {"text": "Test artist", "navigationEndpoint": {"browseEndpoint": {"browseId": ARTIST}}}
    entry = {"playlistItemData": {"videoId": video, "playlistSetVideoId": "entry-" + video},
             "fixedColumns": [{"musicResponsiveListItemFixedColumnRenderer": {
                 "text": {"simpleText": "3:15" if video == "v1234567893" else "3:00"}}}],
             "flexColumns": [{"musicResponsiveListItemFlexColumnRenderer": {
                 "text": {"runs": [value]}}} for value in ({"text": name}, credit)]}
    if video == ADDED:
        entry["menu"] = {"menuRenderer": {"topLevelButtons": [{"likeButtonRenderer": {
            "likeStatus": "INDIFFERENT", "target": {"videoId": ADDED}}}]}}
    return {"musicResponsiveListItemRenderer": entry}


def rated_song(video, rating):
    button = {"likeButtonRenderer": {"target": {"videoId": video}, "likeStatus": rating}}
    row = {"videoId": video, "menu": {"menuRenderer": {"topLevelButtons": [button]}}}
    return {"content": {"playlistPanelVideoRenderer": row}}


class Music(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def send(self, data, kind):
        self.send_response(200)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        self.send(b"""<!doctype html><title>Test Music</title>
        <script>
        document.cookie = 'SAPISID=fixture';
        window.ytcfg = {get: key => ({
          LOGGED_IN:true, DATASYNC_ID:'isolated-test', SESSION_INDEX:0,
          INNERTUBE_CONTEXT:{client:{clientName:'WEB_REMIX',clientVersion:'1',gl:'ES'}}
        })[key]};
        </script>""", "text/html")

    def do_POST(self):
        if self.path == "/result":
            self.server.result = self.rfile.read(int(self.headers["Content-Length"])).decode()
            self.send(b"done", "text/plain")
            return
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        assert body["context"]["client"]["clientName"] == "WEB_REMIX"
        assert self.headers["Authorization"].startswith("SAPISIDHASH ")
        assert "SAPISID=fixture" in self.headers["Cookie"]
        endpoint = self.path.split("?")[0].removeprefix("/youtubei/v1/")
        continuation = parse_qs(urlsplit(self.path).query).get("continuation")
        request = "library continuation" if continuation else body.get("browseId", endpoint)
        self.server.calls.append(request)
        print("Music request", request, flush=True)
        if request == "FEmusic_liked_playlists":
            cards = [{"gridPlaylistRenderer": {"title": {"simpleText": TITLE}, "playlistId": "PLsource"}}]
            cards.extend({"gridPlaylistRenderer": {"title": {"simpleText": "Unrelated"},
                          "playlistId": "PLprivate" + str(i)}} for i in range(423))
            data = {"contents": {"gridRenderer": {"items": cards, "continuations": [
                {"nextContinuationData": {"continuation": "private-token"}}]}}}
        elif request == "library continuation":
            assert continuation == ["private-token"]
            data = {"continuationContents": {"gridContinuation": {}}}
        elif request == "VLPLdraw" and self.server.calls.count(request) == 1:
            # Music returned HTTP 200 without the new playlist on the first read.
            data = {"responseContext": {}}
        elif request in ("VLPLsource", "VLPLdraw"):
            identifier = request[2:]
            videos = [VIDEO, OTHER]
            if identifier == "PLdraw":
                videos = list(reversed(self.server.draw))
                # The first full read contains a duplicate. On recheck Music
                # shows a compilation recording for one of the source songs.
                if self.server.calls.count(request) == 2:
                    videos[1] = videos[0]
                else:
                    videos[videos.index(next(v for v in videos if v != ADDED))] = "v1234567893"
            items = [track(v, "Test song") for v in videos]
            items[1]["musicResponsiveListItemRenderer"]["playlistItemData"]["playlistSetVideoId"] += "-second"
            data = {"contents": {"musicPlaylistShelfRenderer": {
                    "playlistId": identifier, "contents": items}}}
        elif request == "search":
            assert body["context"]["client"]["gl"] == "ES"
            assert body["query"] == "Test artist" and body["params"]
            artist = {"musicResponsiveListItemRenderer": {
                "flexColumns": [{"musicResponsiveListItemFlexColumnRenderer": {
                    "text": {"runs": [{"text": "Test artist"}]}}}],
                "navigationEndpoint": {"browseEndpoint": {"browseId": ARTIST}}}}
            data = {"contents": {"sectionListRenderer": {"contents": [
                {"messageRenderer": {"text": {"simpleText": "Private content is unavailable here."}}},
                {"musicShelfRenderer": {"contents": [artist]}}]}}}
        elif request in (ARTIST, NEXT_ARTIST):
            data = {"header": {"musicImmersiveHeaderRenderer": {
                "title": {"simpleText": "Test artist"},
                "subscriptionButton": {"subscribeButtonRenderer": {"channelId": request}}}},
                "contents": {"musicCarouselShelfRenderer": {
                    "header": {"musicCarouselShelfBasicHeaderRenderer": {"title": {"simpleText": "Albums"}}},
                    "contents": [{"musicTwoRowItemRenderer": {"title": {"simpleText": "Release"},
                        "navigationEndpoint": {"browseEndpoint": {"browseId": "MPRE_one"}}}}]}}}
        elif request == "MPRE_one":
            data = {"header": {"musicResponsiveHeaderRenderer": {"title": {"simpleText": "Release"},
                "straplineTextOne": {"runs": [{"text": "Test artist",
                    "navigationEndpoint": {"browseEndpoint": {"browseId": ARTIST}}}]}}},
                "contents": {"musicShelfRenderer": {"contents": [track(ADDED, "New song")]}}}
        elif endpoint == "playlist/create" and "videoIds" not in body:
            assert body["privacyStatus"] == "PRIVATE" and body["title"] == "Alfredo's __II__"
            data = {"playlistId": "PLnew"}
        elif endpoint == "browse/edit_playlist":
            assert body["playlistId"] == "PLnew"
            assert body["actions"] == [{"action": "ACTION_ADD_VIDEO", "addedVideoId": ADDED}]
            if self.server.calls.count(endpoint) == 1:
                self.send_error(403)
                return
            data = {"status": "STATUS_SUCCEEDED", "playlistEditResults": [{
                "playlistEditVideoAddedResultData": {"videoId": ADDED, "setVideoId": "new-entry"}}]}
        elif endpoint == "like/like":
            assert body["target"]["videoId"] == ADDED
            data = {"status": "STATUS_SUCCEEDED"}
        elif endpoint == "music/get_queue":
            # Whichever two songs the draw picked, mark one as disliked.
            # Music then fails to read the rating of the only replacement.
            if self.server.calls.count(endpoint) == 1:
                self.server.disliked, self.server.liked = body["videoIds"]
                self.server.replacement, = {VIDEO, OTHER, ADDED} - set(body["videoIds"])
                # Reverse the order to catch implementations that pair songs by position.
                data = {"queueDatas": [rated_song(self.server.liked, "LIKE"),
                                       rated_song(self.server.disliked, "DISLIKE")]}
            else:
                assert body["videoIds"] == [self.server.replacement]
                self.send_error(503)
                return
        elif endpoint == "playlist/create":
            assert body["privacyStatus"] == "PRIVATE" and len(body["videoIds"]) == 2
            assert body["title"] == time.strftime("Music Taste %Y-%m-%d")
            assert set(body["videoIds"]) == {self.server.liked, self.server.replacement}
            self.server.draw = body["videoIds"]
            data = {"playlistId": "PLdraw"}
        else:
            raise AssertionError(request)
        self.send(json.dumps(data).encode(), "application/json")


def wait_for(check, seconds=100):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        value = check()
        if value:
            return value
        time.sleep(0.25)
    raise TimeoutError("Firefox did not reach the expected state.")


class Driver:
    """The subset of Firefox's Marionette protocol used by this test."""

    def __init__(self, process, port):
        def connect():
            if process.poll() is not None:
                raise RuntimeError("Firefox exited before startup.")
            try:
                return socket.create_connection(("127.0.0.1", port), timeout=120)
            except ConnectionRefusedError:
                return None

        self.socket = wait_for(connect, 180)
        self.reader = self.socket.makefile("rb")
        self.sequence = 0
        self.read()
        self.command("WebDriver:NewSession", capabilities={"alwaysMatch": {}})

    def read(self):
        length = 0
        while (digit := self.reader.read(1)) != b":":
            if not digit.isdigit():
                raise RuntimeError("Firefox closed its test connection.")
            length = length * 10 + int(digit)
        return json.loads(self.reader.read(length))

    def command(self, name, **options):
        self.sequence += 1
        data = json.dumps([0, self.sequence, name, options]).encode()
        self.socket.sendall(str(len(data)).encode() + b":" + data)
        _, number, error, response = self.read()
        if error or number != self.sequence:
            raise RuntimeError(f"{name} failed. {error}")
        return response.get("value", response) if isinstance(response, dict) else response


def make_test_extension(home, site, first, scenario=None):
    # Only the test archive substitutes a loopback origin and opens a dashboard
    # at startup. The source checkout and distribution stay untouched.
    archive = home / "fixture.xpi"
    with zipfile.ZipFile(archive, "w") as package:
        folder = ROOT / "extension"
        for path in folder.rglob("*"):
            if not path.is_file():
                continue
            data = path.read_text()
            if path.name == "manifest.json":
                data = data.replace(ORIGIN, "http://127.0.0.1")
                data = data.replace("default-src", "connect-src " + site + "; default-src")
            elif path.name == "app.html":
                data = data.replace("</head>", '<script type="module" src="fixture.js"></script></head>')
            elif path.name == "background.js":
                data = data.replace("browser.browserAction.onClicked.addListener(async tab =>",
                                    "browser.tabs.query({active:true,currentWindow:true}).then(async ([tab]) =>")
            package.writestr(path.relative_to(folder).as_posix(), data.replace(ORIGIN, site))
        # Drive the isolated dashboard itself. Firefox 162 restricts remote
        # script execution in privileged pages, including extension tabs.
        package.writestr("fixture.js", (scenario or """
        const get = selector => document.querySelector(selector);
        async function until(condition, expectedFailure=false, label="the expected dashboard state") {
          for (let i=0; i<600; i++) {
            if (!expectedFailure && get("footer").dataset.state === "circle-x") throw Error(get("#message").textContent);
            if (condition()) return;
            await new Promise(resolve => setTimeout(resolve, 100));
          }
          throw Error("Timed out waiting for " + label + ". " + document.body.innerText);
        }
        async function run() {
          await until(() => !get("#sections").hidden && !get("#sections").inert);
          let warningInStatus = false, copied;
          if (FIRST_RUN) {
            new MutationObserver(() => {
              if (/next page|warnings? recorded/i.test(get("#message").textContent)) warningInStatus = true;
            }).observe(get("#message"), {childList:true});
            const allow = [...document.querySelectorAll("#collection label")].find(node =>
              node.textContent.includes("Allow changes to the collection")).querySelector("input");
            const refresh = get("#collection button.primary");
            if (allow.checked || !refresh.disabled) throw Error("Refresh started unlocked.");
            allow.click();
            const confirm = window.confirm;
            let asked = 0;
            window.confirm = text => ++asked === 2 && text.includes("all numbered playlists") && text.includes("also read album credits");
            refresh.click();
            if (asked !== 1 || !get("#process").hidden || refresh.disabled) throw Error("Dismissed refresh started.");
            refresh.click();
            window.confirm = confirm;
          }
          await until(() => get("#process").hidden && !get("#sections").inert &&
            get("#collection table")?.textContent.includes("Test song"));
          const button = label => Array.from(document.querySelectorAll("button")).find(
            b => b.textContent === label && !b.disabled && !b.closest("[inert]") && b.getClientRects().length);
          async function visit(name, label) {
            const tab = get('nav [aria-controls="' + name + '"]');
            await until(() => get("#process").hidden && !get("#sections").inert && !tab.disabled, false, "navigation to " + name);
            tab.click();
            await until(() => !get("#" + name).hidden && button(label), false, label);
          }
          function checkReport(...expected) {
            get("#latest-report").click();
            const text = get("#report-text").value;
            if (!get("#diagnostic").open || !expected.every(phrase => text.includes(phrase)))
              throw Error("Unexpected report. " + text);
            if (/PLsource|PLprivate|PLnew|private-token|SAPISID|isolated-test|Test artist|TEST_ARTIST|Private content|v123456789|Alfredo's/.test(text))
              throw Error("Private data in a diagnostic report.");
            get("#close-report").click();
            return text;
          }
          if (FIRST_RUN) {
            if (warningInStatus || get("#running-warning") || get("footer").dataset.state !== "circle-check")
              throw Error("A recoverable problem displaced the activity or completion message.");
            if (get("#report-actions").hidden) throw Error("Diagnostic controls are missing.");
            const expected = checkReport("Playlists found: 424","Numbered playlists: 1","gridContinuation",
              "items missing","HTTP 200","Playlists saved: 1");
            let downloaded;
            // Capture the data at the browser boundary without changing the desktop clipboard or downloads.
            Object.defineProperty(navigator.clipboard, "writeText", {value:async text => {copied = text;}});
            const original = HTMLAnchorElement.prototype.click;
            HTMLAnchorElement.prototype.click = function() {
              if (!this.download.endsWith(".txt") || !this.href.startsWith("blob:")) throw Error("Invalid download");
              downloaded = this.download;
            };
            const makeURL = URL.createObjectURL;
            let contents;
            URL.createObjectURL = blob => {contents = blob.text(); return makeURL(blob);};
            button("Copy diagnostic report").click();
            button("Save diagnostic report as a text file").click();
            HTMLAnchorElement.prototype.click = original;
            URL.createObjectURL = makeURL;
            if (!downloaded || await contents !== expected || copied !== expected)
              throw Error("The shared report differs from the preview.");
            const allow = [...document.querySelectorAll("#collection label")].find(node =>
              node.textContent.includes("Allow changes to the collection")).querySelector("input");
            if (!allow.checked) throw Error("The permission choice changed during the run.");
            allow.click();
            const originalConfirm = window.confirm;
            let prompt;
            window.confirm = text => {prompt = text; return false;};
            const selector = () => get('#collection select[aria-label="Choose a backup"]');
            const backups = () => selector()?.options.length || 0;
            const before = backups();
            for (let n = 1; n <= 2; n++) {
              button("Back up now").click();
              await until(() => button("Delete backup") && backups() === before + n);
            }
            if (!selector().options[0].text.includes("Back up now")) throw Error("The backup reason is missing.");
            const kept = selector().value;
            selector().selectedIndex = 1;
            const removed = selector().value;
            button("Delete backup").click();
            await until(() => button("Delete backup") && prompt?.includes(removed));
            if (backups() !== before + 2) throw Error("Cancel deleted a backup.");
            selector().value = removed;
            window.confirm = text => text.includes(removed);
            button("Delete backup").click();
            await until(() => button("Delete backup") && backups() === before + 1);
            window.confirm = originalConfirm;
            if (selector().value !== kept) throw Error("The wrong backup was deleted.");
          } else checkReport("Tool: Add Songs", "HTTP 403", "Result: Failed");
          await visit("imports", FIRST_RUN ? "Add missing songs" : "Resume additions");
          if (FIRST_RUN) {
            get("#import-artists").value = "Test artist, NEXT_ARTIST";
            button("Add missing songs").click();
            await until(() => get("#message").textContent.includes("403") && button("Resume additions"), true);
            if (!get("#message").textContent.includes("Resume additions") ||
                !get("#message").textContent.includes("kept 1 song in the queue"))
              throw Error("The refusal did not say what was saved or how to continue.");
            if (get("#report-actions").hidden || get("footer").dataset.state !== "circle-x")
              throw Error("The failed write needs diagnostic controls.");
            checkReport("Tool: Add Songs", "HTTP 403", "Result: Failed", "browse/edit_playlist",
                        "Exact artist names with profile links: 1", "Messages beside the artist list: 1");
            const log = get("#import-log");
            if (!log.readOnly || !log.value.includes("Private content is unavailable here.") || !log.value.includes("Adding 1 song") ||
                get('[data-count="found"]').textContent !== "1" ||
                get('[data-count="added"]').textContent !== "0" ||
                get('[data-count="waiting"]').textContent !== "1")
              throw Error("The running log or counters lost the refused batch. " + log.value);
            button("Copy entire log").click();
            if (copied !== log.value) throw Error("The clipboard differs from the operation log.");
          } else {
            button("Resume additions").click();
            await until(() => get("#process").hidden && get("#imports").textContent.includes("0 remaining"));
            if (!get("#report-actions").hidden) throw Error("The retry should have succeeded.");
            if (get('[data-count="added"]').textContent !== "1" || get('[data-count="waiting"]').textContent !== "0")
              throw Error("The confirmed song is missing from the progress display.");
            checkReport("Tool: Add Songs", "HTTP 403");
            await visit("artists", "List artists");
            get("#artists input[type=number]").value = "1";
            if (get("#artists input[type=checkbox]").checked) throw Error("Subscriptions must start off.");
            button("List artists").click();
            await until(() => get("#artists table")?.textContent.includes("Test artist") &&
              button("Copy list") && button("Download list"));
            let names, filename, download;
            const click = HTMLAnchorElement.prototype.click, makeURL = URL.createObjectURL;
            Object.defineProperty(navigator.clipboard, "writeText", {value:async text => {names = text;}});
            HTMLAnchorElement.prototype.click = function() { filename = this.download; };
            URL.createObjectURL = blob => {download = blob.text(); return makeURL(blob);};
            button("Copy list").click();
            button("Download list").click();
            HTMLAnchorElement.prototype.click = click;
            URL.createObjectURL = makeURL;
            if (!names?.includes("Test artist") || filename !== "MMRPGS-artists.csv" ||
                await download !== names + "\\n") throw Error("The artist exports differ from the displayed list.");
            await visit("duplicates", "Find duplicates");
            button("Find duplicates").click();
            await until(() => get("#message").textContent.includes("No song appears more than once"));
            await visit("likes", "Start liking songs");
            button("Start liking songs").click();
            await until(() => get("#message").textContent.includes("1 song liked"));
            await visit("random", "Create playlist");
            const today = new Date();
            const expectedName = "Music Taste " + today.getFullYear() + "-" +
              String(today.getMonth() + 1).padStart(2, "0") + "-" + String(today.getDate()).padStart(2, "0");
            if (get("#random input[type=text]").value !== expectedName)
              throw Error("Random Songs did not suggest today's local date.");
            const [size, percent] = document.querySelectorAll("#random input[type=number]");
            const hint = () => get("#random output").textContent;
            if (size.valueAsNumber !== 2000 || percent.valueAsNumber !== 0.15 ||
                get("#random input[type=checkbox]").checked || !hint().includes("Up to 3 songs"))
              throw Error("The default artist maximum was wrong.");
            percent.value = "0.10";
            percent.dispatchEvent(new Event("input"));
            if (!hint().includes("Up to 2 songs")) throw Error("The percentage did not update the limit.");
            size.value = "2";
            size.dispatchEvent(new Event("input"));
            if (!hint().includes("Up to 1 song")) throw Error("The song count did not update the limit.");
            percent.value = "100";
            percent.dispatchEvent(new Event("input"));
            button("Create playlist").click();
            await until(() => get("#process").hidden && button("Finish saved playlist"), true, "the duplicate");
            const failure = get("#message").textContent;
            if (!failure.includes("1 missing song and 1 extra copy") || /Finish saved playlist|Music confirmed/.test(failure))
              throw Error("Misleading playlist error. " + failure);
            button("Finish saved playlist").click();
            await until(() => get("#process").hidden && get("#message").textContent.includes("is ready"));
            if (get("footer").dataset.state !== "circle-check" || button("Finish saved playlist") ||
                /recording|order|discrepancy|warning/i.test(get("#message").textContent))
              throw Error("A complete playlist needs only the ordinary success message.");
            for (const [label, expected] of [["Songs accepted","2"], ["Replacements","1"],
                ["Disliked songs skipped","1"], ["Songs awaiting confirmation","0"], ["Songs per completed group","2"]]) {
              if (get('#random [data-count="' + label + '"]').textContent !== expected) throw Error("Wrong " + label);
            }
            if (!get("#random-log").value.includes("Verified 2 of 2")) throw Error("Missing final verification.");
          }
        }
        const report = body => fetch("TEST_SITE/result", {method:"POST", body});
        run().then(() => report("success"), error => report(String(error)));
        """).replace("FIRST_RUN", json.dumps(first)).replace("TEST_SITE", site)
        .replace("TEST_ARTIST", ARTIST).replace("NEXT_ARTIST", NEXT_ARTIST))
    return archive


def check_browser(home, site, archive, server, first, *, verify_requests=None, timeout=180, desktop=False):
    with socket.socket() as reservation:
        reservation.bind(("127.0.0.1", 0))
        port = reservation.getsockname()[1]
    profile = home / ("first" if first else "second")
    profile.mkdir()
    preferences = {"marionette.port": port, "browser.shell.checkDefaultBrowser": False,
                   "browser.startup.homepage_override.mstone": "ignore",
                   "browser.aboutwelcome.enabled": False, "datareporting.policy.dataSubmissionEnabled": False,
                   "browser.newtabpage.enabled": False, "app.normandy.enabled": False,
                   "network.connectivity-service.enabled": False, "network.captive-portal-service.enabled": False}
    (profile / "user.js").write_text("".join(
        f'user_pref("{key}", {json.dumps(value)});\n' for key, value in preferences.items()))
    args = [os.getenv("FIREFOX", "firefox"), "-no-remote", "-headless", "-marionette", "-profile", str(profile)]
    environment = dict(os.environ, HOME=str(home), MOZ_HEADLESS_WIDTH="1280", MOZ_HEADLESS_HEIGHT="960")
    if desktop:
        args.remove("-headless")
        environment.pop("MOZ_HEADLESS", None)
        environment.update(GDK_BACKEND="x11", MOZ_ENABLE_WAYLAND="0")
        if (Path.home() / ".Xauthority").is_file():
            environment.setdefault("XAUTHORITY", str(Path.home() / ".Xauthority"))
    process = subprocess.Popen(args, env=environment)
    try:
        driver = Driver(process, port)
        driver.command("WebDriver:Navigate", url=site + "/")
        before = driver.command("WebDriver:GetWindowHandles")
        driver.command("Addon:Install", path=str(archive), temporary=True)
        extra = wait_for(lambda: set(driver.command("WebDriver:GetWindowHandles")) - set(before))
        driver.command("WebDriver:SwitchToWindow", handle=extra.pop())
        # A local control test can now send real keystrokes to the focused tab.
        server.desktop_pid = process.pid if desktop else None
        server.driver = driver
        result = wait_for(lambda: server.result, timeout)
        if result != "success":
            raise RuntimeError(result)
        print("Connected through Firefox.", flush=True)
        expected = ["FEmusic_liked_playlists", "library continuation", "VLPLsource", "search", ARTIST, "MPRE_one",
                    "playlist/create", "browse/edit_playlist", NEXT_ARTIST]
        if not first:
            expected += ["browse/edit_playlist", "like/like", "music/get_queue", "music/get_queue",
                         "playlist/create", "VLPLdraw", "VLPLdraw", "VLPLdraw"]
        if verify_requests:
            verify_requests(first)
        else:
            assert server.calls == expected, server.calls
        if os.getenv("MMRPGS_SCREENSHOT"):
            image = driver.command("WebDriver:TakeScreenshot", full=False)
            Path(os.environ["MMRPGS_SCREENSHOT"].replace("PROFILE", profile.name)).write_bytes(base64.b64decode(image))
        driver.command("WebDriver:SwitchToWindow", handle=before[0])
        driver.command("Marionette:Quit", flags=["eForceQuit"])
        process.wait(timeout=60)
    finally:
        if process.poll() is None:
            process.kill()
            process.wait()


def main():
    with tempfile.TemporaryDirectory() as work, http.server.ThreadingHTTPServer(("127.0.0.1", 0), Music) as server:
        server.calls = []
        site = f"http://127.0.0.1:{server.server_port}"
        home = Path(work)
        subprocess.run([sys.executable, str(ROOT / "native/install.py")],
                       env=dict(os.environ, HOME=work), check=True)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            for first in (True, False):
                archive = make_test_extension(home, site, first)
                server.result = None
                check_browser(home, site, archive, server, first)
            database, = (home / "MMRPGS").glob("*/MMRPGS.sqlite")
            with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True)) as saved:
                ratings = dict(saved.execute("SELECT id, rating FROM songs"))
                assert ratings == {server.disliked: "dislike", server.liked: "like",
                                   server.replacement: "like" if server.replacement == ADDED else "unknown"}, ratings
                assert dict(saved.execute("SELECT video, rating FROM entries")) == ratings
                assert {row[0] for row in saved.execute("SELECT video FROM pool")} == set(server.draw)
        finally:
            server.shutdown()
    print("Firefox verified reports, resumed additions and ran all five tools without rereading the collection. "
          "Random Songs replaced a disliked song and kept its replacement after a failed rating check.")


if __name__ == "__main__":
    main()
