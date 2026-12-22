import assert from 'node:assert/strict';
import {test} from 'node:test';
import {addFromCatalog, checkSavedAdditions, mountImports} from '../extension/imports.js';
import {refreshPlaylist} from '../extension/collection.js';
import {nativeFixture} from './native-fixture.mjs';

const first = {id: 'PLone', title: "Alfredo's __I__"};
const second = {id: 'PLtwo', title: "Alfredo's __II__"};
const artist = {id: 'UC' + 'A'.repeat(22), name: 'Artist'};
const song = n => ({id: 'v' + String(n).padStart(10, '0'), artists: [artist], owner: artist, title: 'Track ' + n});
const accepted = actions => ({status: 'STATUS_SUCCEEDED', playlistEditResults: actions.map(({addedVideoId}) => ({
  playlistEditVideoAddedResultData: {videoId: addedVideoId, setVideoId: 'entry-' + addedVideoId}
}))});
const addedIds = body => body.actions.map(a => a.addedVideoId);

test('a failed entry in a successful batch requires a check of the destination', async t => {
  const ui = await nativeFixture(t);
  await save(ui, first);
  const scan = await completeScan(ui, 2);
  ui.post = (_, body) => {
    const reply = accepted(body.actions);
    reply.playlistEditResults[1].status = 'STATUS_FAILED';
    return reply;
  };
  await assert.rejects(addFromCatalog(ui, scan.id), /Check the saved request/);
  await ui.restart();
  const {pending, last} = await ui.db('imports.status');
  assert.equal(last.added, 0);
  assert.deepEqual(pending.ids, [song(0).id, song(1).id]);
});

// Use the helper's real artist-to-addition handoff. No Music read is allowed
// unless the test installs a handler for a specific playlist address.
async function completeScan(ui, count = 1) {
  const {id:job} = await ui.db('imports.start', {inputs: [{kind: 'channelId', value: artist.id}]});
  await ui.db('imports.stage', {job, stage: 'input', item: 0,
    profiles: [{...artist, input: artist.id, use: true, aliases: [artist.id]}]});
  await ui.db('imports.artists', {job, channels: [artist.id]});
  await ui.db('imports.stage', {job, stage: 'artist', item: artist.id, albums: ['MPRE_one']});
  await ui.db('imports.stage', {job, stage: 'release', item: 'MPRE_one',
    rows: Array.from({length: count}, (_, i) => song(i)), albums: []});
  return ui.db('imports.finish', {job});
}

async function save(ui, playlist, rows = [], count = rows.length) {
  const status = await ui.db('collection.status');
  const current = status.playlists.find(p => p.id === playlist.id);
  return ui.db('refresh.one', {...playlist, rows, count, owned: true, change: current?.change ?? 0});
}

function page({id, title}, {owned = true, count = 0} = {}) {
  const header = {musicResponsiveHeaderRenderer: {
    playlistId: id, title: {simpleText: title}, subtitle: {simpleText: count + ' songs'}
  }};
  if (owned) header.musicEditablePlaylistDetailHeaderRenderer = {playlistId: id, title: {simpleText: title}};
  return {header, contents: {musicPlaylistShelfRenderer: {playlistId: id, contents: []}}};
}

function mount(ui) {
  let render, address;
  const buttons = new Map();
  function el(tag, attrs, ...items) {
    const node = {...attrs, append() {}, replaceChildren() {}};
    if (tag === 'button') buttons.set(items[0], node);
    if (attrs?.placeholder === 'Playlist URL or ID') address = node;
    return node;
  }
  Object.assign(ui, {el, section: () => el('section'), active: () => 'imports',
    onRefresh: fn => {render = fn;}, watchImport() {}, run: (_, action) => action(),
    refreshPlaylist: (id, options) => refreshPlaylist(ui, id, options)});
  mountImports(ui);
  return {
    render: async () => {buttons.clear(); await render();},
    use: id => {
      address.value = 'https://music.youtube.com/playlist?list=' + id;
      return buttons.get('Read and use this playlist').onclick();
    },
    buttons
  };
}

test('A completed scan waits for a new playlist, then checks each song locally without redoing the scan', async t => {
  const ui = await nativeFixture(t);
  await ui.db('refresh.begin', {mode: 'list', playlists: [first]});
  const last = await completeScan(ui, 2);
  const dashboard = mount(ui);
  const messages = [];
  ui.report = text => messages.push(text);
  await addFromCatalog(ui, last.id);
  assert.match(messages.at(-1), /Read all unread playlists/);
  await dashboard.render();
  assert.equal(dashboard.buttons.has('Resume additions'), false);
  await ui.restart();
  assert.deepEqual((await ui.db('imports.status')).last, last);
  await save(ui, first, [song(0)]);
  await dashboard.render();
  ui.post = async (endpoint, body) => {
    assert.equal(endpoint, 'browse/edit_playlist');
    assert.equal(body.playlistId, first.id);
    assert.deepEqual(addedIds(body), [song(1).id]);
    return accepted(body.actions);
  };
  const result = await dashboard.buttons.get('Resume additions').onclick();
  assert.deepEqual([result.existing, result.added, result.remaining], [1, 1, 0]);
});

test('A refused destination lets another playlist accept independent songs. Restart retries only the refused group', async t => {
  const ui = await nativeFixture(t);
  await save(ui, first);
  await save(ui, second);
  const last = await completeScan(ui, 52);
  const sent = [], warnings = [];
  ui.warn = (message, facts) => warnings.push(facts);
  ui.post = async (endpoint, body) => {
    assert.equal(endpoint, 'browse/edit_playlist');
    sent.push([body.playlistId, addedIds(body)]);
    if (body.playlistId === first.id) throw Object.assign(Error('Not editable.'), {httpStatus: 403});
    return accepted(body.actions);
  };
  let result = await addFromCatalog(ui, last.id);
  assert.deepEqual([result.added, result.remaining], [2, 50]);
  const group = Array.from({length: 50}, (_, i) => song(i).id);
  assert.deepEqual(sent, [[first.id, group], [second.id, [song(50).id, song(51).id]]]);
  assert.deepEqual(warnings, [{'Songs refused': 50}]);
  await ui.restart();
  result = await addFromCatalog(ui, last.id);
  assert.deepEqual(sent.slice(2), [[second.id, group]]);
  assert.deepEqual([result.added, result.remaining], [52, 0]);
  assert.equal((await ui.db('collection.status')).songs, 52);
});

test('An interrupted edit stays with its playlist even while a different playlist is unread', async t => {
  const ui = await nativeFixture(t);
  await save(ui, first);
  const last = await completeScan(ui, 3);
  const pending = await ui.db('imports.prepare', {job: last.id});
  await ui.restart();
  const {refresh} = await ui.db('refresh.begin', {mode: 'all', playlists: [first, second], includeAlbums: false});
  let hidden = true;
  const reads = [];
  ui.refreshPlaylist = async id => {
    reads.push(id);
    return save(ui, first, [song(1)], hidden ? 2 : 1);
  };
  await assert.rejects(checkSavedAdditions(ui, last, pending), /hid some songs/);
  assert.deepEqual((await ui.db('imports.status')).pending, pending);
  await ui.restart();
  hidden = false;
  await checkSavedAdditions(ui, last, pending);
  assert.deepEqual(reads, [first.id, first.id]);
  const current = await ui.db('collection.status');
  assert.equal(current.refresh.job, refresh.job);
  assert.deepEqual(current.refresh.remaining.map(p => p.id), [second.id]);
  assert.equal((await ui.db('imports.status')).last.added, 1);
  await assert.rejects(checkSavedAdditions(ui, last, pending), /changed/);
  assert.equal(reads.length, 2);
  await save(ui, second);
  ui.post = async (endpoint, body) => {
    assert.equal(endpoint, 'browse/edit_playlist');
    assert.deepEqual(addedIds(body), [song(0).id, song(2).id]);
    return accepted(body.actions);
  };
  assert.equal((await addFromCatalog(ui, last.id)).added, 3);
});

test('A lost creation reply requires a checked address or explicit confirmation before creating again', async t => {
  const ui = await nativeFixture(t);
  const last = await completeScan(ui);
  let creations = 0;
  ui.post = async endpoint => {
    assert.equal(endpoint, 'playlist/create');
    creations++;
    return {};
  };
  await assert.rejects(addFromCatalog(ui, last.id), /playlist address/);
  await ui.restart();
  const dashboard = mount(ui);
  await dashboard.render();
  ui.confirm = () => false;
  await dashboard.buttons.get('No playlist was created').onclick();
  assert.equal((await ui.db('imports.status')).pending.kind, 'create');
  assert.equal(dashboard.buttons.has('Resume additions'), false);
  ui.post = async (endpoint, body) => {
    assert.equal(endpoint, 'browse');
    assert.equal(body.browseId, 'VL' + second.id);
    return page(second);
  };
  await assert.rejects(dashboard.use(second.id), /number differs/);
  assert.deepEqual((await ui.db('collection.status')).playlists, []);
  ui.confirm = () => true;
  await dashboard.buttons.get('No playlist was created').onclick();
  assert.equal((await ui.db('imports.status')).pending, null);
  assert.equal(creations, 1);
  await dashboard.render();
  assert.ok(dashboard.buttons.has('Resume additions'));
});

test('Read and use this playlist checks ownership and hidden places before selecting a manual destination', async t => {
  const ui = await nativeFixture(t);
  await save(ui, first);
  await completeScan(ui);
  const dashboard = mount(ui);
  const requests = [];
  await dashboard.render();
  let options;
  ui.post = async (endpoint, body) => {
    requests.push(body.browseId || endpoint);
    if (endpoint === 'browse') return page(second, options);
    assert.equal(endpoint, 'browse/edit_playlist');
    assert.equal(body.playlistId, second.id);
    return accepted(body.actions);
  };
  options = {owned: false};
  await assert.rejects(dashboard.use(second.id), /can edit/);
  options = {count: 4501};
  await assert.rejects(dashboard.use(second.id), /500 free/);
  assert.equal((await ui.db('collection.status')).playlists.length, 1);
  options = {count: 4500};
  await dashboard.use(second.id);
  await ui.restart();
  assert.equal((await ui.db('imports.status')).destination.id, second.id);
  await dashboard.render();
  await dashboard.buttons.get('Resume additions').onclick();
  assert.deepEqual(requests, ['VLPLtwo', 'VLPLtwo', 'VLPLtwo', 'browse/edit_playlist']);
  const destination = (await ui.db('imports.status')).destination;
  assert.deepEqual([destination.count, destination.hidden], [4501, 4500]);
});

test('Cancel before sending releases the reservation. A contradictory reply keeps it for verification', async t => {
  const ui = await nativeFixture(t);
  await save(ui, first);
  const last = await completeScan(ui);
  ui.post = async () => { throw Object.assign(Error('Canceled.'), {unsent: true, canceled: true}); };
  await assert.rejects(addFromCatalog(ui, last.id), /Canceled/);
  assert.equal((await ui.db('imports.status')).pending, null);
  ui.post = async (_, body) => ({...accepted(body.actions), playlistId: second.id});
  await assert.rejects(addFromCatalog(ui, last.id), /another playlist/);
  await ui.restart();
  assert.equal((await ui.db('imports.status')).pending.id, first.id);
  await assert.rejects(addFromCatalog(ui, last.id), /unconfirmed/);
});

test('A restored queue cannot repeat a confirmed edit, even if Music hides the added song', async t => {
  const ui = await nativeFixture(t);
  await save(ui, first);
  const last = await completeScan(ui);
  const backup = await ui.db('collection.backup');
  const sent = [];
  ui.post = async (_, body) => {sent.push(addedIds(body)); return accepted(body.actions);};
  assert.equal((await addFromCatalog(ui, last.id)).added, 1);
  await ui.db('collection.restore', backup);
  await ui.restart();
  for (const rows of [null, [], [{available: false}]]) {
    if (rows) await save(ui, first, rows, 1);
    assert.equal((await ui.db('imports.status')).restoreReview, true);
    await assert.rejects(ui.db('imports.prepare', {job: last.id}), /checking the collection/);
    assert.equal((await addFromCatalog(ui, last.id)).remaining, 1);
  }
  await save(ui, first, [song(0)]);
  const restored = await addFromCatalog(ui, last.id);
  assert.deepEqual([restored.existing, restored.remaining], [1, 0]);
  assert.deepEqual(sent, [[song(0).id]]);
});

test('A restored uncertain edit needs a new check, even if its playlist was read before the backup', async t => {
  const ui = await nativeFixture(t);
  await save(ui, first);
  const last = await completeScan(ui);
  const {token} = await ui.db('imports.prepare', {job: last.id});
  await save(ui, first);
  const backup = await ui.db('collection.backup');
  await ui.db('collection.restore', backup);
  const previous = (await ui.db('imports.status')).pending;
  await ui.db('collection.restore', backup);
  await ui.restart();
  await assert.rejects(ui.db('imports.rejected', {job: last.id, token}));
  await assert.rejects(ui.db('imports.confirm', {job: last.id, token: previous.token}));
  const {pending} = await ui.db('imports.status');
  assert.notEqual(pending.token, token);
  assert.notEqual(pending.token, previous.token);
  await assert.rejects(ui.db('imports.resolve', {job: last.id, token: pending.token}), /Refresh this destination/);
  ui.refreshPlaylist = id => {
    assert.equal(id, first.id);
    return save(ui, first, [song(0)]);
  };
  await checkSavedAdditions(ui, last, pending);
  assert.equal((await addFromCatalog(ui, last.id)).added, 1);
});

test('A playlist awaiting removal is skipped. A stale read cannot overwrite the next destination', async t => {
  const ui = await nativeFixture(t);
  await save(ui, first);
  await save(ui, second);
  const {refresh} = await ui.db('refresh.begin', {mode: 'all', playlists: [second], includeAlbums: false});
  const last = await completeScan(ui);
  ui.post = async (endpoint, body) => {
    assert.equal(endpoint, 'browse/edit_playlist');
    assert.equal(body.playlistId, second.id);
    return accepted(body.actions);
  };
  assert.equal((await addFromCatalog(ui, last.id)).added, 1);
  await assert.rejects(ui.db('refresh.playlist', {job: refresh.job, id: second.id, rows: [], owned: true}),
    /changed during the read/);
  await ui.restart();
  assert.equal((await ui.db('collection.status')).songs, 1);
  assert.equal((await ui.db('imports.status')).destination.id, second.id);
});

for (const saved of [false, true]) {
  test('A lost helper reply ' + (saved ? 'after' : 'before') + ' saving an addition never causes a second edit', async t => {
    const ui = await nativeFixture(t);
    await save(ui, first);
    const last = await completeScan(ui);
    let requests = 0;
    ui.post = async (_, body) => {requests++; return accepted(body.actions);};
    const database = ui.db;
    ui.db = async (op, data) => {
      if (op !== 'imports.confirm') return database(op, data);
      if (saved) await database(op, data);
      throw new Error('Helper disconnected.');
    };
    await assert.rejects(addFromCatalog(ui, last.id), /disconnected/);
    await ui.restart();
    const status = await ui.db('imports.status');
    if (saved) {
      assert.equal(status.pending, null);
      assert.equal((await addFromCatalog(ui, last.id)).remaining, 0);
    } else {
      assert.deepEqual(status.pending.ids, [song(0).id]);
      await assert.rejects(addFromCatalog(ui, last.id), /unconfirmed/);
    }
    assert.equal(requests, 1);
    assert.equal((await ui.db('collection.status')).songs, saved ? 1 : 0);
  });
}
