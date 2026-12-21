// A playlist retry can introduce another album. Keep the queue in SQLite so
// a late playlist and a restarted dashboard both pick up the same work.
import {makeCollectionArtistsCore, makeCollectionImporterCore} from './cores.js';
import {hasErrorAlert} from './connection.js';

const {parseAlbum} = makeCollectionArtistsCore({});
const {find} = makeCollectionImporterCore({});
const format = n => n.toLocaleString('en-US');
const now = ui => ui.now?.() ?? Date.now();
const explanations = {
  unavailable:'YouTube Music did not make an album available.',
  unidentified:'YouTube Music did not identify an artist for an album.',
  malformed:'YouTube Music returned an incomplete album page.',
  temporary:'MMRPGS could not finish reading an album.'
};

function albumCredit(page) {
  if (hasErrorAlert(page?.alerts))
    return {outcome:'unavailable'};
  const {artist, various} = parseAlbum(page);
  if (various) return {outcome:'compilation'};
  if (artist?.name?.trim()) return {outcome:'saved', artist};
  // A recognizable album without a credited artist is a possible final
  // answer. A missing or ambiguous header is not a usable response.
  const headers = root => [...find(root, 'musicResponsiveHeaderRenderer'), ...find(root, 'musicDetailHeaderRenderer')];
  let candidates = headers(page?.header);
  if (!candidates.length) candidates = headers(page?.contents);
  if (candidates.length !== 1 || !candidates[0] || typeof candidates[0] !== 'object' ||
      Array.isArray(candidates[0])) throw new Error('YouTube Music returned an incomplete album page.');
  return {outcome:'unidentified'};
}

function counts(state) {
  return {
    'Albums processed':state.processed,
    'Albums remaining':state.remaining,
    'Albums saved':state.saved,
    'Albums recovered':state.recovered,
    'Album attempts':state.attempts,
    'Unavailable albums':state.unavailable,
    'Albums without an identifiable artist':state.unidentified,
    'Compilations':state.compilations,
    'Album retries exhausted':state.failed
  };
}

async function readAlbum(ui, state, task) {
  let result, failure, delay = 0;
  try {
    // A mislabeled album link must never turn a credit request into a
    // library, playlist or artist lookup.
    if (!/^[\w-]+$/.test(task.id) || /^(?:VL|FE|(?:MPLA)?UC)/.test(task.id))
      throw Object.assign(new Error('The saved link does not identify a Music album.'), {unsent:true, invalidAlbum:true});
    const page = await ui.post('browse', {browseId:task.id}, {managedRetry:true});
    try { result = albumCredit(page); }
    catch (error) { failure = error; result = {reason:'malformed'}; }
  } catch (error) {
    if (error.fatal || error.canceled || error.httpStatus === 401) throw error;
    failure = error;
    result = error.invalidAlbum || [403,404,410].includes(error.httpStatus) ? {outcome:'unavailable'} : {reason:'temporary'};
  }
  const warning = result.reason || result.outcome;
  if (result.reason) {
    const wait = [2000,10000][task.attempt];
    if (wait) {
      delay = Math.round(wait * (1 + (ui.random?.() ?? Math.random()) / 5));
      result.due = now(ui) + delay;
    }
  }
  if (explanations[warning]) {
    const next = delay ? 'MMRPGS will try again automatically.' :
      result.reason ? 'The album stays on the retry list.' : 'MMRPGS skipped that album and kept any earlier credit.';
    ui.warn?.(explanations[warning], {...counts(state), 'Album retry wait (ms)':delay}, failure, undefined,
      explanations[warning] + ' ' + next + ' No action is needed while MMRPGS works.');
  }
  return {...task, ...result};
}

function summary(state) {
  const text = ['Saved credits for ' + format(state.saved) + (state.saved === 1 ? ' album.' : ' albums.')];
  if (state.recovered) text.push('That includes ' + format(state.recovered) + ' saved on retry.');
  if (state.unavailable) text.push(format(state.unavailable) +
    (state.unavailable === 1 ? ' album was unavailable.' : ' albums were unavailable.'));
  if (state.unidentified) text.push('Music did not identify an artist for ' + format(state.unidentified) +
    (state.unidentified === 1 ? ' album.' : ' albums.'));
  if (state.skipped) text.push('MMRPGS skipped those lookups and kept any earlier credits.');
  if (state.remaining) text.push(format(state.remaining) +
    (state.remaining === 1 ? ' album still needs' : ' albums still need') +
    ' another try. Choose Read missing album credits in Collection.');
  return text.join(' ');
}

export async function albumReader(ui, {job, resume = false} = {}) {
  await ui.checkpoint();
  let state = await ui.db('albums.start', {job, resume, now:now(ui)});
  if (Object.hasOwn(explanations, state.firstReason))
    ui.warn?.(explanations[state.firstReason], counts(state), undefined, undefined,
      explanations[state.firstReason] + ' MMRPGS is continuing the saved album request.');
  ui.progress?.(counts(state));
  async function refresh() {
    state = await ui.db('albums.progress', {session:state.session, now:now(ui)});
    ui.progress?.(counts(state));
    return state;
  }
  async function step() {
    const {batch, session} = state;
    ui.report('Reading album credits. ' + format(state.saved) + ' saved, ' +
      format(state.skipped) + ' skipped, ' + format(state.remaining) + ' left.');
    // Let up to three requests finish together. Save the replies that arrived
    // even if the other workers were canceled or lost the Music session.
    for (let i = 0; i < batch.length; i += 3) {
      await ui.checkpoint();
      const replies = await Promise.allSettled(batch.slice(i, i + 3).map(task => readAlbum(ui, state, task)));
      const results = replies.filter(reply => reply.status === 'fulfilled').map(reply => reply.value);
      if (results.length) {
        state = await ui.db('albums.record', {session, results, now:now(ui)});
        ui.progress?.(counts(state));
      }
      const interrupted = replies.find(reply => reply.status === 'rejected');
      if (interrupted) throw interrupted.reason;
    }
    return state;
  }
  return {step, refresh, status:() => state, summary:() => summary(state)};
}

export async function resolveAlbums(ui) {
  const reader = await albumReader(ui);
  while (true) {
    await ui.checkpoint();
    const {ready, nextDue} = reader.status();
    if (ready) {
      await reader.step();
    } else if (nextDue != null) {
      const delay = Math.max(0, nextDue - now(ui));
      if (delay) {
        ui.progress?.({'Album retry wait (ms)':delay});
        ui.report('MMRPGS will retry album credits in ' + Math.ceil(delay/1000) +
          (delay > 1000 ? ' seconds.' : ' second.') + ' You can pause or cancel while you wait.');
        await ui.delay(delay);
      }
      await reader.refresh();
    } else break;
  }
  ui.report(reader.summary());
  return reader.status();
}
