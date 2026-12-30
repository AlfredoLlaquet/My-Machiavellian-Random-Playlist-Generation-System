import { hasErrorAlert } from './connection.js';

// The artist filter and the general search return different layouts. Read
// only the selected tab. Menus and other tabs can have their own results.
const artistFilter = 'EgWKAQIgAWoMEA4QChADEAQQCRAF';
const noMatches = /^(?:no (?:results|matches)(?: found)?|no se (?:han encontrado|encontraron) resultados)[.!]?$/i;
const interrupted = /\b(?:artists?|results?)\b.{0,50}\b(?:could not be loaded|failed to load|incomplete)\b|\b(?:failed|unable) to load (?:more |all |the )?(?:artists|results)\b/i;

function entriesIn(items) {
  if (!Array.isArray(items)) throw new Error('YouTube Music omitted the artist search results.');
  return items.flatMap(item => item?.itemSectionRenderer?.contents ?? [item]);
}

function inspectPage(core, reply, root, name, matches, facts, general, continuation, ui) {
  const section = root?.sectionListRenderer;
  const sections = continuation ? [] : entriesIn(section ? section.contents : [root]);
  const shelves = continuation ? [root] : sections.map(entry => entry?.musicShelfRenderer).filter(Boolean);
  facts['Artist lists'] = shelves.length;
  const notices = [];
  const nextPages = [];
  let damaged = false, missingLink = false, alert = false, unreadable = false;
  const requestedName = core.nameKey(name);
  function inspect(entries, insideList) {
    for (const entry of entries) {
      if (entry?.alertRenderer?.type === 'ERROR' || entry?.alertWithButtonRenderer?.type === 'ERROR')
        alert = true;
      const notice = entry?.messageRenderer;
      if (notice) {
        const message = core.textOf(notice.text) || core.textOf(notice.subtext);
        const text = typeof message === 'string' ? core.cleanName(message) : '';
        notices.push(text);
        if (insideList) facts['Messages inside the artist list']++;
        else facts['Messages beside the artist list']++;
        if (!text) facts['Messages without readable text']++;
        if (notice.type === 'ERROR') facts['Messages marked as errors']++;
        if (noMatches.test(text)) facts['Messages reporting no matches']++;
        if (interrupted.test(text)) facts['Messages reporting incomplete results']++;
        if (insideList && (notice.type === 'ERROR' || interrupted.test(text))) damaged = true;
        continue;
      }
      const row = entry?.musicResponsiveListItemRenderer || entry?.musicTwoRowItemRenderer ||
        entry?.musicCardShelfRenderer;
      if (!row) {
        if (insideList && !entry?.continuationItemRenderer) facts['Unrecognized artist rows']++;
        continue;
      }
      const endpoint = core.cardEndpoint(row);
      const type = core.pageType(endpoint);
      // A general search also returns songs, albums and ordinary channels.
      if (type !== 'MUSIC_PAGE_TYPE_ARTIST' && (general || type)) continue;
      const title = core.cleanName(core.cardTitle(row));
      const id = core.artistId(endpoint?.browseId);
      const linked = typeof id === 'string' && /^UC[\w-]+$/.test(id);
      facts['Artist rows']++;
      if (linked) facts['Artist rows with profile links']++;
      if (!title) {
        facts['Artist rows without a name']++;
        continue;
      }
      if (core.nameKey(title) !== requestedName) continue;
      facts['Exact artist names']++;
      if (!linked) {
        missingLink = true;
        continue;
      }
      facts['Exact artist names with profile links']++;
      matches.set(id, {id, name:title, input:name, aliases:[id], routes:[id]});
    }
  }
  inspect(sections, false);
  function collectNext(scope, entries) {
    const next = core.nextPage(scope, entries.filter(Boolean));
    if (next) nextPages.push({...next, target:scope.targetId});
  }
  for (const shelf of shelves) {
    if (!Array.isArray(shelf?.contents)) {
      unreadable = true;
      continue;
    }
    const items = entriesIn(shelf.contents);
    inspect(items, true);
    collectNext(shelf, items);
  }
  if (section) collectNext(section, sections);
  facts['Next artist pages announced'] = nextPages.length;
  facts['Distinct matching profiles so far'] = matches.size;
  for (const text of notices.slice(0, 3))
    ui.record?.(text ? 'YouTube Music displayed “' + text.slice(0, 400) + '”' :
      'YouTube Music included a search message without readable text.');
  if (reply?.error) throw new Error('YouTube Music returned an error instead of artist results.');
  if (reply?.status === 'STATUS_ERROR' || reply?.status === 'STATUS_FAILED')
    throw new Error('YouTube Music marked the artist search as unsuccessful.');
  if (alert || hasErrorAlert(reply?.alerts))
    throw new Error('YouTube Music returned an error alert for the artist search.');
  if (damaged) throw new Error('YouTube Music reported an error in the artist list. Another match may be missing.');
  if (missingLink) throw new Error('YouTube Music omitted the profile address of a matching artist.');
  if (unreadable) throw new Error('YouTube Music omitted the rows of an artist list.');
  if (facts['Artist rows'] === facts['Artist rows without a name'] && !nextPages.length) {
    if (continuation && (notices.length || facts['Unrecognized artist rows'] || facts['Artist rows without a name']))
      throw new Error('The next page of artist results was unreadable. Another match may be missing.');
    if (notices.length && !general && !continuation && facts['Messages reporting no matches'] === notices.length &&
        !facts['Messages marked as errors']) return [];
    if (notices.length) throw Object.assign(new Error('YouTube Music returned a message instead of a list of artists.'),
      {tryGeneralSearch:true});
    if (facts['Unrecognized artist rows'] || facts['Artist rows without a name'] || !shelves.length)
      throw Object.assign(new Error('Add Songs could not identify an artist list in the search reply.'), {tryGeneralSearch:true});
  }
  // A separate notice (including one without text) cannot invalidate a
  // readable list. Record what Music supplied without sharing the message.
  if (facts['Messages marked as errors'] || facts['Messages reporting incomplete results'] ||
      notices.some(text => !text || noMatches.test(text) ||
        /\b(?:error|failed|failure|unavailable|try again|something went wrong|unable to|could not|couldn.t|incomplete|not available|not loaded|cannot load)\b/i.test(text)))
    ui.warn?.('Add Songs kept the artist results that YouTube Music returned with a message.', facts);
  return nextPages;
}

export async function searchArtist(ui, reader, name, attempt, general) {
  if (general) ui.record?.('Add Songs is checking the general search results for an exact artist match.');
  const body = general ? {query:name} : {query:name, params:artistFilter};
  const matches = new Map(), seen = new Set(), pages = [null];
  for (let index = 0; index < pages.length; index++) {
    await ui.checkpoint();
    const next = pages[index];
    const facts = {
      'Artist search attempt':attempt, 'Artist search page':index + 1, 'General search used':Number(general),
      'Artist lists':0, 'Messages beside the artist list':0, 'Messages inside the artist list':0,
      'Messages without readable text':0, 'Messages marked as errors':0,
      'Messages reporting no matches':0, 'Messages reporting incomplete results':0,
      'Artist rows':0, 'Artist rows without a name':0, 'Unrecognized artist rows':0, 'Artist rows with profile links':0,
      'Exact artist names':0, 'Exact artist names with profile links':0,
      'Distinct matching profiles so far':matches.size, 'Next artist pages announced':0
    };
    let reply;
    try {
      reply = await reader.post('search', next?.mode === 'body' ? {continuation:next.token} : body,
        {artistAttempt:attempt, ...(next?.mode === 'query' ? {continuation:next.token} : {})});
      const core = reader.core;
      const root = next ? core.continuationScope(reply, next.target, 'contents') : core.primary(reply);
      for (const page of inspectPage(core, reply, root, name, matches, facts, general, Boolean(next), ui)) {
        if (seen.has(page.token) || seen.size >= 9999)
          throw new Error('The artist search repeated a page or did not finish.');
        seen.add(page.token);
        pages.push(page);
      }
      if (general && index + 1 === pages.length && !matches.size)
        throw new Error('The general search did not confirm an exact artist match.');
      ui.progress?.(facts);
    } catch (error) {
      if (reply) ui.rejectedRead?.(reply, error);
      throw Object.assign(error, {searchFacts:facts});
    }
  }
  return [...matches.values()];
}
