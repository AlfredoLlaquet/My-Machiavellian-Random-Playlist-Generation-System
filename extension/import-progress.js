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
    deferredNames: count(job.deferredNames),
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

const displays = {
  random: {
    title: 'Random Songs', speed: 'Songs confirmed', rate: 'Songs confirmed per minute',
    groups: [
      ['Songs requested', 'Eligible songs', 'Songs selected', 'Requested limit per artist', 'Most songs by one artist', 'Artist limit passes'],
      ['Songs confirmed', 'Songs awaiting a check', 'Songs still to add', 'Completed groups', 'Songs per completed group', 'Replacements'],
      ['Ratings read', 'Songs without a clear rating', 'Disliked songs skipped', 'Unavailable songs found during playback checks',
        'Playback checks without a result', 'Songs approved for playback']
    ]
  },
  artists: {
    title: 'List Artists', speed: 'Profiles checked', rate: 'Profiles checked per minute',
    groups: [
      ['Qualifying artists', 'Songs without an assigned artist', 'Songs with ambiguous artist names',
        'Unread playlists', 'Playlists awaiting refresh', 'Hidden playlist entries'],
      ['Profiles processed', 'Profiles remaining', 'Profiles checked', 'Existing subscriptions', 'New subscriptions', 'Artists without links'],
      ['Failed profile checks', 'Failed subscription requests', 'Artist profiles awaiting a subscription check', 'Subscriptions confirmed on recheck', 'Subscriptions absent on recheck']
    ]
  },
  duplicates: {
    title: 'Delete Duplicates', speed: 'Repeated songs reviewed', rate: 'Groups reviewed per minute',
    groups: [
      ['Repeated songs found', 'Repeated songs reviewed', 'Groups remaining'],
      ['Extra entries removed', 'Songs skipped by choice', 'Songs left incomplete', 'Removals awaiting a check']
    ]
  },
  likes: {
    title: 'Like Songs', speed: 'Songs liked', rate: 'Likes per minute',
    groups: [
      ['Playlists to check', 'Playlists finished', 'Playlists remaining'],
      ['Songs liked', 'Entries passed over', 'Likes rejected', 'Likes to check']
    ]
  }
};

export function operationStatistics(tool, totals, initial, active) {
  const {speed, groups} = displays[tool];
  const result = {};
  for (const name of groups.flat()) {
    if (totals[name] != null) result[name] = count(totals[name]);
  }
  const completed = (totals[speed] ?? 0) - (initial?.[speed] ?? 0);
  result.speed = active > 0 ? decimal(Math.max(0, completed) * 60000 / active) : '—';
  if (totals.recovered != null) result.recovered = count(totals.recovered);
  if (tool === 'random' && totals['Completed groups'])
    result['Songs per completed group'] = decimal(totals['Songs confirmed'] / totals['Completed groups']);
  if (tool === 'random' && completed > 0 && active > 0 && totals['Songs still to add'] > 0)
    result.estimate = duration(active * totals['Songs still to add'] / completed);
  else if (tool === 'random') result.estimate = '—';
  return result;
}

export function createImportProgress(el, tool = 'import') {
  const display = displays[tool];
  const values = {};
  function metrics(labels) {
    return el('dl', {class:'import-metrics'}, Object.entries(labels).map(([key, title]) =>
      el('div', {}, el('dt', {}, title), values[key] = el('dd', {'data-count':key}, '—'))));
  }
  const state = el('strong');
  const log = el('textarea', {id:tool + '-log', readonly:true, rows:8, spellcheck:'false', wrap:'off'});
  const notice = el('span', {role:'status'});
  const copy = el('button', {type:'button'}, 'Copy entire log');
  const follow = el('button', {type:'button'}, 'Pause scrolling');
  const total = el('small', {class:'muted'});
  const figures = display ? [
    ...display.groups.map(group => metrics(Object.fromEntries(group.map(name => [name, name])))),
    metrics({elapsed:'Elapsed time', active:'Time running', speed:display.rate,
      recovered:'Reads recovered', ...(tool === 'random' ? {estimate:'Estimated time left to add songs'} : {})}),
    el('small', {class:'muted'}, 'Totals include saved work. Speeds use only this run and exclude pauses.')
  ] : [
      metrics({requests:'Names and IDs checked', choices:'Choices needed', artists:'Artists processed',
        artistsLeft:'Known artists left', releases:'Releases read / found', releasesLeft:'Known releases left'}),
      metrics({found:'Distinct songs found', existing:'Already in collection', added:'Songs added',
        waiting:'Waiting to add', created:'Playlists created', average:'Songs per release'}),
      metrics({elapsed:'Elapsed time', active:'Time running', releaseSpeed:'Releases read per minute',
        songSpeed:'Songs added per minute', retry:'Reads awaiting retry', recovered:'Reads recovered'}),
      metrics({deferredNames:'Name-only credits to check', artistsPartial:'Incomplete artist catalogs', links:'Missing release links', missed:'Releases skipped',
        tracks:'Unreadable tracks'}),
      el('small', {class:'muted'}, 'Totals include saved work. Artist and release counts change as the scan progresses. ' +
        'Speeds exclude pauses and earlier runs. Percentages show the share of each type checked so far.')
  ];
  const panel = el('div', {class:'stack import-progress', hidden:true},
    el('div', {class:'card stack'},
      el('div', {class:'row'}, el('h2', {}, (display?.title || 'Add Songs') + ' progress'), state),
      ...figures),
    el('div', {class:'card stack'},
      el('div', {class:'row'}, el('label', {for:log.id}, 'Operation log · local time'), follow, copy, notice),
      log, total));
  const time = new Intl.DateTimeFormat(undefined, {hour:'2-digit', minute:'2-digit', second:'2-digit', hourCycle:'h23'});
  let ended, waiting, chunks, lines, pending, saved, following, timer, start, pausedAt, pausedTime, initial, job;
  function show() {
    const now = ended ?? performance.now();
    const active = (pausedAt ?? now) - start - pausedTime;
    const counters = {elapsed: duration(now - start), active: duration(active),
      ...(display ? operationStatistics(tool, job, initial, active) : job && importStatistics(job, initial, active))};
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
      initial = pausedAt = ended = null;
      waiting = false;
      job = display ? {recovered:0} : null;
      saved = pausedTime = 0;
      start = performance.now();
      panel.hidden = false;
      state.textContent = 'Running';
      notice.textContent = log.value = '';
      for (const field of Object.values(values)) field.textContent = '—';
      if (display) {
        const first = title === 'Check pending subscriptions' ? 'Profiles remaining' : display.groups[0][0];
        values[first].textContent = 'Counting…';
      }
      timer = setInterval(show, 500);
      record(title);
      followLog(true);
      panel.scrollIntoView({block:'start'});
    },
    update(facts) {
      if (!display) return;
      if (Object.hasOwn(facts, display.speed)) initial ??= {...facts};
      Object.assign(job, facts);
    },
    recovered() {
      if (display) job.recovered++;
    },
    wait(value) {
      waiting = value;
      if (pausedAt == null) state.textContent = waiting ? 'Waiting' : 'Running';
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
      state.textContent = paused ? 'Paused' : waiting ? 'Waiting' : 'Running';
      record(state.textContent);
      show();
    },
    summary() {
      if (!display || !job) return '';
      if (tool === 'random' && job['Songs confirmed'] != null && job['Songs requested'] != null) {
        const pending = job['Songs awaiting a check'];
        return ' Music confirmed ' + count(job['Songs confirmed']) + ' of ' + count(job['Songs requested']) +
          ' requested songs.' + (pending ? ' Check the last ' + count(pending) + (pending === 1 ? ' song.' : ' songs.') : '');
      }
      if (tool === 'artists' && job['Profiles processed'] != null)
        return ' MMRPGS processed ' + count(job['Profiles processed']) + ' profiles. ' + count(job['Profiles remaining']) +
          ' remain. Check the list for unconfirmed subscriptions.';
      if (tool === 'duplicates' && job['Repeated songs found'] != null)
        return ' Music removed ' + count(job['Extra entries removed']) +
          ' extra entries. Review any unconfirmed removals below.';
      if (tool === 'likes' && job['Songs liked'] != null)
        return ' Music accepted ' + count(job['Songs liked']) + ' Likes and rejected ' + count(job['Likes rejected']) +
          '.' + (job['Likes to check'] ? ' See Likes to check for unconfirmed requests.' : '');
      return '';
    },
    finish(error, message) {
      ended = performance.now();
      clearInterval(timer);
      state.textContent = error ? 'Stopped' : 'Finished';
      for (const field of Object.values(values)) if (field.textContent === 'Counting…') field.textContent = '—';
      const last = message || error?.message || 'Run ended.';
      if (!lines.at(-1)?.endsWith('  ' + last)) record(last);
      show();
      timer = null;
    }
  };
}
