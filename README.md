# My Machiavellian Random-Playlist-Generation System

Created and directed by **Alfredo Llaquet-Alsina**. Implemented by **ChatGPT**.

MMRPGS brings **Add Songs**, **Random Songs**, **List Artists**, **Delete Duplicates** and **Like Songs** together in one Firefox extension. Read your numbered YouTube Music playlists once. From then on, the five tools share a collection saved on your computer. You decide when to read any of those playlists again.

[Download MMRPGS 5.2.0 for Firefox](https://github.com/AlfredoLlaquet/My-Machiavellian-Random-Playlist-Generation-System/releases/download/v5.2.0/MMRPGS-5.2.0.zip) · [SHA-256 checksum](https://github.com/AlfredoLlaquet/My-Machiavellian-Random-Playlist-Generation-System/releases/download/v5.2.0/MMRPGS-5.2.0.zip.sha256)

[![Collection showing more than 2.3 million distinct songs across 466 numbered playlists](screenshots/MMRPGS-Collection-I.webp)](screenshots/MMRPGS-Collection-I.webp)

## Contents

- [Install the extension](#install-the-extension)
  - [Install the dependencies](#install-the-dependencies)
    - [FreeBSD](#freebsd)
    - [Linux](#linux)
    - [Check your Python installation](#check-your-python-installation)
  - [Download and extract MMRPGS](#download-and-extract-mmrpgs)
  - [Install the Python helper](#install-the-python-helper)
  - [Open MMRPGS each time you start Firefox](#open-mmrpgs-each-time-you-start-firefox)
  - [Update an existing installation](#update-an-existing-installation)
- [Read your collection once](#read-your-collection-once)
  - [When a playlist fails](#when-a-playlist-fails)
  - [Refresh only what changed](#refresh-only-what-changed)
  - [Back up and restore your collection](#back-up-and-restore-your-collection)
- [Use the five Music tools](#use-the-five-music-tools)
  - [Add Songs](#add-songs)
  - [Resume Add Songs](#resume-add-songs)
  - [Random Songs](#random-songs)
  - [List Artists](#list-artists)
  - [Delete Duplicates](#delete-duplicates)
  - [Like Songs](#like-songs)
- [Troubleshooting and updates](#troubleshooting-and-updates)
  - [Share a diagnostic report](#share-a-diagnostic-report)
- [The story behind MMRPGS](#the-story-behind-mmrpgs)
- [Standalone bookmarklets](#standalone-bookmarklets)
  - [Choose an installer](#choose-an-installer)
  - [Install or update in Firefox](#install-or-update-in-firefox)
  - [Use the numbered music collection](#use-the-numbered-music-collection)
  - [Work with regular YouTube playlists](#work-with-regular-youtube-playlists)
  - [Interrupted runs and site changes](#interrupted-runs-and-site-changes)
- [About the Author](#about-the-author)
- [Nerd Section](#nerd-section)
  - [What Firefox and the helper do](#what-firefox-and-the-helper-do)
  - [How the collection survives interruptions](#how-the-collection-survives-interruptions)
  - [How long MMRPGS waits](#how-long-mmrpgs-waits)
  - [Build and verify](#build-and-verify)
  - [What the tests covered](#what-the-tests-covered)

## Install the extension

Firefox opens the MMRPGS dashboard. A small Python program, the **helper**, saves the collection on your computer. Install the helper once per version. Load the extension each time you start Firefox.

If you already use MMRPGS, [start with the update instructions](#update-an-existing-installation).

### Install the dependencies

You need Firefox 128 or later and Python 3.11 or later with support for SQLite 3.26 or later. Python’s `sqlite3` module lets the helper work with the database. You don’t need a database server or a separate SQLite command-line program.

#### FreeBSD

On FreeBSD 15.1, open a terminal as root and install any missing packages.

```sh
pkg install firefox python311 py311-sqlite3
```

Return to your ordinary desktop login before [installing the helper](#install-the-python-helper). Use `python3.11` in the commands below.

#### Linux

If Firefox and Python are already installed, [check your Python installation](#check-your-python-installation) first. To install missing packages, open a terminal. These are the commands you’d typically use on each distribution. The last column gives the Python command to use throughout the rest of the instructions.

**Arch Linux and Manjaro.** The command in the table also updates the system. Review the proposed changes before confirming.

| Distribution | Install the packages | Python command |
| --- | --- | --- |
| Debian 12 or 13 | `sudo apt update && sudo apt install firefox-esr python3` | `python3` |
| Ubuntu 24.04 LTS or later | `sudo apt update && sudo apt install python3` and use the Firefox instructions below | `python3` |
| Linux Mint 22 | `sudo apt update && sudo apt install firefox python3` | `python3` |
| Fedora Workstation | `sudo dnf install firefox python3` | `python3` |
| Arch Linux and Manjaro | `sudo pacman -Syu --needed firefox python` | `python3` |
| openSUSE Leap 16 | `sudo zypper install MozillaFirefox python313` | `python3.13` |
| openSUSE Tumbleweed | `sudo zypper install MozillaFirefox python3` | `python3` |
| Red Hat Enterprise Linux, Rocky Linux and AlmaLinux 9.2 or later in the 9 series | `sudo dnf install firefox python3.11` | `python3.11` |
| Red Hat Enterprise Linux, Rocky Linux and AlmaLinux 10 | `sudo dnf install firefox python3` | `python3` |

**Ubuntu and other systems with Firefox in a Snap or Flatpak.** Firefox needs permission to start a program installed in your home directory. If you need Firefox or your current copy cannot reach the helper, follow [Mozilla’s instructions for installing Firefox on Linux](https://support.mozilla.org/en-US/kb/manually-install-firefox-linux). On Ubuntu, follow the section on the Firefox DEB package. Ubuntu’s own `firefox` package can install the Snap instead.

#### Check your Python installation

In a terminal, run the following command. Replace `python3.11` with the Python command for your distribution, here and in the remaining steps.

```sh
python3.11 -c "import sys, sqlite3; print(sys.version.split()[0], sqlite3.sqlite_version)"
```

The first number is the Python version and the second is the SQLite version. For example, `3.11.18 3.54.1` meets both requirements. If Python reports that it cannot import `sqlite3`, check that you installed the full Python package for the interpreter you’re using. On FreeBSD, the SQLite module must match the Python version.

### Download and extract MMRPGS

Download [MMRPGS-5.2.0.zip](https://github.com/AlfredoLlaquet/My-Machiavellian-Random-Playlist-Generation-System/releases/download/v5.2.0/MMRPGS-5.2.0.zip) and extract the entire archive. Keep the extracted `MMRPGS-5.2.0` folder somewhere convenient. Firefox will use that folder every time you load the extension.

### Install the Python helper

Use the same desktop login you use for Firefox. Open a terminal in the extracted `MMRPGS-5.2.0` folder. You should see `START-HERE.txt` and the folders `extension` and `native`. Run the following command **without root privileges**. On Linux, use the Python command from [the table above](#linux).

```sh
python3.11 native/install.py
```

The installer prints the locations of the helper and your collection. You can close the terminal. The default collection folder is `MMRPGS` in your home directory. If you’re updating, the command above keeps your existing folder.

For a **first installation** in a different location, replace the example folder below with yours and run this command instead. Choose a local disk with room for the database and any backups. Each backup takes roughly another database’s worth of space.

```sh
python3.11 native/install.py --directory "$HOME/Music/Collection"
```

### Open MMRPGS each time you start Firefox

1. Enter `about:debugging#/runtime/this-firefox` in Firefox’s address bar. If an earlier MMRPGS version still appears under **Temporary Extensions**, click **Remove** beside that version.
2. Choose **Load Temporary Add-on** and select `extension/manifest.json` inside `MMRPGS-5.2.0`.
3. Open [YouTube Music](https://music.youtube.com/), sign in to the account you want to use and wait for the page to finish loading.
4. Click the **MMRPGS** record icon in Firefox’s Extensions menu or on the toolbar. Firefox opens the dashboard in another tab and starts the helper automatically.

Leave both tabs open and the computer awake while MMRPGS works. **Show YouTube Music** takes you back to the original tab. Press **Esc** to close an idle dashboard. To switch accounts, close the dashboard, switch in Music and open MMRPGS from that account’s tab. Each account has its own collection.

Firefox removes temporary extensions on exit. Repeat the four steps above after restarting Firefox. Your collection and unfinished work stay on disk.

### Update an existing installation

Close the dashboard before updating. For versions 3.0.0 and 3.0.1, allow space for an extra copy of your database. The helper makes a safety copy before converting it. Versions 3.0.2 through 5.1.0 already use the current database format.

1. [Download and extract the new version](#download-and-extract-mmrpgs) into its own folder.
2. [Install the matching helper](#install-the-python-helper) without `--directory` to keep your current collection folder.
3. [Load the new extension in Firefox](#open-mmrpgs-each-time-you-start-firefox) and open the dashboard under the same YouTube Music account.

**Upgrading with an unfinished listening playlist?** Open **Random Songs**. MMRPGS keeps your original selection, including any songs Music already received. You can finish a saved playlist without reading the collection again.

**Continuing a stopped Add Songs request?** Open **Add Songs** under the same Music account. Choose **Resume artist scan**. If you stopped 5.0.0 during the initial lookups, MMRPGS starts with the artists it already identified. It may reopen an artist’s page to read the releases. It can also resume a 3.0.3 scan and compare the songs already found with your saved collection. You don’t need to reenter the list. If the scan already finished and only additions remain, choose **Resume additions**.

Keep using your saved collection. If **Collection** shows **Choose before resuming**, the previous version left a refresh unfinished without recording your album preference. Check **Allow changes to the collection**. Choose **Read album credits for List Artists** or **Leave album credits for later**, then **Resume refresh**. MMRPGS remembers either choice.

## Read your collection once

MMRPGS reads the numbered playlists visible in your account’s YouTube Music library. It saves song information on your computer. The audio stays on YouTube Music.

Use names such as `Alfredo's__I__`, `Alfredo's __II__` and `_ Alfredo's __III__`. The name can begin with spaces or underscores. Use a straight apostrophe in `Alfredo's`, optional spaces after it and an uppercase Roman numeral between two pairs of underscores. The last two underscores end the name. The numeral determines playlist order. Use the standard forms from `I` to `MMMCMXCIX` (1 to 3,999). If two playlists have the same name, MMRPGS distinguishes them by their YouTube Music identifiers (IDs).

1. Open **Collection** and check **Allow changes to the collection**. Leave **Read album credits for List Artists** checked to include the credits. Reading them can take hours. Clear the checkbox to postpone that work.
2. Choose **Refresh entire collection** and confirm the album choice shown in the message. MMRPGS finds your numbered playlists and saves each one as soon as the last page arrives. If you have no numbered playlists yet, confirm the empty collection only if you expected one. **Add Songs** can create `Alfredo's __I__` for you.
3. After the run, check the totals. **Playlist entries** counts copies. **Distinct songs** counts each saved video ID once. **Eligible for random selection** counts a song once if a copy is available, the song has an identifiable artist and no copy is disliked. Random Songs applies your artist limit, checks current ratings and performs any playback checks you requested when it builds the playlist.

**Collection starts locked.** Checking **Allow changes to the collection** starts no work. Each refresh, including **Resume refresh**, asks for confirmation. The same applies to reading unread playlists, adding a playlist by address, reading missing album credits and restoring a backup. Check the names and counts before you confirm. When a refresh discovers that playlists have disappeared, you can review that new information before removing their saved copies.

Clear the checkbox to lock the collection again. Reloading, reopening or reconnecting also locks it. You can always browse saved songs, manage separate backup copies and end an unfinished refresh while the collection is locked. The checkbox affects only the Collection tab.

### When a playlist fails

**While the dashboard shows progress or an automatic wait, let it work.** A warning below the current activity can describe an earlier failure. MMRPGS keeps reading other playlists and retries temporary failures. If you requested album credits, it starts them after the first pass, even with playlists outstanding. It picks up new albums as those playlists come in.

For example, suppose Music supplies 319 of 322 playlists on the first pass. Two more succeed on retry. The result is **321 saved, including two recoveries**. Only one playlist still needs attention. MMRPGS keeps the last complete copy of that playlist if you had one. Otherwise, its songs are missing from your totals.

| What you see | What to do |
| --- | --- |
| The run is active and you want a break | **Pause** lets current requests finish. **Resume** continues the same run. **Cancel** stops it and keeps saved results. An edit already sent to Music may still take effect. |
| The run stopped with playlists outstanding | In the open dashboard, expand **Which playlists are unfinished?** in **Collection**. Choose **Resume refresh** to retry them and continue any requested credits. Completed playlists stay saved. |
| Only credits remain, or you want to read credits before retrying playlists | Choose **Read missing album credits**. MMRPGS uses the songs already saved and reads no playlists. Missing credits can reduce the counts in List Artists. |
| A playlist stays inaccessible | Check the account and playlist in Music. If access returns, choose **Resume refresh**. To give up the remaining work, choose **End refresh**. That clears the instructions and keeps saved playlists and credits. |
| The next page of the library list was missing | Let the run finish. MMRPGS keeps previously saved playlists and reads the numbered ones it found. Once the refresh has finished or you have ended it, choose **Refresh playlist list only**, then **Read all unread playlists** to fill any gaps. |
| The run stopped before saving a list | Repeat the original refresh. There is no saved list to resume yet. |

If Music makes an album unavailable or supplies no artist, MMRPGS counts the lookup as skipped and keeps any earlier credit. **Read missing album credits** retries unfinished work. To check skipped albums again, include credits in a later full refresh.

A connection problem can affect the whole run. MMRPGS waits and tries again automatically for a limited time. If the run stops, [check the connection](#troubleshooting-and-updates) and use the recovery control in the affected tool. A missing reply to an edit needs a separate check. Music may already have made the change.

### Refresh only what changed

MMRPGS records its own changes. Opening the dashboard or using a tool never starts a collection scan. [Random Songs](#random-songs) checks ratings for the songs it plans to add. If you’ve removed a dislike, that song may still be excluded from the draw until you refresh the playlists that contain it. To bring in changes made elsewhere, open **Collection**, check **Allow changes to the collection** and choose the smallest applicable refresh.

| What changed | What to choose |
| --- | --- |
| Songs or ratings in known playlists | Check the affected playlists and choose **Refresh selected playlists**. Filtering by name keeps your selections. |
| One new numbered playlist | Paste its address or ID and choose **Add an existing playlist by URL**. You can also read one playlist this way during an unfinished refresh. |
| Several playlists were created, renamed or removed | Choose **Refresh playlist list only**. Review any proposed removals. **Read all unread playlists** fills in newly discovered playlists. |
| You want to reread every numbered playlist | Choose **Refresh entire collection** and confirm. |

MMRPGS replaces a playlist’s saved entries only after reading the whole playlist. If Music counts hidden tracks without showing them, the extension reserves those spaces. It cannot infer the missing titles or video IDs. The date beside **Last full playlist read** changes only after MMRPGS reads a complete library list and every numbered playlist on it. Album credits can still be outstanding.

Under **Browse saved songs**, enter a song, artist, album or video ID and choose **Search**. Choose a playlist to narrow the results. **Previous** and **Next** move through up to 50 entries at a time without contacting Music.

### Back up and restore your collection

In **Collection**, **Database and backups** shows the exact database path. Backups are optional. **Back up now** saves a dated copy in the account’s `backups` folder, including artist choices and unfinished work. For protection against disk failure, copy a completed backup to a separate disk.

[![Database and backup controls above the saved songs matching a search for Queen](screenshots/MMRPGS-Collection-II.webp)](screenshots/MMRPGS-Collection-II.webp)

The list shows each backup’s date and time in your time zone, its size and its filename. New copies also say whether you chose **Back up now** or the helper made a safety copy before upgrading or restoring the database. Older copies have no record of the reason.

To remove one copy, select the backup, choose **Delete backup**, check the filename and confirm. Deletion is permanent. Your working collection, other backups and playlists on YouTube Music stay in place.

**Restoring replaces your local collection, choices and unfinished work. It cannot undo edits on YouTube Music.** Settle any unconfirmed edits first. Allow space for a safety copy of the current database and a working copy of the backup. Check **Allow changes to the collection**, select the dated backup and choose **Restore backup**. Confirm the filename, date, time and size. The dashboard reopens with changes locked.

MMRPGS keeps your latest diagnostic report. It also checks for playlists added or changed since the backup. Review the restored jobs before resuming them. If a refresh is outstanding, resume or end it to see the playlist list. Select the playlists marked **Check after restore** and choose **Refresh selected playlists**. Hidden entries or missing IDs can prevent MMRPGS from confirming a previous edit.

## Use the five Music tools

**Add Songs**, **Random Songs**, artist subscriptions, automatic duplicate removal and **Like Songs** each have a progress panel. The current activity appears separately from warnings. Totals include saved work when you resume. **Elapsed time** includes pauses. **Time running** and the rates per minute cover only the active part of the current run.

**Pause** lets outstanding requests finish. **Resume** continues the same run. **Cancel** interrupts a wait and keeps saved results. Music may still accept an edit already sent. Use the recovery control shown for that operation to check the outcome before sending more changes.

The operation log follows the latest entry. Scroll up or choose **Pause scrolling** to read earlier lines while work continues. **Show latest** resumes scrolling. The panel shows up to 300 recent lines. **Copy entire log** copies every line from this run, even while the tool is working. This private log can include artist names, release titles and playlist details. For troubleshooting, use the [diagnostic report](#share-a-diagnostic-report) to leave those details out. Closing the dashboard clears the log. Saved progress stays on disk.

### Add Songs

Enter artist names, YouTube channel IDs or both. Separate entries with commas or line breaks. Put names that contain commas in double quotes.

```text
Count Basie, UCPzoHRR53Gi5pT8kHU9FptQ, "Earth, Wind & Fire"
```

For an artist address containing `/channel/`, copy the ID after `/channel/`. An unquoted channel ID starts with `UC` and has 22 more characters. Copy it exactly, including capitalization. Quote an artist name that looks like a channel ID to search for the name literally.

**Add Songs can create private playlists and add songs to your account.** Choose **Add missing songs** to begin. When several artists share a name, choose **Include**, **Exclude** or **Decide later** for each profile, then **Save choices and continue**. MMRPGS remembers your decisions. A direct channel ID selects that artist for the current request without changing your earlier decisions about namesakes.

Between scans, open **Saved artist choices** to review selections and exclusions. **Forget choices for this name** clears only that name after you confirm. **Forget all choices** clears every saved decision. Songs already added stay in Music.

As soon as Add Songs identifies a selected artist, it starts reading that artist’s releases. It compares each song’s video ID with your saved collection. If a missing song’s credit links to the artist, Add Songs can add the song before looking up the next artist. A failed lookup or a name awaiting your decision leaves the other artists free to proceed.

Some credits give only a name. Add Songs saves those credits until it finishes looking up the artists. For example, if two different artists share the same name, the name alone cannot tell Add Songs which one recorded the song. Even an artist you exclude can make a name ambiguous. When artists share an album, Add Songs can find songs for the next artist on the saved copy.

[![Add Songs showing 79,500 songs added so far and the log of confirmed additions](screenshots/MMRPGS-AddSongs.webp)](screenshots/MMRPGS-AddSongs.webp)

The progress panel explains how far the request has gone.

- **Names and IDs checked** shows how many entries Add Songs has looked up. Several entries can identify one artist. A single name can also identify several people.
- **Artists processed** counts artists whose catalogs Add Songs has finished checking. **Known artists left** and **Known releases left** can grow as Add Songs identifies more artists and releases. Several artists can share a release. Add Songs reads each distinct release once unless that read needs a retry.
- **Name-only credits to check** counts the credits waiting for the last artist lookup. Several credits can refer to the same song.
- **Distinct songs found** includes songs already in your collection. **Songs added** counts confirmed additions. **Waiting to add** counts the songs still in the queue.
- **Elapsed time** starts when you begin or resume. **Time running** excludes pauses. Speeds use the work completed during that running time. Totals and the average number of distinct songs per release include earlier sessions.
- The panel shows the proportion of incomplete catalogs, missing links, skipped releases and unreadable tracks separately. A release that fails three times contributes one skipped release.

If a known playlist has never been read or needs checking after a restore, Add Songs can still save the releases. It waits to add songs until it can check those playlists for copies. If discovery missed a playlist or Music hid a track, Add Songs cannot check for copies there.

Each destination must have at least 500 free places when Add Songs selects it. Add Songs fills that playlist up to 5,000 entries before moving on. When necessary, Add Songs creates the next numbered private playlist and saves its ID immediately. Each request sends up to 50 songs.

### Resume Add Songs

**Pause** and **Resume** control the current run. **Cancel** stops it and keeps confirmed additions and unfinished work. After restarting Firefox, open the dashboard under the same account and return to Add Songs.

**Last completed artist scan** means that reading has finished. The panel shows how many songs still need adding. Open **Songs found in this scan** to see the individual results. If you start a new request while an older one has songs waiting, the new results replace that list only after reading finishes and any unconfirmed edit is settled. **Discard unfinished scan** removes the unfinished request and its queue. Songs already added to Music stay there.

| Where work stopped | How to continue |
| --- | --- |
| You stopped while Add Songs was reading releases | **Resume artist scan** reuses the saved releases, finishes outstanding reads and continues adding missing songs. |
| A link, track or release was unreadable | Add Songs records the omission and continues on its own. |
| Reading finished while an earlier edit still needed checking | Check that edit. Choose **Resume artist scan** to use the new results without reading the artists again. |
| The playlist was created but the next edit failed | Choose **Resume additions**. The tool already has the destination ID. |
| Music might have accepted some songs | Choose **Check this playlist**. Only the affected destination is read. Review the remaining count, then choose **Resume artist scan** or **Resume additions**, whichever appears. |
| Creation may have succeeded but Music never returned an ID | Look for the expected numbered playlist in your Music library. Open it, paste its address into Add Songs and choose **Read and use this playlist**. Choose **No playlist was created** only after establishing that Music never created it. |
| You created a numbered playlist yourself | Open **Use a playlist you created manually**, paste the address of an editable playlist with at least 500 free places and choose **Read and use this playlist**. Then resume the additions. |

### Random Songs

Choose **Create playlist** with the defaults to make a private playlist of **2,000 distinct songs, with at most three by any one artist**. A guest appearance counts. If the same artist appears on songs 1, 847 and 1,999, that artist cannot appear on song 2,000. A repeated credit on one song counts once.

[![Random Songs set to create a private playlist of 2,000 songs with up to three per artist](screenshots/MMRPGS-RandomSongs.webp)](screenshots/MMRPGS-RandomSongs.webp)

Random Songs suggests `Music Taste YYYY-MM-DD` using the local date on your computer. On December 22, 2026, the suggested name is `Music Taste 2026-12-22`. You can type another name outside the numbered collection. If you leave the dashboard open overnight, the suggestion updates before you create the playlist. A name you entered or saved with an unfinished playlist stays the same.

You can change **Songs** (1 to 5,000) and **Maximum per artist (%)** (0.01 to 100). The number beside the percentage updates as you type. At 2,000 songs, 0.15% allows three per artist and 0.10% allows two. The maximum applies to the whole playlist, including songs kept for later groups and replacements after a restart.

Random Songs draws from your saved collection. Each video ID can appear only once. Unread playlists contribute no songs. For playlists awaiting another read, Random Songs uses the last saved copy. If the initial draw falls short, the tool tells you how many songs it found and creates no playlist. For example, 666 solo artists with four songs each can fill only 1,998 places at three per artist. You can request fewer songs, change the percentage or add more artists to the collection.

**Songs selected** counts the current choices. **Songs confirmed** counts songs Music has acknowledged or MMRPGS has verified in the destination. **Songs awaiting a check** covers an outstanding group. **Songs still to add** counts the remaining choices. When the run finishes, open the playlist from the result beside the verified count and the highest number of songs by one artist.

**Your current ratings count.** Suppose you disliked a song this morning and the database still says you like it. Just before adding each group of up to 50 songs, Random Songs asks YouTube Music for your ratings. When Music reports a dislike, Random Songs skips that song and looks for a replacement. A clear rating updates every saved copy of the same video on your computer. Random Songs never changes your ratings on Music.

**A missing rating won’t hold up the playlist.** Random Songs keeps a song if its rating is missing or unclear. If a rating request fails, Random Songs skips further rating checks for the rest of that run and keeps going. A disliked song can still get through. If Random Songs can’t replace every dislike, it finishes with fewer songs and tells you how many it added. If no song remains, it creates no playlist.

**Check playback on YouTube Music before creating the playlist** is a separate option. Leave it off to use saved availability. When it’s on, Random Songs looks for replacements for unavailable songs and for songs whose playback it couldn’t verify. If too few songs pass the initial playback checks, it stops before creating a playlist.

The tool saves your selection in order before asking Music to create the playlist. Music sometimes returns the playlist ID before it shows the songs. Random Songs waits and checks the same playlist again automatically. You can leave the dashboard open and let it continue.

If the run stops, use the option shown under **Unfinished playlist**.

- **Create saved playlist** starts with the saved selection and checks ratings again when the original request failed to go through.
- If the creation reply was lost, look for the playlist in Music. Paste its address and choose **Check this listening playlist**. MMRPGS checks that you own the playlist and that its name and song order match the saved selection. The check adds nothing. If you establish that Music never created the playlist, discard the selection before making a new draw.
- **Finish saved playlist** first checks which songs Music already added. It leaves them in place and checks ratings only for the songs it still needs to add. If the order in Music has changed, MMRPGS stops and keeps your selection.
- **Discard saved selection** erases the information MMRPGS needs to finish the playlist. Any playlist already created stays in Music.

### List Artists

Set the minimum number of distinct songs per artist and choose **List artists**. The default is 15. MMRPGS makes the list entirely on your computer unless you check **Subscribe to qualifying artists on YouTube Music** first. The checkbox starts unchecked.

**Copy list** and **Download list** let you keep the results even if subscription checks fail. Firefox saves the download as `MMRPGS-artists.csv`.

[![List Artists showing 2,534 qualifying artists, their song counts and the copy and download buttons](screenshots/MMRPGS-ListArtists.webp)](screenshots/MMRPGS-ListArtists.webp)

The album artist receives credit. On Various Artists releases, the first artist credited on each song receives credit instead. The totals exclude entries hidden by Music and songs MMRPGS cannot assign to one artist. You can see those counts even when the list finishes successfully. If a playlist is unread or an album credit still needs checking, MMRPGS warns you that the list may be incomplete.

The progress panel distinguishes profiles processed from profiles actually checked on Music. Artists without links, confirmed subscriptions and pending requests need no new lookup. With subscriptions enabled, MMRPGS checks qualifying profiles, reuses confirmed subscriptions and continues past inaccessible artists. **Check pending subscriptions** reads just the affected profiles, even if you changed the minimum. The check sends no subscription requests. If a profile shows no subscription, run **List artists** again with subscriptions enabled to try again. Raising the minimum leaves existing subscriptions in place.

### Delete Duplicates

Choose **Find duplicates** to compare saved video IDs. Different uploads of the same performance have different IDs. **Keeping a copy removes the other identifiable, editable copies from YouTube Music immediately.** Choose **Keep this copy** or **Skip this song**. **Keep first copies automatically** uses playlist number and then position within each playlist. **Finish this song** continues a choice you already made.

The automatic run counts each repeated song as one group. Keeping one of four editable copies can remove three entries. A previous choice still decides which copy survives when you switch to automatic removal or reopen Firefox. MMRPGS needs a unique identifier for each entry it removes. If Music left one out, refresh the affected playlist. An unconfirmed removal puts that song on hold while other songs can proceed. Use **Previous check** and **Next check** to move between outstanding checks.

**Read and check this playlist** reads just the affected playlist. **Check saved result** uses a fresh copy you already requested. Neither repeats the removal. If the result remains unclear or the playlist is gone, **Leave this song alone** records the uncertainty. Save the private session record with **Download memo** before **Restart search** clears it. Look for `MMRPGS-duplicate-removals.txt` in Firefox downloads.

### Like Songs

**Start liking songs** sends Likes to YouTube Music at least 1.2 seconds apart. The tool visits saved playlists in random order, skipping unavailable songs, existing ratings and unknown ratings. After a successful request, MMRPGS marks every saved copy as liked without rereading the playlist. The panel counts entries passed over without a request separately from Likes Music rejected. A rejection leaves the song for a future run.

**Resume liking songs** continues a stopped run in the saved order. **Start over** replaces that order and keeps existing Likes. Unconfirmed Likes stay on hold in either case.

Under **Likes to check**, open the song in Music and inspect its rating. If you see a Like, choose **Mark as liked here**. If the song is unrated, choose **Allow a later Like** to include it in a new run. Neither choice changes Music. If you see a dislike or cannot tell, leave the song on hold. **Next song to check** shows another unconfirmed Like.

## Troubleshooting and updates

- **An operation stopped.** Read the result at the bottom of the dashboard, then use the recovery control in that tool. For a stopped refresh, [check what remains in Collection](#when-a-playlist-fails). You can leave the dashboard open.
- **The dashboard could not show the latest saved result.** Choose **Reload saved progress**. This reloads the local controls without repeating an edit.
- **Firefox cannot reach the helper.** Close other dashboards for the same account. Verify that you installed the matching helper under the desktop login that runs Firefox. If needed, [reinstall the matching helper](#install-the-python-helper). On Linux, check [how Firefox was installed](#linux). Choose **Reconnect**.
- **The Music tab closed, reloaded or switched accounts.** Close the dashboard and reopen it from the correct, signed-in Music tab.
- **The collection appears empty.** Verify the Music account and the folder printed by the installer before refreshing. Choosing a different folder changes where the helper looks. It does not move your data.
- **The versions differ.** [Update the helper and extension together](#update-an-existing-installation). Keep your existing database and backups.
- **Removing the helper.** Close the dashboard. In the extracted folder, run `python3.11 native/install.py --uninstall`. The collection and backups stay on disk.

### Share a diagnostic report

After a warning or error, even if the operation recovered, choose **View report**. Use **Copy diagnostic report** to paste the report into a conversation or **Save diagnostic report as a text file** to attach the downloaded text. If Firefox blocks copying, press **Ctrl+C** on the selected text. MMRPGS sends nothing automatically.

**Latest diagnostic report** in the sidebar opens the last report saved for this account, even after a Firefox restart. A clean run leaves that report in place. If the helper cannot save a report, copy or download it before closing the dashboard.

The report includes program versions, the operation, progress, attempts, waits, warnings, the last failure and up to six recent request summaries. For example, the report distinguishes a library with no playlists from a reply that left the list out. The report omits names, titles, IDs, addresses, local paths, cookies, credentials, raw replies and arbitrary error text. The duplicate memo and artist list can contain private information.

## The story behind MMRPGS

Alfredo Llaquet-Alsina used to rotate through 20 numbered YouTube Music playlists, shuffling a different one each day while he wrote. That was the starting point for *My Machiavellian Random-Playlist-Generation System* (MMRPGS). Its two original Firefox bookmarklets worked together. **Add Songs** imports missing tracks by the artists he chooses. **Random Songs** draws a new listening playlist from the whole collection.

By Crumb 3206, Alfredo had collected more than a million distinct tracks across 223 playlists. In Crumb 3589 he recorded **1,372,422 distinct tracks across 278 playlists**. At 120 tracks a day, he calculated that hearing them all once would take about 31 years and four months. Over 30 days he listened to one 2,000-song draw in order while he wrote. It had at most four tracks per artist, and most of the songs were new to him.

Alfredo collects recordings by artists he has loved for years, explores his favorite genres in depth, and asks ChatGPT to recommend artists in genres he knows less well. His favorites include big band jazz, technical death metal, bluegrass, and ambient black metal. One playlist went straight from “The Girl from Ipanema,” performed by Stan Getz, João Gilberto, and Astrud Gilberto, to Ulcerate’s “Smash the Deceitful.” He heard Elder and 50 Cent for the first time this way, and rediscovered Youssou N’Dour decades after seeing him in Barcelona. He calls the result “a sort of musical crumbs for my private delight.”

**The system and the collection in the Crumb Reader**

- [Crumb 2318: Complexity](https://www.thecrumbs.org/Reader/?crumb=2318)
- [Crumb 2320: AI-Induced Happiness](https://www.thecrumbs.org/Reader/?crumb=2320)
- [Crumb 2324: A Cole Deluge](https://www.thecrumbs.org/Reader/?crumb=2324)
- [Crumb 2326: The Power of FreeBSD Virtual Memory](https://www.thecrumbs.org/Reader/?crumb=2326)
- [Crumb 2336: Sinatraddon](https://www.thecrumbs.org/Reader/?crumb=2336)
- [Crumb 2405: Hurricane Ella](https://www.thecrumbs.org/Reader/?crumb=2405)
- [Crumb 2966: Biobit #2](https://www.thecrumbs.org/Reader/?crumb=2966)
- [Crumb 3033: Musicalité #1](https://www.thecrumbs.org/Reader/?crumb=3033)
- [Crumb 3035: Interpressault #3, Confession #37](https://www.thecrumbs.org/Reader/?crumb=3035)
- [Crumb 3048: Interjection #4](https://www.thecrumbs.org/Reader/?crumb=3048)
- [Crumb 3206: Some Figures About My Machiavellian Random-Playlist-Generation System](https://www.thecrumbs.org/Reader/?crumb=3206)
- [Crumb 3240: Onslaught #84](https://www.thecrumbs.org/Reader/?crumb=3240)
- [Crumb 3247: Musicalité #3](https://www.thecrumbs.org/Reader/?crumb=3247)
- [Crumb 3430: Christmas Music](https://www.thecrumbs.org/Reader/?crumb=3430)
- [Crumb 3546: Biobit #14](https://www.thecrumbs.org/Reader/?crumb=3546)
- [Crumb 3558: Sharing with the Void](https://www.thecrumbs.org/Reader/?crumb=3558)
- [Crumb 3581: Haiku #217](https://www.thecrumbs.org/Reader/?crumb=3581)
- [Crumb 3582: Confession #49](https://www.thecrumbs.org/Reader/?crumb=3582)
- [Crumb 3583: Machiavellianism](https://www.thecrumbs.org/Reader/?crumb=3583)
- [Crumb 3589: 1,372,422](https://www.thecrumbs.org/Reader/?crumb=3589)
- [Crumb 3590: A Disappointing Figure](https://www.thecrumbs.org/Reader/?crumb=3590)
- [Crumb 3618: I’m a Very Fortunate Fellow](https://www.thecrumbs.org/Reader/?crumb=3618)
- [Crumb 3621: Musicalité #7](https://www.thecrumbs.org/Reader/?crumb=3621)
- [Crumb 3622: Musicalité #8](https://www.thecrumbs.org/Reader/?crumb=3622)
- [Crumb 3631: The Real Magnitude of MMRPGS](https://www.thecrumbs.org/Reader/?crumb=3631)
- [Crumb 3637: Musicalité #9](https://www.thecrumbs.org/Reader/?crumb=3637)

## Standalone bookmarklets

These seven older tools still run independently in Firefox. **Only the extension uses the saved collection.** If you use a Music bookmarklet to edit a numbered playlist, refresh that playlist in the extension. The two regular YouTube bookmarklets remain separate tools. The instructions in this section apply only to bookmarklets.

### Choose an installer

| Site | Tool and bookmark name | Version | What it does | Installer |
| --- | --- | --- | --- | --- |
| YouTube Music | **Add Songs** `+` | 2.2.0 | Finds artists by name or YouTube channel ID and adds their missing tracks to the collection. | [YouTube-Music-Alfredo-Import.html](installers/YouTube-Music-Alfredo-Import.html) |
| YouTube Music | **Random Songs** `⤨` | 2.1.1 | Builds a new private listening playlist from distinct eligible songs across the collection. | [YouTube-Music-Alfredo-Collection.html](installers/YouTube-Music-Alfredo-Collection.html) |
| YouTube Music | **List Artists** `≡` | 2.2.0 | Lists artists and distinct track counts, then subscribes you to the artists who meet the threshold. | [YouTube-Music-Alfredo-Artists.html](installers/YouTube-Music-Alfredo-Artists.html) |
| YouTube Music | **Delete Duplicates** `⌫` | 1.0.3 | Finds repeated video IDs and removes the extra playlist entries you select, or keeps the first automatically. | [YouTube-Music-Alfredo-Delete-Duplicates.html](installers/YouTube-Music-Alfredo-Delete-Duplicates.html) |
| YouTube Music | **Like Songs** `♥` | 2.0.0 | Works through the collection's playlists in random order, liking eligible unrated tracks. | [YouTube-Music-Alfredo-Like-Songs.html](installers/YouTube-Music-Alfredo-Like-Songs.html) |
| YouTube | **Random Sample** `⤨` | 1.0.1 | Takes a random sample from one video playlist and saves it as a new private playlist. | [YouTube-Random-Sample.html](installers/YouTube-Random-Sample.html) |
| YouTube | **Copy Videos** `+` | 1.3.0 | Appends videos from the open playlist to a destination you choose and the bookmarklet remembers. | [YouTube-Playlist-Copier.html](installers/YouTube-Playlist-Copier.html) |

The two `+` bookmarks and the two `⤨` bookmarks are deliberately named alike. Keep a **YouTube Music** folder and a **YouTube** folder on the Bookmarks Toolbar to tell them apart.

### Install or update in Firefox

1. Open the installer link in the table, download the raw HTML file from GitHub, and open the downloaded file in Firefox. Each installer contains the bookmarklet itself. You only need that one file.
2. Show Firefox's Bookmarks Toolbar if it is hidden. Drag the installer's bookmark link onto the toolbar or into the appropriate toolbar folder.
3. Open the correct site in a tab and select the account that should own the changes. Music tools run at `https://music.youtube.com`. Video tools run at `https://www.youtube.com`. Click the saved bookmark.

Two other installation methods are available on each installer page. For **HTML import**, click **Download bookmark file**, then use **Import and Backup → Import Bookmarks from HTML** in Firefox's bookmarks manager. For **manual installation**, click **Copy bookmark URL**, create a bookmark with the name in the table, and paste the full URL, including `javascript:`, into its URL field. **Download JavaScript** saves the readable source for inspection.

To update a tool, finish or pause its current work, close its panel, and replace the saved bookmark with the one from the newer installer. An old bookmark keeps running the code it contains. Renaming it changes only its toolbar label.

### Use the numbered music collection

The five Music tools recognize playlists visible in your selected account's Music library with names such as `Alfredo's__I__`, `Alfredo's __II__`, and `_ Alfredo's __III__`. The name can begin with spaces or underscores. Use a straight apostrophe in `Alfredo's`, optional spaces after it, and an uppercase Roman numeral between two pairs of underscores. The final two underscores end the name. The tools use the numeral wherever playlist order matters. Playlists with the same name count separately when YouTube Music gives them different IDs.

Any account can use this naming convention. For a new collection, start with **Add Songs**. When it has tracks to add and finds no matching playlist, it creates the private playlist `Alfredo's __I__` for you.

**Bring in music.** Open Add Songs and enter artist names, YouTube channel IDs, or both. Separate entries with commas or line breaks, then click **Add missing songs**.

```text
Count Basie, UCPzoHRR53Gi5pT8kHU9FptQ, "Earth, Wind & Fire"
```

Use double quotes around a name that contains a comma. To include a quotation mark inside a quoted name, double it. For a channel ID, copy the part after `/channel/` in an artist's URL. Paste the ID without quotes and keep its capitalization. Add Songs recognizes uppercase `UC` followed by exactly 22 letters (A–Z or a–z), digits, underscores, or hyphens. If an artist's literal name has that exact shape, put it in double quotes to search for the name.

A name search can find several artists with the same name. Inspect the linked profiles and choose which to include. A channel ID selects the verified YouTube Music artist directly, even if you previously excluded that profile in a name search. The selection applies to this run and preserves the saved name choice. The results show the artist's name beside the submitted ID. **Requested inputs** counts the distinct names and IDs you entered. **Matched artists** counts an artist once even if you entered both their name and their ID. When an ID cannot be resolved to a Music artist, the panel reports it and continues with the other entries. A verified artist can also have zero eligible tracks.

The importer follows albums, singles, and EPs. If two profiles in your results share a name, a linked artist credit can identify which one owns a recording. A credit that gives only their shared name is skipped. The importer checks for video IDs already present anywhere in the collection and fills eligible editable playlists. A destination must start with at least 500 free slots and can then fill to 5,000 entries. When another destination is needed, the importer creates the next numbered private playlist. Artist choices and interrupted additions are remembered for this account in this browser.

**Make a listening playlist.** Open Random Songs, choose a title and count, and click **Create playlist**. For a 2,000-song sample with a 1% artist limit, the initial allowance is 20 songs per artist. Collaborations count against each credited artist's allowance. If there are enough eligible tracks but the quotas prevent a full sample, the tool can relax the quotas to fill it. A dislike found on any source copy excludes that video ID. The default request is 200 songs with a 1% artist limit. Playback checks are off by default for this collection-wide scan.

**See who is represented.** Opening List Artists starts scanning. The default minimum is 15 distinct tracks. Album ownership determines the artist credit, with the main track artist used for a Various Artists release. The output is sorted by decreasing count, then by name. **Copy list** produces lines such as `"Count Basie",152`. This is also a subscription tool. It subscribes the active account to artists who qualify and have an identifiable channel. Raising the threshold leaves existing subscriptions in place.

**Remove extra entries.** Delete Duplicates treats two occurrences of the same YouTube video ID as duplicates. Two uploads of the same performance with different IDs remain distinct. Manual mode lets you choose a keeper or skip the track. Automatic mode keeps the first occurrence in Roman playlist order, then in the order of entries within that playlist. The memo records the keeper, removals and unresolved outcomes. Download it before choosing **Restart**, which clears the memo and starts a new scan. Completed removals remain in effect.

**Like the unrated tracks.** Open Like Songs and choose **Start**. It reads a playlist completely, sends native Like requests for eligible unrated tracks about 1.2 seconds apart, then reads the playlist again. Existing likes and dislikes, unavailable tracks, and unreadable ratings are skipped. The request counter measures dispatches. The refreshed playlist counts report the ratings that YouTube Music returns. **Cancel** and **Resume** operate on the current panel's in-memory run.

### Work with regular YouTube playlists

**Random Sample** works from a single saved playlist you can read. Open that playlist, set a count from 1 through 5,000 and give the result a title. For example, take 30 videos from a concert archive to make a private viewing playlist. Distinct video IDs enter the draw once. Playback checks are on by default and unavailable selections are replaced when possible.

**Copy Videos** works from the playlist open in the tab. On first use, enter the URL or ID of a playlist you can edit and click **Save destination**. The tool remembers it for the signed-in account in this browser. If storage or a stable account identity is unavailable, the choice lasts for the current panel. Use **Change destination** to choose another.

Check the displayed source and destination, then click **Add videos**. The two playlist IDs must differ. The copier works in source order and skips unavailable entries and videos already found in the destination. If the destination can only be read partially, it continues on a best-effort basis and some duplicates can remain. **Download source URLs** produces a text backup of the readable video IDs.

### Interrupted runs and site changes

| Situation | How to continue |
| --- | --- |
| A sampler created a playlist, then stopped | Keep the tab open. Reopen the bookmark in that tab and use **Finish saved playlist**. It checks the existing entries against the saved selection before adding the missing suffix. Manual edits to the result can prevent recovery. |
| Playlist creation timed out before it returned an ID | Look for the chosen title in your account's playlists. The create request may already have succeeded. Clearing the saved attempt clears local recovery data. |
| An Add Songs run stopped | Start it again in the same account and browser. It checks pending creation or additions before proceeding. Reopen the panel for a fresh scan after making collection changes elsewhere. |
| A duplicate-removal session stopped | Open the bookmark in the same account and Firefox profile and use **Resume**. A completed scan and its memo survive closing the tab. Keep other editors away from those playlists during this run. |
| A panel no longer recognizes playlists or entries | Check the active site, account, playlist visibility and Music playlist spelling. The tools use the website's own interfaces. Changes in YouTube's page structure or responses can require a tool update. |

Both samplers read their sources and add only to their own newly created private playlist. They verify the resulting ID sequence. A partially created playlist remains in the account after cancellation. The tools use the signed-in site's own session and send requests to that site's origin. A bookmarklet requires neither an extension nor a separate API key.

## About the Author

Alfredo Llaquet-Alsina is a BSD enthusiast and a writer. His literary work is freely available at [www.TheCrumbs.org](https://www.thecrumbs.org/).

## Nerd Section

### What Firefox and the helper do

A temporary extension can disappear when Firefox exits. Keeping the collection outside Firefox makes that harmless. SQLite stores ordinary local files and lets the helper update a few dozen entries or find a song by ID without parsing a million-line text file. MMRPGS stores metadata only. The database is unencrypted, so treat it and its backups as private.

[The toolbar button](extension/background.js) opens a dashboard tied to the selected Music tab. [The Music connection](extension/music.js) uses the signed-in page’s request format and checks the account before and after each request. Cookies and authentication headers stay in the tab. Firefox gives MMRPGS access to YouTube Music, lets it copy artist lists and diagnostic reports to the clipboard, and lets it communicate with the local helper. It uses YouTube Music’s own website interfaces, which can change independently of MMRPGS.

Firefox launches [the helper](native/host.py) through Native Messaging, a private connection that exchanges length-prefixed JSON messages over standard input and output. The installed helper listens on no network port. Firefox closes the connection when the dashboard closes. The [installer](native/install.py) registers the helper under your desktop login. The helper creates each account’s database when you first open the dashboard.

| Location | Purpose |
| --- | --- |
| `~/.mozilla/native-messaging-hosts/org.thecrumbs.mmrpgs.json` | Tells Firefox which program to launch for the extension ID `mmrpgs@thecrumbs.org`. |
| `~/.local/share/mmrpgs/host/` | Holds the helper, its launcher and the collection folder setting. |
| `~/MMRPGS/<account>/MMRPGS.sqlite` | Holds one account’s collection and job history. The name in place of `<account>` is a digest of the account identifier. The dashboard shows the actual path. |
| `~/MMRPGS/<account>/backups/` | Holds dated SQLite snapshots. A custom collection directory replaces `~/MMRPGS` in both paths. |

The installer writes a complete set of Python modules before switching the `current` link to that set. The extension and helper compare their versions before opening your collection. Only one dashboard at a time can open a given account’s database. The helper validates the database version and account without contacting Music.

The browser sends one complete playlist at a time to the helper. Searches return a page at a time. Even a list of playlist names and unfinished work can exceed Firefox’s message limit when all 3,999 playlist numbers are in use. The helper splits a large reply into numbered parts. [The connection](extension/connection.js) puts them back together in order before showing any result. This lets MMRPGS reopen a large collection without asking Music for the list again.

### How the collection survives interruptions

[The database](native/database.py) keeps a row for each playlist entry and a separate record for each distinct video. Saving a playlist and removing it from the unfinished list happen in one SQLite transaction. If a page fails, the previous copy stays intact. A missing list, an empty song entry or a page from a different playlist can make a reply unusable even when other entries look right. A valid empty list can end discovery. An error message mixed in with valid entries cannot. Only a complete discovery can justify removing a playlist that disappeared.

Version 3.0.1 stopped reading playlists after the third failure anywhere in the run. Even one failure could prevent the requested album work from starting. Increasing the limit would still have left a single inaccessible playlist in charge of the entire night. In 3.0.2 [the album reader](extension/albums.js) takes turns with [playlist retries](extension/collection.js). The [helper](native/albums.py) keeps the outstanding albums on disk. Up to three requests run together. If one fails, MMRPGS can save the others. A playlist recovered later can introduce new albums without restarting either job.

[Add Songs](extension/imports.js) starts with the first artist it can identify. The helper indexes unmatched credits on shared releases by channel ID or name. Each newly confirmed ID can qualify a song from an earlier release. After the last lookup, Add Songs checks names against all profiles, including excluded artists and artists awaiting a decision. Add Songs saves each page’s release addresses before requesting the next page. It can read up to three releases at once. One writer sends additions, beginning with the first eligible songs. It combines smaller groups to reduce requests and sends short groups regularly as the scan progresses.

[The helper](native/imports.py) records the exact destination and up to 50 video IDs before each addition. Each confirmation updates the collection, available album credits and the outstanding song count in one transaction. A lost reply leaves enough information to check just the affected playlist. [The progress panel](extension/import-progress.js) keeps the full log in memory in groups of 500 lines. Updating only the last 300 lines on screen keeps the cost of each update independent of the length of the run.

[Random Songs](extension/ratings.js) sends the next group of video IDs to `music/get_queue` through the signed-in Music tab. It matches the primary recording in each reply by video ID, even if Music changes the order or omits a song. A menu item offering to dislike a song says what clicking it would do. Only an unambiguous current rating changes the database. A missing rating leaves the saved value intact.

The helper groups artist names and channels that identify the same artist. It checks up to three combinations when collaborations compete for places. It saves the selected artists and their aliases with the ordered songs so a refresh cannot erase the original credits. The helper chooses replacements from the local collection. It counts every collaborator on songs already added and on songs reserved for later. It excludes duplicates and songs rejected during this run. For each group, Random Songs checks up to three rounds of new candidates, including playback if selected. It saves the revised order before sending each edit. After a lost reply, it checks the destination before replacing any song that might already be there.

[The dashboard](extension/actions.js) checks the details of an edit even when Music labels the request successful. An error notice, a conflicting result for one song or a message saying the account did not subscribe can contradict that label. MMRPGS leaves the affected edit for review. Restoring a backup gives outstanding edits new identifiers so a delayed reply cannot settle the wrong attempt.

### How long MMRPGS waits

The [Music tab](extension/music.js) gives a rating request five seconds and makes one attempt. A failed rating request never schedules a wait or a retry. The usual account and sign-in checks still apply.

For other requests, the Music tab allows 45 seconds. [The connection](extension/connection.js) distinguishes a problem with one item from a service interruption.

- When checking a listening playlist, Random Songs waits 2, 5 and 10 seconds between reads if Music has yet to supply the contents or shows only the first part of the selection. A missing reply breaks the sequence of matching counts required to accept a shorter group. Each retry reads the same destination. It never repeats creation or sends the same group on a timer.
- A temporary collection playlist or album failure gets up to two later attempts per run, after about 2 and 10 seconds. Other work can use the time in between. A definite denial or missing item skips those automatic attempts. An unavailable album or an album with no identifiable artist keeps any earlier credit.
- Add Songs gives temporary artist and release failures up to two later attempts, after about 1 and 3 seconds. Other individual reads without a separate retry schedule can get two retries after about 1 and 2 seconds.
- If the connection drops or Music asks MMRPGS to slow down, all requests share a wait. The waits grow from 5 to 15, 30, 60, 120 and 240 seconds. A small random variation helps spread out retries. A longer delay requested by Music takes precedence. One pending read goes first when possible. Six unsuccessful waits or a requested delay beyond 15 minutes leave work for manual recovery.
- Losing the signed-in account stops work. Losing an edit reply leaves the result uncertain. No timer resends that edit.

### Build and verify

Use Node.js 20 or 24, npm and Python 3.11 or later with SQLite support. From the repository root in a Unix shell, run the following commands. Set `PYTHON` and `FIREFOX` to the installed programs if their names differ.

The keyboard test below uses `xdotool` on a disposable X11 desktop. Leave its keyboard and mouse alone while the test runs. Firefox 162 requires this method because it refuses WebDriver keystrokes on extension pages. On Firefox versions that allow those keystrokes, omit `MMRPGS_DESKTOP_KEYS=1` to run the test without a visible window.

```sh
export PYTHON=python3.11
export FIREFOX=firefox
npm ci --ignore-scripts
npm run check
"$PYTHON" tests/firefox_smoke.py
MMRPGS_DESKTOP_KEYS=1 "$PYTHON" tests/firefox_dashboard.py
"$PYTHON" tests/firefox_refresh.py
```

`npm run check` verifies all seven HTML installers, generates the extension’s parsers, approved report messages and icons, runs the JavaScript and Python tests, compares each archived file with its source and checks the SHA-256 digest.

[The build script](scripts/build.mjs) uses [the catalog](tools.json), [the seven bookmarklet sources](src/) and [the shared template](scripts/installer.html). [The extension build](scripts/cores.mjs) extracts the Music parsers from those same sources and adds stricter checks for unfinished artist catalogs. [The packager](scripts/package.py) includes the generated modules, Lucide icons and their license, helper, instructions and project license. The program itself is dedicated to the public domain under the [Unlicense](LICENSE).

For a new version, update [the manifest](extension/manifest.json) and [the helper](native/host.py) together. Update affected sources, tests, instructions and download links. Run `npm run build`, `npm run package` and `npm run check`. The ZIP archive and its checksum appear in [installers](installers/). The [maintenance guide](mmrpgs.txt) describes desktop tests, including how to repeat the Firefox checks with the extracted ZIP.

### What the tests covered

MMRPGS 5.2.0 passed 232 JavaScript tests and 65 regular Python tests on FreeBSD 15.1 under QEMU. The tests used Python 3.11.18 with Node.js 20.20.2 and 24.24.0. Both builds produced the same 36-file ZIP and SHA-256 checksum. The seven standalone installers are unchanged.

In a separate trial with the 5.2.0 ZIP, a simulated Music site supplied 35 clear ratings for the first 50 songs and left 15 unclear. It accepted all 50 songs when Random Songs created a 2,000-song playlist. The first request for the new playlist succeeded but returned no contents. Random Songs waited two seconds and read the same playlist again. It confirmed the first 50 songs, added the other 39 groups and verified all 2,000 songs in order. It created just one playlist.

[Random Songs](tests/random.test.mjs) sent 2,000 distinct songs to a simulated playlist with 667 artists and four eligible songs apiece. No artist appeared more than three times. With 666 artists the draw stopped at 1,998 songs without creating a playlist. With 1,000 artists and the limit set to 0.10%, no artist appeared more than twice. A separate test changed the rating of song 51, lost an edit reply and reopened the database. A guest appearance in a later group ruled out an otherwise eligible replacement.

[Add Songs](tests/imports.test.mjs) handled 340 simulated artists. In that test 292 catalogs each had a missing release link, four additional releases were unreadable and every artist had one usable release. The first edit came before the second artist lookup. All 340 usable songs reached the destination once. Other tests interrupt an edit, reopen a stopped request from the [3.0.3 helper](tests/test_imports.py) and compare the visible log with the full clipboard copy.

[List Artists](tests/artists.test.mjs) kept the list available when a profile could not be read. [Delete Duplicates](tests/duplicates.test.mjs) kept the second copy of a song in one playlist, lost the reply to the removal request and checked the result without sending another deletion. [Like Songs](tests/likes.test.mjs) preserved the order and remaining wait after a restart. Starting over left unconfirmed Likes on hold.

The [Collection tests](tests/extension.test.mjs) check what happens if the account, selection or backup changes before a confirmed operation can start. The [upgrade tests](tests/test_database.py) install the archived helpers in disposable home directories. Upgrades from 3.0.1, 3.0.2, 3.0.3, 4.0.0, 5.0.0 and 5.1.0 preserved the custom collection folder, backup and unfinished work. The helper kept the first 50 songs of an unfinished playlist and replaced a newly disliked song in position 51.

The Firefox tests use a simulated Music website on the same computer, disposable home directories and fresh Firefox profiles. A temporary copy of the extension points to the simulation, opens the dashboard at startup and loads a script to operate its controls. These tests exercise the real browser and local storage. They cannot establish how the live website will respond.

- [The two-session test](tests/firefox_smoke.py) checks an incomplete library list and captures the diagnostic text passed to the clipboard and download controls. It creates two backups, cancels a deletion and removes the selected copy. Music refuses an addition to a new playlist before the next artist lookup. The test checks the live counters, the operation log copied to the clipboard and the local date in the name sent to Music for the listening playlist. After Firefox restarts, the test checks the saved report, resumes the edit and uses the other four tools. The simulated site returns two ratings in reverse order, then fails to read the replacement’s rating. The first reply after playlist creation omits the contents. The test checks that Random Songs reads the same playlist again, creates it only once and saves the correct ratings. An extra rating attempt or a second collection scan fails the test.
- [The dashboard test](tests/firefox_dashboard.py) checks that a new date updates only an untouched playlist name. In List Artists, it checks that the subscription box starts unchecked and lines up with the number field. Hidden entries and ambiguous credits leave the local list ready to copy or download without a warning. The test tries all eight protected Collection buttons while locked, dismisses their prompts and confirms each operation with Enter. It also checks the six independent controls, switches accounts, restores a backup and resumes the saved refresh. While subscriptions are running, the test copies and downloads the list after a failed profile check and copies the full log while scrolling is paused. It compares the final 300 visible lines with the end of the full copy and checks the diagnostic report for private details.
- [The unattended refresh](tests/firefox_refresh.py) presents 424 library entries with 322 numbered playlists. Three playlist reads fail, and the next playlist has 3,300 entries. Album reading begins with 319 playlists saved. The first 24 album reads fail too. The test expects 321 playlists saved, including two recoveries. After restart it expects silence until **Resume refresh**, then just the outstanding playlist and its album. The test uses a real clock and a short simulated service delay. It does not run overnight by default.

All three tests passed with the 5.2.0 source and the extracted ZIP in Firefox 162.0.2 on the FreeBSD 15.1 QEMU desktop. The browser profiles and test collections used a temporary memory file system. The first 671 refresh requests took 315.1 seconds from source and 311.1 seconds from the ZIP. After a restart, **Resume refresh** needed just two requests, taking 3.4 and 5.3 seconds respectively. Each run finished with 322 playlists and 321 album credits.

In tests of 5.0.0 and 5.1.0 on FreeBSD, the UFS file system sometimes changed the metadata timestamp just after the helper saved a backup. If MMRPGS says a newly saved backup changed, it leaves the backup in place. Check the current list and the filename before trying again.

[The separate scale test](tests/test_database.py) saves 1,534,500 synthetic songs in 341 playlists, reopens the collection before the final playlist and processes 153,450 album credits. It measures two 2,000-song selections, one 5,000-song selection and a local list of 10,000 artists. Those operations exclude Firefox, network requests and playlist creation. To repeat the test, allow several gigabytes of free disk space and run the following command.

```sh
MMRPGS_SCALE_TEST=1 python3 -m unittest discover -s tests -p test_database.py
```

MMRPGS 5.2.0 passed all 30 database tests on Debian 13 under QEMU with Python 3.13.5 and SQLite 3.46.1. The helper saved the playlists in 1,002.92 seconds and their album credits in 2,038.66 seconds. Reopening the database after 340 playlists and resuming the last one took 0.093 seconds. The helper returned 45,530 bytes without scanning all the songs. The completed database occupied 821,366,784 bytes.

After reopening, selecting 2,000 songs at 0.20% took 3.501 seconds on the first draw and 0.562 seconds on the next. Selecting 5,000 songs at 1% took 1.266 seconds. Listing 10,000 artists took 2.306 seconds. These timings measure local work on an emulated desktop. Checking ratings and creating a playlist on Music take additional time.

An earlier test with 5.1.0 added one more song, bringing the total to 1,534,501. Two more draws each returned 2,000 distinct songs. An independent count found 1,813 artists with at most three songs each at 0.15%, and 1,833 artists with at most two each at 0.10%.
