import {test} from 'node:test';
import assert from 'node:assert/strict';
import {checkedReport, createReport, describeReply} from '../extension/diagnostics.js';
import {counterNames, warningMessages} from '../extension/report-messages.js';
import {connectMusic, connectDatabase} from '../extension/connection.js';
import {scanArtists} from '../extension/imports.js';
import {nativeFixture} from './native-fixture.mjs';

test('Live reports identify unfinished requests without copying private labels or overwriting the last operation', () => {
  const log = createReport('Add Songs', 'Add missing songs', {});
  const done = log.database('imports.finish', true);
  const read = log.sending('search');
  log.database('imports.private-name', true);
  log.sending('private-name');
  const text = log.render('In progress');
  assert.match(text, /Waiting for: imports.finish for \d+ seconds/);
  assert.match(text, /Waiting for: search for \d+ seconds/);
  assert.equal(checkedReport(text), text);
  assert.doesNotMatch(checkedReport(text + 'Waiting for: private-name for 4 seconds\n'), /private-name/);
  done();
  read();
  const refresh = log.database('imports.status', true, true);
  assert.match(log.render('Stopping'), /Last local operation: imports.finish\nWaiting for: imports.status/);
  refresh();
  assert.doesNotMatch(log.render('Stopped'), /Waiting for:/);
});

const environment = {app:'5.3.2', firefox:'162.0.2', os:'freebsd'};
const secret = 'never-copy-this';
const reply = result => ({ok:true, metadata:{status:200}, result});
const makeLog = () => createReport('Collection', 'Refresh entire collection', environment);
const libraryWarning = 'MMRPGS could not read the next page of your library. This refresh uses the numbered playlists it found and keeps all other saved playlists.';
const albumWarning = 'YouTube Music did not identify an artist for an album.';

test('A canceled search and an unresponsive helper are separate events in a saved report', () => {
  const log = createReport('Add Songs', 'Add missing songs', environment);
  log.music('search', {query:secret}, {}, 0, 100, null, {canceled:true});
  const saved = log.render('Failed', {nativeOperation:'imports.stage', fatal:true});
  assert.match(saved, /Failed attempts: 0/);
  assert.match(saved, /search · attempt 1 · 100 ms · Canceled/);
  assert.match(saved, /Local request that failed: imports.stage/);
  assert.equal(checkedReport(saved), saved);
  assert.doesNotMatch(checkedReport(saved + 'Local request that failed: '+secret+'\n'), /never-copy-this/);
});

test('Missing lists, empty lists and unexpected list types produce different explanations', () => {
  const shape = items => describeReply({continuationContents:{gridContinuation:{items}}});
  assert.match(shape(undefined), /gridContinuation \(items missing/);
  assert.match(shape([]), /items array of 0/);
  assert.match(shape({}), /items object/);
  assert.match(shape(null), /items null/);
  const append = describeReply({onResponseReceivedActions:[{appendContinuationItemsAction:{
    targetId:secret, continuationItems:[secret, secret]
  }}]});
  assert.match(append, /continuationItems array of 2/);
  assert.doesNotMatch(append, /never-copy-this/);
  assert.match(describeReply({continuationContents:{[secret]:secret}}), /without a recognized list/);
});

test('The first warning keeps the actual failing page after a long refresh and a restart', () => {
  const log = makeLog();
  log.music('browse', {continuation:secret}, {}, 0, 7,
    reply({continuationContents:{gridContinuation:{continuations:[{token:secret}]}}}));
  const cause = Error('The library page could not be read completely.');
  cause.stack = 'Error ' + secret + '\n    at discover (moz-extension://' + secret + '/cores.js:43:2)';
  const snapshot = log.discoveryDetails(cause);
  log.warn(libraryWarning, {'Playlists found':424, 'Numbered playlists':322}, cause);
  for (let i=0; i<5000; i++) {
    log.music('browse', {browseId:'VL' + secret}, {}, 0, 3, reply({contents:{[secret]:secret}}));
    log.warn(albumWarning);
  }
  log.progress({'Playlists saved':322, 'Song name':secret, 'Private value':-1});
  log.database('refresh.finish');
  log.database(secret);
  const report = log.render('Finished with warnings');
  for (const phrase of ['Playlists found: 424','Numbered playlists: 322','Playlists saved: 322',
      'refresh.finish','cores.js:43:2','items missing',cause.message,'occurrences: 5000','attempts: 5001'])
    assert.ok(report.includes(phrase), phrase);
  assert.ok(report.length < 5000);
  assert.equal(checkedReport(report), report);
  assert.doesNotMatch(report, /never-copy-this|moz-extension|Song name|Private value|#3 ·/);
  const resumed = makeLog();
  resumed.warn(libraryWarning, {}, null, snapshot);
  assert.match(resumed.render('Finished with warnings'), /Original library read before resuming[\s\S]+items missing/);
});

test('Observation includes failed attempts and response codes but never sends a write twice', async t => {
  const original = globalThis.browser;
  t.after(() => { if (original) globalThis.browser = original; else delete globalThis.browser; });
  const calls = [];
  const login = 'd'.repeat(64);
  globalThis.browser = {tabs:{
    get:async () => ({url:'https://music.youtube.com/'}),
    executeScript:async () => {},
    sendMessage:async (_, message) => {
      if (message.type === 'connect') return reply({account:login});
      calls.push(message.endpoint);
      if (calls.length === 1) return {ok:false, error:secret, metadata:{status:200,invalidJson:true}};
      if (calls.length === 2) return reply({contents:{}, alerts:[secret]});
      return {ok:false, error:secret, httpStatus:503, metadata:{status:503}};
    }
  }};
  const log = makeLog();
  const ui = await connectMusic(1, async()=>{}, async()=>{}, log.music);
  const page = await ui.post('browse',{browseId:'VL' + secret});
  assert.deepEqual(page.alerts,[secret]);
  let reason;
  try { await ui.post('playlist/create',{title:secret}, {write:true}); }
  catch (error) { reason = error; }
  assert.equal(reason.httpStatus,503);
  assert.deepEqual(calls,['browse','browse','playlist/create']);
  const report = log.render('Failed',reason);
  for (const phrase of ['Failed attempts: 2','Unreadable JSON','attempt 2','HTTP 503','HTTP 200','playlist/create'])
    assert.ok(report.includes(phrase));
  assert.ok(!report.includes(login) && !report.includes(secret));
});

test('The local helper supplies a source line and error number without exposing database paths', async () => {
  const log = makeLog();
  let deliver;
  const db = connectDatabase({
    onMessage:{addListener:fn => {deliver=fn;}},
    onDisconnect:{addListener:()=>{}},
    postMessage:({id})=>deliver({id,ok:false,error:'/home/' + secret + '/collection.sqlite',
      diagnostic:{type:'OperationalError',source:'database.py:123',sqlite:10}})
  },secret,()=>{});
  await assert.rejects(db('collection.status'), reason => {
    const report = log.render('Failed',reason);
    assert.match(report,/OperationalError\ndatabase\.py:123\nSQLite error 10/);
    assert.ok(!report.includes(secret));
    return true;
  });
});

test('A missing song list is distinct from an empty playlist on the first page too', () => {
  const describe = shelf => describeReply({contents:{twoColumnBrowseResultsRenderer:{
    secondaryContents:{sectionListRenderer:{contents:[{musicPlaylistShelfRenderer:shelf}]}}
  }}});
  assert.match(describe({}), /musicPlaylistShelfRenderer \(contents missing\)/);
  assert.match(describe({contents:[]}), /musicPlaylistShelfRenderer \(contents array of 0\)/);
  const rows = new Array(5000).fill({musicResponsiveListItemRenderer:{title:secret}});
  assert.equal(describe({contents:rows}), 'contents object, musicPlaylistShelfRenderer (contents array of 5000)');
});

test('Private labels, disguised helper errors and hostile saved warnings stay out of a report', () => {
  const name = 'PrivateSongName';
  const report = createReport(name, name, {app:name, firefox:[name], os:name});
  const cause = Object.assign(new Error('/home/' + name), {
    name:name + 'Error', diagnostic:{type:name + 'Error', source:'albums.py:177', explanation:name},
    stack:'\n' + name + '@moz-extension://' + name + '/albums.js:105:3', httpStatus:name
  });
  report.database('helper.version');
  report.database('albums.' + name);
  report.music(name, {title:name}, {}, name, name, reply({status:name, contents:[name]}));
  report.progress({[name]:123, 'Private title':567, 'Playlists saved':name});
  report.warn(name, {[name]:456, 'Wait in seconds':9}, cause, name);
  report.warn(albumWarning, {'Albums recovered':3}, cause,
    'HTTP 403\n' + name + '\n#21 · browse · attempt 1 · 8 ms · ' + name);
  const text = report.render(name, cause);
  assert.doesNotMatch(text, /Private|moz-extension:|home\/|SongName|Playlists saved/);
  for (const phrase of ['Last local operation: helper.version', 'albums.py:177', 'albums.js:105:3',
    'Wait in seconds: 9','Albums recovered: 3','Original library read before resuming\nHTTP 403'])
    assert.ok(text.includes(phrase), phrase);
  assert.equal(checkedReport(text), text);
  const injected = [
    'Operation: ' + name, name + ': 2', 'Last local operation: actions.' + name,
    'HTTP 403 ' + name, 'Version: 5.3.2 ' + name, '#31 · player · attempt 1 · 4 ms · error ' + name,
    'Error. ' + name + '. The original wording was omitted to avoid sharing private information.',
    'Extension source lines: ' + name + '/app.js:8', name, name + 'Error'
  ];
  assert.equal(checkedReport(text + injected.join('\n') + '\n'), text);
  assert.equal(checkedReport(name), '');
  assert.equal(checkedReport('MMRPGS diagnostic report\n' + 'á'.repeat(50000)), '');
});

test('A saved 3.0.1 report can be reopened and its original page reused without copying raw replies', () => {
  const snapshot = ['The library page could not be read completely.',
    'Extension source lines: cores.js:43:2, collection.js:23:3',
    '#10 · browse (next page) · attempt 1 · HTTP 200 · 4 ms · gridContinuation (items missing, contents missing, continuations array of 1)'
  ].join('\n');
  const legacy = ['MMRPGS diagnostic report','Version: 3.0.1','Tool: Collection',
    'Operation: Refresh entire collection','Result: Finished with warnings','Warnings: 1',
    'Failed playlist reads: 2','Last local operation: albums.pending',libraryWarning,snapshot,''].join('\n');
  assert.equal(checkedReport(legacy),legacy);
  const resumed = makeLog();
  resumed.database('refresh.resume');
  resumed.warn(libraryWarning,{'Playlists found':424},null,snapshot + '\n' + secret);
  const text = resumed.render('Finished with warnings');
  assert.ok(text.includes(snapshot));
  assert.doesNotMatch(text,/never-copy-this/);
  assert.equal(checkedReport(text),text);
});

test('A resumed artist scan carries the original cause without exposing an artist name or error', async t => {
  const ui = await nativeFixture(t);
  const artist = 'UC' + 'x'.repeat(22);
  const original = createReport('Add Songs','Add missing songs',environment);
  ui.warn = original.warn;
  ui.progress = original.progress;
  ui.post = async () => { throw Error('Private error ' + secret); };
  assert.equal(await scanArtists(ui,artist),null);
  const text = original.render('Finished with warnings');
  assert.ok(!text.includes(secret) && !text.includes(artist));
  await ui.db('diagnostics.save',{text});
  await ui.restart();
  assert.equal(checkedReport(await ui.db('diagnostics.load')),text);
  const db = ui.db;
  ui.db = async (...args) => {
    const data = await db(...args);
    if (args[0] === 'imports.status' && data.scan?.firstFailure)
      data.scan.firstFailure.message = 'Original private message ' + secret;
    return data;
  };
  const resumed = createReport('Add Songs','Resume Add Songs',environment);
  ui.warn = resumed.warn;
  ui.progress = resumed.progress;
  ui.post = async () => { throw Object.assign(Error(secret),{httpStatus:403}); };
  assert.equal(await scanArtists(ui),null);
  const result = resumed.render('Finished with warnings');
  assert.match(result,/Original Add Songs read before resuming\nAdd Songs could not finish looking up a requested artist\.\nThe page was missing information/);
  assert.match(result,/HTTP 403/);
  assert.ok(!result.includes(secret) && !result.includes(artist));
  assert.equal(checkedReport(result),result);
  await db('diagnostics.save',{text:result});
  await ui.restart();
  const clean = createReport('Add Songs','Resume Add Songs',environment);
  ui.warn = clean.warn;
  ui.progress = clean.progress;
  ui.post = async () => ({
    header:{musicImmersiveHeaderRenderer:{
      title:{simpleText:secret},subscriptionButton:{subscribeButtonRenderer:{channelId:artist}}
    }},
    contents:{musicCarouselShelfRenderer:{
      header:{musicCarouselShelfBasicHeaderRenderer:{title:{simpleText:'Albums'}}},contents:[]
    }}
  });
  assert.equal((await scanArtists(ui)).matched,1);
  assert.equal(clean.warnings,0);
  assert.equal(checkedReport(await ui.db('diagnostics.load')),result);
});

test('The first and last failures stay visible after recovery, alongside six recent requests', () => {
  const log = makeLog();
  const message = 'MMRPGS delayed Music requests after a service interruption.';
  log.database('albums.start');
  for (const [status,wait] of [[429,5],[503,15],[504,11]]) {
    const error = Object.assign(new Error(secret),{httpStatus:status});
    log.music('browse',{browseId:'MPRE' + secret},{},0,3,null,error);
    log.warn(message, {'Wait in seconds':wait},error);
  }
  log.progress({'Albums saved':24,'Albums recovered':2,'Albums remaining':1,'Album attempts':29,
    'Album retry wait (ms)':10840, 'Artist retry wait (ms)':3040, 'Retry delay in milliseconds':10200});
  for (let i=0; i<10; i++) log.music('browse',{browseId:'MPRE' + secret},{},0,2,reply({header:{}}));
  log.database('albums.record');
  const report = log.render('Finished with warnings');
  for (const phrase of ['Stage: Reading album credits','Albums recovered: 2','Album attempts: 29',
    'Longest service wait in seconds: 15','Longest playlist retry delay in milliseconds: 10200',
    'Longest artist retry delay in milliseconds: 3040','Longest album retry delay in milliseconds: 10840',
    'occurrences: 3','Last failed Music request','HTTP 429','HTTP 504','Last local operation: albums.record'])
    assert.ok(report.includes(phrase),phrase);
  const recent = report.split('Most recent Music requests, oldest first')[1];
  assert.deepEqual([...recent.matchAll(/^#(\d+) /gm)].map(match=>Number(match[1])),[8,9,10,11,12,13]);
  assert.equal(checkedReport(report),report);
});

test('A later reply cannot take the place of the request that caused a warning', () => {
  const log = makeLog();
  const error = Object.assign(Error(secret),{httpStatus:503});
  log.music('browse',{browseId:'MPRE' + secret},{},0,7,null,error);
  log.music('browse',{browseId:'VL' + secret},{},0,6,reply({contents:{}}));
  log.warn('MMRPGS could not finish reading an album.',{},error);
  log.music('browse/edit_playlist',{actions:[{action:'ACTION_ADD_VIDEO',addedVideoId:secret}]},
    {write:true},0,9,reply({status:'STATUS_FAILED'}));
  for (let i=0; i<10; i++) log.music('browse',{browseId:'VL' + secret},{},0,5,reply({contents:{}}));
  const text = log.render('Finished with warnings');
  assert.match(text,/Stage: Reading album credits\nHTTP 503/);
  assert.match(text,/Music request that caused this warning\n#1 · browse \(album\)/);
  assert.match(text,/Last failed Music request\n#3 · browse\/edit_playlist .*HTTP 200.*STATUS_FAILED/);
  assert.match(text,/Failed attempts: 2/);
  assert.equal(checkedReport(text),text);
  assert.ok(!text.includes(secret));
});

test('All recognized warning types fit the helper even with long reply summaries and every counter', () => {
  const log = makeLog();
  const counts = Object.fromEntries([...counterNames].map(key => [key, Number.MAX_SAFE_INTEGER]));
  const page = reply({onResponseReceivedActions:Array(20).fill({
    appendContinuationItemsAction:{targetId:secret, continuationItems:[secret]},
    reloadContinuationItemsCommand:{continuationItems:[secret]}
  })});
  log.progress(counts);
  for (const message of warningMessages) {
    log.music('browse',{continuation:secret},{},1,2,page);
    const error = Error(secret);
    log.warn(message,counts,error,log.discoveryDetails(error));
  }
  const text = log.render('Stopped with warnings');
  assert.ok(Buffer.byteLength(text) <= 98304);
  assert.ok(warningMessages.size > 16);
  for (const message of warningMessages) assert.ok(text.includes(message),message);
  assert.match(text,/Some details were omitted/);
  assert.doesNotMatch(text,/never-copy-this/);
  assert.equal(checkedReport(text),text);
});

test('a saved Random Songs report describes the rating lookup without identifying the songs or account', () => {
  const log = createReport('Random Songs', 'Create playlist', environment);
  log.music('music/get_queue', {videoIds:[secret]}, {}, 0, 7,
    reply({queueDatas:[{videoId:secret, likeStatus:'DISLIKE'}]}));
  log.progress({'Ratings read':1, 'Disliked songs skipped':1});
  log.database('actions.sampleRatings');
  const text = log.render('Finished with warnings');
  assert.match(text, /music\/get_queue .*queueDatas array of 1/);
  assert.match(text, /Disliked songs skipped: 1/);
  assert.match(text, /Last local operation: actions.sampleRatings/);
  assert.doesNotMatch(text, /never-copy-this|DISLIKE|videoId|likeStatus/);
  assert.equal(checkedReport(text), text);
});
