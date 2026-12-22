import assert from 'node:assert/strict';
import { test } from 'node:test';
import { likeSongs } from '../extension/actions.js';
import { nativeFixture } from './native-fixture.mjs';

const first = { id: 'PL_first', title: "Alfredo's __I__", owned: true };
const second = { id: 'PL_second', title: "Alfredo's __II__", owned: true };
const video = n => String(n).padStart(11, '0');
const song = (n, fields = {}) => ({
  id: video(n), title: 'Private song ' + n, setVideoId: 'entry_' + n, rating: 'unrated', ...fields
});

async function setup(t, songs, others) {
  const ui = await nativeFixture(t);
  await ui.db('refresh.begin', { mode: 'all', playlists: others ? [first, second] : [first] });
  await ui.db('refresh.playlist', { ...first, rows: songs });
  if (others) await ui.db('refresh.playlist', { ...second, rows: others });
  await ui.db('refresh.finish');
  let time = 0;
  ui.now = () => time;
  ui.delay = ms => { time += ms; };
  ui.sent = [];
  ui.like = id => ui.sent.push([id, time]);
  ui.warnings = [];
  ui.warn = (message, counts) => ui.warnings.push([message, counts]);
  ui.totals = {};
  ui.progress = counts => Object.assign(ui.totals, counts);
  return ui;
}

test('a canceled wait keeps the saved order and the rest of the 1.2-second interval across restart', async t => {
  const ui = await setup(t, [song(1)], [song(2)]);
  const delay = ui.delay;
  ui.delay = () => {
    delay(250);
    throw Object.assign(Error('Canceled'), { canceled: true });
  };
  await assert.rejects(likeSongs(ui, true), /Canceled/);
  const job = await ui.db('actions.likeStatus');
  assert.equal(job.position, 1);
  assert.equal((await ui.db('actions.likeReview')).held, 0);
  await ui.restart();
  assert.deepEqual(await ui.db('actions.likeStatus'), job);
  ui.delay = delay;
  assert.equal((await likeSongs(ui)).liked, 2);
  const id = playlist => playlist === first.id ? video(1) : video(2);
  assert.deepEqual(ui.sent, [[id(job.order[0]), 0], [id(job.order[1]), 1200]]);
});

test('a refusal affects one video across all copies and leaves independent songs eligible', async t => {
  const ui = await setup(t, [
    song(1), song(2, { rating: 'unknown' }), song(3, { available: false }),
    song(4, { rating: 'like' }), song(5), song(6)
  ], [song(1), song(5, { rating: 'dislike' }), song(6)]);
  const send = ui.like;
  ui.like = id => {
    send(id);
    if (id === video(1)) throw Object.assign(Error('Private reason'), { httpStatus: 403, definite: true });
  };
  assert.deepEqual(await likeSongs(ui, true), { done: true, liked: 1, skipped: 1 });
  assert.deepEqual(ui.sent, [[video(1), 0], [video(6), 1200]]);
  assert.equal(ui.warnings.length, 1);
  assert.equal((await ui.db('actions.likeReview')).held, 0);
  assert.deepEqual((await ui.db('collection.search')).rows.filter(row => row.video === video(6)).map(row => row.rating),
    ['like', 'like']);
  await ui.restart();
  ui.like = send;
  await likeSongs(ui);
  assert.equal(ui.sent.length, 2);
  assert.equal(ui.warnings.at(-1)[1]['First rejected Like HTTP status'], 403);
  await likeSongs(ui, true);
  assert.deepEqual(ui.sent.map(([id]) => id), [video(1), video(6), video(1)]);
});

test('lost replies stay on hold across restarts, new runs and a restore of an older backup', async t => {
  const ui = await setup(t, [song(1), song(2), song(3)]);
  const copy = await ui.db('collection.backup');
  const send = ui.like;
  ui.like = id => {
    send(id);
    if (id !== video(3)) throw Object.assign(Error('Private lost reply'), { metadata: { timeout: true } });
  };
  assert.deepEqual(await likeSongs(ui, true), { done: true, liked: 1, skipped: 0, held: 2 });
  assert.deepEqual(ui.sent, [[video(1), 0], [video(2), 1200], [video(3), 2400]]);
  assert.equal(ui.totals['Likes to check'], 2);
  assert.doesNotMatch(JSON.stringify(ui.warnings), /Private/);
  const earlier = await ui.db('actions.likeReview');
  assert.equal(earlier.first.reason, 'timeout');
  await ui.restart();
  await likeSongs(ui, true);
  assert.equal(ui.sent.length, 3);
  await ui.db('collection.restore', copy);
  await likeSongs(ui, true);
  assert.equal(ui.sent.length, 3);
  const state = await ui.db('actions.likeReview');
  assert.equal(state.held, 2);
  assert.equal(state.first.video, earlier.first.video);
  await assert.rejects(ui.db('actions.resolveLike', { ...earlier.first, liked: false }), /decision/);
  const other = (await ui.db('actions.likeReview', { after: state.first.video })).first;
  assert.equal(other.video, video(2));
  assert.equal((await ui.db('actions.likeReview', { after: other.video })).first.video, video(1));
  await ui.db('actions.resolveLike', { ...state.first, liked: true });
  await assert.rejects(ui.db('actions.resolveLike', { ...state.first, liked: false }), /decision/);
  await ui.db('actions.resolveLike', { ...other, liked: false });
  assert.equal((await ui.db('actions.likeReview')).held, 0);
  assert.equal(ui.sent.length, 3);
  await ui.db('refresh.begin', { mode: 'selected', playlists: [first] });
  await ui.db('refresh.playlist', { ...first, rows: [song(1, { rating: 'like' }), song(2), song(3, { rating: 'like' })] });
  await ui.db('refresh.finish');
  ui.like = send;
  await likeSongs(ui, true);
  assert.deepEqual(ui.sent.map(([id]) => id), [video(1), video(2), video(3), video(2)]);
});

test('a lost Music connection stops dispatch, but resuming skips the uncertain song', async t => {
  const ui = await setup(t, [song(1), song(2)]);
  const send = ui.like;
  ui.like = id => {
    send(id);
    throw Object.assign(Error('Tab closed'), { fatal: true });
  };
  await assert.rejects(likeSongs(ui, true), /Tab closed/);
  assert.equal((await ui.db('actions.likeReview')).first.video, video(1));
  await ui.restart();
  ui.like = send;
  assert.deepEqual(await likeSongs(ui), { done: true, liked: 1, skipped: 0, held: 1 });
  assert.deepEqual(ui.sent, [[video(1), 0], [video(2), 1200]]);
  assert.deepEqual((await ui.db('collection.search')).rows.map(row => row.rating), ['unrated', 'like']);
});

for (const saved of [false, true]) {
  test('the helper disconnects ' + (saved ? 'after' : 'before') + ' committing a confirmed Like', async t => {
    const ui = await setup(t, [song(1), song(2)]);
    const native = ui.db;
    ui.db = async (op, data) => {
      if (op !== 'actions.liked') return native(op, data);
      if (saved) await native(op, data);
      throw Error('Helper disconnected');
    };
    await assert.rejects(likeSongs(ui, true), /Helper disconnected/);
    await ui.restart();
    assert.equal((await ui.db('actions.likeReview')).held, saved ? 0 : 1);
    assert.equal((await likeSongs(ui)).liked, saved ? 2 : 1);
    assert.deepEqual(ui.sent, [[video(1), 0], [video(2), 1200]]);
    assert.deepEqual((await ui.db('collection.search')).rows.map(row => row.rating),
      [saved ? 'like' : 'unrated', 'like']);
  });
}

test('a late reply cannot mark a song after the run is replaced or the playlist changes', async t => {
  const ui = await setup(t, [song(1), song(2)]);
  const job = await ui.db('actions.likesStart');
  const row = await ui.db('actions.nextLike', { key: job.key });
  await ui.db('refresh.begin', { mode: 'selected', playlists: [first] });
  await ui.db('refresh.playlist', { ...first, rows: [song(2), song(1)] });
  await ui.db('refresh.finish');
  await assert.rejects(ui.db('actions.liked', row), /does not match/);
  await ui.db('actions.likesStart');
  await assert.rejects(ui.db('actions.liked', row), /does not match/);
  await assert.rejects(ui.db('actions.nextLike', { key: job.key }), /saved progress/);
  await likeSongs(ui);
  assert.deepEqual(ui.sent, [[video(2), 1200]]);
  assert.equal((await ui.db('actions.likeReview')).first.video, video(1));
});

test('resume notices a requested reorder and handles a new unread playlist without a collection read', async t => {
  const ui = await setup(t, [song(1), song(2), song(3)]);
  await ui.db('actions.likesStart');
  const firstSong = await ui.db('actions.nextLike');
  await ui.db('actions.liked', { ...firstSong, now: 0 });
  await ui.db('refresh.begin', { mode: 'all', playlists: [first, second] });
  // Even if Music still shows the old rating, the run already sent the Like.
  await ui.db('refresh.playlist', { ...first, rows: [song(3), song(1), song(2)] });
  await ui.restart();
  assert.deepEqual(await likeSongs(ui), { done: true, liked: 3, skipped: 0 });
  assert.deepEqual(ui.sent, [[video(3), 1200], [video(2), 2400]]);
  assert.equal(ui.warnings[0][1]['Unread playlists'], 1);
  assert.deepEqual((await ui.db('collection.status')).refresh.remaining.map(item => item.id), [second.id]);
});

test('entries passed over, refusals and Likes awaiting review stay separate after a restart', async t => {
  const ui = await setup(t, [
    song(1, {rating:'unknown'}), song(2, {rating:'like'}), song(3, {available:false}),
    song(4), song(5, {rating:'dislike'}), song(6), song(7), song(8, {rating:'unknown'})
  ]);
  const like = ui.like;
  ui.like = id => {
    like(id);
    if (id === video(4)) throw Object.assign(Error('Refused'), { definite:true, httpStatus:403 });
    if (id === video(6)) throw Error('Lost reply');
  };
  const delay = ui.delay;
  ui.delay = ms => {
    if (ui.sent.length === 2) throw Object.assign(Error('Stopped'), { canceled:true });
    delay(ms);
  };
  await assert.rejects(likeSongs(ui, true), /Stopped/);
  assert.equal(ui.totals['Entries passed over'], 4);
  assert.equal(ui.totals['Playlists remaining'], 1);
  await ui.restart();
  ui.delay = delay;
  await likeSongs(ui);
  assert.deepEqual(ui.sent, [[video(4),0],[video(6),1200],[video(7),2400]]);
  assert.equal(ui.totals['Likes rejected'], 1);
  assert.equal(ui.totals['Likes to check'], 1);
  assert.equal(ui.totals['Songs liked'], 1);
  assert.equal(ui.totals['Entries passed over'], 5);
  assert.equal(ui.totals['Playlists remaining'], 0);
  assert.equal(ui.totals['Playlists finished'], 1);
});
