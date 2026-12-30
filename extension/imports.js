import { makeCollectionImporterCore, parseMusicRow } from './cores.js';
import { createImportProgress } from './import-progress.js';
import { playlistId } from './collection.js';
import { editProblem, failedRead } from './connection.js';
import { messages } from './report-messages.js';

const format = value => value.toLocaleString('en-US');
const problem = message => new Error(message);

async function localPages(ui, action, job) {
  const rows = [];
  for (;;) {
    await ui.checkpoint();
    const page = await ui.db('imports.' + action, {job, offset: rows.length});
    if (!page.length) return rows;
    rows.push(...page);
  }
}

async function savedChoices(ui) {
  const choices = new Map();
  for (const {input, channel, included} of await localPages(ui, 'choices')) {
    const key = input.toLocaleLowerCase('en');
    if (!choices.has(key)) choices.set(key, {input, decisions: []});
    choices.get(key).decisions.push({id: channel, use: Boolean(included)});
  }
  return [...choices.values()];
}

// A response can contain several tabs, menus and unrelated notices. Look at
// the selected results and the pages that actually extend those results.
function checkMessages(core, entries, search, continuation = false) {
  if (entries.some(item => item?.alertRenderer?.type === 'ERROR' || item?.alertWithButtonRenderer?.type === 'ERROR'))
    throw problem('An error alert interrupted the list. YouTube Music may have omitted results.');
  const notices = entries.filter(entry => entry?.messageRenderer);
  if (!notices.length) return;
  const hasRows = entries.some(entry => entry && (entry.musicResponsiveListItemRenderer ||
    entry.musicTwoRowItemRenderer || entry.musicCardShelfRenderer || entry.musicShelfRenderer ||
    entry.musicCarouselShelfRenderer || entry.gridRenderer || entry.musicPlaylistShelfRenderer));
  for (const {messageRenderer} of notices) {
    const text = core.textOf(messageRenderer.text).trim();
    const empty = noMatches(text);
    if (empty && messageRenderer.type !== 'ERROR' && search && !continuation && !hasRows) continue;
    // Unknown messages replacing results cannot prove the search was empty.
    // Do not infer a single artist from the first half of a failed search.
    if (messageRenderer.type === 'ERROR' || empty || !hasRows || !text ||
        /\b(?:error|failed|failure|unavailable|try again|something went wrong|unable to|could not|couldn.t|incomplete|not available|not loaded|cannot load)\b/i.test(text)) {
      if (search && continuation) throw problem('A message interrupted the next page of artist results. There may be more artists with this name.');
      if (search && hasRows) throw problem('YouTube Music reported a problem alongside artist results. The list may be incomplete.');
      if (search) throw problem('YouTube Music returned a message instead of a list of artists.');
      throw problem('A message interrupted the list of releases or tracks.');
    }
  }
}

function noMatches(text) {
  return /^no (?:results|matches)(?: found)?[.!]?$/i.test(text);
}

function searchSections(core, root) {
  const sections = root?.sectionListRenderer?.contents ?? [root];
  if (!Array.isArray(sections)) throw problem('YouTube Music omitted the artist search results.');
  const results = sections.flatMap(section => section?.itemSectionRenderer?.contents ?? [section]);
  checkMessages(core, results, true);
  if (!results.some(item => item?.musicCardShelfRenderer || item?.musicShelfRenderer ||
      noMatches(core.textOf(item?.messageRenderer?.text).trim())))
    throw problem('YouTube Music omitted the artist search results.');
  return results;
}

function catalogReader(ui, choices) {
  // A failure in an optional artist route must remain visible and retryable.
  // Some bookmarklet readers otherwise skip that route and return a partial list.
  async function post(endpoint, body, options) {
    let result;
    try {
      const id = body.browseId || '';
      if (!['browse', 'search'].includes(endpoint) || options?.write ||
          id === 'FEmusic_liked_playlists' ||
          (id.startsWith('VL') && await ui.db('imports.protected', {id: id.slice(2)}))) {
        throw Object.assign(problem('An artist link pointed back to the collection. Add Songs did not read it.'),
          {protected: true});
      }
      if (endpoint === 'search') reader.searchReply = null;
      result = await ui.post(endpoint, body, {...options, managedRetry: true});
      if (endpoint === 'search') reader.searchReply = result;
      if (result?.error) throw problem('YouTube Music returned an error instead of a catalog page.');
      if (failedRead(result)) throw problem('YouTube Music marked this request as unsuccessful.');
      const root = core.primary(result);
      const next = Boolean(body.continuation || options?.continuation);
      if (root && (endpoint !== 'search' || next)) {
        const sections = root.sectionListRenderer?.contents;
        checkMessages(core, Array.isArray(sections) ? sections : [root], endpoint === 'search', next);
      }
      return result;
    } catch (error) {
      if (result) ui.rejectedRead?.(result, error);
      if (error.canceled || error.fatal || error.nativeOperation || error.httpStatus === 401) {
        throw Object.assign(error, {fatal: true});
      }
      throw Object.assign(error, {fatal: true, retryCatalog: true});
    }
  }
  const reader = {post, rejected:ui.rejectedRead};
  const core = reader.core = makeCollectionImporterCore({
    post, pageRead: () => reader.pageRead?.(), loadChoices: () => choices,
    searchSections: root => searchSections(core, root),
    checkList: (items, endpoint, page) => checkMessages(core, items, endpoint === 'search', page > 0),
    previewFailure: error => ui.warn?.('An artist preview was unavailable. Add Songs kept the search matches.', {}, error)
  });
  return reader;
}

function artistSelection(core) {
  const known = new Map();
  return (profiles, extend, complete) => {
    // A later profile can join two groups, including a previously unselected
    // route. Revisit only the groups it touches until the last lookup.
    if (extend) {
      const prior = new Set(profiles.flatMap(p => p.aliases.map(id => known.get(id))).filter(Boolean));
      profiles = [...prior, ...profiles];
    } else known.clear();
    const index = core.indexArtistProfiles(profiles);
    const chosen = new Set(profiles.filter(p => p.use).map(p => index.get(p.id)));
    for (const [id, group] of index) {
      group.use = chosen.has(group);
      known.set(id, group);
    }
    // Even an excluded or undecided namesake makes a name alone ambiguous.
    const ambiguous = complete ? core.ambiguousCreditNames(index) : null;
    return [...chosen].map(p => ({
      ...p, creditNames: complete ? p.names.map(n => n.normalize('NFC').trim().replace(/\s+/gu, ' ').toLocaleLowerCase('en'))
        .filter(n => !ambiguous.has(n)) : []
    }));
  };
}

async function readRelease(reader, id) {
  const {core, post} = reader;
  const body = {browseId: id};
  const page = await post('browse', body);
  const album = core.parseAlbum(page);
  const result = {rows: [], albums: [], unreadableTracks: 0, tracksChecked: 0};
  if (!album.artist && !album.various) {
    throw problem('YouTube Music returned no album artist.');
  }
  // Keep the original credits until every name has been resolved. Someone
  // chosen later can share this album or make a text-only credit ambiguous.
  const root = page.contents?.twoColumnBrowseResultsRenderer?.secondaryContents || core.primary(page);
  let shelf = core.find(root, 'musicShelfRenderer')[0] || core.find(root, 'musicPlaylistShelfRenderer')[0];
  let reply = page;
  const header = core.find(page.header || core.primary(page), 'musicResponsiveHeaderRenderer')[0]
    || core.find(page.header, 'musicDetailHeaderRenderer')[0];
  const name = core.textOf(header?.title);
  result.title = name || id;
  const seen = new Set();
  try {
    for (;;) {
      if (!Array.isArray(shelf?.contents)) throw problem('The release has no readable track list.');
      checkMessages(core, shelf.contents, false);
      for (const item of shelf.contents) {
        if (item?.continuationItemRenderer || item?.messageRenderer) continue;
        result.tracksChecked++;
        let row;
        try {
          row = parseMusicRow(item?.musicResponsiveListItemRenderer);
        } catch {
          result.unreadableTracks++;
          continue;
        }
        if (!row.available) continue;
        const owner = album.various ? row.artists[0] : album.artist;
        if (!owner || !/^[\w-]{11}$/.test(row.id)) {
          result.unreadableTracks++;
          continue;
        }
        row.album = {id, name: name || row.album?.name || '', ...album};
        row.owner = owner;
        if (!row.artists.length && owner) row.artists = [owner];
        result.rows.push(row);
      }
      const next = core.nextPage(shelf, shelf.contents);
      if (!next) break;
      if (seen.has(next.token) || seen.size >= 10000) throw problem('The release repeated a page or did not finish.');
      seen.add(next.token);
      reply = next.mode === 'query' ? await post('browse', body, {continuation: next.token})
        : await post('browse', {continuation: next.token});
      shelf = core.continuationScope(reply, shelf.targetId, 'contents');
    }
  } catch (error) {
    if (reply && !error.fatal && !error.canceled) reader.rejected?.(reply, error);
    // Keep confirmed rows if a later page is still unavailable on the final attempt.
    throw Object.assign(error, {partial: result});
  }
  if (!result.rows.length && result.unreadableTracks)
    throw Object.assign(problem('The release has an unreadable track.'), {partial: result});
  const albums = new Set();
  for (const carousel of core.find(root, 'musicCarouselShelfRenderer')) {
    const title = core.textOf(carousel.header?.musicCarouselShelfBasicHeaderRenderer?.title);
    if (/^other versions$/i.test(title.trim()) || carousel.itemSize === 'COLLECTION_STYLE_ITEM_SIZE_MEDIUM') {
      for (const item of carousel.contents || []) core.albumCards(item, albums);
    }
  }
  result.albums = [...albums];
  result.missingLinks = albums.missingLinks || 0;
  result.linksChecked = albums.linksChecked || 0;
  return result;
}

async function resolve(reader, input, choices) {
  const {core} = reader;
  if (input.kind === 'channelId') {
    // A direct channel request overrides any saved exclusion for its name just this once.
    const artist = await core.resolveChannelId(input.value);
    return {profiles: [{...artist, use: true}]};
  }
  let profiles;
  try {
    profiles = await core.resolveArtist(input.value);
  } catch (error) {
    // The parser can reject a successful HTTP reply after the request ended.
    if (reader.searchReply && !error.canceled && (!error.fatal || error.retryCatalog))
      reader.rejected?.(reader.searchReply, error);
    throw error;
  } finally {
    reader.searchReply = null;
  }
  const key = input.value.toLocaleLowerCase('en');
  if (profiles.length === 1 && !choices.some(c => c.input.toLocaleLowerCase('en') === key)) {
    profiles[0].use = true;
  }
  return profiles.length ? {profiles} : {profiles: [], warning: input.value + ' — No exact artist match.'};
}

// Each finished input, artist route and release is a separate transaction.
// Give new work a turn before retrying anything that failed. The helper keeps
// the draft in the same account even if Firefox closes between attempts.
// Only the dashboard starts the writer. Tests and repair tools can also
// exercise the reader independently without editing a Music playlist.
export function addMissingSongs(ui, request, replace) {
  return scanArtists(ui, request, replace, {after: 0, refused: [], rejectedSongs: 0});
}

export async function scanArtists(ui, request, replace, writer) {
  const choices = await savedChoices(ui);
  const reader = catalogReader(ui, choices);
  const {core} = reader;
  let scan = request === undefined ? (await ui.db('imports.status')).scan
    : await ui.db('imports.start', {inputs: core.parseInputs(request), replace});
  if (!scan) throw problem('There is no unfinished Add Songs operation.');
  const job = scan.id;
  const now = () => ui.now?.() ?? Date.now();
  const failures = new Map();
  const priorAttempts = new Map();
  if (writer && scan.unfinished) {
    for (const issue of await localPages(ui, 'issues', job)) {
      if (!issue.skipped) priorAttempts.set(issue.stage + ':' + issue.item, Math.min(2, issue.failures || 0));
    }
  }
  const select = artistSelection(core);
  const byRoute = new Map();
  let releaseCursor = 0, canWrite = false, sinceBatch = 0, lastFlush, pass = 0;
  let artistName = '', notedOmissions = false, notedNames = false;
  async function flush(force = false) {
    if (!canWrite || !scan.remaining || writer.blocked) return;
    if (!force && lastFlush !== undefined && scan.remaining < 50 && sinceBatch < 12 && now() - lastFlush < 10000) return;
    scan = await sendBatches(ui, scan, writer, 1);
    lastFlush = now();
    sinceBatch = 0;
    reportScan();
  }
  const reasons = {
    input: 'Add Songs could not finish looking up a requested artist.',
    artist: 'Add Songs could not read the list of releases for an artist.',
    release: 'Add Songs could not finish reading a release.'
  };
  const explanations = {
    protected: 'An artist link pointed to your collection. Add Songs did not read it.',
    unavailable: 'YouTube Music did not provide access to this page.',
    temporary: 'YouTube Music could not return this page.',
    unreadable: 'The page was missing information or could not be read.'
  };

  function reportScan() {
    if (scan.streaming) reportAdditions(ui, scan);
    else ui.tally?.(scan);
    ui.progress?.({
      'Names and channel IDs requested': scan.requested, 'Names and channel IDs processed': scan.resolved,
      'Artists read': scan.artistsRead, 'Releases found': scan.releases,
      'Releases read': scan.releasesRead, 'Distinct songs found': scan.found,
      'Artist and release attempts': scan.attempts, 'Artist and release reads recovered': scan.recovered,
      'Artist and release reads skipped': scan.skipped, 'Unfinished artist and release reads': scan.unfinished,
      'Artist choices needed': scan.undecided, 'Release links missing': scan.missingLinks || 0,
      'Release links checked': scan.linksChecked || 0, 'Tracks checked': scan.tracksChecked || 0,
      'Unreadable tracks': scan.unreadableTracks || 0, 'Releases skipped': scan.releasesSkipped || 0
    });
  }

  async function stage(stage, item, label, load, {partialAlbums, directChannel} = {}) {
    const key = stage + ':' + item;
    const previous = failures.get(key);
    if (previous && (!previous.due || previous.pass === pass)) return;
    await ui.checkpoint();
    if (previous || priorAttempts.has(key)) ui.report('Retrying ' + label + '.');
    let result;
    try {
      result = await load();
      if (result.warning) ui.warn?.('YouTube Music found no exact match for a requested artist name.');
    } catch (error) {
      if (error.canceled || (error.fatal && !error.retryCatalog)) throw error;
      const status = error.httpStatus;
      if (directChannel && ([404, 410].includes(status) ||
          /No identifiable YouTube Music artist profile|Channel ID not found/.test(error.message))) {
        result = {profiles: [], warning: label + ' — No artist profile was found.'};
        ui.warn?.('Add Songs skipped a requested artist whose profile could not be found.', {}, error);
      } else {
        const attempt = (previous?.attempt || priorAttempts.get(key) || 0) + 1;
        const reason = error.protected ? 'protected' : [400, 403, 404, 410].includes(status) ? 'unavailable'
          : status || error.retryable ? 'temporary' : 'unreadable';
        // The connection handles service-wide waits. These two later attempts
        // are for this item alone, with no second set of short network retries.
        const partialCatalog = writer && stage === 'artist' && reason === 'unreadable';
        const retry = !partialCatalog && attempt < 3 && !['protected', 'unavailable'].includes(reason);
        const due = retry ? now() + (attempt === 1 ? 1000 : 3000) + Math.floor(Math.random() * 250) : 0;
        failures.set(key, {attempt, due, pass});
        const detail = stage === 'input' && messages.has(error.message) ? error.message : explanations[reason];
        result = {error: label + ' — ' + detail, due, reason, httpStatus: status};
        if (partialAlbums) result.albums = [...partialAlbums];
        // A failed lookup is not a completed search with zero matches.
        // Keep the previous queue and let the reader retry this name later.
        const onlyLookup = writer && stage === 'input' && scan.requested === 1;
        if (writer && !retry && !onlyLookup) {
          result = {albums: [], rows: [], profiles: [], ...error.partial, ...result,
            missingLinks: partialAlbums?.missingLinks || 0, linksChecked: partialAlbums?.linksChecked || 0,
            warning: result.error};
          delete result.error;
        }
        if (!previous || writer) ui.warn?.(reasons[stage], {}, error);
        if (result.error) ui.record?.(result.error + (retry ? ' Add Songs will try again automatically.' :
          onlyLookup ? ' Add Songs stopped trying automatically.' : ' Add Songs will keep the other results.'));
      }
    }
    if (!result.error) failures.delete(key);
    if (result.warning) ui.record?.(result.warning);
    if (result.missingLinks || result.unreadableTracks) {
      if (!notedOmissions)
        ui.warn?.('Add Songs kept the readable entries and skipped individual missing links or tracks.');
      notedOmissions = true;
      if (result.missingLinks) ui.record?.(label + ' · Missing release links: ' + format(result.missingLinks) + '.');
      if (result.unreadableTracks) ui.record?.(label + ' · Unreadable tracks: ' + format(result.unreadableTracks) + '.');
    }
    if (stage === 'input') ui.activity?.('Saving the lookup result for ' + label + '…');
    scan = await ui.db('imports.stage', {job, stage, item, ...result});
    if (stage === 'artist' && !result.error) {
      ui.report('Finished checking ' + label + ' · ' + format(scan.artistsRead + scan.artistsPartial) +
        ' of ' + format(scan.matched) + (scan.matched === 1 ? ' artist processed.' : ' artists processed.'));
    }
    if (stage === 'release' && !result.error) {
      if (scan.deferredNames && !notedNames) {
        notedNames = true;
        ui.report('Some credits list only a name. Add Songs will check those credits after the last artist lookup.');
      }
      const title = result.title && result.title !== item ? result.title + ' (' + item + ')' : item;
      const outcome = result.warning ? (result.rows.length ? 'Kept partial results for ' : 'Skipped ') : 'Read ';
      const summary = outcome + title + ' · ' + format(result.rows.length) +
        (result.rows.length === 1 ? ' usable track · ' : ' usable tracks · ') +
        songCount(scan.newlyFound) + ' new to this request.';
      if (result.warning) ui.record?.(summary);
      else ui.report(summary);
    }
    reportScan();
    while (core.artistPages.size > 128) core.artistPages.delete(core.artistPages.keys().next().value);
    return result;
  }

  async function readArtists(profiles, extend = false) {
    const artists = select(profiles, extend, scan.resolved === scan.requested);
    const groups = artists.map(({id, name, aliases, routes, creditNames}) => {
      for (const route of routes) byRoute.set(route, name);
      return {id, aliases, routes, creditNames};
    });
    for (let after = ''; ; ) {
      await ui.checkpoint();
      ui.activity?.('Checking the selected artists against saved releases…');
      const pending = await ui.db('imports.artists', {job, groups: after ? undefined : groups, after, extend});
      if (!after && writer) {
        if (scan.found && !scan.streaming) ui.report('Checking ' + songCount(scan.found) + ' saved on this computer for copies.');
        const held = scan.deferredNames || 0;
        const found = scan.found;
        scan = await ui.db('imports.stream', {job});
        if (held && !scan.deferredNames)
          ui.report('Checked the credits that listed only an artist name against the full list of artists.');
        if (scan.found > found)
          ui.report('Matched ' + songCount(scan.found - found) + ' from releases already read.');
        ui.progress?.({'Artists selected': scan.matched});
        reportScan();
        await flush(true);
        // Resume a page already saved before an interruption, including 3.x drafts.
        await readReleases();
      }
      if (!pending.length) break;
      for (const channel of pending) {
        after = channel;
        if (failures.get('artist:' + channel)?.pass === pass) continue;
        const name = byRoute.get(channel);
        if (!name) throw problem('The selected artist has changed. Start a new Add Songs operation.');
        const albums = new Set();
        artistName = name;
        // Never reinterpret a failed database operation or an uncertain
        // playlist edit as a missing catalog page.
        if (writer) reader.pageRead = async () => {
          if (!albums.size) return;
          try {
            const previous = scan.releases;
            scan = await ui.db('imports.discover', {job, channel, albums: [...albums]});
            albums.clear();
            const count = scan.releases - previous;
            if (count) {
              ui.report(name + ' · Found ' + format(count) + (count === 1 ? ' new release.' : ' new releases.'));
              reportScan();
              await readReleases();
            }
          } catch (error) {
            throw Object.assign(error, {fatal: true, retryCatalog: false});
          }
        };
        try {
          await stage('artist', channel, name, async () => {
            ui.report('Reading releases for ' + name + '.');
            await core.artistCatalog({id: channel}, albums);
            return {albums: [...albums], missingLinks: albums.missingLinks || 0, linksChecked: albums.linksChecked || 0};
          }, {partialAlbums: albums});
        } finally {
          reader.pageRead = null;
        }
        if (writer) {
          await readReleases();
          await flush(true);
        }
        artistName = '';
        core.artistPages.delete(channel);
      }
    }
  }

  async function readReleases() {
    for (;;) {
      const releases = await ui.db('imports.releases', {job, after: releaseCursor});
      if (!releases.length) break;
      releaseCursor = releases.at(-1).serial;
      while (releases.length) {
        await ui.checkpoint();
        // Read at most three releases at once. Settle every read before
        // reserving a write, even if a sibling was canceled.
        const group = releases.splice(0, writer && !scan.releasesRead ? 1 : 3);
        const results = await Promise.allSettled(group.map(({album}) =>
          stage('release', album, album, () => {
            ui.report('Reading ' + album + (artistName ? ' for ' + artistName : '') + '.');
            return readRelease(reader, album);
          })));
        const stopped = results.find(w => w.status === 'rejected');
        if (stopped) throw stopped.reason;
        sinceBatch += group.length;
        await flush();
      }
    }
  }

  reportScan();
  if (scan.firstFailure) {
    // Keep an earlier cause for the next report without turning a clean
    // recovery into a new warning. Never include a private artist label.
    const {stage, reason, httpStatus} = scan.firstFailure;
    if (Object.hasOwn(reasons, stage) && Object.hasOwn(explanations, reason))
      ui.progress?.({earlierArtistRead:reasons[stage], earlierArtistError:explanations[reason],
        'HTTP status of the first failed artist or release read':httpStatus});
  }
  if (!scan.finishedReading) {
    const inputs = await localPages(ui, 'inputs', job);
    const knownProfiles = () => inputs.flatMap(input => input.profiles || []);
    if (writer) {
      const status = await ui.db('imports.status');
      canWrite = status.canAdd && !status.pending;
    }
    for (;;) {
      pass++;
      releaseCursor = 0;
      // On restart, use the saved profiles, releases and queue before another
      // lookup. On a retry pass, give unfinished catalogs another turn.
      if (writer && scan.resolved) await readArtists(knownProfiles());
      for (const input of inputs) {
        if (input.profiles) continue;
        const result = await stage('input', input.index, input.value, () => {
          ui.report('Looking up ' + input.value + ' (' + format(input.index + 1) + ' of ' + format(scan.requested) + ')');
          return resolve(reader, input, choices);
        }, {directChannel: input.kind === 'channelId'});
        if (!result?.profiles) continue;
        input.profiles = result.profiles;
        if (writer) {
          if (scan.resolved === scan.requested) await readArtists(knownProfiles());
          else if (result.profiles.length) await readArtists(result.profiles, true);
        }
      }
      if (!writer) await readArtists(knownProfiles());
      if (writer && scan.requested === 1 && !scan.resolved && failures.get('input:0')?.due === 0) {
        ui.unfinished?.();
        ui.report('Add Songs could not finish the artist lookup. No songs were added. Choose Resume Add Songs to retry ' +
          'or Discard unfinished operation to enter another name or channel ID.');
        return null;
      }
      await readReleases();
      await flush(true);
      let next = 0;
      for (const {due} of failures.values()) next = Math.max(next, due);
      if (!next) break;
      const wait = Math.max(0, next - now());
      if (wait) {
        const seconds = Math.ceil(wait / 1000);
        ui.report('Retrying unfinished pages in ' + seconds + (seconds === 1 ? ' second.' : ' seconds.'));
        ui.progress?.({'Artist retry wait (ms)': wait});
        await ui.delay?.(wait);
      }
    }
    scan = (await ui.db('imports.status')).scan;
    reportScan();
    if (failures.size || scan.undecided) {
      const action = scan.undecided ? 'Choose the artists to include and select Save choices and continue.'
        : 'Choose Resume Add Songs to continue.';
      ui.report('Progress saved. ' + format(scan.found) + ' distinct songs so far. ' +
        format(failures.size) + ' reads unfinished. ' + format(scan.undecided) + ' choices left. ' + action);
      return null;
    }
  }
  await ui.checkpoint();
  ui.activity?.('Saving the completed scan and replacing the previous list of songs…');
  const last = await ui.db('imports.finish', {job});
  if (!last) {
    ui.report('Add Songs saved the new results. Check the previous edit in Add Songs, then choose Resume Add Songs.');
    return null;
  }
  reportAdditions(ui, last);
  ui.report('Add Songs saved the results. ' + songCount(last.remaining) + ' to add.');
  return writer ? addFromCatalog(ui, last.id, writer) : last;
}

function reportAdditions(ui, last) {
  ui.tally?.(last);
  ui.progress?.({
    'Songs already in the collection': last.existing, 'Songs added': last.added,
    'Songs left to add': last.remaining, 'Playlists created': last.created
  });
}

function songCount(count) {
  return format(count) + (count === 1 ? ' song' : ' songs');
}

function readTokens(response, ids) {
  if (response?.status !== 'STATUS_SUCCEEDED') throw problem('YouTube Music did not confirm the additions.');
  const tokens = {};
  const results = response.playlistEditResults;
  if (results === undefined) return tokens;
  if (!Array.isArray(results) || results.length !== ids.length) {
    throw problem('YouTube Music returned an incomplete list of added songs.');
  }
  for (const result of results) {
    const added = result?.playlistEditVideoAddedResultData;
    if (!added || !ids.includes(added.videoId) || Object.hasOwn(tokens, added.videoId)) {
      throw problem('The songs returned by YouTube Music differ from this batch.');
    }
    tokens[added.videoId] = added.setVideoId;
  }
  return Object.fromEntries(Object.entries(tokens).filter(([, token]) => token));
}

function additionCoverage(status) {
  if (!status.canAdd) return '';
  if (!status.initialized || status.incompleteList)
    return 'Add Songs checks for copies in the playlists saved on this computer. ' +
      'YouTube Music may have more numbered playlists.';
  if (status.hasRefresh)
    return 'The collection refresh is unfinished. Add Songs uses the last saved copy of each playlist.';
  return '';
}

function waitingForCollection(status) {
  if (status.restoreReview) return status.hasRefresh ?
    'YouTube Music may have changed since the backup. In Collection, resume or end the refresh to see which playlists to check.' :
    'In Collection, select the playlists marked Check after restore and choose Refresh selected playlists.';
  if (status.hasRefresh)
    return 'Some playlists have never been read. In Collection, choose Resume refresh to check for existing songs.';
  if (!status.initialized)
    return 'In Collection, choose Refresh entire collection so Add Songs can check for existing songs.';
  return 'In Collection, choose Read all unread playlists so Add Songs can check for existing songs.';
}

export async function addFromCatalog(ui, job, writer = {after: 0, refused: [], rejectedSongs: 0}) {
  await ui.checkpoint();
  const status = await ui.db('imports.status');
  if (status.last?.id !== job) throw problem('This artist request has changed. Check the latest scan in Add Songs.');
  reportAdditions(ui, status.last);
  if (!status.canAdd && status.last.remaining && !status.pending) {
    ui.warn?.('Add Songs saved the artist scan and delayed additions until it can check for existing songs.');
    ui.report(waitingForCollection(status) + ' Then choose Resume additions in Add Songs.');
    return status.last;
  }
  return sendBatches(ui, status.last, writer, Infinity);
}

async function sendBatches(ui, request, writer, limit) {
  const job = request.id;
  const {refused} = writer;
  for (;;) {
    await ui.checkpoint();
    // The helper commits the destination and exact batch before sending them
    // to Firefox. Losing a response must never produce an automatic replay.
    const pending = await ui.db('imports.prepare', {job, after: writer.after, refused});
    if (!pending) {
      const status = await ui.db('imports.status');
      const last = status.scan?.id === job ? status.scan : status.last;
      if (limit !== Infinity) {
        writer.blocked = Boolean(refused.length && writer.refusal && last.remaining);
        return last;
      }
      const {refusal} = writer;
      reportAdditions(ui, last);
      if (refusal) {
        const access = [403,404,410].includes(refusal.httpStatus) ?
          ' Check that the last destination is still editable in YouTube Music.' : '';
        refusal.message = 'YouTube Music refused the last group of songs (HTTP ' + refusal.httpStatus + '). ' +
          'Add Songs saved the results and kept ' + songCount(last.remaining) + ' in the queue.' + access +
          (last.remaining && status.canAdd ? ' Choose Resume additions to try again.' : '');
        throw refusal;
      }
      ui.report('MMRPGS added ' + songCount(last.added) + ' and found ' + songCount(last.existing) +
        ' already in the collection.' +
        (last.artistsPartial ? ' MMRPGS could read only part of ' + format(last.artistsPartial) +
          (last.artistsPartial === 1 ? ' artist’s catalog.' : ' artists’ catalogs.') : '') +
        (last.skipped ? ' It skipped ' + format(last.skipped) +
          (last.skipped === 1 ? ' name, artist page or release.' : ' names, artist pages or releases.') : '') +
        (last.remaining ?
          ' Choose Resume additions to continue with the remaining ' + songCount(last.remaining) + '.' : ''));
      return last;
    }
    if (writer.refusal) {
      ui.warn?.('YouTube Music refused a batch. Add Songs saved those songs for later and is trying other songs.',
        {'Songs refused': writer.rejectedSongs}, writer.refusal);
      writer.refusal = null;
    }
    const reference = {job, token: pending.token};
    const creating = pending.kind === 'create';
    ui.progress?.({'Songs in the latest batch': creating ? 0 : pending.ids.length});
    ui.report(creating ? 'Creating ' + pending.title :
      'Adding ' + songCount(pending.ids.length) + ' to ' + pending.title + ' (' + pending.id.slice(-8) + ')');
    let response;
    ui.progress?.({'Edits needing verification': 1});
    try {
      response = creating
        ? await ui.post('playlist/create', {title: pending.title, description: 'Alfredo collection', privacyStatus: 'PRIVATE'},
          {write: true})
        : await ui.post('browse/edit_playlist', {playlistId: pending.id, actions: pending.ids.map(addedVideoId =>
          ({action: 'ACTION_ADD_VIDEO', addedVideoId}))}, {write: true});
    } catch (error) {
      if (!error.unsent && !error.definite && ![400, 401, 403, 404, 410, 413, 429].includes(error.httpStatus))
        throw error;
      await ui.db('imports.rejected', reference);
      ui.progress?.({'Edits needing verification': 0});
      if (creating && error.definite && error.httpStatus && !error.fatal && !error.unsent && !error.canceled)
        error.message = 'YouTube Music refused to create the playlist (HTTP ' + error.httpStatus + '). ' +
          'Your progress is saved. Choose ' + (request.streaming ? 'Resume Add Songs' : 'Resume additions') +
          (request.streaming ? ' to try again.' : ' to try again or Use a playlist you created manually.');
      if (creating || error.unsent || error.fatal || error.canceled ||
          ![400, 403, 404, 410, 413].includes(error.httpStatus)) throw error;
      // Only a definite refusal leaves capacity and membership known. Move
      // past these songs without resending them, even to another playlist.
      if ([403, 404, 410].includes(error.httpStatus)) refused.push(pending.id);
      writer.after = pending.through;
      writer.rejectedSongs += pending.ids.length;
      ui.progress?.({'Songs refused': writer.rejectedSongs});
      writer.refusal = error;
      continue;
    }
    if (response && editProblem(response))
      throw problem('YouTube Music reported a problem with this edit. Check the saved request in Add Songs.');
    if (creating && (!response?.playlistId || (response.status && response.status !== 'STATUS_SUCCEEDED')))
      throw problem('YouTube Music did not confirm the new playlist address. Look in your library before trying again.');
    if (!creating && response?.playlistId !== undefined && response.playlistId !== pending.id)
      throw problem('YouTube Music replied about another playlist. Use Check this playlist to verify the additions.');
    const data = creating ? {id: response.playlistId} : {tokens: readTokens(response, pending.ids)};
    const last = await ui.db('imports.confirm', {...reference, ...data});
    ui.progress?.({'Edits needing verification': 0});
    reportAdditions(ui, last);
    const missing = creating ? 0 : pending.ids.length - Object.keys(data.tokens).length;
    if (missing > 0) {
      ui.warn?.('YouTube Music confirmed the additions but omitted some playlist entry IDs.', {
        'Entries without IDs in this batch': missing
      });
    }
    ui.report(creating ? 'Created ' + pending.title + '.' :
      'YouTube Music confirmed ' + songCount(pending.ids.length) + ' in ' + pending.title +
      '. ' + format(last.remaining) + ' waiting to be added.');
    if (!creating && --limit === 0) return last;
  }
}

export async function checkSavedAdditions(ui, last, pending) {
  const current = await ui.db('imports.status');
  if (current.pending?.job !== last.id || !current.pending || current.pending.token !== pending.token ||
      pending.kind !== 'add' || current.pending.id !== pending.id)
    throw problem('This addition has changed. Check the current destination in Add Songs.');
  ui.progress?.({'Edits needing verification': 1});
  await ui.refreshPlaylist(pending.id);
  const next = await ui.db('imports.resolve', {job: last.id, token: pending.token, id: pending.id});
  ui.progress?.({'Edits needing verification': 0});
  reportAdditions(ui, next);
  const found = next.added - last.added;
  if (found < pending.ids.length) ui.warn?.('The playlist did not contain every song from the last batch.', {
    'Songs missing from the batch': pending.ids.length - found
  });
  const status = await ui.db('imports.status');
  const result = pending.ids.length === 1 ?
    (found ? 'The song is in this playlist.' : 'The song is missing from this playlist.') :
    'MMRPGS found ' + format(found) + ' of the ' + pending.ids.length + ' songs in the last batch.';
  ui.report(result + ' ' + songCount(next.remaining) + ' left to add.' +
    (status.scan?.id === last.id ? ' Choose Resume Add Songs to continue.' :
      next.remaining ? ' ' + (status.canAdd ? 'Choose Resume additions to continue.' : waitingForCollection(status)) : ''));
}

export function mountImports(application) {
  const monitor = createImportProgress(application.el);
  const ui = Object.create(application);
  ui.tally = monitor.tally;
  const section = ui.section('imports');
  const el = ui.el;
  const card = (...children) => el('div', {class: 'card stack'}, ...children);
  const row = (...children) => el('div', {class: 'row'}, ...children);
  const button = (label, action, style = '') =>
    el('button', {class: style, 'data-run': true, onclick: () => ui.run(label, action)}, label);
  const artistLink = (id, name) =>
    el('a', {href: 'https://music.youtube.com/channel/' + encodeURIComponent(id), target: '_blank', rel: 'noopener'}, name);
  const draft = el('div', {class: 'stack'});
  const saved = el('div', {class: 'stack'});
  const controls = el('div', {class: 'stack'});
  const request = el('textarea', {rows: 4, id: 'import-artists', placeholder: 'Count Basie, "Earth, Wind & Fire"'});
  const lookup = el('details', {}, el('summary', {}, 'Saved artist choices'));
  const preferences = el('div', {class: 'stack'});
  lookup.append(preferences);
  section.append(monitor.panel, draft, saved, controls, lookup);
  function runImport(action) {
    ui.watch(monitor);
    return action();
  }
  let generation = 0;

  async function begin(last) {
    if (last?.remaining && !await ui.confirm('Once the new scan finishes and any unconfirmed edit is resolved, ' +
        'the new list will replace the ' + format(last.remaining) + ' songs waiting to be added. ' +
        'Add Songs may begin adding songs while reading releases. Songs already added will stay. Start a new Add Songs operation?')) return;
    await runImport(() => addMissingSongs(ui, request.value, last?.id));
  }

  function panelSummary(container, scan) {
    container.append(el('p', {}, 'Incomplete artist catalogs: ' + format(scan.artistsPartial || 0) +
      '. Missing release links: ' + format(scan.missingLinks || 0) + '. Releases skipped: ' +
      format(scan.releasesSkipped || 0) + ' of ' + format(scan.releases) +
      '. Unreadable tracks: ' + format(scan.unreadableTracks || 0) + '.'));
  }

  function messages(container, issues, scan) {
    if (scan.missingLinks || scan.unreadableTracks || scan.artistsPartial || scan.releasesSkipped) {
      panelSummary(container, scan);
    }
    if (scan.recovered || scan.skipped || issues.length) {
      container.append(el('p', {}, 'Recovered on retry: ' + format(scan.recovered || 0) +
        '. Skipped names, artist pages or releases: ' + format(scan.skipped || 0) + '.'));
    }
    if (!issues.length) return;
    const details = el('details', {}, el('summary', {}, 'Read problems and skipped items (' + format(issues.length) + ')'));
    for (const issue of issues) {
      details.append(el('p', {}, (issue.skipped ? 'Skipped. ' : 'Needs a retry. ') + issue.detail +
        (issue.failures ? ' Add Songs tried ' + format(issue.failures) +
          (issue.failures === 1 ? ' time.' : ' times.') : '')));
    }
    container.append(details);
  }

  function scanCard(scan, inputs, issues, pending) {
    const job = scan.id;
    const panel = card(el('h2', {}, scan.finishedReading ? 'New results ready' : 'Unfinished Add Songs operation'),
      el('p', {}, format(scan.resolved) + ' of ' + format(scan.requested) + ' names and IDs processed. ' +
          format(scan.artistsRead) + ' artists and ' + format(scan.releasesRead) + ' releases read. ' +
          format(scan.found) + ' distinct songs saved' + (scan.finishedReading ? '.' : ' so far.')));
    if (scan.streaming) {
      panel.append(el('p', {}, format(scan.existing) + ' already in the collection · ' +
        format(scan.added) + ' added · ' + format(scan.remaining) + ' waiting to be added.'));
      if (pending?.job === job) verifyEdit(panel, scan, pending);
      else if (scan.remaining && !pending) panel.append(el('details', {},
        el('summary', {}, 'Use a playlist you created manually'), adopt(job, null)));
    }
    if (scan.finishedReading) {
      panel.append(el('p', {}, pending ?
        'Check the previous edit below. MMRPGS will keep both scans until you decide which songs to add.' :
        'Choose Resume Add Songs to use these songs. MMRPGS will replace the previous list without reading these artists again.'));
      if (scan.found) panel.append(savedSongs(scan));
    }
    const decisions = [];
    if (scan.undecided) {
      panel.append(el('p', {}, 'Choose which artists to include. Your choices apply to future searches by name.'));
      for (const input of inputs) {
        for (const p of input.profiles || []) {
          if (typeof p.use === 'boolean') continue;
          const choice = el('select', {'aria-label': 'Choice for ' + p.name + ' ' + p.id},
            el('option', {value: ''}, 'Decide later'), el('option', {value: 'yes'}, 'Include'),
            el('option', {value: 'no'}, 'Exclude'));
          panel.append(row(choice, artistLink(p.id, p.name), el('small', {}, p.id),
            p.previewFailed ? 'YouTube Music could not show this artist’s releases.' : (p.samples || []).join(' · ')));
          decisions.push({index: input.index, id: p.id, choice});
        }
      }
    }
    messages(panel, issues, scan);
    async function resume() {
      const chosen = decisions.filter(d => d.choice.value).map(d => ({
        index: d.index, id: d.id, use: d.choice.value === 'yes'
      }));
      if (chosen.length) await ui.db('imports.choose', {job, decisions: chosen});
      await runImport(() => addMissingSongs(ui));
    }
    const actions = row();
    if (pending?.job !== job) {
      if (!scan.finishedReading || !pending) {
        actions.append(button(scan.undecided ? 'Save choices and continue' : 'Resume Add Songs', resume, 'primary'));
      }
      actions.append(button(scan.finishedReading ? 'Discard new results' : 'Discard unfinished operation', async () => {
        if (await ui.confirm('Discard this Add Songs operation and its waiting songs? MMRPGS will keep the songs already added and the results of your previous request.')) {
          await ui.db('imports.discard', {job});
          ui.report('Add Songs operation discarded. Songs already added remain in your collection.');
        }
      }, 'danger'));
    }
    panel.append(actions);
    return panel;
  }

  function adopt(job, pending) {
    const address = el('input', {type: 'text', placeholder: 'Playlist URL or ID', 'aria-label': 'Playlist URL or ID'});
    return row(address, button('Read and use this playlist', async () => {
      const id = playlistId(address.value);
      await ui.refreshPlaylist(id, {forAdditions: true, number: pending?.number});
      if (pending) {
        await ui.db('imports.resolve', {job, token: pending.token, id});
      } else {
        await ui.db('imports.use', {job, id});
      }
      const status = await ui.db('imports.status');
      const next = status.scan?.id === job ? ' Choose Resume Add Songs to continue.' :
        status.last?.id !== job || !status.last.remaining ? '' :
          status.canAdd ? ' Choose Resume additions to continue.' : ' ' + waitingForCollection(status);
      ui.report('Destination saved.' + next);
    }));
  }

  function savedSongs(last) {
    const body = el('tbody');
    const range = el('span', {class: 'number'});
    const previous = el('button', {disabled: true}, 'Previous');
    const next = el('button', {disabled: true}, 'Next');
    const table = el('table', {},
      el('thead', {}, el('tr', {}, ['Song', 'Artist', 'Status'].map(h => el('th', {}, h)))), body);
    const details = el('details', {}, el('summary', {}, 'Songs found in this scan'),
      row(previous, range, next), el('div', {class: 'scroll'}, table));
    const states = {existing: 'Already in collection', added: 'Added',
      missing: last.finishedReading ? 'Awaiting comparison' : 'Waiting to be added'};
    let offset = 0;
    async function read(start) {
      previous.disabled = next.disabled = true;
      range.textContent = 'Reading saved songs…';
      try {
        const page = await ui.db('imports.tracks', {job: last.id, offset: start});
        offset = start;
        body.replaceChildren(...page.map(track => el('tr', {},
          el('td', {}, el('a', {href: 'https://music.youtube.com/watch?v=' + encodeURIComponent(track.id),
            target: '_blank', rel: 'noopener'}, track.title || track.id)),
          el('td', {}, track.artists.map(artist => artist.name).join(', ')),
          el('td', {}, states[track.state]))));
        range.textContent = format(offset + 1) + '–' + format(offset + page.length) + ' of ' + format(last.found);
        previous.disabled = !offset;
        next.disabled = offset + page.length >= last.found;
      } catch (error) {
        range.textContent = error.message;
        ui.error?.(error);
      }
    }
    previous.onclick = () => read(Math.max(0, offset - 50));
    next.onclick = () => read(offset + 50);
    details.ontoggle = () => {
      if (details.open && !body.childElementCount) read(0);
    };
    return details;
  }

  function verifyEdit(panel, last, pending) {
    const job = last.id;
    if (pending?.kind === 'add') {
      panel.append(el('p', {}, 'YouTube Music may have accepted the last batch. Choose Check this playlist to read only ' +
        pending.title + ' (' + pending.id.slice(-8) + '). MMRPGS will report how many songs arrived. ' +
        'It will wait for you to resume before sending any more songs.'),
        row(button('Check this playlist', () => checkSavedAdditions(ui, last, pending), 'primary')));
    } else if (pending?.kind === 'create') {
      panel.append(el('p', {}, 'YouTube Music may already have created ' + pending.title +
        '. Look in your YouTube Music library. If you find the new playlist, open it and paste its address below. ' +
        'Choose No playlist was created only after checking that the new playlist is missing.'),
        adopt(job, pending), row(button('No playlist was created', async () => {
          if (!await ui.confirm('Have you checked that ' + pending.title +
              ' was never created? Resuming may otherwise create a second playlist with the same name.')) return;
          await ui.db('imports.rejected', {job, token: pending.token});
          const current = await ui.db('imports.status');
          ui.report('The creation attempt has been cleared. ' +
            (current.scan?.id === job ? 'Choose Resume Add Songs to continue.' : current.canAdd ? 'Choose Resume additions to try again.' : waitingForCollection(current)));
        })));
    }
  }

  function lastCard(status, inputs, issues) {
    const {last, pending, destination} = status;
    const job = last.id;
    const panel = card(el('h2', {}, status.scan?.finishedReading ? 'Previous artist scan' : 'Last completed artist scan'),
      el('p', {class: 'number'}, 'Add Songs checked ' + format(last.requested) +
        (last.requested === 1 ? ' name or channel ID' : ' names and channel IDs') + ', matched ' +
        format(last.matched) + (last.matched === 1 ? ' artist' : ' artists') + ' and found ' +
        format(last.found) + (last.found === 1 ? ' distinct song.' : ' distinct songs.')),
      row(el('span', {}, format(last.existing) + ' already in the collection'),
          el('span', {}, format(last.added) + ' added'),
          el('strong', {}, format(last.remaining) + ' remaining')));
    if (destination) {
      panel.append(row('Last destination',
        el('a', {href: 'https://music.youtube.com/playlist?list=' + encodeURIComponent(destination.id),
          target: '_blank', rel: 'noopener'}, destination.title), el('small', {}, destination.id)));
    }
    messages(panel, issues, last);
    if (status.scan && additionCoverage(status)) panel.append(el('p', {}, additionCoverage(status)));
    if (pending?.job === job) {
      verifyEdit(panel, last, pending);
    } else if (pending) {
      panel.append(el('p', {}, 'Check the unconfirmed edit in the current request before adding more songs.'));
    } else if (last.remaining && !status.canAdd) {
      panel.append(el('p', {}, waitingForCollection(status) + ' Then choose Resume additions here.'));
    } else if (last.remaining) {
      panel.append(row(button('Resume additions', () => runImport(() => addFromCatalog(ui, job)), 'primary')),
        el('details', {}, el('summary', {}, 'Use a playlist you created manually'),
          el('p', {}, 'Choose a numbered, editable collection playlist with at least 500 free slots.'),
          adopt(job, null)));
    }
    const description = el('details', {}, el('summary', {}, 'Names, channel IDs and selected artists'));
    for (const entry of inputs) {
      const artists = (entry.profiles || []).filter(p => p.use).map(p => artistLink(p.id, p.name));
      description.append(row(entry.value, ...(artists.length ? artists : ['No artist selected'])));
    }
    panel.append(description);
    if (last.found) panel.append(savedSongs(last));
    return panel;
  }

  ui.onRefresh(async () => {
    if (ui.active() !== 'imports') return;
    const current = ++generation;
    const status = await ui.db('imports.status');
    const {scan, last} = status;
    const detail = (job, op) => job ? localPages(ui, op, job.id) : [];
    const [activeInputs, activeIssues, lastInputs, lastIssues, choices] = await Promise.all([
      detail(scan, 'inputs'), detail(scan, 'issues'), detail(last, 'inputs'), detail(last, 'issues'), savedChoices(ui)
    ]);
    if (current !== generation) return;
    draft.replaceChildren();
    controls.replaceChildren();
    saved.replaceChildren();
    draft.hidden = !scan;
    controls.hidden = Boolean(scan);
    saved.hidden = !last;
    if (scan) draft.append(scanCard(scan, activeInputs, activeIssues, status.pending));
    if (last) saved.append(lastCard(status, lastInputs, lastIssues));
    if (!scan) controls.append(card(
      ...(additionCoverage(status) ? [el('p', {}, additionCoverage(status))] : []),
      ...(!status.canAdd ? [el('p', {}, 'You can read and save artists now. MMRPGS will wait to add songs ' +
        'until it can check every known playlist for copies.')] : []),
      ...(status.pending ? [el('p', {}, 'You can read new artists before checking the previous addition. ' +
        'MMRPGS will keep both results until you resolve the previous edit.')] : []),
      el('label', {for: request.id}, 'Artist names or YouTube channel IDs'), request,
      el('p', {class: 'muted'}, 'Separate entries with commas or line breaks. Quote names containing commas. ' +
        'Paste channel IDs without quotes. Add Songs can start adding songs as soon as it identifies the first artist. ' +
        'It checks credits that give only a name after looking up all the artists.'),
      row(button('Add missing songs', () => begin(last), 'primary'))));
    lookup.hidden = !choices.length || Boolean(scan);
    preferences.replaceChildren();
    for (const entry of choices) {
      const actions = row(el('strong', {}, entry.input));
      for (const choice of entry.decisions) {
        actions.append(artistLink(choice.id, (choice.use ? 'Include ' : 'Exclude ') + choice.id));
      }
      actions.append(button('Forget choices for this name', async () => {
        if (!await ui.confirm('Forget the saved selections and exclusions for “' + entry.input +
          '”? Songs already added will stay.')) return;
        await ui.db('imports.forget', {name: entry.input});
        ui.report('Cleared the saved choices for ' + entry.input + '.');
      }));
      preferences.append(actions);
    }
    if (choices.length) preferences.append(row(button('Forget all choices', async () => {
      if (await ui.confirm('Forget all saved artist selections and exclusions? Songs already added will stay.')) {
        await ui.db('imports.forget', {all: true});
        ui.report('All saved artist choices were cleared.');
      }
    }, 'danger')));
  });
}
