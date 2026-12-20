// Construct a short report from known fields. Never record request bodies,
// raw replies, URLs, artist searches, playlist names or general progress text.
import {messages} from './report-messages.js';

const routes = new Set(['browse', 'search', 'player', 'playlist/create', 'browse/edit_playlist',
  'like/like', 'subscription/subscribe']);
const sources = /\b(?:app|music|actions|imports|collection|connection|cores)\.js:\d{1,6}(?::\d{1,5})?\b/g;
const errorTypes = new Set(['Error','TypeError','RangeError','SyntaxError','ReferenceError','AbortError',
  'NetworkError','NotAllowedError','TimeoutError','SecurityError','InvalidStateError','DataError']);
const version = value => /^[0-9]{1,5}(?:\.[0-9]{1,5}){0,3}$/.test(value) ? value : 'unknown';
const http = number => Number.isInteger(number) && number >= 100 && number < 600 ? 'HTTP ' + number : '';
const count = n => Number.isSafeInteger(n) && n >= 0;
const describe = value => value === undefined ? 'missing' : value === null ? 'null' :
  Array.isArray(value) ? 'array of ' + value.length : typeof value;

// Inspect the list containers before checking their fields. An omitted list
// and an empty array have different meanings when discovering playlists.
export function describeReply(json) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return describe(json);
  const fields = [];
  if (json.status !== undefined) fields.push('status ' + (
    ['STATUS_SUCCEEDED','STATUS_FAILED','STATUS_ERROR'].includes(json.status) ? json.status : 'unrecognized'));
  for (const key of ['contents','header','alerts','error','playlistEditResults','actions','playabilityStatus']) {
    if (key in json) fields.push(key + ' ' + describe(json[key]));
  }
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
  return fields.join(', ').slice(0,900);
}

function musicOperation(endpoint, body, options) {
  if (!routes.has(endpoint)) return 'Unrecognized operation';
  if (options.continuation || body.continuation) return endpoint + ' (next page)';
  if (endpoint === 'browse') {
    if (body.browseId === 'FEmusic_liked_playlists') return 'browse (playlist list)';
    if (body.browseId?.startsWith('VL')) return 'browse (playlist)';
    if (body.browseId?.startsWith('MPRE')) return 'browse (album)';
    return 'browse (artist or catalog)';
  }
  if (endpoint === 'browse/edit_playlist' && Array.isArray(body.actions)) {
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
    if (/^[A-Za-z]{1,40}Error$/.test(helper.type)) details.push(helper.type);
    if (/^(?:host|database|actions|imports)\.py:\d{1,6}$/.test(helper.source)) details.push(helper.source);
    if (count(helper.sqlite)) details.push('SQLite error ' + helper.sqlite);
    if (count(helper.system)) details.push('System error ' + helper.system);
    if (helper.explanation) details.push(helper.explanation);
  }
  if (messages.has(reason.message)) details.push(reason.message);
  if (http(reason.httpStatus)) details.push(http(reason.httpStatus));
  if (reason.metadata?.invalidJson) details.push('Music returned a response that could not be decoded as JSON.');
  if (reason.unsent) details.push('The request was not sent.');
  if (reason.fatal && !reason.retryCatalog) details.push('The current session could not continue.');
  if (!details.length) details.push((errorTypes.has(reason.name) ? reason.name : 'Error') +
    '. The original wording was omitted to avoid sharing private information.');
  const frames = (reason.stack || '').match?.(sources)?.slice(0,4);
  if (frames?.length) details.push('Extension source lines: ' + frames.join(', '));
  return details;
}

function addCounts(counters, facts) {
  for (const [label, value] of Object.entries(facts || {})) {
    if (count(value) && /^[A-Za-z][A-Za-z0-9 ()-]{0,80}$/.test(label)) counters.set(label, value);
  }
}
function lines(counters) {
  return [...counters].map(([label, value]) => label + ': ' + value);
}

// Callers supply fixed interface labels and numeric counters, never Music data.
// Keep the reply associated with an early warning even after many later requests.
export function createReport(tool, operation, environment) {
  const started = new Date();
  const totals = new Map(), recent = [], warnings = new Map();
  let requests = 0, failures = 0, warningCount = 0, lastDatabaseCall = '', lastFailure = '';
  const time = () => new Date().toISOString();
  return {
    get warnings() {return warningCount;},
    get firstWarning() {return warnings.keys().next().value || '';},
    progress(facts) {addCounts(totals, facts);},
    database(op) {
      if (/^(?:collection|refresh|albums|actions|imports)\.[a-zA-Z]+$/.test(op)) lastDatabaseCall = op;
    },
    music(endpoint, body, options, retry, elapsed, reply, error) {
      const metadata = (reply || error)?.metadata;
      const status = http(metadata?.status) || http(error?.httpStatus);
      const result = error ? (error.unsent ? 'Not sent' : metadata?.invalidJson ? 'Unreadable JSON' : 'Failed') :
        describeReply(reply.result);
      const note = [
        '#' + (++requests), musicOperation(endpoint,body,options), 'attempt ' + (retry + 1),
        status, Math.max(0,elapsed) + ' ms', result
      ].filter(Boolean).join(' · ');
      recent.push(note);
      if (recent.length > 6) recent.shift();
      if (error) {
        failures++;
        lastFailure = note;
      }
    },
    discoveryDetails(reason) {
      return [...errorDetails(reason), recent.at(-1)].filter(Boolean).join('\n').slice(0,2000);
    },
    warn(description, facts, reason, earlierDiscovery) {
      warningCount++;
      if (warnings.has(description)) {
        warnings.get(description).occurrences++;
        return;
      }
      if (warnings.size >= 16) return;
      const counts = new Map();
      addCounts(counts, facts);
      warnings.set(description, {
        when:time(), counts, occurrences:1, details:errorDetails(reason), reply:recent.at(-1),
        earlierDiscovery
      });
    },
    render(outcome, reason) {
      const {app, firefox, os} = environment;
      const report = [
        'MMRPGS diagnostic report',
        'Version: ' + version(app),
        'Firefox: ' + version(firefox),
        'Platform: ' + (['freebsd','openbsd','linux','win','mac','android'].includes(os) ? os : 'other'),
        'Tool: ' + tool,
        'Operation: ' + operation,
        'Started (UTC): ' + started.toISOString(),
        'Recorded (UTC): ' + time(),
        'Result: ' + outcome,
        'Warnings: ' + warningCount,
        'Music request attempts: ' + requests,
        'Failed attempts: ' + failures,
        ...lines(totals)
      ];
      if (lastDatabaseCall) report.push('Last local operation: ' + lastDatabaseCall);
      if (reason) report.push('', 'Error', ...errorDetails(reason));
      for (const [description,entry] of warnings) {
        report.push('', 'Warning at ' + entry.when + ' (occurrences: ' + entry.occurrences + ')',
          description, ...lines(entry.counts), ...entry.details);
        if (entry.reply) report.push('Latest Music request at the time of this warning', entry.reply);
        if (entry.earlierDiscovery) report.push('Original library read before resuming', entry.earlierDiscovery);
      }
      if (warningCount > [...warnings.values()].reduce((sum,w) => sum + w.occurrences,0))
        report.push('Additional warning types were counted but omitted.');
      if (lastFailure && !recent.includes(lastFailure)) report.push('', 'Last failed Music request', lastFailure);
      if (recent.length) report.push('', 'Most recent Music requests, oldest first', ...recent);
      report.push('', 'Only field types, counts and recognized status values are shown for Music replies.', '');
      return report.join('\n');
    }
  };
}
