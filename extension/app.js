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
let collectionLock, cancelMusic;
let database, lastReport = '';
const environment = {app:browser.runtime.getManifest().version};
const navigation = document.querySelector('nav');
const sections = byId('sections');
const dialog = byId('diagnostic');
const actions = byId('report-actions');
const storageNotice = byId('report-storage');
const newReport = title => createReport(tools.find(tool => tool[0] === active)[1], title, environment);
function preview() {
  byId('preview-actions').lastChild.textContent = '';
  // Capture the current operation on demand, even while the helper is busy.
  byId('report-text').value = current && !disconnected ? liveReport(current) : lastReport;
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
    const saved = current?.log.database('diagnostics.save', true, true);
    try { await database('diagnostics.save', {text}); }
    finally { saved?.(); }
  } catch {
    if (text === lastReport && finished) storageNotice.hidden = false;
  }
}
function liveReport(job) {
  return job.log.render(job.canceled ? 'Stopping' : job.log.warnings ? 'In progress with warnings' : 'In progress');
}
function snapshot(job) {
  if (job !== current || job.finishing || disconnected || job.saving || !job.log.warnings) return;
  job.saving = true;
  void saveReport(liveReport(job), false).finally(() => { job.saving = false; });
}
function warn(message, facts, reason, earlierDiscovery, privateMessage) {
  if (!current || disconnected) return;
  current.log.warn(message, facts, reason, earlierDiscovery);
  // Private details belong in the operation log, never in the shared report or status bar.
  current.monitor?.record(privateMessage || message);
  // A refresh may run for hours. Save the first warning before reading further.
  if (current.log.warnings === 1) snapshot(current);
}
const refreshers = [];
const sleep = n => new Promise(resolve => setTimeout(resolve, n));
function show(message, state) {
  byId('message').textContent = message;
  byId('signal').src = 'icons/' + state + '.svg';
  const footer = document.querySelector('footer');
  footer.dataset.state = state;
  footer.scrollTop = 0;
  byId('message').parentElement.scrollTop = 0;
}
function error(reason) {
  show(reason?.display || reason?.message || String(reason), 'circle-x');
  const log = current?.log || newReport(disconnected ? 'Connect to the collection' : 'Update the dashboard');
  return saveReport(log.render('Failed', reason));
}
function lost(reason) {
  if (disconnected) return;
  disconnected = true;
  cancelMusic?.();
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
  // The canceled job cannot start more work. Its recovery controls still
  // need the saved information, including every page of the artist list.
  if (current?.finishing && !disconnected) return;
  while (current?.paused && !current.canceled && !disconnected) {
    if (!current.pauseReached) {
      current.pauseReached = true;
      show('Paused. Resume continues this operation. Cancel stops it and keeps completed changes.', 'pause');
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
  if (!job) return delay(ms);
  // Several reads can be waiting at once. Restore the latest activity when the last one resumes.
  const seconds = Math.ceil(ms / 1000);
  const wait = {message: 'Waiting for YouTube Music. MMRPGS will try again in ' + seconds +
    (seconds === 1 ? ' second.' : ' seconds.')};
  job.waits.add(wait);
  job.monitor?.wait(true);
  showActivity(job);
  try { await delay(ms); }
  finally {
    job.waits.delete(wait);
    if (job === current && !disconnected && !job.finishing) {
      job.monitor?.wait(job.waits.size > 0);
      showActivity(job);
    }
  }
}
function showActivity(job) {
  if (job.paused || job.canceled || disconnected || job.finishing) return;
  show(job.waits.values().next().value?.message || job.detail, 'activity');
}
function report(message) {
  if (disconnected) return;
  if (current) {
    current.detail = message;
    current.monitor?.record(message);
  }
  if (current) showActivity(current);
  else show(message, 'circle-check');
}
function activity(message) {
  if (!current || disconnected) return;
  current.detail = message;
  showActivity(current);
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
  const canResume = ['Resume refresh', 'Resume Add Songs', 'Resume additions', 'Resume liking songs',
    'Finish saved playlist', 'Create saved playlist', 'Read missing album credits'].includes(recovery?.textContent);
  const next = canResume ? ' Choose ' + recovery.textContent + ' in ' + byId('page-title').textContent +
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
  const job = current = {title, detail:'', waits:new Set(), canceled:false, paused:false, log:newReport(title)};
  byId('latest-report').hidden = false;
  const timer = setInterval(() => snapshot(job), 5000);
  const unlock = lockControls();
  actions.hidden = storageNotice.hidden = true;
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
    byId('pause').disabled = true;
    show(job.canceled ? 'Stopping and checking your saved progress…' :
      'Updating the dashboard from your saved collection…', 'activity');
    try { await refresh(); }
    catch (reason) { stale = reason; }
    if (disconnected) return;
    if (job.canceled && !failure) failure = Object.assign(new Error('Stopped.'), {canceled:true});
    const {log, detail} = job;
    if (stale) log.warn('MMRPGS could not update the dashboard controls.', {}, stale);
    if (failure && !failure.canceled) await error(failure);
    else {
      let result = failure?.canceled ? (failure.uncertain ? failure.message + ' ' : '') + stopped() :
        detail === title + '…' ? 'Ready.' : detail;
      if (stale) {
        await saveReport(log.render('Failed', stale));
        if (!disconnected) show(result + ' ' + stale.message + ' Choose Reload saved progress to update the controls.', 'circle-x');
      } else {
        if (log.warnings || failure) {
          const outcome = !log.warnings ? 'Stopped' :
            failure || job.unfinished ? 'Stopped with warnings' : 'Finished with warnings';
          await saveReport(log.render(outcome, failure));
        }
        if (!disconnected && job.canceled && !failure) {
          failure = Object.assign(new Error('Stopped.'), {canceled:true});
          result = stopped();
          await saveReport(log.render('Stopped with warnings', failure));
        }
        if (!disconnected) show(result, failure || job.unfinished ? 'circle-stop' : 'circle-check');
      }
    }
  } finally {
    clearInterval(timer);
    database?.stopping(false);
    byId('latest-report').hidden = !lastReport;
    const problem = failure || stale || (disconnected && new Error('The local helper disconnected.'));
    if (failure?.fatal) collectionLock?.reset();
    if (failure && !failure.canceled && stale && !disconnected)
      show((failure.display || failure.message || String(failure)) +
        ' The dashboard could not show your latest progress. Choose Reload saved progress.', 'circle-x');
    job.monitor?.finish(problem || job.unfinished, byId('message').textContent);
    current = null;
    byId('reload-controls').disabled = sections.inert = false;
    byId('process').hidden = true;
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
  byId('pause').textContent = current.paused ? 'Resume' : 'Pause';
  if (current.paused) show('Pausing after outstanding requests finish. Choose Resume to continue.', 'pause');
  else showActivity(current);
};
byId('stop').onclick = () => {
  if (!current || current.canceled) return;
  current.canceled = true;
  current.monitor?.record('Cancel requested. Checking saved progress.');
  cancelMusic?.();
  database?.stopping(true);
  snapshot(current);
  current.paused = false;
  byId('pause').disabled = byId('stop').disabled = true;
  show('Stopping and checking your saved progress…', 'activity');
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
    if (!current && !disconnected) show('The original Music tab is unavailable. Close this dashboard and open MMRPGS from the new Music tab.', 'circle-x');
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
  }, warn, {}, endpoint => current?.log.sending(endpoint));
  cancelMusic = music.cancelPending;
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
  const db = async (op, data) => {
    const done = current?.log.database(op, true, current.finishing);
    try { return await database(op, data); }
    finally { done?.(); }
  };
  const ui = {
    ...music, db, el, report, activity, error, run, checkpoint, delay, warn,
    unfinished() { current.unfinished = true; },
    rejectedRead:(reply, error) => current?.log.rejected(reply, error),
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
