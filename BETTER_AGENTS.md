In this file, the agents must maintain the change history, record the decisions made, keep an up-to-date map of all repository files explaining their purpose, explain the directives to be followed, and document how new decisions translate into new or updated directives and files. This documentation file can grow as much as convenience requires. At the same time, information about old decisions, functionalities, or actions that are no longer applicable and whose interest has become only historic may be erased.

# Maintaining My Machiavellian Random-Playlist-Generation System

## Current working rules

- Alfredo and ChatGPT maintain this repository. Read upstream projects for documentation and source material only. Keep proposals, changes, issues and reviews here. Never push to or contact an upstream project. Confirm the repository owner before publishing anything.
- Alfredo's current request takes precedence over earlier implementation choices. Prefer approaches that improve performance, reliability and robustness. Check each change against all five tools, the remaining bookmarklets, packaging, help and tests. Preserve confirmed work on failure. Continue past recoverable errors when safe and show what succeeded, what failed and how to resume. Never turn an uncertain edit into an automatic repeat.
- Use ordinary American English for the interface, comments, instructions and replies. Say who does what and identify the relevant file or control. Ask for necessary decisions before starting long operations when possible. Give visible feedback immediately, keep progress visible and offer pause, resume and cancel. Reuse saved data and respect the explicit refresh boundary.
- Keep responsibilities clear for future ChatGPT agents. Prefer a shared solution where behavior is genuinely shared. Avoid duplicated implementations, elaborate abstractions and needless files. Maintain the user guide and the deeper technical explanation together. Test affected and existing behavior thoroughly.
- Use one agent unless Alfredo authorizes more. Choose a suitable QEMU desktop from Alfredo's agenttools repository for testing or tasks that need a full operating system. Use GitHub machines for Windows, macOS and GitHub release operations. Do not start automatic workflows. The manual replacement for the old push and pull request checks is in [mmrpgs.txt](mmrpgs.txt).
- Before a long unattended operation, save all current changes in the working branch on GitHub and record the state, outstanding problems, pending tests and next steps here. Add run identifiers as soon as available. The coordinator is responsible for preserving all agents' work. Remove redundant checkpoints once the results are recorded.
- On a promotion request, verify the working branch, prepare the release links, check the exact files and target commit before immutable publication, confirm the published downloads and then fast-forward the public branch. Keep public links independent of temporary working branches. Never move a published release tag to fix a later change.

## Editing and verification

- Read [mmrpgs.txt](mmrpgs.txt) before modifying the repository. It defines each tool’s behavior, account and storage boundaries, interrupted-run recovery, build conventions, and verification requirements. Update the relevant section in the same change as the behavior or maintenance rule it describes.
- Keep [README.md](README.md) useful to people installing, using, or developing the tools. Preserve the creator/director and implementation credits. Attribute counts of Alfredo’s collection to the crumb that reports them. Counts of tracks credited to an artist across YouTube Music describe the platform’s catalog.
- For the README’s reading list, take each title from Alfredo’s manuscript. Link the full label `Crumb N: Title` to `https://www.thecrumbs.org/Reader/?crumb=N` and sort by number. Follow the manuscript’s cross-references for related entries. For example, Crumb 3582 identifies the track in the preceding haiku as a playlist selection.
- Make runtime changes in the owning source file. Keep its toolbar symbol, individual version, canonical installer filename, and documented controls in agreement with the tool catalog. Update affected tests and regenerate installers from the readable sources and shared template.
- Verify with Node.js 20 or newer. Run `npm ci --ignore-scripts` and `npm run check`. For a new version, run `npm run build` and `npm run package` before the final check. The checks cover the seven standalone installers, the extension archive and the offline tests. The tool-specific checks for writes, recovery, account changes, and packaging are in [mmrpgs.txt](mmrpgs.txt).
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
| 2026-12-20 · 3.0.0 | Combined five Music tools in one Firefox dashboard. The collection lives outside Firefox so reloading a temporary extension never loses a completed artist scan. Successful Like dispatches count immediately. Only an explicit refresh or recovery action can read a numbered playlist. | The extension and helper share the operation boundaries in [mmrpgs.txt](mmrpgs.txt). Keep older bookmarklets separate. The seven standalone installers retain their previous behavior. |
| 2026-12-20 · Verification | Replaced the automatic installer workflow with manual QEMU checks. FreeBSD 15.1 passed all 69 JavaScript tests on both Node.js 20 and 24, 27 standard Python tests and the two-session Firefox test using the archive. The separate Linux scale test passed with 1,534,500 songs in 341 playlists. Live YouTube Music remains untested. | Follow the reproduction steps in [mmrpgs.txt](mmrpgs.txt). The ZIP digest is `d6abfe2b645ad5987fd409fca55be1c87c3dd14302f53f0337135548d8d2704d`. |
| 2026-12-21 · 3.0.1 | An unreadable page after 424 playlist IDs stopped a first refresh. Preserve the numbered playlists already identified. Warn about the incomplete list and retain every unseen saved playlist. The count is a regression example. Never use it to decide when to stop. | The extension uses the last readable list. The helper records whether discovery finished, including across restarts. Keep the two partial modes separate from full reconciliation in [mmrpgs.txt](mmrpgs.txt). |
| 2026-12-21 · Diagnostic reports | A short error message alone cannot distinguish a missing field from an empty list. Show copy, preview and download controls after warnings and errors in all five tools and Collection. Preserve the most recent report for each account. | Follow the privacy and recovery rules in [mmrpgs.txt](mmrpgs.txt). Keep unrelated Music data out of reports. The existing settings table and Firefox permissions suffice. |
| 2026-12-21 · Verification | FreeBSD 15.1 passed all 85 JavaScript tests on both Node.js 20 and 24, all 31 standard Python tests and the extracted ZIP test in Firefox 162.0.2. Wait for navigation and the named button to become available before each test click. The Linux tests also checked the actual text download, the upgrade from 3.0.0 with a pending edit, and 1,534,500 synthetic songs. | The [README](README.md#what-the-tests-covered) explains the simulations. The 3.0.1 ZIP digest is `fc81771e84e7dd8760ea653ae27111ffb203c2479abeeedc6c9532101a5859ea`. |

## Repository file map

### Guides, packaging, and verification

| File | Purpose |
| --- | --- |
| [AGENTS.md](AGENTS.md) | Directs every repository modification to this guide. |
| [BETTER_AGENTS.md](BETTER_AGENTS.md) | Records working directives, decisions, change history, and the tracked file map. |
| [IMPROVEMENTS.md](IMPROVEMENTS.md) | Documents improvements to include in future versions. |
| [README.md](README.md) | Introduces Alfredo’s collection and its literary sources, then covers Firefox installation, the extension, original tools, recovery and the build. |
| [mmrpgs.txt](mmrpgs.txt) | Defines technical behavior and maintenance rules for all seven tools, including write targets, storage, recovery, testing, and release checks. |
| [LICENSE](LICENSE) | Contains the Unlicense dedication and terms used for the software. |
| [.gitignore](.gitignore) | Excludes generated browser modules and icons, dependencies, local databases, Python caches and temporary builds. |
| [package.json](package.json) | Declares the Node.js requirement, build and test commands, Terser and Lucide dependencies. |
| [package-lock.json](package-lock.json) | Pins build dependencies and records their integrity hashes for `npm ci`. |
| [tools.json](tools.json) | Maps each tool to its host, name, symbol, version, installer filename, and installer text. |
| [scripts/build.mjs](scripts/build.mjs) | Builds the bookmarklet installers and generates the extension modules and icons. Its check mode detects missing, extra, or stale installers. |
| [scripts/installer.html](scripts/installer.html) | Shared HTML template for drag-to-install, bookmark-file import, URL copying, and readable-source download. |
| [tests/collection.test.mjs](tests/collection.test.mjs) | Exercises Add Songs, List Artists, Delete Duplicates, and Like Songs with controlled collection data and account responses. |
| [tests/samplers.test.mjs](tests/samplers.test.mjs) | Checks both samplers’ selection rules, destination identity, and interrupted or conflicting writes. |
| [tests/copy-videos.test.mjs](tests/copy-videos.test.mjs) | Checks the video copier’s destination selection, account isolation, cross-tab behavior, and handling of uncertain writes. |
| [tests/installers.test.mjs](tests/installers.test.mjs) | Verifies all seven filenames and compares the drag link, copied URL, imported bookmark, and downloadable source in each installer. |

### Firefox extension and local storage

| File | Purpose |
| --- | --- |
| [extension/manifest.json](extension/manifest.json) | Declares the version, Firefox identifier, site and permissions. |
| [extension/background.js](extension/background.js) | Opens the dashboard for the selected Music tab. |
| [extension/record.svg](extension/record.svg) | Supplies the extension icon. |
| [extension/app.html](extension/app.html), [extension/app.css](extension/app.css) | Lay out the dashboard, keyboard-accessible controls, progress area and navigation. |
| [extension/app.js](extension/app.js) | Connects the panels, displays progress, warnings and errors, opens and exports reports, and handles pause, resume, cancel and Esc. |
| [extension/diagnostics.js](extension/diagnostics.js) | Records counts, warning summaries and the structure of Music replies. Uses the fixed messages generated in `extension/report-messages.js`. |
| [extension/music.js](extension/music.js) | Uses the selected Music account in the tab and checks every requested operation. |
| [extension/connection.js](extension/connection.js) | Exchanges messages with the tab and local helper. Only reads receive automatic retries. |
| [extension/collection.js](extension/collection.js) | Handles explicit reads, credits, searches, backups and recovery of a selected playlist. |
| [extension/imports.js](extension/imports.js) | Reads artist catalogs and releases, presents choices and uses durable addition batches. |
| [extension/actions.js](extension/actions.js) | Presents the other four tools and performs the requested Music operations. |
| [native/install.py](native/install.py) | Installs or removes the Firefox helper for the current desktop login. |
| [native/host.py](native/host.py) | Exchanges length-prefixed messages with the extension and supplies error codes and source lines for reports. |
| [native/database.py](native/database.py) | Stores account data, entries, tracks, credits, refresh progress, the latest report and backups. |
| [native/imports.py](native/imports.py) | Keeps a draft scan, the completed scan and its pending changes independently. |
| [native/actions.py](native/actions.py) | Maintains sampling and artist indexes, subscriptions, duplicate choices and rating progress. |
| [scripts/cores.mjs](scripts/cores.mjs) | Reuses the existing Music parsers without starting the bookmarklets. |
| [scripts/package.py](scripts/package.py) | Builds and checks the ready-to-use ZIP, getting the version from the manifest. |
| [installers/MMRPGS-3.0.0.zip](installers/MMRPGS-3.0.0.zip), [checksum](installers/MMRPGS-3.0.0.zip.sha256) | Supply the exact release files. Generated `extension/cores.js` and `extension/icons/` are included inside the archive. |
| [installers/MMRPGS-3.0.1.zip](installers/MMRPGS-3.0.1.zip), [checksum](installers/MMRPGS-3.0.1.zip.sha256) | Provide the extension with partial discovery and diagnostic reports, the matching helper, instructions, generated modules, icons and licenses. |
| [tests/diagnostics.test.mjs](tests/diagnostics.test.mjs) | Checks response summaries, privacy, error location, retry counts and the size of reports during long runs. |
| [tests/native-fixture.mjs](tests/native-fixture.mjs) | Runs a real helper process with a disposable collection. |
| [tests/extension.test.mjs](tests/extension.test.mjs) | Checks collection reads, parsing, restart behavior and the Music request boundary. |
| [tests/imports.test.mjs](tests/imports.test.mjs), [tests/test_imports.py](tests/test_imports.py) | Exercise artist resolution, interruptions, batch recovery and destination selection. |
| [tests/actions.test.mjs](tests/actions.test.mjs), [tests/test_actions.py](tests/test_actions.py) | Check the four remaining tools against controlled Music responses and saved state. |
| [tests/test_database.py](tests/test_database.py) | Tests storage, installation, recovery, account boundaries and the optional large collection. |
| [tests/firefox_smoke.py](tests/firefox_smoke.py) | Runs a local test website and two Firefox sessions, checks both export controls and the saved report, and exercises all five tools without a real Music account. |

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
