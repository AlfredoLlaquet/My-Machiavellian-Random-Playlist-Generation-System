import {makeCollectionImporterCore, makeCollectionArtistsCore, parseMusicRow} from './cores.js';

const format = n => Number(n).toLocaleString('en-US');
const record = ({id,title,number}) => ({id,title,number});
const validId = id => typeof id === 'string' && /^[a-zA-Z0-9_-]{2,150}$/.test(id);
const mustStop = error => error.fatal || error.canceled || [401,403,429].includes(error.httpStatus) ||
  globalThis.navigator?.onLine === false;

async function discoverPlaylists(ui) {
  let latest;
  const core = makeCollectionImporterCore({
    post:ui.post, progress:ui.report,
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
  for (const region of regions) {
    for (const key of ['musicEditablePlaylistDetailHeaderRenderer','musicResponsiveHeaderRenderer','musicDetailHeaderRenderer']) {
      for (const header of core.find(region, key)) {
        if (header.playlistId && ![id, 'VL' + id].includes(header.playlistId)) continue;
        const title = core.textOf(header.title);
        if (title) return title;
      }
    }
  }
  return '';
}

async function readOne(ui, id, label) {
  let title = '';
  const core = makeCollectionImporterCore({
    post: async (endpoint, body, options) => {
      const page = await ui.post(endpoint, body, options);
      if (!options?.continuation && body.browseId === 'VL' + id) title = titleFromPage(core, page, id);
      return page;
    },
    parseRow: renderer => parseMusicRow(renderer, id)
  });
  const result = await core.readPlaylist(id, label, n => ui.report(label + ' · ' + format(n) + ' entries read'));
  // An editable header sometimes appears only in the first column. Deletion
  // still requires an exact occurrence in this specific playlist.
  return {id, title, ...result};
}

// A pasted link or a recovery button explicitly authorizes this one playlist.
// Finish the read before changing the collection or its outstanding refresh.
export async function refreshPlaylist(ui, id) {
  if (!validId(id)) throw new Error('This playlist ID could not be read.');
  const status = await ui.db('collection.status');
  const existing = status.playlists.find(p => p.id === id);
  if (status.refresh) throw new Error('Resume or end the unfinished refresh in Collection first.');
  if (!status.initialized) throw new Error('Read the entire collection once before adding a playlist by address.');
  const data = await readOne(ui, id, 'Reading the selected playlist');
  const title = data.title || existing?.title;
  if (!makeCollectionImporterCore({}).matchTitle(title))
    throw new Error("The playlist needs a readable collection name such as Alfredo's __III__.");
  await ui.checkpoint();
  await ui.db('refresh.begin', {mode:existing ? 'selected' : 'add',playlists:[{id,title}]});
  await ui.db('refresh.playlist', data);
  ui.progress?.({'Playlists saved':1});
  await ui.db('refresh.finish');
  ui.report('Saved ' + title + ' with ' + format(data.count) + ' entries.');
}

export async function refreshCollection(ui, mode, selection = []) {
  const previous = await ui.db('collection.status');
  let plan = previous.refresh;
  if (mode === 'resume') {
    if (plan?.mode === 'partial') warnIncompleteList(ui, previous.incompleteList, null, plan.discoveryDetails);
  } else {
    if (plan) throw new Error('Resume or end the unfinished refresh before starting another.');
    let playlists, discovery;
    if (mode === 'selected') {
      playlists = previous.playlists.filter(p => selection.includes(p.id)).map(record);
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
          return false;
        }
      }
      const ids = new Set(playlists.map(p => p.id));
      const removed = previous.playlists.filter(p => !ids.has(p.id));
      if (found.complete && removed.length) {
        const warning = 'Found ' + playlists.length + ' numbered playlists. This refresh would remove ' + removed.length +
          ' saved playlists from your computer, including ' + removed.slice(0,3).map(p => p.title).join(', ') +
          '. YouTube Music would stay unchanged. Continue?';
        if (!await ui.confirm(warning)) { ui.report('Your saved collection is unchanged.'); return false; }
      }
    }
    await ui.checkpoint();
    const request = {mode, playlists};
    const incomplete = discovery && !discovery.found.complete;
    if (incomplete) {
      request.mode = mode === 'list' ? 'partial-list' : 'partial';
      request.scanned = discovery.found.scanned;
      if (mode === 'all') request.discoveryDetails = ui.discoveryDetails?.(discovery.error);
    }
    const status = await ui.db('refresh.begin', request);
    if (incomplete) warnIncompleteList(ui, status.incompleteList, discovery.error);
    plan = status.refresh;
    if (mode === 'list') {
      ui.report('Saved ' + format(playlists.length) + ' playlist names. No songs were read.');
      return false;
    }
  }
  if (!plan) throw new Error('There is no unfinished refresh.');
  const failed = [];
  let done = plan.total - plan.remaining.length;
  ui.progress?.({'Playlists saved':done, 'Playlists in this refresh':plan.total});
  for (const source of plan.remaining) {
    await ui.checkpoint();
    const label = (done + failed.length + 1) + ' of ' + plan.total + ' · ' + source.title;
    ui.report('Reading playlist ' + label);
    let data;
    try {
      data = await readOne(ui, source.id, label);
    } catch (reason) {
      if (mustStop(reason)) throw reason;
      failed.push(source.title + ' · ' + reason.message);
      ui.progress?.({'Failed playlist reads':failed.length});
      ui.warn?.('MMRPGS could not finish reading a playlist. Resume the refresh to retry unfinished reads.',
        {'Playlists saved':done, 'Failed playlist reads':failed.length}, reason);
      ui.report(failed.at(-1));
      if (failed.length === 3) break;
      continue;
    }
    await ui.db('refresh.playlist', data);
    done++;
    ui.progress?.({'Playlists saved':done, 'Playlists in this refresh':plan.total});
  }
  if (failed.length)
    throw new Error('Saved ' + done + ' of ' + plan.total + ' playlists. Resume to retry unfinished reads. ' + failed.join(' / '));
  await ui.checkpoint();
  const status = await ui.db('refresh.finish');
  ui.report('Saved ' + format(status.songs) + ' distinct songs in ' + format(status.playlists.length) + ' playlists.');
  return plan.mode === 'all' || plan.mode === 'partial';
}

export async function resolveAlbums(ui) {
  const core = makeCollectionArtistsCore({});
  const {unresolved} = await ui.db('collection.status');
  let done = 0, missing = 0;
  function missingArtist(error) {
    missing++;
    // Keep the first affected reply in the report and count the rest in progress.
    if (missing === 1) ui.warn?.('YouTube Music did not identify an artist for one or more albums.', {}, error);
  }
  while (true) {
    await ui.checkpoint();
    const batch = await ui.db('albums.pending', {limit:24});
    if (!batch.length) break;
    ui.report('Reading album credits · ' + format(done) + ' of ' + format(unresolved) + ' saved');
    const results = [];
    let failure;
    async function worker() {
      while (batch.length && !failure) {
        const {id} = batch.shift();
        try {
          const info = core.parseAlbum(await ui.post('browse', {browseId:id}));
          if (!info.artist && !info.various) missingArtist();
          results.push({id,...info});
        } catch (error) {
          if (error.httpStatus === 404 && !mustStop(error)) {
            results.push({id,artist:null,various:false});
            missingArtist(error);
          }
          else failure = error;
        }
      }
    }
    await Promise.all([worker(),worker(),worker()]);
    if (results.length) await ui.db('albums.save', {albums:results});
    done += results.length;
    ui.progress?.({'Albums processed':done, 'Albums without an identifiable artist':missing});
    if (failure) {
      if (!failure.canceled)
        ui.warn?.('MMRPGS could not finish reading album credits. Use Read missing album credits in Collection to continue.',
          {'Albums processed':done, 'Albums remaining':unresolved - done}, failure);
      throw failure;
    }
  }
  ui.report('Finished reading album credits. ' + format(done) + ' albums processed. ' +
    format(missing) + ' without an identifiable album artist.');
}

export function mountCollection(ui) {
  const e = ui.el;
  const section = ui.section('collection');
  const card = (...children) => e('div',{class:'card stack'},...children);
  const row = (...children) => e('div',{class:'row'},...children);
  const note = text => e('p',{class:'muted'},text);
  const button = (text, fn, style='') => e('button', {class:style,'data-run':true,
    type:'button',onclick:() => ui.run(text, fn)},text);
  const summary = e('div',{class:'stats'});
  const operations = card(), saved = e('div'), maintenance = e('div');
  const includeAlbums = e('input',{type:'checkbox',checked:true});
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
  async function read(mode) {
    if (mode === 'all' && status.initialized && !await ui.confirm(
      'Read every numbered playlist from YouTube Music again? This may take hours. ' +
      'For a smaller change, you can refresh selected playlists instead.')) {
      ui.report('Your saved collection is unchanged.');
      return;
    }
    const credits = includeAlbums.checked;
    const full = await refreshCollection(ui, mode,[...selections]);
    selections.clear();
    offset = 0;
    if (full && credits) await resolveAlbums(ui);
  }
  function showPlaylists() {
    const buttons = row(
      button('Refresh selected playlists',()=>read('selected'),'primary'),
      button('Refresh playlist list only',()=>read('list')));
    const boxes = e('div',{class:'picker'});
    const filter = e('input',{type:'search',placeholder:'Filter by playlist name','aria-label':'Filter playlist names'});
    const counter = note('');
    function count() {counter.textContent = format(selections.size) + ' selected';}
    function draw() {
      const query = filter.value.trim().toLowerCase();
      boxes.replaceChildren();
      for (const p of status.playlists.filter(p=>p.title.toLowerCase().includes(query))) {
        const tick = e('input',{type:'checkbox',checked:selections.has(p.id),onchange:()=>{
          if (tick.checked) selections.add(p.id); else selections.delete(p.id);
          count();
        }});
        boxes.append(e('label',{},tick,e('span',{},p.title),
          e('small',{},!p.complete ? 'Unread' : format(p.count) + (p.owned ? ' / 5,000' : ' · Read only'))));
      }
      count();
    }
    filter.oninput = draw;
    const unread = status.playlists.filter(p=>!p.complete);
    draw();
    saved.replaceChildren(card(e('h2',{},'Collection playlists'),
      note('Refreshing only the list updates playlist names and membership. Read newly discovered playlists separately.'),
      row(filter, counter, unread.length ? button('Read all unread playlists',()=>{
        selections.clear(); unread.forEach(p=>selections.add(p.id)); return read('selected');
      }) : null),boxes,buttons,row(address,button('Add an existing playlist by URL',async()=>{
        await ui.refreshPlaylist(playlistId(address.value)); address.value='';
      }))));
  }
  function showBackups() {
    const selector = e('select',{'aria-label':'Choose a backup'}, ...status.backups.map(name=>e('option',{value:name},name)));
    maintenance.replaceChildren(card(e('h2',{},'Database and backups'),e('code',{},status.path),
      note('Backups include artist choices and unfinished operations. Restoring a backup only changes the local database.'),
      row(button('Back up now', async()=>{
        const result = await ui.db('collection.backup');
        ui.report('Backup saved to ' + result.path);
      }), status.backups.length ? selector : null, status.backups.length ? button('Restore backup',async()=>{
        const name = selector.value;
        if (!await ui.confirm('Replace your local database with ' + name + '? MMRPGS will first back up the current database. ' +
          'Changes made on YouTube Music since that backup will remain. Review saved jobs before resuming them.')) return;
        await ui.db('collection.restore',{name});
        location.reload();
      },'danger') : null)));
  }
  section.append(summary, operations, saved, maintenance, browse);
  ui.onRefresh(async () => {
    if (ui.active() !== 'collection') return;
    status = await ui.db('collection.status');
    names = new Map(status.playlists.map(p=>[p.id,p.title]));
    const previous = playlist.value;
    playlist.replaceChildren(e('option',{value:''},'All playlists'),
      ...status.playlists.map(p=>e('option',{value:p.id},p.title)));
    playlist.value = names.has(previous) ? previous : '';
    summary.replaceChildren(...[
      ['Distinct songs',status.songs],['Playlist entries',status.entries],
      ['Playlists',status.playlists.length],['Eligible for a draw',status.eligible]
    ].map(([label,n])=>e('div',{},e('span',{},label),e('strong',{},format(n)))));
    const plan = status.refresh;
    const heading = plan ? 'Unfinished refresh' : !status.initialized ? 'Read your collection once' :
      !status.ready ? 'Some playlists have not been read' : 'Your saved collection';
    const detail = plan ? format(plan.total-plan.remaining.length) + ' of ' + format(plan.total) +
      ' playlists saved. Resume to read only the remaining playlists.' :
      !status.initialized ? 'MMRPGS will save each completed playlist on your computer. You can close Firefox and resume later.' :
      'MMRPGS trusts this database. Refresh only when you want to import changes made elsewhere.';
    const refresh = plan ? row(button('Resume refresh',()=>read('resume'),'primary'),
      button('End refresh', async()=>{
        if (await ui.confirm('End this refresh? Completed playlists stay saved.')) {
          await ui.db('refresh.cancel'); ui.report('Refresh ended. Completed playlists are saved.');
        }
      },'danger')) : row(button('Refresh entire collection',()=>read('all'),'primary'));
    operations.replaceChildren(e('h2',{},heading),note(detail),refresh);
    if (status.incompleteList) {
      const {scanned, matched, retained} = status.incompleteList;
      operations.append(note('YouTube Music may have more playlists. MMRPGS inspected ' + format(scanned) +
        ' and found ' + format(matched) + ' with numbered names.' + (retained ? ' It kept ' + format(retained) +
        (retained === 1 ? ' other saved playlist.' : ' other saved playlists.') : '')));
    }
    if (status.lastRefresh) operations.append(note('Last full playlist read · ' + new Date(status.lastRefresh).toLocaleString()));
    if (status.hidden) operations.append(note('YouTube Music counted ' + format(status.hidden) + ' entries it did not display. They still occupy playlist space.'));
    if (!plan || plan.mode === 'all' || plan.mode === 'partial') operations.append(e('label',{},includeAlbums,
      ' Read album credits after a full refresh. This can take hours. You can finish later.'));
    if (!plan && status.unresolved) operations.append(row(button('Read missing album credits',()=>resolveAlbums(ui)),
      note(format(status.unresolved) + ' albums left for List Artists.')));
    for (const id of selections) if (!names.has(id)) selections.delete(id);
    saved.hidden = !status.initialized || !!plan;
    if (!saved.hidden) showPlaylists();
    showBackups();
    browse.hidden = !status.entries;
    if (!browse.hidden && !justSearched) await showRows();
    justSearched = false;
  });
}
