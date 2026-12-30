import {makeCollectionImporterCore, parseMusicRow} from './cores.js';
import {albumReader, resolveAlbums} from './albums.js';
import {failedRead} from './connection.js';

export {resolveAlbums};

const format = n => Number(n).toLocaleString('en-US');
const record = ({id,title,number}) => ({id,title,number});
const validId = id => typeof id === 'string' && /^[a-zA-Z0-9_-]{2,150}$/.test(id);
const mustStop = error => error.fatal || error.canceled || [401,429].includes(error.httpStatus) ||
  globalThis.navigator?.onLine === false;

function playlistNames(playlists) {
  const groups = new Map(), names = new Map();
  for (const {id,title} of new Map(playlists.map(p => [p.id,p])).values()) {
    if (!groups.has(title)) groups.set(title, new Set());
    groups.get(title).add(id);
  }
  for (const [title, ids] of groups) {
    if (ids.size === 1) {
      names.set(ids.values().next().value, title);
      continue;
    }
    // A six-character ending is usually enough. Show more when two endings match.
    const all = [...ids];
    let length = 6;
    while (new Set(all.map(id => id.slice(-length))).size < ids.size) length++;
    for (const id of ids) names.set(id, title + ' (ID ' + (id.length > length ? '…' : '') + id.slice(-length) + ')');
  }
  return names;
}

async function discoverPlaylists(ui) {
  let latest;
  const core = makeCollectionImporterCore({
    post:async (...request) => {
      const page = await ui.post(...request);
      if (failedRead(page))
        throw new Error('YouTube Music reported an error while listing your playlists.');
      return page;
    }, progress:ui.report,
    onCatalog: page => {
      latest = page;
      ui.progress?.({'Playlists found':page.scanned, 'Numbered playlists':page.playlists.length});
    }
  });
  try {
    return {found:await core.discover()};
  } catch (error) {
    // Only keep playlists from pages whose cards the reader could identify.
    // Losing the next page says nothing about which saved playlists still exist.
    if (mustStop(error) || !latest?.playlists.length || latest.complete) throw error;
    return {found:latest, error};
  }
}

function warnIncompleteList(ui, {scanned, matched, retained}, error, earlierDiscovery) {
  ui.warn?.('MMRPGS could not read the next page of your library. This refresh uses the numbered playlists it found and keeps all other saved playlists.',
    {'Playlists found':scanned, 'Numbered playlists':matched, 'Other saved playlists kept':retained}, error, earlierDiscovery);
}

export function playlistId(input) {
  input = input.trim();
  if (validId(input)) return input;
  try {
    const url = new URL(input);
    if (url.protocol === 'https:' && ['music.youtube.com','www.youtube.com','youtube.com'].includes(url.hostname)
        && validId(url.searchParams.get('list'))) return url.searchParams.get('list');
  } catch { /* The instructions below cover both invalid links and missing IDs. */ }
  throw new Error('Paste a YouTube Music playlist address or its playlist ID.');
}

function titleFromPage(core, page, id) {
  const regions = [page.header, core.primary(page)];
  let title = '';
  for (const region of regions) {
    for (const key of ['musicEditablePlaylistDetailHeaderRenderer','musicResponsiveHeaderRenderer','musicDetailHeaderRenderer']) {
      for (const header of core.find(region, key)) {
        if (header.playlistId && ![id, 'VL' + id].includes(header.playlistId))
          throw new Error('YouTube Music returned the header of a different playlist.');
        title ||= core.textOf(header.title);
      }
    }
  }
  return title;
}

export async function readOne(ui, id, label, managedRetry = false) {
  let title = '';
  const core = makeCollectionImporterCore({
    post: async (endpoint, body, options) => {
      const page = await ui.post(endpoint, body, {...options,managedRetry});
      if (failedRead(page))
        throw new Error('YouTube Music reported a problem with this playlist. Its saved songs are unchanged.');
      if (!options?.continuation && body.browseId === 'VL' + id) {
        title = titleFromPage(core, page, id);
        if (!page.contents && !page.header && !page.alerts && !page.status && !page.playlistId &&
            !page.continuationContents && !page.responseContext?.mainAppWebResponseContext?.loggedOut)
          throw Object.assign(new Error('YouTube Music did not return the playlist contents.'),
            { missingPlaylistContents: true });
      }
      return page;
    },
    parseRow: renderer => parseMusicRow(renderer, id)
  });
  const result = await core.readPlaylist(id, label, n => ui.report(label + ' · ' + format(n) + ' entries read'));
  if (!Number.isSafeInteger(result.count) || result.count > 5000)
    throw new Error('YouTube Music returned an invalid playlist size.');
  const tokens = result.rows.map(row => row.setVideoId).filter(Boolean);
  if (new Set(tokens).size !== tokens.length)
    throw new Error('YouTube Music returned the same playlist entry twice.');
  return {id, title, ...result};
}

// A pasted address or a recovery button authorizes just this playlist. A
// successful read can also satisfy that one item in an unfinished refresh.
export async function refreshPlaylist(ui, id, {forAdditions = false, number} = {}) {
  if (!validId(id)) throw new Error('This playlist ID could not be read.');
  const status = await ui.db('collection.status');
  const existing = status.playlists.find(p => p.id === id);
  const data = await readOne(ui, id, 'Reading the selected playlist');
  const title = data.title || (forAdditions ? '' : existing?.title);
  const matched = makeCollectionImporterCore({}).matchTitle(title);
  if (!matched) throw new Error("The playlist needs a readable collection name such as Alfredo's __III__.");
  if (forAdditions) {
    if (!data.owned) throw new Error('Choose a numbered playlist that you can edit.');
    if (data.count > 4500) throw new Error('Choose a numbered playlist with at least 500 free places.');
    if (number != null && number !== matched.number)
      throw new Error('The playlist number differs from the one Add Songs tried to create. Check its address.');
  }
  await ui.checkpoint();
  await ui.db('refresh.one', {...data, title, change:existing?.change ?? 0});
  ui.progress?.({'Playlists saved':1});
  ui.report('Saved ' + title + ' with ' + format(data.count) + (data.count === 1 ? ' entry.' : ' entries.'));
}

function keptChanges(ui, status) {
  if (status.keptChanges) ui.warn?.(
    'MMRPGS kept playlists that changed or have edits awaiting a check. Review them before refreshing the playlist list again.',
    {'Playlists kept after changes':status.keptChanges});
}

async function beginRefresh(ui, previous, mode, selection, includeAlbums) {
  let playlists, discovery;
  if (mode === 'selected') {
    const selected = new Set(selection);
    playlists = previous.playlists.filter(p => selected.has(p.id)).map(record);
    if (!playlists.length) throw new Error('Select at least one playlist to refresh.');
  } else {
    if (!['list','all'].includes(mode)) throw new Error('Choose a collection refresh.');
    discovery = await discoverPlaylists(ui);
    const {found} = discovery;
    playlists = found.playlists.map(record);
    if (!playlists.length) {
      const message = "No numbered playlists were found. Check the Music account and names such as Alfredo's __I__.";
      if (!found.complete || mode !== 'all' || previous.playlists.length)
        throw new Error(message + ' Your saved collection is unchanged.');
      if (!await ui.confirm(message + ' Start an empty collection for Add Songs?')) {
        ui.report('Your saved collection is unchanged.');
        return;
      }
    }
    const ids = new Set(playlists.map(p => p.id));
    const removed = previous.playlists.filter(p => !ids.has(p.id));
    if (found.complete && removed.length) {
      const names = playlistNames(previous.playlists);
      const warning = 'Found ' + playlists.length + ' numbered playlists. This refresh would remove ' + removed.length +
        ' saved playlists from your computer, including ' + removed.slice(0,3).map(p => names.get(p.id)).join(', ') +
        '. YouTube Music would stay unchanged. Continue?';
      if (!await ui.confirm(warning)) { ui.report('Your saved collection is unchanged.'); return; }
    }
  }
  await ui.checkpoint();
  const request = {mode, playlists, includeAlbums:mode === 'all' && includeAlbums === true};
  const incomplete = discovery && !discovery.found.complete;
  if (incomplete) {
    request.mode = mode === 'list' ? 'partial-list' : 'partial';
    request.scanned = discovery.found.scanned;
    if (mode === 'all') request.discoveryDetails = ui.discoveryDetails?.(discovery.error);
  }
  const status = await ui.db('refresh.begin', request);
  if (incomplete) warnIncompleteList(ui, status.incompleteList, discovery.error);
  keptChanges(ui, status);
  if (mode === 'list') ui.report('Saved ' + format(playlists.length) +
    (playlists.length === 1 ? ' playlist name.' : ' playlist names.') +
    (incomplete ? ' YouTube Music stopped returning pages. MMRPGS kept the other saved playlists.' : '') +
    ' No songs were read.');
  return status;
}

function reasonFor(error) {
  if ([404,410].includes(error.httpStatus)) return 'unavailable';
  if (error.httpStatus === 403) return 'forbidden';
  if (error.httpStatus === 408 || ['AbortError','TimeoutError'].includes(error.name)) return 'timeout';
  if (error.httpStatus >= 500) return 'temporary';
  if (error.name === 'NetworkError') return 'network';
  return 'incomplete';
}

const explanations = {
  unavailable:'Music could not find the playlist.',
  forbidden:'Music denied access to the playlist.',
  temporary:'Music reported a temporary problem.',
  network:'The connection failed.',
  timeout:'Music took too long to respond.',
  incomplete:'MMRPGS could not read the entire playlist.'
};

function progressFor(plan) {
  return {
    'Playlists in this refresh':plan.total,
    'Playlists saved':plan.done,
    'Playlists recovered':plan.recovered,
    'Playlists unfinished':plan.total - plan.done,
    'Playlist read attempts':plan.attempts
  };
}

function playlistSummary(plan) {
  const remaining = plan.total - plan.done;
  return format(plan.done) + ' of ' + format(plan.total) + (plan.total === 1 ? ' playlist saved.' : ' playlists saved.') +
    (plan.recovered ? ' That includes ' + format(plan.recovered) + ' saved on retry.' : '') +
    (remaining ? ' ' + format(remaining) + (remaining === 1 ? ' playlist still needs' : ' playlists still need') +
      ' another try.' : '');
}

const now = ui => ui.now?.() ?? Date.now();

async function readAndSave(ui, plan, source, name) {
  await ui.checkpoint();
  const label = (source.position ? 'playlist ' + format(source.position) + ' of ' + format(plan.total) : 'playlist') +
    ' · ' + name;
  const activity = (source.failures ? 'Retrying ' : 'Reading ') + label;
  ui.report(activity);
  let data;
  try {
    data = await readOne(ui, source.id, activity, true);
  } catch (error) {
    if (mustStop(error)) throw error;
    const reason = reasonFor(error);
    // One first pass and two spaced retries per item. Definite refusals need an
    // access change, so leave those for a later explicit Resume refresh.
    const wait = ['forbidden','unavailable'].includes(reason) ? 0 : [2000,10000][source.attempts] || 0;
    const delay = Math.round(wait * (1 + (ui.random?.() ?? Math.random()) / 5));
    const due = delay ? now(ui) + delay : 0;
    const item = await ui.db('refresh.failed', {job:plan.job, id:source.id, change:source.change, due, reason});
    plan.attempts++;
    const action = delay ? 'MMRPGS will try again automatically.' : 'The playlist stays on the retry list.';
    const facts = {...progressFor(plan), 'Retry delay in milliseconds':delay};
    ui.progress?.(facts);
    ui.warn?.(explanations[reason], facts, error, undefined,
      'Could not finish ' + label + '. ' + explanations[reason] + ' ' + action + ' No action is needed while MMRPGS works.');
    return item;
  }
  // The helper commits the rows and progress together. Never turn a failed
  // local save into another Music request.
  const result = await ui.db('refresh.playlist', {...data, job:plan.job, change:source.change});
  plan.attempts++;
  plan.done++;
  plan.recovered = result.recovered;
  ui.progress?.(progressFor(plan));
}

export async function refreshCollection(ui, mode, selection = [], includeAlbums) {
  let status = await ui.db('collection.status');
  if (mode === 'resume') {
    const saved = status.refresh;
    if (!saved) throw new Error('There is no unfinished refresh.');
    const request = {job:saved.job};
    if (saved.includeAlbums == null && ['all','partial'].includes(saved.mode)) {
      if (typeof includeAlbums !== 'boolean') throw new Error('Choose whether to read album credits before resuming.');
      request.includeAlbums = includeAlbums;
    }
    status = await ui.db('refresh.resume', request);
    if (saved.mode === 'partial') warnIncompleteList(ui, status.incompleteList, null, saved.discoveryDetails);
  } else {
    if (status.refresh) throw new Error('Resume or end the unfinished refresh before starting another.');
    status = await beginRefresh(ui, status, mode, selection, includeAlbums);
    if (!status?.refresh) return false;
  }
  const plan = status.refresh;
  plan.done = plan.total - plan.remaining.length;
  const names = playlistNames([...status.playlists, ...plan.remaining]);
  const retries = new Map();
  ui.progress?.(progressFor(plan));
  if (mode === 'resume') {
    // Keep the original reasons in the new report without ever including
    // a playlist title, ID or the text returned by the Music service.
    const original = new Set(plan.remaining.map(p => p.firstReason || p.reason).filter(Boolean));
    for (const reason of original) {
      const description = Object.hasOwn(explanations, reason) ? explanations[reason] : explanations.incomplete;
      ui.warn?.(description, progressFor(plan), undefined, undefined,
        'An earlier playlist read failed. ' + description + ' MMRPGS is retrying the unfinished playlists.');
    }
  }
  // After a restart, give never-tried playlists their turn before previous failures.
  const firstPass = [...plan.remaining].sort((a,b) => a.failures - b.failures);
  for (const source of firstPass) {
    const failed = await readAndSave(ui, plan, source, names.get(source.id));
    if (failed?.due) retries.set(failed.id, failed);
  }
  await ui.checkpoint();
  let reader;
  if (plan.includeAlbums) {
    ui.report('Reading album credits. ' + playlistSummary(plan) +
      (retries.size ? ' MMRPGS will retry playlists while it reads credits.' : ''));
    reader = await albumReader(ui, {job:plan.job, full:plan.mode === 'all', resume:mode === 'resume'});
  }
  let finished = false;
  while (true) {
    await ui.checkpoint();
    if (!finished && plan.done === plan.total) {
      status = await ui.db('refresh.finish', {job:plan.job});
      finished = true;
      keptChanges(ui, status);
      await reader?.refresh();
    }
    // Start the requested credits after the first pass, even when retries are
    // already due. Take turns so neither queue can keep the other waiting.
    if (reader?.status().ready) await reader.step();
    let next;
    for (const source of retries.values()) if (!next || source.due < next.due) next = source;
    if (next && next.due <= now(ui)) {
      const failed = await readAndSave(ui, plan, next, names.get(next.id));
      if (failed?.due) retries.set(next.id, failed);
      else retries.delete(next.id);
      if (!failed) await reader?.refresh();
      continue;
    }
    const credits = reader?.status();
    if (credits?.ready) continue;
    const wake = Math.min(next?.due ?? Infinity, credits?.nextDue ?? Infinity);
    if (!Number.isFinite(wake)) break;
    const delay = Math.max(0, wake - now(ui));
    if (delay) {
      ui.progress?.({'Retry delay in milliseconds':delay});
      ui.report(playlistSummary(plan) + ' MMRPGS will try again in ' + Math.ceil(delay/1000) +
        (delay > 1000 ? ' seconds.' : ' second.') + ' You can pause or cancel while you wait.');
      await ui.delay(delay);
    }
    await reader?.refresh();
  }
  const result = [playlistSummary(plan)];
  if (reader) result.push(reader.summary());
  else if (['all','partial'].includes(plan.mode)) {
    if (!finished) status = await ui.db('collection.status');
    if (status.unresolved) result.push(format(status.unresolved) +
      (status.unresolved === 1 ? ' album needs credits.' : ' albums need credits.') +
      ' Choose Read missing album credits in Collection to read them later.');
  }
  if (!finished) result.push('Choose Resume refresh in Collection to retry the remaining ' +
    (plan.total - plan.done === 1 ? 'playlist' : 'playlists') +
    (reader ? ' and read any new album credits.' : '.'));
  ui.progress?.(progressFor(plan));
  ui.report(result.join(' '));
  return finished && ['all','partial'].includes(plan.mode);
}

export function mountCollection(ui) {
  const e = ui.el;
  const section = ui.section('collection');
  const card = (...children) => e('div',{class:'card stack'},...children);
  const row = (...children) => e('div',{class:'row'},...children);
  const note = text => e('p',{class:'muted'},text);
  const button = (text, fn, style='', question) => e('button', {class:style, 'data-run':true,
    type:'button', onclick:() => {
      if (!question || ui.confirm(question()) === true) return ui.run(text, fn);
    }}, text);
  const allow = e('input', {type:'checkbox', autocomplete:'off'});
  const protectedButtons = new Map();
  let permitted = false;
  function sync() {
    for (const [control, available] of protectedButtons)
      control.disabled = !permitted || !allow.checked || allow.disabled || !available();
  }
  function reset() {
    permitted = allow.checked = false;
    sync();
  }
  allow.onchange = () => {
    permitted = allow.checked;
    sync();
  };
  reset();

  function target(snapshot) {
    return JSON.stringify([snapshot.path, snapshot.refresh, snapshot.playlists, snapshot.albumWork,
      snapshot.unresolved, snapshot.backupDetails]);
  }
  // Ask before starting a run. Dismissal must not redraw the panel, clear
  // a selection, change the backup picker or touch the saved refresh.
  function protectedButton(text, describe, action, style = '', available = () => true) {
    const control = e('button', {class:style, type:'button', 'data-run':true,
      'data-protected':true, disabled:true}, text);
    protectedButtons.set(control, available);
    control.onclick = () => {
      if (!control.isConnected || control.disabled || !permitted || !allow.checked || !available()) return;
      const before = target(status);
      let question;
      try { question = describe(); }
      catch (error) { return ui.run(text, () => { throw error; }); }
      if (ui.confirm(question) !== true) return;
      return ui.run(text, async () => {
        const latest = await ui.db('collection.status');
        await ui.checkAccount();
        await ui.checkpoint();
        if (!permitted || !allow.checked || !control.isConnected || !available() ||
            before !== target(latest) || question !== describe())
          throw Error('The collection or selection changed. Review the current choices and confirm again.');
        await action();
      });
    };
    return control;
  }
  const albumChoice = include => include ? 'MMRPGS will also read album credits.' :
    'MMRPGS will leave album credits for later.';
  const summary = e('div',{class:'stats'});
  const operations = card(), saved = e('div'), maintenance = e('div');
  const includeAlbums = e('input',{type:'checkbox',checked:true,'data-run':true});
  const selections = new Set();
  const address = e('input',{type:'text',placeholder:'Playlist URL or ID','aria-label':'Playlist URL or ID'});
  const playlist = e('select',{'aria-label':'Filter by playlist'});
  const search = e('input',{type:'search',placeholder:'Song, artist, album or video ID','aria-label':'Search saved songs'});
  const content = e('div',{class:'stack'});
  let offset = 0, status, names, justSearched = false;
  const lookup = (start=0) => ui.run('Searching saved songs', async () => {
    offset = start;
    await showRows();
    justSearched = true;
    ui.report('Showing results from your saved collection.');
  });
  const browse = card(e('h2',{},'Browse saved songs'),
    e('form',{class:'row',onsubmit:event => {event.preventDefault();lookup();}},
      playlist, search, e('button',{'data-run':true,type:'submit'},'Search')), content);
  playlist.onchange = () => lookup();
  const playLink = (path, text) => e('a',{target:'_blank',rel:'noopener noreferrer',
    href:'https://music.youtube.com/' + path},text);
  async function showRows() {
    const result = await ui.db('collection.search',{query:search.value,playlist:playlist.value,offset,limit:50});
    const table = e('table',{},e('thead',{},e('tr',{},...['Song','Artist','Album','Playlist','Length','Rating'].map(h=>e('th',{},h)))));
    const body = e('tbody');
    for (const song of result.rows) {
      const name = song.title || 'Unknown song';
      body.append(e('tr',{},e('td',{},song.video ? playLink('watch?v='+encodeURIComponent(song.video),name) : name),
        e('td',{},song.artists.map(a=>a.name).join(', ')),e('td',{},song.album || ''),
        e('td',{},names.get(song.playlist) || song.playlist),e('td',{},song.duration),
        e('td',{},!song.available ? 'Unavailable' : ({like:'Liked',dislike:'Disliked',unrated:'Unrated',unknown:'Unknown'})[song.rating])));
    }
    table.append(body);
    const pages = row(note('Entries ' + format(offset+1) + '–' + format(offset+result.rows.length)));
    if (offset > 0) pages.append(e('button',{'data-run':true,onclick:()=>lookup(offset-50)},'Previous'));
    if (result.more) pages.append(e('button',{'data-run':true,onclick:()=>lookup(offset+50)},'Next'));
    if (result.rows.length) content.replaceChildren(e('div',{class:'scroll'},table),pages);
    else content.replaceChildren(note('No matching entries in the saved collection.'));
  }
  async function read(mode, credits = includeAlbums.checked, selected = [...selections]) {
    operations.replaceChildren(e('h2',{},'Refresh in progress'),
      note('Keep the dashboard and the Music tab open. Pause waits for current requests to finish. Cancel keeps your saved work.'));
    await refreshCollection(ui, mode, selected, credits);
    if (mode === 'selected') selections.clear();
    offset = 0;
  }
  function addressControls() {
    return row(address,protectedButton('Add an existing playlist by URL',
      () => 'Read playlist ' + playlistId(address.value) + ' from YouTube Music and save it in this collection?', async()=>{
      await ui.refreshPlaylist(playlistId(address.value)); address.value='';
    }));
  }
  function showPlaylists() {
    if (status.refresh) {
      saved.replaceChildren(card(e('h2',{},'Read one numbered playlist'),
        note('Paste a playlist address to read just that playlist. Other unfinished reads will stay on the list.'),
        addressControls()));
      return;
    }
    const buttons = row(
      protectedButton('Refresh selected playlists', () =>
        'Update ' + format(selections.size) + (selections.size === 1 ? ' saved playlist?' : ' saved playlists?') +
          '\n\n' + [...selections].map(id => names.get(id)).join('\n'),
        () => read('selected'), 'primary', () => selections.size > 0),
      protectedButton('Refresh playlist list only', () =>
        'Update playlist names and membership? This can change which playlists appear in your saved collection.',
        () => read('list')));
    const boxes = e('div',{class:'picker'});
    const filter = e('input',{type:'search',placeholder:'Filter by playlist name','aria-label':'Filter playlist names'});
    const counter = note('');
    const review = new Set(status.reviewPlaylists);
    function count() {counter.textContent = format(selections.size) + ' selected'; sync();}
    function draw() {
      const query = filter.value.trim().toLowerCase();
      boxes.replaceChildren();
      for (const p of status.playlists.filter(p=>names.get(p.id).toLowerCase().includes(query))) {
        const tick = e('input',{type:'checkbox',checked:selections.has(p.id),onchange:()=>{
          if (tick.checked) selections.add(p.id); else selections.delete(p.id);
          count();
        }});
        boxes.append(e('label',{},tick,e('span',{},names.get(p.id),review.has(p.id) ? ' · Check after restore' : ''),
          e('small',{},!p.complete ? 'Unread' : format(p.count) + (p.owned ? ' / 5,000' : ' · Read only'))));
      }
      count();
    }
    filter.oninput = draw;
    const unread = status.playlists.filter(p=>!p.complete);
    draw();
    saved.replaceChildren(card(e('h2',{},'Collection playlists'),
      note('Refreshing only the list updates playlist names and membership. Read newly discovered playlists separately.'),
      row(filter, counter, unread.length ? protectedButton('Read all unread playlists',
        () => 'Read and save ' + format(unread.length) + (unread.length === 1 ? ' unread playlist?' : ' unread playlists?'),
        () => read('selected', false, unread.map(p => p.id))) : null),boxes,buttons,addressControls()));
  }
  function showBackups() {
    const labels = {manual:'Back up now', upgrade:'Before a database upgrade', restore:'Before a restore'};
    const date = new Intl.DateTimeFormat(undefined, {dateStyle:'medium', timeStyle:'long'});
    function describe(name) {
      const copy = status.backupDetails?.[name];
      if (!copy) return name;
      return date.format(new Date(copy.created)) + ' · ' +
        (copy.size / 1048576).toLocaleString('en-US', {maximumFractionDigits:2}) + ' MiB · ' +
        (labels[copy.reason] || 'Earlier version');
    }
    const selector = e('select',{'aria-label':'Choose a backup'},
      ...status.backups.map(name=>e('option',{value:name},describe(name))));
    const filename = e('code',{},selector.value);
    selector.onchange = () => { filename.textContent = selector.value; };
    maintenance.replaceChildren(card(e('h2',{},'Database and backups'),e('code',{},status.path),
      note('Backups are optional. Restoring one replaces the collection, choices and unfinished work on this computer. It cannot undo changes on YouTube Music.'),
      row(button('Back up now', async()=>{
        const result = await ui.db('collection.backup');
        ui.report('Backup saved to ' + result.path);
      }), status.backups.length ? selector : null, status.backups.length ? protectedButton('Restore backup',
        () => 'Restore ' + selector.value + '?\n' + describe(selector.value) +
          '\n\nMMRPGS will make a safety copy first, then replace the local collection, choices and unfinished work. ' +
          'Restoring changes only this computer. It cannot undo edits on YouTube Music.', async () => {
        const name = selector.value;
        await ui.db('collection.restore', {name, token:status.backupDetails[name].token});
        reset();
        location.reload();
      },'danger') : null, status.backups.length ? button('Delete backup',async()=>{
        const name = selector.value;
        const copy = status.backupDetails[name];
        await ui.db('collection.deleteBackup', {name, token:copy.token});
        ui.report('Deleted ' + name + '.');
      },'danger', () => 'Permanently delete this backup?\n\n' + describe(selector.value) + '\n' + selector.value +
        '\n\nYour current collection and all other backups will stay. You cannot undo the deletion.') : null),
      status.backups.length ? filename : note('No backups saved for this account.')));
  }
  function showUnfinished(plan) {
    const remaining = plan.remaining.length;
    operations.replaceChildren(e('h2',{},'Unfinished refresh'),
      note(playlistSummary({...plan,done:plan.total - remaining})));
    if (remaining) {
      const list = e('ul',{class:'scroll'});
      const labels = playlistNames([...status.playlists, ...plan.remaining]);
      for (const p of plan.remaining) {
        const position = p.position ? 'Playlist ' + format(p.position) + ' · ' : '';
        const issue = p.reason ? (explanations[p.reason] || 'The read did not finish.') : 'Waiting for a complete read.';
        list.append(e('li',{},position + labels.get(p.id) + ' · ' + issue));
      }
      operations.append(e('details',{},e('summary',{},'Which playlists are unfinished?'),list));
    }
    let choice;
    const credits = () => choice ? choice.value === 'yes' : plan.includeAlbums;
    const resume = protectedButton('Resume refresh', () =>
      'Continue the saved ' + (plan.mode === 'selected' ? 'selection of playlists' : 'collection refresh') + '? ' +
        playlistSummary({...plan, done:plan.total - remaining}) +
        (['all','partial'].includes(plan.mode) ? ' ' + albumChoice(credits()) : ''),
      () => read('resume', credits()), 'primary', () => !choice || Boolean(choice.value));
    resume.dataset.recovery = 'refresh';
    if (['all','partial'].includes(plan.mode)) {
      if (plan.includeAlbums == null) {
        choice = e('select',{'aria-label':'Read album credits for List Artists?','data-run':true,'data-recovery':'refresh'},
          e('option',{value:''},'Choose before resuming'),
          e('option',{value:'yes'},'Read album credits for List Artists'),
          e('option',{value:'no'},'Leave album credits for later'));
        choice.onchange = sync;
        operations.append(note('The previous version did not save your album choice. Reading credits can take hours.'),choice);
      } else {
        operations.append(note(plan.includeAlbums ?
          'Resume refresh will also read outstanding album credits for List Artists.' :
          'Resume refresh will leave album credits for later.'));
      }
    }
    operations.append(row(resume,button('End refresh', async()=>{
      await ui.db('refresh.cancel',{job:plan.job});
      ui.report('Refresh ended. MMRPGS kept the saved playlists and album credits.');
    },'danger', () => 'End this refresh and clear the remaining work? Saved playlists and album credits will stay on this computer.')), note('Resume refresh continues the saved request without rereading completed playlists. End refresh clears the request and keeps the saved playlists.'));
  }
  section.append(e('label',{},allow,' Allow changes to the collection'), summary, operations, saved, maintenance, browse);
  ui.onRefresh(async () => {
    if (ui.active() !== 'collection') return;
    status = await ui.db('collection.status');
    protectedButtons.clear();
    names = playlistNames(status.playlists);
    const previous = playlist.value;
    playlist.replaceChildren(e('option',{value:''},'All playlists'),
      ...status.playlists.map(p=>e('option',{value:p.id},names.get(p.id))));
    playlist.value = names.has(previous) ? previous : '';
    summary.replaceChildren(...[
      ['Distinct songs',status.songs],['Playlist entries',status.entries],
      ['Playlists',status.playlists.length],['Eligible for random selection',status.eligible]
    ].map(([label,n])=>e('div',{},e('span',{},label),e('strong',{},format(n)))));
    const plan = status.refresh;
    if (plan) showUnfinished(plan);
    else operations.replaceChildren(e('h2',{},status.usable ? 'Your saved collection' : 'Read your collection once'),
      note(status.usable ? 'MMRPGS uses your saved songs. Refresh only to bring in changes made elsewhere.' :
        'Refresh entire collection reads your numbered YouTube Music playlists and saves each one on this computer. You can stop and finish later.'),
      e('label',{},includeAlbums,' Read album credits for List Artists. This can take hours. MMRPGS will read the credits it can even if some playlists need another try. You can also read them later.'),
      row(protectedButton('Refresh entire collection', () =>
        'Read all numbered playlists from YouTube Music? This can take hours. ' + albumChoice(includeAlbums.checked),
        () => read('all'),'primary')));
    const unread = status.playlists.filter(p => !p.complete).length;
    if (unread) operations.append(note(format(unread) + (unread === 1 ? ' playlist has' : ' playlists have') +
      ' no saved songs yet. Counts and searches use the playlists already read. ' +
      (plan ? 'Resume refresh to continue.' : 'Choose Read all unread playlists to fill the gaps.')));
    if (status.restoreReview) operations.append(note(
      'YouTube Music may have changed since the backup. Check the affected playlists before sending more edits. ' +
      'Hidden entries and songs without a video ID can prevent MMRPGS from confirming a previous edit. ' +
      (plan ? 'Resume or end the refresh to see the playlist list.' :
        'Select the playlists marked Check after restore and choose Refresh selected playlists.')));
    if (status.incompleteList) {
      const {scanned, matched, retained} = status.incompleteList;
      operations.append(note('YouTube Music may have more playlists. MMRPGS inspected ' + format(scanned) +
        ' and found ' + format(matched) + ' with numbered names.' + (retained ? ' It kept ' + format(retained) +
        (retained === 1 ? ' other saved playlist.' : ' other saved playlists.') : '')));
    }
    if (status.lastRefresh) operations.append(note('Last full playlist read · ' + new Date(status.lastRefresh).toLocaleString()));
    if (status.hidden) operations.append(note('YouTube Music counted ' + format(status.hidden) + ' entries it did not display. They still occupy playlist space.'));
    const credits = Math.max(status.unresolved, status.albumWork?.remaining || 0);
    if (credits) {
      const readCredits = protectedButton('Read missing album credits', () =>
        'Read and save missing album credits? These credits can change the totals in List Artists.',
        () => resolveAlbums(ui));
      readCredits.dataset.recovery = 'albums';
      operations.append(row(readCredits, note(format(credits) +
        (credits === 1 ? ' album awaits' : ' albums await') + ' a credit check for List Artists. This reads no playlists.')));
    }
    if (status.entries) operations.append(e('details',{},e('summary',{},'How MMRPGS counts songs'),
      note('Distinct songs counts each saved video ID once. Eligible for random selection counts a song once if a copy is available, it has an identifiable artist and no copy is disliked. The limit per artist and optional playback checks apply later.')));
    for (const id of selections) if (!names.has(id)) selections.delete(id);
    saved.hidden = !status.usable && !status.playlists.length && !plan;
    if (!saved.hidden) showPlaylists();
    showBackups();
    browse.hidden = !status.entries;
    if (!browse.hidden && !justSearched) await showRows();
    justSearched = false;
    sync();
  });
  return {reset, sync};
}
