import {test} from 'node:test';
import assert from 'node:assert/strict';
import {albumReader, resolveAlbums} from '../extension/albums.js';
import {nativeFixture} from './native-fixture.mjs';

const first = {id:'PL1', title:"Alfredo's __I__"};
const second = {id:'PL2', title:"Alfredo's __II__"};
const album = n => 'MPRE' + String(n).padStart(4,'0');
const song = n => ({
  id:'v' + String(n).padStart(10,'0'), title:'Track ' + n, artists:[{name:'Soloist'}, {name:'Guest'}],
  album:{id:album(n), name:'Album ' + n}, rating:'unrated', setVideoId:'entry' + n
});
const page = (name = 'Album artist') => ({
  header:{musicResponsiveHeaderRenderer:{straplineTextOne:{runs:[{text:name}]}}}
});

async function collection(t, size) {
  const ui = await nativeFixture(t);
  let time = 100;
  ui.waits = [];
  ui.now = () => time;
  ui.random = () => 0;
  ui.delay = async ms => { ui.waits.push(ms); time += ms; };
  await ui.db('refresh.begin', {mode:'all', playlists:[first]});
  await ui.db('refresh.playlist', {...first, owned:true, rows:Array.from({length:size}, (_, i) => song(i + 1))});
  await ui.db('refresh.finish');
  return ui;
}

test('A failed reply cannot supply an album credit even when it contains a header', async t => {
  const ui = await collection(t,1);
  ui.post = async () => ({...page('Unverified'), status:'STATUS_ERROR'});
  const reader = await albumReader(ui);
  await reader.step();
  assert.equal(reader.status().unavailable, 1);
  assert.equal(reader.status().saved, 0);
});

test('Deferred albums do not hide album 25. Only exhausted reads need a manual retry', async t => {
  const ui = await collection(t, 27);
  const order = [], messages = [];
  ui.report = text => messages.push(text);
  ui.post = async (endpoint,{browseId},options) => {
    assert.equal(endpoint,'browse');
    assert.equal(options.managedRetry,true);
    order.push(browseId);
    if (browseId <= album(24) && ui.now() === 100) throw Error('Temporary failure');
    if (browseId === album(27)) return {};
    return page();
  };
  const state = await resolveAlbums(ui);
  assert.deepEqual(order.slice(0,27),Array.from({length:27}, (_,i) => album(i + 1)));
  assert.deepEqual(ui.waits,[2000,10000]);
  assert.deepEqual([state.saved,state.recovered,state.attempts,state.failed,state.remaining],[26,24,53,1,1]);
  assert.match(messages.at(-1),/Read missing album credits/);
  await ui.restart();
  const requests = [];
  ui.post = async (endpoint,{browseId}) => { requests.push(browseId); return page(); };
  const retried = await resolveAlbums(ui);
  assert.deepEqual(requests,[album(27)]);
  assert.deepEqual([retried.saved,retried.recovered,retried.remaining],[27,25,0]);
  assert.equal((await ui.db('collection.status')).unresolved,0);
});

test('Missing, unidentified and malformed replacements keep prior credits. Compilations use the first artist', async t => {
  const ui = await collection(t,5);
  ui.post = async () => page('Prior artist');
  await resolveAlbums(ui);
  const {refresh} = await ui.db('refresh.begin',{mode:'all',playlists:[first],includeAlbums:true});
  await ui.db('refresh.playlist',{...first,owned:true,rows:[1,2,3,4,5].map(song)});
  const {job} = refresh;
  const reader = await albumReader(ui,{job});
  await ui.db('refresh.finish',{job});
  await reader.refresh();
  ui.post = async (_, {browseId}) => {
    if (browseId === album(1)) throw Object.assign(Error('Missing'),{httpStatus:404});
    if (browseId === album(2)) return {header:{musicDetailHeaderRenderer:{title:{simpleText:'No owner'}}}};
    if (browseId === album(3)) return page('Various Artists');
    if (browseId === album(4)) return null;
    return page('Replacement');
  };
  await reader.step();
  while (reader.status().nextDue != null) {
    await ui.delay(reader.status().nextDue - ui.now());
    await reader.refresh();
    await reader.step();
  }
  const state = reader.status();
  assert.deepEqual([state.saved,state.unavailable,state.unidentified,state.compilations,state.failed],[2,1,1,1,1]);
  assert.equal((await ui.db('collection.status')).unresolved,0);
  await ui.db('actions.list',{minimum:1});
  assert.deepEqual((await ui.db('actions.artists')).map(({name,count}) => [name,count]),
    [['Prior artist',3],['Replacement',1],['Soloist',1]]);
  const retried = [];
  ui.post = async (_, {browseId}) => { retried.push(browseId); return page('Last replacement'); };
  await resolveAlbums(ui);
  assert.deepEqual(retried,[album(4)]);
});

test('A canceled worker leaves successful neighbors saved and no new requests in flight', async t => {
  const ui = await collection(t,6);
  const calls = [];
  ui.post = async (_, {browseId}) => {
    calls.push(browseId);
    if (browseId === album(2)) throw Object.assign(Error('Stopped'),{canceled:true});
    return page();
  };
  await assert.rejects(resolveAlbums(ui),error => error.canceled);
  assert.deepEqual(calls,[album(1),album(2),album(3)]);
  await ui.restart();
  assert.equal((await ui.db('collection.status')).albumWork.saved,2);
  const resumed = [];
  ui.post = async (_, {browseId}) => { resumed.push(browseId); return page(); };
  const finished = await resolveAlbums(ui);
  assert.deepEqual(resumed,[2,4,5,6].map(album));
  assert.equal(finished.saved,6);
});

for (const saved of [false,true]) test('Only uncommitted albums are reread after losing the helper ' +
  (saved ? 'after saving' : 'before saving'), async t => {
  const ui = await collection(t,4);
  const db = ui.db;
  ui.post = async () => page();
  ui.db = async (op, data) => {
    if (op !== 'albums.record') return db(op,data);
    if (saved) await db(op,data);
    throw Object.assign(Error('Helper disconnected'),{fatal:true});
  };
  await assert.rejects(resolveAlbums(ui),/disconnected/);
  await ui.restart();
  const resumed = [];
  ui.post = async (_, {browseId}) => { resumed.push(browseId); return page(); };
  await resolveAlbums(ui);
  assert.deepEqual(resumed,(saved ? [4] : [1,2,3,4]).map(album));
});

test('Explicit missing credits during an open refresh survive a later full pass and new albums', async t => {
  const ui = await collection(t,2);
  await ui.db('albums.save',{albums:[{id:album(1),artist:{name:'Prior artist'}}]});
  const {refresh:{job}} = await ui.db('refresh.begin',{mode:'all',playlists:[first,second],includeAlbums:true});
  const calls = [];
  ui.post = async (_, {browseId}) => { calls.push(browseId); return page(); };
  await resolveAlbums(ui);
  assert.deepEqual(calls,[album(2)]);
  await ui.db('refresh.playlist',{...first,job,owned:true,rows:[song(1),song(2)]});
  const reader = await albumReader(ui,{job});
  await reader.step();
  await ui.db('refresh.playlist',{...second,job,owned:true,rows:[song(2),song(3)]});
  await ui.db('refresh.finish',{job});
  await reader.refresh();
  await reader.step();
  assert.deepEqual(calls,[2,1,3].map(album));
  assert.deepEqual([reader.status().saved,reader.status().remaining],[3,0]);
  assert.equal((await ui.db('collection.status')).eligible,3);
});

test('A canceled delay survives a restart and does not erase the original reason', async t => {
  const ui = await collection(t,1);
  const delay = ui.delay;
  ui.delay = async () => { throw Object.assign(Error('Stop'),{canceled:true}); };
  ui.post = async () => ({});
  await assert.rejects(resolveAlbums(ui),error => error.canceled);
  await ui.restart();
  const warnings = [];
  ui.warn = text => warnings.push(text);
  ui.delay = delay;
  ui.post = async () => page();
  const state = await resolveAlbums(ui);
  assert.deepEqual(ui.waits,[2000]);
  assert.match(warnings[0],/incomplete album page/);
  assert.deepEqual([state.saved,state.recovered,state.attempts],[1,1,2]);
});

test('A playlist or library address cannot be read as an album', async t => {
  const ui = await collection(t,0);
  await ui.db('refresh.begin',{mode:'selected',playlists:[first]});
  const rows = ['VLPL1','FEmusic_liked_playlists',album(3)].map((id,i) => ({...song(i+1),album:{id}}));
  await ui.db('refresh.playlist',{...first,owned:true,rows});
  await ui.db('refresh.finish');
  const calls = [];
  ui.post = async (_, {browseId}) => { calls.push(browseId); return page(); };
  const state = await resolveAlbums(ui);
  assert.deepEqual(calls,[album(3)]);
  assert.deepEqual([state.saved,state.skipped],[1,2]);
});
