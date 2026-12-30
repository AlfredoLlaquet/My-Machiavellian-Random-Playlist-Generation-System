import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nativeFixture } from './native-fixture.mjs';
import { createReport } from '../extension/diagnostics.js';
import {
  createListeningPlaylist, drawSongs, finishListeningPlaylist, listArtists,
  subscribeArtists, removeDuplicates, checkSavedRemovals, likeSongs
} from '../extension/actions.js';

const artist = { id: 'UC' + 'a'.repeat(22), name: 'Snow, "Rain" and Friends' };
const other = { id: 'UC' + 'b'.repeat(22), name: 'Water' };
const channel = 'UC' + 'c'.repeat(22);
const first = { id: 'PL_first', title: "Alfredo's __I__" };
const second = { id: 'PL_second', title: "Alfredo's __II__" };
const vid = n => String(n).padStart(11, '0');
const song = (n, fields = {}) => ({
  id: vid(n), title: 'Track ' + n, artists: [artist], owner: artist, rating: 'unrated',
  setVideoId: 'entry_' + n, ...fields
});
const options = { title: 'A new private mix', count: 125, percent: 100, checkPlayback: false };
const succeeded = { status: 'STATUS_SUCCEEDED' };
const unrated = ids => ({ queueDatas: ids.map(videoId => ({
  content: { playlistPanelVideoRenderer: { videoId, likeStatus: 'INDIFFERENT' } }
})) });

test('a playlist ID alongside a creation failure cannot authorize more additions', async t => {
  const ui = await setup(t, Array.from({length:51}, (_,i) => song(i)));
  const calls = [];
  ui.post = (endpoint, body) => {
    calls.push(endpoint);
    if (endpoint === 'music/get_queue') return unrated(body.videoIds);
    return {playlistId:'PL_new', status:'STATUS_FAILED'};
  };
  await assert.rejects(createListeningPlaylist(ui, {...options, count:51}), /confirm creation/);
  const original = await ui.db('actions.sample');
  const backup = await ui.db('collection.backup');
  for (let i=0; i<2; i++) {
    const {key, sequence} = await ui.db('actions.sample');
    await ui.db('collection.restore', backup);
    await assert.rejects(ui.db('actions.sampleAdvance', {key, sequence, refused:true}), /changed/);
  }
  await ui.restart();
  const restored = await ui.db('actions.sample');
  assert.deepEqual(restored.ids, original.ids);
  assert.equal(restored.destination, null);
  assert.ok(!restored.creationReady);
  assert.deepEqual(calls, ['music/get_queue', 'playlist/create']);
});

test('List Artists never subscribes using a failed profile that happens to contain a channel', async t => {
  const ui = await setup(t, [song(1)]);
  const calls = [];
  ui.post = endpoint => {
    calls.push(endpoint);
    return {status:'STATUS_FAILED', header:{subscribeButtonRenderer:{channelId:channel,subscribed:false}}};
  };
  const result = await subscribeArtists(ui, (await listArtists(ui, 1)).artists);
  assert.equal(result.errors.length, 1);
  assert.deepEqual(calls, ['browse']);
  assert.deepEqual(await ui.db('actions.pendingSubscriptions'), []);
});

test('a negative subscription update overrides a conflicting success label', async t => {
  const ui = await setup(t, [song(1)]);
  ui.post = endpoint => endpoint === 'browse' ?
    {header:{subscribeButtonRenderer:{channelId:channel,subscribed:false}}} :
    {...succeeded, actions:[{updateSubscribeButtonAction:{channelId:channel,subscribed:false}}]};
  const result = await subscribeArtists(ui, (await listArtists(ui, 1)).artists);
  assert.equal(result.subscribed, 0);
  await ui.restart();
  assert.deepEqual((await ui.db('actions.pendingSubscriptions')).map(item => item.channel), [channel]);
});

test('a different channel cannot confirm the requested subscription', async t => {
  const ui = await setup(t, [song(1)]);
  ui.post = endpoint => endpoint === 'browse' ?
    {header:{subscribeButtonRenderer:{channelId:channel,subscribed:false}}} :
    {...succeeded, actions:[{updateSubscribeButtonAction:{channelId:other.id,subscribed:true}}]};
  const result = await subscribeArtists(ui, (await listArtists(ui, 1)).artists);
  assert.equal(result.subscribed, 0);
  await ui.restart();
  assert.deepEqual((await ui.db('actions.pendingSubscriptions')).map(item => item.channel), [channel]);
});

test('an error alert with a button keeps a deletion unconfirmed despite a success label', async t => {
  const ui = await setup(t, [song(1)], [song(1)]);
  await ui.db('actions.duplicatesStart');
  ui.post = () => ({...succeeded, alerts:[{alertWithButtonRenderer:{type:'ERROR'}}]});
  const result = await removeDuplicates(ui);
  assert.equal(result.removed, 0);
  await ui.restart();
  assert.equal((await ui.db('actions.duplicates')).pendingCount, 1);
  assert.equal((await ui.db('collection.status')).entries, 2);
});

async function setup(t, songs, extras = []) {
  const ui = await nativeFixture(t);
  await ui.db('refresh.begin', { mode: 'all', playlists: [first, second] });
  await ui.db('refresh.playlist', { id: first.id, rows: songs, owned: true });
  await ui.db('refresh.playlist', { id: second.id, rows: extras, owned: true });
  await ui.db('refresh.finish');
  ui.delay = () => {};
  ui.counts = {};
  ui.warnings = [];
  ui.progress = counts => Object.assign(ui.counts, counts);
  ui.warn = (message, counts, error) => ui.warnings.push({ message, counts, status: error?.httpStatus });
  return ui;
}

function readDestination(tracks) {
  return { contents: { musicPlaylistShelfRenderer: {
    playlistId: 'PL_new', contents: tracks.map(videoId => ({
      musicResponsiveListItemRenderer: { playlistItemData: { videoId } }
    }))
  } } };
}

test('after a lost response, Random Songs checks ratings again only for songs still to be added', async t => {
  const ui = await setup(t, Array.from({ length: 130 }, (_, i) => song(i)));
  let created = 0, interrupted = false;
  const destination = [], checks = [];
  ui.post = (endpoint, body, settings) => {
    if (endpoint === 'music/get_queue') {
      checks.push([...body.videoIds]);
      return unrated(body.videoIds);
    }
    if (endpoint === 'browse') {
      assert.deepEqual(body, { browseId: 'VLPL_new' });
      return readDestination(destination);
    }
    assert.equal(settings.write, true);
    if (endpoint === 'playlist/create') {
      assert.equal(body.privacyStatus, 'PRIVATE');
      assert.equal(body.videoIds.length, 50);
      destination.push(...body.videoIds);
      created++;
      return { playlistId: 'PL_new' };
    }
    assert.equal(endpoint, 'browse/edit_playlist');
    assert.equal(body.playlistId, 'PL_new');
    const ids = body.actions.map(entry => entry.addedVideoId);
    if (!interrupted) {
      destination.push(...ids.slice(0, 3));
      interrupted = true;
      throw Error('A response was lost.');
    }
    destination.push(...ids);
    return succeeded;
  };
  await assert.rejects(createListeningPlaylist(ui, options), /lost/);
  const job = await ui.db('actions.sample');
  assert.deepEqual(checks, [job.ids.slice(0, 50), job.ids.slice(50, 100)]);
  assert.equal(destination.length, 53);
  assert.equal(job.confirmed, 50);
  assert.equal(ui.counts['Songs accepted'], 50);
  await ui.restart();
  destination.unshift(vid(10000));
  await assert.rejects(finishListeningPlaylist(ui), error => error.display.includes('1 unexpected song'));
  assert.equal(checks.length, 2);
  destination.shift();
  const result = await finishListeningPlaylist(ui);
  assert.equal(result.destination, 'PL_new');
  assert.equal(created, 1);
  assert.deepEqual(checks.slice(2), [job.ids.slice(53, 103), job.ids.slice(103)]);
  assert.deepEqual(job.ids, destination);
  assert.equal(new Set(destination).size, options.count);
  assert.equal(await ui.db('actions.sample'), null);
  assert.equal((await ui.db('collection.status')).songs, 130);
  assert.equal(ui.counts['Songs accepted'], options.count);
  assert.deepEqual(ui.warnings, []);
});

test('a collection playlist ID returned during creation can never receive a sampled song', async t => {
  const ui = await setup(t, [song(1)]);
  const requests = [];
  ui.post = (endpoint, body) => {
    requests.push(endpoint);
    if (endpoint === 'music/get_queue') return unrated(body.videoIds);
    return { playlistId: first.id };
  };
  await assert.rejects(createListeningPlaylist(ui, { ...options, count: 1 }), /safely/);
  await ui.restart();
  await assert.rejects(finishListeningPlaylist(ui), /unknown/);
  assert.deepEqual(requests, ['music/get_queue', 'playlist/create']);
  await ui.db('actions.discardSample');
  await assert.rejects(createListeningPlaylist(ui, { ...options, title: first.title }), /numbered/);
  assert.deepEqual(requests, ['music/get_queue', 'playlist/create']);
});

test('optional playback checks replace a rejected track while preserving artists and the saved collection', async t => {
  const ui = await setup(t, [song(1), song(2), song(3)]);
  const checks = [];
  ui.post = (endpoint, body) => {
    assert.equal(endpoint, 'player');
    checks.push(body.videoId);
    return { playabilityStatus: checks.length === 1 ? { status: 'ERROR', reason: 'Removed' } : { status: 'OK' } };
  };
  const selection = await drawSongs(ui, { count: 2, percent: 100, checkPlayback: true });
  assert.equal(selection.rejected, 1);
  assert.equal(selection.highest, 2);
  assert.equal(selection.ids.includes(checks[0]), false);
  assert.equal(checks.length, 3);
  assert.equal(new Set(checks).size, 3);
  assert.equal((await ui.db('collection.status')).eligible, 3);
  assert.equal(ui.counts['Unavailable songs found during playback checks'], 1);
  assert.deepEqual(ui.warnings, []);
});

test('listing is local, failed subscriptions resume without requesting confirmed artist pages', async t => {
  const ui = await setup(t, [song(1), song(2), song(3, { owner: other })], [song(1)]);
  const result = await listArtists(ui, 1);
  assert.equal(result.text, '"Snow, ""Rain"" and Friends",2\n"Water",1');
  const pages = [];
  let writes = 0;
  ui.post = (endpoint, body, settings) => {
    if (endpoint === 'browse') {
      pages.push(body.browseId);
      if (body.browseId === other.id && pages.length <= 2) throw Error('Temporarily unavailable.');
      return { header: { subscribeButtonRenderer: {
        channelId: channel, subscribed: body.browseId === other.id
      } } };
    }
    writes++;
    assert.equal(endpoint, 'subscription/subscribe');
    assert.equal(settings.write, true);
    assert.deepEqual(body, { channelIds: [channel] });
    return succeeded;
  };
  let subscriptions = await subscribeArtists(ui, result.artists);
  assert.equal(subscriptions.subscribed, 1);
  assert.equal(subscriptions.errors.length, 1);
  assert.equal(ui.counts['New subscriptions'], 1);
  assert.equal(ui.counts['Failed subscription checks or requests'], 1);
  assert.deepEqual(ui.warnings.map(issue => issue.message), [
    'List Artists could not check a subscription on the artist’s page.'
  ]);
  await ui.restart();
  subscriptions = await subscribeArtists(ui, (await listArtists(ui, 1)).artists);
  assert.equal(subscriptions.already, 2);
  assert.deepEqual(pages, [artist.id, other.id, other.id]);
  assert.equal(writes, 1);
});

test('artist reports distinguish missing credits, missing links and unconfirmed subscriptions', async t => {
  const ui = await setup(t, [song(1, { owner: null }), song(2, { owner: { name: 'Private name' } }), song(3)]);
  const report = createReport('List Artists', 'List artists', {});
  ui.warn = report.warn;
  ui.progress = report.progress;
  const result = await listArtists(ui, 1);
  ui.post = endpoint => {
    if (endpoint === 'browse') return { header: { subscribeButtonRenderer: { channelId: channel, subscribed: false } } };
    assert.equal(endpoint, 'subscription/subscribe');
    return { responseContext: {} };
  };
  const subscriptions = await subscribeArtists(ui, result.artists);
  assert.equal(subscriptions.errors.length, 1);
  assert.equal(subscriptions.unlinked, 1);
  const text = report.render('Finished with warnings');
  assert.equal(report.warnings, 2);
  assert.match(text, /Songs without an assigned artist: 1/);
  assert.match(text, /Artists without links: 1/);
  assert.doesNotMatch(text, /could not assign some songs to an artist/);
  assert.match(text, /no usable profile link/);
  assert.match(text, /did not confirm a subscription/);
  assert.doesNotMatch(text, /Private name|Snow|UC[a-c]+/);
});

test('manual duplicate choice protects the selected occurrence even within one playlist', async t => {
  const ui = await setup(t, [song(1), song(1, { setVideoId: 'survives' }), song(2)], [song(1), song(2)]);
  const removals = [];
  ui.post = (endpoint, body, settings) => {
    assert.equal(endpoint, 'browse/edit_playlist');
    assert.equal(settings.write, true);
    removals.push(body);
    return succeeded;
  };
  await ui.db('actions.duplicatesStart');
  const status = await removeDuplicates(ui, { video: vid(1), keep: { playlist: first.id, token: 'survives' } });
  assert.equal(status.group.video, vid(2));
  assert.equal(status.removed, 2);
  assert.deepEqual(removals, [first, second].map(({ id }) => ({
    playlistId: id, actions: [{ action: 'ACTION_REMOVE_VIDEO', removedVideoId: vid(1), setVideoId: 'entry_1' }]
  })));
  await ui.restart();
  const final = await removeDuplicates(ui);
  assert.equal(final.done, 2);
  assert.equal(removals.length, 3);
  assert.equal(removals[2].playlistId, second.id);
  assert.equal((await ui.db('collection.status')).entries, 2);
});

test('duplicate reports distinguish a deliberate skip from an extra entry that cannot be removed', async t => {
  const ui = await setup(t, [song(1), song(2)], [song(1), song(2, { setVideoId: null })]);
  await ui.db('actions.duplicatesStart');
  const status = await removeDuplicates(ui, { video: vid(1), skip: true });
  assert.equal(status.skipped, 1);
  assert.deepEqual(ui.warnings, []);
  const final = await removeDuplicates(ui);
  assert.equal(final.skipped, 2);
  assert.equal(ui.counts['Repeated songs reviewed'], 2);
  assert.deepEqual(ui.warnings.map(issue => issue.message), [
    'Delete Duplicates could not identify or remove every extra copy of a song.'
  ]);
});

test('unconfirmed removals cannot trigger implicit reads or blind retries', async t => {
  const ui = await setup(t, [song(1)], [song(1)]);
  const calls = [];
  ui.post = endpoint => { calls.push(endpoint); throw Error('Lost connection.'); };
  await ui.db('actions.duplicatesStart');
  assert.equal((await removeDuplicates(ui)).pendingCount, 1);
  await ui.restart();
  assert.equal((await removeDuplicates(ui)).pendingCount, 1);
  assert.deepEqual(calls, ['browse/edit_playlist']);
  const status = await ui.db('actions.duplicates');
  assert.equal(status.pending.playlist, second.id);
  assert.equal((await ui.db('collection.status')).entries, 2);
  ui.refreshPlaylist = async id => {
    assert.equal(id, second.id);
    await ui.db('refresh.begin', { mode: 'selected', playlists: [second] });
    await ui.db('refresh.playlist', { id, owned: true, rows: [song(1)] });
    await ui.db('refresh.finish');
  };
  await checkSavedRemovals(ui, status);
  assert.deepEqual(calls, ['browse/edit_playlist']);
  assert.equal(ui.counts['Extra entries removed'], 0);
  assert.deepEqual(ui.warnings.map(issue => issue.message), [
    'Music did not confirm a removal. Delete Duplicates saved the entries for a manual check.',
    'Delete Duplicates could not confirm every removal after checking the playlist.'
  ]);
});

test('a successful Like updates every copy, while a request that was never sent remains resumable', async t => {
  const ui = await setup(t, [song(1), song(2, { rating: 'dislike' }), song(3), song(4, { rating: 'unknown' })], [song(1)]);
  const sent = [];
  let attempts = 0;
  ui.like = id => {
    if (++attempts === 2) throw Object.assign(Error('Disconnected.'), {unsent: true});
    sent.push(id);
  };
  await assert.rejects(likeSongs(ui, true), /Disconnected/);
  await ui.restart();
  const result = await likeSongs(ui);
  assert.deepEqual(result, { done: true, liked: 2, skipped: 0 });
  assert.deepEqual(sent, [vid(1), vid(3)]);
  assert.deepEqual((await ui.db('collection.search')).rows.map(row => row.rating),
    ['like', 'dislike', 'like', 'unknown', 'like']);
  assert.deepEqual(ui.warnings, []);
});

test('a rejected Like remains in the report after a later song succeeds', async t => {
  const ui = await setup(t, [song(1), song(2)]);
  ui.like = id => {
    if (id === vid(1)) throw Object.assign(Error('Private Music response'), { httpStatus: 404 });
  };
  assert.deepEqual(await likeSongs(ui, true), { done: true, liked: 1, skipped: 1 });
  assert.equal(ui.counts['Songs liked'], 1);
  assert.equal(ui.counts['Like requests skipped'], 1);
  assert.deepEqual(ui.warnings, [{
    message: 'YouTube Music rejected a Like request. Like Songs skipped that song.', counts: {}, status: 404
  }]);
});


test('a stale listening playlist cannot cause a confirmed final batch to be sent twice', async t => {
  const ui = await setup(t, Array.from({ length: 60 }, (_, i) => song(i)));
  let stale = true;
  const destination = [];
  let edits = 0, checks = 0;
  ui.post = (endpoint, body) => {
    if (endpoint === 'music/get_queue') {
      checks++;
      return unrated(body.videoIds);
    }
    if (endpoint === 'playlist/create') {
      destination.push(...body.videoIds);
      return { playlistId: 'PL_new' };
    }
    if (endpoint === 'browse') return readDestination(stale ? destination.slice(0, 50) : destination);
    assert.equal(endpoint, 'browse/edit_playlist');
    edits++;
    destination.push(...body.actions.map(a => a.addedVideoId));
    return succeeded;
  };
  await assert.rejects(createListeningPlaylist(ui, { ...options, count: 60 }), error => error.display.includes('10 missing songs'));
  await ui.restart();
  assert.equal((await ui.db('actions.sample')).confirmed, 60);
  await assert.rejects(finishListeningPlaylist(ui), error => error.display.includes('10 missing songs'));
  stale = false;
  await finishListeningPlaylist(ui);
  assert.equal(edits, 1);
  assert.equal(checks, 2);
  assert.equal(destination.length, 60);
});

test('stopping before a removal request preserves the keeper and never requires a playlist read', async t => {
  const ui = await setup(t, [song(1)], [song(1)]);
  await ui.db('actions.duplicatesStart');
  ui.post = () => { throw Object.assign(Error('Stopped.'), { canceled: true, unsent: true }); };
  await assert.rejects(removeDuplicates(ui), /Stopped/);
  await ui.restart();
  const status = await ui.db('actions.duplicates');
  assert.equal(status.pending, null);
  assert.deepEqual(status.group.keeper, { playlist: first.id, token: 'entry_1' });
  ui.post = (endpoint, body) => {
    assert.equal(endpoint, 'browse/edit_playlist');
    assert.equal(body.playlistId, second.id);
    return succeeded;
  };
  assert.equal((await removeDuplicates(ui)).removed, 1);
});


test('Random Songs waits for missing contents after creation and the last edit without repeating either', async t => {
  const ui = await setup(t, Array.from({ length: 60 }, (_, i) => song(i)));
  const destination = [], waits = [], calls = [], messages = [];
  let reads = 0;
  ui.delay = ms => waits.push(ms);
  ui.report = text => messages.push(text);
  ui.post = (endpoint, body) => {
    calls.push(endpoint);
    if (endpoint === 'music/get_queue') return unrated(body.videoIds);
    if (endpoint === 'playlist/create') {
      destination.push(...body.videoIds);
      assert.equal(destination.length, 50);
      return { playlistId: 'PL_new', actions: [{}, {}] };
    }
    if (endpoint === 'browse') {
      assert.equal(body.browseId, 'VLPL_new');
      return ++reads % 2 ? { responseContext: {} } : readDestination(destination);
    }
    assert.equal(endpoint, 'browse/edit_playlist');
    assert.equal(body.playlistId, 'PL_new');
    destination.push(...body.actions.map(a => a.addedVideoId));
    return succeeded;
  };
  const result = await createListeningPlaylist(ui, { ...options, count: 60 });
  assert.equal(result.count, 60);
  assert.deepEqual(calls, ['music/get_queue', 'playlist/create', 'browse', 'browse',
    'music/get_queue', 'browse/edit_playlist', 'browse', 'browse']);
  assert.deepEqual(waits, [2000, 2000]);
  assert.ok(messages.some(text => text.includes('show the full playlist')));
  assert.equal(new Set(destination).size, 60);
  assert.deepEqual(ui.warnings, []);
  assert.equal(await ui.db('actions.sample'), null);
});

test('After missing replies the saved playlist can resume, but only two consecutive matching reads allow a shorter group', async t => {
  const ui = await setup(t, Array.from({ length: 50 }, (_, i) => song(i)));
  const waits = [], destination = [];
  let replies = [{}, {}, {}, {}];
  ui.delay = ms => waits.push(ms);
  ui.post = (endpoint, body) => {
    if (endpoint === 'music/get_queue') return unrated(body.videoIds);
    assert.equal(endpoint, 'playlist/create');
    destination.push(...body.videoIds);
    return { playlistId: 'PL_new' };
  };
  const initial = ui.post;
  ui.post = (endpoint, body) => endpoint === 'browse' ? replies.shift() : initial(endpoint, body);
  await assert.rejects(createListeningPlaylist(ui, { ...options, count: 50 }), /Finish saved playlist/);
  assert.deepEqual(waits, [2000, 5000, 10000]);
  await ui.restart();
  const saved = await ui.db('actions.sample');
  assert.equal(saved.destination, 'PL_new');
  assert.equal(saved.confirmed, 0);
  assert.equal(saved.sent, 50);
  assert.deepEqual(saved.ids, destination);
  const short = readDestination(destination.slice(0, 20));
  replies = [short, short, {}, short];
  ui.post = endpoint => {
    assert.equal(endpoint, 'browse');
    return replies.shift();
  };
  await assert.rejects(finishListeningPlaylist(ui), /not shown/);
  replies = [{ responseContext: {} }, readDestination(destination)];
  assert.equal((await finishListeningPlaylist(ui)).count, 50);
  assert.equal(await ui.db('actions.sample'), null);
});

test('An explicit refusal stops immediate verification and canceling a wait leaves the saved selection intact', async t => {
  const ui = await setup(t, [song(1)]);
  ui.delay = () => assert.fail('A refusal must not start a wait.');
  ui.post = (endpoint, body) => {
    if (endpoint === 'music/get_queue') return unrated(body.videoIds);
    if (endpoint === 'playlist/create') return { playlistId: 'PL_new' };
    assert.equal(endpoint, 'browse');
    return { alerts: [{ alertRenderer: { type: 'ERROR' } }] };
  };
  await assert.rejects(createListeningPlaylist(ui, { ...options, count: 1 }), /reported a problem/);
  const saved = await ui.db('actions.sample');
  let reads = 0;
  ui.post = endpoint => {
    assert.equal(endpoint, 'browse');
    reads++;
    return {};
  };
  ui.delay = () => { throw Object.assign(Error('Canceled'), { canceled: true }); };
  await assert.rejects(finishListeningPlaylist(ui), { canceled: true });
  assert.equal(reads, 1);
  assert.deepEqual(await ui.db('actions.sample'), saved);
});
