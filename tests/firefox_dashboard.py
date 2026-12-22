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
  const checkbox = label => [...document.querySelectorAll("#collection label")].find(node =>
    node.textContent.trim().startsWith(label)).querySelector("input");
  const allow = checkbox("Allow changes to the collection");
  check(!allow.checked && !button("Refresh entire collection") && !button("Resume refresh") &&
    button("Back up now"), "The collection did not start locked");
  allow.focus();
  await key("Space");
  check(allow.checked && idle(), "Space did not unlock the collection");
  if (!phase) {
    const option = checkbox("Read album credits");
    check(option.checked && button("Refresh entire collection"), "Changing permission started work or changed album credits");
    window.confirm = text => text.includes("leave album credits for later");
    option.focus();
    await key("Space");
    await key("Tab");
    check(!option.checked && document.activeElement === button("Refresh entire collection"), "Keyboard navigation failed");
    await key("Enter");
    const warning = get("#running-warning");
    await until(() => !warning.hidden && warning.textContent.includes("Waiting for YouTube Music"), "a shared service wait");
    check(document.activeElement === button("Pause") && !button("Add Songs") && !button("Resume refresh"),
      "Stale controls available while refreshing");
    await key("Enter");
    await until(() => message().startsWith("Paused."), "a paused wait");
    check(button("Resume") && warning.hidden, "The waiting message remained active while paused");
    await key("Escape");
    await key("Enter");
    await until(() => button("Pause") && !warning.hidden, "a resumed wait");
    await key("Tab");
    check(document.activeElement === button("Cancel"), "Cancel was not reachable");
    await key("Enter");
    await until(() => idle() && button("Resume refresh"), "the saved refresh");
    check(document.activeElement === button("Resume refresh") && message().includes("Resume refresh")
      && !message().includes("Waiting") && warning.hidden, "Wrong recovery action after cancellation");
    check((await inspectReport()).includes("HTTP 429"), "Missing service interruption");
    await switchMusicAccount("other");
    sessionStorage.setItem("testPhase", "changed");
    location.reload();
    return;
  }

  check(phase === "restored" && button("Resume refresh"), "The original account lost its saved refresh");
  window.confirm = text => text.includes("leave album credits for later");
  button("Resume refresh").focus();
  await key("Enter");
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

  allow.click();
  window.confirm = text => text.includes("totals in List Artists");
  await post("allow-credits");
  button("Read missing album credits").click();
  await until(() => idle() && message().includes("Saved credits"), "the explicitly requested album");
  await visit("Random Songs", "Create playlist");
  await post("stale");
  button("Collection").click();
  await until(() => button("Reload saved progress"), "an interrupted dashboard update");
  check(!button("Refresh entire collection"), "Stale controls were still usable");
  await visit("Reload saved progress", "Refresh entire collection");
  await post("refuse-report");
  button("Add an existing playlist by URL").click();
  await until(() => idle() && !get("#report-storage").hidden, "report storage failure");
  const expected = await inspectReport();
  Object.defineProperty(navigator.clipboard, "writeText", {value:async () => {throw Error("blocked");}});
  button("Copy diagnostic report").click();
  const text = get("#report-text");
  await until(() => get("#diagnostic").open && text.selectionEnd === expected.length, "manual copying");
  check(text.value === expected && !text.selectionStart && get("#preview-actions").textContent.includes("Ctrl+C"),
    "Clipboard fallback did not select the report");
  await key("Escape");
  await visit("List Artists", "List artists");
  get("#artists input[type=number]").value = "1";
  get("#artists input[type=checkbox]").checked = false;
  button("List artists").click();
  await until(() => idle() && button("Download list"), "local artist exports");
  check(get("#artists table").textContent.includes("Test artist"), "Missing confirmed album artist");
  await post("disconnect");
  button("List artists").click();
  await until(() => button("Reconnect"), "a disconnected helper");
  check(button("Download list") && button("View report") && !button("List artists"),
    "Losing the helper must keep exports available and disable new jobs");
  await post("result", "success");
}
run().catch(error => post("result", String(error)));
"""

LIBRARY = "FEmusic_liked_playlists"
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

    window = wait_for(find_dashboard, 20)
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
        if self.path == "/allow-credits":
            self.server.allow_credits = True
            return self.send(b"done", "text/plain")
        if self.path in ("/refuse-report", "/disconnect", "/stale"):
            (self.server.helper / self.path[1:]).touch()
            return self.send(b"done", "text/plain")
        name = json.loads(body)["browseId"]
        self.server.calls.append(name)
        print("Music request", name, flush=True)
        if name == LIBRARY:
            cards = [{"gridPlaylistRenderer": {"title": {"simpleText": TITLE}, "playlistId": identifier}}
                     for identifier in ("PLone", "PLtwo")]
            data = {"contents": {"gridRenderer": {"items": cards}}}
        elif name == "VLPLtwo" and self.server.calls.count(name) == 1:
            self.send_response(429)
            self.send_header("Retry-After", "90")
            self.end_headers()
            return
        elif name == "MPRE_credits":
            assert self.server.allow_credits, "An unchecked refresh looked up the album."
            artist = {"text": "Test artist", "navigationEndpoint": {"browseEndpoint": {"browseId": ARTIST}}}
            data = {"header": {"musicResponsiveHeaderRenderer": {"straplineTextOne": {"runs": [artist]}}}}
        else:
            assert name in ("VLPLone", "VLPLtwo"), name
            if name == "VLPLtwo":
                assert self.server.resume.wait(timeout=45), "The dashboard did not finish its keyboard test."
            songs = ([track(f"v{i:010}", "Björk 100XY") for i in range(50)] if name == "VLPLone" else
                     [track("t1111111111", "Björk 100%_")])
            album = {"text": "Example album", "navigationEndpoint": {"browseEndpoint": {"browseId": "MPRE_credits"}}}
            for song in songs:
                song["musicResponsiveListItemRenderer"]["flexColumns"].append({
                    "musicResponsiveListItemFlexColumnRenderer": {"text": {"runs": [album]}}})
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
        server.resume, server.allow_credits = threading.Event(), False
        subprocess.run([sys.executable, str(ROOT / "native/install.py")], env=dict(os.environ, HOME=work), check=True)
        # Only the disposable helper simulates a failed status read, full disk and lost connection.
        server.helper = home / ".local/share/mmrpgs/host/current"
        host = server.helper / "host.py"
        line = '                    result = database.call('
        source = host.read_text()
        assert source.count(line) == 1
        host.write_text(source.replace(line, '''                    if (HERE / "disconnect").exists():
                        return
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
            assert server.calls == [LIBRARY, "VLPLone", "VLPLtwo", "VLPLtwo", "MPRE_credits"], server.calls
            assert len(list((home / "MMRPGS").glob("*/MMRPGS.sqlite"))) == 1
        finally:
            server.shutdown()
    print("Firefox checked keyboard control, account changes, saved searches, report failures and disconnected exports.")


if __name__ == "__main__":
    main()
