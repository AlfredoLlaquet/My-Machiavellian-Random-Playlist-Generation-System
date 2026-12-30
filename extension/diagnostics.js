// Construct a short report from known fields. Never record request bodies,
// raw replies, URLs, artist searches, playlist names or general progress text.
import {messages, warningMessages, operationNames, localCalls, counterNames} from './report-messages.js';
import {editProblem, failedRead} from './connection.js';

const routes = new Set(['browse', 'search', 'player', 'music/get_queue', 'playlist/create', 'browse/edit_playlist',
  'like/like', 'subscription/subscribe']);
const sources = /\b(?:app|music|actions|playlist-check|ratings|albums|imports|artist-search|collection|connection|diagnostics|cores)\.js:\d{1,6}(?::\d{1,5})?\b/g;
const errorTypes = new Set(['Error','TypeError','RangeError','SyntaxError','ReferenceError','AbortError',
  'NetworkError','NotAllowedError','TimeoutError','SecurityError','InvalidStateError','DataError']);
const helperErrors = new Set(['ValueError','TypeError','OperationalError','DatabaseError','IntegrityError',
  'ProgrammingError','InterfaceError','InternalError','DataError','NotSupportedError','OSError',
  'FileNotFoundError','FileExistsError','PermissionError','IsADirectoryError','NotADirectoryError',
  'BlockingIOError','OverflowError','RecursionError','UnicodeError','JSONDecodeError','KeyError','IndexError']);
const helperSource = /^(?:host|database|albums|actions|imports)\.py:\d{1,6}$/;
const tools = new Set(['Collection','Add Songs','Random Songs','List Artists','Delete Duplicates','Like Songs']);
const platforms = new Set(['freebsd','openbsd','linux','win','mac','android']);
const outcomes = new Set(['In progress','In progress with warnings','Stopping','Stopped','Stopped with warnings','Finished with warnings','Failed']);
const version = value => typeof value === 'string' && /^[0-9]{1,5}(?:\.[0-9]{1,5}){0,3}$/.test(value) ? value : 'unknown';
const http = number => Number.isInteger(number) && number >= 100 && number < 600 ? 'HTTP ' + number : '';
const count = n => Number.isSafeInteger(n) && n >= 0;
const maximumBytes = 98304;
const encoder = new TextEncoder();
const byteLength = text => encoder.encode(text).length;
const heading = 'MMRPGS diagnostic report';
const unknownWarning = 'A warning was recorded. Its wording was omitted to protect private information.';
const omittedReport = 'MMRPGS could not verify the contents of the older report. The saved copy is unchanged.';
const describe = value => value === undefined ? 'missing' : value === null ? 'null' :
  Array.isArray(value) ? 'array of ' + value.length : typeof value;

// Only inspect the containers that can lead to lists. Never walk the songs
// themselves or collect the names of fields supplied by the site.
function describeLists(contents, fields) {
  const pending = [contents];
  for (let visited = 0; pending.length && visited < 32; visited++) {
    const node = pending.shift();
    if (!node || typeof node !== 'object') continue;
    for (const key of ['gridRenderer', 'musicShelfRenderer', 'musicPlaylistShelfRenderer']) {
      if (!(key in node)) continue;
      const entries = key === 'gridRenderer' ? 'items' : 'contents';
      fields.push(key + ' (' + entries + ' ' + describe(node[key]?.[entries]) + ')');
    }
    if (Array.isArray(node)) pending.push(...node.slice(0, 8));
    else for (const key of ['singleColumnBrowseResultsRenderer','twoColumnBrowseResultsRenderer','tabbedSearchResultsRenderer',
      'tabs','tabRenderer','content','secondaryContents','sectionListRenderer','contents']) {
      if (key in node) pending.push(node[key]);
    }
  }
}

// Inspect the list containers before checking their fields. An omitted list
// and an empty array have different meanings when discovering playlists.
export function describeReply(json) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return describe(json);
  const fields = [];
  if (json.status !== undefined) fields.push('status ' + (
    ['STATUS_SUCCEEDED','STATUS_FAILED','STATUS_ERROR'].includes(json.status) ? json.status : 'unrecognized'));
  for (const key of ['contents','queueDatas','header','alerts','error','playlistEditResults','actions','playabilityStatus']) {
    if (key in json) fields.push(key + ' ' + describe(json[key]));
  }
  if (json.contents) describeLists(json.contents, fields);
  if ('playlistId' in json) fields.push('playlistId ' + describe(json.playlistId));
  const continuation = json.continuationContents;
  if (continuation && typeof continuation === 'object') {
    const types = ['gridContinuation','musicShelfContinuation','musicPlaylistShelfContinuation'];
    if (!types.some(key => key in continuation)) fields.push('continuationContents without a recognized list');
    for (const type of types) {
      if (!(type in continuation)) continue;
      const container = continuation[type];
      fields.push(type + ' (' + ['items','contents','continuations'].map(key =>
        key + ' ' + describe(container?.[key])).join(', ') + ')');
    }
  } else if ('continuationContents' in json) fields.push('continuationContents ' + describe(continuation));

  for (const key of ['onResponseReceivedActions','onResponseReceivedEndpoints','onResponseReceivedCommands']) {
    if (!(key in json)) continue;
    const actions = json[key];
    fields.push(key + ' ' + describe(actions));
    if (!Array.isArray(actions)) continue;
    for (const item of actions.slice(0,5)) {
      const append = item?.appendContinuationItemsAction;
      if (append) fields.push('appendContinuationItemsAction (continuationItems ' +
        describe(append.continuationItems) + ', targetId ' + describe(append.targetId) + ')');
      if (item?.reloadContinuationItemsCommand)
        fields.push('reloadContinuationItemsCommand (continuationItems ' +
          describe(item.reloadContinuationItemsCommand.continuationItems) + ')');
    }
  }
  if (!fields.length) fields.push(Object.keys(json).length ? 'No recognized result fields' : 'Empty object');
  let summary = '';
  for (const field of fields) {
    if (summary.length + field.length > 875) return summary + ', more fields omitted';
    summary += (summary ? ', ' : '') + field;
  }
  return summary;
}

function musicOperation(endpoint, body, options) {
  if (!routes.has(endpoint)) return 'Unrecognized operation';
  if (options?.continuation || body?.continuation) return endpoint + ' (next page)';
  if (endpoint === 'browse') {
    const id = typeof body?.browseId === 'string' ? body.browseId : '';
    if (id === 'FEmusic_liked_playlists') return 'browse (playlist list)';
    if (id.startsWith('VL')) return 'browse (playlist)';
    if (id.startsWith('MPRE')) return 'browse (album)';
    return 'browse (artist or catalog)';
  }
  if (endpoint === 'browse/edit_playlist' && Array.isArray(body?.actions)) {
    const action = body.actions[0]?.action;
    const label = action === 'ACTION_REMOVE_VIDEO' ? 'removals' : action === 'ACTION_ADD_VIDEO' ? 'additions' : 'edits';
    return endpoint + ' (' + body.actions.length + ' ' + label + ')';
  }
  return endpoint;
}

function errorDetails(reason) {
  if (!reason) return [];
  const details = [];
  const helper = reason.diagnostic;
  if (helper) {
    // The local helper sends the name and line of its own Python module.
    if (helperErrors.has(helper.type)) details.push(helper.type);
    if (typeof helper.source === 'string' && helperSource.test(helper.source)) details.push(helper.source);
    if (count(helper.sqlite)) details.push('SQLite error ' + helper.sqlite);
    if (count(helper.system)) details.push('System error ' + helper.system);
    if (messages.has(helper.explanation)) details.push(helper.explanation);
  }
  if (messages.has(reason.message) && !details.includes(reason.message)) details.push(reason.message);
  if (localCalls.has(reason.nativeOperation)) details.push('Local request that failed: ' + reason.nativeOperation);
  if (typeof reason.message === 'string') {
    if (/^Close the dashboard and run python3\.11 native\/install\.py in the extracted MMRPGS-[0-9.]+ folder\. Then open MMRPGS again\.$/.test(reason.message))
      details.push('The extension and helper versions did not match.');
    if (/^YouTube Music requested a long wait\. Resume the interrupted operation in \d+ minutes\.$/.test(reason.message))
      details.push('The requested wait exceeded the automatic retry period.');
  }
  if (reason.metadata?.timeout || reason.name === 'TimeoutError') details.push('Music did not reply in time.');
  if (reason.metadata?.network || reason.name === 'NetworkError') details.push('Firefox could not reach YouTube Music.');
  if (http(reason.httpStatus)) details.push(http(reason.httpStatus));
  if (reason.metadata?.invalidJson) details.push('Music returned a response that could not be decoded as JSON.');
  if (reason.unsent) details.push('The request was not sent.');
  if (reason.fatal && !reason.retryCatalog) details.push('The current session could not continue.');
  if (!details.length) details.push((errorTypes.has(reason.name) ? reason.name : 'Error') +
    '. The original wording was omitted to avoid sharing private information.');
  const frames = typeof reason.stack === 'string' && reason.stack.match(sources)?.slice(0,4);
  if (frames?.length) details.push('Extension source lines: ' + frames.join(', '));
  return details;
}

function addCounts(counters, facts) {
  for (const [label, value] of Object.entries(facts || {})) {
    if (count(value) && counterNames.has(label)) counters.set(label, value);
  }
}
function lines(counters) {
  return [...counters].map(([label, value]) => label + ': ' + value);
}

// Backups can carry reports and library warnings written by an older
// extension. Check them again before sharing, without editing the backup.
const replyTypes = /^(?:missing|null|array of \d{1,10}|object|boolean|number|string|undefined|symbol|bigint|function)$/;
const replyFields = new Set(['contents','queueDatas','header','alerts','error','playlistEditResults','actions',
  'playabilityStatus','playlistId','continuationContents','onResponseReceivedActions',
  'onResponseReceivedEndpoints','onResponseReceivedCommands','items','continuations','continuationItems','targetId']);
const replyPhrases = new Set(['Not sent','Failed','Canceled','Unreadable JSON','Empty object','No recognized result fields',
  'continuationContents without a recognized list','more fields omitted','status STATUS_SUCCEEDED',
  'status STATUS_FAILED','status STATUS_ERROR','status unrecognized']);
function knownRequest(line) {
  const [number, operation, attempt, ...rest] = line.split(' · ');
  if (!/^#\d{1,16}$/.test(number) || !/^attempt \d{1,16}$/.test(attempt)) return false;
  if (!routes.has(operation?.replace(/ \(next page\)$/, '')) &&
      !/^browse \((playlist list|playlist|album|artist or catalog)\)$/.test(operation) &&
      !/^browse\/edit_playlist \(\d{1,10} (additions|removals|edits)\)$/.test(operation) &&
      operation !== 'Unrecognized operation') return false;
  if (/^HTTP [1-5]\d\d$/.test(rest[0])) rest.shift();
  if (rest.length !== 2 || !/^\d{1,16} ms$/.test(rest[0])) return false;
  return rest[1].split(', ').every(part => {
    if (replyPhrases.has(part) || replyTypes.test(part)) return true;
    const field = part.replace(/^(?:musicPlaylistShelfRenderer|musicShelfRenderer|gridRenderer|musicPlaylistShelfContinuation|musicShelfContinuation|gridContinuation|appendContinuationItemsAction|reloadContinuationItemsCommand) \(/, '').replace(/\)$/, '');
    const space = field.indexOf(' ');
    return replyFields.has(field.slice(0, space)) && replyTypes.test(field.slice(space+1));
  });
}
const detailPhrases = new Set(['Music returned a response that could not be decoded as JSON.',
  'Music did not reply in time.', 'Firefox could not reach YouTube Music.',
  'The extension and helper versions did not match.', 'The requested wait exceeded the automatic retry period.',
  'The request was not sent.', 'The current session could not continue.']);
function knownDetail(line) {
  if (line.startsWith('#')) return knownRequest(line);
  if (line.startsWith('Extension source lines: ')) {
    const frames = line.match(sources);
    return frames?.length <= 4 && line === 'Extension source lines: ' + frames.join(', ');
  }
  if (line.endsWith('. The original wording was omitted to avoid sharing private information.'))
    return errorTypes.has(line.slice(0, line.indexOf('.'))) &&
      line === line.split('.')[0] + '. The original wording was omitted to avoid sharing private information.';
  return messages.has(line) || detailPhrases.has(line) || helperErrors.has(line) || helperSource.test(line) ||
    /^HTTP [1-5]\d\d$/.test(line) || /^(SQLite|System) error \d{1,16}$/.test(line);
}
function previousRead(value) {
  if (typeof value !== 'string' || value.length > 2000) return '';
  return value.split('\n').filter(knownDetail).join('\n');
}
const reportPhrases = new Set(['',heading,'Error','Latest Music request at the time of this warning',
  'Music request that caused this warning', omittedReport,
  'Original library read before resuming','Original Add Songs read before resuming',
  'Additional warning types were counted but omitted.',
  'Last failed Music request','Most recent Music requests, oldest first','Last warning',
  'Only field types, counts and recognized status values are shown for Music replies.',
  'Some details were omitted to keep the report short.', unknownWarning,
  // These labels appeared in reports saved by 3.0.1.
  'MMRPGS could not finish reading a playlist. Resume the refresh to retry unfinished reads.',
  'YouTube Music did not identify an artist for one or more albums.',
  'MMRPGS could not finish reading album credits. Use Read missing album credits in Collection to continue.']);
const delays = new Map([
  ['Wait in seconds','Longest service wait in seconds'],
  ['Retry delay in milliseconds','Longest playlist retry delay in milliseconds'],
  ['Album retry wait (ms)','Longest album retry delay in milliseconds'],
  ['Artist retry wait (ms)','Longest artist retry delay in milliseconds']
]);
const reportCounts = new Set(['Warnings','Music request attempts','Failed attempts','Failed playlist reads',
  ...delays.values()]);
const stages = {
  helper:'Checking the local helper', collection:'Using the saved collection', refresh:'Refreshing playlists',
  imports:'Reading artists or updating the collection', albums:'Reading album credits',
  actions:'Using saved songs', diagnostics:'Reading the saved report', dashboard:'Opening the dashboard',
  starting:'Starting the operation', verification:'Comparing the playlist with the saved selection',
  library:'Finding playlists', playlist:'Reading a playlist', artist:'Reading an artist or release',
  'music/get_queue':'Checking song ratings', player:'Checking playback', 'playlist/create':'Creating a playlist', 'browse/edit_playlist':'Updating a playlist',
  'like/like':'Sending a Like', 'subscription/subscribe':'Subscribing to an artist'
};
function knownLine(line) {
  if (reportPhrases.has(line) || warningMessages.has(line) || knownDetail(line)) return true;
  if (/^(?:Started \(UTC\): |Recorded \(UTC\): )\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(line) ||
      /^Warning at \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z \(occurrences: \d{1,16}\)$/.test(line)) return true;
  const split = line.indexOf(': ');
  if (split < 0) return false;
  const key = line.slice(0,split), value = line.slice(split+2);
  if (counterNames.has(key) || reportCounts.has(key)) return /^\d{1,16}$/.test(value) && count(Number(value));
  if (key === 'Last local operation') return localCalls.has(value) || ['albums.pending','albums.save'].includes(value);
  if (key === 'Local request that failed') return localCalls.has(value);
  if (key === 'Waiting for') {
    const match = /^(.+) for (\d{1,12}) seconds$/.exec(value);
    return match && (localCalls.has(match[1]) || routes.has(match[1]));
  }
  if (key === 'Version' || key === 'Firefox') return value === version(value);
  if (key === 'Platform') return platforms.has(value) || value === 'other';
  if (key === 'Stage') return Object.values(stages).includes(value);
  if (key === 'Tool') return tools.has(value) || value === 'MMRPGS';
  if (key === 'Operation') return operationNames.has(value) || value === 'Unrecognized operation';
  return key === 'Result' && outcomes.has(value);
}
export function checkedReport(text) {
  if (typeof text !== 'string' || !text.startsWith(heading + '\n') || text.length > maximumBytes ||
      byteLength(text) > maximumBytes) return '';
  const rows = text.split('\n').filter(knownLine);
  return rows.some(line => line && line !== heading) ? rows.join('\n') : heading + '\n' + omittedReport + '\n';
}

function musicStage(operation, stage) {
  if (operation === 'browse (playlist list)') return stages.library;
  if (operation === 'browse (playlist)') return stages.playlist;
  if (operation === 'browse (album)') return stages.albums;
  if (operation === 'browse (artist or catalog)' || operation === 'search') return stages.artist;
  if (operation.startsWith('browse/edit_playlist')) return stages['browse/edit_playlist'];
  return stages[operation] || stage;
}

function warningLines(entry, label) {
  const rows = ['', label, entry.description, 'Stage: ' + entry.stage, ...entry.details];
  if (entry.earlierDiscovery) rows.push('Original library read before resuming\n' + entry.earlierDiscovery);
  if (entry.failedRequest) rows.push('Music request that caused this warning\n' + entry.failedRequest);
  else if (entry.reply) rows.push('Latest Music request at the time of this warning\n' + entry.reply);
  return rows.concat(lines(entry.counts));
}

// Keep the first occurrence of every recognized warning and the last
// occurrence if it changed. Repeated failures do not grow the report.
export function createReport(tool, operation, environment) {
  const started = new Date();
  const totals = new Map(), recent = [], warnings = new Map(), pending = new Set();
  const replies = new WeakMap();
  // Several album reads can be in flight. Another reply may arrive before
  // the failed read finishes saving its status and recording a warning.
  const failedRequests = new WeakMap();
  let requests = 0, failures = 0, warningCount = 0, lastDatabaseCall = '', lastFailure = '';
  let stage = operation === 'Connect to the collection' ? stages.dashboard : stages.starting;
  let lastWarning, earlierArtistRead;
  const time = () => new Date().toISOString();
  function waitingFor(name) {
    const task = {name, since:Date.now()};
    pending.add(task);
    return () => pending.delete(task);
  }
  function rememberDelays(facts) {
    for (const [source,label] of delays) {
      const delay = facts?.[source];
      if (count(delay) && delay > (totals.get(label) || 0)) totals.set(label,delay);
    }
  }
  return {
    get warnings() {return warningCount;},
    get firstWarning() {return warnings.values().next().value?.description || '';},
    progress(facts) {
      addCounts(totals, facts);
      if (count(facts?.['Songs expected in the playlist']) || count(facts?.['Playlist entries reported by Music']))
        stage = stages.verification;
      rememberDelays(facts);
      if (warningMessages.has(facts?.earlierArtistRead) && warningMessages.has(facts.earlierArtistError))
        earlierArtistRead = [facts.earlierArtistRead, facts.earlierArtistError];
    },
    database(op, track = false, refreshing = false) {
      if (localCalls.has(op)) {
        if (!refreshing) {
          lastDatabaseCall = op;
          stage = stages[op.split('.')[0]];
        }
        if (track) return waitingFor(op);
      }
    },
    sending(endpoint) {
      if (routes.has(endpoint)) return waitingFor(endpoint);
    },
    rejected(reply, error) {
      const request = replies.get(reply);
      if (!request) return;
      failedRequests.set(error, request);
      if (!request.failed) {
        request.failed = true;
        lastFailure = request.note;
        failures++;
      }
    },
    music(endpoint, body, options, retry, elapsed, reply, error) {
      const metadata = (reply || error)?.metadata;
      const status = http(metadata?.status) || http(error?.httpStatus);
      const canceled = error?.canceled && !error.uncertain;
      const result = error ? (error.unsent ? 'Not sent' : canceled ? 'Canceled' : metadata?.invalidJson ? 'Unreadable JSON' : 'Failed') :
        describeReply(reply?.result);
      const operation = musicOperation(endpoint,body,options);
      stage = musicStage(operation, stage);
      const attempt = endpoint === 'search' && [1,2,3].includes(options?.artistAttempt) ?
        options.artistAttempt : count(retry) ? retry + 1 : 1;
      const note = [
        '#' + (++requests), operation, 'attempt ' + attempt,
        status, (count(elapsed) ? elapsed : 0) + ' ms', result
      ].filter(Boolean).join(' · ');
      recent.push(note);
      if (recent.length > 6) recent.shift();
      const failed = !canceled && Boolean(error || failedRead(reply?.result) || (options?.write && editProblem(reply?.result)));
      if (reply?.result && typeof reply.result === 'object') replies.set(reply.result, {note, stage, failed});
      if (failed) {
        failures++;
        lastFailure = note;
        if (error && typeof error === 'object') failedRequests.set(error, {note, stage});
      }
    },
    discoveryDetails(reason) {
      return [...errorDetails(reason), failedRequests.get(reason)?.note || recent.at(-1)].filter(Boolean).join('\n').slice(0,2000);
    },
    warn(description, facts, reason, earlierDiscovery) {
      warningCount++;
      if (!warningMessages.has(description)) description = unknownWarning;
      rememberDelays(facts);
      const counts = new Map();
      addCounts(counts, facts);
      const request = failedRequests.get(reason);
      // Keep the reason and request for each of the three name lookups.
      // Other warnings retain their original grouping across the operation.
      const attempt = counts.get('Artist search attempt');
      const key = [1,2,3].includes(attempt) ? [description, attempt,
        messages.has(reason?.message) ? reason.message : ''].join('/') : description;
      lastWarning = {key, description, stage:request?.stage || stage, when:time(), counts, occurrences:1, failedRequest:request?.note,
        details:errorDetails(reason), reply:recent.at(-1), earlierDiscovery:previousRead(earlierDiscovery)};
      const first = warnings.get(key);
      if (first) first.occurrences++;
      else warnings.set(key, lastWarning);
    },
    render(outcome, reason) {
      const {app, firefox, os} = environment || {};
      const report = [
        heading,
        'Version: ' + version(app),
        'Firefox: ' + version(firefox),
        'Platform: ' + (platforms.has(os) ? os : 'other'),
        'Tool: ' + (tools.has(tool) ? tool : 'MMRPGS'),
        'Operation: ' + (operationNames.has(operation) ? operation : 'Unrecognized operation'),
        'Started (UTC): ' + started.toISOString(),
        'Recorded (UTC): ' + time(),
        'Result: ' + (outcomes.has(outcome) ? outcome : 'Failed'),
        'Stage: ' + stage,
        'Warnings: ' + warningCount,
        'Music request attempts: ' + requests,
        'Failed attempts: ' + failures,
        ...lines(totals)
      ];
      if (lastDatabaseCall) report.push('Last local operation: ' + lastDatabaseCall);
      for (const {name, since} of [...pending].slice(0, 6))
        report.push('Waiting for: ' + name + ' for ' + Math.max(0, Math.floor((Date.now() - since) / 1000)) + ' seconds');
      if (reason) report.push('', 'Error', ...errorDetails(reason));
      if (earlierArtistRead) report.push('', 'Original Add Songs read before resuming', ...earlierArtistRead);
      const end = [];
      if (lastWarning && lastWarning !== warnings.get(lastWarning.key))
        end.push(...warningLines(lastWarning, 'Last warning'));
      if (lastFailure && !recent.includes(lastFailure)) end.push('', 'Last failed Music request', lastFailure);
      if (recent.length) end.push('', 'Most recent Music requests, oldest first', ...recent);
      end.push('', 'Only field types, counts and recognized status values are shown for Music replies.', '');
      // Reserve space for the result, the last failure and recent requests.
      // Trim optional details evenly if many distinct warnings occurred.
      const available = maximumBytes - byteLength([...report,...end].join('\n')) - 80;
      const limit = Math.floor(available / Math.max(1,warnings.size));
      let shortened = false;
      for (const entry of warnings.values()) {
        let remaining = limit;
        const label = 'Warning at ' + entry.when + ' (occurrences: ' + entry.occurrences + ')';
        for (const line of warningLines(entry, label)) {
          const bytes = byteLength(line) + 1;
          if (bytes <= remaining) {
            report.push(line);
            remaining -= bytes;
          } else shortened = true;
        }
      }
      if (shortened) report.push('Some details were omitted to keep the report short.');
      return [...report,...end].join('\n');
    }
  };
}
