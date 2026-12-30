// Random Songs asks for the signed-in account's ratings in the same groups
// it is about to send. A missing rating leaves the song and its saved copies alone.
import { makeCollectionLikesCore, makeCollectionSamplerCore } from './cores.js';
import { failedRead } from './connection.js';

const likes = makeCollectionLikesCore({});
const sampler = makeCollectionSamplerCore({});
const states = new Map([['LIKE', 'like'], ['DISLIKE', 'dislike'], ['INDIFFERENT', 'unrated']]);

export function queueRatings(reply, ids) {
  const requested = new Set(ids);
  const found = new Map();
  for (const data of reply.queueDatas) {
    const content = data?.content;
    const row = content?.playlistPanelVideoRenderer ??
      content?.playlistPanelVideoWrapperRenderer?.primaryRenderer?.playlistPanelVideoRenderer;
    const id = row?.videoId;
    if (!requested.has(id)) continue;
    // Match by video ID. Music can skip a row or supply a second version
    // of the recording alongside the one that was requested.
    const values = found.get(id) ?? new Set();
    found.set(id, values);
    if (states.has(row.likeStatus)) values.add(states.get(row.likeStatus));
    const buttons = likes.ratingOf(row, id);
    if (buttons & 1) values.add('unrated');
    if (buttons & 2) values.add('like');
    if (buttons & 4) values.add('dislike');

    const items = row.menu?.menuRenderer?.items;
    if (!Array.isArray(items)) continue;
    for (const item of items) {
      const toggle = item?.toggleMenuServiceItemRenderer;
      if (!toggle || toggle.isDisabled) continue;
      const normal = toggle.defaultServiceEndpoint?.likeEndpoint;
      const toggled = toggle.toggledServiceEndpoint?.likeEndpoint;
      if ([normal, toggled].some(action => action?.target?.playlistId ||
          (action?.target?.videoId && action.target.videoId !== id))) continue;
      // The visible action describes the next click. Only an offer to
      // remove a rating tells us which rating the other action restores.
      const [next, restore] = toggle.isToggled === true ? [toggled, normal] : [normal, toggled];
      if (next?.status === 'INDIFFERENT' && ['LIKE','DISLIKE'].includes(restore?.status))
        values.add(states.get(restore.status));
    }
  }
  const ratings = [];
  for (const [id, values] of found)
    if (values.size === 1) ratings.push({ id, rating: [...values][0] });
  return ratings;
}

function mustStop(error) {
  return error.fatal || error.canceled || error.httpStatus === 401;
}

export async function playback(ui, id) {
  try {
    const reply = await ui.post('player', { videoId: id });
    if (failedRead(reply)) throw Error('YouTube Music reported a problem checking playback.');
    if (reply?.videoDetails?.videoId && reply.videoDetails.videoId !== id)
      throw Error('YouTube Music returned playback information for a different song.');
    return sampler.playbackStatus(reply);
  } catch (error) {
    if (mustStop(error) || error.message?.startsWith('YouTube Music blocked the playback checks.')) throw error;
    ui.warn?.('Random Songs could not check a song. It will look for a replacement.', {}, error);
    return null;
  }
}

// A failure here must not put playlist creation on a retry schedule.
// The next run can try ratings again, including after a restart.
async function readRatings(ui, ids, run, summary) {
  if (!ids.length) return [];
  await ui.checkpoint();
  let ratings = [];
  if (!run.unavailable) {
    ui.report('Checking current ratings for ' + ids.length + (ids.length === 1 ? ' song…' : ' songs…'));
    try {
      const reply = await ui.post('music/get_queue', { videoIds: ids });
      if (failedRead(reply)) throw Error('YouTube Music reported a problem checking ratings.');
      if (!Array.isArray(reply?.queueDatas)) throw Error('YouTube Music did not return a list of songs.');
      ratings = queueRatings(reply, ids);
    } catch (error) {
      if (mustStop(error)) throw error;
      run.unavailable = true;
      ui.warn?.('YouTube Music did not return ratings. Random Songs will finish this run using the saved choices.', {}, error);
    }
    await ui.checkpoint();
    if (ratings.length) await ui.db('actions.sampleRatings', { ratings });
  }
  summary.read += ratings.length;
  summary.unknown += ids.length - ratings.length;
  ui.progress?.({ 'Ratings read': summary.read, 'Songs without a clear rating': summary.unknown });
  ui.record?.('Read ' + ratings.length + ' ratings. Kept the saved ratings for ' + (ids.length - ratings.length) + ' songs.');
  const known = new Map(ratings.map(row => [row.id, row.rating]));
  return ids.filter(id => known.has(id) ? known.get(id) === 'dislike' : run.savedDislikes.has(id));
}

export function ratingRun() {
  return { excluded: new Set(), savedDislikes: new Set(), unavailable: false };
}

// The prefix has been verified on Music. Leave those songs and all later
// groups in place when drawing replacements for this group.
export async function prepareBatch(ui, job, start, run) {
  const summary = { requested: job.ids.length, disliked: 0, failedChecks: 0, rejected: 0,
    read: 0, unknown: 0, replacements: 0, ...job.summary };
  let end = start, batch;
  const replacements = new Set();
  for (const id of job.dislikes || []) run.savedDislikes.add(id);
  do {
    batch = job.ids.slice(end, end + 50);
    end += batch.length;
    ui.report('Preparing songs ' + (end - batch.length + 1) + ' through ' + end + ' of ' + summary.requested + ' requested.');
    let pending = batch;
    for (let pass = 0; ; pass++) {
      const disliked = await readRatings(ui, pending, run, summary);
      summary.disliked += disliked.length;
      for (const id of disliked) {
        run.excluded.add(id);
        ui.record?.('Skipped a disliked song (' + id + ').');
      }
      const vacancies = batch.filter(id => run.excluded.has(id)).length;
      if (!vacancies) break;
      ui.progress?.({ 'Disliked songs skipped': summary.disliked });
      // Never chase an entire collection of dislikes for the last place.
      // Three groups of new candidates are enough. Keep the others in order.
      await ui.checkpoint();
      if (pass < 3) ui.report('Choosing replacements from your saved collection…');
      const retained = [...job.ids.slice(0, start), ...batch.filter(id => !run.excluded.has(id)), ...job.ids.slice(end)];
      const choices = await ui.db('actions.sampleReplacements', {
        ids: retained, rejected: [...run.excluded], count: pass === 3 ? 0 : vacancies, limit: summary.limit ?? summary.requested
      });
      summary.highest = choices.highest;
      ui.progress?.({ 'Most songs by one artist': choices.highest });
      ui.record?.('Found ' + choices.ids.length + ' replacements for ' + vacancies + ' open places.');
      let next = 0;
      batch = batch.map(id => run.excluded.has(id) ? choices.ids[next++] : id).filter(Boolean);
      pending = [];
      for (const id of choices.ids) {
        if (job.checkPlayback) {
          await ui.checkpoint();
          ui.report('Checking playback for replacement ' + id + '…');
          const available = await playback(ui, id);
          if (!available) {
            run.excluded.add(id);
            if (available === null) summary.failedChecks++;
            else summary.rejected++;
            ui.record?.(available === null ? 'No playback result. Skipped.' : 'Unavailable. Skipped.');
            ui.progress?.({ 'Unavailable songs found during playback checks': summary.rejected,
              'Playback checks without a result': summary.failedChecks });
            continue;
          }
        }
        replacements.add(id);
        pending.push(id);
      }
      if (!choices.ids.length) break;
    }
  } while (!batch.length && end < job.ids.length);
  summary.replacements += batch.filter(id => replacements.has(id)).length;
  ui.progress?.({ 'Replacements': summary.replacements, 'Songs selected': job.ids.length - (end - start) + batch.length });
  return { batch, replacedCount: end - start, summary };
}
