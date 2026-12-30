"""Drive the dashboard with a real Firefox keyboard, synthetic accounts and a disposable helper."""

import http.server
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading

from firefox_smoke import ARTIST, Music, ROOT, TITLE, check_browser, make_test_extension, track, wait_for


SCRIPT = """
const get = selector => document.querySelector(selector);
const button = name => [...document.querySelectorAll("button")].find(b =>
  b.textContent === name && !b.disabled && !b.closest("[inert]") && b.getClientRects().length);
const message = () => get("#message").textContent;
const idle = () => get("#process").hidden && !get("#sections").inert;
const source = Number(new URLSearchParams(location.search).get("music"));
const checkbox = label => [...document.querySelectorAll("#collection label")].find(node =>
  node.textContent.trim().startsWith(label)).querySelector("input");
const phase = sessionStorage.getItem("testPhase");
const post = (path, body = "") => fetch("TEST_SITE/" + path, {method:"POST", body});
function check(test, label) {
  if (!test) throw Error(label + ". " + message() + " Focus is on " + document.activeElement.tagName);
}
async function until(test, label) {
  for (let i=0; i<900; ++i) {
    if (test()) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  check(false, "Timed out waiting for " + label);
}
async function key(name) {
  const dashboard = await browser.tabs.getCurrent();
  if (!dashboard.active) await browser.tabs.update(dashboard.id, {active:true});
  let received = false;
  const observe = event => {
    if (event.isTrusted && event.key === (name === "Space" ? " " : name)) received = true;
  };
  window.addEventListener("keyup", observe, true);
  try {
    const result = await (await post("key", name)).text();
    check(result === "done", result);
    await until(() => received, "Firefox to receive " + name);
  } finally { window.removeEventListener("keyup", observe, true); }
}
async function switchMusicAccount(hash) {
  const url = "TEST_SITE/#" + hash;
  await browser.tabs.update(source, {url});
  for (let i=0; i<100; ++i) {
    if ((await browser.tabs.get(source)).url === url) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw Error("The simulated Music account did not change.");
}
async function showMusic() {
  const dashboard = await browser.tabs.getCurrent();
  const music = await browser.windows.create({tabId:source});
  await browser.tabs.create({windowId:music.id, url:"TEST_SITE/#extra"});
  await browser.windows.update(dashboard.windowId, {focused:true});
  get("#open-source").click();
  for (let i=0; i<400; ++i) {
    if ((await browser.tabs.get(source)).active && (await browser.windows.getLastFocused()).id === music.id) {
      await browser.windows.update(dashboard.windowId, {focused:true});
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw Error("Show YouTube Music did not select the original tab and its window.");
}
async function visit(name, label) {
  button(name).click();
  await until(() => idle() && button(label), label);
}
async function inspectReport() {
  button("View report").click();
  const text = get("#report-text").value;
  const account = history.state.musicAccount;
  check(text.startsWith("MMRPGS diagnostic report") && !text.includes(account.slice(0,8)) &&
    !location.href.includes(account.slice(0,8)) && !/PLone|PLtwo|isolated-test|Test artist/.test(text), "Private report data");
  await key("Escape");
  await until(() => !get("#diagnostic").open, "Escape to close just the report");
  return text;
}
// Exercise the actual button while locked, dismiss with a click, then
// confirm from the keyboard. The server checks the exact request sequence.
async function confirmOnce(name, parts, protectedAction = true) {
  const control = [...get("#collection").querySelectorAll("button")].find(b => b.textContent === name);
  check(control && control.getClientRects().length, name + " is missing");
  const allow = checkbox("Allow changes to the collection");
  let prompts = [];
  window.confirm = text => { prompts.push(text); return prompts.length === 2; };
  if (allow.checked) allow.click();
  if (protectedAction) {
    // Firefox can retain focus on a button when the dashboard disables it.
    // Try to reach the locked button from a different, enabled control.
    allow.focus();
    control.click();
    control.focus();
    check(control.disabled && !prompts.length && idle(), name + " started while locked");
    check(document.activeElement === allow, name + " took focus while locked");
    allow.click();
  }
  check(control === button(name), name + " unavailable");
  control.click();
  check(idle() && control === button(name) && prompts.length === 1 && parts.every(p => prompts[0].includes(p)),
    name + " failed on dismissal " + prompts[0]);
  control.focus();
  await key("Enter");
  check(prompts.length === 2 && prompts[0] === prompts[1], name + " asked about a different operation");
}
async function run() {
  if (phase === "changed" || phase === "stillChanged") {
    await until(() => button("Reconnect"), "account mismatch");
    check(get("#sections").hidden && message().includes("different account"), "Opened the wrong account");
    await inspectReport();
    if (phase === "stillChanged") await switchMusicAccount("original");
    sessionStorage.setItem("testPhase", phase === "changed" ? "stillChanged" : "restored");
    button("Reconnect").click();
    return;
  }
  await until(() => idle() && !get("#sections").hidden, "the saved collection");
  const allow = checkbox("Allow changes to the collection");
  check(!allow.checked && !button("Refresh entire collection") && !button("Resume refresh") &&
    button("Back up now"), "The collection did not start locked");
  if (phase === "restored") {
    check(button("End refresh"), "No pending work after reconnect");
    window.confirm = () => { throw Error("Backing up asked for permission"); };
    button("Back up now").click();
    await until(() => idle() && button("Delete backup"), "a backup with a pending refresh");
    await confirmOnce("End refresh", ["clear the remaining work", "stay on this computer"], false);
    await until(() => idle() && !button("End refresh"), "the end of the pending refresh");
    sessionStorage.setItem("testPhase", "backup");
    await confirmOnce("Restore backup", [".sqlite", "MiB", "safety copy", "cannot undo edits"]);
    return;
  }
  if (phase === "backup") {
    const selector = "select[aria-label='Choose a backup']";
    check(get(selector).options.length === 2 && button("End refresh"), "Lost safety copy or pending refresh");
    await confirmOnce("Delete backup", [get(selector).value, "cannot undo"], false);
    await until(() => idle() && get(selector).options.length === 1, "deleting only one backup");
  }
  allow.focus();
  await key("Space");
  check(allow.checked && idle(), "Space did not unlock the collection");
  if (!phase) {
    const option = checkbox("Read album credits");
    check(option.checked && button("Refresh entire collection"), "Changing permission started work or changed album credits");
    option.focus();
    await key("Space");
    await key("Tab");
    check(!option.checked && document.activeElement === button("Refresh entire collection"), "Keyboard navigation failed");
    await confirmOnce("Refresh entire collection", ["all numbered playlists", "hours", "leave album credits for later"]);
    const waiting = () => message().startsWith("Waiting for YouTube Music");
    await until(() => waiting() && get("footer").dataset.state === "activity", "a shared service wait");
    check(document.activeElement === button("Pause") && !button("Add Songs") && !button("Resume refresh"),
      "Stale controls available while refreshing");
    await key("Enter");
    await until(() => message().startsWith("Paused."), "a paused wait");
    check(button("Resume") && !waiting() && get("footer").dataset.state === "pause", "The waiting message remained active while paused");
    await key("Escape");
    await key("Enter");
    await until(() => button("Pause") && waiting(), "a resumed wait");
    await key("Tab");
    check(document.activeElement === button("Cancel"), "Cancel was not reachable");
    await key("Enter");
    await until(() => idle() && button("Resume refresh"), "the saved refresh");
    check(document.activeElement === button("Resume refresh") && message().includes("Resume refresh")
      && !message().includes("Waiting") && get("footer").dataset.state === "circle-stop", "Wrong recovery action after cancellation");
    check((await inspectReport()).includes("HTTP 429"), "Missing service interruption");
    await switchMusicAccount("other");
    sessionStorage.setItem("testPhase", "changed");
    location.reload();
    return;
  }

  check(phase === "backup" && button("Resume refresh"), "The original account lost its saved refresh");
  await confirmOnce("Resume refresh", ["saved collection refresh", "leave album credits for later"]);
  await until(() => /playlist 2 of 2/i.test(message()), "the remaining playlist");
  get("#latest-report").focus();
  await post("allow-retry");
  await until(() => idle() && button("Next"), "both saved playlists");
  check(document.activeElement === get("#latest-report"), "Background work took the focus");
  check(message().includes("2 of 2") && !message().includes("Waiting") && button("Read missing album credits"),
    "Stale completion or lost album choice");
  allow.click();
  check(!allow.checked && !button("Read missing album credits") && button("Search"), "Relocking failed");
  await showMusic();
  const filter = get("select[aria-label='Filter by playlist']");
  check(filter.options.length === 3 && filter.options[1].text !== filter.options[2].text, "Identical playlist names");
  button("Next").click();
  await until(() => idle() && button("Previous"), "page two");
  check(get("#collection tbody").textContent.includes("100%_"), "Missing track on page two");
  button("Previous").click();
  await until(() => idle() && button("Next"), "page one");
  const query = get("input[aria-label='Search saved songs']");
  query.value = "bjÖrk 100%_";
  query.focus();
  await key("Enter");
  await until(() => idle() && get("#collection tbody")?.rows.length === 1, "a literal Unicode search");
  check(document.activeElement === query, "Search lost keyboard focus");
  filter.value = "PLone";
  filter.dispatchEvent(new Event("change"));
  await until(() => idle() && get("#collection").textContent.includes("No matching entries"), "a playlist filter");

  await confirmOnce("Refresh playlist list only", ["names and membership"]);
  await until(() => idle() && button("Read all unread playlists"), "new playlist without saved songs");
  await confirmOnce("Read all unread playlists", ["save 1 unread playlist"]);
  await until(() => idle() && !button("Read all unread playlists"), "one new playlist");
  const chosen = get("#collection .picker input[type=checkbox]");
  chosen.click();
  await confirmOnce("Refresh selected playlists", ["1 saved playlist", "Alfredo"]);
  await until(() => idle() && !button("Refresh selected playlists"), "an updated selection");
  get("input[aria-label='Playlist URL or ID']").value = "PLone";
  await confirmOnce("Add an existing playlist by URL", ["PLone", "save"]);
  await until(() => idle() && !get("input[aria-label='Playlist URL or ID']").value, "a playlist by ID");
  await post("allow-credits");
  await confirmOnce("Read missing album credits", ["totals in List Artists"]);
  await until(() => idle() && message().includes("Saved credits"), "the explicitly requested album");
  await visit("Random Songs", "Create playlist");
  const playlistName = get("#random input[type=text]");
  const suggested = playlistName.value;
  playlistName.defaultValue = playlistName.value = "Music Taste 2001-01-01";
  playlistName.dispatchEvent(new Event("focus"));
  check(playlistName.value === suggested, "An untouched name kept yesterday's date");
  playlistName.value = "Music for the overnight train";
  playlistName.dispatchEvent(new Event("input"));
  playlistName.dispatchEvent(new Event("focus"));
  check(playlistName.value === "Music for the overnight train", "Random Songs replaced a custom name");
  await post("stale");
  button("Collection").click();
  await until(() => button("Reload saved progress"), "an interrupted dashboard update");
  check(!button("Refresh entire collection"), "Stale controls were still usable");
  await visit("Reload saved progress", "Refresh entire collection");
  await post("refuse-report");
  button("Add an existing playlist by URL").click();
  await until(() => idle() && !get("#report-storage").hidden, "report storage failure");
  const expected = await inspectReport();
  let copied, blocked = true;
  Object.defineProperty(navigator.clipboard, "writeText", {value:async value => {
    if (blocked) throw Error("blocked");
    copied = value;
  }});
  button("Copy diagnostic report").click();
  const text = get("#report-text");
  await until(() => get("#diagnostic").open && text.selectionEnd === expected.length, "manual copying");
  check(text.value === expected && !text.selectionStart && get("#preview-actions").textContent.includes("Ctrl+C"),
    "Clipboard fallback did not select the report");
  await key("Escape");
  await visit("List Artists", "List artists");
  get("#artists input[type=number]").value = "1";
  const subscription = get("#artists input[type=checkbox]");
  check(!subscription.checked && !subscription.disabled, "Subscriptions must be optional and start unchecked");
  const middle = element => {
    const rect = element.getBoundingClientRect();
    return rect.top + rect.height / 2;
  };
  const inputMiddle = middle(get("#artists input[type=number]"));
  check(Math.abs(inputMiddle - middle(subscription)) < 1 &&
    Math.abs(inputMiddle - middle(subscription.parentElement)) < 1, "The subscription control is misaligned");
  button("List artists").click();
  await until(() => idle() && button("Download list"), "local artist exports");
  check(get("#artists table").textContent.includes("Test artist"), "Missing confirmed album artist");
  blocked = false;
  check(get("footer").dataset.state === "circle-check" && get("#report-actions").hidden &&
    message() === "The artist list is ready to copy or download.", "Unexpected warning for a local list");
  subscription.click();
  button("List artists").click();
  const log = get("#artists-log");
  await until(() => button("Pause scrolling") && message().includes("ZZ profile"), "the last subscription check");
  check(!idle() && log.readOnly && button("Download list"), "Artist exports lost during subscriptions");
  button("Pause scrolling").click();
  const previous = log.value;
  button("Copy list").click();
  check(copied.includes("Test artist") && copied.includes("Solo 319"), "List export during a failed subscription");
  const original = HTMLAnchorElement.prototype.click;
  let filename;
  HTMLAnchorElement.prototype.click = function() { filename = this.download; };
  button("Download list").click();
  HTMLAnchorElement.prototype.click = original;
  check(filename === "MMRPGS-artists.csv", "Missing artist download");
  button("Copy entire log").click();
  check(copied.split("\\n").length > 300 && copied.includes("Solo 319") && copied.includes("List artists"),
    "Copy did not include early and late log entries");
  const live = copied;
  await post("finish-profile");
  await until(() => idle(), "the subscription summary");
  check(get("footer").dataset.state === "circle-check" && !/warning/i.test(message()) &&
    button("View report"), "Failed profiles changed the completion status or hid diagnostics");
  check(previous === log.value && button("Show latest"), "Scrolling resumed without permission");
  button("Copy entire log").click();
  check(copied.startsWith(live) && copied.split("\\n").at(-1).includes("already subscribed"), "Final log line");
  button("Show latest").click();
  check(log.value === copied.split("\\n").slice(-300).join("\\n"), "The log did not show the last 300 lines");
  for (const [label, expected] of [["Profiles processed","322"],["Profiles remaining","0"],
    ["Profiles checked","2"],["Existing subscriptions","1"],["Failed profile checks","1"],["Artists without links","320"]])
    check(get('#artists [data-count="' + label + '"]').textContent === expected, "Wrong " + label);
  const report = await inspectReport();
  check(!/Solo [0-9]|ZZ profile|UC[A-Z]{22}|v[0-9]{10}|https?:|\\/tmp\\//.test(report), "Private details leaked from the log");
  await visit("Add Songs", "Add missing songs");
  const discard = async () => {
    const confirmDiscard = window.confirm;
    window.confirm = text => text.includes("songs already added");
    button("Discard unfinished operation").click();
    window.confirm = confirmDiscard;
    await until(() => idle() && button("Add missing songs"), "discarding the unfinished operation");
  };
  get("#import-artists").value = "Slow search";
  button("Add missing songs").click();
  await post("search-started");
  get("#latest-report").click();
  const pendingSearch = get("#report-text").value;
  check(pendingSearch.includes("Result: In progress") && pendingSearch.includes("Waiting for: search") &&
    !pendingSearch.includes("Slow search"), "The first unanswered request needs a private live report");
  get("#close-report").click();
  button("Cancel").click();
  await until(() => idle() && button("Resume Add Songs"), "canceling an unanswered request");
  await post("end-search");
  await discard();
  get("#import-artists").value = "No matches";
  button("Add missing songs").click();
  await until(() => message().startsWith("Saving the completed scan"), "the last local transaction");
  button("Cancel").click();
  await until(() => idle() && button("Add missing songs"), "finishing a transaction after Cancel");
  check(message().includes("stopped") && get("#imports").innerText.includes("Last completed artist scan"),
    "Lost a committed scan");
  check((await inspectReport()).includes("Last local operation: imports.finish"), "Lost the last local operation");
  get("#import-artists").value = "Private name";
  button("Add missing songs").click();
  await until(() => message().startsWith("Saving the lookup result"), "the helper saving a search failure");
  get("#latest-report").click();
  const liveSearch = get("#report-text").value;
  check(liveSearch.includes("Waiting for: imports.stage") && liveSearch.includes("Failed attempts: 1"),
    "The live report missed a failed reply or the pending save");
  get("#close-report").click();
  await until(() => idle() && button("Resume Add Songs"), "the final search failure");
  check(message().includes("Resume Add Songs") && !message().includes("Looking up"), "Stale search status");
  const search = await inspectReport();
  check(search.includes("Result: Stopped with warnings") && search.includes("Failed attempts: 3") &&
    search.includes("Artist and release attempts: 3") && search.includes("General search used: 1") &&
    [1,2,3].every(n => search.includes("search · attempt " + n + " · HTTP 200")) &&
    search.includes("message instead of a list of artists") && !search.includes("Private"), "Incomplete search report");
  await discard();
  get("#import-artists").value = "UC" + "Q".repeat(22);
  button("Add missing songs").click();
  await until(() => message().startsWith("Waiting for YouTube Music"), "a delayed artist lookup");
  button("Cancel").click();
  await until(() => idle() && button("Resume Add Songs"), "an interrupted Add Songs operation");
  check(get("#imports").innerText.includes("Unfinished Add Songs operation") &&
    button("Discard unfinished operation") && message().includes("Resume Add Songs"),
    "Missing Add Songs recovery instructions");
  check((await inspectReport()).includes("Result: Stopped"), "Missing final cancellation report");
  await discard();
  await visit("List Artists", "List artists");
  await post("stall");
  button("List artists").click();
  await until(() => button("Cancel"), "a stalled request to the helper");
  button("Cancel").click();
  await until(() => button("Reconnect"), "a disconnected helper");
  check(get("#process").hidden && message().includes("did not answer after Cancel"), "Stalled Cancel");
  check(button("Download list") && button("View report") && !button("List artists"),
    "Losing the helper must keep exports available and disable new jobs");
  await post("result", "success");
}
run().catch(error => post("result", String(error)));
"""

LIBRARY = "FEmusic_liked_playlists"
LAST = "UC" + "Z" * 22
KEYS = {"Space": " ", "Enter": "\ue007", "Tab": "\ue004", "Escape": "\ue00c"}


def desktop_key(pid, name):
    """Send an actual keystroke on a disposable X11 desktop to this test's dashboard."""
    key = {"Space":"space", "Enter":"Return", "Escape":"Escape", "Tab":"Tab"}[name]

    def x11(*args, check=True):
        return subprocess.run(["xdotool", *args], check=check, text=True, timeout=15,
                              stdout=subprocess.PIPE).stdout.strip()

    def find_dashboard():
        matches = x11("search", "--onlyvisible", "--all", "--pid", str(pid),
                      "--name", "MMRPGS", check=False).splitlines()
        return matches[0] if len(matches) == 1 else None

    try:
        window = wait_for(find_dashboard, 20)
    except TimeoutError as error:
        titles = x11("search", "--onlyvisible", "--pid", str(pid), "getwindowname", "%@", check=False)
        raise RuntimeError(f"No unique dashboard window for {name}. Visible Firefox windows were {titles!r}.") from error
    x11("windowraise", window, "windowfocus", "--sync", window)
    if x11("getwindowfocus") != window:
        raise RuntimeError("The test dashboard does not have keyboard focus.")
    print("Sending", name, "to the Firefox dashboard.", flush=True)
    x11("key", "--clearmodifiers", key)


class Dashboard(Music):
    def do_GET(self):
        self.send(b"""<!doctype html><title>Test Music</title>
        <script>
        document.cookie = 'SAPISID=fixture';
        window.ytcfg = {get: key => ({
          LOGGED_IN:true, DATASYNC_ID:location.hash === '#other' ? 'other-test' : 'isolated-test',
          SESSION_INDEX:0, INNERTUBE_CONTEXT:{client:{clientName:'WEB_REMIX',clientVersion:'1'}}
        })[key]};
        </script>""", "text/html")

    def do_POST(self):
        if self.path == "/result":
            return super().do_POST()
        body = self.rfile.read(int(self.headers["Content-Length"])).decode()
        if self.path == "/key":
            # Firefox supplies the focused control and the keyboard's default action.
            try:
                value = KEYS[body]
                driver = wait_for(lambda: getattr(self.server, "driver", None))
                if self.server.desktop_pid:
                    desktop_key(self.server.desktop_pid, body)
                else:
                    driver.command("WebDriver:PerformActions", actions=[{
                        "type": "key", "id": "keyboard", "actions": [
                            {"type": event, "value": value} for event in ("keyDown", "keyUp")]}])
            except (KeyError, OSError, RuntimeError, subprocess.SubprocessError) as error:
                return self.send(str(error).encode(), "text/plain")
            return self.send(b"done", "text/plain")
        if self.path == "/allow-retry":
            self.server.resume.set()
            return self.send(b"done", "text/plain")
        if self.path == "/finish-profile":
            self.server.finish_profile.set()
            return self.send(b"done", "text/plain")
        if self.path == "/allow-credits":
            self.server.allow_credits = True
            return self.send(b"done", "text/plain")
        if self.path == "/search-started":
            assert self.server.search_started.wait(30)
            return self.send(b"done", "text/plain")
        if self.path == "/end-search":
            self.server.end_search.set()
            return self.send(b"done", "text/plain")
        if self.path in ("/refuse-report", "/stall", "/stale"):
            (self.server.helper / self.path[1:]).touch()
            return self.send(b"done", "text/plain")
        request = json.loads(body)
        name = request.get("browseId") or request["query"]
        self.server.calls.append(name)
        print("Music request", name, flush=True)
        if name == "Slow search":
            self.server.search_started.set()
            assert self.server.end_search.wait(20), "Cancel did not release a pending read"
            self.close_connection = True
            return
        if name == "No matches":
            data = {"contents": {"messageRenderer": {"text": {"simpleText": "No results found."}}}}
        elif name == "Private name":
            data = {"contents": {"messageRenderer": {"text": {"simpleText": "Private text"}}}}
        elif name == LIBRARY:
            cards = [{"gridPlaylistRenderer": {"title": {"simpleText": TITLE}, "playlistId": identifier}}
                     for identifier in ("PLone", "PLtwo")]
            if self.server.calls.count(LIBRARY) > 1:
                cards.append({"gridPlaylistRenderer": {"title": {"simpleText": "Alfredo's __II__"}, "playlistId": "PLthree"}})
            data = {"contents": {"gridRenderer": {"items": cards}}}
        elif (name == "VLPLtwo" and self.server.calls.count(name) == 1) or name == "UC" + "Q" * 22:
            self.send_response(429)
            self.send_header("Retry-After", "90")
            self.end_headers()
            return
        elif name == ARTIST:
            self.send_error(403)
            return
        elif name == LAST:
            assert self.server.finish_profile.wait(timeout=45)
            data = {"header": {"subscribeButtonRenderer": {"channelId": LAST, "subscribed": True}}}
        elif name == "MPRE_compilation":
            data = {"header": {"musicResponsiveHeaderRenderer": {
                "straplineTextOne": {"runs": [{"text": "Various Artists"}]}}}}
        elif name == "MPRE_credits":
            assert self.server.allow_credits, "An unchecked refresh looked up the album."
            artist = {"text": "Test artist", "navigationEndpoint": {"browseEndpoint": {"browseId": ARTIST}}}
            data = {"header": {"musicResponsiveHeaderRenderer": {"straplineTextOne": {"runs": [artist]}}}}
        else:
            assert name in ("VLPLone", "VLPLtwo", "VLPLthree"), name
            if name == "VLPLtwo":
                assert self.server.resume.wait(timeout=45), "The dashboard did not finish its keyboard test."
            songs = ([track(f"v{i:010}", "Björk 100XY") for i in range(50)] if name != "VLPLtwo" else
                     [track("t1111111111", "Björk 100%_")])
            album = {"text": "Example album", "navigationEndpoint": {"browseEndpoint": {"browseId": "MPRE_credits"}}}
            for song in songs:
                song["musicResponsiveListItemRenderer"]["flexColumns"].append({
                    "musicResponsiveListItemFlexColumnRenderer": {"text": {"runs": [album]}}})
            if name == "VLPLtwo":
                collection = {"text": "Compilation", "navigationEndpoint": {"browseEndpoint": {"browseId": "MPRE_compilation"}}}
                for n in range(321):
                    song = track(f"u{n:010}", "Private recording")
                    columns = song["musicResponsiveListItemRenderer"]["flexColumns"]
                    singer = {"text": f"Solo {n}"} if n < 320 else {
                        "text": "ZZ profile", "navigationEndpoint": {"browseEndpoint": {"browseId": LAST}}}
                    columns[1]["musicResponsiveListItemFlexColumnRenderer"]["text"]["runs"] = [singer]
                    columns.append({"musicResponsiveListItemFlexColumnRenderer": {"text": {"runs": [collection]}}})
                    songs.append(song)
            data = {"contents": {"musicPlaylistShelfRenderer": {"playlistId": name[2:], "contents": songs}}}
        self.send(json.dumps(data).encode(), "application/json")


def main():
    # Recent Firefox releases reject WebDriver keystrokes in extension pages.
    desktop = os.environ.get("MMRPGS_DESKTOP_KEYS") == "1"
    if desktop and not (os.getenv("DISPLAY") and shutil.which("xdotool")):
        sys.exit("Use a disposable X11 desktop with DISPLAY set and xdotool installed.")
    with tempfile.TemporaryDirectory() as work, http.server.ThreadingHTTPServer(("127.0.0.1", 0), Dashboard) as server:
        home = Path(work)
        site = f"http://127.0.0.1:{server.server_port}"
        server.calls, server.result = [], None
        server.finish_profile = threading.Event()
        server.search_started, server.end_search = threading.Event(), threading.Event()
        server.resume, server.allow_credits = threading.Event(), False
        subprocess.run([sys.executable, str(ROOT / "native/install.py")], env=dict(os.environ, HOME=work), check=True)
        # Only the disposable helper simulates a failed status read, full disk and lost connection.
        server.helper = home / ".local/share/mmrpgs/host/current"
        host = server.helper / "host.py"
        line = '                    result = database.call('
        source = host.read_text()
        assert source.count(line) == 1
        host.write_text(source.replace(line, '''                    if (HERE / "stall").exists():
                        import time
                        time.sleep(20)
                    if request["op"] == "imports.finish" or (request["op"] == "imports.stage" and request["data"].get("error")):
                        import time
                        time.sleep(0.9)
                    if request["op"] == "collection.status" and (HERE / "stale").exists():
                        (HERE / "stale").unlink()
                        raise OSError("Simulated failed status read")
                    if request["op"] == "diagnostics.save" and (HERE / "refuse-report").exists():
                        raise OSError("Simulated disk failure")
''' + line))
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            archive = make_test_extension(home, site, True, SCRIPT)
            check_browser(home, site, archive, server, True, verify_requests=lambda first: None,
                          timeout=360, desktop=desktop)
            assert server.calls[:4] == [LIBRARY, "VLPLone", "VLPLtwo", "VLPLtwo"], server.calls
            assert server.calls[4:8] == [LIBRARY, "VLPLthree", "VLPLone", "VLPLone"], server.calls
            assert sorted(server.calls[8:10]) == ["MPRE_compilation", "MPRE_credits"], server.calls
            expected = [ARTIST, LAST, "Slow search", "No matches"] + ["Private name"] * 3 + ["UC" + "Q" * 22]
            assert server.calls[10:] == expected, server.calls
            assert len(list((home / "MMRPGS").glob("*/MMRPGS.sqlite"))) == 1
        finally:
            server.shutdown()
    print("Firefox checked keyboard control, account changes, saved searches, report failures and disconnected exports.")


if __name__ == "__main__":
    main()
