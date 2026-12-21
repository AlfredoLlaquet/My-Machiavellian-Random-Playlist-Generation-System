// Random Songs asks for the signed-in account's ratings in the same groups
// it is about to send. A missing rating leaves the song and its saved copies alone.
import { makeCollectionLikesCore, makeCollectionSamplerCore } from './cores.js';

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
async function readRatings(ui, ids, run) {
  if (run.unavailable || !ids.length) return [];
  await ui.checkpoint();
  ui.report('Checking your current ratings on YouTube Music…');
  let ratings;
  try {
    const reply = await ui.post('music/get_queue', { videoIds: ids });
    if (!Array.isArray(reply?.queueDatas)) throw Error('YouTube Music did not return a list of songs.');
    ratings = queueRatings(reply, ids);
  } catch (error) {
    if (mustStop(error)) throw error;
    run.unavailable = true;
    ui.warn?.('YouTube Music did not return ratings. Random Songs will finish this run using the saved choices.', {}, error);
    return [];
  }
  await ui.checkpoint();
  if (ratings.length) await ui.db('actions.sampleRatings', { ratings });
  run.read += ratings.length;
  run.unknown += ids.length - ratings.length;
  ui.progress?.({ 'Ratings read': run.read, 'Songs without a clear rating': run.unknown });
  return ratings.filter(item => item.rating === 'dislike').map(item => item.id);
}

export function ratingRun() {
  return { excluded: new Set(), read: 0, unknown: 0, unavailable: false };
}

// The prefix has been verified on Music. Leave those songs and all later
// groups in place when drawing replacements for this group.
export async function prepareBatch(ui, job, start, run) {
  const summary = { requested: job.ids.length, disliked: 0, failedChecks: 0, rejected: 0, ...job.summary };
  let end = start, batch;
  do {
    batch = job.ids.slice(end, end + 50);
    end += batch.length;
    let pending = batch;
    for (let pass = 0; ; pass++) {
      const disliked = await readRatings(ui, pending, run);
      summary.disliked += disliked.length;
      for (const id of disliked) run.excluded.add(id);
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
      if (choices.highest > summary.limit && summary.highest <= summary.limit)
        ui.warn?.('Random Songs raised the limit per artist to fill the playlist.',
          { 'Requested limit per artist': summary.limit, 'Most songs by one artist': choices.highest });
      summary.highest = choices.highest;
      let next = 0;
      batch = batch.map(id => run.excluded.has(id) ? choices.ids[next++] : id).filter(Boolean);
      pending = [];
      for (const id of choices.ids) {
        if (job.checkPlayback) {
          await ui.checkpoint();
          ui.report('Checking playback for a replacement song…');
          const available = await playback(ui, id);
          if (!available) {
            run.excluded.add(id);
            if (available === null) summary.failedChecks++;
            else summary.rejected++;
            continue;
          }
        }
        pending.push(id);
      }
      if (!choices.ids.length) break;
    }
  } while (!batch.length && end < job.ids.length);
  return { batch, replacedCount: end - start, summary };
}
