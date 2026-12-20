// Runs in the selected tab. No website events, page scripts or external
// extensions can ask the helper to read a file or perform a database operation.
(() => {
  'use strict';
  const origin = 'https://music.youtube.com';
  if (location.origin !== origin || globalThis.mmrpgsActive) return;
  globalThis.mmrpgsActive = true;
  const page = window.wrappedJSObject;
  const setting = name => page.ytcfg?.get?.(name) ?? page.yt?.config_?.[name];
  const blocked = message => Object.assign(new Error(message), {fatal: true});
  const digest = async (algorithm, value) => {
    const bytes = await crypto.subtle.digest(algorithm, new TextEncoder().encode(value));
    return Array.from(new Uint8Array(bytes), x => x.toString(16).padStart(2, '0')).join('');
  };
  function identity() {
    // The session index can change when accounts are reordered in the browser.
    const channel = setting('DELEGATED_SESSION_ID');
    const sync = setting('DATASYNC_ID');
    const key = channel ? 'channel/' + channel : sync ? 'music/' + sync : '';
    if (!key || setting('LOGGED_IN') === false || location.origin !== origin)
      throw blocked('Sign in to YouTube Music, reload the Music tab and open MMRPGS again.');
    return key;
  }
  function context() {
    const saved = setting('INNERTUBE_CONTEXT');
    if (!saved?.client?.clientVersion || !['WEB_REMIX', 67].includes(saved.client.clientName))
      throw blocked('YouTube Music is still loading. Wait for the page to open, then reconnect.');
    const result = JSON.parse(JSON.stringify(saved));
    result.client.hl = 'en';
    result.client.clientName = 'WEB_REMIX';
    return result;
  }
  function validate(endpoint, body, writing) {
    const isId = id => typeof id === 'string' && /^[a-zA-Z0-9_-]{11}$/.test(id);
    const only = (item, allowed) => Object.keys(item).every(k => allowed.includes(k));
    if (!body || typeof body !== 'object' || Array.isArray(body) || 'context' in body) return false;
    if (!writing) return ['browse','search','player'].includes(endpoint);
    if (endpoint === 'like/like') return only(body,['target']) && isId(body.target?.videoId) &&
      only(body.target,['videoId']);
    if (endpoint === 'subscription/subscribe') return only(body,['channelIds']) &&
      Array.isArray(body.channelIds) && body.channelIds.length === 1 && /^UC[\w-]{22}$/.test(body.channelIds[0]);
    if (endpoint === 'playlist/create') return only(body,['title','privacyStatus','videoIds','description']) &&
      body.privacyStatus === 'PRIVATE' && typeof body.title === 'string' && body.title.trim() &&
      (!('videoIds' in body) || (Array.isArray(body.videoIds) && body.videoIds.length > 0 &&
          body.videoIds.length <= 50 && body.videoIds.every(isId)));
    if (endpoint !== 'browse/edit_playlist' || !only(body,['playlistId','actions']) ||
        !/^[\w-]{2,150}$/.test(body.playlistId || '') || !Array.isArray(body.actions) ||
        body.actions.length < 1 || body.actions.length > 50) return false;
    return body.actions.every(action => action.action === body.actions[0].action && (
      (action.action === 'ACTION_ADD_VIDEO' && isId(action.addedVideoId) &&
       only(action,['action','addedVideoId','dedupeOption']) &&
       (!('dedupeOption' in action) || action.dedupeOption === 'DEDUPE_OPTION_SKIP')) ||
      (action.action === 'ACTION_REMOVE_VIDEO' && isId(action.removedVideoId) &&
       only(action,['action','removedVideoId','setVideoId']) &&
       /^[^\x00-\x20\x7f]{1,512}$/.test(action.setVideoId || ''))));
  }
  async function handle(message, metadata) {
    const initial = identity();
    const account = await digest('SHA-256', initial);
    const check = () => {
      if (identity() !== initial || (message.type !== 'connect' && message.account !== account))
        throw blocked('The YouTube Music account changed. Reopen MMRPGS from the correct account.');
    };
    check();
    const current = context();
    if (message.type === 'connect') return {account};
    const {endpoint, body, write, continuation} = message;
    if (!validate(endpoint, body, write)) throw blocked('MMRPGS refused an unsupported Music request.');
    const getCookie = name => document.cookie.split(';').map(s => s.trim())
      .find(s => s.startsWith(name + '='))?.slice(name.length + 1);
    const sid = getCookie('SAPISID') || getCookie('__Secure-3PAPISID');
    if (!sid) throw blocked('Reload YouTube Music and sign in again before continuing.');
    // Follow the signed-in site's request format. Authentication stays inside this tab.
    const stamp = Math.floor(Date.now() / 1000);
    const auth = await digest('SHA-1', stamp + ' ' + sid + ' ' + origin);
    const headers = {
      'Content-Type': 'application/json',
      Authorization: 'SAPISIDHASH ' + stamp + '_' + auth,
      'X-Origin': origin,
      'X-Goog-AuthUser': String(setting('SESSION_INDEX') ?? 0),
      'X-Youtube-Client-Name': String(setting('INNERTUBE_CONTEXT_CLIENT_NAME') || 67),
      'X-Youtube-Client-Version': current.client.clientVersion
    };
    if (setting('DELEGATED_SESSION_ID')) headers['X-Goog-PageId'] = setting('DELEGATED_SESSION_ID');
    if (current.client.visitorData) headers['X-Goog-Visitor-Id'] = current.client.visitorData;
    const url = new URL('/youtubei/v1/' + endpoint, origin);
    url.searchParams.set('prettyPrint', 'false');
    if (setting('INNERTUBE_API_KEY')) url.searchParams.set('key', setting('INNERTUBE_API_KEY'));
    if (continuation) {
      url.searchParams.set('continuation', continuation);
      url.searchParams.set('ctoken', continuation);
      url.searchParams.set('type', 'next');
    }
    check();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 45000);
    try {
      // Firefox's content.fetch uses the website's origin and its cookie jar.
      const reply = await content.fetch(url.href, {method: 'POST', credentials: 'same-origin',
        redirect: 'error', signal: controller.signal, headers, body: JSON.stringify({context: current, ...body})});
      metadata.status = reply.status;
      check();
      if (!reply.ok) throw Object.assign(new Error('YouTube Music returned HTTP ' + reply.status + '.'),
        {httpStatus: reply.status});
      metadata.invalidJson = true;
      const json = await reply.json();
      metadata.invalidJson = false;
      check();
      if (json?.responseContext?.mainAppWebResponseContext?.loggedOut)
        throw blocked('The Music session ended. Sign in again before continuing.');
      if (json?.error) throw Object.assign(new Error(json.error.message || 'Music rejected the request.'),
        {httpStatus: json.error.code});
      return json;
    } catch (error) {
      error.sent = true;
      throw error;
    } finally { clearTimeout(timer); }
  }
  browser.runtime.onMessage.addListener((message, sender) => {
    if (sender.id !== browser.runtime.id || !sender.url?.startsWith(browser.runtime.getURL('app.html') + '?') ||
        !['connect','music'].includes(message?.type)) return;
    const metadata = {};
    return handle(message, metadata).then(result => ({ok:true, result, metadata}), error => ({
      ok:false, error: error.name === 'AbortError' ? 'YouTube Music took too long to reply.' : error.message,
      httpStatus:error.httpStatus, fatal:!!error.fatal, unsent:!error.sent, metadata
    }));
  });
})();
