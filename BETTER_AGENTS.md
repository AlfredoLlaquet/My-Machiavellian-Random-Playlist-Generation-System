In this file, the agents must maintain the change history, record the decisions made, keep an up-to-date map of all repository files explaining their purpose, explain the directives to be followed, and document how new decisions translate into new or updated directives and files. This documentation file can grow as much as convenience requires. At the same time, information about old decisions, functionalities, or actions that are no longer applicable and whose interest has become only historic may be erased.

# Maintaining My Machiavellian Random-Playlist-Generation System

## Verification in progress

The first FreeBSD 15.1 run passed the Node.js 24 and Python 3.11 tests. Firefox 162.0.2 installed the temporary test copy, used the helper, restarted and created a listening playlist without reading any saved playlists again. The Linux test also exercised a rejected first addition, then resumed and used all five panels after restart. Next, check the shipped archive on FreeBSD, run the extended browser test and both Node.js versions there, finish the user guide and file map, verify the GitHub download and promote the tested revision. Use the simulated site in tests/firefox_smoke.py. No real login is needed. The old automatic installer workflow has been retired. Check pushes and proposed changes manually on the QEMU desktops.

## Working directives

- Read [mmrpgs.txt](mmrpgs.txt) before modifying the repository. It defines each tool’s behavior, account and storage boundaries, interrupted-run recovery, build conventions, and verification requirements. Update the relevant section in the same change as the behavior or maintenance rule it describes.
- Keep [README.md](README.md) useful to people installing, using, or developing the tools. Preserve the creator/director and implementation credits. Attribute counts of Alfredo’s collection to the crumb that reports them. Counts of tracks credited to an artist across YouTube Music describe the platform’s catalog.
- For the README’s reading list, take each title from Alfredo’s manuscript. Link the full label `Crumb N: Title` to `https://www.thecrumbs.org/Reader/?crumb=N` and sort by number. Follow the manuscript’s cross-references for related entries. For example, Crumb 3582 identifies the track in the preceding haiku as a playlist selection.
- Make runtime changes in the owning source file. Keep its toolbar symbol, individual version, canonical installer filename, and documented controls in agreement with the tool catalog. Update affected tests and regenerate installers from the readable sources and shared template.
- Verify with Node.js 20 or newer. Run `npm ci`, `npm run build`, and `npm run check`. The last command compares the seven shipped installers with a fresh build and runs the offline tests. The tool-specific checks for writes, recovery, account changes, and packaging are in [mmrpgs.txt](mmrpgs.txt).
- Keep the root [AGENTS.md](AGENTS.md) at its prescribed one-sentence pointer. When a decision changes how the repository is maintained, record the reason here, identify the affected files and directives, and update the map as paths change.

## Change history and decisions

| Date | Change and reason | Where the decision applies |
| --- | --- | --- |
| 2026-11-25 · `961ddda` | Adopted the Unlicense in the initial commit. | `LICENSE` contains the project’s license text. |
| 2026-11-25 · `3e32b7b` | Published seven Firefox bookmarklets as independently installable HTML files. Each contains its complete runtime so one download suffices for one tool. | Edit `src/` and `tools.json`, generate `installers/` with `scripts/`, and verify with `tests/` on the test desktops. The README covers installation and use. The technical rules are in `mmrpgs.txt`. |
| 2026-11-25 · `ad0db5a` | Add Songs 2.2.0 accepted artist names and explicit YouTube channel IDs in the same input. A quoted ID-shaped name retains its literal meaning. | Updated the importer, its installer, catalog entry, collection tests, README, and technical guide together. Preserve the distinction between name search and direct ID selection. |
| 2026-11-25 · `f5eb183` and 2026-11-27 · `9d16d60` | Added a README credit, then clarified the two roles. | The README credits Alfredo Llaquet-Alsina with creation and direction and ChatGPT with implementation. |
| 2026-11-30 | Documented the collection’s growth, how Alfredo selected artists, and what he heard while writing. The manuscript supplies the reported counts and identifies which selections inspired particular crumbs. | The README introduction distinguishes the numbered collection from the listening playlists drawn from it and links the relevant crumbs in numerical order. |
| 2026-11-30 | Applied the repository documentation directive while retaining the detailed technical guide. | `AGENTS.md` points here. This file maintains decisions, history, directives, and the complete map. The opening of `mmrpgs.txt` explains how the two guides work together. |

## Repository file map

### Guides, packaging, and verification

| File | Purpose |
| --- | --- |
| [AGENTS.md](AGENTS.md) | Directs every repository modification to this guide. |
| [BETTER_AGENTS.md](BETTER_AGENTS.md) | Records working directives, decisions, change history, and the tracked file map. |
| [IMPROVEMENTS.md](IMPROVEMENTS.md) | Documents improvements to include in future versions. |
| [README.md](README.md) | Introduces Alfredo’s collection and its literary sources, then covers Firefox installation, the seven tools, recovery, and the build. |
| [mmrpgs.txt](mmrpgs.txt) | Defines technical behavior and maintenance rules for all seven tools, including write targets, storage, recovery, testing, and release checks. |
| [LICENSE](LICENSE) | Contains the Unlicense dedication and terms used for the software. |
| [.gitignore](.gitignore) | Excludes the local npm dependency directory. |
| [package.json](package.json) | Declares the Node.js requirement, build and test commands, and Terser dependency. |
| [package-lock.json](package-lock.json) | Pins build dependencies and records their integrity hashes for `npm ci`. |
| [tools.json](tools.json) | Maps each tool to its host, name, symbol, version, installer filename, and installer text. |
| [scripts/build.mjs](scripts/build.mjs) | Builds bookmark URLs and installers from the tool catalog, sources, and template. Its check mode detects missing, extra, or stale installers. |
| [scripts/installer.html](scripts/installer.html) | Shared HTML template for drag-to-install, bookmark-file import, URL copying, and readable-source download. |
| [tests/collection.test.mjs](tests/collection.test.mjs) | Exercises Add Songs, List Artists, Delete Duplicates, and Like Songs with controlled collection data and account responses. |
| [tests/samplers.test.mjs](tests/samplers.test.mjs) | Checks both samplers’ selection rules, destination identity, and interrupted or conflicting writes. |
| [tests/copy-videos.test.mjs](tests/copy-videos.test.mjs) | Checks the video copier’s destination selection, account isolation, cross-tab behavior, and handling of uncertain writes. |
| [tests/installers.test.mjs](tests/installers.test.mjs) | Verifies all seven filenames and compares the drag link, copied URL, imported bookmark, and downloadable source in each installer. |

### Bookmarklet sources and generated installers

Each source implements the named operation and its browser panel. Its paired HTML file is the standalone Firefox installer for that tool.

| Editable source | Generated installer | Tool and purpose |
| --- | --- | --- |
| [src/add-songs.js](src/add-songs.js) | [installers/YouTube-Music-Alfredo-Import.html](installers/YouTube-Music-Alfredo-Import.html) | **Add Songs** imports missing tracks by artist name or channel ID into the numbered collection. |
| [src/random-songs.js](src/random-songs.js) | [installers/YouTube-Music-Alfredo-Collection.html](installers/YouTube-Music-Alfredo-Collection.html) | **Random Songs** samples eligible tracks from across the collection into a new private playlist. |
| [src/list-artists.js](src/list-artists.js) | [installers/YouTube-Music-Alfredo-Artists.html](installers/YouTube-Music-Alfredo-Artists.html) | **List Artists** counts distinct tracks by artist and subscribes to artists meeting the chosen threshold. |
| [src/delete-duplicates.js](src/delete-duplicates.js) | [installers/YouTube-Music-Alfredo-Delete-Duplicates.html](installers/YouTube-Music-Alfredo-Delete-Duplicates.html) | **Delete Duplicates** identifies repeated video IDs and removes selected extra entries. |
| [src/like-songs.js](src/like-songs.js) | [installers/YouTube-Music-Alfredo-Like-Songs.html](installers/YouTube-Music-Alfredo-Like-Songs.html) | **Like Songs** likes eligible unrated tracks and rescans the playlist to refresh its counts. |
| [src/random-sample.js](src/random-sample.js) | [installers/YouTube-Random-Sample.html](installers/YouTube-Random-Sample.html) | **Random Sample** draws videos from one regular YouTube playlist into a new private playlist. |
| [src/copy-videos.js](src/copy-videos.js) | [installers/YouTube-Playlist-Copier.html](installers/YouTube-Playlist-Copier.html) | **Copy Videos** appends videos from the open YouTube playlist to the selected destination. |
