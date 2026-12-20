import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createReport, describeReply} from '../extension/diagnostics.js';
import {connectMusic, connectDatabase} from '../extension/connection.js';

const environment = {app:'3.0.1', firefox:'162.0.2', os:'freebsd'};
const secret = 'never-copy-this';
const reply = result => ({ok:true, metadata:{status:200}, result});
const makeLog = () => createReport('Collection', 'Refresh entire collection', environment);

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
  log.warn('The playlist list might be incomplete.', {'Playlists found':424, 'Numbered playlists':322}, cause);
  for (let i=0; i<5000; i++) {
    log.music('browse', {browseId:'VL' + secret}, {}, 0, 3, reply({contents:{[secret]:secret}}));
    log.warn('An album has no credits.');
  }
  log.progress({'Playlists saved':322, 'Song name':secret, 'Private value':-1});
  log.database('refresh.finish');
  log.database(secret);
  const report = log.render('Finished with warnings');
  for (const phrase of ['Playlists found: 424','Numbered playlists: 322','Playlists saved: 322',
      'refresh.finish','cores.js:43:2','items missing',cause.message,'occurrences: 5000','attempts: 5001'])
    assert.ok(report.includes(phrase), phrase);
  assert.ok(report.length < 5000);
  assert.doesNotMatch(report, /never-copy-this|moz-extension|Song name|Private value|#3 ·/);
  const resumed = makeLog();
  resumed.warn('The playlist list might be incomplete.', {}, null, snapshot);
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
