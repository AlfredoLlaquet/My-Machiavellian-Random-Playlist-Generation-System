// The private log can contain real artist and playlist names. Keep it in this
// tab, separate from the diagnostic report that can be shared with others.
const count = n => (n || 0).toLocaleString('en-US');
const decimal = n => n.toLocaleString('en-US', {maximumFractionDigits: 2});
function duration(milliseconds) {
  const seconds = Math.floor(milliseconds / 1000);
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map(n => String(n).padStart(2, '0')).join(':');
}

function omissions(number, total) {
  if (!total) return count(number);
  const fraction = (number || 0) * 100 / total;
  return count(number) + ' (' + (fraction && fraction < 0.01 ? '<0.01' : decimal(fraction)) + '%)';
}

export function importStatistics(job, start, active) {
  const completed = job.artistsRead + (job.artistsPartial || 0);
  const skipped = job.releasesSkipped || 0;
  const processed = job.releasesRead + skipped;
  const perMinute = field => active > 0 ? decimal(((job[field] || 0) - (start[field] || 0)) * 60000 / active) : '—';
  return {
    requests: count(job.resolved) + ' / ' + count(job.requested),
    choices: count(job.undecided),
    artists: job.matched == null ? 'Counting…' : count(completed) + ' / ' + count(job.matched),
    artistsLeft: job.matched == null ? '—' : count(job.matched - completed),
    releases: count(job.releasesRead) + ' / ' + count(job.releases),
    releasesLeft: count(job.releases - processed),
    found: count(job.found),
    existing: job.existing == null ? 'Checking…' : count(job.existing),
    added: count(job.added),
    waiting: job.remaining == null ? 'Checking…' : count(job.remaining),
    created: count(job.created),
    retry: count(job.unfinished),
    recovered: count(job.recovered),
    missed: omissions(skipped, processed),
    artistsPartial: omissions(job.artistsPartial, completed),
    links: omissions(job.missingLinks, job.linksChecked),
    tracks: omissions(job.unreadableTracks, job.tracksChecked),
    average: job.releasesRead ? decimal(job.found / job.releasesRead) : '—',
    releaseSpeed: perMinute('releasesRead'),
    songSpeed: perMinute('added')
  };
}

export function createImportProgress(el) {
  const values = {};
  function metrics(labels) {
    return el('dl', {class:'import-metrics'}, Object.entries(labels).map(([key, title]) =>
      el('div', {}, el('dt', {}, title), values[key] = el('dd', {'data-count':key}, '—'))));
  }
  const state = el('strong');
  const log = el('textarea', {id:'import-log', readonly:true, rows:8, spellcheck:'false', wrap:'off'});
  const notice = el('span', {role:'status'});
  const copy = el('button', {type:'button'}, 'Copy entire log');
  const follow = el('button', {type:'button'}, 'Pause scrolling');
  const total = el('small', {class:'muted'});
  const panel = el('div', {class:'stack import-progress', hidden:true},
    el('div', {class:'card stack'},
      el('div', {class:'row'}, el('h2', {}, 'Add Songs progress'), state),
      metrics({requests:'Names and IDs checked', choices:'Choices needed', artists:'Artists processed',
        artistsLeft:'Artists left', releases:'Releases read / found', releasesLeft:'Known releases left'}),
      metrics({found:'Distinct songs found', existing:'Already in collection', added:'Songs added',
        waiting:'Waiting to add', created:'Playlists created', average:'Songs per release'}),
      metrics({elapsed:'Elapsed time', active:'Time running', releaseSpeed:'Releases read per minute',
        songSpeed:'Songs added per minute', retry:'Reads awaiting retry', recovered:'Reads recovered'}),
      metrics({artistsPartial:'Incomplete artist catalogs', links:'Missing release links', missed:'Releases skipped',
        tracks:'Unreadable tracks'}),
      el('small', {class:'muted'}, 'Totals include saved work. More releases may turn up as artists are read. ' +
        'Speeds exclude pauses and earlier runs. Percentages show the share of each type checked so far.')),
    el('div', {class:'card stack'},
      el('div', {class:'row'}, el('label', {for:log.id}, 'Operation log · local time'), follow, copy, notice),
      log, total));
  const time = new Intl.DateTimeFormat(undefined, {hour:'2-digit', minute:'2-digit', second:'2-digit', hourCycle:'h23'});
  let chunks, lines, pending, saved, following, timer, start, pausedAt, pausedTime, initial, job;
  function show() {
    const now = performance.now();
    const active = (pausedAt ?? now) - start - pausedTime;
    const counters = {elapsed: duration(now - start), active: duration(active),
      ...(job && importStatistics(job, initial, active))};
    for (const [key, value] of Object.entries(counters)) {
      if (values[key].textContent !== value) values[key].textContent = value;
    }
    if (pending && following) {
      // Repainting a million lines for every release would slow Firefox
      // down progressively. Keep the whole copy in chunks and paint the tail.
      log.value = lines.join('\n');
      log.scrollTop = log.scrollHeight;
      pending = false;
    }
    total.textContent = count(saved) + ' lines in this run. ' +
      (following ? 'Showing the latest ' + count(lines.length) + '. ' : 'Display paused. ') +
      'The full copy includes names and playlist details.';
  }
  function record(message) {
    if (!timer) return;
    const line = time.format(new Date()) + '  ' + String(message).replace(/[\r\n]+/g, ' ');
    lines.push(line);
    if (lines.length > 300) lines.shift();
    if (saved++ % 500 === 0) chunks.push([]);
    chunks.at(-1).push(line);
    if (saved % 500 === 0) chunks[chunks.length - 1] = chunks.at(-1).join('\n');
    pending = true;
  }
  function followLog(value) {
    following = value;
    follow.textContent = value ? 'Pause scrolling' : 'Show latest';
    if (value) show();
  }
  follow.onclick = () => followLog(!following);
  log.onscroll = () => {
    if (following && log.scrollHeight - log.clientHeight - log.scrollTop > 6) followLog(false);
  };
  copy.onclick = async () => {
    const size = saved;
    try {
      await navigator.clipboard.writeText(chunks.map(part => Array.isArray(part) ? part.join('\n') : part).join('\n'));
      notice.textContent = 'Copied ' + count(size) + ' lines.';
    } catch {
      notice.textContent = 'Firefox could not copy the log. You can select and copy the visible lines.';
    }
  };
  return {
    panel, record,
    begin(title) {
      chunks = [];
      lines = [];
      initial = job = pausedAt = null;
      saved = pausedTime = 0;
      start = performance.now();
      panel.hidden = false;
      state.textContent = 'Running';
      notice.textContent = log.value = '';
      for (const field of Object.values(values)) field.textContent = '—';
      timer = setInterval(show, 500);
      record(title);
      followLog(true);
      panel.scrollIntoView({block:'start'});
    },
    tally(value) {
      initial ??= value;
      job = value;
    },
    pause(paused) {
      if (paused) pausedAt = performance.now();
      else if (pausedAt != null) {
        pausedTime += performance.now() - pausedAt;
        pausedAt = null;
      }
      state.textContent = paused ? 'Paused' : 'Running';
      record(state.textContent);
      show();
    },
    finish(error) {
      clearInterval(timer);
      state.textContent = error ? 'Stopped' : 'Run ended';
      record(error?.canceled ? 'Canceled. Confirmed additions are saved.' : error?.message || 'Run ended.');
      show();
      timer = null;
    }
  };
}
