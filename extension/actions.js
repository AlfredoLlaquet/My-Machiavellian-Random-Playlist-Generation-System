// These four tools use the saved collection. They never ask Music to list
// library playlists or to read a numbered playlist.
import { makeCollectionArtistsCore, makeCollectionSamplerCore } from './cores.js';
import { playlistId as addressId, readOne } from './collection.js';
import { editProblem, failedRead } from './connection.js';
import { createImportProgress } from './import-progress.js';
import { comparePlaylist } from './playlist-check.js';
import { playback, prepareBatch, ratingRun } from './ratings.js';

const action = (ui, name, data = {}) => ui.db('actions.' + name, data);
const number = value => value.toLocaleString('en-US');
const videoId = id => typeof id === 'string' && /^[A-Za-z0-9_-]{11}$/.test(id);
const playlistId = id => typeof id === 'string' && /^[A-Za-z0-9_-]{2,150}$/.test(id);
const profileId = id => typeof id === 'string' && /^UC[A-Za-z0-9_-]+$/.test(id);
const write = { write: true };

async function subscriptionProfile(ui, parser, id) {
  const reply = await ui.post('browse', {browseId: id});
  if (failedRead(reply)) throw Error('YouTube Music reported a problem reading the subscription.');
  return parser.parseSubscription(reply);
}

export async function drawSongs(ui, { count, percent, checkPlayback }, excluded = new Set()) {
  const sampler = makeCollectionSamplerCore({});
  if (!Number.isInteger(count) || count < 1 || count > 5000) throw Error('Choose from 1 to 5,000 songs.');
  sampler.artistLimit(count, percent);
  const approved = new Set();
  let preferred = [], unavailable = 0, failedChecks = 0;
  ui.progress?.({ 'Songs requested': count, 'Songs accepted': 0, 'Songs awaiting confirmation': 0,
    'Completed groups': 0, 'Replacements': 0, 'Disliked songs skipped': 0, 'Ratings read': 0,
    'Ratings not read': 0, 'Unavailable songs found during playback checks': 0,
    'Playback checks without a result': 0 });
  function finishDraw(draw) {
    const limits = { 'Requested limit per artist': draw.limit, 'Most songs by one artist': draw.highest };
    ui.progress?.({ 'Eligible songs': draw.eligible, 'Songs selected': draw.ids.length,
      'Artist limit passes': draw.passes, ...limits });
    if (draw.ids.length < count) {
      const why = unavailable || failedChecks ? 'Too few songs remained after playback checks.' :
        draw.eligible < count ? 'Too few distinct songs were eligible.' :
        'There was not enough artist variety in the draw.';
      throw Error('Random Songs found ' + number(draw.ids.length) + ' of ' + number(count) +
        ' songs within the limit of ' + number(draw.limit) + ' per artist. ' + why + ' No playlist was created.');
    }
    return {...draw, hundredths: Math.round(percent * 100)};
  }
  for (;;) {
    await ui.checkpoint();
    ui.report('Drawing ' + number(count) + ' distinct songs from the saved collection…');
    const draw = await action(ui, 'draw', {
      count, hundredths: Math.round(percent * 100), preferred, rejected: [...excluded]
    });
    ui.record?.('Selected ' + number(draw.ids.length) + ' of ' + number(count) + ' songs from ' +
      number(draw.eligible) + ' eligible songs. The highest artist count was ' + number(draw.highest) + '.');
    const selection = finishDraw(draw);
    if (!checkPlayback) return selection;
    // Choosing another song can make the artist limit attainable again.
    // Reuse every successful check, even for a song left out of one pass.
    for (const id of draw.ids) {
      if (approved.has(id)) continue;
      await ui.checkpoint();
      ui.report('Checking playback. ' + number(approved.size) + ' passed, ' + number(unavailable) +
        ' unavailable, ' + number(failedChecks) + ' without a result.');
      const available = await playback(ui, id);
      if (available) approved.add(id);
      else excluded.add(id);
      if (available === null) failedChecks++;
      else if (!available) unavailable++;
      ui.record?.(available ? 'Playback approved.' : available === null ? 'No playback result. Skipped.' : 'Unavailable. Skipped.');
      ui.progress?.({ 'Unavailable songs found during playback checks': unavailable,
        'Songs approved for playback': approved.size, 'Playback checks without a result': failedChecks });
    }
    preferred = draw.ids.filter(id => approved.has(id));
    if (preferred.length === count) return { ...selection, rejected: unavailable, failedChecks };
    if (draw.eligible - excluded.size < count) {
      ui.progress?.({ 'Songs selected': preferred.length });
      throw Error('Too few eligible songs passed playback checks. Random Songs accepted playback for ' +
        number(preferred.length) + ' of ' + number(count) + ' songs. No playlist was created.');
    }
  }
}

function validateListeningPlaylist(job, created = false) {
  if (!job || !job.key || !Array.isArray(job.ids) || job.ids.length < 1 || job.ids.length > 5000 ||
      !job.ids.every(videoId) || new Set(job.ids).size !== job.ids.length ||
      !Array.isArray(job.sources) || !job.sources.length || !job.sources.every(playlistId) ||
      !Number.isInteger(job.confirmed) || !Number.isInteger(job.sent) ||
      job.confirmed < 0 || job.confirmed > job.sent || job.sent > job.ids.length ||
      job.sent > job.confirmed + 50) throw Error('MMRPGS cannot use this saved selection. It stopped before sending another group.');
  if (created && (!playlistId(job.destination) || /^(?:VL|RD)/.test(job.destination) ||
      job.sources.includes(job.destination)))
    throw Error('The new playlist could not be identified safely. Check YouTube Music before starting again.');
}

export async function createListeningPlaylist(ui, options) {
  const title = options.title.trim();
  if (!title || [...title].length > 150) throw Error('Enter a playlist name of 1 to 150 characters.');
  if (makeCollectionSamplerCore({}).matchTitle(title))
    throw Error('Use a name outside the numbered collection for a listening playlist.');
  if (await action(ui, 'sample')) throw Error('Finish the playlist or discard the saved selection first.');
  const run = ratingRun();
  const { ids, ...summary } = await drawSongs(ui, options, run.excluded);
  const draw = { ids, summary, checkPlayback: options.checkPlayback };
  const first = await prepareBatch(ui, draw, 0, run);
  if (!first.batch.length)
    throw Error('No eligible songs remained after checking dislikes. No playlist was created.');
  await ui.checkpoint();
  const job = await action(ui, 'sampleStart', {
    title, ...first.summary, checkPlayback: draw.checkPlayback, firstCount: first.batch.length,
    ids: [...first.batch, ...ids.slice(first.replacedCount)]
  });
  return sendCreation(ui, job, run);
}

function advanceSelection(ui, job, changes) {
  return action(ui, 'sampleAdvance', {
    key: job.key, sequence: job.sequence, destination: job.destination, ...changes
  });
}

function reportSelection(ui, job, confirmed = job.confirmed, sent = job.sent) {
  const s = job.summary || {};
  const waiting = job.creationReady ? 0 : Math.max(0, sent - confirmed);
  ui.progress?.({
    'Songs requested': s.requested ?? job.ids.length, 'Eligible songs': s.eligible,
    'Artist limit passes': s.passes, 'Songs approved for playback': job.checkPlayback ? job.ids.length : undefined,
    'Songs selected': job.ids.length, 'Requested limit per artist': s.limit, 'Most songs by one artist': s.highest,
    'Ratings read': s.read || 0, 'Ratings not read': s.unknown || 0,
    'Disliked songs skipped': s.disliked || 0, 'Unavailable songs found during playback checks': s.rejected || 0,
    'Playback checks without a result': s.failedChecks || 0, 'Replacements': s.replacements || 0,
    'Songs accepted': confirmed, 'Songs awaiting confirmation': waiting,
    'Songs not yet sent': job.ids.length - confirmed - waiting,
    'Completed groups': s.groups == null && job.confirmed ? undefined :
      (s.groups || 0) + Number(confirmed > job.confirmed)
  });
}

async function sendCreation(ui, job, run) {
  validateListeningPlaylist(job);
  if (job.destination !== null || job.creationReady || job.confirmed || !job.sent)
    throw Error('The saved selection changed. No playlist was created.');
  reportSelection(ui, job);
  ui.report('Creating the private playlist “' + job.title + '”…');
  let response;
  try {
    await ui.checkpoint();
    response = await ui.post('playlist/create', {
      title: job.title, privacyStatus: 'PRIVATE', videoIds: job.ids.slice(0, job.sent)
    }, write);
  } catch (error) {
    // Only a definite refusal or a request that never left the dashboard
    // permits another creation attempt. The original order stays on disk.
    if (error.unsent || error.definite) {
      reportSelection(ui, await advanceSelection(ui, job, { refused: true }));
      ui.record?.(error.unsent ? 'Firefox did not send the creation request.' : 'Music refused to create the playlist.');
      if (!error.fatal && !error.canceled)
        error.display = error.message + ' The playlist was not created. MMRPGS saved your selection.';
    } else if (!error.fatal && !error.canceled) {
      error.display = 'YouTube Music may have created “' + job.title + '”. Look for it in your library before creating another playlist.';
    }
    throw error;
  }
  if (response?.status === 'STATUS_FAILED' && !response.playlistId && !response.actions?.length) {
    reportSelection(ui, await advanceSelection(ui, job, { refused: true }));
    throw Error('YouTube Music refused to create the playlist. Choose Create saved playlist to try again.');
  }
  if (response && editProblem(response))
    throw Error('YouTube Music did not confirm creation. Look for the playlist in Music before using Check this listening playlist.');
  const destination = response?.playlistId;
  validateListeningPlaylist({ ...job, destination }, true);
  await advanceSelection(ui, job, { destination });
  return finishListeningPlaylist(ui, job.key, run);
}

export async function createSavedPlaylist(ui, job) {
  await ui.checkpoint();
  const current = await action(ui, 'sample', { checkRatings: true });
  if (current?.key !== job.key || current.sequence !== job.sequence)
    throw Error('The saved selection changed. Review the current selection in Random Songs.');
  if (!current.creationReady || current.destination !== null)
    throw Error('Creation may have succeeded. Check the playlist in YouTube Music.');
  const run = ratingRun();
  reportSelection(ui, current);
  const first = await prepareBatch(ui, current, 0, run);
  if (!first.batch.length)
    throw Error('No eligible songs remained after checking dislikes. Discard the saved selection to start over.');
  await ui.checkpoint();
  return sendCreation(ui, await advanceSelection(ui, current, { retryCreation: true, ...first }), run);
}

export async function checkListeningPlaylist(ui, job, address) {
  const destination = addressId(address);
  // Verify that this address is outside the collection before the read.
  const saved = await advanceSelection(ui, job, { destination, inspect: true });
  reportSelection(ui, saved);
  const checked = await verifyPlaylist(ui, { ...saved, destination }, true);
  reportSelection(ui, saved, checked.length, checked.length);
  const identified = await advanceSelection(ui, saved, { destination, checked });
  if (checked.length === identified.ids.length) return completePlaylist(ui, identified);
}

async function mismatch(ui, job, result) {
  if (ui.record) await result.recordDifferences(ui.record);
  const { checked, exact, substitutes, missing, unexpected, duplicates, incomplete } = result;
  ui.progress?.({
    'Songs expected in the playlist': job.sent, 'Songs matched by video ID': exact,
    'Songs matched with a different video ID': substitutes, 'Missing songs': missing,
    'Unexpected songs': unexpected, 'Extra copies': duplicates, 'Songs with incomplete details': incomplete
  });
  const differences = [];
  if (missing) differences.push(number(missing) + (missing === 1 ? ' missing song' : ' missing songs'));
  if (unexpected) differences.push(number(unexpected) + (unexpected === 1 ? ' unexpected song' : ' unexpected songs'));
  if (duplicates) differences.push(number(duplicates) + (duplicates === 1 ? ' extra copy' : ' extra copies'));
  const description = new Intl.ListFormat('en-US').format(differences);
  const display = 'MMRPGS matched ' + number(checked.length) + ' of ' + number(job.sent) +
    ' expected songs. It found ' + description + '. ' +
    (incomplete ? 'Some songs lacked enough information to check for another recording. ' : '') +
    'Your selection is saved. The operation log lists the differences.';
  // Only the fixed error and counts belong in the shareable report.
  throw Object.assign(Error('The playlist does not contain exactly the expected songs.'), { display });
}

async function verifyPlaylist(ui, job, manual = false) {
  validateListeningPlaylist(job, true);
  let previous, waitingForContents = false;
  const details = ids => action(ui, 'sampleDetails', { key: job.key, sequence: job.sequence, ids });
  for (const delay of [0, 2000, 5000, 10000]) {
    if (delay) {
      ui.report('Waiting ' + delay / 1000 + ' seconds for YouTube Music to show the full playlist…');
      await ui.delay(delay);
    }
    await ui.checkpoint();
    const label = 'Checking the songs in “' + job.title + '”';
    ui.report(label + '…');
    let playlist;
    try {
      playlist = await readOne(ui, job.destination, label);
    } catch (error) {
      if (!error.missingPlaylistContents) throw error;
      previous = undefined;
      waitingForContents = true;
      continue;
    }
    waitingForContents = false;
    const { rows, count, title, owned } = playlist;
    ui.progress?.({ 'Songs found in the new playlist': rows.length });
    if ((title && title !== job.title) || (manual && (!owned || !title)))
      throw Error('Check the playlist name and address. MMRPGS could not identify the new playlist safely.');
    if (count !== rows.length || rows.some(row => !videoId(row.id))) {
      ui.progress?.({ 'Playlist entries reported by Music': count,
        'Entries without a usable video ID': rows.filter(row => !videoId(row.id)).length });
      throw Error('YouTube Music did not identify every playlist entry. MMRPGS kept your selection and stopped adding songs.');
    }
    const result = await comparePlaylist(job, rows, details);
    if (result.duplicates || result.unexpected) return mismatch(ui, job, result);
    const { checked } = result;
    if (!result.missing) return checked;
    // A lost reply can leave any subset of the last group in the playlist.
    // Wait for two matching reads, and never resend a confirmed song.
    if (delay === 10000) {
      if (!result.allConfirmed || !checked.length) return mismatch(ui, job, result);
      if (previous?.length === checked.length && checked.every((id, i) => previous[i] === id)) return checked;
    }
    previous = checked;
  }
  if (manual) throw Error('YouTube Music has not shown a consistent list of songs yet. Check this listening playlist later.');
  if (waitingForContents)
    throw Error('YouTube Music still hasn’t returned the playlist contents. Your selection is saved. Choose Finish saved playlist later.');
  throw Error('YouTube Music has not shown a consistent list of songs yet. Your selection is saved. Choose Finish saved playlist later.');
}

async function completePlaylist(ui, job) {
  const { ids, destination } = job;
  if (ids.length < job.summary?.requested)
    ui.warn?.('Random Songs finished with fewer songs because it could not replace every dislike.',
      { 'Songs requested': job.summary.requested, 'Songs accepted': ids.length });
  await advanceSelection(ui, job, { confirmed: ids.length, complete: true });
  reportSelection(ui, job, ids.length, ids.length);
  return { title: job.title, count: ids.length, destination, selection: job.summary };
}

export async function finishListeningPlaylist(ui, expectedKey, run = ratingRun()) {
  let job = await action(ui, 'sample', { checkRatings: true });
  if (expectedKey && expectedKey !== job?.key)
    throw Error('The saved selection changed. Review the current selection in Random Songs.');
  if (job && !job.destination)
    throw Error('The creation result is unknown. Look for “' + job.title + '” in YouTube Music.');
  validateListeningPlaylist(job, true);
  const { key, destination } = job;
  reportSelection(ui, job);
  const checked = await verifyPlaylist(ui, job);
  let confirmed = checked.length;
  for (const id of job.dislikes || []) run.savedDislikes.add(id);
  if (confirmed !== job.confirmed || confirmed !== job.sent)
    job = await advanceSelection(ui, job, { confirmed, verified: true, checked });
  let ids = job.ids;
  reportSelection(ui, job, confirmed, confirmed);
  ui.record?.('Matched ' + number(confirmed) + (confirmed === 1 ? ' song' : ' songs') + ' in the playlist.');
  while (confirmed < ids.length) {
    await ui.checkpoint();
    // Check the destination first. The last request may have succeeded
    // even if Firefox never received the reply. Never replace those songs.
    const next = await prepareBatch(ui, job, confirmed, run);
    await ui.checkpoint();
    const pending = await advanceSelection(ui, job, { confirmed, ...next });
    validateListeningPlaylist(pending, true);
    const expected = [...ids.slice(0, confirmed), ...next.batch, ...ids.slice(confirmed + next.replacedCount)];
    if (pending.destination !== destination || pending.key !== key || pending.confirmed !== confirmed ||
        pending.sent !== confirmed + next.batch.length || pending.ids.length !== expected.length ||
        pending.ids.some((id, i) => id !== expected[i]))
      throw Error('The playlist changed before the next batch could be sent.');
    ids = pending.ids;
    reportSelection(ui, pending);
    if (ids.length === confirmed) {
      job = pending;
      break;
    }
    const adding = pending.sent - confirmed;
    ui.report('Adding ' + number(adding) + (adding === 1 ? ' song' : ' songs') +
      ' to “' + job.title + '”. YouTube Music has accepted ' + number(confirmed) + ' so far.');
    let reply;
    try {
      reply = await ui.post('browse/edit_playlist', {
        playlistId: destination,
        actions: ids.slice(confirmed, pending.sent).map(addedVideoId => ({
          action: 'ACTION_ADD_VIDEO', addedVideoId, dedupeOption: 'DEDUPE_OPTION_SKIP'
        }))
      }, write);
    } catch (error) {
      if (error.unsent || error.definite) {
        reportSelection(ui, await advanceSelection(ui, pending, { confirmed, refused: true }));
        ui.record?.(error.unsent ? 'Firefox did not send this group.' : 'Music refused this group.');
        if (!error.fatal && !error.canceled)
          error.display = error.message + ' The last group was not added. MMRPGS saved your progress.';
      } else if (!error.fatal && !error.canceled) {
        error.display = 'YouTube Music did not confirm the last group. Choose Finish saved playlist to check which songs are already there.';
      }
      throw error;
    }
    const results = reply?.playlistEditResults;
    if (reply?.status === 'STATUS_FAILED' && !results && !reply.actions?.length &&
        (!reply.playlistId || reply.playlistId === destination)) {
      reportSelection(ui, await advanceSelection(ui, pending, { confirmed, refused: true }));
      throw Error('YouTube Music refused this group. Choose Finish saved playlist to check the playlist and try again.');
    }
    const returned = Array.isArray(results) ? results.map(item => item?.playlistEditVideoAddedResultData?.videoId) : [];
    const expectedBatch = new Set(ids.slice(confirmed, pending.sent));
    if (editProblem(reply) || reply.status !== 'STATUS_SUCCEEDED' || (reply.playlistId && reply.playlistId !== destination) ||
        (results !== undefined && (returned.length !== expectedBatch.size ||
          new Set(returned).size !== returned.length || !returned.every(videoId))))
      throw Error('The last addition was not confirmed. Use Finish saved playlist to check it before continuing.');
    // A different ID in an edit response has no artist or duration. Before
    // sending another group, check the playlist itself for those details.
    if (pending.sent < ids.length && returned.some(id => !expectedBatch.has(id))) {
      await verifyPlaylist(ui, { ...pending, confirmed: pending.sent });
    }
    confirmed = pending.sent;
    // Keep an acknowledged batch even if Firefox closes before the next
    // iteration or the last verification sees an outdated playlist.
    job = await advanceSelection(ui, pending, { confirmed, acknowledged: true });
    reportSelection(ui, job);
    ui.record?.('YouTube Music has accepted ' + number(confirmed) + ' songs so far.');
  }
  if (confirmed > checked.length) await verifyPlaylist(ui, job);
  return completePlaylist(ui, job);
}

export async function listArtists(ui, minimum = 15) {
  if (!Number.isSafeInteger(minimum) || minimum < 1)
    throw Error('Enter a positive whole number for the minimum song count.');
  ui.report('Counting distinct songs by album artist…');
  const result = await action(ui, 'list', { minimum });
  const coverage = await action(ui, 'artistStatus');
  const missing = {
    'Songs without an assigned artist': result.unassigned, 'Songs with ambiguous artist names': result.ambiguous
  };
  ui.progress?.({ 'Minimum songs per artist': minimum, 'Qualifying artists': result.count, ...missing,
    'Unread playlists': coverage.unread, 'Playlists awaiting refresh': coverage.older, 'Hidden playlist entries': coverage.hidden });
  ui.record?.('Found ' + number(result.count) + ' qualifying artists. MMRPGS could not assign ' +
    number(result.unassigned) + ' songs, including ' + number(result.ambiguous) + ' with ambiguous credits.');
  if (coverage.unread || coverage.older || coverage.incomplete || coverage.review) {
    ui.warn?.('List Artists used the saved playlists. Some songs may be missing or out of date.', {
      'Unread playlists': coverage.unread, 'Playlists awaiting refresh': coverage.older,
      'Hidden playlist entries': coverage.hidden
    });
  }
  if (coverage.unresolved || coverage.waiting)
    ui.warn?.('Some album credits still need to be read. List Artists used the credits already saved.',
      { 'Albums without credits': coverage.unresolved, 'Album checks remaining': coverage.waiting });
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
  return { ...result, artists, text, coverage };
}

function subscriptionConfirmed(reply, channel) {
  if (editProblem(reply)) return false;
  // A response header by itself does not say whether the account subscribed.
  let confirmed = reply.status === 'STATUS_SUCCEEDED';
  for (const actions of [reply.actions, reply.onResponseReceivedActions]) {
    if (!Array.isArray(actions)) continue;
    for (const item of actions) {
      const state = item?.updateSubscribeButtonAction;
      if (item?.unsubscribeChannelAction || state?.subscribed === false ||
          (state?.channelId && state.channelId !== channel) ||
          (item?.subscribeChannelAction?.channelId && item.subscribeChannelAction.channelId !== channel)) return false;
      if (item?.subscribeChannelAction?.channelId === channel ||
          (state?.channelId === channel && state.subscribed === true)) confirmed = true;
    }
  }
  return confirmed;
}

export async function subscribeArtists(ui, artists) {
  const parser = makeCollectionArtistsCore({});
  const result = { subscribed: 0, already: 0, unlinked: 0, pending: 0, errors: [] };
  const failedChannels = new Set();
  let checked = 0, failedChecks = 0;
  function reportSubscriptions() {
    const processed = result.already + result.subscribed + result.unlinked + result.errors.length;
    ui.progress?.({
      'Profiles checked': checked, 'Profiles processed': processed, 'Profiles remaining': artists.length - processed,
      'Failed profile checks': failedChecks, 'Failed subscription requests': result.errors.length - result.pending - failedChecks,
      'New subscriptions': result.subscribed, 'Existing subscriptions': result.already,
      'Artists without links': result.unlinked, 'Failed subscription checks or requests': result.errors.length - result.pending,
      'Artist profiles awaiting a subscription check': result.pending
    });
  }
  function uncertain(artist, error) {
    result.pending++;
    result.errors.push(artist.name + ' — YouTube Music did not confirm the subscription.');
    ui.warn?.('YouTube Music did not confirm a subscription.', {}, error, undefined,
      'The subscription for ' + artist.name + ' needs a check. MMRPGS will not repeat the request.');
  }
  reportSubscriptions();
  for (const [index, artist] of artists.entries()) {
    await ui.checkpoint();
    if (artist.channel) {
      ui.record?.('Reused the saved subscription for ' + artist.name + '.');
      result.already++;
      reportSubscriptions();
      continue;
    }
    if (artist.pending) {
      uncertain(artist);
      reportSubscriptions();
      continue;
    }
    if (!profileId(artist.id)) {
      result.unlinked++;
      ui.warn?.('List Artists skipped a subscription because the artist had no usable profile link.', {}, undefined,
        undefined, 'Skipped ' + artist.name + ' because the profile link is missing.');
      reportSubscriptions();
      continue;
    }
    ui.report('Checking subscriptions. ' + number(index + 1) + ' of ' + number(artists.length) + ' · ' + artist.name);
    let info;
    try {
      // Only the artist's header identifies the channel. The Music profile
      // and the subscription channel can have different identifiers.
      info = await subscriptionProfile(ui, parser, artist.id);
    } catch (error) {
      if (error.canceled || error.fatal) throw error;
      checked++;
      failedChecks++;
      result.errors.push(artist.name + ' — Could not read the subscription on the artist’s page.');
      ui.warn?.('List Artists could not check a subscription on the artist’s page.', {}, error, undefined,
        'MMRPGS could not check ' + artist.name + ' and will continue with the other artists.');
      reportSubscriptions();
      continue;
    }
    checked++;
    const target = { id: artist.id, channel: info.channelId };
    if (failedChannels.has(target.channel) && !info.subscribed) {
      ui.record?.('Skipped another request for the same channel for ' + artist.name + '.');
      result.errors.push(artist.name + ' — A request for this channel already failed.');
      reportSubscriptions();
      continue;
    }
    await ui.checkpoint();
    const saved = await action(ui, 'subscriptionStart', { ...target, subscribed: info.subscribed });
    if (saved.channel) {
      ui.record?.('Already subscribed to ' + artist.name + '.');
      artist.channel = saved.channel;
      result.already++;
    } else if (saved.pending) {
      artist.pending = target.channel;
      uncertain(artist);
    } else {
      if (!saved.token) throw Error('MMRPGS could not save the subscription request. Nothing was sent.');
      const request = { ...target, token: saved.token };
      artist.pending = target.channel;
      let failure;
      try {
        ui.report('Subscribing to ' + artist.name + '…');
        const reply = await ui.post('subscription/subscribe', { channelIds: [target.channel] }, write);
        if (reply?.status === 'STATUS_FAILED' && !reply.actions && !reply.onResponseReceivedActions)
          throw Object.assign(Error('Music refused the subscription.'), {definite:true});
        if (!subscriptionConfirmed(reply, target.channel))
          throw Error('Music did not confirm the subscription.');
      } catch (error) {
        failure = error;
      }
      // Only a definite refusal or an unsent request can release this
      // reservation without confirming the subscription.
      if (!failure || failure.unsent || failure.definite) {
        await action(ui, 'subscriptionFinish', { ...request, confirmed: !failure });
        artist.pending = false;
        if (!failure) {
          result.subscribed++;
          ui.record?.('Subscribed to ' + artist.name + '.');
          artist.channel = target.channel;
        } else {
          failedChannels.add(target.channel);
          result.errors.push(artist.name + ' — No subscription was made.');
          ui.warn?.('List Artists could not subscribe to an artist.', {}, failure, undefined,
            (failure.unsent ? 'Firefox did not send the subscription for ' : 'Music refused the subscription for ') + artist.name + '.');
        }
      } else {
        uncertain(artist, failure);
      }
      reportSubscriptions();
      if (failure?.canceled || failure?.fatal) throw failure;
      continue;
    }
    reportSubscriptions();
  }
  return result;
}

export async function checkPendingSubscriptions(ui, artists = [], total) {
  const parser = makeCollectionArtistsCore({});
  const result = { confirmed: 0, absent: 0, errors: [] };
  const byChannel = new Map();
  for (const artist of artists) {
    if (!artist.pending) continue;
    if (!byChannel.has(artist.pending)) byChannel.set(artist.pending, []);
    byChannel.get(artist.pending).push(artist);
  }
  const progress = () => {
    const processed = result.confirmed + result.absent + result.errors.length;
    ui.progress?.({ 'Profiles processed': processed, 'Profiles checked': processed,
      'Profiles remaining': total == null ? undefined : total - processed,
      'Artist profiles awaiting a subscription check': total == null ? undefined : total - result.confirmed - result.absent,
      'Failed profile checks': result.errors.length, 'Subscriptions confirmed on recheck': result.confirmed,
      'Subscriptions absent on recheck': result.absent });
  };
  progress();
  let after = '';
  for (;;) {
    await ui.checkpoint();
    const page = await action(ui, 'pendingSubscriptions', { after });
    if (!page.length) return result;
    for (const request of page) {
      await ui.checkpoint();
      after = request.channel;
      ui.report('Checking a saved subscription for ' + request.name + '…');
      let info;
      try {
        if (!profileId(request.id)) throw Error('The saved artist profile is invalid.');
        info = await subscriptionProfile(ui, parser, request.id);
        if (info.channelId !== request.channel) throw Error('This profile now shows a different channel.');
      } catch (error) {
        if (error.canceled || error.fatal) throw error;
        result.errors.push(request.name + ' — The original subscription channel could not be checked.');
        ui.warn?.('List Artists could not verify a pending subscription on the original channel.',
          { 'Unverified subscriptions': result.errors.length }, error);
        progress();
        continue;
      }
      await action(ui, 'subscriptionFinish', { ...request, confirmed: info.subscribed });
      for (const artist of byChannel.get(request.channel) || []) {
        artist.pending = false;
        artist.channel = info.subscribed ? request.channel : null;
      }
      if (info.subscribed) result.confirmed++;
      else result.absent++;
      ui.record?.(info.subscribed ? 'Subscription confirmed.' : 'No subscription found. No request was sent.');
      progress();
    }
  }
}

function removalActions(batch) {
  if (!playlistId(batch.playlist) || !videoId(batch.video) || !batch.keep?.token ||
      !playlistId(batch.keep.playlist) || !batch.tokens.length || batch.tokens.length > 50 ||
      new Set(batch.tokens).size !== batch.tokens.length ||
      batch.tokens.some(id => typeof id !== 'string' || !/^[^\x00-\x20\x7f]{1,512}$/.test(id) ||
        (batch.playlist === batch.keep.playlist && batch.keep.token === id)))
    throw Error('MMRPGS could not identify the extra copies. It left those entries in place.');
  return batch.tokens.map(setVideoId => ({ action: 'ACTION_REMOVE_VIDEO', removedVideoId: batch.video, setVideoId }));
}

function confirmedRemoval(reply, batch) {
  if (editProblem(reply) || reply.status !== 'STATUS_SUCCEEDED' ||
      (reply.playlistId && reply.playlistId !== batch.playlist)) return false;
  const results = reply.playlistEditResults;
  if (results === undefined) return true;
  if (!Array.isArray(results) || results.length !== batch.tokens.length) return false;
  const outstanding = new Set(batch.tokens);
  return results.every(result => {
    const entry = result?.playlistEditVideoRemovedResultData ?? result;
    return entry && !result.error && (!result.status || result.status === 'STATUS_SUCCEEDED') &&
      (!entry.videoId || entry.videoId === batch.video) && outstanding.delete(entry.setVideoId);
  });
}

export async function removeDuplicates(ui, choice = null, job = choice?.job) {
  let previousSkipped;
  for (;;) {
    await ui.checkpoint();
    const status = await action(ui, 'duplicates');
    if (!status) return status;
    job ??= status.job;
    if (job !== status.job) throw Error('The duplicate search changed. Review the current song before continuing.');
    reportDuplicates(ui, status);
    if (!choice?.skip && previousSkipped !== undefined && status.skipped > previousSkipped) {
      ui.warn?.('Delete Duplicates could not identify or remove every extra copy of a song.');
    }
    previousSkipped = status.skipped;
    if (!status.group) return status;
    const { group } = status;
    if (choice && choice.video !== group.video) return status;
    const keep = group.keeper || choice?.keep || {
      playlist: group.copies[0]?.playlist, token: group.copies[0]?.token
    };
    const song = group.title || group.video;
    ui.report('Reviewing “' + song + '”. ' + number(status.done) + ' of ' + number(status.total) +
      ' reviewed · ' + number(status.removed) + ' extra entries removed.');
    const batch = await action(ui, 'remove', { job, video: group.video, keep, skip: Boolean(choice?.skip) });
    if (!batch) {
      ui.record?.(choice?.skip ? 'Skipped this song by choice.' : 'Finished reviewing this group.');
      continue;
    }
    let actions;
    try {
      if (batch.video !== group.video || batch.keep?.token !== keep.token || batch.keep?.playlist !== keep.playlist)
        throw Error('The choice of which copy to keep changed. MMRPGS stopped before removing more entries.');
      actions = removalActions(batch);
    } catch (error) {
      await action(ui, 'removed', { key: batch.key, unsent: true });
      throw error;
    }
    let failure, reply;
    try {
      ui.report('Removing ' + actions.length + (actions.length === 1 ? ' extra copy' : ' extra copies') +
        ' of “' + song + '” from “' + batch.title + '”…');
      reply = await ui.post('browse/edit_playlist', { playlistId: batch.playlist, actions }, write);
    } catch (error) {
      if (error.unsent || error.definite && (error.fatal || error.canceled)) {
        await action(ui, 'removed', { key: batch.key, unsent: true });
        throw error;
      }
      failure = error;
    }
    if (reply?.status === 'STATUS_FAILED' && !reply.playlistEditResults && !reply.actions &&
        (!reply.playlistId || reply.playlistId === batch.playlist))
      failure = Object.assign(Error('Music refused the removal.'), {definite:true});
    if (confirmedRemoval(reply, batch)) {
      // Recording success is separate from sending the request. A disk
      // error must leave the saved request waiting for an explicit check.
      await action(ui, 'removed', { key: batch.key });
      ui.record?.('Music confirmed ' + actions.length + (actions.length === 1 ? ' removal.' : ' removals.'));
      ui.progress?.({ 'Extra entries removed': status.removed + actions.length });
    } else if (failure?.definite) {
      await action(ui, 'removed', { key: batch.key, rejected: true });
      previousSkipped++;
      ui.warn?.('Music refused a removal. Delete Duplicates left the remaining copies of that song alone.',
        {}, failure);
    } else {
      // The helper already set this song aside before the write. A lost
      // reply must not send it back into the queue after a restart.
      ui.warn?.('Music did not confirm a removal. Delete Duplicates saved the entries for a manual check.',
        { 'Removals awaiting a check': status.pendingCount + 1 }, failure, undefined,
        'Music did not confirm a removal in “' + batch.title + '” (' + batch.playlist +
        '). MMRPGS saved the exact entries for a check and will not repeat the removal.');
      ui.progress?.({ 'Removals awaiting a check': status.pendingCount + 1 });
      if (failure?.fatal || failure?.canceled) throw failure;
    }
  }
}

function reportDuplicates(ui, status) {
  ui.progress?.({
    'Groups remaining': Math.max(0, status.total - status.done - status.pendingCount),
    'Repeated songs found': status.total, 'Repeated songs reviewed': status.done,
    'Extra entries removed': status.removed, 'Songs skipped or left incomplete': status.skipped,
    'Songs skipped by choice': status.byChoice ?? 0, 'Songs left incomplete': status.incomplete ?? 0,
    'Removals awaiting a check': status.pendingCount
  });
}

function duplicateSummary(status) {
  const check = status.pending?.refreshed ? 'Check saved result' : 'Read and check this playlist';
  const pending = status.pendingCount ? ' YouTube Music did not confirm ' + number(status.pendingCount) +
    (status.pendingCount === 1 ? ' removal.' : ' removals.') +
    (status.pending?.missing ? ' The playlist is missing from your collection.' :
      ' To check the first pending removal, choose ' + check + '.') : '';
  const skipped = status.skipped ? ' MMRPGS skipped or left unfinished ' + number(status.skipped) +
    (status.skipped === 1 ? ' song.' : ' songs.') + ' Choose Download memo for details.' : '';
  return 'Reviewed ' + number(status.done) + ' of ' + number(status.total) +
    (status.total === 1 ? ' repeated song.' : ' repeated songs.') + ' Removed ' + number(status.removed) +
    (status.removed === 1 ? ' extra entry.' : ' extra entries.') + skipped + pending;
}

export async function checkSavedRemovals(ui, status) {
  const { pending } = status;
  const current = await action(ui, 'duplicates', { pendingIndex: status.pendingIndex });
  if (!pending || current?.pending?.key !== pending.key)
    throw Error('The outstanding removals changed. Review the current check before continuing.');
  if (!pending.refreshed) await ui.refreshPlaylist(pending.playlist);
  const result = await action(ui, 'removed', { key: pending.key, afterRefresh: true });
  const checked = await action(ui, 'duplicates');
  reportDuplicates(ui, checked);
  if (result?.ambiguous) {
    ui.warn?.('Music hid or did not identify some playlist entries. The removal still needs a check.');
    ui.report('MMRPGS could not confirm the removal. Read this playlist again later or choose Leave this song alone.');
    return;
  }
  if (result?.missingKeeper)
    ui.warn?.('The chosen copy was missing after the check. Delete Duplicates left the other copies alone.');
  else if (checked.skipped > status.skipped)
    ui.warn?.('Delete Duplicates could not confirm every removal after checking the playlist.');
  ui.report('Checked the affected entries against the refreshed playlist. No deletion was repeated. ' +
    duplicateSummary(checked));
}

export async function likeSongs(ui, fresh = false, details = false) {
  const now = ui.now ?? Date.now;
  const job = await action(ui, fresh ? 'likesStart' : 'resumeLikes');
  let held = job.held;
  let last = job.lastLike === 'interrupted' ? now() : job.lastLike;
  function progress(liked, skipped) {
    ui.progress?.({ 'Songs liked': liked, 'Like requests skipped': skipped, 'Likes rejected': skipped, 'Likes to check': held });
  }
  let passed = job.passed || 0;
  function position(row) {
    const total = row.total ?? row.order?.length;
    if (row.passed > passed) ui.record?.('Passed over ' + number(row.passed - passed) +
      ' entries without sending a Like. Only available, unrated songs without a hold qualify.');
    passed = row.passed ?? passed;
    ui.progress?.({ 'Playlists to check': total, 'Playlists finished': row.index,
      'Playlists remaining': total - row.index, 'Entries passed over': passed });
  }
  position(job);
  progress(job.liked, job.skipped);
  if (job.review || job.unread || job.partial) {
    ui.warn?.('Like Songs is using saved songs. Some playlists are missing or need review.',
      { 'Unread playlists': job.unread, 'Playlists awaiting review': job.review });
  }
  if (held) {
    const { reason, status } = job.first;
    const previous = reason === 'session' ? { fatal: true } :
      ['timeout', 'network', 'invalidJson'].includes(reason) ? { metadata: { [reason]: true } } : {};
    if (status) previous.httpStatus = status;
    ui.warn?.('Like Songs will skip songs with unconfirmed Likes.', {}, Object.keys(previous).length ? previous : undefined);
  }
  if (job.skipped) ui.warn?.('YouTube Music rejected a Like request earlier in this run.',
    job.firstStatus ? { 'First rejected Like HTTP status': job.firstStatus } : {});
  for (;;) {
    await ui.checkpoint();
    // Wait before reserving another song. Closing Firefox during this wait
    // cannot leave an unsent Like awaiting a manual check.
    if (last != null) {
      const delay = Math.min(1200, last + 1200 - now());
      if (delay > 0) await ui.delay(delay);
    }
    const row = await action(ui, 'nextLike', { key: job.key, progress: true });
    if (!row) throw Error('There is no saved run. Choose Start liking songs.');
    position(row);
    if (row.done) {
      const result = { done: true, liked: row.liked, skipped: row.skipped };
      if (details) result.passed = passed;
      if (held) result.held = held;
      return result;
    }
    ui.progress?.({ 'Current playlist number': row.index + 1, 'Playlists to check': row.total });
    ui.report('Liking “' + row.title + '” in ' + row.playlistTitle + '. Playlist ' + (row.index + 1) +
      ' of ' + row.total + ' · ' + number(row.liked) + ' liked · ' + number(row.skipped) + ' rejected.');
    const attempt = { playlist: row.playlist, position: row.position, video: row.video, token: row.token };
    try {
      if (!videoId(row.video)) throw Error('The saved song has no usable video ID.');
      await ui.checkpoint();
    } catch (error) {
      await action(ui, 'liked', { ...attempt, result: 'unsent' });
      throw error;
    }
    let result = 'liked', failure;
    try {
      await ui.like(row.video);
    } catch (error) {
      failure = error;
      if (error.unsent) result = 'unsent';
      else if (error.definite || [400, 403, 404, 410, 413, 429].includes(error.httpStatus)) {
        result = error.fatal ? 'refused' : 'rejected';
      } else result = 'uncertain';
    }
    // A successful dispatch counts as a like. A failed local save must
    // leave the reservation intact even if Music already accepted the Like.
    last = now();
    const cause = ['timeout', 'network', 'invalidJson'].find(key => failure?.metadata?.[key]) ||
      (failure?.fatal ? 'session' : undefined);
    await action(ui, 'liked', { ...attempt, result, now: last, cause, status: failure?.httpStatus });
    if (result === 'unsent') ui.record?.('Firefox did not send this Like.');
    if (result === 'refused') ui.record?.('Music refused this Like. The saved position has not changed.');
    if (result === 'liked') ui.record?.('Liked “' + row.title + '” and updated all saved copies.');
    if (result === 'uncertain') held++;
    progress(row.liked + Number(result === 'liked'), row.skipped + Number(result === 'rejected'));
    if (result === 'rejected') {
      ui.warn?.('YouTube Music rejected a Like request. Like Songs skipped that song.', {}, failure, undefined,
        'YouTube Music rejected the Like for “' + row.title + '”. Like Songs skipped this song.');
    } else if (result === 'uncertain') {
      ui.warn?.('YouTube Music did not confirm a Like. Like Songs will not repeat it.', {}, failure, undefined,
        'YouTube Music did not confirm the Like for “' + row.title + '”. Like Songs will not repeat it.');
    }
    if (failure && (failure.unsent || failure.fatal || failure.canceled || failure.offline)) throw failure;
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

function controls(ui, tool) {
  const monitor = createImportProgress(ui.el, tool);
  ui.section(tool).append(monitor.panel);
  const e = ui.el;
  const run = (name, fn, style = '') => e('button', {
    type: 'button', class: style, 'data-run': true, onclick: () => ui.run(name, fn)
  }, name);
  return {
    e, monitor,
    card: (...children) => e('div', { class: 'card stack' }, ...children),
    row: (...children) => e('div', { class: 'row' }, ...children),
    note: text => e('p', { class: 'muted' }, text),
    link: (name, path) => e('a', { href: 'https://music.youtube.com/' + path,
      target: '_blank', rel: 'noopener noreferrer' }, name),
    run, monitored: (name, fn, style) => run(name, () => {
      ui.watch(monitor);
      return fn();
    }, style),
    field: (name, input) => e('label', {}, name, input),
    input: (type, value, attrs = {}) => e('input', { type, value, ...attrs })
  };
}

export function defaultPlaylistName(date = new Date()) {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return 'Music Taste ' + date.getFullYear() + '-' + month + '-' + day;
}

function mountRandom(ui) {
  const { e, card, row, note, link, run, monitored, field, input } = controls(ui, 'random');
  const title = input('text', defaultPlaylistName(), { maxlength: 150 });
  // The dashboard can stay open overnight. Only an untouched suggestion follows the date.
  let edited = false;
  title.oninput = () => { edited = true; };
  function updateName() {
    if (!edited && title.value === title.defaultValue) {
      const today = defaultPlaylistName();
      if (title.value !== today) title.value = title.defaultValue = today;
    }
  }
  title.onfocus = updateName;
  const count = input('number', 2000, { min: 1, max: 5000 });
  const percent = input('number', 0.15, { min: '0.01', max: 100, step: '0.01' });
  const check = input('checkbox', 'yes');
  const limit = e('output', {'aria-live':'polite'});
  const sampler = makeCollectionSamplerCore({});
  function updateLimit() {
    try {
      if (!count.checkValidity() || !count.value) throw Error();
      const maximum = sampler.artistLimit(count.valueAsNumber, percent.valueAsNumber);
      limit.textContent = 'Up to ' + number(maximum) + (maximum === 1 ? ' song' : ' songs') + ' per artist in this playlist';
    } catch {
      limit.textContent = 'Enter 1 to 5,000 songs and a percentage from 0.01 to 100 with up to two decimal places.';
    }
  }
  count.oninput = percent.oninput = updateLimit;
  updateLimit();
  const pending = card(), results = e('div', { class: 'stack' }), coverage = note('');
  pending.hidden = true;
  function showResult(result, created = true) {
    const s = result.selection;
    const verified = 'Verified ' + number(result.count) + ' of ' + number(s?.requested ?? result.count) +
      ' requested songs.' + (s?.highest ? ' The highest count for one artist was ' + number(s.highest) + '.' : '');
    const details = [link(result.title, 'playlist?list=' + result.destination), e('p', {}, verified)];
    if (s?.highest > s?.limit)
      details.push(note('This older selection already exceeded its original limit.'));
    if (s?.disliked) details.push(note('Skipped ' + number(s.disliked) +
      (s.disliked === 1 ? ' song you disliked.' : ' songs you disliked.')));
    if (s?.rejected) details.push(note('Music marked ' + number(s.rejected) + ' unavailable.'));
    if (s?.failedChecks) details.push(note('Music gave no playback result for ' + number(s.failedChecks) +
      (s.failedChecks === 1 ? ' song.' : ' songs.')));
    results.prepend(card(...details));
    ui.report((created ? 'Created “' + result.title + '”. ' : '“' + result.title + '” is ready. ') + verified + (s?.disliked ?
      ' Skipped ' + number(s.disliked) + (s.disliked === 1 ? ' disliked song.' : ' disliked songs.') : ''));
  }
  const create = monitored('Create playlist', async () => {
    updateName();
    showResult(await createListeningPlaylist(ui, {
      title: title.value, count: count.valueAsNumber, percent: percent.valueAsNumber, checkPlayback: check.checked
    }));
  }, 'primary');
  const form = card(coverage, row(field('Playlist name', title), field('Songs', count), field('Maximum per artist (%)', percent), limit),
    note('Random Songs creates a private playlist. Each collaboration counts toward every credited artist. ' +
      'If the draw falls short, Random Songs stops before creating a playlist.'),
    note('Before adding each group of songs, Random Songs checks your ratings on YouTube Music. ' +
      'It looks for replacements for songs you disliked and keeps any song whose rating is unclear or missing.'),
    e('label', {}, check, ' Check playback on YouTube Music before creating the playlist'),
    note('When you check playback, Random Songs looks for replacements for unavailable songs and failed checks.'),
    row(create));
  ui.section('random').append(form, pending, results);
  ui.onRefresh(async () => {
    if (ui.active() !== 'random') return;
    updateName();
    const status = await action(ui, 'sampleStatus');
    const { job, unread, older, hidden, incomplete, review, eligible } = status;
    form.hidden = create.hidden = Boolean(job);
    create.toggleAttribute('data-unavailable', !eligible);
    create.disabled = !eligible;
    pending.hidden = !job;
    pending.replaceChildren();
    if (!job) {
      coverage.textContent = [
        eligible ? 'Random Songs can choose from ' + number(eligible) +
          (eligible === 1 ? ' distinct song' : ' distinct songs') + ' saved on this computer.' :
          'No saved songs are eligible. Use Collection to read your numbered playlists.',
        unread ? 'Playlists not yet read are excluded (' + number(unread) + ').' : '',
        older ? 'The selection includes the last saved copies of playlists awaiting a refresh (' + number(older) + ').' : '',
        incomplete ? 'Music did not return the entire library list.' : '',
        hidden ? 'The selection excludes entries hidden by Music (' + number(hidden) + ').' : '',
        review ? 'Some restored playlists may be out of date.' : ''
      ].filter(Boolean).join(' ');
      return;
    }
    const discard = run('Discard saved selection', async () => {
      if (await ui.confirm('Discard the saved selection for “' + job.title + '”? MMRPGS will lose the information ' +
          'it needs to finish the playlist. Any playlist already created stays in YouTube Music.')) {
        await action(ui, 'discardSample', { key: job.key });
        ui.report('The saved selection was discarded. YouTube Music was unchanged.');
      } else ui.report('The unfinished selection is still saved.');
    }, 'danger');
    pending.append(e('h2', {}, 'Saved selection · ' + job.title));
    if (!job.unsafe) pending.append(note(number(job.ids.length) +
      (job.ids.length === 1 ? ' song selected. ' : ' songs selected. ') +
      (job.summary?.limit ? 'The saved limit is ' + number(job.summary.limit) + ' per artist.' : '')));
    if (job.unsafe) {
      pending.append(note('The saved destination now conflicts with a collection playlist or another edit. ' +
        'MMRPGS will not add songs to it.'), row(discard));
    } else if (job.destination) {
      pending.append(note(job.confirmed === job.ids.length ?
        'MMRPGS sent all the songs. Finish saved playlist checks the playlist without sending them again.' :
        'MMRPGS checks which songs are already in the playlist before adding the rest.'),
        row(monitored('Finish saved playlist', async () => showResult(await finishListeningPlaylist(ui, job.key), false), 'primary'),
          link('Open playlist', 'playlist?list=' + job.destination), discard));
    } else if (job.creationReady) {
      pending.append(note('The creation request did not go through. Random Songs will check ratings again before trying the saved selection.'),
        row(monitored('Create saved playlist', async () => showResult(await createSavedPlaylist(ui, job)), 'primary'), discard));
    } else {
      const address = input('text', '');
      pending.append(note('Music may have created this playlist. Look for it in YouTube Music. If you find it, ' +
        'paste its address here. MMRPGS will check the owner, name and songs without adding anything. ' +
        'If you are sure the playlist does not exist, discard this selection before starting again.'),
        field('New listening playlist address', address),
        row(monitored('Check this listening playlist', async () => {
          const result = await checkListeningPlaylist(ui, job, address.value);
          if (result) showResult(result, false);
          else ui.report('MMRPGS found the playlist. Choose Finish saved playlist to add the remaining songs.');
        }, 'primary'), discard));
    }
  });
}

function artistCoverage(status) {
  const lines = [status.saved ? 'List Artists uses ' + number(status.saved) +
    (status.saved === 1 ? ' saved playlist.' : ' saved playlists.') :
    'No playlists have been read. Use Collection to read your numbered playlists.'];
  if (status.incomplete) lines.push('The library list was incomplete. Some playlists may be missing.');
  if (status.unread) lines.push('The count excludes unread playlists (' + number(status.unread) + ').');
  if (status.older) lines.push('For playlists awaiting a refresh (' + number(status.older) +
    '), the count uses the last saved copy.');
  if (status.review) lines.push('Some restored playlists may be out of date. Review them in Collection.');
  if (status.hidden) lines.push('The count excludes entries hidden by Music (' + number(status.hidden) + ').');
  if (status.unresolved || status.waiting) lines.push('Some credits are missing or awaiting another check. ' +
    'Choose Read missing album credits in Collection to check them.');
  return lines.join(' ');
}

function mountArtists(ui) {
  const { e, card, row, note, link, run, monitored, field, input, monitor } = controls(ui, 'artists');
  const minimum = input('number', 15, { min: 1 });
  const subscribe = e('input', { type: 'checkbox', autocomplete: 'off' });
  const output = card(), summary = e('p'), list = e('div', { class: 'stack' });
  const coverage = note(''), pending = card(), recheck = e('div', { role: 'status' });
  let result, namesakes, page = 0;
  function display(start = page) {
    page = start;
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
        e('td', {}, artist.channel ? 'Subscribed' : artist.pending ? 'Needs a check' :
          profileId(artist.id) ? 'Unconfirmed' : 'Missing artist link')));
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
    monitor.panel.hidden = !doSubscribe;
    if (doSubscribe) ui.watch(monitor);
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
    const title = e('h2', {}, 'Last list · ' + number(result.count) +
      (result.count === 1 ? ' qualifying artist' : ' qualifying artists') + ' · minimum of ' + number(threshold));
    const notice = e('span', { role: 'status' });
    const copy = e('button', { onclick: async () => {
      try {
        await navigator.clipboard.writeText(result.text);
        notice.textContent = 'Copied the artist names and their song counts.';
      } catch {
        notice.textContent = 'Firefox could not copy the list. Use Download list to save it.';
      }
    } }, 'Copy list');
    const download = e('button', { onclick: () => {
      try {
        downloadText('MMRPGS-artists.csv', result.text);
        notice.textContent = 'Look for MMRPGS-artists.csv in Firefox downloads.';
      } catch {
        notice.textContent = 'Firefox could not start the download. Use Copy list instead.';
      }
    } }, 'Download list');
    output.replaceChildren(row(title, copy, download), notice);
    if (result.unassigned) output.append(note('MMRPGS could not assign ' + number(result.unassigned) +
      (result.unassigned === 1 ? ' song' : ' songs') + ' to an artist.' +
      (result.ambiguous ? ' Several artists shared the name on ' + number(result.ambiguous) + ' of those credits.' : '')));
    output.append(summary, list);
    recheck.replaceChildren();
    display(0);
    summary.textContent = '';
    if (!doSubscribe) {
      ui.report('The artist list is ready to copy or download.');
      return;
    }
    let totals;
    try {
      totals = await subscribeArtists(ui, result.artists);
    } finally {
      display();
      if (!totals) summary.textContent = 'Subscriptions stopped. The artist list is ready to copy or download.';
    }
    summary.textContent = 'Artist profiles · ' + number(totals.subscribed) + ' newly subscribed · ' +
      number(totals.already) + ' already subscribed · ' + number(totals.unlinked) + ' without links · ' +
      number(totals.errors.length - totals.pending) + ' failed · ' + number(totals.pending) + ' awaiting a check.' +
      (totals.pending ? ' Choose Check pending subscriptions.' : '') +
      (totals.errors.length > totals.pending ? ' See Subscription problems during the last list for details.' : '');
    if (totals.errors.length) output.append(e('details', {},
      e('summary', {}, 'Subscription problems during the last list'),
      e('textarea', { readonly: true, rows: 6, 'aria-label': 'Subscription problems' }, totals.errors.join('\n'))));
    ui.report(summary.textContent);
  }
  async function check(total) {
    recheck.replaceChildren();
    summary.textContent = '';
    let totals;
    try {
      totals = await checkPendingSubscriptions(ui, result?.artists, total);
    } finally {
      if (result) display();
    }
    const message = 'Subscription checks · ' + number(totals.confirmed) + ' confirmed · ' +
      number(totals.absent) + ' not subscribed · ' + number(totals.errors.length) + ' still pending.' +
      (totals.absent ? ' To subscribe, check Subscribe to qualifying artists on YouTube Music and choose List artists.' : '');
    recheck.append(note(message));
    if (totals.errors.length) recheck.append(e('textarea', { readonly: true, rows: 4,
      'aria-label': 'Subscription checks that failed' }, totals.errors.join('\n')));
    ui.report(message);
  }
  ui.onRefresh(async () => {
    if (ui.active() !== 'artists') return;
    const status = await action(ui, 'artistStatus');
    coverage.textContent = artistCoverage(status);
    pending.hidden = !status.pending;
    if (status.pending) {
      const verify = monitored('Check pending subscriptions', () => check(status.pending));
      verify.setAttribute('data-recovery', '');
      pending.replaceChildren(
        note('YouTube Music did not confirm ' + number(status.pending) +
          (status.pending === 1 ? ' subscription.' : ' subscriptions.') +
          ' Check just the affected profiles. This check never sends a subscription request.'),
        row(verify));
    }
  });
  pending.hidden = true;
  output.hidden = true;
  ui.section('artists').append(
    card(coverage, row(field('Minimum songs per artist', minimum),
      e('label', {}, subscribe, ' Subscribe to qualifying artists on YouTube Music')),
      note('Count each song once for the album artist. On Various Artists albums the first track artist receives credit. ' +
        'Leave the checkbox clear to make the list entirely on this computer. Raising the minimum leaves existing subscriptions in place.'),
      row(run('List artists', generate, 'primary'))),
    pending, recheck, output
  );
}

function mountDuplicates(ui) {
  const { e, card, row, note, link, run, monitor } = controls(ui, 'duplicates');
  const coverage = note(''), progress = e('p'), checks = card(), detail = card();
  let generation = 0, page = {}, currentJob;
  checks.hidden = detail.hidden = true;
  const review = async choice => {
    monitor.panel.hidden = true;
    const result = await removeDuplicates(ui, choice);
    ui.report(duplicateSummary(result));
  };
  const start = run('Find duplicates', async () => {
    monitor.panel.hidden = true;
    ui.report('Counting repeated songs in your saved collection…');
    const old = await action(ui, 'duplicates');
    if (old && !(await ui.confirm('Restart the search? This clears saved choices and the memo. Removed entries stay removed.'))) {
      ui.report('MMRPGS kept your previous search, choices and memo.');
      return;
    }
    await action(ui, 'duplicatesStart');
    const status = await action(ui, 'duplicates');
    reportDuplicates(ui, status);
    ui.report(status.total ? 'Found ' + number(status.total) +
      (status.total === 1 ? ' song with multiple copies.' : ' songs with multiple copies.') :
      'No song appears more than once in the saved collection.');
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
    if (await ui.confirm('Keep the first copy in playlist order unless you already chose one? ' +
        'Music will permanently remove editable extra entries. MMRPGS skips songs whose first copy it ' +
        'cannot identify and leaves unconfirmed removals for you to check.')) {
      ui.watch(monitor);
      const result = await removeDuplicates(ui, null, currentJob);
      ui.report(duplicateSummary(result));
    }
  }, 'danger');
  ui.section('duplicates').append(card(
    note('Find repeated video IDs locally. You can choose a copy to keep or skip a song. ' +
      'Automatic mode follows the Roman numerals and then the order in each playlist. ' +
      'Removing an entry changes YouTube Music immediately.'),
    coverage, row(start, automatic, memo), progress), checks, detail);
  const turn = (name, offset, pendingIndex) => run(name, () => {
    page = { offset, pendingIndex };
    ui.report('Showing the saved choices for this search.');
  });
  async function display() {
    const request = ++generation;
    const options = page;
    page = {};
    const [status, collection] = await Promise.all([action(ui, 'duplicates', options), ui.db('collection.status')]);
    if (request !== generation || ui.active() !== 'duplicates') return;
    currentJob = status?.job;
    coverage.textContent = !collection.usable ? 'Read a playlist in Collection before looking for duplicates.' :
      (!collection.ready || collection.incompleteList || collection.hidden || collection.restoreReview) ?
        'The search compares only saved copies. Some playlists or entries may be missing or out of date.' : '';
    coverage.hidden = !coverage.textContent;
    memo.hidden = !status;
    automatic.hidden = !status?.group;
    start.toggleAttribute('data-unavailable', !collection.usable);
    start.disabled = !collection.usable;
    start.hidden = Boolean(status?.pending);
    start.textContent = status ? 'Restart search' : 'Find duplicates';
    detail.hidden = !status?.group;
    detail.replaceChildren();
    progress.textContent = status ? duplicateSummary(status) : '';
    checks.hidden = !status?.pending;
    checks.replaceChildren();
    if (status?.pending) {
      const {pending, pendingIndex, pendingCount} = status;
      const name = '“' + pending.title + '” (' + pending.playlist + ')';
      checks.append(e('h2', {}, 'Unconfirmed removal ' + number(pendingIndex + 1) + ' of ' + number(pendingCount)),
        row(link('Open song ' + pending.video, 'watch?v=' + pending.video)),
        e('p', {}, pending.missing ? name + ' is no longer in the collection. MMRPGS cannot check this removal.' :
          (pending.ambiguous ? 'Music hid or did not identify some entries. ' : '') +
          'Check only ' + name + '. This check never repeats the removal.'));
      const choices = row();
      if (!pending.missing)
        choices.append(run(pending.refreshed ? 'Check saved result' : 'Read and check this playlist',
          () => checkSavedRemovals(ui, status), 'primary'));
      if (pending.missing || (pending.ambiguous && !pending.refreshed))
        choices.append(run('Leave this song alone', async () => {
          if (!await ui.confirm('Stop checking this song? Music may already have removed entries. ' +
              'The memo will record the unconfirmed result.')) return;
          await action(ui, 'removed', { key: pending.key, skipMissing: true });
          ui.report('Stopped checking this song. No deletion was repeated.');
        }));
      const offset = status.group?.offset ?? 0;
      if (pendingIndex) choices.append(turn('Previous check', offset, pendingIndex - 1));
      if (pendingIndex + 1 < pendingCount) choices.append(turn('Next check', offset, pendingIndex + 1));
      checks.append(choices);
    }
    if (!status?.group) return;
    const { job, group, pendingIndex } = status;
    const { offset } = group;
    detail.append(e('h2', {}, link(group.title || group.video, 'watch?v=' + group.video)),
      note([group.artists.map(a => a.name).join(', '), group.duration, group.video].filter(Boolean).join(' · ')));
    if (group.keeper) {
      detail.append(note('You chose to keep a copy in playlist ' + group.keeper.playlist + '.'),
        row(run('Finish this song', () => review({ job, video: group.video }), 'danger')));
    } else {
      detail.append(note('Choose Keep this copy beside the entry you want to keep. YouTube Music will remove the other identifiable, editable copies.'));
      for (const copy of group.copies) {
        const keep = { playlist: copy.playlist, token: copy.token };
        const position = copy.title + ' (' + copy.playlist + ') · saved position ' + number(copy.position);
        const choice = row(link(position, 'playlist?list=' + copy.playlist));
        if (!copy.removable) choice.append(note(copy.token ? 'Read-only' : 'Missing entry identifier'));
        if (copy.token) choice.append(run('Keep this copy', () => review({ job, video: group.video, keep })));
        detail.append(choice);
      }
      const pages = row();
      if (offset > 0) pages.append(turn('Previous copies', offset - 200, pendingIndex));
      if (offset + 200 < group.total) pages.append(turn('More copies', offset + 200, pendingIndex));
      if (pages.childElementCount) detail.append(pages);
    }
    detail.append(row(run('Skip this song', () => review({ job, video: group.video, skip: true }))));
  }
  ui.onRefresh(async () => {
    if (ui.active() === 'duplicates') await display();
    else generation++;
  });
}

function mountLikes(ui) {
  const { e, card, row, note, run, monitored, link, monitor } = controls(ui, 'likes');
  const summary = e('p'), coverage = note(''), review = card();
  let reviewAfter = '';
  review.hidden = true;
  const runLikes = async fresh => {
    review.hidden = summary.hidden = true;
    const result = await likeSongs(ui, fresh, true);
    ui.report('Finished checking the saved songs. ' + number(result.liked) + (result.liked === 1 ? ' song' : ' songs') +
      ' liked.' + (result.passed ? ' Skipped ' + number(result.passed) + (result.passed === 1 ? ' entry.' : ' entries.') : '') + (result.skipped ? ' Music rejected ' + number(result.skipped) +
        (result.skipped === 1 ? ' Like.' : ' Likes.') : '') +
      (result.held ? ' See Likes to check for ' + number(result.held) +
        (result.held === 1 ? ' unconfirmed request.' : ' unconfirmed requests.') : ''));
  };
  const start = monitored('Start liking songs', () => runLikes(true), 'primary');
  const resume = monitored('Resume liking songs', () => runLikes(false), 'primary');
  const restart = run('Start over', async () => {
    if (await ui.confirm('Replace the saved order and start again? Previous likes stay in place. ' +
      'Like Songs can retry rejected songs. Unconfirmed Likes stay on hold.')) {
      ui.watch(monitor);
      await runLikes(true);
    } else ui.report('Like Songs kept your saved order and position.');
  });
  ui.section('likes').append(card(
    note('Like Songs visits saved playlists in random order. It skips unavailable songs, existing ratings and unknown ratings. ' +
      'After a successful request, MMRPGS marks every saved copy as liked without rereading the playlist.'),
    note('Requests are at least 1.2 seconds apart. You can stop and resume after restarting Firefox.'),
    coverage, row(start, resume, restart), summary), review);
  function displayReview(state) {
    review.replaceChildren();
    review.hidden = !state.held;
    if (!state.held) return;
    const { video, token, title } = state.first;
    const record = async liked => {
      await action(ui, 'resolveLike', { video, token, liked });
      reviewAfter = '';
      ui.report(liked ? 'Recorded your Like on this computer. No request was sent.' :
        'A new run can like this song if it is still eligible. No request was sent.');
    };
    const choices = row(run('Mark as liked here', () => record(true)),
      run('Allow a later Like', () => record(false)));
    if (state.held > 1) choices.append(run('Next song to check', async () => {
      reviewAfter = video;
      ui.report('Showing another unconfirmed Like.');
    }));
    review.append(e('h2', {}, 'Likes to check (' + number(state.held) + ')'),
      note(state.first.reason === 'legacy' ? 'The previous version could not record whether it sent this Like.' :
        'Music may already have received this Like. Like Songs will skip this song, even in a new run.'),
      link(title || video, 'watch?v=' + encodeURIComponent(video)),
      note('Open the song in YouTube Music and check its rating. If you see a Like, choose Mark as liked here. ' +
        'If the song is unrated, choose Allow a later Like to include it in a new run. ' +
        'If you see a dislike or cannot tell, leave the song here. Neither button changes YouTube Music.'), choices);
  }
  ui.onRefresh(async () => {
    if (ui.active() !== 'likes') return;
    const job = await action(ui, 'likeStatus');
    const state = await action(ui, 'likeReview', { after: reviewAfter });
    const unfinished = Boolean(job && job.index < job.order.length);
    start.hidden = unfinished || !state.usable;
    resume.hidden = restart.hidden = !unfinished || !state.usable;
    coverage.textContent = !state.usable ? 'Read a playlist in Collection before liking songs.' :
      (state.unread || state.partial ? 'Like Songs can use the playlists saved so far. ' : '') +
      (state.review ? 'Like Songs skips songs in playlists that may have changed since the backup. ' +
        'Refresh those playlists in Collection before starting a new run to include them.' : '');
    coverage.hidden = !coverage.textContent;
    summary.hidden = !job;
    summary.textContent = job ? number(job.index) + ' of ' + number(job.order.length) + ' playlists finished · ' +
      number(job.liked) + ' liked · ' + number(job.passed || 0) + ' entries passed over · ' + number(job.skipped) + ' rejected.' : '';
    displayReview(state);
  });
}

export function mountActions(ui) {
  mountRandom(ui);
  mountArtists(ui);
  mountDuplicates(ui);
  mountLikes(ui);
}

