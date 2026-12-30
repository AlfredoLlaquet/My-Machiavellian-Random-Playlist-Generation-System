import {test} from 'node:test';
import assert from 'node:assert/strict';
import {webcrypto} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {runInNewContext} from 'node:vm';
import {connectDatabase, connectMusic} from '../extension/connection.js';

const login = 'c'.repeat(64);
const origin = 'https://music.youtube.com/';
const success = result => ({ok:true, result});
const failure = (httpStatus, metadata) => ({ok:false, error:'Music request failed.', httpStatus, metadata});
const managed = {managedRetry:true};
const write = {write:true};

function deferred() {
  let resolve;
  const promise = new Promise(done => {resolve = done;});
  return {resolve, promise};
}

async function connection(t, respond, options = {}) {
  const calls = [], delays = [], warnings = [];
  let time = 0;
  const browser = globalThis.browser;
  const navigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  t.after(() => {
    if (browser) globalThis.browser = browser;
    else delete globalThis.browser;
    if (navigator) Object.defineProperty(globalThis, 'navigator', navigator);
    else delete globalThis.navigator;
  });
  const network = {onLine:options.online ?? true};
  Object.defineProperty(globalThis, 'navigator', {configurable:true, value:network});
  globalThis.browser = {tabs:{
    get:async () => ({url:origin}), executeScript:async () => {},
    sendMessage:async (tabId, message, target) => {
      if (message.type === 'connect') return success({account:login});
      calls.push({time, tabId, target, ...message});
      return respond(message, calls.length);
    }
  }};
  const delay = async ms => {
    delays.push(ms);
    await options.wait?.(network, delays.length);
    time += ms;
  };
  const ui = await connectMusic(9, options.checkpoint || (() => {}), delay, options.observe,
    (...args) => warnings.push(args), {now:() => time, random:() => 0, ...options.clock});
  return {...ui, calls, delays, warnings, network, advance:ms => {time += ms;}};
}

test('an explicit error alert does not count as a successful Like or trigger verification', async t => {
  const ui = await connection(t, () => success({alerts:[{alertWithButtonRenderer:{type:'ERROR'}}]}));
  await assert.rejects(ui.like('v1234567890'), /did not confirm/);
  assert.deepEqual(ui.calls.map(call => call.endpoint), ['like/like']);
});

const queue = 'music/get_queue';
const batch = {videoIds:['v1234567890']};

test('A rating failure costs one request and never postpones the next playlist edit', async t => {
  const failures = [failure(429, {retryAfterMs:3600000}), failure(503), failure(undefined, {network:true}),
    failure(undefined, {timeout:true}), failure(undefined, {invalidJson:true}), failure(403)];
  let reply;
  const ui = await connection(t, ({endpoint}) => endpoint === queue ? reply : success('created'));
  for (reply of failures) {
    await assert.rejects(ui.post(queue, batch), error => !error.fatal);
    assert.equal(await ui.post('playlist/create', batch, write), 'created');
  }
  assert.deepEqual(ui.calls.map(call => call.endpoint), failures.flatMap(() => [queue, 'playlist/create']));
  assert.deepEqual(ui.delays, []);
  assert.deepEqual(ui.warnings, []);
  assert.ok(ui.calls.filter(call => call.endpoint === queue).every(call =>
    !call.write && call.account === login && call.target.frameId === 0 && call.tabId === 9));
});

test('A rating request skips an existing wait, respects cancellation and never hides a lost session', async t => {
  let canceled = false;
  const ui = await connection(t, (_, n) => n === 1 ? failure(429, {retryAfterMs:12000}) :
    n === 2 ? success('done') : failure(401), {
      checkpoint:() => {if (canceled) throw Object.assign(Error('Canceled.'), {canceled:true});}
    });
  ui.network.onLine = false;
  await assert.rejects(ui.post(queue, batch), error => error.unsent && !error.fatal);
  ui.network.onLine = true;
  await assert.rejects(ui.post('playlist/create', {}, write), error => error.definite);
  await assert.rejects(ui.post(queue, batch), error => error.unsent && !error.fatal);
  assert.deepEqual(ui.delays, []);
  assert.equal(await ui.post('browse', {}), 'done');
  assert.deepEqual(ui.delays, [12000]);
  canceled = true;
  await assert.rejects(ui.post(queue, batch), error => error.canceled && error.unsent);
  canceled = false;
  await assert.rejects(ui.post(queue, batch), error => error.fatal && error.httpStatus === 401);
  assert.deepEqual(ui.calls.map(call => call.endpoint), ['playlist/create','browse',queue]);
});

test('The dashboard sends only distinct video IDs for a rating check', async t => {
  const ui = await connection(t, () => success({queueDatas:[]}));
  const videoIds = Array.from({length:50}, (_,i) => String(i).padStart(11,'0'));
  for (const body of [null, {}, {...batch, playlistId:'PL1'}, {videoIds:[]}, {videoIds:[...videoIds,'v1234567890']},
    {videoIds:['bad']}, {videoIds:Array(1)}, {videoIds:['v1234567890','v1234567890']}])
    await assert.rejects(ui.post(queue, body), error => error.unsent);
  for (const options of [write, {continuation:'next'}])
    await assert.rejects(ui.post(queue, batch, options), error => error.unsent);
  assert.deepEqual(await ui.post(queue, {videoIds}), {queueDatas:[]});
  assert.deepEqual(ui.calls.map(call => call.body), [{videoIds}]);
});

test('A rate limit pauses workers together, respects Retry-After and releases one pending read first', async t => {
  const started = deferred(), recovery = deferred();
  const ui = await connection(t, async (_, n) => {
    if (n <= 3) return failure(429, {retryAfterMs:12000});
    if (n === 4) { started.resolve(); await recovery.promise; }
    return success('done');
  });
  const finished = Promise.all(['one','two','three'].map(browseId => ui.post('browse', {browseId}, managed)));
  await started.promise;
  assert.deepEqual(ui.calls.map(call => call.time), [0,0,0,12000]);
  assert.equal(ui.warnings.length, 1);
  assert.equal(ui.warnings[0][1]['Wait in seconds'], 12);
  assert.match(ui.warnings[0][4], /12 seconds/);
  recovery.resolve();
  assert.deepEqual(await finished, ['done','done','done']);
  assert.deepEqual(ui.delays, [12000]);
  assert.equal(ui.calls.length, 6);
  for (const call of ui.calls) {
    assert.equal(call.account, login);
    assert.equal(call.tabId, 9);
    assert.equal(call.target.frameId, 0);
  }
});

test('A sustained outage leaves untried work alone, then a later request can succeed', async t => {
  const ui = await connection(t, () => success('online'), {online:false});
  await assert.rejects(ui.post('search', {}), error => error.fatal && error.unsent);
  assert.deepEqual(ui.delays, [5000,15000,30000,60000,120000,240000]);
  assert.equal(ui.calls.length, 0);
  ui.network.onLine = true;
  assert.equal(await ui.post('search', {}), 'online');
  assert.equal(ui.calls.length, 1);
});

test('A connection loss and recovery retry one safe read without charging other items', async t => {
  const ui = await connection(t, (_, n) => n === 1 ? failure(undefined, {network:true}) : success(42),
    {online:false, wait:(network, n) => {if (n === 2) network.onLine = true;}});
  assert.equal(await ui.post('browse', {browseId:'one'}, managed), 42);
  assert.deepEqual(ui.calls.map(call => call.time), [20000,50000]);
  assert.equal(ui.calls[0].body.browseId, ui.calls[1].body.browseId);
});

test('A paused wait sends nothing until resumed. Canceling a pending edit leaves it unsent', async t => {
  const paused = deferred(), resume = deferred();
  let canceled = false;
  const ui = await connection(t, (_, n) => n === 1 ? failure(429) : success('ready'), {
    wait:async () => {paused.resolve(); await resume.promise;},
    checkpoint:() => {if (canceled) throw Object.assign(Error('Canceled.'), {canceled:true});}
  });
  const reading = ui.post('browse', {});
  await paused.promise;
  assert.equal(ui.calls.length, 1);
  resume.resolve();
  assert.equal(await reading, 'ready');
  canceled = true;
  await assert.rejects(ui.post('playlist/create', {}, write), error => error.canceled && error.unsent);
  assert.equal(ui.calls.length, 2);
});

test('Canceling in a shared wait releases every worker without firing a probe', async t => {
  let canceled = false;
  const ui = await connection(t, () => failure(429), {
    wait:() => {canceled = true;},
    checkpoint:() => {if (canceled) throw Object.assign(Error('Canceled.'), {canceled:true});}
  });
  const results = await Promise.allSettled([ui.post('browse', {}), ui.post('search', {})]);
  assert.ok(results.every(item => item.reason.canceled));
  assert.equal(ui.calls.length, 2);
  assert.deepEqual(ui.delays, [5000]);
});

test('Persistent rate limits stop after six waits and never shorten a longer service deadline', async t => {
  const ui = await connection(t, (_, n) => n < 7 ? failure(429) :
    n === 7 ? failure(429, {retryAfterMs:3600000}) : success('clear'));
  await assert.rejects(ui.post('browse', {}), error => error.fatal);
  assert.equal(ui.calls.length, 7);
  assert.equal(ui.delays.length, 6);
  await assert.rejects(ui.post('playlist/create', {}, write), error => error.fatal && error.unsent);
  assert.equal(ui.calls.length, 7);
  ui.advance(3600000);
  assert.equal(await ui.post('browse', {}), 'clear');
});

test('The item scheduler owns ordinary retries. One forbidden item does not expire the session', async t => {
  const ui = await connection(t, ({body}) => body.status ? failure(body.status) : success('available'));
  for (let i=0; i<24; i++)
    await assert.rejects(ui.post('browse', {status:503, i}, managed), e => e.httpStatus === 503 && !e.fatal);
  assert.equal(ui.calls.length, 24);
  assert.equal(await ui.post('browse', {}, managed), 'available');
  await assert.rejects(ui.post('browse', {status:403}), e => e.httpStatus === 403 && !e.fatal);
  await assert.rejects(ui.post('browse', {status:401}), e => e.fatal && e.definite);
  assert.equal(ui.calls.length, 27);
  await assert.rejects(ui.post('player', {status:500}), e => e.httpStatus === 500);
  assert.equal(ui.calls.length, 30);
  assert.deepEqual(ui.delays.slice(-2), [1000,2000]);
});

test('No write receives a network retry, even after a timeout, a closed tab or a failed report', async t => {
  const ui = await connection(t, (_, n) => {
    if (n === 1) return failure(429);
    if (n === 2) return failure(undefined, {timeout:true});
    if (n === 3) return failure(undefined, {network:true});
    if (n === 4) throw Error('Closed tab');
    return success({status:'STATUS_SUCCEEDED'});
  }, {observe:() => {throw Error('Report unavailable');}});
  await assert.rejects(ui.post('playlist/create', {}), error => error.unsent);
  await assert.rejects(ui.post('playlist/create', {}, write), error => error.definite);
  await assert.rejects(ui.post('browse/edit_playlist', {}, write), e => !e.unsent && !e.definite);
  await assert.rejects(ui.post('subscription/subscribe', {}, write), e => !e.unsent && !e.definite);
  await assert.rejects(ui.like('v0000000001'), e => e.fatal && !e.unsent && !e.definite);
  await ui.like('v0000000002');
  assert.deepEqual(ui.calls.map(c => c.endpoint),
    ['playlist/create','browse/edit_playlist','subscription/subscribe','like/like','like/like']);
});

test('The helper must match before the first database operation. A late reply cannot resolve a lost call', async () => {
  for (const version of ['3.0.1', '3.0.2', '3.0.3', '4.0.0', '5.0.0', '5.1.0', '5.2.0', '5.3.0', '5.3.1', '5.3.2', '5.4.0', null, '5.4.1']) {
    let deliver, disconnect, lost;
    const calls = [], sent = deferred();
    const db = connectDatabase({
      onMessage:{addListener:fn => {deliver = fn;}},
      onDisconnect:{addListener:fn => {disconnect = fn;}},
      postMessage:({id, op, version:current, account}) => {
        calls.push(op);
        assert.equal(current, '5.4.1');
        assert.equal(account, login);
        if (op === 'helper.version') return deliver({id, ok:!!version, result:{version},
          error:'The helper does not recognize this operation. Check the installed version.'});
        sent.resolve(id);
      }
    }, login, reason => {lost = reason;});
    if (version !== '5.4.1') {
      await assert.rejects(db('collection.status'), /native\/install.py/);
      await assert.rejects(db('diagnostics.save'), /native\/install.py/);
      assert.deepEqual(calls, ['helper.version']);
      continue;
    }
    const result = db('collection.status');
    const id = await sent.promise;
    disconnect();
    deliver({id, ok:true, result:'late'});
    await assert.rejects(result, error => error === lost && error.fatal);
    await assert.rejects(db('collection.status'), error => error.fatal);
    assert.deepEqual(calls, ['helper.version','collection.status']);
  }
});

test('A partial reply cannot confirm a save, cross requests or survive a lost connection', async () => {
  for (const ending of ['complete', 'disconnect', 'missing', 'changed', 'invalid']) {
    let deliver, disconnect, lost;
    const sent = deferred();
    const db = connectDatabase({
      onMessage:{addListener:fn => {deliver = fn;}},
      onDisconnect:{addListener:fn => {disconnect = fn;}},
      postMessage:({id, op}) => {
        if (op === 'helper.version') return deliver({id, ok:true, result:{version:'5.4.1'}});
        if (op === 'collection.status') return deliver({id, ok:true, result:'other'});
        sent.resolve(id);
      }
    }, login, reason => {lost = reason;});
    let completed = false;
    const save = db('refresh.begin').then(result => {completed = true; return result;});
    const id = await sent.promise;
    deliver({id, ok:true, part:0, parts:2, text:'{"title":"á'});
    assert.equal(await db('collection.status'), 'other');
    assert.equal(completed, false);
    if (ending === 'disconnect') disconnect();
    else deliver({id, ok:true, part:ending === 'missing' ? 2 : 1,
      parts:ending === 'changed' ? 3 : 2, text:ending === 'invalid' ? '}' : 'ß"}'});
    if (ending === 'complete') assert.deepEqual(await save, {title:'áß'});
    else await assert.rejects(save, error => error === lost && error.fatal);
  }
});

test('The Music tab allows five seconds for ratings and 45 for other requests, and detects session loss', async () => {
  const code = await readFile(new URL('../extension/music.js', import.meta.url), 'utf8');
  const config = {DATASYNC_ID:'one', INNERTUBE_CONTEXT:{client:{clientName:'WEB_REMIX',clientVersion:'1'}}};
  let listener, fetch, abort, timeoutMs;
  const runtime = {id:'test', getURL:name => 'moz-extension://test/' + name,
    onMessage:{addListener:fn => {listener = fn;}}};
  const page = {ytcfg:{get:key => config[key]}};
  class DateForTest extends Date {static now() {return 10000;}}
  runInNewContext(code, {window:{wrappedJSObject:page}, location:new URL(origin), browser:{runtime},
    document:{cookie:'SAPISID=mock'}, URL, crypto:webcrypto, TextEncoder, AbortController,
    Date:DateForTest, content:{fetch:(...args) => fetch(...args)},
    setTimeout:(fn, ms) => {timeoutMs = ms; abort = fn;}, clearTimeout(){}});
  const sender = {id:'test', url:runtime.getURL('app.html?music=9')};
  const {account} = (await listener({type:'connect'}, sender)).result;
  const request = () => listener({type:'music', account, endpoint:'browse', body:{}, write:false}, sender);
  for (const value of ['12','Thu, 01 Jan 1970 00:00:22 GMT']) {
    fetch = async () => ({status:429, headers:{get:() => value}});
    const reply = await request();
    assert.equal(reply.metadata.retryAfterMs, 12000);
    assert.equal(reply.httpStatus, 429);
  }
  for (const loggedOut of [false, true]) {
    fetch = async () => ({status:403, json:async () => ({responseContext:{mainAppWebResponseContext:{loggedOut}}})});
    assert.equal((await request()).fatal, loggedOut);
  }
  const like = () => listener({type:'music', account, endpoint:'like/like',
    body:{target:{videoId:'v0000000001'}}, write:true}, sender);
  fetch = async () => ({status:200, ok:true, json:async () => ({error:{code:403}})});
  const uncertain = await like();
  assert.ok(!uncertain.ok && !uncertain.unsent && !uncertain.httpStatus);
  fetch = async () => {throw Object.freeze(Error('The reply was lost.'));};
  const lost = await like();
  assert.ok(lost.metadata.network && !lost.unsent);
  fetch = async (_, {signal}) => {abort(); signal.throwIfAborted();};
  const timeout = await request();
  assert.ok(timeout.metadata.timeout && !timeout.unsent && !timeout.metadata.network);
  assert.equal(timeoutMs, 45000);
  const ratings = () => listener({type:'music', account, endpoint:queue, body:batch, write:false}, sender);
  const lateRatings = await ratings();
  assert.ok(lateRatings.metadata.timeout && !lateRatings.fatal);
  assert.equal(timeoutMs, 5000);
  fetch = async () => ({status:200, ok:true, json:async () => ({error:{status:'UNAUTHENTICATED'}})});
  assert.ok((await ratings()).fatal);
  fetch = async () => {config.DATASYNC_ID = 'two'; throw Error('lost');};
  const changed = await request();
  assert.ok(changed.fatal && !changed.unsent);
  const blocked = await request();
  assert.ok(blocked.fatal && blocked.unsent);
});

test('The toolbar selects only the matching dashboard, even in a different window', async () => {
  const code = await readFile(new URL('../extension/background.js', import.meta.url), 'utf8');
  let click;
  const actions = [];
  const getURL = name => 'moz-extension://test/' + name;
  runInNewContext(code, {browser:{
    browserAction:{onClicked:{addListener:fn => {click = fn;}}}, runtime:{getURL},
    tabs:{query:async () => [2,9].map(n => ({id:n, windowId:n+1, url:getURL('app.html?music=' + n)})),
      update:async id => actions.push(['activate',id]), create:async info => actions.push(['create',info.url])},
    windows:{update:async id => actions.push(['focus',id])}
  }});
  await click({url:origin, id:9, windowId:1});
  await click({url:origin, id:25, windowId:3});
  assert.deepEqual(actions, [['activate',9],['focus',10],['create',getURL('app.html?music=25')]]);
});

function nativePort() {
  let receive, disconnect;
  const calls = [];
  return {
    calls, onMessage:{addListener:fn => {receive = fn;}}, onDisconnect:{addListener:fn => {disconnect = fn;}},
    postMessage:message => {
      calls.push(message);
      if (message.op === 'helper.version') receive({id:message.id, ...success({version:'5.4.1'})});
    },
    reply:result => receive({id:calls.at(-1).id, ...success(result)}),
    disconnect:() => disconnect()
  };
}

const turn = () => new Promise(resolve => setImmediate(resolve));
const labels = port => port.calls.map(call => call.op);
const savedStatus = {path:'isolated test directory', refresh:{job:'original'}};

function timers() {
  const active = new Map();
  return {
    setTimeout(fn, ms) { active.set(fn, ms); return fn; },
    clearTimeout(fn) { active.delete(fn); },
    expire(ms) {
      assert.deepEqual([...active.values()], [ms]);
      const callback = active.keys().next().value;
      active.delete(callback);
      callback();
    },
    empty() { assert.equal(active.size, 0); }
  };
}

test('Cancel releases a stalled search and addresses only the outstanding read in the Music tab', async t => {
  const clock = timers(), reply = deferred();
  const ui = await connection(t, () => reply.promise, {clock});
  const pending = ui.post('search', {});
  await turn();
  ui.cancelPending();
  await assert.rejects(pending, error => error.canceled && !error.unsent);
  assert.deepEqual(ui.calls.map(c => c.type), ['music','cancelRead']);
  assert.ok(ui.calls[0].readId);
  assert.equal(ui.calls[1].readId, ui.calls[0].readId);
  reply.resolve(success('late'));
  assert.equal(await ui.post('browse', {}), 'late');
  assert.notEqual(ui.calls[2].readId, ui.calls[0].readId);
  clock.empty();
});

test('Cancel keeps the confirmation of a sent edit and never replays a missing response', async t => {
  const clock = timers(), first = deferred(), second = deferred();
  const ui = await connection(t, (message, number) => [first, second][number - 1].promise, {clock});
  const sent = ui.post('browse/edit_playlist', {}, write);
  await turn();
  ui.cancelPending();
  first.resolve(success('confirmed'));
  assert.equal(await sent, 'confirmed');
  const lost = ui.post('browse/edit_playlist', {}, write);
  await turn();
  ui.cancelPending();
  clock.expire(3000);
  await assert.rejects(lost, error => error.canceled && error.uncertain && !error.definite && !error.unsent);
  second.resolve(success('late'));
  assert.equal(ui.calls.length, 2);
  clock.empty();
});

test('A silent tab cannot hold a dashboard open indefinitely or delay a playlist edit for a missing rating', async t => {
  const clock = timers();
  const ui = await connection(t, () => deferred().promise, {clock});
  const rating = ui.post(queue, batch);
  await turn();
  clock.expire(7000);
  await assert.rejects(rating, error => !error.fatal && error.name === 'TimeoutError');
  const edit = ui.post('playlist/create', {}, write);
  await turn();
  clock.expire(50000);
  await assert.rejects(edit, error => error.fatal && !error.unsent && !error.definite);
  assert.equal(ui.calls.length, 2);
  clock.empty();
});

test('An unanswered local operation ends with Reconnect and never repeats a transaction', async () => {
  for (const stopping of [false, true]) {
    const port = nativePort(), clock = timers(), lost = [];
    const db = connectDatabase(port, login, error => lost.push(error), () => assert.fail(), null, clock);
    const request = db('imports.finish');
    await turn();
    if (stopping) db.stopping(true);
    const queued = db('imports.status');
    await turn();
    clock.expire(stopping ? 4000 : 120000);
    for (const task of [request, queued])
      await assert.rejects(task, error => error.canceled === stopping && error.nativeOperation === 'imports.finish');
    port.reply(savedStatus);
    assert.equal(lost.length, 1);
    assert.match(lost[0].message, /Reconnect/);
    assert.deepEqual(labels(port), ['helper.version', 'imports.finish', 'imports.status']);
    clock.empty();
  }
});

test('Only interrupted local queries can reconnect once, preserving identity and ignoring late replies', async () => {
  const first = nativePort(), second = nativePort(), warnings = [], lost = [];
  const db = connectDatabase(first, login, error => lost.push(error), () => second, note => warnings.push(note));
  const status = db('collection.status');
  await turn();
  first.reply(savedStatus);
  await status;
  const query = db('collection.search', {text:'test'});
  await turn();
  first.disconnect();
  first.reply(['stale']);
  await turn();
  assert.deepEqual(labels(second), ['helper.version', 'collection.status']);
  second.reply(savedStatus);
  await turn();
  assert.deepEqual(labels(second), ['helper.version', 'collection.status', 'collection.search']);
  assert.ok(second.calls.every(call => call.account === login && call.version === '5.4.1'));
  assert.deepEqual(second.calls.at(-1).data, {text:'test'});
  second.reply(['fresh']);
  assert.deepEqual(await query, ['fresh']);
  assert.equal(warnings.length, 1);
  assert.equal(lost.length, 0);
  const secondLoss = db('diagnostics.load');
  await turn();
  second.disconnect();
  await assert.rejects(secondLoss, error => error.fatal && error === lost[0]);
});

test('A pending save prevents reconnecting or replaying any call, including an adjacent read', async () => {
  const first = nativePort(), second = nativePort(), lost = [];
  const db = connectDatabase(first, login, error => lost.push(error), () => second);
  const calls = Promise.allSettled([db('collection.status'), db('imports.confirm', {job:'original'})]);
  await turn();
  first.disconnect();
  assert.ok((await calls).every(item => item.reason.fatal));
  assert.deepEqual(labels(first), ['helper.version', 'collection.status', 'imports.confirm']);
  assert.deepEqual(labels(second), []);
  assert.equal(lost.length, 1);
});

test('A replacement helper cannot resume a read against another directory or refresh', async () => {
  for (const change of [{path:'changed'}, {refresh:{job:'replacement'}}]) {
    const first = nativePort(), second = nativePort(), lost = [];
    const db = connectDatabase(first, login, error => lost.push(error), () => second);
    const status = db('collection.status');
    await turn();
    first.reply(savedStatus);
    await status;
    const pending = db('albums.progress');
    await turn();
    first.disconnect();
    await turn();
    second.reply({...savedStatus, ...change});
    await assert.rejects(pending, error => error.fatal && error === lost[0]);
    assert.deepEqual(labels(second), ['helper.version', 'collection.status']);
  }
});
