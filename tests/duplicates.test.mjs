import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nativeFixture } from './native-fixture.mjs';
import { removeDuplicates, checkSavedRemovals } from '../extension/actions.js';

const first = { id: 'PL_first', title: "Alfredo's __I__" };
const second = { id: 'PL_second', title: first.title };
const third = { id: 'PL_third', title: "Alfredo's __II__" };
const video = n => String(n).padStart(11, '0');
const song = (n, token = 'entry' + n) => ({ id: video(n), title: 'Track ' + n, setVideoId: token });
const accepted = { status: 'STATUS_SUCCEEDED' };

async function setup(t, songs, more, last = [], unread = false) {
  const ui = await nativeFixture(t);
  await ui.db('refresh.begin', { mode: 'all', playlists: [third, second, first] });
  await ui.db('refresh.playlist', { id: first.id, rows: songs, owned: true });
  await ui.db('refresh.playlist', { id: second.id, rows: more, owned: true });
  if (!unread) {
    await ui.db('refresh.playlist', { id: third.id, rows: last, owned: false });
    await ui.db('refresh.finish');
  }
  await ui.db('actions.duplicatesStart');
  ui.warnings = [];
  ui.warn = text => ui.warnings.push(text);
  ui.writes = [];
  ui.reads = [];
  ui.post = (endpoint, body, options) => {
    assert.equal(endpoint, 'browse/edit_playlist');
    assert.equal(options.write, true);
    for (const action of body.actions) assert.equal(action.action, 'ACTION_REMOVE_VIDEO');
    ui.writes.push(body);
    return ui.reply ? ui.reply(body) : accepted;
  };
  ui.read = async (target, rows, hidden = 0) => {
    const status = await ui.db('collection.status');
    const {change} = status.playlists.find(row => row.id === target.id);
    await ui.db('refresh.one', { ...target, change, rows, owned: true, count: rows.length + hidden });
    ui.reads.push(target.id);
  };
  return ui;
}

test('two lost removal replies and a refusal leave other exact copies available in the same playlist', async t => {
  const rows = [1, 2, 3, 4].map(n => song(n));
  const ui = await setup(t, rows, rows, [], true);
  ui.reply = body => {
    if (body.actions[0].removedVideoId === video(1)) throw Error('Lost reply.');
    if (body.actions[0].removedVideoId === video(2)) return {};
    if (body.actions[0].removedVideoId === video(3))
      throw Object.assign(Error('Refused.'), { definite: true, httpStatus: 403 });
    return accepted;
  };
  const status = await removeDuplicates(ui);
  assert.deepEqual(ui.writes.map(write => [write.playlistId, write.actions[0].setVideoId]),
    rows.map(row => [second.id, row.setVideoId]));
  assert.equal(status.pendingCount, 2);
  assert.equal(status.done, 2);
  assert.equal(status.skipped, 1);
  assert.equal(status.removed, 1);
  assert.equal(status.incomplete, 1);
  assert.equal(ui.warnings.length, 3);
  assert.equal((await ui.db('collection.status')).entries, 7);
  assert.deepEqual(ui.reads, []);
  await ui.restart();
  assert.equal((await removeDuplicates(ui)).pendingCount, 2);
  await assert.rejects(ui.db('actions.duplicatesStart'), /outstanding removals/);
  const later = await ui.db('actions.duplicates', { pendingIndex: 1 });
  assert.equal(later.pending.video, video(2));
  ui.refreshPlaylist = async id => {
    assert.equal(id, second.id);
    await ui.read(second, [song(1), song(3)]);
  };
  await checkSavedRemovals(ui, later);
  const earlier = await ui.db('actions.duplicates');
  assert.equal(earlier.pending.refreshed, true);
  assert.equal(earlier.pending.video, video(1));
  assert.equal(earlier.removed, 2);
  await checkSavedRemovals(ui, earlier);
  const result = await ui.db('actions.duplicates');
  assert.equal(result.done, 4);
  assert.equal(result.skipped, 2);
  assert.equal(result.pending, null);
  assert.equal(result.removed, 2);
  assert.equal(ui.writes.length, 4);
  assert.deepEqual(ui.reads, [second.id]);
  assert.equal((await ui.db('collection.status')).refresh.remaining[0].id, third.id);
  await assert.rejects(checkSavedRemovals(ui, later), /changed/);
  assert.deepEqual(ui.reads, [second.id]);
});

test('manual selection beyond the first page preserves that exact copy across five batches and restart', async t => {
  const rows = Array.from({length: 205}, (_, n) => song(1, 'copy' + n));
  const ui = await setup(t, rows, [song(1, null)], [song(1, 'read_only')]);
  const status = await ui.db('actions.duplicates', { offset: 200 });
  assert.equal(status.group.copies.length, 7);
  const chosen = status.group.copies[2];
  const keep = { playlist: chosen.playlist, token: chosen.token };
  assert.deepEqual(keep, { playlist: first.id, token: 'copy202' });
  const result = await removeDuplicates(ui, { video: video(1), keep });
  assert.equal(result.removed, 204);
  assert.equal(result.incomplete, 1);
  assert.equal(result.pendingCount, 0);
  assert.deepEqual(ui.writes.map(write => write.actions.length), [50, 50, 50, 50, 4]);
  assert.ok(ui.writes.every(write => write.playlistId === first.id));
  assert.deepEqual(ui.writes.flatMap(write => write.actions.map(action => action.setVideoId)),
    rows.map(row => row.setVideoId).filter(token => token !== keep.token));
  const memo = await ui.db('actions.memo');
  assert.match(memo.join('\n'), /Keeping copy202 in PL_first/);
  await ui.restart();
  assert.deepEqual(await ui.db('actions.memo'), memo);
  assert.equal((await ui.db('collection.status')).entries, 3);
  await ui.db('actions.duplicatesStart');
  assert.deepEqual((await ui.db('actions.duplicates')).group.copies.map(copy => copy.token),
    ['copy202', null, 'read_only']);
  assert.equal((await ui.db('actions.memo')).length, 1);
  await assert.rejects(removeDuplicates(ui, null, status.job), /search changed/);
});

test('a later read cannot silently substitute a different keeper after cancellation', async t => {
  const ui = await setup(t, [song(1)], [song(1)]);
  ui.reply = () => { throw Object.assign(Error('Canceled.'), {unsent: true, canceled: true}); };
  await assert.rejects(removeDuplicates(ui), /Canceled/);
  await ui.restart();
  await ui.read(first, [song(1, 'replacement')]);
  const status = await removeDuplicates(ui);
  assert.equal(status.incomplete, 1);
  assert.equal(status.removed, 0);
  assert.equal(ui.writes.length, 1);
  assert.equal((await ui.db('collection.status')).entries, 2);
});

test('a late success after the keeper changed cannot remove a local entry or approve further work', async t => {
  const ui = await setup(t, [song(1)], [song(1)]);
  ui.reply = async () => {
    await ui.read(first, [song(1, 'replacement')]);
    return accepted;
  };
  await assert.rejects(removeDuplicates(ui), /changed during deletion/);
  await ui.restart();
  const status = await removeDuplicates(ui);
  assert.equal(status.pendingCount, 1);
  assert.equal((await ui.db('collection.status')).entries, 2);
  ui.refreshPlaylist = () => ui.read(second, []);
  await checkSavedRemovals(ui, status);
  const result = await ui.db('actions.duplicates');
  assert.equal(result.pendingCount, 0);
  assert.equal(result.removed, 1);
  assert.equal(result.incomplete, 1);
  assert.equal(ui.writes.length, 1);
  assert.match((await ui.db('actions.memo')).join('\n'), /Could not identify the chosen copy/);
});

test('hidden, unidentified and conflicting copies keep a removal unconfirmed', async t => {
  const ui = await setup(t, [song(1)], [song(1)]);
  ui.reply = () => ({...accepted, alerts: [{ alertRenderer: {type: 'ERROR'} }]});
  let status = await removeDuplicates(ui);
  for (const [rows, hidden] of [[[], 1], [[song(1, null)], 0], [[song(2, 'entry1')], 0]]) {
    ui.refreshPlaylist = () => ui.read(second, rows, hidden);
    await checkSavedRemovals(ui, status);
    status = await ui.db('actions.duplicates');
    assert.equal(status.pending.ambiguous, true);
    assert.equal(status.pending.refreshed, false);
    assert.equal(status.removed, 0);
    assert.equal(status.done, 0);
    await ui.restart();
    assert.equal((await removeDuplicates(ui)).pendingCount, 1);
  }
  await ui.db('actions.removed', { key: status.pending.key, skipMissing: true });
  const result = await removeDuplicates(ui);
  assert.equal(result.pendingCount, 0);
  assert.equal(result.byChoice, 1);
  assert.equal(result.removed, 0);
  assert.equal(ui.writes.length, 1);
});

test('a fatal error preserves the unanswered removal while the next run works on other songs', async t => {
  const ui = await setup(t, [song(1), song(2)], [song(1), song(2)]);
  ui.reply = () => { throw Object.assign(Error('Session lost.'), {fatal: true}); };
  await assert.rejects(removeDuplicates(ui), /Session lost/);
  await ui.restart();
  ui.reply = null;
  const status = await removeDuplicates(ui);
  assert.equal(status.pending.video, video(1));
  assert.equal(status.removed, 1);
  assert.deepEqual(ui.writes.map(write => write.actions[0].setVideoId), ['entry1', 'entry2']);
  assert.deepEqual(ui.reads, []);
});

test('interrupting the local confirmation before and after the commit cannot repeat a deletion', async t => {
  for (const committed of [false, true]) {
    const ui = await setup(t, [song(1)], [song(1)]);
    const db = ui.db;
    ui.db = async (op, data) => {
      if (op !== 'actions.removed') return db(op, data);
      if (committed) await db(op, data);
      throw Error('Helper disconnected.');
    };
    await assert.rejects(removeDuplicates(ui), /disconnected/);
    await ui.restart();
    const status = await removeDuplicates(ui);
    assert.equal(status.pendingCount, committed ? 0 : 1);
    assert.equal(status.removed, committed ? 1 : 0);
    assert.equal((await ui.db('collection.status')).entries, committed ? 1 : 2);
    assert.equal(ui.writes.length, 1);
    assert.deepEqual(ui.reads, []);
  }
});

test('a later playlist read cannot reassign an unconfirmed entry to a different song for deletion', async t => {
  const ui = await setup(t, [song(1), song(2)], [song(1), song(2)]);
  ui.reply = () => ({});
  const firstResult = await removeDuplicates(ui, { video: video(1), keep: {playlist: first.id, token: 'entry1'} });
  assert.equal(firstResult.pending.video, video(1));
  assert.equal(firstResult.group.video, video(2));
  await ui.read(second, [song(2, 'entry1')]);
  const result = await removeDuplicates(ui);
  assert.equal(result.incomplete, 1);
  assert.equal(result.pending.video, video(1));
  assert.equal(ui.writes.length, 1);
  await checkSavedRemovals(ui, result);
  assert.equal((await ui.db('actions.duplicates')).pending.ambiguous, true);
});

test('a contradictory or partial reply cannot confirm the batch from a success label alone', async t => {
  const ui = await setup(t, [song(1), song(2), song(3)], [song(1), song(1, 'extra'), song(2), song(3)]);
  const replies = [
    { ...accepted, playlistEditResults: [{ setVideoId: 'entry1' }] },
    { ...accepted, playlistId: third.id },
    { ...accepted, playlistEditResults: [{ setVideoId: 'entry3', videoId: video(3) }] }
  ];
  ui.reply = () => replies.shift();
  const result = await removeDuplicates(ui);
  assert.equal(result.pendingCount, 2);
  assert.equal(result.removed, 1);
  assert.equal(ui.writes.length, 3);
  assert.equal((await ui.db('collection.status')).entries, 6);
});

test('keep the second occurrence, lose the reply and verify it once without deleting again', async t => {
  const survivor = song(1, 'second');
  const ui = await setup(t, [song(1, 'first'), survivor, song(2)], [song(2), song(2, 'extra')]);
  const facts = {};
  ui.progress = values => Object.assign(facts, values);
  ui.reply = () => { throw Error('Lost reply'); };
  const status = await ui.db('actions.duplicates');
  const keep = { playlist: first.id, token: 'second' };
  const held = await removeDuplicates(ui, { job:status.job, video:video(1), keep });
  assert.equal(held.pendingCount, 1);
  assert.deepEqual(held.pending.keep, keep);
  assert.deepEqual(ui.writes[0].actions.map(a => a.setVideoId), ['first']);
  assert.equal(facts['Groups remaining'], 1);
  await ui.restart();
  ui.reply = () => accepted;
  const automatic = await removeDuplicates(ui);
  assert.equal(automatic.done, 1);
  assert.equal(facts['Extra entries removed'], 2);
  assert.equal(facts['Groups remaining'], 0);
  assert.equal(facts['Removals awaiting a check'], 1);
  ui.refreshPlaylist = id => {
    assert.equal(id, first.id);
    return ui.read(first, [survivor, song(2)]);
  };
  await checkSavedRemovals(ui, automatic);
  assert.equal(facts['Extra entries removed'], 3);
  assert.equal(facts['Repeated songs reviewed'], 2);
  assert.equal(facts['Removals awaiting a check'], 0);
  assert.equal(ui.writes.length, 2);
  assert.match((await ui.db('actions.memo')).join(' '), /Keeping second/);
});
