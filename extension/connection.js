// An HTTP success can carry an error notice or a failed individual edit.
// Never infer success from the outer status alone when details disagree.
export function hasErrorAlert(alerts) {
  if (!alerts || typeof alerts !== 'object') return false;
  return alerts.alertRenderer?.type === 'ERROR' || alerts.alertWithButtonRenderer?.type === 'ERROR' ||
    Object.values(alerts).some(hasErrorAlert);
}

// Check the reply itself before trusting a list, a rating or a subscription.
// Text displayed by a menu or an inactive tab says nothing about this request.
export function failedRead(reply) {
  return Boolean(reply?.error || hasErrorAlert(reply?.alerts) ||
    reply?.status === 'STATUS_FAILED' || reply?.status === 'STATUS_ERROR');
}

export function editProblem(reply) {
  const failed = item => !item || typeof item !== 'object' || Array.isArray(item) ||
    item.error || hasErrorAlert(item.alerts) || (item.status !== undefined && item.status !== 'STATUS_SUCCEEDED');
  if (failed(reply) || reply.responseContext?.mainAppWebResponseContext?.loggedOut) return true;
  const results = reply.playlistEditResults;
  if (results === undefined) return false;
  return !Array.isArray(results) || results.some(item => failed(item) ||
    (item.playlistEditVideoAddedResultData && failed(item.playlistEditVideoAddedResultData)) ||
    (item.playlistEditVideoRemovedResultData && failed(item.playlistEditVideoRemovedResultData)));
}

// Only these queries can be repeated after the helper loses contact. Several
// other operations that look like reads also advance queues or record choices.
const repeatable = new Set([
  'collection.status', 'collection.search', 'diagnostics.load', 'albums.progress',
  'imports.status', 'imports.inputs', 'imports.issues', 'imports.tracks', 'imports.choices',
  'actions.memo', 'actions.likeStatus'
]);

export function connectDatabase(port, account, lost, reopen, notify, clock = globalThis) {
  const version = globalThis.browser?.runtime?.getManifest?.().version ?? '5.3.2';
  let sequence = 0, closed = false, opening, expected, reconnected = false;
  const waiting = new Map();
  let deadline, stopping = false;

  // The helper serves one request at a time. Measure silence from the most
  // recent reply or fragment. Sending another query cannot extend that time.
  function watchHelper() {
    clock.clearTimeout(deadline);
    if (closed || !waiting.size) return;
    const {op} = waiting.values().next().value;
    const longCopy = ['collection.backup','collection.restore','collection.status'].includes(op);
    deadline = clock.setTimeout(() => {
      if (closed || !waiting.size) return;
      const error = stopping ?
        new Error('The local helper did not answer after Cancel. Choose Reconnect to check what was saved before continuing.') :
        new Error('The local helper stopped responding. Choose Reconnect to check your saved progress.');
      stop(Object.assign(error, {nativeOperation:op, fatal:true, canceled:stopping}));
      port.disconnect?.();
    }, stopping ? 4000 : longCopy ? 1800000 : 120000);
  }

  function stop(error) {
    if (closed) return;
    closed = true;
    clock.clearTimeout(deadline);
    for (const {reject} of waiting.values()) reject(error);
    waiting.clear();
    lost(error);
  }
  function listen(channel) {
    channel.onMessage.addListener(reply => {
      if (channel !== port) return;
      const task = waiting.get(reply.id);
      if (!task) return;
      if (reply.part !== undefined || reply.parts !== undefined || task.fragments) {
        const fragments = task.fragments ??= [];
        task.parts ??= reply.parts;
        if (reply.ok && Number.isSafeInteger(reply.parts) && reply.parts > 0 &&
            reply.parts === task.parts && reply.part === fragments.length && typeof reply.text === 'string') {
          fragments.push(reply.text);
          if (fragments.length < task.parts) return watchHelper();
          try {
            const result = JSON.parse(fragments.join(''));
            waiting.delete(reply.id);
            watchHelper();
            task.resolve(result);
            return;
          } catch { /* Treat a damaged reply like a lost connection. */ }
        }
        stop(Object.assign(new Error('Firefox received an incomplete reply from the helper. ' +
          'Choose Reconnect to check your saved progress.'), {nativeOperation:task.op, fatal:true}));
        return;
      }
      waiting.delete(reply.id);
      watchHelper();
      if (reply.ok) task.resolve(reply.result);
      else task.reject(Object.assign(new Error(reply.error || 'The helper could not complete the request.'),
        {nativeOperation:task.op, diagnostic:reply.diagnostic, fatal:true}));
    });
    channel.onDisconnect.addListener(() => {
      if (closed || channel !== port) return;
      const pending = [...waiting.values()];
      // No outstanding query can also mean a Music edit is in flight.
      // Let the dashboard stop and inspect the saved job in that case.
      if (reopen && !stopping && !reconnected && pending.length && pending.every(task =>
        repeatable.has(task.op) && (expected || task.op === 'collection.status'))) {
        waiting.clear();
        watchHelper();
        reconnected = true;
        opening = recover(pending);
        return;
      }
      stop(Object.assign(new Error('Firefox lost contact with the MMRPGS helper. ' +
        'Check that you installed the helper for this login. Close any other dashboard for this account, ' +
        'then choose Reconnect to check your saved progress.'), {fatal:true}));
    });
  }
  listen(port);

  async function recover(pending) {
    try {
      port = reopen();
      listen(port);
      await checkVersion();
      const status = await request('collection.status');
      if (!status?.path || (expected && (expected.path !== status.path || expected.job !== status.refresh?.job)))
        throw new Error('The saved collection or refresh changed. Choose Reconnect to review the saved work.');
      for (const task of pending)
        task.resolve(task.op === 'collection.status' ? status : request(task.op, task.data));
      try { notify?.('MMRPGS reconnected to the helper and checked the saved collection.'); }
      catch { /* The original read is independent of diagnostic reporting. */ }
    } catch (error) {
      error.fatal = true;
      for (const task of pending) task.reject(error);
      stop(error);
      port.disconnect?.();
    }
  }

  function request(op, data = {}) {
    return new Promise((resolve, reject) => {
      if (closed) throw Object.assign(new Error('Reconnect to the local collection first.'), {fatal:true});
      const id = ++sequence;
      waiting.set(id, {resolve, reject, op, data:repeatable.has(op) ? data : undefined});
      if (waiting.size === 1) watchHelper();
      try { port.postMessage({id, version, account, op, data}); }
      catch (error) {
        waiting.delete(id);
        watchHelper();
        reject(Object.assign(error, {nativeOperation:op, fatal:true}));
      }
    });
  }
  async function checkVersion() {
    try {
      const result = await request('helper.version');
      if (result?.version === version) return;
    } catch (error) {
      // A 3.0.1 helper does not know this request. A disk or connection
      // failure, on the other hand, needs its own explanation.
      if (!error.message.includes('does not recognize this operation') &&
          !error.message.includes('from the same MMRPGS download')) throw error;
    }
    throw Object.assign(new Error('Close the dashboard and run python3.11 native/install.py in the extracted MMRPGS-' +
      version + ' folder. Then open MMRPGS again.'), {fatal:true});
  }
  async function db(op, data) {
    const connection = opening ??= checkVersion();
    await connection;
    if (connection !== opening) await opening;
    const result = await request(op, data);
    if (result?.path && Object.hasOwn(result, 'refresh'))
      expected = {path:result.path, job:result.refresh?.job};
    return result;
  }
  db.stopping = value => {
    stopping = value;
    watchHelper();
  };
  return db;
}

const outageSeconds = [5, 15, 30, 60, 120, 240];
const refused = new Set([400, 401, 403, 404, 410, 413, 429]);
const maximumAutomaticWait = 15 * 60 * 1000;

// The dashboard owns this schedule. Every worker shares it. A delay belongs
// to the service, never to an edit that might already have succeeded.
export async function connectMusic(tabId, checkpoint, delay, observe, notify, clock = {}, sending) {
  const now = clock.now ?? Date.now;
  const random = clock.random ?? Math.random;
  const online = () => globalThis.navigator?.onLine !== false;
  const vary = seconds => Math.ceil(seconds * (1000 + random() * 100));
  try {
    if (!Number.isSafeInteger(tabId) || tabId <= 0 ||
        !(await browser.tabs.get(tabId)).url?.startsWith('https://music.youtube.com/'))
      throw new Error('The original Music tab is unavailable.');
    await browser.tabs.executeScript(tabId, {file:'/music.js'});
  } catch {
    throw new Error('Open MMRPGS from the toolbar in the original signed-in YouTube Music tab.');
  }
  // The tab itself times out fetches. A frozen tab can also fail to deliver
  // the message containing the reply, even after the fetch has finished.
  const pending = new Set();
  const schedule = clock.setTimeout ?? globalThis.setTimeout.bind(globalThis);
  const clear = clock.clearTimeout ?? globalThis.clearTimeout.bind(globalThis);
  let sequence = 0;
  const session = globalThis.crypto.randomUUID();
  function cancelPending() {
    for (const cancel of pending) cancel();
  }
  async function send(message) {
    let reply;
    const read = message.type === 'music' && !message.write;
    if (read) message.readId = session + ':' + (++sequence);
    let timer, cancel;
    try {
      reply = await new Promise((resolve, reject) => {
        const expire = () => reject(Object.assign(
          new Error('The YouTube Music tab did not answer. Check saved progress before continuing.'),
          {name:'TimeoutError', fatal:message.endpoint !== 'music/get_queue'}));
        timer = schedule(expire, message.endpoint === 'music/get_queue' ? 7000 : 50000);
        cancel = () => {
          clear(timer);
          if (message.write) {
            // Preserve a confirmation already on its way. A missing reply
            // leaves the saved edit pending, never marked refused or unsent.
            timer = schedule(() => reject(Object.assign(
              new Error('The last edit is unconfirmed. Check the saved request before continuing.'),
              {canceled:true, uncertain:true})), 3000);
          } else {
            reject(Object.assign(new Error('Stopped reading YouTube Music.'), {canceled:true}));
            if (read) void abortRead(message.readId);
          }
        };
        pending.add(cancel);
        try {
          Promise.resolve(browser.tabs.sendMessage(tabId, message, {frameId:0})).then(resolve, () => resolve(null));
        } catch { resolve(null); }
      });
    } finally {
      clear(timer);
      pending.delete(cancel);
    }
    if (!reply) throw Object.assign(new Error('The Music tab closed or reloaded. Open YouTube Music in the original account and reopen MMRPGS from that tab.'), {fatal:true});
    if (reply.ok) return reply;
    const status = reply.httpStatus;
    const error = new Error(status === 401 ?
      'Sign in to YouTube Music with the original account and reopen MMRPGS.' : reply.error);
    if (reply.metadata?.timeout) error.name = 'TimeoutError';
    else if (reply.metadata?.network) error.name = 'NetworkError';
    throw Object.assign(error, {httpStatus:status, fatal:reply.fatal || status === 401,
      definite:refused.has(status), unsent:reply.unsent, metadata:reply.metadata});
  }
  const {account} = (await send({type:'connect'})).result;
  if (!/^[a-f0-9]{64}$/.test(account)) throw new Error('Select an identifiable Music account first.');

  let nextRequest = 0, outageWait = false, probe, waits = 0, stopped, active = 0;
  const reads = new Set();
  function warn(message, ms, reason, display) {
    try { notify?.(message, {'Wait in seconds':Math.ceil(ms / 1000)}, reason, undefined, display); }
    catch { /* A failed report must never change the outcome of an edit. */ }
  }
  function announce(ms, reason, write) {
    const seconds = Math.ceil(ms / 1000);
    const display = write ? 'YouTube Music did not confirm the edit. MMRPGS will not repeat it automatically.' :
      ms > maximumAutomaticWait ? 'YouTube Music requested a wait of ' + Math.ceil(ms / 60000) + ' minutes.' :
      'Waiting for YouTube Music. MMRPGS will try again in ' + seconds +
      (seconds === 1 ? ' second.' : ' seconds.') + ' You can pause or cancel while you wait.';
    warn('MMRPGS delayed Music requests after a service interruption.', ms, reason, display);
  }
  function postpone(reason, outage, write = false, retries = 0) {
    // A second reply from the same burst may lengthen the wait, but must
    // not use up a second recovery attempt.
    const requested = reason?.metadata?.retryAfterMs || 0;
    if (nextRequest && (!outage || outageWait)) {
      if (requested && now() + requested > nextRequest) {
        nextRequest = now() + requested;
        announce(requested, reason, write);
      }
      return;
    }
    if (outage && waits >= outageSeconds.length) {
      stopped = 'YouTube Music is still unavailable. MMRPGS kept your saved progress. Resume the interrupted operation when Music is available again.';
      nextRequest = Math.max(nextRequest, now() + requested);
      return;
    }
    outageWait = outage;
    const ms = Math.max(nextRequest - now(), requested, vary(outage ? outageSeconds[waits++] : retries + 1));
    nextRequest = now() + ms;
    announce(ms, reason, write);
  }

  // While service is uncertain, let one pending read go first. If the
  // only work left is a new edit, it still has to wait for permission.
  async function takeTurn(write, ratings) {
    for (;;) {
      await checkpoint();
      if (stopped) throw Object.assign(new Error(stopped), {fatal:true});
      // Random Songs can use its existing selection if Music is unavailable.
      // Leave any wait that another request started for that request to handle.
      if (ratings) {
        if (probe || nextRequest || !online()) throw new Error('YouTube Music is unavailable for a rating check.');
        return;
      }
      if (probe) { await probe; continue; }
      if (!nextRequest && !online()) postpone(null, true);
      if (stopped) throw Object.assign(new Error(stopped), {fatal:true});
      if (!nextRequest) return;
      if (write && reads.size) { await Promise.race(reads); continue; }
      let finish;
      probe = new Promise(resolve => {finish = resolve;});
      const release = () => {probe = null; finish();};
      try {
        while (nextRequest) {
          const deadline = nextRequest;
          const ms = deadline - now();
          if (ms > maximumAutomaticWait) {
            throw Object.assign(new Error('YouTube Music requested a long wait. Resume the interrupted operation in ' +
              Math.ceil(ms / 60000) + ' minutes.'), {fatal:true});
          }
          if (ms > 0) await delay(ms);
          await checkpoint();
          if (deadline !== nextRequest) continue;
          nextRequest = 0;
          if (!online()) postpone(null, true);
          if (stopped) throw Object.assign(new Error(stopped), {fatal:true});
        }
        return release;
      } catch (error) {
        release();
        throw error;
      }
    }
  }

  async function post(endpoint, body, options = {}) {
    const write = !!options.write;
    const ratings = endpoint === 'music/get_queue';
    if (ratings) {
      const ids = body?.videoIds;
      if (write || options.continuation !== undefined || Array.isArray(body) || !Array.isArray(ids) ||
          !Object.hasOwn(body, 'videoIds') || Object.keys(body).length !== 1 ||
          !ids.length || ids.length > 50 || new Set(ids).size !== ids.length ||
          ![...ids].every(id => typeof id === 'string' && /^[a-zA-Z0-9_-]{11}$/.test(id)))
        throw Object.assign(new Error('MMRPGS refused an invalid rating request.'), {fatal:true, unsent:true});
    } else if (!write && !['browse', 'search', 'player'].includes(endpoint))
      throw Object.assign(new Error('MMRPGS refused to send an edit as a read.'), {fatal:true, unsent:true});
    let finishRead;
    const read = !write && !ratings && new Promise(resolve => {finishRead = resolve;});
    if (read) reads.add(read);
    active++;
    try {
      let retries = 0;
      for (let attempt = 0; ; attempt++) {
        let release;
        try { release = await takeTurn(write, ratings); }
        catch (error) { throw Object.assign(error, {unsent:true}); }
        const started = now();
        let reply, error;
        const done = sending?.(endpoint);
        try {
          reply = await send({type:'music', account, endpoint, body, write, continuation:options.continuation});
        } catch (reason) { error = reason; }
        finally { done?.(); }
        try {
          try { observe?.(endpoint, body, options, attempt, now() - started, reply, error); }
          catch { /* Observing a reply must never repeat an edit. */ }
          if (!error) {
            if (!ratings && !nextRequest) waits = 0;
            return reply.result;
          }
          if (error.fatal || error.canceled) {
            if (error.fatal) stopped = error.message;
            throw error;
          }
          // A failed rating lookup must never retry or delay the playlist edit.
          if (ratings) throw error;
          const status = error.httpStatus;
          const outage = status === 429 || !online() || error.metadata?.network;
          const shared = outage || error.metadata?.retryAfterMs || [502, 503, 504].includes(status);
          if (shared) postpone(error, outage, write, retries);
          if (stopped) throw Object.assign(error, {message:stopped, fatal:true});
          if (write) throw error;
          if (outage) continue;
          if (options.managedRetry || retries >= 2 ||
              (status && ![408, 500, 502, 503, 504].includes(status))) throw error;
          retries++;
          if (!shared) {
            const ms = vary(retries);
            warn('YouTube Music did not return this page. MMRPGS will try the same read again shortly.', ms, error);
            await delay(ms);
          }
        } finally { release?.(); }
      }
    } finally {
      if (read) { reads.delete(read); finishRead(); }
      active--;
      if (!active && (stopped || !nextRequest)) { stopped = null; waits = 0; }
    }
  }
  async function abortRead(readId) {
    try { await browser.tabs.sendMessage(tabId, {type:'cancelRead', readId}, {frameId:0}); }
    catch { /* The tab may have closed before it received the cancellation. */ }
  }
  async function checkAccount() {
    const current = (await send({type:'connect'})).result?.account;
    if (current !== account)
      throw Object.assign(new Error('The Music account changed. Switch back to the original account and reopen MMRPGS.'), {fatal:true});
  }
  return {user:account, post, checkAccount, cancelPending, like:async videoId => {
    const response = await post('like/like', {target:{videoId}}, {write:true});
    if (response?.status === 'STATUS_FAILED' && !hasErrorAlert(response.alerts))
      throw Object.assign(new Error('YouTube Music rejected this Like.'), {definite:true});
    if (editProblem(response))
      throw new Error('YouTube Music did not confirm the Like.');
  }};
}
