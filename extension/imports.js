import { makeCollectionImporterCore, parseMusicRow } from './cores.js';
import { playlistId } from './collection.js';

const format = value => value.toLocaleString('en-US');
const problem = message => new Error(message);

async function localPages(ui, action, job) {
  const rows = [];
  for (;;) {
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

function catalogReader(ui, choices) {
  // A failure in an optional artist route must remain visible and retryable.
  // Some bookmarklet readers otherwise skip that route and return a partial list.
  async function post(endpoint, body, options) {
    try {
      const id = body.browseId || '';
      if (!['browse', 'search'].includes(endpoint) || options?.write ||
          id === 'FEmusic_liked_playlists' ||
          (id.startsWith('VL') && await ui.db('imports.protected', {id: id.slice(2)}))) {
        throw problem('An artist link pointed back to the collection. Add Songs did not read it.');
      }
      const result = await ui.post(endpoint, body, options);
      if (result?.alerts?.some(a => (a.alertRenderer || a.alertWithButtonRenderer)?.type === 'ERROR')) {
        throw problem('YouTube Music reported an error while reading this page.');
      }
      return result;
    } catch (error) {
      if (error.canceled || error.fatal || error.httpStatus === 401 || error.httpStatus === 403) {
        throw Object.assign(error, {fatal: true});
      }
      throw Object.assign(error, {fatal: true, retryCatalog: true});
    }
  }
  const core = makeCollectionImporterCore({post, loadChoices: () => choices});
  return {core, post};
}

function selectedArtists(core, profiles) {
  // An excluded or undecided namesake still makes a text-only credit ambiguous.
  const index = core.indexArtistProfiles(profiles);
  const ambiguous = core.ambiguousCreditNames(index);
  const chosen = new Set(profiles.filter(p => p.use).map(p => index.get(p.id)));
  return [...chosen].map(p => ({
    ...p, creditNames: p.names.map(n => n.normalize('NFC').trim().replace(/\s+/gu, ' ').toLocaleLowerCase('en'))
      .filter(n => !ambiguous.has(n))
  }));
}

async function readRelease(reader, id, artists) {
  const {core, post} = reader;
  const body = {browseId: id};
  const page = await post('browse', body);
  const album = core.parseAlbum(page);
  const result = {rows: [], albums: []};
  if (!album.artist && !album.various) {
    throw problem('YouTube Music returned no album artist.');
  }
  if (!album.various && !core.ownerFor(album.artist, artists)) return result;
  const root = page.contents?.twoColumnBrowseResultsRenderer?.secondaryContents || core.primary(page);
  let shelf = core.find(root, 'musicShelfRenderer')[0] || core.find(root, 'musicPlaylistShelfRenderer')[0];
  const header = core.find(page.header || core.primary(page), 'musicResponsiveHeaderRenderer')[0]
    || core.find(page.header, 'musicDetailHeaderRenderer')[0];
  const name = core.textOf(header?.title);
  const seen = new Set();
  for (;;) {
    if (!Array.isArray(shelf?.contents)) throw problem('The release has no readable track list.');
    for (const item of shelf.contents) {
      if (!item.musicResponsiveListItemRenderer) continue;
      const row = parseMusicRow(item.musicResponsiveListItemRenderer);
      if (!row.available || !/^[\w-]{11}$/.test(row.id)) continue;
      const owner = album.various ? row.artists[0] : album.artist;
      if (album.various && !core.ownerFor(owner, artists)) continue;
      row.album = {id, name: name || row.album?.name || '', ...album};
      row.owner = owner;
      if (!row.artists.length && owner) row.artists = [owner];
      result.rows.push(row);
    }
    const next = core.nextPage(shelf, shelf.contents);
    if (!next) break;
    if (seen.has(next.token) || seen.size >= 10000) throw problem('The release repeated a page or did not finish.');
    seen.add(next.token);
    const more = next.mode === 'query' ? await post('browse', body, {continuation: next.token})
      : await post('browse', {continuation: next.token});
    shelf = core.continuationScope(more, shelf.targetId, 'contents');
  }
  const albums = new Set();
  for (const carousel of core.find(root, 'musicCarouselShelfRenderer')) {
    const title = core.textOf(carousel.header?.musicCarouselShelfBasicHeaderRenderer?.title);
    if (/^other versions$/i.test(title.trim()) || carousel.itemSize === 'COLLECTION_STYLE_ITEM_SIZE_MEDIUM') {
      for (const item of carousel.contents || []) core.albumCards(item, albums);
    }
  }
  result.albums = [...albums];
  return result;
}

async function resolve(reader, input, choices) {
  const {core} = reader;
  if (input.kind === 'channelId') {
    // A direct channel request overrides any saved exclusion for its name just this once.
    const artist = await core.resolveChannelId(input.value);
    return {profiles: [{...artist, use: true}]};
  }
  const profiles = await core.resolveArtist(input.value);
  const key = input.value.toLocaleLowerCase('en');
  if (profiles.length === 1 && !choices.some(c => c.input.toLocaleLowerCase('en') === key)) {
    profiles[0].use = true;
  }
  return profiles.length ? {profiles} : {profiles: [], warning: input.value + ' — No exact artist match.'};
}

// Each finished input, artist and release is a separate transaction. Retry only
// the failed work after an interruption, even if Firefox has since been closed.
export async function scanArtists(ui, request, replace) {
  const choices = await savedChoices(ui);
  const reader = catalogReader(ui, choices);
  const {core} = reader;
  let scan = request === undefined ? (await ui.db('imports.status')).scan
    : await ui.db('imports.start', {inputs: core.parseInputs(request), replace});
  if (!scan) throw problem('There is no unfinished artist scan.');
  const job = scan.id;
  let failed = false;
  function reportScan() {
    ui.progress?.({
      'Names and channel IDs requested': scan.requested, 'Names and channel IDs processed': scan.resolved,
      'Artists read': scan.artistsRead, 'Releases found': scan.releases,
      'Releases read': scan.releasesRead, 'Distinct songs found': scan.found
    });
  }
  reportScan();
  async function stage(stage, item, label, load) {
    await ui.checkpoint();
    let result;
    try {
      result = await load();
      if (result.warning) ui.warn?.('YouTube Music found no exact match for a requested artist name.');
    } catch (error) {
      if (error.canceled || (error.fatal && !error.retryCatalog)) throw error;
      const message = label + ' — ' + error.message;
      if (stage === 'input' && ([404, 410].includes(error.httpStatus) ||
          /No identifiable YouTube Music artist profile|Channel ID not found/.test(error.message))) {
        result = {profiles: [], warning: message};
        ui.warn?.('Add Songs skipped a requested artist whose profile could not be found.', {}, error);
      } else {
        failed = true;
        result = {error: message};
        const reason = {
          input: 'Add Songs could not finish looking up a requested artist.',
          artist: 'Add Songs could not read the list of releases for an artist.',
          release: 'Add Songs could not finish reading a release.'
        };
        ui.warn?.(reason[stage], {}, error);
      }
      ui.report(message);
    }
    scan = await ui.db('imports.stage', {job, stage, item, ...result});
    reportScan();
    if (core.artistPages) {
      while (core.artistPages.size > 128) core.artistPages.delete(core.artistPages.keys().next().value);
    }
    return result;
  }
  const profiles = [];
  for (const input of await localPages(ui, 'inputs', job)) {
    if (input.profiles) {
      profiles.push(...input.profiles);
      continue;
    }
    ui.report('Looking up ' + input.value + ' (' + format(input.index + 1) + ' of ' + format(scan.requested) + ')');
    const result = await stage('input', input.index, input.value, () => resolve(reader, input, choices));
    if (result.profiles) profiles.push(...result.profiles);
  }
  const pause = () => {
    ui.report(failed ? 'Some pages could not be read. All completed work is saved. Retry or skip the failed pages.'
      : 'Choose which artists to include. Your progress is saved.');
    return null;
  };
  if (failed || scan.undecided) return pause();
  const artists = selectedArtists(core, profiles);
  ui.progress?.({'Artists selected': artists.length});
  const byId = new Map(artists.map(a => [a.id, a]));
  for (let after = ''; ; ) {
    const pending = await ui.db('imports.artists', {job, channels: [...byId.keys()], after});
    if (!pending.length) break;
    for (const channel of pending) {
      after = channel;
      const artist = byId.get(channel);
      if (!artist) throw problem('The selected artist has changed. Start another artist scan.');
      ui.report('Reading releases for ' + artist.name + ' (' + format(scan.artistsRead + 1) +
        ' of ' + format(artists.length) + ' artists)');
      await stage('artist', channel, artist.name, async () => {
        const albums = new Set();
        await core.artistCatalog(artist, albums);
        return {albums: [...albums]};
      });
    }
  }
  if (failed) return pause();
  core.artistPages?.clear();
  for (let after = 0; ; ) {
    const releases = await ui.db('imports.releases', {job, after});
    if (!releases.length) break;
    after = releases.at(-1).serial;
    // At most three release pages are in flight. Join the other readers before
    // returning an error so they cannot write to a later request.
    let stop = false;
    async function worker() {
      while (!stop && releases.length) {
        const {album} = releases.shift();
        try {
          await stage('release', album, album, () => readRelease(reader, album, artists));
          ui.report('Read ' + format(scan.releasesRead) + ' of ' + format(scan.releases) +
            ' releases. Found ' + format(scan.found) + ' distinct songs.');
        } catch (error) {
          stop = true;
          throw error;
        }
      }
    }
    const workers = await Promise.allSettled(Array.from({length: Math.min(3, releases.length)}, worker));
    const stopped = workers.find(w => w.status === 'rejected');
    if (stopped) throw stopped.reason;
  }
  if (failed) return pause();
  await ui.checkpoint();
  const last = await ui.db('imports.finish', {job});
  reportAdditions(ui, last);
  ui.report('Artist scan saved. ' + format(last.remaining) + ' songs to add.');
  return last;
}

function reportAdditions(ui, last) {
  ui.progress?.({
    'Songs already in the collection': last.existing, 'Songs added': last.added,
    'Songs left to add': last.remaining, 'Playlists created': last.created
  });
}

function readTokens(response, ids) {
  if (response?.status !== 'STATUS_SUCCEEDED') throw problem('YouTube Music did not confirm the additions.');
  const tokens = {};
  const results = response.playlistEditResults;
  if (!results?.length) return tokens;
  if (!Array.isArray(results) || results.length !== ids.length) {
    throw problem('YouTube Music returned an incomplete list of added songs.');
  }
  for (const result of results) {
    const added = result.playlistEditVideoAddedResultData;
    if (!added || !ids.includes(added.videoId) || Object.hasOwn(tokens, added.videoId)) {
      throw problem('The songs returned by YouTube Music differ from this batch.');
    }
    tokens[added.videoId] = added.setVideoId;
  }
  return Object.fromEntries(Object.entries(tokens).filter(([, token]) => token));
}

export async function addFromCatalog(ui, job) {
  for (;;) {
    await ui.checkpoint();
    // The helper commits the destination and exact batch before sending them
    // to Firefox. Losing a response must never produce an automatic replay.
    const pending = await ui.db('imports.prepare', {job});
    if (!pending) {
      const {last} = await ui.db('imports.status');
      reportAdditions(ui, last);
      ui.report('Finished. Added ' + format(last.added) + ' songs. ' + format(last.existing) +
        ' were already in the collection.');
      return last;
    }
    const reference = {job, token: pending.token};
    const creating = pending.kind === 'create';
    ui.progress?.({'Songs in the latest batch': creating ? 0 : pending.ids.length});
    ui.report(creating ? 'Creating ' + pending.title : 'Adding ' + pending.ids.length + ' songs to ' + pending.title);
    let response;
    try {
      response = creating
        ? await ui.post('playlist/create', {title: pending.title, description: 'Alfredo collection', privacyStatus: 'PRIVATE'},
          {write: true})
        : await ui.post('browse/edit_playlist', {playlistId: pending.id, actions: pending.ids.map(addedVideoId =>
          ({action: 'ACTION_ADD_VIDEO', addedVideoId}))}, {write: true});
    } catch (error) {
      if (error.unsent || [400, 401, 403, 404, 413, 429].includes(error.httpStatus)) {
        await ui.db('imports.rejected', reference);
      }
      throw error;
    }
    if (creating && !response?.playlistId) throw problem('YouTube Music did not return the new playlist address.');
    const data = creating ? {id: response.playlistId} : {tokens: readTokens(response, pending.ids)};
    const last = await ui.db('imports.confirm', {...reference, ...data});
    reportAdditions(ui, last);
    const missing = creating ? 0 : pending.ids.length - Object.keys(data.tokens).length;
    if (missing > 0) {
      ui.warn?.('YouTube Music confirmed the additions but omitted some playlist entry IDs.', {
        'Entries without IDs in this batch': missing
      });
    }
    ui.report('Added ' + format(last.added) + ' songs. ' + format(last.remaining) + ' left.');
  }
}

export async function checkSavedAdditions(ui, last, pending) {
  await ui.refreshPlaylist(pending.id);
  const next = await ui.db('imports.resolve', {job: last.id, token: pending.token});
  reportAdditions(ui, next);
  const found = next.added - last.added;
  if (found < pending.ids.length) ui.warn?.('The playlist did not contain every song from the last batch.', {
    'Songs missing from the batch': pending.ids.length - found
  });
  ui.report(format(found) + ' of the ' + pending.ids.length +
    ' songs in the last batch were found. ' + format(next.remaining) + ' songs remain.');
}

export function mountImports(ui) {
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
  section.append(draft, saved, controls, lookup);
  let generation = 0;

  async function begin(last) {
    if (last?.remaining && !await ui.confirm('When the new scan finishes, it will replace the ' +
        format(last.remaining) + ' songs still waiting to be added. Songs already added will stay. Start the new scan?')) return;
    const complete = await scanArtists(ui, request.value, last?.id);
    if (complete) await addFromCatalog(ui, complete.id);
  }

  function messages(container, issues) {
    if (!issues.length) return;
    const details = el('details', {}, el('summary', {}, 'Read problems and skipped items (' + format(issues.length) + ')'));
    for (const issue of issues) {
      details.append(el('p', {}, (issue.skipped ? 'Skipped. ' : 'Needs a retry. ') + issue.detail));
    }
    container.append(details);
  }

  function scanCard(scan, inputs, issues) {
    const job = scan.id;
    const panel = card(el('h2', {}, 'Unfinished artist scan'),
      el('p', {}, format(scan.resolved) + ' of ' + format(scan.requested) + ' names and IDs processed. ' +
          format(scan.artistsRead) + ' artists and ' + format(scan.releasesRead) + ' releases read. ' +
          format(scan.found) + ' distinct songs saved so far.'));
    const decisions = [];
    if (scan.undecided) {
      panel.append(el('p', {}, 'Choose which artists to include. Your choices apply to future searches by name.'));
      for (const input of inputs) {
        for (const p of input.profiles || []) {
          if (typeof p.use === 'boolean') continue;
          const choice = el('select', {'aria-label': 'Choice for ' + p.name + ' ' + p.id},
            el('option', {value: ''}, 'Decide later'), el('option', {value: 'yes'}, 'Include'),
            el('option', {value: 'no'}, 'Exclude'));
          panel.append(row(choice, artistLink(p.id, p.name), el('small', {}, p.id), (p.samples || []).join(' · ')));
          decisions.push({index: input.index, id: p.id, choice});
        }
      }
    }
    messages(panel, issues);
    async function resume(skip) {
      const chosen = decisions.filter(d => d.choice.value).map(d => ({
        index: d.index, id: d.id, use: d.choice.value === 'yes'
      }));
      if (skip && !await ui.confirm('Skip the failed reads? Some songs may be missing from the result.')) return;
      if (chosen.length) await ui.db('imports.choose', {job, decisions: chosen});
      if (skip) await ui.db('imports.skip', {job});
      const complete = await scanArtists(ui);
      if (complete) await addFromCatalog(ui, complete.id);
    }
    const actions = row(button(scan.undecided ? 'Save choices and continue' : 'Resume artist scan', () => resume(false), 'primary'));
    if (issues.some(i => !i.skipped)) actions.append(button('Skip failed reads and continue', () => resume(true)));
    actions.append(button('Discard unfinished scan', async () => {
      if (await ui.confirm('Discard this unfinished artist scan? The last completed scan will stay.')) {
        await ui.db('imports.discard', {job});
        ui.report('Unfinished scan discarded.');
      }
    }, 'danger'));
    panel.append(actions);
    return panel;
  }

  function adopt(job, pending) {
    const address = el('input', {type: 'text', placeholder: 'Playlist URL or ID', 'aria-label': 'Playlist URL or ID'});
    return row(address, button('Read and use this playlist', async () => {
      const id = playlistId(address.value);
      await ui.refreshPlaylist(id);
      if (pending) {
        await ui.db('imports.resolve', {job, token: pending.token, id});
      } else {
        await ui.db('imports.use', {job, id});
      }
      ui.report('Destination saved. Resume additions to continue.');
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
    const states = {existing: 'Already in collection', added: 'Added', missing: 'Waiting to be added'};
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

  function lastCard({last, pending, destination}, inputs, issues) {
    const job = last.id;
    const panel = card(el('h2', {}, 'Last completed artist scan'),
      el('p', {class: 'number'}, format(last.requested) + ' requested names and IDs. ' +
        format(last.matched) + ' matching artists. ' + format(last.found) + ' distinct songs.'),
      row(el('span', {}, format(last.existing) + ' already in the collection'),
          el('span', {}, format(last.added) + ' added'),
          el('strong', {}, format(last.remaining) + ' remaining')));
    if (destination) {
      panel.append(row('Last destination',
        el('a', {href: 'https://music.youtube.com/playlist?list=' + encodeURIComponent(destination.id),
          target: '_blank', rel: 'noopener'}, destination.title), el('small', {}, destination.id)));
    }
    messages(panel, issues);
    if (pending?.kind === 'add') {
      panel.append(el('p', {}, 'YouTube Music did not confirm the last batch. Check only ' + pending.title +
        ' to see which songs arrived. Nothing will be sent again until you resume.'),
        row(button('Check this playlist', () => checkSavedAdditions(ui, last, pending), 'primary')));
    } else if (pending?.kind === 'create') {
      panel.append(el('p', {}, 'YouTube Music may already have created ' + pending.title +
        '. Look in your library. If the playlist exists, paste its URL below.'),
        adopt(job, pending), row(button('No playlist was created', async () => {
          if (!await ui.confirm('Have you checked that ' + pending.title +
              ' was never created? Resuming may otherwise create a second playlist with the same name.')) return;
          await ui.db('imports.rejected', {job, token: pending.token});
          ui.report('The creation attempt has been cleared. Resume additions to try again.');
        })));
    } else if (last.remaining) {
      panel.append(row(button('Resume additions', () => addFromCatalog(ui, job), 'primary')),
        el('details', {}, el('summary', {}, 'Use a playlist you created manually'),
          el('p', {}, 'Choose a numbered, editable collection playlist with at least 500 free slots.'),
          adopt(job, null)));
    }
    const description = el('details', {}, el('summary', {}, 'Names, channel IDs and selected artists'));
    for (const entry of inputs) {
      const artists = entry.profiles.filter(p => p.use).map(p => artistLink(p.id, p.name));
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
    const {scan, last, pending} = status;
    const detail = (job, op) => job ? localPages(ui, op, job.id) : [];
    const [activeInputs, activeIssues, lastInputs, lastIssues, choices] = await Promise.all([
      detail(scan, 'inputs'), detail(scan, 'issues'), detail(last, 'inputs'), detail(last, 'issues'), savedChoices(ui)
    ]);
    if (current !== generation) return;
    draft.replaceChildren();
    controls.replaceChildren();
    saved.replaceChildren();
    draft.hidden = !scan;
    controls.hidden = Boolean(scan || pending);
    saved.hidden = !last;
    if (scan) draft.append(scanCard(scan, activeInputs, activeIssues));
    if (last) saved.append(lastCard(status, lastInputs, lastIssues));
    if (!scan && !pending) controls.append(card(
      el('label', {for: request.id}, 'Artist names or YouTube channel IDs'), request,
      el('p', {class: 'muted'}, 'Separate entries with commas or line breaks. Quote names containing commas. ' +
        'Paste channel IDs without quotes. Only the requested artists and their releases are read from YouTube Music.'),
      row(button('Add missing songs', () => begin(last), 'primary'))));
    lookup.hidden = !choices.length || Boolean(scan);
    preferences.replaceChildren();
    for (const entry of choices) {
      const actions = row(el('strong', {}, entry.input));
      for (const choice of entry.decisions) {
        actions.append(artistLink(choice.id, (choice.use ? 'Include ' : 'Exclude ') + choice.id));
      }
      actions.append(button('Forget choices for this name', async () => {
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
