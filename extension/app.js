import {connectDatabase, connectMusic} from './connection.js';
import {mountCollection, refreshPlaylist} from './collection.js';
import {mountImports} from './imports.js';
import {mountActions} from './actions.js';

const byId = id => document.getElementById(id);
const source = Number(new URLSearchParams(location.search).get('music'));
const tools = [
  ['collection', 'Collection', 'library'], ['imports', 'Add Songs', 'list-plus'],
  ['random', 'Random Songs', 'shuffle'], ['artists', 'List Artists', 'users'],
  ['duplicates', 'Delete Duplicates', 'copy-minus'], ['likes', 'Like Songs', 'heart']
];
function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs)) {
    if (name.startsWith('on')) node.addEventListener(name.slice(2), value);
    else if (value !== false && value != null) node.setAttribute(name, value === true ? '' : String(value));
  }
  node.append(...children.flat().filter(c => c != null && c !== false));
  return node;
}

let active = 'collection', current, disconnected = false;
const refreshers = [];
const sleep = n => new Promise(resolve => setTimeout(resolve, n));
function show(message, state) {
  byId('message').textContent = message;
  byId('signal').src = 'icons/' + state + '.svg';
  document.querySelector('footer').dataset.state = state;
}
function error(reason) {
  show(reason.message || String(reason), 'circle-x');
}
function lost(reason) {
  disconnected = true;
  byId('start').hidden = false;
  byId('start-title').textContent = 'Could not open the collection';
  byId('start-text').textContent = reason.message;
  byId('reconnect').hidden = false;
  byId('sections').hidden = true;
  byId('account').textContent = 'Disconnected';
  error(reason);
}
async function refresh() {
  for (const update of refreshers) await update();
}
async function checkpoint() {
  while (current?.paused && !current.canceled && !disconnected) await sleep(120);
  if (current?.canceled || disconnected)
    throw Object.assign(new Error('Stopped.'), {canceled:true, unsent:true, fatal:disconnected});
}
async function delay(ms) {
  for (let left = ms; left > 0; left -= 200) {
    await checkpoint();
    await sleep(Math.min(200, left));
  }
  await checkpoint();
}
function report(message) {
  if (disconnected) return;
  if (current) current.detail = message;
  if (!current?.paused && !current?.canceled) show(message, current ? 'activity' : 'circle-check');
}
async function run(title, action) {
  if (current || disconnected) return;
  const controls = [...document.querySelectorAll('[data-run]:enabled, nav button:enabled')];
  current = {title, detail:'', canceled:false, paused:false};
  for (const button of controls) button.disabled = true;
  byId('pause').textContent = 'Pause';
  byId('pause').disabled = byId('stop').disabled = false;
  byId('process').hidden = false;
  report(title + '…');
  try {
    await action();
    if (!disconnected) show(current.detail === title + '…' ? 'Ready.' : current.detail, 'circle-check');
  } catch (reason) {
    if (!disconnected) {
      if (reason.canceled) show('Stopped. Changes already made are kept.', 'triangle-alert');
      else error(reason);
    }
  } finally {
    current = null;
    byId('process').hidden = true;
    for (const button of controls) button.disabled = false;
    if (!disconnected) await refresh().catch(error);
  }
}
byId('pause').onclick = () => {
  if (!current) return;
  current.paused = !current.paused;
  byId('pause').textContent = current.paused ? 'Resume' : 'Pause';
  show(current.paused ? 'Pausing after the current request. Press Resume to continue.' : current.detail,
    current.paused ? 'triangle-alert' : 'activity');
};
byId('stop').onclick = () => {
  if (!current) return;
  current.canceled = true;
  current.paused = false;
  byId('pause').disabled = byId('stop').disabled = true;
  show('Stopping after the current request…', 'activity');
};
byId('retry').onclick = () => location.reload();
byId('open-source').onclick = async event => {
  event.preventDefault();
  try { await browser.tabs.update(source, {active:true}); }
  catch { await browser.tabs.create({url:'https://music.youtube.com/'}); }
};
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !current && !event.defaultPrevented) window.close();
});
window.addEventListener('unhandledrejection', event => error(event.reason));
async function start() {
  const music = await connectMusic(source, checkpoint, delay);
  const db = connectDatabase(browser.runtime.connectNative('org.thecrumbs.mmrpgs'), music.user, lost);
  const ui = {
    ...music, db, el, report, error, run, checkpoint, delay,
    active:() => active, section:byId, confirm:async text => window.confirm(text),
    onRefresh:update => refreshers.push(update), refreshPlaylist:id => refreshPlaylist(ui, id)
  };
  await db('collection.status');
  byId('account').textContent = 'Music account · ' + music.user.slice(0,8);
  for (const [id,label,icon] of tools) {
    const panel = el('section', {id, 'aria-label':label, class:'stack', hidden:active !== id});
    byId('sections').append(panel);
    const button = el('button', {type:'button', 'aria-controls':id, 'aria-current':String(active === id)},
      el('img', {src:'icons/' + icon + '.svg', alt:'', width:19, height:19}), label);
    button.onclick = async () => {
      if (current || disconnected || active === id) return;
      byId(active).hidden = true;
      active = id;
      panel.hidden = false;
      for (const option of document.querySelectorAll('nav button'))
        option.setAttribute('aria-current', String(option === button));
      document.title = label + ' · MMRPGS';
      byId('page-title').textContent = label;
      window.scrollTo(0,0);
      await refresh().catch(error);
    };
    document.querySelector('nav').append(button);
  }
  mountCollection(ui);
  mountImports(ui);
  mountActions(ui);
  await refresh();
  byId('sections').hidden = false;
  byId('start').hidden = true;
  report('Connected. Collection data comes from your computer.');
}
start().catch(lost);
