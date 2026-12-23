import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nativeFixture } from './native-fixture.mjs';
import { listArtists, subscribeArtists, checkPendingSubscriptions } from '../extension/actions.js';

const channel = n => 'UC' + String(n).padStart(22, '0');
const artist = n => ({ name: 'Artist ' + n, id: channel(n) });
const first = { id: 'PL_first', title: "Alfredo's __I__" };
const second = { id: 'PL_second', title: "Alfredo's __II__" };
const track = (n, owner = artist(n), fields = {}) => ({
  id: 'v' + String(n).padStart(10, '0'), artists: [owner], title: 'Track ' + n, owner, ...fields
});
const profile = (channelId, subscribed = false) => ({
  header: { subscribeButtonRenderer: { channelId, subscribed } },
  contents: { subscribeButtonRenderer: { channelId: channel(999), subscribed: false } }
});

async function setup(t, rows, hidden = 0) {
  const ui = await nativeFixture(t);
  await ui.db('refresh.begin', { mode: 'all', playlists: [first] });
  await ui.db('refresh.playlist', { ...first, rows, owned: true, count: rows.length + hidden });
  await ui.db('refresh.finish');
  ui.warnings = [];
  ui.warn = warning => ui.warnings.push(warning);
  return ui;
}

test('List Artists counts 15 distinct songs locally with incomplete discovery and a pending refresh', async t => {
  const singer = { ...artist(1), name: 'The "Winter" Band' };
  const rows = Array.from({ length: 14 }, (_, i) => track(i + 1, singer));
  rows.push(track(1, singer), track(15, artist(3), {
    album: { id: 'MPRE_compilation', various: true }, artists: [{ ...singer, id: 'MPLA' + singer.id }, artist(3)]
  }));
  rows.push(track(16, { name: 'Straße', id: channel(2) }),
    track(17, { name: 'STRASSE', id: channel(3) }), track(18, { name: 'Straße' }),
    track(19, singer, { owner: null, album: { id: 'MPRE_missing' } }));
  const ui = await setup(t, rows, 2);
  await ui.db('refresh.begin', { mode: 'partial', playlists: [first, second] });
  await ui.restart();
  const requests = [];
  ui.post = endpoint => requests.push(endpoint);
  const result = await listArtists(ui);
  assert.equal(result.text, '"The ""Winter"" Band",15');
  assert.equal(result.ambiguous, 1);
  assert.equal(result.unassigned, 2);
  assert.deepEqual(result.coverage, {
    saved: 1, older: 1, unread: 1, hidden: 2, review: 0, incomplete: true,
    pending: 0, unresolved: 1, waiting: 0
  });
  assert.deepEqual(ui.warnings, [
    'List Artists used the saved playlists. Some songs may be missing or out of date.',
    'Some album credits still need to be read. List Artists used the credits already saved.'
  ]);
  const all = await listArtists(ui, 1);
  assert.deepEqual(all.artists.map(a => a.count), [15, 1, 1]);
  assert.deepEqual(new Set(all.artists.map(a => a.id)), new Set([channel(1), channel(2), channel(3)]));
  assert.deepEqual(requests, []);
});

test('A refused artist page and a refused subscription leave other artists and the export intact', async t => {
  const ui = await setup(t, [1, 2, 3, 4].map(n => track(n)));
  const list = await listArtists(ui, 1);
  const requests = [];
  ui.post = (endpoint, body) => {
    requests.push(body.browseId || body.channelIds[0]);
    if (body.browseId === channel(1) || body.channelIds?.[0] === channel(22))
      throw Object.assign(Error('Private profile.'), { httpStatus: 403, definite: true });
    if (endpoint === 'browse') return profile(body.browseId === channel(2) ? channel(22) : channel(33));
    return { status: 'STATUS_SUCCEEDED' };
  };
  const result = await subscribeArtists(ui, list.artists);
  assert.equal(result.errors.length, 2);
  assert.equal(result.pending, 0);
  assert.equal(result.subscribed, 1);
  assert.equal(result.already, 1);
  assert.deepEqual(requests, [1, 2, 22, 3, 33, 4].map(channel));
  assert.deepEqual(await ui.db('actions.pendingSubscriptions'), []);
  assert.equal(list.text, '"Artist 1",1\n"Artist 2",1\n"Artist 3",1\n"Artist 4",1');
});

test('One lost reply protects both aliases through restart and restore without blocking another channel', async t => {
  const ui = await setup(t, [1, 2, 3].map(n => track(n)));
  const backup = await ui.db('collection.backup');
  const writes = [], reads = [];
  ui.post = (endpoint, body) => {
    if (endpoint === 'browse') {
      reads.push(body.browseId);
      return profile(body.browseId === channel(3) ? channel(30) : channel(10));
    }
    writes.push(body.channelIds[0]);
    if (body.channelIds[0] === channel(10)) throw Error('Reply lost.');
    return { status: 'STATUS_SUCCEEDED' };
  };
  const saved = await subscribeArtists(ui, (await listArtists(ui, 1)).artists);
  assert.equal(saved.pending, 2);
  assert.equal(saved.subscribed, 1);
  const [original] = await ui.db('actions.pendingSubscriptions');
  assert.equal(original.id, channel(1));
  assert.equal(original.channel, channel(10));
  await ui.restart();
  await ui.db('collection.restore', { name: backup.name });
  await assert.rejects(ui.db('actions.subscriptionFinish', { ...original, confirmed: false }), /changed/);
  const resumed = await listArtists(ui, 1);
  assert.equal(resumed.coverage.pending, 1);
  assert.equal((await subscribeArtists(ui, resumed.artists)).pending, 2);
  assert.deepEqual(writes, [channel(10), channel(30)]);
  assert.deepEqual(reads, [1, 2, 3, 2].map(channel));
  // Clearing the list cannot cancel a reservation or unsubscribe anyone.
  const empty = await listArtists(ui, 2);
  assert.equal(empty.count, 0);
  assert.equal(empty.coverage.pending, 1);
  const checks = [];
  ui.post = (endpoint, body) => {
    checks.push([endpoint, body]);
    return profile(channel(checks.length === 1 ? 99 : 10), true);
  };
  assert.equal((await checkPendingSubscriptions(ui)).errors.length, 1);
  assert.equal((await checkPendingSubscriptions(ui, resumed.artists)).confirmed, 1);
  assert.deepEqual(checks, Array(2).fill(['browse', { browseId: channel(1) }]));
  assert.deepEqual(resumed.artists.map(artist => artist.channel), [10, 10, 30].map(channel));
  assert.equal((await listArtists(ui, 1)).coverage.pending, 0);
});

test('A reply header cannot confirm a subscription. An explicit negative check sends no edit', async t => {
  const ui = await setup(t, [track(1)]);
  const sent = [];
  ui.post = (endpoint, body) => {
    sent.push(endpoint);
    if (endpoint === 'browse') return profile(channel(12));
    return { responseContext: {}, actions: [] };
  };
  const list = await listArtists(ui, 1);
  assert.equal((await subscribeArtists(ui, list.artists)).pending, 1);
  const backup = await ui.db('collection.backup');
  await ui.restart();
  assert.equal((await checkPendingSubscriptions(ui)).absent, 1);
  assert.deepEqual(sent, ['browse', 'subscription/subscribe', 'browse']);
  assert.deepEqual(await ui.db('actions.pendingSubscriptions'), []);
  ui.post = endpoint => {
    sent.push(endpoint);
    return endpoint === 'browse' ? profile(channel(12)) : { status: 'STATUS_SUCCEEDED' };
  };
  assert.equal((await subscribeArtists(ui, (await listArtists(ui, 1)).artists)).subscribed, 1);
  await ui.db('collection.restore', { name: backup.name });
  assert.equal((await subscribeArtists(ui, (await listArtists(ui, 1)).artists)).already, 1);
  assert.deepEqual(await ui.db('actions.pendingSubscriptions'), []);
  assert.deepEqual(sent.slice(3), ['browse', 'subscription/subscribe']);
});

test('Cancel before dispatch releases the reservation and stops before the next profile', async t => {
  const ui = await setup(t, [track(1), track(2)]);
  const requests = [];
  ui.post = (endpoint, body) => {
    requests.push(body);
    if (endpoint === 'browse') return profile(channel(10));
    throw Object.assign(Error('Canceled before dispatch.'), { canceled: true, unsent: true });
  };
  const list = await listArtists(ui, 1);
  await assert.rejects(subscribeArtists(ui, list.artists), /Canceled/);
  assert.deepEqual(requests, [{ browseId: channel(1) }, { channelIds: [channel(10)] }]);
  assert.deepEqual(await ui.db('actions.pendingSubscriptions'), []);
});

for (const saved of [false, true]) {
  test('A lost helper reply ' + (saved ? 'after' : 'before') + ' saving a confirmed subscription cannot repeat it', async t => {
    const ui = await setup(t, [track(1)]);
    let writes = 0;
    ui.post = endpoint => {
      if (endpoint === 'browse') return profile(channel(10));
      writes++;
      return { status: 'STATUS_SUCCEEDED' };
    };
    const helper = ui.db;
    ui.db = async (op, data) => {
      if (op !== 'actions.subscriptionFinish') return helper(op, data);
      if (saved) await helper(op, data);
      throw Error('The local connection closed.');
    };
    const list = await listArtists(ui, 1);
    await assert.rejects(subscribeArtists(ui, list.artists), /connection closed/);
    assert.equal(list.text, '"Artist 1",1');
    await ui.restart();
    const fresh = await listArtists(ui, 1);
    const result = await subscribeArtists(ui, fresh.artists);
    assert.equal(result.already, saved ? 1 : 0);
    assert.equal(result.pending, saved ? 0 : 1);
    assert.equal(writes, 1);
  });
}

test('Pending subscription checks pass 100 artists and leave an inaccessible profile for later', async t => {
  const ui = await setup(t, Array.from({ length: 101 }, (_, index) => track(index)));
  const list = await listArtists(ui, 1);
  assert.equal(list.artists.length, 101);
  for (const { id } of list.artists) await ui.db('actions.subscriptionStart', { id, channel: id, subscribed: false });
  const requests = [];
  ui.post = (endpoint, { browseId }) => {
    requests.push(browseId);
    if (browseId === channel(2)) throw Object.assign(Error('One refusal.'), { httpStatus: 403 });
    return profile(browseId, true);
  };
  const checked = await checkPendingSubscriptions(ui);
  assert.equal(checked.confirmed, 100);
  assert.equal(checked.errors.length, 1);
  assert.deepEqual(requests, Array.from({ length: 101 }, (_, index) => channel(index)));
  assert.deepEqual((await ui.db('actions.pendingSubscriptions')).map(item => item.id), [channel(2)]);
});

test('subscription results separate refusals from lost replies and count only actual profile reads', async t => {
  const ui = await setup(t, [track(1), track(2), track(3), track(4, { name:'Unlinked' })]);
  const counts = {};
  ui.progress = values => Object.assign(counts, values);
  ui.post = (endpoint, body) => {
    if (endpoint === 'browse') return profile(body.browseId);
    if (body.channelIds[0] === channel(1)) return {status:'STATUS_FAILED'};
    if (body.channelIds[0] === channel(2)) throw Error('Lost reply');
    return {status:'STATUS_SUCCEEDED'};
  };
  const list = await listArtists(ui, 1);
  await subscribeArtists(ui, list.artists);
  assert.equal(counts['Profiles processed'], 4);
  assert.equal(counts['Profiles remaining'], 0);
  assert.equal(counts['Profiles checked'], 3);
  assert.equal(counts['Failed subscription requests'], 1);
  assert.equal(counts['Failed profile checks'], 0);
  assert.equal(counts['Artists without links'], 1);
  assert.equal(counts['Artist profiles awaiting a subscription check'], 1);
  assert.equal(counts['New subscriptions'], 1);
  await ui.restart();
  assert.deepEqual((await ui.db('actions.pendingSubscriptions')).map(p => p.id), [channel(2)]);
});

test('Hidden entries and ambiguous artist credits are counts only, even when both occur', async t => {
  const ui = await setup(t, [
    track(1, { name: 'Same name', id: channel(1) }),
    track(2, { name: 'Same name', id: channel(2) }),
    track(3, { name: 'Same name' }),
    track(4, artist(4), { owner: null })
  ], 184);
  const counts = {};
  ui.progress = values => Object.assign(counts, values);
  const result = await listArtists(ui, 1);
  assert.equal(result.count, 2);
  assert.equal(counts['Hidden playlist entries'], 184);
  assert.equal(counts['Songs without an assigned artist'], 2);
  assert.equal(counts['Songs with ambiguous artist names'], 1);
  assert.deepEqual(ui.warnings, []);
});
