import {connectDatabase, connectMusic} from './connection.js';
import {mountCollection, refreshPlaylist} from './collection.js';
import {mountImports} from './imports.js';
import {mountActions} from './actions.js';
import {createReport, checkedReport} from './diagnostics.js';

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

let active = 'collection', current, disconnected = false, updating = true;
let collectionLock;
let database, lastReport = '';
const environment = {app:browser.runtime.getManifest().version};
const navigation = document.querySelector('nav');
const sections = byId('sections');
const dialog = byId('diagnostic');
const actions = byId('report-actions');
const storageNotice = byId('report-storage');
const notice = byId('running-warning');
const newReport = title => createReport(tools.find(tool => tool[0] === active)[1], title, environment);
function preview() {
  byId('preview-actions').lastChild.textContent = '';
  byId('report-text').value = lastReport;
  if (!dialog.open) dialog.showModal();
}
byId('latest-report').onclick = preview;
byId('close-report').onclick = () => dialog.close();
for (const area of [actions, byId('preview-actions')]) {
  const notice = el('span', {role:'status'});
  // Keep the preview stable if a long-running operation finishes while it is open.
  const contents = () => area === actions ? lastReport : byId('report-text').value;
  const copy = async () => {
    const text = contents();
    try {
      await navigator.clipboard.writeText(text);
      if (text === contents()) notice.textContent = 'Report copied.';
    } catch {
      if (!dialog.open) preview();
      byId('report-text').value = text;
      byId('report-text').focus();
      byId('report-text').select();
      byId('preview-actions').lastChild.textContent = 'Firefox could not copy the report. Press Ctrl+C to copy the selected text.';
    }
  };
  const download = () => {
    try {
      const url = URL.createObjectURL(new Blob([contents()], {type:'text/plain;charset=utf-8'}));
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
  storageNotice.hidden = true;
  actions.lastChild.textContent = '';
  if (dialog.open && byId('report-text').value !== text)
    byId('preview-actions').lastChild.textContent = 'A newer report is available. Close this preview and open Latest diagnostic report to see it.';
}
async function saveReport(text, finished = true) {
  remember(text);
  if (finished) actions.hidden = false;
  try {
    if (!database || disconnected) throw new Error();
    await database('diagnostics.save', {text});
  } catch {
    if (text === lastReport && finished) storageNotice.hidden = false;
  }
}
function warn(message, facts, reason, earlierDiscovery, privateMessage) {
  if (!current || disconnected) return;
  current.log.warn(message, facts, reason, earlierDiscovery);
  // The dashboard can identify a playlist. The shareable report must never name it.
  const display = privateMessage || message;
  current.monitor?.record(display);
  current.waiting = !!facts?.['Wait in seconds'];
  current.monitor?.wait(current.waiting);
  notice.hidden = current.finishing || current.canceled || (current.waiting && current.paused);
  if (notice.textContent !== display) notice.textContent = display;
  // A refresh may run for hours. Save the first warning before reading further.
  if (current.log.warnings === 1) void saveReport(current.log.render('In progress with warnings'), false);
}
const refreshers = [];
const sleep = n => new Promise(resolve => setTimeout(resolve, n));
function show(message, state) {
  if (state === 'circle-x' || state === 'circle-check') notice.hidden = true;
  byId('message').textContent = message;
  byId('signal').src = 'icons/' + state + '.svg';
  const footer = document.querySelector('footer');
  footer.dataset.state = state;
  footer.scrollTop = 0;
  byId('message').parentElement.scrollTop = 0;
}
function error(reason) {
  show(reason?.message || String(reason), 'circle-x');
  const log = current?.log || newReport(disconnected ? 'Connect to the collection' : 'Update the dashboard');
  return saveReport(log.render('Failed', reason));
}
function lost(reason) {
  if (disconnected) return;
  disconnected = true;
  collectionLock?.reset();
  byId('stale').hidden = true;
  byId('start').hidden = false;
  byId('start-title').textContent = sections.hidden ? 'Could not open the collection' : 'The connection to the collection closed';
  byId('start-text').textContent = reason.message;
  byId('reconnect').hidden = false;
  // An artist list may still be useful even when its subscriptions had to stop.
  // Keep the list, its exports and the report available without the helper.
  lockControls();
  byId('process').hidden = true;
  byId('account').textContent = accountLabel() + ' · Disconnected';
  error(reason);
}
function lockControls() {
  const controls = document.querySelectorAll('nav button:enabled, #sections :is([data-run],input,select,textarea:not([readonly])):enabled');
  for (const control of controls) control.disabled = true;
  return () => {
    if (!disconnected) for (const control of controls)
      if (!control.hasAttribute('data-protected')) control.disabled = control.hasAttribute('data-unavailable');
    collectionLock?.sync();
  };
}
async function refresh() {
  // New buttons can appear while a panel is still loading. Keep the whole
  // panel inactive until every control describes the same saved state.
  updating = true;
  sections.inert = true;
  byId('reload-controls').disabled = true;
  try {
    for (const update of refreshers) await update();
    if (!disconnected) {
      byId('stale').hidden = true;
      sections.hidden = false;
    }
  } catch (reason) {
    if (!disconnected) {
      sections.hidden = true;
      byId('stale').hidden = false;
    }
    throw reason;
  } finally {
    updating = false;
    byId('reload-controls').disabled = sections.inert = !!current && !disconnected;
    if (disconnected) lockControls();
  }
}
async function checkpoint() {
  while (current?.paused && !current.canceled && !disconnected) {
    if (!current.pauseReached) {
      current.pauseReached = true;
      show('Paused. Resume continues this operation. Cancel stops it and keeps completed changes.', 'triangle-alert');
    }
    await sleep(120);
  }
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
async function waitForMusic(ms) {
  const job = current;
  const warning = notice.textContent;
  try { await delay(ms); }
  finally {
    if (job?.waiting && current === job && notice.textContent === warning) {
      job.waiting = false;
      job.monitor?.wait(false);
      notice.hidden = true;
    }
  }
}
function report(message) {
  if (disconnected) return;
  if (current) {
    current.detail = message;
    current.monitor?.record(message);
  }
  if (!current?.paused && !current?.canceled) show(message, current ? 'activity' : 'circle-check');
}
function recoveryControl(job) {
  if (sections.hidden) return;
  if (active === 'imports') return [...byId(active).querySelectorAll('button.primary:enabled')]
    .find(button => button.textContent !== 'Add missing songs');
  if (active !== 'collection') {
    const choices = {
      random: ['Finish saved playlist', 'Create saved playlist', 'Check this listening playlist'],
      artists: job.title === 'Check pending subscriptions' ? ['Check pending subscriptions'] : ['List artists'],
      duplicates: job.title === 'Keep first copies automatically' ?
        ['Keep first copies automatically', 'Read and check this playlist', 'Check saved result'] :
        ['Read and check this playlist', 'Check saved result', 'Finish this song'],
      likes: ['Resume liking songs']
    };
    const controls = [...byId(active).querySelectorAll('button[data-run]')];
    for (const label of choices[active]) {
      const match = controls.find(button => button.textContent === label && button.getClientRects().length);
      if (match) return match;
    }
    return;
  }
  const credits = byId(active).querySelector('[data-recovery=albums]');
  if (job.title === 'Read missing album credits') return credits;
  if (['Resume refresh','Refresh entire collection','Refresh selected playlists','Read all unread playlists'].includes(job.title))
    return byId(active).querySelector('[data-recovery=refresh]') || credits;
}
function stopped() {
  const recovery = recoveryControl(current);
  const next = recovery?.matches('button') ? ' Choose ' + recovery.textContent + ' in ' + byId('page-title').textContent +
    ' to continue.' : '';
  const tool = tools.find(item => item[0] === active)[1];
  return tool + ' stopped. Completed changes stay in place.' + (current.monitor?.summary() || '') + next;
}
document.addEventListener('focusin', event => {
  if (current) current.returnFocus = byId('process').contains(event.target);
});
async function run(title, action) {
  if (current || disconnected || updating || sections.hidden) return;
  const origin = document.activeElement;
  const keyboard = sections.contains(origin) && origin.matches(':focus-visible');
  const job = current = {title, detail:'', canceled:false, paused:false, log:newReport(title)};
  const unlock = lockControls();
  actions.hidden = storageNotice.hidden = notice.hidden = true;
  byId('pause').textContent = 'Pause';
  byId('pause').disabled = byId('stop').disabled = false;
  byId('process').hidden = false;
  if (keyboard) byId('pause').focus({preventScroll:true});
  report(title + '…');
  let failure, stale;
  try {
    try { await action(); }
    catch (reason) { failure = reason; }
    if (disconnected) return;
    job.finishing = true;
    notice.hidden = true;
    byId('pause').disabled = byId('stop').disabled = true;
    show('Updating the dashboard from your saved collection…', 'activity');
    try { await refresh(); }
    catch (reason) { stale = reason; }
    if (disconnected) return;
    const {log, detail} = job;
    if (stale) log.warn('MMRPGS could not update the dashboard controls.', {}, stale);
    if (failure && !failure.canceled) await error(failure);
    else {
      const result = failure?.canceled ? stopped() : detail === title + '…' ? 'Ready.' : detail;
      if (stale) {
        await saveReport(log.render('Failed', stale));
        show(result + ' ' + stale.message + ' Choose Reload saved progress to update the controls.', 'circle-x');
      } else if (log.warnings) {
        await saveReport(log.render(failure ? 'Stopped with warnings' : 'Finished with warnings'));
        if (!disconnected) show(result + ' ' + log.warnings.toLocaleString('en-US') +
          (log.warnings === 1 ? ' warning recorded.' : ' warnings recorded.'), 'triangle-alert');
      } else show(result, failure ? 'triangle-alert' : 'circle-check');
    }
  } finally {
    const problem = failure || stale || (disconnected && new Error('The local helper disconnected.'));
    if (failure?.fatal) collectionLock?.reset();
    if (job.monitor && failure && !failure.canceled && !disconnected && !stale) {
      const recovery = recoveryControl(job);
      const advice = recovery && !failure.message?.includes(recovery.textContent) ?
        ' Choose ' + recovery.textContent + ' to continue.' : '';
      show((failure.message || String(failure)) + job.monitor.summary() + advice, 'circle-x');
    }
    job.monitor?.finish(problem, byId('message').textContent);
    current = null;
    byId('reload-controls').disabled = sections.inert = false;
    byId('process').hidden = notice.hidden = true;
    unlock();
    // Leave focus alone if the reader moved elsewhere during the operation.
    if (job.returnFocus && !dialog.open) {
      const target = disconnected ? byId('retry') : stale ? byId('reload-controls') :
        origin.matches(':enabled') && origin.getClientRects().length ? origin : recoveryControl(job) || byId('page-title');
      target.focus();
    }
  }
}
byId('pause').onclick = () => {
  if (!current || current.finishing || current.canceled) return;
  current.paused = !current.paused;
  current.monitor?.pause(current.paused);
  current.pauseReached = false;
  if (current.waiting) notice.hidden = current.paused;
  byId('pause').textContent = current.paused ? 'Resume' : 'Pause';
  show(current.paused ? 'Pausing after outstanding requests finish. Choose Resume to continue.' : current.detail,
    current.paused ? 'triangle-alert' : 'activity');
};
byId('stop').onclick = () => {
  if (!current || current.finishing || current.canceled) return;
  current.canceled = true;
  current.monitor?.record('Cancel requested. Waiting for outstanding requests.');
  current.paused = false;
  notice.hidden = true;
  byId('pause').disabled = byId('stop').disabled = true;
  show('Stopping after the current request…', 'activity');
};
byId('retry').onclick = () => location.reload();
byId('open-source').onclick = async event => {
  event.preventDefault();
  try {
    const tab = await browser.tabs.get(source);
    if (!tab.url?.startsWith('https://music.youtube.com/')) throw new Error('The Music tab has closed.');
    await browser.tabs.update(source, {active:true});
    await browser.windows.update(tab.windowId, {focused:true});
  }
  catch {
    await browser.tabs.create({url:'https://music.youtube.com/'});
    if (!current && !disconnected) show('The original Music tab is unavailable. Close this dashboard and open MMRPGS from the new Music tab.', 'triangle-alert');
  }
};
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !dialog.open && !current && !updating && !event.defaultPrevented && !event.isComposing) window.close();
});
window.addEventListener('unhandledrejection', event => error(event.reason));
function accountLabel() {
  const account = history.state?.musicAccount;
  return account ? 'Music account · ' + account.slice(0,8) : 'No Music account connected';
}
async function loadPanel(id, label) {
  if (current || disconnected || updating) return;
  const unlock = lockControls();
  sections.hidden = true;
  byId(active).hidden = true;
  active = id;
  byId(id).hidden = false;
  for (const option of navigation.children)
    option.setAttribute('aria-current', String(option.getAttribute('aria-controls') === id));
  document.title = label + ' · MMRPGS';
  byId('page-title').textContent = label;
  byId('page-title').focus();
  if (storageNotice.hidden) actions.hidden = true;
  show('Loading ' + label + ' from your saved collection…', 'activity');
  try {
    await refresh();
    if (!disconnected) show('Ready. MMRPGS loaded your saved progress from this computer.', 'circle-check');
  } catch (reason) {
    if (!disconnected) await error(reason);
  } finally { unlock(); }
}
byId('reload-controls').onclick = () => loadPanel(active, byId('page-title').textContent);
async function start() {
  try {
    environment.firefox = (await browser.runtime.getBrowserInfo()).version;
    environment.os = (await browser.runtime.getPlatformInfo()).os;
  } catch { /* A missing version never prevents a connection. */ }
  const music = await connectMusic(source, checkpoint, waitForMusic, (...args) => {
    try {
      current?.log.music(...args);
      if (args[3] && args[5] && !args[6]) {
        current?.monitor?.recovered();
        current?.monitor?.record('YouTube Music answered the repeated read.');
      }
    }
    catch { /* Recording a reply must never change the result of a write. */ }
  }, warn);
  // Reconnect and browser reload both return to this history entry. Bind the
  // dashboard to the original account before opening any database. Keep the
  // account digest out of the URL and the diagnostic report.
  if (history.state?.musicAccount && history.state.musicAccount !== music.user)
    throw new Error('YouTube Music is using a different account. Switch back to the original account in the Music tab, then choose Reconnect. To use another account, close this dashboard and open MMRPGS from that account’s Music tab.');
  history.replaceState({musicAccount:music.user}, '');
  const openHelper = () => browser.runtime.connectNative('org.thecrumbs.mmrpgs');
  database = connectDatabase(openHelper(), music.user, lost, openHelper, (...args) => {
    collectionLock?.reset();
    warn(...args);
  });
  const db = (op, data) => {
    if (current && !current.finishing) current.log.database(op);
    return database(op, data);
  };
  const ui = {
    ...music, db, el, report, error, run, checkpoint, delay, warn,
    watch(monitor) {
      current.monitor = monitor;
      monitor.begin(current.title);
    },
    progress(facts) {
      current?.log.progress(facts);
      current?.monitor?.update(facts);
    },
    record:message => current?.monitor?.record(message),
    discoveryDetails:reason => current?.log.discoveryDetails(reason),
    active:() => active, section:byId, confirm:text => window.confirm(text),
    onRefresh:update => refreshers.push(update), refreshPlaylist:(id,options) => refreshPlaylist(ui, id, options)
  };
  await db('collection.status');
  const saved = await db('diagnostics.load').catch(reason => {
    if (!reason.message?.includes('does not recognize this operation')) throw reason;
    throw new Error('Install the updated helper by running python3.11 native/install.py in the new MMRPGS folder, then reconnect.');
  });
  const text = checkedReport(saved);
  if (text) remember(text);
  byId('account').textContent = accountLabel();
  for (const [id,label,icon] of tools) {
    const panel = el('section', {id, 'aria-label':label, class:'stack', hidden:active !== id});
    byId('sections').append(panel);
    const button = el('button', {type:'button', 'aria-controls':id, 'aria-current':String(active === id)},
      el('img', {src:'icons/' + icon + '.svg', alt:'', width:19, height:19}), label);
    button.onclick = () => { if (active !== id) return loadPanel(id, label); };
    navigation.append(button);
  }
  collectionLock = mountCollection(ui);
  window.addEventListener('pageshow', collectionLock.reset);
  mountImports(ui);
  mountActions(ui);
  await refresh();
  byId('start').hidden = true;
  report('Connected. Collection data comes from your computer.');
}
start().catch(reason => {
  updating = false;
  lost(reason);
});
