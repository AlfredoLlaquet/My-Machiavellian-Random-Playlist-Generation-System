import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  drawSongs, createListeningPlaylist, createSavedPlaylist, checkListeningPlaylist, finishListeningPlaylist,
  defaultPlaylistName
} from '../extension/actions.js';
import { checkedReport, createReport } from '../extension/diagnostics.js';
import { comparePlaylist } from '../extension/playlist-check.js';
import { nativeFixture } from './native-fixture.mjs';

test('Random Songs uses the local calendar date, with two digits for the month and day', () => {
  assert.equal(defaultPlaylistName(new Date(2027, 0, 3, 0, 1)), 'Music Taste 2027-01-03');
  assert.equal(defaultPlaylistName(new Date(2028, 1, 29, 23, 59)), 'Music Taste 2028-02-29');
  assert.equal(defaultPlaylistName(new Date(2026, 11, 31, 23, 59)), 'Music Taste 2026-12-31');
});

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
const queueRow = (videoId, likeStatus) => ({ content: { playlistPanelVideoRenderer: { videoId, likeStatus } } });
const ratings = (ids, disliked) => ({
  queueDatas: ids.map(id => queueRow(id, id === disliked ? 'DISLIKE' : 'INDIFFERENT'))
});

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

// Keep the request history outside the simulated lookup. A failed assertion
// inside a lookup would look like a network failure that the app can ignore.
function listeningSession(ui, lookup, playback) {
  const songs = [], checks = [], writes = [], plays = [], reads = [];
  ui.post = async (endpoint, body) => {
    if (endpoint === 'music/get_queue') {
      checks.push([...body.videoIds]);
      return lookup(body.videoIds, checks.length);
    }
    if (endpoint === 'player') {
      plays.push(body.videoId);
      return playback(body.videoId, plays.length);
    }
    if (endpoint === 'browse') {
      assert.deepEqual(body, { browseId: 'VL' + destination });
      reads.push(songs.length);
      return playlist(songs);
    }
    const creating = endpoint === 'playlist/create';
    if (!creating) {
      assert.equal(endpoint, 'browse/edit_playlist');
      assert.equal(body.playlistId, destination);
    }
    const ids = creating ? body.videoIds : body.actions.map(entry => entry.addedVideoId);
    const saved = await ui.db('actions.sample');
    assert.ok(ids.length > 0 && ids.length <= 50);
    assert.deepEqual(saved.ids.slice(0, saved.confirmed), songs);
    assert.deepEqual(saved.ids.slice(saved.confirmed, saved.sent), ids);
    writes.push([...ids]);
    songs.push(...ids);
    return creating ? { playlistId: destination } : { status: 'STATUS_SUCCEEDED' };
  };
  return { songs, checks, writes, plays, reads };
}

test('a live dislike overrides a saved Like, and the replacement respects playback and artist limits', async t => {
  const tracks = rows(6).map((song, i) => ({
    ...song, artists: [i < 3 ? artist : collaborator], rating: 'like'
  }));
  const ui = await collection(t, [...tracks, ...tracks]);
  const { songs, checks, plays } = listeningSession(ui, (ids, call) => {
    if (call > 1) return ratings(ids);
    const videoId = ids[0];
    const button = { likeStatus: 'DISLIKE', target: { videoId } };
    const row = { videoId, menu: { menuRenderer: { topLevelButtons: [{ likeButtonRenderer: button }] } } };
    return { queueDatas: [queueRow(ids[1], 'LIKE'), { content: { playlistPanelVideoWrapperRenderer: {
      primaryRenderer: { playlistPanelVideoRenderer: row }
    } } }] };
  }, (_, call) => ({
    playabilityStatus: call === 3 ? { status: 'UNPLAYABLE', reason: 'Removed' } : { status: 'OK' }
  }));
  const result = await createListeningPlaylist(ui, { ...options(2, true), percent: 50 });
  assert.deepEqual(checks.map(batch => batch.length), [2, 1]);
  const [disliked, kept] = checks[0], [replacement] = checks[1];
  assert.equal(plays.length, 4);
  assert.equal(new Set(plays).size, 4);
  assert.deepEqual(new Set(plays.slice(0, 2)), new Set([disliked, kept]));
  assert.equal(plays[3], replacement);
  assert.deepEqual(new Set(songs), new Set([kept, replacement]));
  assert.equal(new Set(songs.map(id => tracks[Number(id)].artists[0].id)).size, 2);
  assert.equal(result.selection.disliked, 1);
  assert.equal(result.selection.rejected, 1);
  await ui.restart();
  const saved = (await ui.db('collection.search')).rows;
  for (const [video, rating] of [[disliked, 'dislike'], [kept, 'like'], [replacement, 'unrated']]) {
    assert.deepEqual(saved.filter(row => row.video === video).map(row => row.rating), [rating, rating]);
  }
  assert.equal((await ui.db('actions.sampleStatus')).eligible, 5);
  assert.ok(!(await drawSongs(ui, options(5))).ids.includes(disliked));
});

test('a replacement that is itself disliked never reaches the playlist', async t => {
  const ui = await collection(t, rows(4));
  const { songs, checks } = listeningSession(ui, (ids, call) => ratings(ids, call < 3 ? ids[0] : undefined));
  const result = await createListeningPlaylist(ui, options(2));
  assert.deepEqual(checks.map(batch => batch.length), [2, 1, 1]);
  assert.equal(new Set(checks.flat()).size, 4);
  assert.deepEqual(new Set(songs), new Set([checks[0][1], checks[2][0]]));
  assert.equal(result.selection.disliked, 2);
});

test('only clear ratings for the requested songs update the saved collection', async t => {
  const tracks = rows(5).map((song, i) => ({ ...song, rating: i ? 'like' : 'unrated' }));
  const ui = await collection(t, tracks);
  const ids = tracks.map(track => track.id);
  const { songs, checks } = listeningSession(ui, () => ({ queueDatas: [
    queueRow(ids[1], 'INDIFFERENT'), queueRow(ids[0], 'LIKE'), queueRow(track(99).id, 'DISLIKE'),
    queueRow(ids[2], 'DISLIKE'), queueRow(ids[2], 'LIKE'), null,
    { content: { playlistPanelVideoRenderer: { videoId: ids[3], menu: { menuRenderer: { items: [
      { menuServiceItemRenderer: { serviceEndpoint: { likeEndpoint: {
        target: { videoId: ids[3] }, status: 'DISLIKE'
      } } } }
    ] } } } } }
    // The fifth song has no row at all.
  ] }));
  await createListeningPlaylist(ui, options(5));
  assert.deepEqual(checks, [songs]);
  assert.deepEqual(new Set(songs), new Set(ids));
  assert.deepEqual((await ui.db('collection.search')).rows.map(row => row.rating),
    ['like', 'unrated', 'like', 'like', 'like']);
  assert.deepEqual(ui.waits, []);
});

test('a failed rating lookup neither retries nor delays a full playlist', async t => {
  const ui = await collection(t, rows(105));
  const { songs, checks, writes } = listeningSession(ui, () => {
    throw Object.assign(Error('Service unavailable.'), { httpStatus: 503 });
  });
  const result = await createListeningPlaylist(ui, options(105));
  assert.deepEqual(checks, [writes[0]]);
  assert.deepEqual(writes.map(ids => ids.length), [50, 50, 5]);
  assert.equal(new Set(songs).size, 105);
  assert.equal(result.count, 105);
  assert.deepEqual(ui.warnings, []);
  assert.deepEqual(ui.waits, []);
  assert.equal(await ui.db('actions.sample'), null);
});

test('a changed account or cancellation during a rating lookup still prevents the edit', async t => {
  for (const reason of [{ fatal: true }, { canceled: true }]) {
    const ui = await collection(t, rows(2));
    const { checks, writes } = listeningSession(ui, () => { throw Object.assign(Error('Stopped.'), reason); });
    await assert.rejects(createListeningPlaylist(ui, options(2)), /Stopped/);
    assert.equal(checks.length, 1);
    assert.deepEqual(writes, []);
  }
});

test('cancel after a rating reply, restart, and check only the songs still missing', async t => {
  const ui = await collection(t, rows(53));
  let canceled = false;
  ui.checkpoint = () => {
    if (canceled) throw Object.assign(Error('Stopped.'), { canceled: true, unsent: true });
  };
  const { songs, checks, writes } = listeningSession(ui, (ids, call) => {
    if (call === 2) canceled = true;
    return ratings(ids, call === 3 ? ids[0] : undefined);
  });
  await assert.rejects(createListeningPlaylist(ui, options(52)), /Stopped/);
  assert.deepEqual(writes, [checks[0]]);
  assert.equal(songs.length, 50);
  canceled = false;
  await ui.restart();
  const saved = await ui.db('actions.sample');
  await finishListeningPlaylist(ui, saved.key);
  assert.deepEqual(checks[2], saved.ids.slice(50));
  assert.deepEqual(checks[2], checks[1]);
  assert.deepEqual(songs.slice(0, 50), saved.ids.slice(0, 50));
  assert.ok(!songs.includes(checks[2][0]));
  assert.equal(new Set(songs).size, 52);
  assert.equal(await ui.db('actions.sample'), null);
});

for (const count of [51, 101]) {
  test('a final dislike in a draw of ' + count + ' songs preserves and verifies earlier additions', async t => {
    const ui = await collection(t, rows(count));
    const { checks, writes, reads } = listeningSession(ui, ids => ratings(ids, ids.length === 1 ? ids[0] : undefined));
    const result = await createListeningPlaylist(ui, options(count));
    assert.deepEqual(checks.map(batch => batch.length), count === 51 ? [50, 1] : [50, 50, 1]);
    assert.deepEqual(writes, checks.slice(0, -1));
    assert.equal(reads[0], 50);
    assert.equal(reads.at(-1), count - 1);
    assert.equal(result.count, count - 1);
    assert.equal(result.selection.disliked, 1);
    assert.equal(await ui.db('actions.sample'), null);
  });
}

test('when replacements run out, artist counts describe only the songs that made the playlist', async t => {
  const ui = await collection(t, rows(7));
  const { checks, songs } = listeningSession(ui, ids => ratings(ids, ids[0]));
  const result = await createListeningPlaylist(ui, options(2));
  assert.deepEqual(checks.map(batch => batch.length), [2, 1, 1, 1]);
  assert.deepEqual(songs, [checks[0][1]]);
  assert.equal(result.selection.highest, 1);
});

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
    if (endpoint === 'music/get_queue') return ratings(body.videoIds);
    return { playlistId: other.id };
  };
  await assert.rejects(createListeningPlaylist(ui, options(2)), /safely/);
  const pending = await ui.db('actions.sample');
  assert.equal(pending.destination, null);
  assert.ok(pending.sources.includes(other.id));
  await assert.rejects(checkListeningPlaylist(ui, pending, other.id), /unsafe/);
  await assert.rejects(checkListeningPlaylist(ui, pending, 'VL' + other.id), /unsafe/);
  await assert.rejects(createListeningPlaylist(ui, options(1, true)), /discard/);
  assert.deepEqual(requests, ['music/get_queue', 'playlist/create']);
});

test('a duet cannot force a fourth pass above the limit after playback or across alias credits', async t => {
  const duet = track(1, { artists: [artist, collaborator] });
  const solo = track(2);
  const second = track(3, { artists: [{ ...collaborator, id: 'MPLA' + collaborator.id, name: 'Other spelling' }] });
  const ui = await collection(t, [duet, solo, second]);
  for (let pass = 0; pass < 5; pass++) {
    const draw = await ui.db('actions.draw', { count: 2, hundredths: 1, preferred: [duet.id] });
    assert.equal(draw.highest, 1);
    assert.deepEqual(draw.ids.sort(), [solo.id, second.id]);
  }
  await assert.rejects(drawSongs(ui, { count: 3, percent: 0.01 }), /2 of 3.*artist variety.*No playlist/);
  assert.deepEqual(ui.warnings, []);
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

test('more than fifty independent playback failures still allow the other songs through', async t => {
  const ui = await collection(t, rows(151));
  const { plays, songs } = listeningSession(ui, ids => ratings(ids), (_, index) =>
    index <= 51 ? {} : { playabilityStatus: { status: 'OK' } });
  const result = await createListeningPlaylist(ui, options(100, true));
  assert.equal(plays.length, 151);
  assert.equal(result.selection.failedChecks, 51);
  assert.deepEqual(new Set(songs), new Set(plays.slice(51)));
});

test('a lost creation reply needs an explicit address and matching ownership, title and songs in any order', async t => {
  const ui = await collection(t, rows(51));
  let created = 0, additions = 0;
  const songs = [], checks = [];
  ui.post = async (endpoint, body) => {
    if (endpoint === 'music/get_queue') {
      checks.push(body.videoIds);
      return ratings(body.videoIds);
    }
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
    [playlist(songs, { count: 51 }), /did not identify every playlist entry/],
    [playlist([...songs, track(999).id]), error => error.display.includes('1 unexpected song')]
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
    if (endpoint === 'music/get_queue') {
      checks.push(body.videoIds);
      return ratings(body.videoIds);
    }
    if (endpoint === 'browse') {
      assert.deepEqual(body, { browseId: 'VL' + destination });
      return playlist(songs.slice().reverse());
    }
    assert.equal(endpoint, 'browse/edit_playlist');
    assert.equal(body.playlistId, destination);
    additions++;
    songs.push(...body.actions.map(a => a.addedVideoId));
    return { status: 'STATUS_SUCCEEDED' };
  };
  await checkListeningPlaylist(ui, job, address);
  assert.equal(additions, 0);
  assert.deepEqual(checks, [job.ids.slice(0, 50)]);
  await ui.restart();
  await finishListeningPlaylist(ui, job.key);
  assert.deepEqual(checks, [job.ids.slice(0, 50), job.ids.slice(50)]);
  assert.deepEqual(songs, job.ids);
  assert.equal(created, 1);
  assert.equal(additions, 1);
});

test('only an unsent or definitely refused creation permits trying the same saved order again', async t => {
  const ui = await collection(t, rows(2));
  let attempts = 0;
  let songs;
  ui.post = (endpoint, body) => {
    if (endpoint === 'music/get_queue') return ratings(body.videoIds);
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

test('Create saved playlist checks for a new dislike after Music refused the first creation', async t => {
  const ui = await collection(t, rows(4));
  ui.post = (endpoint, body) => {
    if (endpoint === 'music/get_queue') return ratings(body.videoIds);
    assert.equal(endpoint, 'playlist/create');
    throw Object.assign(Error('Refused.'), { definite: true });
  };
  await assert.rejects(createListeningPlaylist(ui, options(3)), /Refused/);
  await ui.restart();
  const job = await ui.db('actions.sample');
  const disliked = job.ids[1];
  const { checks, songs } = listeningSession(ui, ids => ratings(ids, disliked));
  await createSavedPlaylist(ui, job);
  assert.deepEqual(checks[0], job.ids);
  assert.equal(checks.length, 2);
  assert.equal(new Set(checks.flat()).size, 4);
  assert.equal(songs.length, 3);
  assert.ok(!songs.includes(disliked));
  assert.deepEqual(songs.filter(id => job.ids.includes(id)), [job.ids[0], job.ids[2]]);
});

test('Finish saved playlist replaces newly disliked songs only after checking what Music already added', async t => {
  const ui = await collection(t, rows(55));
  const prefix = [];
  ui.post = (endpoint, body) => {
    if (endpoint === 'music/get_queue') return ratings(body.videoIds);
    if (endpoint === 'playlist/create') {
      prefix.push(...body.videoIds);
      return { playlistId: destination };
    }
    if (endpoint === 'browse') return playlist(prefix);
    assert.equal(endpoint, 'browse/edit_playlist');
    prefix.push(body.actions[0].addedVideoId);
    throw Error('Lost reply.');
  };
  await assert.rejects(createListeningPlaylist(ui, options(54)), /Lost reply/);
  await ui.restart();
  const original = await ui.db('actions.sample');
  const disliked = original.ids[52];
  const { checks, songs, writes } = listeningSession(ui, ids => ratings(ids, disliked));
  songs.push(...prefix);
  const result = await finishListeningPlaylist(ui, original.key);
  assert.deepEqual(checks[0], original.ids.slice(51));
  assert.equal(checks.length, 2);
  assert.equal(new Set([...prefix, ...checks.flat()]).size, 55);
  assert.deepEqual(songs.slice(0, 51), prefix);
  assert.deepEqual(writes, [songs.slice(51)]);
  assert.ok(!songs.includes(disliked));
  assert.equal(new Set(songs).size, 54);
  assert.equal(result.selection.disliked, 1);
  assert.equal(await ui.db('actions.sample'), null);
});

test('a delayed final batch after a lost reply must become visible before sending anything else', async t => {
  const ui = await collection(t, rows(60));
  let requests = 0;
  let stale = true;
  const songs = [];
  ui.post = (endpoint, body) => {
    if (endpoint === 'music/get_queue') return ratings(body.videoIds);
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
    if (endpoint === 'music/get_queue') return ratings(body.videoIds);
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
    if (endpoint === 'music/get_queue') return ratings(body.videoIds);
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

for (const [artists, percent, maximum, expected] of [[667, 0.15, 3, 2000], [666, 0.15, 3, 1998], [1000, 0.10, 2, 2000]]) {
  test('a draw from four songs apiece by ' + artists + ' artists at ' + percent + '%', async t => {
    const catalog = Array.from({length: artists * 4}, (_, i) => {
      const n = Math.floor(i / 4);
      const credit = { id: 'UC' + String(n).padStart(22, '0'), name: 'Artist ' + n };
      return track(i, { artists: i % 4 ? [credit] : [credit, credit] });
    });
    const ui = await collection(t, catalog);
    const { songs, writes, checks } = listeningSession(ui, ids => ratings(ids));
    const starting = createListeningPlaylist(ui, { title, count: 2000, percent, checkPlayback: false });
    if (expected < 2000) {
      await assert.rejects(starting, /1,998 of 2,000.*limit of 3.*artist variety.*No playlist was created/);
      assert.equal(ui.counts['Songs selected'], 1998);
      assert.equal(ui.counts['Eligible songs'], 2664);
      assert.deepEqual([checks, writes], [[], []]);
      assert.equal(await ui.db('actions.sample'), null);
      return;
    }
    const result = await starting;
    assert.equal(result.selection.limit, maximum);
    assert.equal(result.selection.groups, 40);
    assert.equal(result.selection.read, 2000);
    assert.equal(writes.length, 40);
    assert.deepEqual(writes.flat(), songs);
    assert.equal(new Set(songs).size, expected);
    const observed = Array(artists).fill(0);
    for (const id of songs) observed[Math.floor(Number(id) / 4)]++;
    assert.equal(Math.max(...observed), maximum);
    assert.equal(result.selection.highest, maximum);
    assert.equal(ui.counts['Songs accepted'], expected);
    assert.equal(ui.counts['Songs awaiting confirmation'], 0);
    assert.equal(ui.counts['Songs not yet sent'], 0);
  });
}

test('a late dislike, lost addition and restart cannot spend a place reserved by a later guest credit', async t => {
  const special = { ...artist, name:'Guest' };
  const tracks = Array.from({length: 104}, (_, i) => track(i, { artists:[
    { id:'UC' + String(i).padStart(22,'0'), name:'Singer ' + i }
  ] }));
  for (const i of [1, 49, 101]) tracks[i].artists.push(special, special);
  tracks[102].artists = [{ ...special, id:'MPLA' + special.id, name:'Another spelling' }];
  const ui = await collection(t, [...tracks, tracks[1]]);
  const original = tracks.slice(0, 102).map(row => row.id);
  const job = await ui.db('actions.sampleStart', { title, ids:original, limit:3, requested:102, checkPlayback:true });
  await ui.db('actions.sampleAdvance', { key:job.key, sequence:job.sequence, destination });
  const actual = original.slice(0, 50);
  let lost = false;
  const calls = [];
  ui.post = (endpoint, body) => {
    calls.push(endpoint);
    if (endpoint === 'browse') return playlist(actual);
    if (endpoint === 'music/get_queue') {
      if (lost) throw Error('Temporary rating failure.');
      return ratings(body.videoIds, original[50]);
    }
    if (endpoint === 'player') {
      assert.equal(body.videoId, tracks[103].id);
      return {playabilityStatus:{status:'OK'}};
    }
    assert.equal(endpoint, 'browse/edit_playlist');
    assert.equal(body.playlistId, destination);
    actual.push(...body.actions.map(row => row.addedVideoId));
    if (!lost) { lost = true; throw Error('Lost edit reply.'); }
    return { status:'STATUS_SUCCEEDED' };
  };
  await assert.rejects(finishListeningPlaylist(ui), /Lost edit reply/);
  await ui.restart();
  const saved = await ui.db('actions.sample');
  assert.equal(saved.summary.limit, 3);
  assert.equal(saved.summary.replacements, 1);
  assert.deepEqual([saved.confirmed, saved.sent], [50, 100]);
  assert.equal(saved.ids[50], tracks[103].id);
  assert.equal(saved.destination, destination);
  const completed = await finishListeningPlaylist(ui);
  assert.equal(completed.selection.highest, 3);
  assert.deepEqual(actual, saved.ids);
  assert.equal(actual.filter(id => tracks[Number(id)].artists.some(a => a.name === 'Guest')).length, 3);
  assert.equal(calls.filter(x => x === 'browse/edit_playlist').length, 2);
  assert.equal(calls.filter(x => x === 'music/get_queue').length, 3);
  assert.equal(calls.filter(x => x === 'player').length, 1);
  assert.equal(ui.counts['Ratings not read'], 2);
});

function alternate(id, title, duration) {
  const flexColumns = [{ text: title }, { text: artist.name, navigationEndpoint: { browseEndpoint: { browseId: artist.id } } }]
    .map(run => ({ musicResponsiveListItemFlexColumnRenderer: { text: { runs: [run] } } }));
  return { musicResponsiveListItemRenderer: {
    playlistItemData: { videoId: id }, flexColumns,
    fixedColumns: [{ musicResponsiveListItemFixedColumnRenderer: { text: { simpleText: duration } } }]
  } };
}

test('Finishing a 2,000-song playlist reads 20 pages once, accepts a compilation and sends no edits', async t => {
  const tracks = rows(2000).map(song => ({ ...song, duration: '3:40' }));
  const ui = await collection(t, tracks);
  const ids = tracks.map(song => song.id);
  let job = await ui.db('actions.sampleStart', { title, ids, read: 382, unknown: 1618 });
  const advance = async changes => {
    job = await ui.db('actions.sampleAdvance', { key: job.key, sequence: job.sequence, destination, ...changes });
  };
  await advance({});
  while (job.confirmed < ids.length) {
    await advance({ confirmed: job.sent, acknowledged: true });
    if (job.sent < ids.length) await advance({ confirmed: job.confirmed, batch: ids.slice(job.sent, job.sent + 50) });
  }
  assert.equal(job.summary.groups, 40);
  await ui.restart();
  let pages = 0, lookups = 0;
  const local = ui.db;
  ui.db = (op, data) => {
    if (op === 'actions.sampleDetails') {
      lookups++;
      assert.deepEqual(data.ids, [ids[0]]);
    }
    return local(op, data);
  };
  const page = playlist(ids.slice().reverse());
  const shelf = page.contents.musicPlaylistShelfRenderer;
  const entries = shelf.contents;
  entries[1999] = alternate(track(9999).id, 'Track 0', '3:55');
  ui.post = (endpoint, body) => {
    assert.equal(endpoint, 'browse');
    const contents = entries.slice(100 * pages, 100 * ++pages);
    if (pages < 20) contents.push({ continuationItemRenderer: {
      continuationEndpoint: { continuationCommand: { token: 'next' + pages } }
    } });
    if (pages === 1) {
      assert.equal(body.browseId, 'VL' + destination);
      shelf.contents = contents;
      return page;
    }
    return { onResponseReceivedActions: [{ appendContinuationItemsAction: { continuationItems: contents } }] };
  };
  const result = await finishListeningPlaylist(ui, job.key);
  assert.equal(result.count, 2000);
  assert.equal(result.selection.unknown, 1618);
  assert.equal(pages, 20);
  assert.equal(lookups, 1);
  assert.deepEqual(ui.waits, []);
  assert.deepEqual(ui.warnings, []);
  assert.equal(await ui.db('actions.sample'), null);
});

test('Alternates require the artist credits, title and a known duration within 15 seconds either way', async () => {
  const selected = track(1, { duration: '1:00:00', artists: [artist, collaborator] });
  const other = { ...selected, id: track(2).id, title: '  TRACK   1 ', artists: [collaborator, artist] };
  const job = { ids: [selected.id], sent: 1, confirmed: 1 };
  for (const [changes, matches] of [
    [{ duration: '59:45' }, 1], [{ duration: '1:00:15' }, 1],
    [{ duration: '59:44' }, 0], [{ duration: '1:00:16' }, 0],
    [{ duration: '' }, 0], [{ duration: '59:60' }, 0], [{ duration: '1:00:xx' }, 0],
    [{ artists: [artist] }, 0], [{ artists: [] }, 0], [{ title: 'Other' }, 0], [{ title: '' }, 0]
  ]) {
    const result = await comparePlaylist(job, [{ ...other, ...changes }], () => [selected]);
    assert.equal(result.substitutes, matches, JSON.stringify(changes));
    assert.equal(result.missing, 1 - matches);
    assert.equal(result.unexpected, 1 - matches);
  }
  const exact = await comparePlaylist(job, [{id: selected.id}], () => assert.fail('No lookup needed'));
  assert.equal(exact.exact, 1);
  assert.equal((await comparePlaylist(job, [other], () => [])).missing, 1);
});

test('One-to-one matching reserves exact IDs and handles overlapping duration ranges', async () => {
  const songs = ['3:00','3:20','3:10'].map((duration, i) => track(i, { title:'One song', duration }));
  const job = { ids:songs.map(row => row.id), sent:3, confirmed:3 };
  const listed = [track(8, {title:'One song',duration:'3:10'}), track(9, {title:'One song',duration:'2:45'}), songs[2]];
  const lookup = ids => songs.filter(row => ids.includes(row.id));
  const result = await comparePlaylist(job, listed, lookup);
  assert.deepEqual(result.checked, job.ids);
  assert.equal(result.exact, 1);
  assert.equal(result.substitutes, 2);
  const repeated = await comparePlaylist(job, [listed[0], listed[0], songs[2]], lookup);
  assert.equal(repeated.missing, 1);
  assert.equal(repeated.duplicates, 1);
  assert.equal(repeated.unexpected, 0);
});

test('A genuine mismatch preserves the selection and reports counts without private details or a retry loop', async t => {
  const ui = await collection(t, rows(5).map(song => ({ ...song, duration:'3:00' })));
  const job = await ui.db('actions.sampleStart', { title, ids: rows(5).map(song => song.id) });
  await ui.db('actions.sampleAdvance', { key:job.key, sequence:job.sequence, destination });
  const saved = await ui.db('actions.sample');
  const log = createReport('Random Songs','Finish saved playlist',{app:'5.4.1'});
  ui.progress = facts => log.progress(facts);
  const privateLog = [];
  ui.record = line => privateLog.push(line);
  const page = playlist([saved.ids[4], saved.ids[3], saved.ids[3], track(8).id, track(9).id]);
  page.contents.musicPlaylistShelfRenderer.contents.splice(3, 2,
    alternate(track(8).id, 'Track 1', '3:15'), alternate(track(9).id, 'Track 2', '3:16'));
  ui.post = endpoint => { assert.equal(endpoint, 'browse'); return page; };
  await assert.rejects(finishListeningPlaylist(ui), error => {
    assert.equal(privateLog.filter(line => line.includes('Missing song')).length, 2);
    assert.ok(privateLog.some(line => line.includes('Unexpected song') && line.includes('Track 2')));
    assert.ok(privateLog.some(line => line.includes('Extra copy') && line.includes(saved.ids[3])));
    assert.match(error.display, /3 of 5 expected songs.*2 missing songs, 1 unexpected song, and 1 extra copy/);
    assert.doesNotMatch(error.display, /Finish saved playlist|Music confirmed/);
    const report = log.render('Failed', error);
    assert.equal(checkedReport(report), report);
    for (const fact of ['Stage: Comparing the playlist with the saved selection', 'Songs matched by video ID: 2',
      'Songs matched with a different video ID: 1', 'Missing songs: 2', 'Unexpected songs: 1', 'Extra copies: 1'])
      assert.ok(report.includes(fact), fact);
    for (const value of [title, artist.name, artist.id, destination, 'Track 1', ...saved.ids]) assert.ok(!report.includes(value));
    return true;
  });
  assert.deepEqual(ui.waits, []);
  assert.deepEqual(await ui.db('actions.sample'), saved);
  for (const invalid of [[track(42).id], [saved.ids[0], saved.ids[0]]])
    await assert.rejects(ui.db('actions.sampleDetails', {key:saved.key, sequence:saved.sequence, ids:invalid}), /changed/);
});

test('A partial first group can be out of order and have gaps. Only the missing songs are sent', async t => {
  const ui = await collection(t, rows(5));
  const ids = rows(5).map(row => row.id);
  const job = await ui.db('actions.sampleStart', { title, ids });
  await ui.db('actions.sampleAdvance', { key:job.key, sequence:job.sequence, destination });
  const listed = [ids[3],ids[1]];
  const writes = [];
  ui.post = (endpoint, body) => {
    if (endpoint === 'browse') return playlist(listed.reverse());
    if (endpoint === 'music/get_queue') return ratings(body.videoIds);
    assert.equal(endpoint, 'browse/edit_playlist');
    const group = body.actions.map(entry => entry.addedVideoId);
    writes.push([...group]);
    listed.push(...group);
    return { status:'STATUS_SUCCEEDED', playlistEditResults:group.reverse().map(videoId => ({
      playlistEditVideoAddedResultData:{ videoId }
    })) };
  };
  await finishListeningPlaylist(ui);
  assert.deepEqual(writes, [[ids[0], ids[2], ids[4]]]);
  assert.deepEqual(ui.waits, [2000,5000,10000]);
  assert.equal(await ui.db('actions.sample'), null);
});

test('Checking a complete playlist after a lost creation reply finishes the job in one step', async t => {
  const ui = await collection(t, rows(2));
  const ids = rows(2).map(row => row.id);
  const saved = await ui.db('actions.sampleStart', { title, ids });
  ui.post = endpoint => {
    assert.equal(endpoint, 'browse');
    return playlist(ids.slice().reverse());
  };
  const result = await checkListeningPlaylist(ui, saved, destination);
  assert.equal(result.count, 2);
  assert.equal(await ui.db('actions.sample'), null);
  assert.deepEqual(ui.warnings, []);
});

test('A later edit cannot move an earlier confirmed song back into the queue', async t => {
  const ui = await collection(t, rows(4));
  const ids = rows(4).map(row => row.id);
  const saved = await ui.db('actions.sampleStart', { title, ids, firstCount:2 });
  const first = await ui.db('actions.sampleAdvance', { key:saved.key, sequence:saved.sequence, destination });
  const job = await ui.db('actions.sampleAdvance', {
    key:first.key, sequence:first.sequence, destination, confirmed:2, batch:ids.slice(2)
  });
  await assert.rejects(ui.db('actions.sampleAdvance', {
    key:job.key, sequence:job.sequence, destination, confirmed:2, checked:ids.slice(2), verified:true
  }), /previously confirmed/);
  ui.post = endpoint => {
    assert.equal(endpoint, 'browse');
    return playlist(ids.slice(1));
  };
  await assert.rejects(finishListeningPlaylist(ui), error => error.display.includes('1 missing song'));
  assert.deepEqual(await ui.db('actions.sample'), job);
});
