import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {webcrypto} from 'node:crypto';
import {runInNewContext} from 'node:vm';
import {mountCollection, refreshCollection, refreshPlaylist, resolveAlbums, playlistId} from '../extension/collection.js';
import {createReport} from '../extension/diagnostics.js';
import {makeCollectionImporterCore} from '../extension/cores.js';
import {nativeFixture} from './native-fixture.mjs';

const library = 'FEmusic_liked_playlists';
const artist = 'UC' + 'A'.repeat(22);
const linked = (text,browseId) => ({text,navigationEndpoint:{browseEndpoint:{browseId}}});
const {roman} = makeCollectionImporterCore({});
function clock(ui) {
  const waits = [];
  let time = 1700000000000;
  ui.now = () => time;
  ui.delay = async milliseconds => {
    assert.ok(waits.length < 200, 'The same failed requests should not keep the job alive.');
    waits.push(milliseconds);
    time += milliseconds;
  };
  return {waits, advance(milliseconds) {time += milliseconds;}};
}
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
  const {waits} = clock(ui);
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
  assert.equal(await refreshCollection(ui,'all'),false);
  assert.equal(warnings.length,4);
  assert.equal(waits.length,2);
  assert.equal(warnings[1][2],failure);
  await ui.restart();
  const calls = [];
  ui.post = async (_, {browseId}) => { calls.push(browseId); return source('PL2'); };
  await refreshCollection(ui,'resume');
  assert.deepEqual(calls,['VLPL2']);
  assert.deepEqual(warnings[4][1],warnings[0][1]);
  assert.equal(warnings[4][3], 'An unsupported continuation was returned.');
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
  for (const flags of [{canceled:true},{fatal:true},{httpStatus:401},{httpStatus:403,fatal:true},{httpStatus:429}]) {
    next = Object.assign(Error('Stop.'),flags);
    await assert.rejects(refreshCollection(ui,'all'),e=>e===next);
  }
  next = {continuationContents:{gridContinuation:catalog('PL1','PL2').contents.gridRenderer}};
  await assert.rejects(refreshCollection(ui,'list'),/title changed/);
  first = catalog('PL1');
  first.contents.gridRenderer.items[0].gridPlaylistRenderer.navigationEndpoint = {browseEndpoint:{browseId:'VLPL2'}};
  await assert.rejects(refreshCollection(ui,'list'),/conflicting IDs/);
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
  clock(ui);
  ui.post = async (_, {browseId}) => browseId === library ? catalog('PL1') : source('PL1');
  await refreshCollection(ui,'all');
  const warnings = [], progress = [];
  ui.warn = (...args) => warnings.push(args);
  ui.progress = facts => progress.push(facts);
  const failure = Error('Please try again.');
  ui.post = async () => { throw failure; };
  await resolveAlbums(ui);
  assert.equal(warnings.length,3);
  assert.equal(warnings[0][2],failure);
  assert.equal(warnings[0][1]['Albums remaining'],1);
  const unavailable = Object.assign(Error('Missing.'),{httpStatus:404});
  ui.post = async () => { throw unavailable; };
  await resolveAlbums(ui);
  assert.equal(warnings.at(-1)[2],unavailable);
  assert.equal(progress.at(-1)['Unavailable albums'],1);
  assert.equal(progress.at(-1)['Albums processed'],1);
});

test('After a partial refresh and restart, only the missing playlist is read', async t => {
  const ui = await nativeFixture(t);
  clock(ui);
  const calls = [];
  ui.post = async (endpoint,{browseId}) => {
    assert.equal(endpoint,'browse');
    calls.push(browseId);
    if (browseId === library) return catalog('PL1','PL2','PL3');
    if (browseId === 'VLPL2') throw Error('Try later.');
    return source(browseId.slice(2));
  };
  assert.equal(await refreshCollection(ui,'all'),false);
  assert.deepEqual(calls, [library,'VLPL1','VLPL2','VLPL3','VLPL2','VLPL2']);
  calls.length = 0;
  await ui.restart();
  ui.post = async (_, {browseId}) => {
    calls.push(browseId);
    return source('PL2','DISLIKE');
  };
  await refreshCollection(ui,'resume');
  assert.deepEqual(calls,['VLPL2']);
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
  assert.deepEqual(calls.slice(1), ['MPRE0001']);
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


function mountPanel(ui, unlocked = true) {
  const buttons = new Map(), checkboxes = [], controls = new Map();
  let render;
  const element = (tag,attrs,...children) => {
    const node = {value:'',dataset:{}, isConnected:true, ...attrs,children,
      append(...added) {this.children.push(...added);},
      replaceChildren(...added) {this.children = added;}};
    if (tag === 'button') buttons.set(children[0],node);
    if (tag === 'input' && attrs.type === 'checkbox') checkboxes.push(node);
    if (attrs?.['aria-label']) controls.set(attrs['aria-label'],node);
    return node;
  };
  Object.assign(ui,{
    el:element, section:()=>element('section'), active:()=>'collection', onRefresh:fn=>{render = fn;},
    checkAccount:async () => {}, confirm:() => true,
    run:async (_,action)=>{await action(); await draw();}
  });
  async function draw() {buttons.clear(); await render();}
  const lock = mountCollection(ui);
  const [permission, credits] = checkboxes;
  function allow(value) {
    permission.checked = value;
    permission.onchange();
  }
  if (unlocked) allow(true);
  return {draw, buttons, controls, credits, permission, checkboxes, allow, lock};
}

function numberedPlaylist(index) {
  const page = source('PL' + index);
  const shelf = page.contents.musicPlaylistShelfRenderer;
  const row = shelf.contents[0].musicResponsiveListItemRenderer;
  // Playlist 2 introduces an album on retry. Playlist 17 refers to a credit
  // already saved with playlist 30. The final playlist adds one after restart.
  const album = 'MPRE' + String(index === 17 ? 30 : index).padStart(4,'0');
  row.flexColumns[2].musicResponsiveListItemFlexColumnRenderer.text.runs[0] = linked('Sundial',album);
  shelf.contents = Array.from({length:index === 35 ? 3300 : 1}, (_,position)=>({
    musicResponsiveListItemRenderer:{...row,playlistItemData:{
      videoId:'v' + String(index * 10000 + position).padStart(10,'0'),
      playlistSetVideoId:'entry-' + index + '-' + position
    }}
  }));
  return page;
}

for (const includeAlbums of [true,false]) {
  test('The dashboard saves 321 of 322 playlists, then resumes only the last one with album credits ' +
    (includeAlbums ? 'on' : 'off'), async t => {
    const ui = await nativeFixture(t,{initialize:false});
    const {advance} = clock(ui);
    ui.random = () => 0.5;
    ui.confirm = async () => true;
    // A previous full read left a playlist that is now missing. The place
    // where it disappears from the saved list is part of this test.
    ui.post = async (_, {browseId}) => browseId === library ? catalog('PLold') : source('PLold');
    await refreshCollection(ui,'all');
    const before = await ui.db('collection.status');
    const ids = Array.from({length:424},(_,i)=>'PL' + (i+1));
    const {items} = catalog(...ids).contents.gridRenderer;
    items[1].gridPlaylistRenderer.title = items[0].gridPlaylistRenderer.title;
    for (const item of items.slice(322)) item.gridPlaylistRenderer.title = {simpleText:'Other music'};
    const requests = [], albumAttempts = new Map(), messages = [], warnings = [];
    let firstBatch, restarted = false;
    const log = createReport('Collection','Refresh entire collection',{app:'5.4.0'});
    ui.progress = facts => log.progress(facts);
    ui.report = text => messages.push({text,warning:warnings.at(-1)});
    ui.warn = (message,facts,error,details,display) => {
      log.warn(message,facts,error,details);
      warnings.push(display || message);
    };
    ui.post = async (_, {browseId}, options) => {
      requests.push(options?.continuation || browseId);
      if (options?.continuation === 'more') return {continuationContents:{gridContinuation:{items:items.slice(200)}}};
      if (browseId === library) return {contents:{gridRenderer:{items:items.slice(0,200),continuations:more('more')}}};
      if (browseId.startsWith('VLPL')) {
        const index = Number(browseId.slice(4));
        if (!restarted && (index === 34 || ([2,17].includes(index) && requests.indexOf(browseId) === requests.length-1)))
          throw new Error('Temporary service issue with private details.');
        return numberedPlaylist(index);
      }
      const attempt = (albumAttempts.get(browseId) || 0) + 1;
      albumAttempts.set(browseId,attempt);
      advance(50);
      if (albumAttempts.size === 1 && attempt === 1) firstBatch = await ui.db('collection.status');
      if (albumAttempts.size <= 24 && attempt === 1) throw new Error('Try later.');
      return {header:{musicResponsiveHeaderRenderer:{straplineTextOne:{runs:[linked('Early bird',artist)]}}}};
    };
    const panel = mountPanel(ui);
    await panel.draw();
    assert.equal(panel.credits.checked,true);
    panel.credits.checked = includeAlbums;
    await panel.buttons.get('Refresh entire collection').onclick();
    const status = await ui.db('collection.status');
    assert.deepEqual(requests.slice(0,324), [library,'more',...ids.slice(0,322).map(id=>'VL'+id)]);
    assert.match(warnings[0],/playlist 2 of 322 .*Alfredo's __I__ .*ID PL2/);
    const progress = messages.find(entry=>entry.text.includes('3,300 entries read'));
    assert.match(progress.text,/Reading playlist 35 of 322/);
    assert.match(progress.warning,/playlist 34 of 322/);
    assert.match(progress.warning,/automatically/);
    assert.doesNotMatch(progress.warning,/Resume refresh/);
    assert.equal(status.refresh.includeAlbums,includeAlbums);
    assert.equal(status.refresh.recovered,2);
    assert.equal(status.refresh.attempts,326);
    assert.deepEqual(status.refresh.remaining.map(p=>[p.id,p.attempts,p.position]),[['PL34',3,34]]);
    assert.equal(status.playlists.filter(p=>p.complete && p.id !== 'PLold').length,321);
    assert.equal(status.lastRefresh,before.lastRefresh);
    assert.ok(status.playlists.some(p=>p.id === 'PLold'));
    assert.equal(status.usable,true);
    assert.equal(status.canAdd,false);
    assert.match(messages.at(-1).text,/321 of 322 playlists saved.*includes 2 saved on retry.*1 playlist still needs.*Resume refresh/);
    assert.equal(panel.buttons.has('Resume refresh'),true);
    if (includeAlbums) {
      assert.equal(firstBatch.refresh.remaining.length,3);
      assert.equal(firstBatch.playlists.filter(p=>p.id !== 'PLold' && p.complete).length,319);
      assert.ok(firstBatch.playlists.find(p=>p.id === 'PL322').complete);
      assert.equal(albumAttempts.size,320);
      assert.equal([...albumAttempts.values()].filter(n=>n===2).length,24);
      assert.equal([...albumAttempts.values()][24],1);
      assert.ok(requests.indexOf('MPRE0030') < requests.lastIndexOf('VLPL17'));
      assert.equal(albumAttempts.get('MPRE0030'),1);
      assert.equal(albumAttempts.get('MPRE0002'),1);
      assert.equal(status.albumWork.saved,320);
      assert.equal(status.albumWork.recovered,24);
      assert.equal(status.unresolved,0);
    } else {
      assert.equal(albumAttempts.size,0);
      assert.ok(panel.buttons.has('Read missing album credits'));
    }
    const report = log.render('Finished with warnings');
    assert.match(report,/Playlists saved: 321/);
    assert.match(report,/Playlists recovered: 2/);
    assert.match(report,/Playlists unfinished: 1/);
    assert.doesNotMatch(report,/Alfredo's|PL34|PLold|private details/);
    await ui.db('diagnostics.save',{text:report});
    await ui.restart();
    requests.length = 0;
    restarted = true;
    const reopened = mountPanel(ui);
    await reopened.draw();
    assert.equal(await ui.db('diagnostics.load'),report);
    assert.deepEqual(requests,[]);
    reopened.credits.checked = !includeAlbums;
    await reopened.buttons.get('Resume refresh').onclick();
    assert.deepEqual(requests,includeAlbums ? ['VLPL34','MPRE0034'] : ['VLPL34']);
    const complete = await ui.db('collection.status');
    assert.equal(complete.refresh,null);
    assert.equal(complete.playlists.length,322);
    assert.equal(complete.songs,3621);
    assert.ok(complete.lastRefresh > before.lastRefresh);
    assert.ok(!complete.playlists.some(p=>p.id === 'PLold'));
    if (!includeAlbums) {
      assert.equal(albumAttempts.size,0);
      await reopened.buttons.get('Read missing album credits').onclick();
      assert.equal(requests.filter(id=>!id.startsWith('MPRE')).length,1);
    }
    assert.equal(albumAttempts.size,321);
    assert.equal((await ui.db('collection.status')).unresolved,0);
  });
}

test('A damaged shelf, repeated page or mismatched response cannot erase a complete playlist', async t => {
  const ui = await nativeFixture(t);
  clock(ui);
  ui.post = async (_, {browseId}) => browseId === library ? catalog('PL1') : source('PL1');
  await refreshCollection(ui,'all');
  const before = await ui.db('collection.status');
  const missing = source('PL1');
  delete missing.contents.musicPlaylistShelfRenderer.contents;
  const wrongHeader = source('PL1');
  wrongHeader.header.musicEditablePlaylistDetailHeaderRenderer.playlistId = 'PLdifferent';
  const wrongShelf = source('PL1');
  Object.assign(wrongShelf.contents.musicPlaylistShelfRenderer,{playlistId:'PLdifferent',targetId:'PL1'});
  const errorPage = source('PL1');
  errorPage.contents.musicPlaylistShelfRenderer.contents = [{messageRenderer:{text:{simpleText:'Try again.'}}}];
  const repeated = source('PL1');
  repeated.contents.musicPlaylistShelfRenderer.continuations = more('repeat');
  const repeatedNext = {continuationContents:{musicPlaylistShelfContinuation:{contents:[],continuations:more('repeat')}}};
  const wrongNext = {continuationContents:{musicPlaylistShelfContinuation:{playlistId:'PLdifferent',contents:[]}}};
  const repeatedEntry = source('PL1');
  repeatedEntry.contents.musicPlaylistShelfRenderer.contents.push(...source('PL1').contents.musicPlaylistShelfRenderer.contents);
  const alert = source('PL1');
  alert.alerts = [{alertWithButtonRenderer:{type:'ERROR'}}];
  alert.contents.musicPlaylistShelfRenderer.contents = [];
  const damagedRow = source('PL1');
  damagedRow.contents.musicPlaylistShelfRenderer.contents.push({musicResponsiveListItemRenderer:{}});
  const mixed = source('PL1');
  mixed.contents.musicPlaylistShelfRenderer.contents.push({messageRenderer:{text:{simpleText:'Try again.'}}});
  const anotherPlaylist = source('PL1');
  delete anotherPlaylist.contents.musicPlaylistShelfRenderer.playlistId;
  anotherPlaylist.contents.musicPlaylistShelfRenderer.targetId = 'VLPLanother';
  repeated.contents.musicPlaylistShelfRenderer.targetId = 'tracks';
  const wrongTarget = {continuationContents:{musicPlaylistShelfContinuation:{targetId:'unrelated',contents:[]}}};
  for (const [first,next] of [[missing],[wrongHeader],[wrongShelf],[errorPage],[repeated,repeatedNext],
    [{...source('PL1'),status:'STATUS_ERROR'}],[repeated,{...repeatedNext,status:'STATUS_FAILED'}],
    [repeated,wrongNext],[repeatedEntry],[alert],[damagedRow],[mixed],[anotherPlaylist],[repeated,wrongTarget]]) {
    ui.post = async (_,body,options) => options?.continuation ? next : first;
    await refreshCollection(ui,'selected',['PL1']);
    const result = await ui.db('collection.status');
    assert.equal(result.entries,1);
    assert.deepEqual(result.playlists,before.playlists);
    assert.equal(result.refresh.remaining.length,1);
    await ui.db('refresh.cancel',{job:result.refresh.job});
  }
  missing.contents.musicPlaylistShelfRenderer.contents = [];
  ui.post = async () => missing;
  await refreshCollection(ui,'selected',['PL1']);
  assert.equal((await ui.db('collection.status')).entries,0);
});

test('a damaged final library page cannot authorize removing unseen playlists', async t => {
  const ui = await nativeFixture(t);
  ui.post = async (_, {browseId}) => browseId === library ? catalog('PL1','PL2') : source(browseId.slice(2));
  await refreshCollection(ui, 'all');
  const first = firstPage('PL1');
  first.contents.gridRenderer.targetId = 'library';
  const prompts = [];
  ui.confirm = message => { prompts.push(message); return true; };
  for (const reason of ['alert','message','different target']) {
    const section = {items:[]};
    const next = {continuationContents:{gridContinuation:section}};
    if (reason === 'alert') next.alerts = [{alertRenderer:{type:'ERROR'}}];
    if (reason === 'message') section.items.push({messageRenderer:{text:{simpleText:'Try again.'}}});
    if (reason === 'different target') section.targetId = 'other';
    ui.post = async (_, body, options) => options?.continuation ? next : first;
    await refreshCollection(ui, 'list');
    await ui.restart();
    const status = await ui.db('collection.status');
    assert.deepEqual(prompts, []);
    assert.equal(status.incompleteList.retained, 1);
    assert.deepEqual(status.playlists.map(row => row.id), ['PL1','PL2']);
  }
});

test('A repeated library page and scattered failures leave only the unread playlists for a separate read', async t => {
  const ui = await nativeFixture(t);
  clock(ui);
  ui.post = async (_, {browseId}) => browseId === library ? catalog('PLold') : source('PLold');
  await refreshCollection(ui,'all');
  const before = await ui.db('collection.status');
  const ids = Array.from({length:22},(_,index)=>'PL' + (index + 1));
  const failures = ['PL3','PL4','PL5','PL7','PL9','PL13','PL16','PL19','PL21'];
  const requests = [];

  ui.post = async (_, {browseId}, options) => {
    requests.push(options?.continuation || browseId);
    if (options?.continuation) return {continuationContents:{gridContinuation:{items:[],continuations:more('next')}}};
    if (browseId === library) return firstPage(...ids);
    if (failures.includes(browseId.slice(2))) throw new Error('Try later.');
    return source(browseId.slice(2));
  };
  await refreshCollection(ui,'all');
  const partial = await ui.db('collection.status');
  assert.deepEqual(requests.slice(0,24),[library,'next',...ids.map(id=>'VL'+id)]);
  assert.equal(requests.length,24 + failures.length*2);
  assert.equal(partial.refresh.mode,'partial');
  assert.deepEqual(partial.refresh.remaining.map(p=>p.id),failures);
  assert.deepEqual(partial.incompleteList,{scanned:22,matched:22,retained:1});
  const panel = mountPanel(ui);
  await panel.draw();
  ui.confirm = text => {assert.match(text,/End this refresh/); return true;};
  await panel.buttons.get('End refresh').onclick();
  ui.confirm = text => {assert.match(text,/unread playlists/); return true;};
  const recovery = [];
  ui.post = async (_, {browseId}) => {recovery.push(browseId); return source(browseId.slice(2));};
  await panel.buttons.get('Read all unread playlists').onclick();
  assert.deepEqual(recovery,failures.map(id=>'VL'+id));
  const after = await ui.db('collection.status');
  assert.equal(after.entries,23);
  assert.equal(after.lastRefresh,before.lastRefresh);
  assert.deepEqual(after.playlists.find(p=>p.id === 'PLold'),before.playlists[0]);
  assert.deepEqual(after.incompleteList,partial.incompleteList);
  assert.equal(after.refresh,null);
});

test('If every playlist refuses access, requested credits can still use the last complete copies', async t => {
  const ui = await nativeFixture(t);
  const {waits} = clock(ui);
  ui.post = async (_, {browseId}) => browseId === library ? catalog('PL1','PL2') : source(browseId.slice(2));
  await refreshCollection(ui,'all');
  const before = await ui.db('collection.status');
  const requests = [];
  ui.post = async (_, {browseId}) => {
    requests.push(browseId);
    if (browseId === library) return catalog('PL1','PL2');
    if (browseId.startsWith('VL')) throw Object.assign(Error('No access.'),{httpStatus:403});
    return {header:{musicResponsiveHeaderRenderer:{straplineTextOne:{runs:[linked('Early bird',artist)]}}}};
  };
  await refreshCollection(ui,'all',[],true);
  const after = await ui.db('collection.status');
  assert.deepEqual(requests,[library,'VLPL1','VLPL2','MPRE0001']);
  assert.deepEqual(waits,[]);
  assert.deepEqual(after.playlists,before.playlists);
  assert.equal(after.refresh.remaining.length,2);
  assert.equal(after.unresolved,0);
  assert.equal(after.lastRefresh,before.lastRefresh);
});

test('A refresh from 3.0.1 asks for the missing album choice before making any request', async t => {
  const ui = await nativeFixture(t);
  for (const includeAlbums of [true,false]) {
    await ui.db('refresh.begin',{mode:'all',playlists:[{id:'PL1',title:"Alfredo's __I__"}],includeAlbums});
    const database = ui.db, requests = [], choices = [];
    // Supply the status shape returned by the migration. The helper has
    // separate upgrade tests using an actual 3.0.1 database.
    ui.db = async (op, data) => {
      if (op === 'refresh.resume') choices.push(data.includeAlbums);
      const state = await database(op,data);
      if (op === 'collection.status' && state.refresh) state.refresh.includeAlbums = null;
      return state;
    };
    ui.post = async (_, {browseId}) => {
      requests.push(browseId);
      if (browseId === 'VLPL1') return source('PL1');
      return {header:{musicResponsiveHeaderRenderer:{straplineTextOne:{runs:[linked('Early bird',artist)]}}}};
    };
    const panel = mountPanel(ui);
    await panel.draw();
    const resume = panel.buttons.get('Resume refresh');
    assert.equal(resume.disabled,true);
    await assert.rejects(refreshCollection(ui,'resume'),/Choose whether/);
    assert.deepEqual(choices,[]);
    assert.deepEqual(requests,[]);
    const choice = panel.controls.get('Read album credits for List Artists?');
    choice.value = includeAlbums ? 'yes' : 'no';
    choice.onchange();
    assert.equal(resume.disabled,false);
    await resume.onclick();
    assert.deepEqual(choices,[includeAlbums]);
    assert.deepEqual(requests,includeAlbums ? ['VLPL1','MPRE0001'] : ['VLPL1']);
    ui.db = database;
  }
});

test('Persistent failures have a finite retry budget. A single recovery read leaves unrelated work intact', async t => {
  const ui = await nativeFixture(t,{initialize:false});
  const {waits} = clock(ui);
  const ids = ['PL1','PL2','PL3','PL4','PL5'];
  const requests = [];
  ui.post = async (_, {browseId}) => {
    requests.push(browseId);
    if (browseId === library) return catalog(...ids);
    if (browseId === 'VLPL4') throw Object.assign(Error('No access.'),{httpStatus:403});
    if (browseId === 'VLPL5') throw Object.assign(Error('Not found.'),{httpStatus:404});
    throw Object.assign(Error('Try later.'),{httpStatus:500});
  };
  ui.random = () => 0.5;
  await refreshCollection(ui,'all');
  assert.deepEqual(requests,[library,...ids.map(id=>'VL'+id),...Array(2).fill(['VLPL1','VLPL2','VLPL3']).flat()]);
  assert.deepEqual(waits,[2200,11000]);
  const status = await ui.db('collection.status');
  assert.equal(status.lastRefresh,null);
  assert.deepEqual(status.refresh.remaining.map(p=>p.attempts),[3,3,3,1,1]);
  ui.post = async (_, {browseId}) => {requests.push(browseId); return source('PL2');};
  await refreshPlaylist(ui,'PL2');
  const checked = await ui.db('collection.status');
  assert.equal(checked.refresh.job,status.refresh.job);
  assert.deepEqual(checked.refresh.remaining.map(p=>p.id),['PL1','PL3','PL4','PL5']);
  assert.equal(checked.entries,1);
  assert.equal(requests.at(-1),'VLPL2');
  assert.equal(checked.usable,true);
  assert.equal(checked.canAdd,false);
});

test('A canceled wait preserves the pending playlist. Standalone credits need no playlist reads', async t => {
  const ui = await nativeFixture(t);
  clock(ui);
  ui.post = async (_, {browseId}) => {
    if (browseId === library) return catalog('PL1','PL2');
    if (browseId === 'VLPL1') return source('PL1');
    throw Error('Try later.');
  };
  ui.delay = async () => { throw Object.assign(Error('Stopped.'),{canceled:true}); };
  await assert.rejects(refreshCollection(ui,'all'),error=>error.canceled);
  await ui.restart();
  const status = await ui.db('collection.status');
  assert.ok(status.refresh.remaining[0].due > ui.now());
  const requests = [];
  ui.post = async (_, {browseId}) => {
    requests.push(browseId);
    return {header:{musicResponsiveHeaderRenderer:{straplineTextOne:{runs:[linked('Early bird',artist)]}}}};
  };
  await resolveAlbums(ui);
  assert.deepEqual(requests,['MPRE0001']);
  const after = await ui.db('collection.status');
  assert.deepEqual(after.refresh,status.refresh);
  assert.equal(after.unresolved,0);
});

test('Only this dashboard and the same Music account can request an allowed write or a batch of ratings', async () => {
  const file = await readFile(new URL('../extension/music.js',import.meta.url),'utf8');
  let session = 'one', listener;
  const requests = [];
  const config = {INNERTUBE_CONTEXT:{client:{clientName:'WEB_REMIX',clientVersion:'1'}}};
  const getURL = name => 'moz-extension://test/' + name;
  const runtime = {id:'test',getURL,onMessage:{addListener:fn=>{listener=fn;}}};
  const page = {ytcfg:{get:key=>key==='DATASYNC_ID' ? session : config[key]}};
  const location = new URL('https://music.youtube.com/');
  const sandbox = {location,window:{wrappedJSObject:page}, browser:{runtime}, crypto:webcrypto,
    TextEncoder, AbortController, setTimeout, clearTimeout, URL, document:{cookie:'SAPISID=mock'},
    content:{async fetch(url,options){
      requests.push({path:new URL(url).pathname, body:JSON.parse(options.body)});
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
  const ratings = (body, options={}) => listener({
    type:'music', account, endpoint:'music/get_queue', body, write:false, ...options
  },sender);
  const batch = {videoIds:[id]};
  const videoIds = Array.from({length:50}, (_,i) => String(i).padStart(11,'0'));
  for (const body of [null, {}, {...batch, playlistId:'PL1'}, {videoIds:[]}, {videoIds:[...videoIds,id]},
    {videoIds:['bad']}, {videoIds:Array(1)}, {videoIds:[id,id]}])
    assert.ok((await ratings(body)).unsent);
  for (const options of [{write:true}, {account:'another'}, {continuation:'next'}])
    assert.ok((await ratings(batch, options)).unsent);
  assert.ok((await ratings(batch)).ok);
  assert.ok((await ratings({videoIds})).ok);
  assert.deepEqual(requests.map(r => r.path), Array(2).fill('/youtubei/v1/music/get_queue'));
  assert.deepEqual(requests.map(r => r.body.videoIds), [[id],videoIds]);
  assert.ok(requests.every(r => r.body.context.client.clientName === 'WEB_REMIX'));
  assert.equal((await send('playlist/delete',{playlistId:'PL1'})).unsent,true);
  assert.equal((await send('playlist/create',{title:'x',privacyStatus:'PUBLIC'})).unsent,true);
  assert.equal((await send('browse/edit_playlist',{playlistId:'PL1',
    actions:[{action:'ACTION_REMOVE_VIDEO',removedVideoId:id}]})).unsent,true);
  assert.equal((await send('like/like',{target:{videoId:id}})).ok,true);
  session='another';
  assert.equal((await send('like/like',{target:{videoId:id}})).unsent,true);
  assert.ok((await ratings(batch)).unsent);
  assert.equal(requests.length,3);
});

test('the eight Collection operations require permission and one current, specific confirmation', async t => {
  const ui = await nativeFixture(t, {initialize:false});
  clock(ui);
  const panel = mountPanel(ui, false);
  const requests = [];
  ui.post = (_, {browseId}) => {
    requests.push(browseId);
    if (browseId === library) return catalog('PL1', 'PL2');
    if (browseId === 'MPRE0001')
      return {header:{musicResponsiveHeaderRenderer:{straplineTextOne:{runs:[linked('Early bird',artist)]}}}};
    return source(browseId.slice(2));
  };
  ui.refreshPlaylist = id => refreshPlaylist(ui, id);
  const changes = [];
  const db = ui.db;
  ui.db = async (op, data) => {
    if (!['collection.status','collection.search'].includes(op)) changes.push(op);
    return db(op, data);
  };
  let reloads = 0, accounts = 0;
  ui.checkAccount = () => {accounts++;};
  globalThis.location = {reload:() => {reloads++;}};
  t.after(() => { delete globalThis.location; });
  async function exercise(label, expected, target, request) {
    panel.allow(false);
    const button = panel.buttons.get(label);
    const status = await db('collection.status');
    const before = changes.length, start = requests.length, checked = accounts;
    let prompts = 0;
    ui.confirm = message => {
      prompts++;
      assert.match(message, expected);
      return prompts === 2;
    };
    assert.equal(button.disabled, true, label);
    await button.onclick();
    assert.equal(prompts, 0);
    panel.allow(true);
    assert.equal(button.disabled, false, label);
    await button.onclick();
    assert.equal(prompts, 1);
    assert.equal(changes.length, before);
    assert.equal(accounts, checked);
    assert.equal(requests.length, start);
    assert.equal(panel.buttons.get(label), button);
    assert.deepEqual(await db('collection.status'), status);
    await button.onclick();
    assert.equal(prompts, 2, label);
    assert.equal(accounts, checked + 1);
    assert.equal(changes.slice(before).filter(op => op === target).length, 1, label + ' ' + changes.slice(before));
    assert.deepEqual(requests.slice(start), request, label);
  }
  await panel.draw();
  assert.equal(panel.permission.checked, false);
  assert.equal(panel.credits.checked, true);
  panel.credits.checked = false;
  await exercise('Refresh entire collection', /all numbered playlists.*hours.*leave album credits/, 'refresh.begin',
    [library, 'VLPL1', 'VLPL2']);
  await exercise('Refresh playlist list only', /names and membership/, 'refresh.begin', [library]);
  const chosen = panel.checkboxes.at(-1);
  chosen.checked = true;
  chosen.onchange();
  await exercise('Refresh selected playlists', /1 saved playlist[\s\S]*Alfredo's __II__/, 'refresh.begin', ['VLPL2']);
  panel.controls.get('Playlist URL or ID').value = 'https://music.youtube.com/playlist?list=PL1';
  await exercise('Add an existing playlist by URL', /PL1.*save/, 'refresh.one', ['VLPL1']);
  await exercise('Read missing album credits', /save missing album credits.*List Artists/, 'albums.record', ['MPRE0001']);
  const list = (await db('collection.status')).playlists;
  const third = {id:'PL3',title:"Alfredo's __III__"};
  await db('refresh.begin', {mode:'list', playlists:[...list, third]});
  await panel.draw();
  await exercise('Read all unread playlists', /save 1 unread playlist/, 'refresh.begin', ['VLPL3']);
  await db('refresh.begin', {mode:'all', playlists:[...list, third], includeAlbums:false});
  await panel.draw();
  await exercise('Resume refresh', /0 of 3.*leave album credits/, 'refresh.resume', ['VLPL1','VLPL2','VLPL3']);
  panel.allow(false);
  await panel.buttons.get('Back up now').onclick();
  const [backup] = (await db('collection.status')).backups;
  panel.controls.get('Choose a backup').value = backup;
  await exercise('Restore backup', /Restore .*sqlite[\s\S]*MiB[\s\S]*safety copy.*cannot undo/, 'collection.restore', []);
  assert.equal(reloads, 1);
  assert.equal(panel.permission.checked, false);
  assert.equal(panel.buttons.get('Refresh entire collection').disabled, true);
  assert.equal(panel.buttons.get('Delete backup').disabled, undefined);
});

test('a different account, changed target or reconnect invalidates collection permission before the write', async t => {
  const ui = await nativeFixture(t, {initialize:false});
  const panel = mountPanel(ui);
  await panel.draw();
  const refresh = panel.buttons.get('Refresh entire collection');
  ui.checkAccount = () => {throw Error('Different account');};
  await assert.rejects(refresh.onclick(), /Different account/);
  ui.checkAccount = () => {panel.lock.reset();};
  await assert.rejects(refresh.onclick(), /selection changed/);
  assert.equal(refresh.disabled, true);
  panel.allow(true);
  ui.confirm = () => {panel.credits.checked = !panel.credits.checked; return true;};
  await assert.rejects(refresh.onclick(), /selection changed/);
  assert.equal((await ui.db('collection.status')).refresh, null);
});
