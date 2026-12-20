import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {webcrypto} from 'node:crypto';
import {runInNewContext} from 'node:vm';
import {refreshCollection, resolveAlbums, playlistId} from '../extension/collection.js';
import {makeCollectionImporterCore} from '../extension/cores.js';
import {nativeFixture} from './native-fixture.mjs';

const library = 'FEmusic_liked_playlists';
const artist = 'UC' + 'A'.repeat(22);
const linked = (text,browseId) => ({text,navigationEndpoint:{browseEndpoint:{browseId}}});
const {roman} = makeCollectionImporterCore({});
const catalog = (...ids) => ({contents:{gridRenderer:{items:ids.map((id,i)=>({
  gridPlaylistRenderer:{playlistId:id,title:{simpleText:"Alfredo's __" + roman(i + 1) + '__'}}
}))}}});
const more = token => [{nextContinuationData:{continuation:token}}];
const firstPage = (...ids) => {
  const page = catalog(...ids);
  page.contents.gridRenderer.continuations = more('next');
  return page;
};
const source = (id, rating='INDIFFERENT') => ({
  header:{musicEditablePlaylistDetailHeaderRenderer:{playlistId:id}},
  contents:{musicPlaylistShelfRenderer:{playlistId:id,contents:[{musicResponsiveListItemRenderer:{
    playlistItemData:{videoId:'v1234567890',playlistSetVideoId:'entry-' + id},
    flexColumns:[{text:'Dawn'},linked('Early bird',artist),linked('Sundial','MPRE0001')].map(run=>({
      musicResponsiveListItemFlexColumnRenderer:{text:{runs:[run]}}
    })),
    fixedColumns:[{musicResponsiveListItemFixedColumnRenderer:{text:{simpleText:'3:02'}}}],
    menu:{menuRenderer:{topLevelButtons:[{likeButtonRenderer:{likeStatus:rating}}]}}
  }}]}}
});

test('A complete empty list still lets a new account start a collection after confirmation', async t => {
  const ui = await nativeFixture(t, {initialize:false});
  ui.post = async () => catalog();
  ui.confirm = async text => { assert.match(text,/Start an empty collection/); return false; };
  assert.equal(await refreshCollection(ui,'all'),false);
  assert.equal((await ui.db('collection.status')).initialized,false);
  ui.confirm = async () => true;
  assert.equal(await refreshCollection(ui,'all'),true);
  assert.equal((await ui.db('collection.status')).ready,true);
});

test('After 424 distinct playlist IDs and an unreadable next page, all 322 numbered playlists are read', async t => {
  const ui = await nativeFixture(t, {initialize:false});
  const ids = Array.from({length:424}, (_,i) => 'PL' + (i + 1));
  const items = catalog(...ids).contents.gridRenderer.items;
  items[1].gridPlaylistRenderer.title = items[0].gridPlaylistRenderer.title;
  for (const item of items.slice(322)) item.gridPlaylistRenderer.title = {simpleText:'Other music'};
  const reads = [], warnings = [], progress = [];
  ui.warn = (...args) => warnings.push(args);
  ui.progress = facts => progress.push(facts);
  ui.post = async (_, {browseId}, options) => {
    if (options?.continuation === 'second') return {continuationContents:{
      gridContinuation:{items:items.slice(199), continuations:more('last')}
    }};
    if (options?.continuation === 'last') return {continuationContents:{gridContinuation:{}}};
    if (browseId === library) return {contents:{gridRenderer:{items:items.slice(0,200), continuations:more('second')}}};
    const id = browseId.slice(2);
    reads.push(id);
    return source(id);
  };
  assert.equal(await refreshCollection(ui,'all'),true);
  assert.deepEqual(reads,ids.slice(0,322));
  assert.deepEqual(progress.slice(0,2), [
    {'Playlists found':200,'Numbered playlists':200}, {'Playlists found':424,'Numbered playlists':322}
  ]);
  assert.equal(progress.at(-1)['Playlists saved'],322);
  assert.equal(warnings.length,1);
  assert.deepEqual(warnings[0][1],{'Playlists found':424,'Numbered playlists':322,'Other saved playlists kept':0});
  assert.match(warnings[0][2].message,/library page could not be read/);
  const status = await ui.db('collection.status');
  assert.equal(status.ready,true);
  assert.equal(status.entries,322);
  assert.equal(status.playlists.length,322);
  assert.equal(status.playlists[0].title,status.playlists[1].title);
  // The number of playlists seen on one account must never end discovery early.
  const extra = catalog('PL425').contents.gridRenderer;
  ui.post = async (_, body, options) => options?.continuation ?
    {continuationContents:{gridContinuation:extra}} : {contents:{gridRenderer:{items, continuations:more('next')}}};
  await refreshCollection(ui,'list');
  const complete = await ui.db('collection.status');
  assert.equal(complete.playlists.length,323);
  assert.equal(complete.incompleteList,null);
  assert.equal(warnings.length,1);
});

test('Partial names preserve unseen playlists until a complete list and an explicit removal confirmation', async t => {
  const ui = await nativeFixture(t);
  ui.post = async (_, {browseId}) => browseId === library ? catalog('PL1','PL2') : source(browseId.slice(2));
  await refreshCollection(ui,'all');
  const first = catalog('PL1','PL3');
  const grid = first.contents.gridRenderer;
  grid.targetId = 'library';
  grid.items.push({continuationItemRenderer:{continuationEndpoint:{continuationCommand:{token:'next'}}}});
  const next = {targetId:'library'};
  const warnings = [];
  let confirmations = 0;
  ui.confirm = async () => { confirmations++; return true; };
  ui.warn = (...args) => warnings.push(args);
  ui.post = async (_, {browseId, continuation}) => {
    if (browseId === library) return first;
    assert.equal(continuation,'next');
    return {onResponseReceivedActions:[{appendContinuationItemsAction:next}]};
  };
  await refreshCollection(ui,'list');
  const partial = await ui.db('collection.status');
  assert.equal(confirmations,0);
  assert.equal(warnings[0][1]['Other saved playlists kept'],1);
  assert.equal(partial.entries,2);
  assert.deepEqual(partial.playlists.map(p=>[p.id,p.complete]),[['PL1',1],['PL2',1],['PL3',0]]);
  next.continuationItems = [];
  await refreshCollection(ui,'list');
  const complete = await ui.db('collection.status');
  assert.equal(confirmations,1);
  assert.equal(warnings.length,1);
  assert.equal(complete.entries,1);
  assert.equal(complete.incompleteList,null);
  assert.deepEqual(complete.playlists.map(p=>p.id),['PL1','PL3']);
});

test('A damaged continuation and a failed playlist read survive a restart without pruning or rediscovery', async t => {
  const ui = await nativeFixture(t);
  ui.post = async (_, {browseId}) => browseId === library ? catalog('PL3') : source('PL3');
  await refreshCollection(ui,'all');
  const before = await ui.db('collection.status');
  const page = catalog('PL1','PL2');
  page.contents.gridRenderer.continuations = [{}];
  const warnings = [];
  ui.warn = (...args) => warnings.push(args);
  const failure = Error('Please try again.');
  ui.discoveryDetails = error => error.message;
  ui.post = async (_, {browseId}) => {
    if (browseId === library) return page;
    if (browseId === 'VLPL2') throw failure;
    return source('PL1');
  };
  await assert.rejects(refreshCollection(ui,'all'),/Saved 1 of 2/);
  assert.equal(warnings.length,2);
  assert.equal(warnings[1][2],failure);
  await ui.restart();
  const calls = [];
  ui.post = async (_, {browseId}) => { calls.push(browseId); return source('PL2'); };
  await refreshCollection(ui,'resume');
  assert.deepEqual(calls,['VLPL2']);
  assert.equal(warnings.length,3);
  assert.deepEqual(warnings[2][1],warnings[0][1]);
  assert.equal(warnings[2][3], 'An unsupported continuation was returned.');
  const status = await ui.db('collection.status');
  assert.equal(status.entries,3);
  assert.equal(status.ready,true);
  assert.equal(status.lastRefresh,before.lastRefresh);
  assert.deepEqual(status.playlists.find(p=>p.id === 'PL3'),before.playlists[0]);
});

test('An unreadable first page, no matches or a lost session cannot start or prune a refresh', async t => {
  const ui = await nativeFixture(t);
  ui.post = async (_, {browseId}) => browseId === library ? catalog('PL1') : source('PL1');
  await refreshCollection(ui,'all');
  const before = await ui.db('collection.status');
  ui.confirm = async () => assert.fail('No deletion should be offered.');
  ui.warn = () => assert.fail('There is no safe partial list.');
  let first = firstPage('PL2'), next;
  ui.post = async (_, {browseId}, options) => {
    assert.equal(browseId,library);
    if (!options?.continuation) return first;
    if (next instanceof Error) throw next;
    return next;
  };
  for (const flags of [{canceled:true},{fatal:true},{httpStatus:401},{httpStatus:403},{httpStatus:429}]) {
    next = Object.assign(Error('Stop.'),flags);
    await assert.rejects(refreshCollection(ui,'all'),e=>e===next);
  }
  next = {continuationContents:{gridContinuation:catalog('PL1','PL2').contents.gridRenderer}};
  await assert.rejects(refreshCollection(ui,'list'),/title changed/);
  first = firstPage('PL2');
  first.contents.gridRenderer.items[0].gridPlaylistRenderer.title = {simpleText:'Other music'};
  next = {};
  await assert.rejects(refreshCollection(ui,'all'),/next library page/);
  for (first of [catalog(), {contents:{gridRenderer:{}}}, {}])
    await assert.rejects(refreshCollection(ui,'list'),/No numbered playlists|library/);
  const navigator = Object.getOwnPropertyDescriptor(globalThis,'navigator');
  t.after(() => {
    if (navigator) Object.defineProperty(globalThis,'navigator',navigator);
    else delete globalThis.navigator;
  });
  Object.defineProperty(globalThis,'navigator',{configurable:true,value:{onLine:false}});
  first = firstPage('PL2');
  next = Error('Offline.');
  await assert.rejects(refreshCollection(ui,'all'),e=>e===next);
  assert.deepEqual(await ui.db('collection.status'),before);
});

test('Stopping during the final playlist read leaves unobserved saved playlists intact', async t => {
  const ui = await nativeFixture(t);
  ui.post = async (_, {browseId}) => browseId === library ? catalog('PL1','PL2') : source(browseId.slice(2));
  await refreshCollection(ui,'all');
  let stopped = false;
  ui.confirm = async () => true;
  ui.post = async (_, {browseId}) => {
    if (browseId === library) return catalog('PL1');
    stopped = true;
    return source('PL1');
  };
  ui.checkpoint = () => { if (stopped) throw Object.assign(Error('Stopped.'),{canceled:true}); };
  await assert.rejects(refreshCollection(ui,'all'),e=>e.canceled);
  const status = await ui.db('refresh.cancel');
  assert.deepEqual(status.playlists.map(p=>p.id),['PL1','PL2']);
  assert.equal(status.entries,2);
});

test('Album warnings include progress for interrupted reads and unidentified artists', async t => {
  const ui = await nativeFixture(t);
  ui.post = async (_, {browseId}) => browseId === library ? catalog('PL1') : source('PL1');
  await refreshCollection(ui,'all');
  const warnings = [], progress = [];
  ui.warn = (...args) => warnings.push(args);
  ui.progress = facts => progress.push(facts);
  const failure = Error('Please try again.');
  ui.post = async () => { throw failure; };
  await assert.rejects(resolveAlbums(ui),e=>e===failure);
  assert.equal(warnings[0][2],failure);
  assert.equal(warnings[0][1]['Albums remaining'],1);
  const unavailable = Object.assign(Error('Missing.'),{httpStatus:404});
  ui.post = async () => { throw unavailable; };
  await resolveAlbums(ui);
  assert.equal(warnings.length,2);
  assert.equal(warnings[1][2],unavailable);
  assert.equal(progress.at(-1)['Albums without an identifiable artist'],1);
  assert.equal(progress.at(-1)['Albums processed'],1);
});

test('After a partial refresh and restart, only the missing playlist is read', async t => {
  const ui = await nativeFixture(t);
  const calls = [];
  ui.post = async (endpoint,{browseId}) => {
    assert.equal(endpoint,'browse');
    calls.push(browseId);
    if (browseId === library) return catalog('PL1','PL2','PL3');
    if (browseId === 'VLPL2') throw Error('Try later.');
    return source(browseId.slice(2));
  };
  await assert.rejects(refreshCollection(ui,'all'),/Saved 2 of 3/);
  assert.deepEqual(calls, [library,'VLPL1','VLPL2','VLPL3']);
  await ui.restart();
  ui.post = async (_, {browseId}) => {
    calls.push(browseId);
    return source('PL2','DISLIKE');
  };
  await refreshCollection(ui,'resume');
  assert.deepEqual(calls.slice(4),['VLPL2']);
  const status = await ui.db('collection.status');
  assert.equal(status.entries,3);
  assert.equal(status.songs,1);
  assert.equal(status.eligible,0);
  assert.equal(status.unresolved,1);
  const result = await ui.db('collection.search',{query:'early bird',playlist:'PL2'});
  assert.equal(result.rows[0].duration,'3:02');
  assert.equal(result.rows[0].album,'Sundial');
  assert.equal(result.rows[0].rating,'dislike');
  ui.post = async (_, {browseId}) => {
    calls.push(browseId);
    return {header:{musicResponsiveHeaderRenderer:{straplineTextOne:{runs:[linked('Early bird',artist)]}}}};
  };
  await resolveAlbums(ui);
  assert.deepEqual(calls.slice(5), ['MPRE0001']);
  assert.equal((await ui.db('collection.status')).unresolved,0);
});

test('Reading names, selecting playlists and declining a removal never cause a full read', async t => {
  const ui = await nativeFixture(t);
  const calls = [];
  let list = catalog('PL1','PL2');
  ui.post = async (_, {browseId}) => {
    calls.push(browseId);
    return browseId === library ? list : source(browseId.slice(2));
  };
  await refreshCollection(ui,'list');
  assert.deepEqual(calls,[library]);
  assert.equal((await ui.db('collection.status')).ready,false);
  await refreshCollection(ui,'selected',['PL2']);
  assert.deepEqual(calls,[library,'VLPL2']);
  list = catalog('PL1');
  ui.confirm = async () => false;
  await refreshCollection(ui,'list');
  assert.equal((await ui.db('collection.status')).entries,1);
  list = {contents:{gridRenderer:{items:[{unexpectedCard:{}}]}}};
  await assert.rejects(refreshCollection(ui,'list'),/unrecognized/);
  assert.equal((await ui.db('collection.status')).playlists.length,2);
  assert.deepEqual(calls,[library,'VLPL2',library,library]);
  assert.equal(playlistId('https://music.youtube.com/playlist?list=PL2'),'PL2');
  assert.throws(()=>playlistId('https://example.org/playlist?list=PL2'));
});

test('Only this dashboard and the same Music account can request an allowed write', async () => {
  const file = await readFile(new URL('../extension/music.js',import.meta.url),'utf8');
  let session = 'one', listener, requests = 0;
  const config = {INNERTUBE_CONTEXT:{client:{clientName:'WEB_REMIX',clientVersion:'1'}}};
  const getURL = name => 'moz-extension://test/' + name;
  const runtime = {id:'test',getURL,onMessage:{addListener:fn=>{listener=fn;}}};
  const page = {ytcfg:{get:key=>key==='DATASYNC_ID' ? session : config[key]}};
  const location = new URL('https://music.youtube.com/');
  const sandbox = {location,window:{wrappedJSObject:page}, browser:{runtime}, crypto:webcrypto,
    TextEncoder, AbortController, setTimeout, clearTimeout, URL, document:{cookie:'SAPISID=mock'},
    content:{async fetch(url,options){
      requests++;
      assert.equal(new URL(url).origin,location.origin);
      assert.equal(options.credentials,'same-origin');
      return {ok:true,json:async()=>({status:'STATUS_SUCCEEDED'})};
    }}};
  runInNewContext(file,sandbox);
  const sender = {id:'test',url:getURL('app.html?music=1')};
  assert.equal(listener({type:'connect'},{...sender,url:location.href}),undefined);
  const {account} = (await listener({type:'connect'},sender)).result;
  const send = (endpoint,body) => listener({type:'music',account,write:true,endpoint,body},sender);
  const id = 'a1234567890';
  assert.equal((await send('playlist/delete',{playlistId:'PL1'})).unsent,true);
  assert.equal((await send('playlist/create',{title:'x',privacyStatus:'PUBLIC'})).unsent,true);
  assert.equal((await send('browse/edit_playlist',{playlistId:'PL1',
    actions:[{action:'ACTION_REMOVE_VIDEO',removedVideoId:id}]})).unsent,true);
  assert.equal((await send('like/like',{target:{videoId:id}})).ok,true);
  session='another';
  assert.equal((await send('like/like',{target:{videoId:id}})).unsent,true);
  assert.equal(requests,1);
});
