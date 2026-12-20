import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {webcrypto} from 'node:crypto';
import {runInNewContext} from 'node:vm';
import {refreshCollection, resolveAlbums, playlistId} from '../extension/collection.js';
import {nativeFixture} from './native-fixture.mjs';

const library = 'FEmusic_liked_playlists';
const artist = 'UC' + 'A'.repeat(22);
const linked = (text,browseId) => ({text,navigationEndpoint:{browseEndpoint:{browseId}}});
const catalog = (...ids) => ({contents:{gridRenderer:{items:ids.map((id,i)=>({
  gridPlaylistRenderer:{playlistId:id,title:{simpleText:"Alfredo's __" + 'I'.repeat(i + 1) + '__'}}
}))}}});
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
