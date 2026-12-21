import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  drawSongs, createListeningPlaylist, createSavedPlaylist, checkListeningPlaylist, finishListeningPlaylist
} from '../extension/actions.js';
import { nativeFixture } from './native-fixture.mjs';

const source = { id: 'PLone', title: "Alfredo's __I__" };
const other = { id: 'PLtwo', title: "Alfredo's __II__" };
const destination = 'PLlistening';
const title = 'Private listening test';
const artist = { id: 'UC' + 'a'.repeat(22), name: 'First' };
const collaborator = { id: 'UC' + 'b'.repeat(22), name: 'Second' };
const track = (n, fields = {}) => ({
  id: String(n).padStart(11, '0'), artists: [artist], rating: 'unrated', title: 'Track ' + n, ...fields
});
const options = (count, checkPlayback = false) => ({ title, count, percent: 100, checkPlayback });
const rows = count => Array.from({ length: count }, (_, n) => track(n));

async function collection(t, songs, unfinished = false) {
  const ui = await nativeFixture(t, { initialize: false });
  await ui.db('refresh.begin', { mode: 'all', playlists: [source, other] });
  await ui.db('refresh.playlist', { id: source.id, owned: true, rows: songs });
  if (!unfinished) {
    await ui.db('refresh.playlist', { id: other.id, owned: true, rows: [] });
    await ui.db('refresh.finish');
  }
  ui.waits = [];
  ui.delay = delay => ui.waits.push(delay);
  ui.warnings = [];
  ui.warn = (message, counts) => ui.warnings.push({ message, counts });
  ui.counts = {};
  ui.progress = counts => Object.assign(ui.counts, counts);
  return ui;
}

function playlist(ids, { owned = true, name = title, headerId = destination, count = ids.length } = {}) {
  const header = { musicResponsiveHeaderRenderer: {
    playlistId: headerId, title: { simpleText: name }, secondSubtitle: { simpleText: count + ' songs' }
  } };
  if (owned) header.musicEditablePlaylistDetailHeaderRenderer = { playlistId: headerId };
  const contents = ids.map(videoId => ({ musicResponsiveListItemRenderer: { playlistItemData: { videoId } } }));
  return { header, contents: { musicPlaylistShelfRenderer: { playlistId: destination, contents } } };
}

test('an unfinished first refresh permits local selections and protects even an unread playlist', async t => {
  const ui = await collection(t, rows(3), true);
  await ui.restart();
  const status = await ui.db('actions.sampleStatus');
  assert.equal(status.unread, 1);
  assert.equal(status.saved, 1);
  assert.equal(status.eligible, 3);
  const requests = [];
  ui.post = (endpoint, body) => {
    requests.push(endpoint);
    return { playlistId: other.id };
  };
  await assert.rejects(createListeningPlaylist(ui, options(2)), /safely/);
  const pending = await ui.db('actions.sample');
  assert.equal(pending.destination, null);
  assert.ok(pending.sources.includes(other.id));
  await assert.rejects(checkListeningPlaylist(ui, pending, other.id), /unsafe/);
  await assert.rejects(checkListeningPlaylist(ui, pending, 'VL' + other.id), /unsafe/);
  await assert.rejects(createListeningPlaylist(ui, options(1, true)), /discard/);
  assert.deepEqual(requests, ['playlist/create']);
});

test('a duet cannot force an avoidable relaxation after playback or across alias credits', async t => {
  const duet = track(1, { artists: [artist, collaborator] });
  const solo = track(2);
  const second = track(3, { artists: [{ ...collaborator, id: 'MPLA' + collaborator.id, name: 'Other spelling' }] });
  const ui = await collection(t, [duet, solo, second]);
  for (let pass = 0; pass < 5; pass++) {
    const draw = await ui.db('actions.draw', { count: 2, hundredths: 1, preferred: [duet.id] });
    assert.equal(draw.relaxed, false);
    assert.equal(draw.highest, 1);
    assert.deepEqual(draw.ids.sort(), [solo.id, second.id]);
  }
  const all = await drawSongs(ui, { count: 3, percent: 0.01 });
  assert.equal(all.highest, 2);
  assert.equal(all.relaxed, true);
  assert.match(ui.warnings[0].message, /raised the limit/);
});

test('unknown playback, mismatched replies and unavailable songs have separate counts and replacements', async t => {
  const ui = await collection(t, rows(6));
  const requests = [];
  ui.post = (endpoint, { videoId }) => {
    assert.equal(endpoint, 'player');
    requests.push(videoId);
    switch (requests.length) {
      case 1: throw Object.assign(Error('One refusal.'), { httpStatus: 403 });
      case 2: return {};
      case 3: return { videoDetails: { videoId: track(999).id }, playabilityStatus: { status: 'OK' } };
      case 4: return { playabilityStatus: { status: 'UNPLAYABLE', reason: 'Removed' } };
      default: return { playabilityStatus: { status: 'OK' } };
    }
  };
  const result = await drawSongs(ui, options(2, true));
  assert.equal(new Set(requests).size, 6);
  assert.equal(requests.length, 6);
  assert.equal(result.rejected, 1);
  assert.equal(result.failedChecks, 3);
  assert.equal(ui.counts['Songs approved for playback'], 2);
  assert.equal(ui.counts['Playback checks without a result'], 3);
  assert.equal(ui.warnings.length, 3);
  assert.deepEqual(result.ids.sort(), requests.slice(-2).sort());
  assert.equal((await ui.db('actions.sampleStatus')).eligible, 6);
});

test('playback exhaustion, a lost session and cancellation stop before creation', async t => {
  const ui = await collection(t, rows(2));
  const requests = [];
  ui.post = endpoint => {
    requests.push(endpoint);
    return { playabilityStatus: { status: 'UNPLAYABLE', reason: 'Unavailable' } };
  };
  await assert.rejects(createListeningPlaylist(ui, options(1, true)), /Too few/);
  for (const reason of [{ fatal: true }, { canceled: true }]) {
    ui.post = endpoint => {
      requests.push(endpoint);
      throw Object.assign(Error('Stopped.'), reason);
    };
    await assert.rejects(createListeningPlaylist(ui, options(1, true)), /Stopped/);
  }
  assert.deepEqual(requests, Array(4).fill('player'));
  assert.equal(await ui.db('actions.sample'), null);
});

test('repeated malformed playback responses cannot cause a request for every song on disk', async t => {
  const ui = await collection(t, rows(100));
  let requests = 0;
  ui.post = endpoint => { assert.equal(endpoint, 'player'); requests++; return {}; };
  await assert.rejects(createListeningPlaylist(ui, options(100, true)), /50 songs in a row/);
  assert.equal(requests, 50);
  assert.equal(await ui.db('actions.sample'), null);
});

test('a lost creation reply needs an explicit address and matching ownership, title and ordered songs', async t => {
  const ui = await collection(t, rows(51));
  let created = 0, additions = 0;
  const songs = [];
  ui.post = async (endpoint, body) => {
    assert.equal(endpoint, 'playlist/create');
    const saved = await ui.db('actions.sample');
    assert.deepEqual(saved.ids.slice(0, 50), body.videoIds);
    assert.equal(saved.ids.length, 51);
    created++;
    songs.push(...body.videoIds);
    throw Error('Lost reply.');
  };
  await assert.rejects(createListeningPlaylist(ui, options(51)), /Lost/);
  await ui.restart();
  const job = await ui.db('actions.sample');
  await assert.rejects(createSavedPlaylist(ui, job), /may have succeeded/);
  await assert.rejects(finishListeningPlaylist(ui), /unknown/);
  const address = 'https://music.youtube.com/playlist?list=' + destination;
  for (const [page, reason] of [
    [playlist(songs, { owned: false }), /identify/],
    [playlist(songs, { name: source.title }), /identify/],
    [playlist(songs, { headerId: other.id }), /different playlist/],
    [playlist(songs, { count: 51 }), /hid some songs/],
    [playlist(songs.slice().reverse()), /differs/],
    [playlist([...songs, track(999).id]), /differs/]
  ]) {
    ui.post = (endpoint, body) => {
      assert.equal(endpoint, 'browse');
      assert.deepEqual(body, { browseId: 'VL' + destination });
      return page;
    };
    await assert.rejects(checkListeningPlaylist(ui, job, address), reason);
    assert.deepEqual(await ui.db('actions.sample'), job);
  }
  ui.post = (endpoint, body) => {
    if (endpoint === 'browse') {
      assert.deepEqual(body, { browseId: 'VL' + destination });
      return playlist(songs);
    }
    assert.equal(endpoint, 'browse/edit_playlist');
    assert.equal(body.playlistId, destination);
    additions++;
    songs.push(...body.actions.map(a => a.addedVideoId));
    return { status: 'STATUS_SUCCEEDED' };
  };
  await checkListeningPlaylist(ui, job, address);
  assert.equal(additions, 0);
  await ui.restart();
  await finishListeningPlaylist(ui, job.key);
  assert.deepEqual(songs, job.ids);
  assert.equal(created, 1);
  assert.equal(additions, 1);
});

test('only an unsent or definitely refused creation permits trying the same saved order again', async t => {
  const ui = await collection(t, rows(2));
  let attempts = 0;
  let songs;
  ui.post = (endpoint, body) => {
    if (endpoint === 'browse') return playlist(songs);
    assert.equal(endpoint, 'playlist/create');
    if (++attempts === 1) {
      songs = body.videoIds;
      throw Object.assign(Error('Canceled.'), { unsent: true, canceled: true });
    }
    assert.deepEqual(body.videoIds, songs);
    if (attempts === 2) throw Object.assign(Error('Refused.'), { definite: true, httpStatus: 403 });
    return { playlistId: destination };
  };
  await assert.rejects(createListeningPlaylist(ui, options(2)), /Canceled/);
  await ui.restart();
  const first = await ui.db('actions.sample');
  assert.equal(first.creationReady, true);
  await assert.rejects(createSavedPlaylist(ui, first), /Refused/);
  await assert.rejects(createSavedPlaylist(ui, first), /changed/);
  const second = await ui.db('actions.sample');
  const backup = await ui.db('collection.backup');
  await createSavedPlaylist(ui, second);
  assert.equal(await ui.db('actions.sample'), null);
  await ui.db('collection.restore', { name: backup.name });
  const restored = await ui.db('actions.sample');
  assert.ok(!restored.creationReady);
  await assert.rejects(createSavedPlaylist(ui, restored), /may have succeeded/);
  assert.equal(attempts, 3);
});

test('a delayed final batch after a lost reply must become visible before sending anything else', async t => {
  const ui = await collection(t, rows(60));
  let requests = 0;
  let stale = true;
  const songs = [];
  ui.post = (endpoint, body) => {
    if (endpoint === 'playlist/create') {
      songs.push(...body.videoIds);
      return { playlistId: destination };
    }
    if (endpoint === 'browse') {
      assert.deepEqual(body, { browseId: 'VL' + destination });
      if (songs.length === 60 && stale) {
        stale = false;
        return playlist(songs.slice(0, 50));
      }
      return playlist(songs);
    }
    assert.equal(endpoint, 'browse/edit_playlist');
    requests++;
    songs.push(...body.actions.map(a => a.addedVideoId));
    throw Error('The reply never arrived.');
  };
  await assert.rejects(createListeningPlaylist(ui, options(60)), /never arrived/);
  await ui.restart();
  const saved = await ui.db('actions.sample');
  await finishListeningPlaylist(ui);
  assert.equal(requests, 1);
  assert.deepEqual(songs, saved.ids);
  assert.deepEqual(ui.waits, [2000]);
});

test('a private playlist created with only part of its first group receives the missing suffix', async t => {
  const ui = await collection(t, rows(55));
  const songs = [], edits = [];
  ui.post = async (endpoint, body) => {
    if (endpoint === 'playlist/create') {
      songs.push(...body.videoIds.slice(0, 3));
      return { playlistId: destination };
    }
    if (endpoint === 'browse') return playlist(songs);
    assert.equal(endpoint, 'browse/edit_playlist');
    const saved = await ui.db('actions.sample');
    assert.equal(saved.confirmed, songs.length);
    assert.deepEqual(body.actions.map(a => a.addedVideoId), saved.ids.slice(saved.confirmed, saved.sent));
    edits.push(body.actions.length);
    songs.push(...body.actions.map(a => a.addedVideoId));
    return { status: 'STATUS_SUCCEEDED' };
  };
  await createListeningPlaylist(ui, options(55));
  assert.deepEqual(edits, [50, 2]);
  assert.deepEqual(ui.waits, [2000, 5000, 10000]);
  assert.equal(new Set(songs).size, 55);
});

test('a later collection refresh can make a formerly valid listening destination unsafe', async t => {
  const ui = await collection(t, rows(2));
  const pending = await ui.db('actions.sampleStart', { title, ids: rows(2).map(row => row.id) });
  const reference = { key: pending.key, sequence: pending.sequence, destination };
  await ui.db('actions.sampleAdvance', reference);
  await assert.rejects(ui.db('actions.sampleAdvance', { ...reference, confirmed: 2, complete: true }), /changed/);
  await ui.db('refresh.begin', { mode: 'list', playlists: [
    source, other, { id: destination, title: "Alfredo's __III__" }
  ] });
  await ui.restart();
  const { job } = await ui.db('actions.sampleStatus');
  assert.equal(job.unsafe, true);
  await assert.rejects(finishListeningPlaylist(ui), /unsafe/);
  await assert.rejects(ui.db('actions.discardSample', { key: 'old selection' }), /changed/);
  await ui.db('actions.discardSample', { key: job.key });
  assert.equal(await ui.db('actions.sample'), null);
});

test('a conflicting addition reply leaves its exact batch available for a read after restart', async t => {
  const ui = await collection(t, rows(55));
  let additions = 0;
  const songs = [];
  ui.post = (endpoint, body) => {
    if (endpoint === 'playlist/create') {
      songs.push(...body.videoIds);
      return { playlistId: destination };
    }
    if (endpoint === 'browse') return playlist(songs);
    assert.equal(endpoint, 'browse/edit_playlist');
    additions++;
    songs.push(...body.actions.map(a => a.addedVideoId));
    return { status: 'STATUS_SUCCEEDED', playlistEditResults: body.actions.map(() => ({
      playlistEditVideoAddedResultData: { videoId: track(999).id }
    })) };
  };
  await assert.rejects(createListeningPlaylist(ui, options(55)), /not confirmed/);
  await ui.restart();
  const saved = await ui.db('actions.sample');
  assert.deepEqual([saved.confirmed, saved.sent], [50, 55]);
  await finishListeningPlaylist(ui);
  assert.equal(additions, 1);
  assert.deepEqual(songs, saved.ids);
});
