// These four tools use the saved collection. They never ask Music to list
// library playlists or to read a numbered playlist.
import { makeCollectionArtistsCore, makeCollectionSamplerCore } from './cores.js';

const action = (ui, name, data = {}) => ui.db('actions.' + name, data);
const number = value => value.toLocaleString('en-US');
const videoId = id => typeof id === 'string' && /^[A-Za-z0-9_-]{11}$/.test(id);
const playlistId = id => typeof id === 'string' && /^[A-Za-z0-9_-]{2,150}$/.test(id);
const profileId = id => typeof id === 'string' && /^UC[A-Za-z0-9_-]+$/.test(id);
const write = { write: true };

export async function drawSongs(ui, { count, percent, checkPlayback }) {
  const sampler = makeCollectionSamplerCore({});
  if (!Number.isInteger(count) || count < 1 || count > 5000) throw Error('Choose from 1 to 5,000 songs.');
  sampler.artistLimit(count, percent);
  const preferred = new Set(), rejected = new Set();
  ui.progress?.({ 'Songs requested': count });
  function finishDraw(draw) {
    const limits = { 'Requested limit per artist': draw.limit, 'Most songs by one artist': draw.highest };
    ui.progress?.({ 'Eligible songs': draw.eligible, 'Songs selected': draw.ids.length, ...limits });
    if (draw.relaxed) ui.warn?.('Random Songs raised the limit per artist to fill the playlist.', limits);
    return draw;
  }
  for (;;) {
    await ui.checkpoint();
    ui.report('Drawing ' + number(count) + ' distinct songs from the saved collection…');
    const draw = await action(ui, 'draw', {
      count, hundredths: Math.round(percent * 100), preferred: [...preferred], rejected: [...rejected]
    });
    if (!checkPlayback) return finishDraw(draw);
    // A replacement may make the original quota attainable again. Keep
    // only the approved songs carried forward into this pass.
    const current = new Set(draw.ids);
    for (const id of preferred) if (!current.has(id)) preferred.delete(id);
    let replace = false;
    for (const id of draw.ids) {
      if (preferred.has(id)) continue;
      ui.report('Checking playback for selected songs. ' + number(preferred.size) + ' available, ' +
        number(rejected.size) + ' replacements needed so far.');
      if (sampler.playbackStatus(await ui.post('player', { videoId: id }))) preferred.add(id);
      else {
        rejected.add(id);
        ui.progress?.({ 'Unavailable songs found during playback checks': rejected.size });
        replace = true;
      }
    }
    if (!replace) return finishDraw({ ...draw, rejected: rejected.size });
  }
}

function validateListeningPlaylist(job, created = false) {
  if (!job || !job.key || !Array.isArray(job.ids) || job.ids.length < 1 || job.ids.length > 5000 ||
      !job.ids.every(videoId) || new Set(job.ids).size !== job.ids.length ||
      !Array.isArray(job.sources) || !job.sources.length || !job.sources.every(playlistId) ||
      !Number.isInteger(job.confirmed) || !Number.isInteger(job.sent) ||
      job.confirmed < 0 || job.confirmed > job.sent || job.sent > job.ids.length ||
      job.sent > job.confirmed + 50) throw Error('The saved selection is invalid. No songs were added.');
  if (created && (!playlistId(job.destination) || job.sources.includes(job.destination)))
    throw Error('The new playlist could not be identified safely. Check YouTube Music before starting again.');
}

export async function createListeningPlaylist(ui, options) {
  const title = options.title.trim();
  if (!title || [...title].length > 150) throw Error('Enter a playlist name of 1 to 150 characters.');
  if (makeCollectionSamplerCore({}).matchTitle(title))
    throw Error('Use a name outside the numbered collection for a listening playlist.');
  const selection = await drawSongs(ui, options);
  await ui.checkpoint();
  const job = await action(ui, 'sampleStart', { title, ids: selection.ids });
  validateListeningPlaylist(job);
  ui.report('Creating the private playlist “' + title + '”…');
  const response = await ui.post('playlist/create', {
    title, privacyStatus: 'PRIVATE', videoIds: job.ids.slice(0, 50)
  }, write);
  const destination = response?.playlistId;
  validateListeningPlaylist({ ...job, destination }, true);
  await action(ui, 'sampleAdvance', { key: job.key, destination });
  const result = await finishListeningPlaylist(ui);
  return { ...result, selection };
}

async function verifyOrder(ui, job) {
  // The listening playlist is a new destination outside the numbered
  // collection. A retry may see a partial batch when a response was lost.
  validateListeningPlaylist(job, true);
  const sampler = makeCollectionSamplerCore({ post: ui.post });
  for (const delay of [0, 2000, 5000, 10000]) {
    if (delay) await ui.delay(delay);
    ui.report('Checking the order in “' + job.title + '”…');
    const rows = await sampler.readPlaylist(job.destination);
    ui.progress?.({ 'Songs found in the new playlist': rows.length });
    if (rows.length > job.sent || rows.some((row, i) => row.id !== job.ids[i]))
      throw Error('The new playlist differs from the saved selection. No further songs were added.');
    if (rows.length >= job.confirmed && rows.length) return rows.length;
  }
  throw Error('Music has not shown the last confirmed songs yet. Use Finish saved playlist later.');
}

export async function finishListeningPlaylist(ui) {
  const job = await action(ui, 'sample');
  if (job && !job.destination)
    throw Error('The creation result is unknown. Look for “' + job.title + '” in YouTube Music.');
  validateListeningPlaylist(job, true);
  const { key, destination, ids } = job;
  ui.progress?.({ 'Songs selected': ids.length, 'Songs confirmed': job.confirmed });
  let confirmed = await verifyOrder(ui, job);
  ui.progress?.({ 'Songs confirmed': confirmed });
  while (confirmed < ids.length) {
    await ui.checkpoint();
    // Save the range before sending it. A replay must first check the
    // destination against that range, even if Firefox was restarted.
    const pending = await action(ui, 'sampleAdvance', { key, destination, confirmed });
    validateListeningPlaylist(pending, true);
    if (pending.destination !== destination || pending.key !== key || pending.confirmed !== confirmed ||
        pending.sent <= confirmed || pending.sent > ids.length)
      throw Error('The playlist changed before the next batch could be sent.');
    ui.report('Adding songs to “' + job.title + '”. ' + number(confirmed) + ' of ' + number(ids.length) + ' ready.');
    const reply = await ui.post('browse/edit_playlist', {
      playlistId: destination,
      actions: ids.slice(confirmed, pending.sent).map(addedVideoId => ({
        action: 'ACTION_ADD_VIDEO', addedVideoId, dedupeOption: 'DEDUPE_OPTION_SKIP'
      }))
    }, write);
    if (reply?.status !== 'STATUS_SUCCEEDED')
      throw Error('The last addition was not confirmed. Use Finish saved playlist to check it before continuing.');
    confirmed = pending.sent;
    ui.progress?.({ 'Songs confirmed': confirmed });
    // Keep an acknowledged batch even if Firefox closes before the next
    // iteration or the last verification sees an outdated playlist.
    const saved = await action(ui, 'sampleAdvance', { key, destination, confirmed, acknowledged: true });
    if (confirmed === ids.length) {
      await verifyOrder(ui, saved);
    }
  }
  await action(ui, 'sampleAdvance', { key, destination, confirmed, complete: true });
  return { title: job.title, count: ids.length, destination };
}

export async function listArtists(ui, minimum) {
  if (!Number.isSafeInteger(minimum) || minimum < 1)
    throw Error('Enter a positive whole number for the minimum song count.');
  ui.report('Counting distinct songs by album artist…');
  const result = await action(ui, 'list', { minimum });
  const missing = {
    'Songs without an assigned artist': result.unassigned, 'Songs with ambiguous artist names': result.ambiguous
  };
  ui.progress?.({ 'Minimum songs per artist': minimum, 'Qualifying artists': result.count, ...missing });
  if (result.unassigned) ui.warn?.('List Artists could not assign some songs to an artist.', missing);
  const artists = [];
  while (artists.length < result.count) {
    await ui.checkpoint();
    const page = await action(ui, 'artists', { offset: artists.length });
    if (!page.length) throw Error('The saved artist list changed. Make the list again.');
    artists.push(...page);
  }
  const collator = new Intl.Collator('en', { sensitivity: 'base', numeric: true });
  artists.sort((a, b) => b.count - a.count || collator.compare(a.name, b.name) || a.name.localeCompare(b.name, 'en'));
  const text = artists.map(a => '"' + a.name.replaceAll('"', '""') + '",' + a.count).join('\n');
  return { ...result, artists, text };
}

function hasError(value) {
  if (!value || typeof value !== 'object') return false;
  return value.alertRenderer?.type === 'ERROR' || Object.values(value).some(hasError);
}

export async function subscribeArtists(ui, artists) {
  const parser = makeCollectionArtistsCore({});
  const result = { subscribed: 0, already: 0, unlinked: 0, errors: [] };
  function reportSubscriptions() {
    ui.progress?.({
      'New subscriptions': result.subscribed, 'Existing subscriptions': result.already,
      'Artists without links': result.unlinked, 'Failed subscription checks or requests': result.errors.length
    });
  }
  const channels = new Set(artists.map(a => a.channel).filter(Boolean));
  for (const [index, artist] of artists.entries()) {
    await ui.checkpoint();
    if (artist.channel) {
      result.already++;
      reportSubscriptions();
      continue;
    }
    if (!profileId(artist.id)) {
      result.unlinked++;
      ui.warn?.('List Artists skipped a subscription because the artist had no usable profile link.');
      reportSubscriptions();
      continue;
    }
    ui.report('Checking subscriptions. ' + number(index + 1) + ' of ' + number(artists.length) + ' · ' + artist.name);
    let channelId;
    try {
      // The subscription channel can differ from the artist's Music profile.
      const info = parser.parseSubscription(await ui.post('browse', { browseId: artist.id }));
      channelId = info.channelId;
      if (info.subscribed || channels.has(channelId)) result.already++;
      else {
        const reply = await ui.post('subscription/subscribe', { channelIds: [channelId] }, write);
        if (!reply || reply.error || hasError(reply.alerts) ||
            reply.responseContext?.mainAppWebResponseContext?.loggedOut ||
            (reply.status && reply.status !== 'STATUS_SUCCEEDED') ||
            !(reply.status || reply.responseContext || reply.actions || reply.onResponseReceivedActions)) {
          throw Error('Music did not confirm the subscription.');
        }
        result.subscribed++;
      }
    } catch (error) {
      if (error.canceled || error.fatal || error.httpStatus === 429 || error.offline) throw error;
      result.errors.push(artist.name + ' — ' + error.message);
      ui.warn?.(channelId ? 'YouTube Music did not confirm a subscription.'
        : 'List Artists could not check a subscription on the artist’s page.', {}, error);
      reportSubscriptions();
      ui.report(result.errors.at(-1));
      continue;
    }
    reportSubscriptions();
    await action(ui, 'subscribed', { id: artist.id, channel: channelId });
    artist.channel = channelId;
    channels.add(channelId);
  }
  return result;
}

function removalActions(batch) {
  if (!playlistId(batch.playlist) || !videoId(batch.video) || !batch.keep?.token ||
      !playlistId(batch.keep.playlist) || !batch.tokens.length || batch.tokens.length > 50 ||
      new Set(batch.tokens).size !== batch.tokens.length ||
      batch.tokens.some(id => typeof id !== 'string' || !/^[^\x00-\x20\x7f]{1,512}$/.test(id) ||
        (batch.playlist === batch.keep.playlist && batch.keep.token === id)))
    throw Error('The extra entries could not be identified safely. Nothing was removed.');
  return batch.tokens.map(setVideoId => ({ action: 'ACTION_REMOVE_VIDEO', removedVideoId: batch.video, setVideoId }));
}

export async function removeDuplicates(ui, choice = null) {
  let previousSkipped;
  for (;;) {
    await ui.checkpoint();
    const status = await action(ui, 'duplicates');
    if (!status) return status;
    reportDuplicates(ui, status);
    if (!choice?.skip && previousSkipped !== undefined && status.skipped > previousSkipped) {
      ui.warn?.('Delete Duplicates could not identify or remove every extra copy of a song.');
    }
    previousSkipped = status.skipped;
    if (!status.group) return status;
    if (status.pending) throw Error('The previous removal needs a manual check.');
    const { group } = status;
    if (choice && choice.video !== group.video) return status;
    const keep = group.keeper || choice?.keep || {
      playlist: group.copies[0]?.playlist, token: group.copies[0]?.token
    };
    ui.report('Checking repeated songs. ' + number(status.done) + ' of ' + number(status.total) +
      ' reviewed · ' + number(status.removed) + ' extra entries removed.');
    const batch = await action(ui, 'remove', { video: group.video, keep, skip: Boolean(choice?.skip) });
    if (!batch) continue;
    if (batch.video !== group.video || batch.keep?.token !== keep.token || batch.keep?.playlist !== keep.playlist)
      throw Error('The saved choice of which copy to keep changed. No entries were removed.');
    let reply;
    try {
      reply = await ui.post('browse/edit_playlist', {
        playlistId: batch.playlist, actions: removalActions(batch)
      }, write);
    } catch (error) {
      if (error.unsent) await action(ui, 'removed', { key: batch.key, unsent: true });
      throw error;
    }
    if (reply?.status !== 'STATUS_SUCCEEDED')
      throw Error('Music did not confirm the deletion. Check only the affected playlist before resuming.');
    await action(ui, 'removed', { key: batch.key });
  }
}

function reportDuplicates(ui, status) {
  ui.progress?.({
    'Repeated songs found': status.total, 'Repeated songs reviewed': status.done,
    'Extra entries removed': status.removed, 'Songs skipped or left incomplete': status.skipped
  });
}

export async function checkSavedRemovals(ui, status) {
  const { pending } = status;
  if (!pending.refreshed) await ui.refreshPlaylist(pending.playlist);
  await action(ui, 'removed', { key: pending.key, afterRefresh: true });
  const checked = await action(ui, 'duplicates');
  reportDuplicates(ui, checked);
  if (checked.skipped > status.skipped)
    ui.warn?.('Delete Duplicates could not confirm every removal after checking the playlist.');
  ui.report('Checked the affected entries against the refreshed playlist. No deletion was repeated.');
}

export async function likeSongs(ui, fresh = false) {
  if (fresh) await action(ui, 'likesStart');
  let nextTime = 0;
  for (;;) {
    await ui.checkpoint();
    const row = await action(ui, 'nextLike');
    if (!row) return row;
    ui.progress?.({ 'Songs liked': row.liked, 'Like requests skipped': row.skipped });
    if (row.done) return row;
    ui.progress?.({ 'Current playlist number': row.index + 1, 'Playlists to check': row.total });
    if (!videoId(row.video)) throw Error('The saved song has no usable video ID.');
    ui.report('Liking “' + row.title + '” in ' + row.playlistTitle + '. Playlist ' + (row.index + 1) +
      ' of ' + row.total + ' · ' + number(row.liked) + ' liked · ' + number(row.skipped) + ' skipped.');
    const delay = nextTime - Date.now();
    if (delay > 0) await ui.delay(delay);
    nextTime = Date.now() + 1200;
    let skipped = false;
    try {
      await ui.like(row.video);
    } catch (error) {
      if (error.canceled || error.fatal || error.offline ||
          (!error.definite && ![400, 404].includes(error.httpStatus))) throw error;
      skipped = true;
      ui.warn?.('YouTube Music rejected a Like request. Like Songs skipped that song.', {}, error);
      ui.report('Music rejected “' + row.title + '”. Skipping this song.');
    }
    // A successful dispatch counts as a like. Do not fetch the playlist.
    await action(ui, 'liked', { playlist: row.playlist, position: row.position, video: row.video, skipped });
  }
}


function downloadText(filename, text) {
  const button = document.createElement('a');
  button.download = filename;
  button.href = URL.createObjectURL(new Blob([text + '\n'], { type: 'text/plain;charset=utf-8' }));
  document.body.append(button);
  button.click();
  button.remove();
  setTimeout(() => URL.revokeObjectURL(button.href), 60000);
}

function controls(ui) {
  const e = ui.el;
  return {
    e,
    card: (...children) => e('div', { class: 'card stack' }, ...children),
    row: (...children) => e('div', { class: 'row' }, ...children),
    note: text => e('p', { class: 'muted' }, text),
    link: (name, path) => e('a', { href: 'https://music.youtube.com/' + path,
      target: '_blank', rel: 'noopener noreferrer' }, name),
    run: (name, fn, style = '') => e('button', {
      type: 'button', class: style, 'data-run': true, onclick: () => ui.run(name, fn)
    }, name),
    field: (name, input) => e('label', {}, name, input),
    input: (type, value, attrs = {}) => e('input', { type, value, ...attrs })
  };
}

function mountRandom(ui) {
  const { e, card, row, note, link, run, field, input } = controls(ui);
  const title = input('text', 'Music Taste I', { maxlength: 150 });
  const count = input('number', 200, { min: 1, max: 5000 });
  const percent = input('number', 1, { min: '0.01', max: 100, step: '0.01' });
  const check = input('checkbox', 'yes');
  const pending = card(), results = e('div', { class: 'stack' });
  pending.hidden = true;
  function showResult(result) {
    const details = [link(result.title, 'playlist?list=' + result.destination),
      e('p', {}, number(result.count) + ' songs in the new private playlist. The order has been verified.')];
    const s = result.selection;
    if (s) {
      details.push(note(number(s.eligible) + ' eligible songs. The highest count for one artist was ' + s.highest + '.' +
        (s.relaxed ? ' The tool relaxed the limit of ' + s.limit + ' to fill the playlist.' : '') +
        (s.rejected ? ' Replaced ' + s.rejected + ' unavailable songs.' : '')));
    }
    results.prepend(card(...details));
    ui.report('Created “' + result.title + '” with ' + number(result.count) + ' songs.');
  }
  const create = run('Create playlist', async () => {
    showResult(await createListeningPlaylist(ui, {
      title: title.value, count: count.valueAsNumber, percent: percent.valueAsNumber, checkPlayback: check.checked
    }));
  }, 'primary');
  ui.section('random').append(
    card(row(field('Playlist name', title), field('Songs', count), field('Maximum per artist (%)', percent)),
      note('Draw distinct songs from the saved collection. Each collaboration counts toward every credited artist. ' +
        'If necessary, the tool relaxes the artist limit to fill the playlist.'),
      e('label', {}, check, ' Check playback on YouTube Music before creating the playlist'),
      row(create)),
    pending, results
  );
  ui.onRefresh(async () => {
    if (ui.active() !== 'random') return;
    const job = await action(ui, 'sample');
    create.hidden = Boolean(job);
    pending.hidden = !job;
    pending.replaceChildren();
    if (!job) return;
    const discard = run('Discard saved selection', async () => {
      if (await ui.confirm('Forget this unfinished selection? The playlist and any songs already added stay in YouTube Music.')) {
        await action(ui, 'discardSample');
        ui.report('The saved selection was discarded. YouTube Music was unchanged.');
      }
    }, 'danger');
    pending.append(e('h2', {}, 'Unfinished playlist · ' + job.title));
    if (job.destination) {
      pending.append(note('Check the new playlist and add only the remaining songs in the saved order.'),
        row(run('Finish saved playlist', async () => showResult(await finishListeningPlaylist(ui)), 'primary'),
          link('Open playlist', 'playlist?list=' + job.destination), discard));
    } else {
      pending.append(note('Music may already have created this playlist. Look for its name in YouTube Music ' +
        'before discarding the saved selection.'), row(discard));
    }
  });
}

function mountArtists(ui) {
  const { e, card, row, note, link, run, field, input } = controls(ui);
  const minimum = input('number', 15, { min: 1 });
  const subscribe = e('input', { type: 'checkbox', checked: true });
  const output = card(), summary = e('p'), list = e('div', { class: 'stack' });
  let result, namesakes;
  function display(start = 0) {
    const artists = result.artists;
    const table = e('table', {},
      e('thead', {}, e('tr', {}, e('th', {}, 'Artist'), e('th', {}, 'Distinct songs'), e('th', {}, 'Subscription'))));
    const body = e('tbody');
    for (const artist of artists.slice(start, start + 100)) {
      const label = e('td', {}, profileId(artist.id) ? link(artist.name, 'channel/' + artist.id) : artist.name);
      if (artist.id && namesakes.has(artist.name.toLowerCase()))
        label.append(e('br'), e('small', {}, artist.id));
      body.append(e('tr', {},
        label,
        e('td', { class: 'number' }, number(artist.count)),
        e('td', {}, artist.channel ? 'Subscribed' : profileId(artist.id) ? 'Unconfirmed' : 'Missing artist link')));
    }
    table.append(body);
    const pages = row();
    if (start > 0) pages.append(e('button', { onclick: () => display(start - 100) }, 'Previous'));
    if (start + 100 < artists.length) pages.append(e('button', { onclick: () => display(start + 100) }, 'Next'));
    if (artists.length) pages.append(note(number(start + 1) + '–' + number(Math.min(start + 100, artists.length)) +
      ' of ' + number(artists.length)));
    list.replaceChildren(e('div', { class: 'scroll' }, table), pages);
  }
  async function generate() {
    const doSubscribe = subscribe.checked;
    const threshold = minimum.valueAsNumber;
    result = await listArtists(ui, threshold);
    const seen = new Set();
    namesakes = new Set();
    for (const artist of result.artists) {
      const name = artist.name.toLowerCase();
      if (seen.has(name)) namesakes.add(name);
      seen.add(name);
    }
    output.hidden = false;
    const title = e('h2', {}, number(result.count) + ' qualifying artists · minimum of ' + number(threshold));
    const copy = e('button', { onclick: async () => {
      try {
        await navigator.clipboard.writeText(result.text);
        ui.report('Copied ' + number(result.count) + ' artists and their song counts.');
      } catch {
        ui.error(Error('Firefox could not copy the list. Use Download list to save it.'));
      }
    } }, 'Copy list');
    const download = e('button', { onclick: () => downloadText('MMRPGS-artists.csv', result.text) }, 'Download list');
    output.replaceChildren(row(title, copy, download),
      note(number(result.unassigned) + ' songs could not be assigned to an artist, including ' +
        number(result.ambiguous) + ' with ambiguous names. Read missing album credits in Collection.'),
      summary, list);
    display();
    summary.textContent = '';
    if (!doSubscribe) {
      ui.report('The artist list is ready. No subscriptions were requested.');
      return;
    }
    let totals;
    try {
      totals = await subscribeArtists(ui, result.artists);
    } finally {
      display();
      if (!totals) summary.textContent = 'Subscriptions stopped. Run List artists again to continue. ' +
        'Completed subscriptions are saved.';
    }
    summary.textContent = number(totals.subscribed) + ' new subscriptions · ' + number(totals.already) +
      ' existing · ' + number(totals.unlinked) + ' missing links · ' + number(totals.errors.length) + ' failed.';
    if (totals.errors.length) output.append(e('details', {},
      e('summary', {}, 'Subscription problems'),
      e('textarea', { readonly: true, rows: 6, 'aria-label': 'Subscription problems' }, totals.errors.join('\n'))));
    ui.report(summary.textContent);
  }
  output.hidden = true;
  ui.section('artists').append(
    card(row(field('Minimum songs per artist', minimum),
      e('label', {}, subscribe, ' Subscribe to qualifying artists on YouTube Music')),
      note('Count each song once for the album artist. On Various Artists albums the first track artist receives credit. ' +
        'Raising the minimum leaves existing subscriptions in place.'),
      row(run('List artists', generate, 'primary'))),
    output
  );
}

function mountDuplicates(ui) {
  const { e, card, row, note, link, run } = controls(ui);
  const progress = e('p'), detail = card();
  detail.hidden = true;
  const review = async choice => {
    const result = await removeDuplicates(ui, choice);
    ui.report(number(result.done) + ' of ' + number(result.total) + ' repeated songs reviewed. ' +
      number(result.removed) + ' extra entries removed so far.');
  };
  const start = run('Find duplicates', async () => {
    const old = await action(ui, 'duplicates');
    if (old && !(await ui.confirm('Restart the search? This clears saved choices and the memo. Removed entries stay removed.'))) return;
    await action(ui, 'duplicatesStart');
    const status = await action(ui, 'duplicates');
    reportDuplicates(ui, status);
    ui.report('Found ' + number(status.total) + ' repeated video IDs in the saved collection.');
  }, 'primary');
  const memo = run('Download memo', async () => {
    const lines = [];
    for (;;) {
      await ui.checkpoint();
      const page = await action(ui, 'memo', { offset: lines.length });
      lines.push(...page);
      if (!page.length) break;
    }
    downloadText('MMRPGS-duplicate-removals.txt', lines.join('\n'));
    ui.report('Requested a download of the duplicate removal memo.');
  });
  const automatic = run('Keep first copies automatically', async () => {
    if (await ui.confirm('Keep the first identifiable copy in playlist order for each remaining song? ' +
        'Music will permanently remove editable extra entries. Songs without an identifiable first copy will be skipped.')) {
      const result = await removeDuplicates(ui);
      ui.report('Finished reviewing repeated songs. ' + number(result.removed) + ' extra entries removed.');
    }
  }, 'danger');
  ui.section('duplicates').append(card(
    note('Find repeated video IDs locally. You can choose a copy to keep or skip a song. ' +
      'Automatic mode follows the Roman numerals and then the order in each playlist. ' +
      'Removing an entry changes YouTube Music immediately.'),
    row(start, automatic, memo), progress), detail);
  async function display(offset = 0) {
    const status = await action(ui, 'duplicates', { offset });
    memo.hidden = !status;
    automatic.hidden = !status?.group || Boolean(status.pending);
    start.hidden = Boolean(status?.pending);
    start.textContent = status ? 'Restart search' : 'Find duplicates';
    detail.hidden = !status?.group;
    detail.replaceChildren();
    progress.textContent = status ? number(status.done) + ' of ' + number(status.total) + ' songs reviewed · ' +
      number(status.removed) + ' entries removed · ' + number(status.skipped) + ' songs skipped or left incomplete.' : '';
    if (!status?.group) return;
    const { pending, group } = status;
    detail.append(e('h2', {}, link(group.title || group.video, 'watch?v=' + group.video)),
      note([group.artists.map(a => a.name).join(', '), group.duration, group.video].filter(Boolean).join(' · ')));
    if (pending?.missing) {
      detail.append(e('p', {}, 'The playlist “' + pending.title + '” is no longer in the collection. ' +
        'The last removal cannot be confirmed.'),
        row(run('Leave this song alone', () => action(ui, 'removed', { key: pending.key, skipMissing: true }))));
      return;
    }
    if (pending) {
      detail.append(e('p', {}, 'The last removal was not confirmed. Check only “' + pending.title +
        '” (' + pending.playlist + '). The tool will leave any remaining copies alone.'),
        row(run(pending.refreshed ? 'Check saved result' : 'Read and check this playlist',
          () => checkSavedRemovals(ui, status), 'primary')));
      return;
    }
    if (group.keeper) {
      detail.append(note('An earlier choice is saved for this song.'),
        row(run('Finish this song', () => review({ video: group.video }), 'danger')));
    } else {
      detail.append(note('Keep one copy to remove all other identifiable and editable entries for this song.'));
      for (const copy of group.copies) {
        const keep = { playlist: copy.playlist, token: copy.token };
        const position = copy.title + ' · position ' + number(copy.position);
        const choice = row(link(position, 'playlist?list=' + copy.playlist));
        if (!copy.removable) choice.append(note(copy.token ? 'Read-only' : 'Missing entry identifier'));
        if (copy.token) choice.append(run('Keep this copy', () => review({ video: group.video, keep })));
        detail.append(choice);
      }
      const pages = row();
      if (offset > 0) pages.append(e('button', { onclick: () => display(offset - 200).catch(ui.error) }, 'Previous copies'));
      if (offset + 200 < group.total) pages.append(e('button', { onclick: () => display(offset + 200).catch(ui.error) }, 'More copies'));
      if (pages.childElementCount) detail.append(pages);
    }
    detail.append(row(run('Skip this song', () => review({ video: group.video, skip: true }))));
  }
  ui.onRefresh(async () => {
    if (ui.active() === 'duplicates') await display();
  });
}

function mountLikes(ui) {
  const { e, card, row, note, run } = controls(ui);
  const summary = e('p');
  const runLikes = async fresh => {
    const result = await likeSongs(ui, fresh);
    ui.report('Finished. ' + number(result.liked) + (result.liked === 1 ? ' song' : ' songs') +
      ' liked and ' + number(result.skipped) + ' skipped.');
  };
  const start = run('Start liking songs', () => runLikes(true), 'primary');
  const resume = run('Resume liking songs', () => runLikes(false), 'primary');
  const restart = run('Start over', async () => {
    if (await ui.confirm('Start in a new random playlist order? Previous likes stay in place.')) await runLikes(true);
  });
  ui.section('likes').append(card(
    note('Work through the saved playlists in random order. Skip unavailable songs, existing ratings and unknown ratings. ' +
      'After Music accepts a Like request, mark the song as liked in every saved copy without rereading the playlist.'),
    note('The tool sends at most one Like request every 1.2 seconds. You can stop and resume after restarting Firefox.'),
    row(start, resume, restart), summary));
  ui.onRefresh(async () => {
    if (ui.active() !== 'likes') return;
    const job = await action(ui, 'likeStatus');
    const unfinished = Boolean(job && job.index < job.order.length);
    start.hidden = unfinished;
    resume.hidden = restart.hidden = !unfinished;
    summary.textContent = job ? number(job.index) + ' of ' + number(job.order.length) + ' playlists finished · ' +
      number(job.liked) + ' songs liked · ' + number(job.skipped) + ' skipped.' : '';
  });
}

export function mountActions(ui) {
  mountRandom(ui);
  mountArtists(ui);
  mountDuplicates(ui);
  mountLikes(ui);
}

