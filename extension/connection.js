// A single connection owns the selected account's database for the life of this tab.
export function connectDatabase(port, account, lost) {
  let sequence = 0, closed = false;
  const waiting = new Map();
  port.onMessage.addListener(reply => {
    const task = waiting.get(reply.id);
    if (!task) return;
    waiting.delete(reply.id);
    if (reply.ok) task.resolve(reply.result);
    else task.reject(Object.assign(new Error(reply.error || 'The helper could not complete the request.'),
      {nativeOperation: task.op, diagnostic: reply.diagnostic}));
  });
  port.onDisconnect.addListener(() => {
    closed = true;
    const error = Object.assign(new Error('Firefox lost contact with the MMRPGS helper. ' +
      'Check that you installed the helper for this login, then reconnect. ' + (port.error?.message || '')), {fatal: true});
    for (const {reject} of waiting.values()) reject(error);
    waiting.clear();
    lost(error);
  });
  return function db(op, data = {}) {
    return new Promise((resolve, reject) => {
      if (closed) throw new Error('Reconnect to the local collection first.');
      const id = ++sequence;
      waiting.set(id, {resolve, reject, op});
      try { port.postMessage({id, account, op, data}); }
      catch (error) {
        waiting.delete(id);
        reject(error);
      }
    });
  };
}

export async function connectMusic(tabId, checkpoint, delay, observe) {
  if (!Number.isSafeInteger(tabId) || tabId <= 0 ||
      !(await browser.tabs.get(tabId)).url?.startsWith('https://music.youtube.com/'))
    throw new Error('Open MMRPGS from the toolbar in a signed-in YouTube Music tab.');
  await browser.tabs.executeScript(tabId, {file: '/music.js'});
  async function send(message) {
    let reply;
    try {
      reply = await browser.tabs.sendMessage(tabId, message, {frameId: 0});
    } catch {
      throw Object.assign(new Error('The Music tab closed or reloaded. Reconnect before resuming.'), {fatal:true});
    }
    if (!reply) throw Object.assign(new Error('Reload the Music tab, then reconnect.'), {fatal:true});
    if (reply.ok) return reply;
    throw Object.assign(new Error(reply.error), {httpStatus:reply.httpStatus, fatal:reply.fatal,
      unsent:reply.unsent, metadata:reply.metadata});
  }
  const {account} = (await send({type:'connect'})).result;
  if (!/^[a-f0-9]{64}$/.test(account)) throw new Error('Select an identifiable Music account first.');
  async function post(endpoint, body, options = {}) {
    const write = !!options.write;
    // Only read operations can be retried without consulting the operation's saved state.
    for (let attempt = 0; ; attempt++) {
      await checkpoint();
      let reply;
      const started = Date.now();
      try {
        reply = await send({type:'music', account, endpoint, body, write, continuation:options.continuation});
      } catch (error) {
        observe?.(endpoint, body, options, attempt, Date.now() - started, null, error);
        if (error.httpStatus === 401 || error.httpStatus === 403) error.fatal = true;
        if (write || error.fatal || attempt >= 2 ||
            (error.httpStatus && ![408,429,500,502,503,504].includes(error.httpStatus))) throw error;
        await delay((attempt + 1) * (error.httpStatus === 429 ? 5000 : 1000));
        continue;
      }
      observe?.(endpoint, body, options, attempt, Date.now() - started, reply, null);
      return reply.result;
    }
  }
  return {user:account, post, like:async videoId => {
    const response = await post('like/like', {target:{videoId}}, {write:true});
    if (!response || (response.status && response.status !== 'STATUS_SUCCEEDED'))
      throw Object.assign(new Error('YouTube Music rejected this Like.'), {definite:true});
  }};
}
