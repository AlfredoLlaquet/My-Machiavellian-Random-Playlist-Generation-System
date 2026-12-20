# My Machiavellian Random-Playlist-Generation System

Created and directed by **Alfredo Llaquet-Alsina**. Implemented by **ChatGPT**.

MMRPGS brings **Add Songs**, **Random Songs**, **List Artists**, **Delete Duplicates** and **Like Songs** together in one Firefox extension. Read your numbered YouTube Music playlists once. From then on, the five tools share a collection saved on your computer. You decide when to read any of those playlists again.

[Download MMRPGS 3.0.1 for Firefox](https://github.com/AlfredoLlaquet/My-Machiavellian-Random-Playlist-Generation-System/releases/download/v3.0.1/MMRPGS-3.0.1.zip) · [SHA-256 checksum](https://github.com/AlfredoLlaquet/My-Machiavellian-Random-Playlist-Generation-System/releases/download/v3.0.1/MMRPGS-3.0.1.zip.sha256)

## Contents

- [Install the extension](#install-the-extension)
  - [Set up the helper once](#set-up-the-helper-once)
  - [Open MMRPGS each time you start Firefox](#open-mmrpgs-each-time-you-start-firefox)
- [Read your collection once](#read-your-collection-once)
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
  - [Build and verify](#build-and-verify)
  - [What the tests covered](#what-the-tests-covered)

## Install the extension

The download includes the extension and a small Python program that manages your collection. Firefox starts the program when you open MMRPGS. You can close the terminal after installation.

**Updating from 3.0.0 on FreeBSD.** Close the MMRPGS dashboard. Extract the new download into its own folder and run `python3.11 native/install.py` there once, under your usual desktop login. The installer remembers your collection folder and keeps your database. Restart Firefox and [load the new extension](#open-mmrpgs-each-time-you-start-firefox). If your first refresh stopped while finding playlists, choose **Refresh entire collection** again. If you see **Resume refresh**, choose that instead.

### Set up the helper once

1. Download [MMRPGS-3.0.1.zip](https://github.com/AlfredoLlaquet/My-Machiavellian-Random-Playlist-Generation-System/releases/download/v3.0.1/MMRPGS-3.0.1.zip) and extract the whole archive. Keep the extracted `MMRPGS-3.0.1` folder somewhere convenient. Firefox will use that folder every time you load the extension.
2. On FreeBSD 15.1 you need Firefox and Python with SQLite support. If those packages are missing, run the following command as root in a terminal.

   ```sh
   pkg install firefox python311 py311-sqlite3
   ```

3. As the person who runs Firefox, open a terminal in the extracted `MMRPGS-3.0.1` folder. You should see `START-HERE.txt` and the folders `extension` and `native`. Run the following command **without root privileges**.

   ```sh
   python3.11 native/install.py
   ```

The installer prints the locations of the helper and your collection. The default collection folder is `MMRPGS` in your home directory. To choose another location during installation, replace the example folder below with yours and run this command instead.

```sh
python3.11 native/install.py --directory "$HOME/Music/Collection"
```

Choose a local disk with room for the database and any backups. Each backup takes roughly another database’s worth of space. The helper also works with a newer Python that includes SQLite. Use the same Python command in place of `python3.11` throughout these instructions.

### Open MMRPGS each time you start Firefox

1. Type `about:debugging#/runtime/this-firefox` into Firefox’s address bar and press Enter.
2. Click **Load Temporary Add-on** and select `extension/manifest.json` inside the extracted folder.
3. Open [YouTube Music](https://music.youtube.com/), select your account and wait for the page to finish loading.
4. Click the **MMRPGS** record icon in Firefox’s Extensions menu or on the toolbar. The dashboard opens in its own tab. Keep the Music tab open while you work.

Firefox removes temporary extensions on exit. Your collection and unfinished work stay on disk. Repeat these four steps after restarting Firefox. You can open and close the dashboard as often as you like in the same Firefox session. Press **Esc** to close an idle dashboard.

## Read your collection once

A collection consists of the numbered playlists in your Music library. The recorded information includes songs, playlists, individual entries, artists, albums, ratings and availability. Audio files stay on YouTube Music. The extension keeps each account’s collection separate.

The five Music tools recognize playlists visible in your selected account's Music library with names such as `Alfredo's__I__`, `Alfredo's __II__`, and `_ Alfredo's __III__`. The name can begin with spaces or underscores. Use a straight apostrophe in `Alfredo's`, optional spaces after it, and an uppercase Roman numeral between two pairs of underscores. The final two underscores end the name. The tools use the numeral wherever playlist order matters. Playlists with the same name count separately when YouTube Music gives them different IDs.

In **Collection**, click **Refresh entire collection**. Each completed playlist is saved immediately. **Pause** stops after the current requests finish. **Resume** continues the work. **Cancel** or closing Firefox leaves the saved progress in place. Choose **Resume refresh** to finish any outstanding playlists. **End refresh** discards the outstanding instructions and keeps the playlists already saved.

**If you see a warning about the next page of your library**, let the refresh continue. MMRPGS reads the numbered playlists it found and keeps the others already saved on your computer. You can use the collection as soon as the refresh finishes. To check for more playlists later, choose **Refresh playlist list only**. Then choose **Read all unread playlists** to read any new ones.

For a new collection, confirm that finding no numbered playlists is what you expected. Then use **Add Songs**. The first playlist will be `Alfredo's __I__`.

Reading the album credits for **List Artists** can take hours. Clear **Read album credits after a full refresh** to postpone that step. Once the playlists are saved, you can use the other tools. Choose **Read missing album credits** to finish the credits later. Missing credits can reduce the counts in List Artists.

### Refresh only what changed

MMRPGS records its own changes as it works. Opening the dashboard, creating another listening playlist or starting a new artist request never starts a collection scan. Changes made in the Music website, another app or a standalone bookmarklet remain invisible until you ask MMRPGS to read them.

| What changed outside the extension | What to choose in Collection |
| --- | --- |
| Songs or ratings in known playlists | Select the affected playlists and choose **Refresh selected playlists**. |
| A single new numbered playlist | Paste its address and choose **Add an existing playlist by URL**. |
| Several playlists were created, renamed or removed | Choose **Refresh playlist list only**. Review any proposed removals. **Read all unread playlists** fills in newly discovered playlists. |
| You want to rebuild everything | Choose **Refresh entire collection** and confirm. |

A refresh replaces the saved entries for a playlist only after the whole playlist has been read. If Music counts hidden tracks without showing them, the extension reserves those spaces. It cannot infer the missing song titles or IDs. Search the saved collection by song, artist, album or video ID under **Browse saved songs**.

### Back up and restore your collection

In **Collection**, find **Database and backups**. The dashboard shows the exact database path. Backups are optional. Choose **Back up now** to save a dated copy in the account’s `backups` folder. The copy includes artist choices and unfinished operations. For protection against disk failure, copy a completed backup to a separate disk.

**Restore backup** replaces the local collection and pending work with the selected copy. MMRPGS saves the current database first. Restoring a backup leaves YouTube Music unchanged. Before resuming an old job, refresh any playlists that changed since the backup so that you do not repeat an edit.

## Use the five Music tools

### Add Songs

Enter artist names, YouTube channel IDs or both. Separate entries with commas or line breaks. Put names that contain commas in double quotes.

```text
Count Basie, UCPzoHRR53Gi5pT8kHU9FptQ, "Earth, Wind & Fire"
```

An unquoted channel ID starts with `UC` and has 22 more characters. Copy it exactly, including capitalization. Quote an artist name that looks like a channel ID to search for the name literally.

Choose **Add missing songs**. When several artists share a name, select the profiles you want and choose **Save choices and continue**. MMRPGS remembers the choices. A direct channel ID selects that artist for the current request without changing your earlier decisions about namesakes.

Add Songs looks up the requested artists and their releases. It compares their songs against the video IDs on your computer. Each new destination must have at least 500 free places when the tool selects it. MMRPGS fills that playlist up to 5,000 entries before moving on. When necessary, it creates the next numbered private playlist and uses the ID returned by Music immediately.

### Resume Add Songs

**Last completed artist scan** means that MMRPGS finished reading the artists. Even if Music accepted zero songs, you can open **Songs found in this scan** to see the saved songs, including those you already had. An unfinished new scan stays separate until it finishes. If you have outstanding additions, MMRPGS warns you before a new request can replace them.

| Where work stopped | How to continue after reopening the dashboard |
| --- | --- |
| An artist or album could not be read | Choose **Resume artist scan**. Completed artists and releases stay saved. **Skip failed reads and continue** deliberately leaves those results out. |
| The playlist was created but the next edit failed | Choose **Resume additions**. The tool already has the destination ID. |
| Music might have accepted some songs before the connection failed | Choose **Check this playlist**. Only the affected destination is read. Review the remaining count and choose **Resume additions**. |
| Creation may have succeeded but Music never returned an ID | Look for the expected numbered playlist in Music. Paste its address into Add Songs and choose **Read and use this playlist**. Only choose **No playlist was created** after checking that no such playlist exists. |
| You created a numbered playlist yourself | Open **Use a playlist you created manually**, paste its address and choose **Read and use this playlist**. Then resume the additions. |

### Random Songs

Enter the new private playlist’s name, song count and maximum percentage per artist. Choose **Create playlist**. A draw of 2,000 songs with a limit of 0.20% starts with at most four songs per artist. Each collaborator counts. MMRPGS can relax the limit to fill a draw and tells you when it did so.

Each eligible video ID gets one chance in the draw. Unavailable songs, songs without identifiable artist credits and songs disliked on any copy are excluded. Optional playback checks contact Music for the chosen songs. MMRPGS checks the order of the new listening playlist. Your numbered playlists are never reread for a draw.

If interrupted, choose **Finish saved playlist**. MMRPGS compares the listening playlist with its saved selection before sending any further songs. If the creation reply was lost, check Music for the new playlist before discarding the saved selection.

### List Artists

Choose the minimum number of distinct songs per artist. The default is 15. **Subscribe to qualifying artists on YouTube Music** is selected initially. Clear the checkbox to produce the list entirely on your computer. Choose **List artists**, then **Copy list** or **Download list**.

The album artist receives credit. On Various Artists releases, the first artist credited on each song receives credit instead. When subscriptions are enabled, MMRPGS checks the profiles of qualifying artists whose subscriptions it has yet to confirm. Confirmed subscriptions are saved. Raising the minimum leaves existing subscriptions in place.

### Delete Duplicates

Choose **Find duplicates** to compare saved video IDs. Different uploads of the same performance have different IDs. Review each repeated song using **Keep this copy** or **Skip this song**. **Keep first copies automatically** uses playlist number and then position within each playlist.

**Removing a copy changes YouTube Music immediately.** MMRPGS needs a unique identifier for each entry it removes. If Music did not supply one, refresh the affected playlist explicitly. After an uncertain removal, **Read and check this playlist** reads just the affected playlist. **Download memo** saves a record of the session. Restarting the search clears that memo.

### Like Songs

Choose **Start liking songs**. The tool visits saved playlists in random order and sends Like requests at least 1.2 seconds apart. It skips existing ratings, unknown ratings and unavailable songs. A successful dispatch marks every saved copy as liked. There is no verification read. **Resume liking songs** continues a stopped run after a restart.

## Troubleshooting and updates

Warnings appear below the progress message while MMRPGS works. When an operation ends with a warning or error, the dashboard offers **View report**, **Copy diagnostic report** and **Save diagnostic report as a text file**. You can paste the report into a conversation or attach the downloaded text file. MMRPGS never sends the report for you.

**Latest diagnostic report** in the sidebar opens the last report for the current Music account, even after you restart Firefox. Successful runs leave that report in place. If the helper cannot save a report, copy or download it before closing the dashboard.

The report includes program versions, the operation, progress counts, warnings, error details and a short summary of recent replies. For example, the report shows whether YouTube Music returned an empty list of playlists or left the list out of the reply. It leaves out names, account and song IDs, local paths, cookies, authentication headers and the full replies from YouTube Music.

- **Firefox cannot reach the helper.** Close other MMRPGS tabs for the same account. Check that you ran the installer under the same desktop login that runs Firefox. Run the installer again from the extracted folder and choose **Reconnect**.
- **The Music tab closed, reloaded or switched accounts.** Close the dashboard and reopen it from the correct, signed-in Music tab. Choose the recovery control in the affected tool.
- **A refresh stopped.** Reopen MMRPGS and choose **Resume refresh** to read the outstanding playlists. If MMRPGS stopped before it could save a list, repeat the original refresh. You can still copy the diagnostic report without running the refresh again.
- **The collection appears empty.** Verify the Music account and the folder printed by the installer before refreshing. Choosing a different folder changes where the helper looks. It does not move your data.
- **Updating.** Close the dashboard. Extract the new version into its own folder, run its installer and load its manifest. The installer remembers your collection folder when you omit `--directory`.
- **Removing the helper.** Close the dashboard. In the extracted folder, run `python3.11 native/install.py --uninstall`. The collection and backups stay on disk.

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

Firefox launches [the helper](native/host.py) through Native Messaging, a private connection that exchanges length-prefixed JSON messages over standard input and output. The installed helper listens on no network port. Firefox closes the connection when the dashboard closes. The [installer](native/install.py) writes the following files under your home directory.

| Location | Purpose |
| --- | --- |
| `~/.mozilla/native-messaging-hosts/org.thecrumbs.mmrpgs.json` | Tells Firefox which program to launch for the extension ID `mmrpgs@thecrumbs.org`. |
| `~/.local/share/mmrpgs/host/` | Holds the helper, its launcher and the collection folder setting. |
| `~/MMRPGS/<account>/MMRPGS.sqlite` | Holds one account’s collection and job history. The name in place of `<account>` is a digest of the account identifier. The dashboard shows the actual path. |
| `~/MMRPGS/<account>/backups/` | Holds dated SQLite snapshots. A custom installation directory replaces `~/MMRPGS` in both paths. |

The browser sends one complete playlist at a time to the helper. Large result sets travel back in pages so that replies fit Firefox’s native message limit. One dashboard at a time can open a given account’s database. The helper validates the database version and account on opening. It makes no request to YouTube Music to validate the saved contents.

### How the collection survives interruptions

[The database](native/database.py) keeps a row for each playlist occurrence and a separate record for each distinct video. Each completed playlist and its progress marker are committed together. A failed page leaves the previous copy of that playlist intact. The helper maintains a compact sequence of eligible video IDs and artist counts as songs change. [Random Songs](native/actions.py) draws distinct positions from that sequence, checks collaborator limits and records the selected order before creating the private playlist.

[Add Songs](native/imports.py) records inputs, artist decisions, release IDs, songs and skipped reads. Completing the artist scan replaces the previous completed scan in one transaction. Before each addition, the helper records the exact destination and up to 50 video IDs. Confirmed edits update both the collection and the outstanding song count in one transaction. A lost reply leaves enough information to check just the affected playlist. A playlist’s entry ID distinguishes repeated copies of the same video when removing duplicates. Like Songs deliberately accepts a successful dispatch without reading the playlist again.

### Build and verify

To work on the software, use a checkout with Node.js 20 or 24, npm, and Python 3.11 or later with SQLite support. From the repository root in a Unix shell, run the following commands. Set `PYTHON` to the installed interpreter if its name differs.

```sh
export PYTHON=python3.11
npm ci --ignore-scripts
npm run check
"$PYTHON" tests/firefox_smoke.py
```

`npm run check` verifies all seven HTML installers, generates the extension’s local parsers, list of safe error messages and icons, runs the JavaScript and Python tests, compares each archived file with its source and checks the SHA-256 digest. The Firefox test requires the `firefox` program on your command search path. To choose another executable, set `FIREFOX` to its full path. The test uses an isolated home directory, two temporary Firefox profiles and a simulated Music website on the local computer.

[The build script](scripts/build.mjs) uses [the catalog](tools.json), [the seven bookmarklet sources](src/) and [the shared template](scripts/installer.html). [The extension build](scripts/cores.mjs) extracts the Music parsers from those same sources and adds stricter checks for unfinished artist catalogs. [The packager](scripts/package.py) includes the generated modules, Lucide icons and their license, helper, instructions and project license. The program itself is dedicated to the public domain under the [Unlicense](LICENSE).

To prepare a new version, change the version in [the manifest](extension/manifest.json), update the affected sources, tests and instructions, then run `npm run build`, `npm run package` and `npm run check`. The ZIP archive and its checksum appear in [installers](installers/). The [maintenance guide](mmrpgs.txt) describes the desktop tests and release checks.

### What the tests covered

MMRPGS 3.0.1 passed all 85 JavaScript tests on both Node.js 20.20.2 and 24.24.0 on the FreeBSD 15.1 test desktop. Python 3.11.18 passed the 31 standard Python tests. The desktop also verified the seven HTML installers, all 32 files in the ZIP and its checksum.

In an upgrade test on Linux, the 3.0.0 installer put the database in a custom folder. The 3.0.1 installer reused the folder without prompting. The 75 saved songs, the completed artist scan and an unfinished two-song addition all survived. Saving a diagnostic report preserved the pending edit. Confirming the simulated addition brought the total to 77 songs.

The [collection tests](tests/extension.test.mjs) simulate a library with 424 distinct playlist IDs followed by an unreadable page. MMRPGS reads all 322 numbered playlists, including two with the same name. Another test page adds a 425th ID. The playlist count never determines when discovery stops. The tests also check that previously saved playlists survive a partial refresh, cancellation and restart.

The [Firefox test](tests/firefox_smoke.py) passed with the extracted ZIP on FreeBSD 15.1 in Firefox 162.0.2 and on Linux in Firefox 153.5.1 ESR. The test runs a temporary copy of the extension against a simulated Music website. It checks the warning, preview and text passed to the clipboard and download controls. The website then refuses an addition to a new playlist. After Firefox restarts, the test opens the saved report, resumes the addition and runs the other four tools. The recorded requests show no second read of the collection or artist. A separate Linux check let Firefox save the actual text file, then compared every byte with the preview. These tests use no live YouTube Music account.

A separate [scale test](tests/test_database.py) of 3.0.1 on Linux stored 1,534,500 synthetic songs in 341 playlists and resolved 153,450 album credits. That database occupied 817,364,992 bytes. After reopening it, two local selections of 2,000 songs with a 0.20% artist limit took 0.571 and 0.382 seconds in one run. Those figures exclude Firefox, network requests and playlist creation. Your data and hardware will affect the results. To repeat that test, allow several gigabytes of free disk space in the checkout and run the following command.

```sh
MMRPGS_SCALE_TEST=1 python3.11 -m unittest discover -s tests -p test_database.py
```
