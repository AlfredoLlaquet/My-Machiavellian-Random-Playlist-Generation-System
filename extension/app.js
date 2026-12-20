import {connectDatabase, connectMusic} from './connection.js';
import {mountCollection, refreshPlaylist} from './collection.js';
import {mountImports} from './imports.js';
import {mountActions} from './actions.js';
import {createReport} from './diagnostics.js';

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
let database, lastReport = '';
const environment = {app:browser.runtime.getManifest().version};
const dialog = byId('diagnostic');
const actions = byId('report-actions');
const newReport = title => createReport(tools.find(tool => tool[0] === active)[1], title, environment);
function preview() {
  byId('report-text').value = lastReport;
  if (!dialog.open) dialog.showModal();
}
byId('latest-report').onclick = preview;
byId('close-report').onclick = () => dialog.close();
for (const area of [actions, byId('preview-actions')]) {
  const notice = el('span', {role:'status'});
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(lastReport);
      notice.textContent = 'Report copied.';
    } catch {
      preview();
      byId('report-text').select();
      byId('preview-actions').lastChild.textContent = 'Firefox could not copy the report. Press Ctrl+C to copy the selected text.';
    }
  };
  const download = () => {
    try {
      const url = URL.createObjectURL(new Blob([lastReport], {type:'text/plain;charset=utf-8'}));
      const stamp = new Date().toISOString().slice(0,19).replaceAll(':','-');
      const link = el('a', {download:'MMRPGS-report-' + stamp + '.txt', href:url, hidden:true});
      document.body.append(link);
      try { link.click(); }
      finally { link.remove(); setTimeout(() => URL.revokeObjectURL(url), 60000); }
      notice.textContent = 'Check Firefox downloads for ' + link.download + '.';
    } catch {
      notice.textContent = 'Firefox could not start the download. Use Copy diagnostic report instead.';
    }
  };
  area.append(el('button',{class:'primary',onclick:copy},'Copy diagnostic report'),
    el('button',{onclick:download},'Save diagnostic report as a text file'));
  if (area === actions) area.append(el('button',{onclick:preview},'View report'));
  area.append(notice);
}
function remember(text) {
  lastReport = text;
  byId('latest-report').hidden = false;
  for (const area of [actions, byId('preview-actions')]) area.lastChild.textContent = '';
  if (dialog.open) preview();
}
async function saveReport(text, finished = true) {
  remember(text);
  if (finished) actions.hidden = false;
  try {
    if (!database || disconnected) throw new Error();
    await database('diagnostics.save', {text});
  } catch {
    if (text === lastReport) actions.lastChild.textContent = 'This report is available only in this tab.';
  }
}
function warn(message, facts, reason, earlierDiscovery) {
  if (!current) return;
  current.log.warn(message, facts, reason, earlierDiscovery);
  const notice = byId('running-warning');
  if (notice.hidden || notice.textContent !== message) {
    notice.hidden = false;
    notice.textContent = message;
  }
  // A refresh may run for hours. Save the first warning before reading further.
  if (current.log.warnings === 1) void saveReport(current.log.render('In progress with warnings'), false);
}
const refreshers = [];
const sleep = n => new Promise(resolve => setTimeout(resolve, n));
function show(message, state) {
  if (state === 'circle-x' || state === 'circle-check') byId('running-warning').hidden = true;
  byId('message').textContent = message;
  byId('signal').src = 'icons/' + state + '.svg';
  document.querySelector('footer').dataset.state = state;
}
function error(reason) {
  show(reason?.message || String(reason), 'circle-x');
  const log = current?.log || newReport(disconnected ? 'Connect to the collection' : 'Update the dashboard');
  return saveReport(log.render('Failed', reason));
}
function lost(reason) {
  if (disconnected) return;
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
  current = {title, detail:'', canceled:false, paused:false, log:newReport(title)};
  actions.hidden = true;
  for (const button of controls) button.disabled = true;
  byId('pause').textContent = 'Pause';
  byId('pause').disabled = byId('stop').disabled = false;
  byId('process').hidden = false;
  report(title + '…');
  try {
    await action();
    if (!disconnected) {
      byId('running-warning').hidden = true;
      const {detail, log} = current;
      const result = detail === title + '…' ? '' : detail;
      if (log.warnings) {
        const more = log.warnings > 1 ? ' Warnings recorded: ' + log.warnings + '.' : '';
        show([result, log.firstWarning + more].filter(Boolean).join(' '), 'triangle-alert');
        await saveReport(log.render('Finished with warnings'));
      } else show(result || 'Ready.', 'circle-check');
    }
  } catch (reason) {
    if (!disconnected) {
      if (reason?.canceled) {
        show('Stopped. Changes already made are kept.', 'triangle-alert');
        if (current.log.warnings) await saveReport(current.log.render('Stopped with warnings'));
      } else await error(reason);
    }
  } finally {
    current = null;
    byId('running-warning').hidden = true;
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
  if (event.key === 'Escape' && !dialog.open && !current && !event.defaultPrevented) window.close();
});
window.addEventListener('unhandledrejection', event => error(event.reason));
async function start() {
  try {
    environment.firefox = (await browser.runtime.getBrowserInfo()).version;
    environment.os = (await browser.runtime.getPlatformInfo()).os;
  } catch { /* A missing version never prevents a connection. */ }
  const music = await connectMusic(source, checkpoint, delay, (...args) => {
    try { current?.log.music(...args); }
    catch { /* Recording a reply must never change the result of a write. */ }
  });
  database = connectDatabase(browser.runtime.connectNative('org.thecrumbs.mmrpgs'), music.user, lost);
  const db = (op, data) => {
    current?.log.database(op);
    return database(op, data);
  };
  const ui = {
    ...music, db, el, report, error, run, checkpoint, delay, warn,
    progress:facts => current?.log.progress(facts),
    discoveryDetails:reason => current?.log.discoveryDetails(reason),
    active:() => active, section:byId, confirm:async text => window.confirm(text),
    onRefresh:update => refreshers.push(update), refreshPlaylist:id => refreshPlaylist(ui, id)
  };
  await db('collection.status');
  const saved = await db('diagnostics.load').catch(reason => {
    if (!reason.message?.includes('does not recognize this operation')) throw reason;
    throw new Error('Install the updated helper by running python3.11 native/install.py in the new MMRPGS folder, then reconnect.');
  });
  if (typeof saved === 'string' && saved.startsWith('MMRPGS diagnostic report\n')) remember(saved);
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
      document.querySelector('main').scrollTop = 0;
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
