// The standalone bookmarklets and extension use the same YouTube Music parsers.
// Never include the launchers. Only the extension's dashboard manages a signed-in tab.
import { readFile, writeFile } from 'node:fs/promises';

const sources = [
  ['add-songs', 'makeCollectionImporterCore', 'function launchMusicCollectionImporter'],
  ['random-songs', 'makeCollectionSamplerCore', 'function launchMusicCollectionSampler'],
  ['list-artists', 'makeCollectionArtistsCore', 'function launchMusicCollectionArtists'],
  ['delete-duplicates', 'makeCollectionDuplicatesCore', 'async function openDuplicatesStore'],
  ['like-songs', 'makeCollectionLikesCore', 'async function launchMusicCollectionLikes']
];

function once(text, fragment, replacement) {
  if (text.split(fragment).length !== 2) throw Error('Review the extension integration for ' + fragment);
  return text.replace(fragment, replacement);
}

export async function buildCores() {
  const parts = ['// Generated from src/ by scripts/cores.mjs. Edit those sources, then rebuild.\n'];
  for (const [file, name, boundary] of sources) {
    const source = await readFile(new URL('../src/' + file + '.js', import.meta.url), 'utf8');
    const before = source.indexOf('function ' + name + '(');
    const after = source.indexOf('\n' + boundary);
    if (before < 0 || after <= before) throw Error('Cannot locate ' + name);
    let code = source.slice(before, after).trimEnd();
    if (file === 'add-songs') {
      code = once(code, '    parseInputs,', [
        '    resolveChannelId, indexArtistProfiles, ambiguousCreditNames, artistPages, ownerFor, primary, find,',
        '    albumCards, nextPage, continuationScope, textOf, playlistReadState, parseInputs,'
      ].join('\n'));
      // The extension can use a page of identified playlists even if the
      // instructions for loading the next page are unreadable. A conflicting
      // title for one ID makes the set of numbered playlists unreliable.
      code = once(code, '      const next = nextPage(scope, items);', [
        '      let next;',
        '      try { next = nextPage(scope, items); } catch (error) {',
        '        deps.onCatalog?.(snapshot(false));',
        '        throw error;',
        '      }'
      ].join('\n'));
      const conflict = "'A playlist title changed during discovery. Run the tool again.'";
      code = once(code, '      if (value) return value;', [
        '      if (value && target && value.targetId && target !== value.targetId)',
        '        fail("The next page belongs to a different catalog.");',
        '      if (value) return value;'
      ].join('\n'));
      code = once(code, '        scope = legacy;\n        continue;', [
        '        if (targetId && legacy.targetId && legacy.targetId !== targetId)',
        '          fail("The next page belongs to a different library list.");',
        '        scope = legacy;',
        '        continue;'
      ].join('\n'));
      code = once(code, '        item.messageRenderer\n      )', [
        '        (item.messageRenderer && /^(?:no playlists(?: yet)?|your library is empty)[.!]?$/i.test(',
        '          textOf(item.messageRenderer.text).trim()))',
        '      )'
      ].join('\n'));
      code = once(code, 'fail(' + conflict + ');', 'throw Object.assign(new Error(' + conflict + '), {fatal:true});');
      code = once(code, '    return { id, title };', [
        '    if ([r.playlistId, ...browseIds.map(value => value.slice(2)),',
        '        ...endpoints.map(endpoint => endpoint.watchPlaylistEndpoint?.playlistId)]',
        '        .some(value => value && value !== id))',
        '      fail("YouTube Music returned conflicting IDs on a playlist card.");',
        '    return { id, title };'
      ].join('\n'));
      // Replacing a saved playlist requires evidence that a missing list means zero songs.
      // The playlist ID identifies the shelf but says nothing about its contents.
      code = once(code, '(declared === 0 || (declared === null && identified.length === 1))',
        '(declared === 0 || (declared === null && emptyNotice && identified.length === 1))');
      code = once(code, '      const parsed = unpack(scope);', [
        '      if ((scope.playlistId && ![id, "VL" + id].includes(scope.playlistId)) ||',
        '          (targetId && scope.targetId && targetId !== scope.targetId) ||',
        '          (scope.targetId?.startsWith("VL") && scope.targetId !== "VL" + id))',
        '        fail("YouTube Music returned a page from a different playlist.");',
        '      const parsed = unpack(scope);',
        '      if (scope.contents.some(item => item.messageRenderer &&',
        '          !/^(?:this playlist is empty|no (?:songs|tracks|videos)(?: yet| in this playlist)?|unavailable videos are hidden)[.!]?$/i.test(',
        '            textOf(item.messageRenderer.text).trim())))',
        '        fail("YouTube Music returned a message instead of the playlist entries.");'
      ].join('\n'));
      // Attach the rating, duration and exact playlist entry ID at the point where
      // the original renderer is available. Keep the bookmarklet's pagination rules.
      code = once(code, 'rows.push(musicRow(item.musicResponsiveListItemRenderer));',
        'rows.push((deps.parseRow || musicRow)(item.musicResponsiveListItemRenderer));');
      // An unfinished catalog must stay in the draft even when a nested
      // bookmarklet reader would accept the pages collected so far.
      const walk = code.slice(code.indexOf('  async function walk('),code.indexOf('  async function searchArtist('));
      const retry = 'throw Object.assign(e, {fatal:true, retryCatalog:true});';
      let strict = once(walk, 'if (!Array.isArray(items)) return;',
        "if (!Array.isArray(items)) throw Object.assign(new Error('Missing catalog page.'), {fatal:true, retryCatalog:true});");
      strict = once(strict, '      for (const item of items) {',
        '      deps.checkList?.(items, endpoint, page);\n      for (const item of items) {');
      strict = once(strict, 'if (mustStop(e)) throw e;\n        }',
        'if (mustStop(e)) throw e;\n          ' + retry + '\n        }');
      strict = once(strict, '} catch {\n        return;', '} catch (e) {\n        ' + retry);
      strict = once(strict, 'if (!next || seen.has(next.token)) return;',
        "if (!next) return;\n      if (seen.has(next.token)) throw Object.assign(new Error('Repeated catalog page.'), {fatal:true, retryCatalog:true});");
      strict = once(strict, 'if (mustStop(e)) throw e;\n        return;',
        'if (mustStop(e)) throw e;\n        ' + retry);
      strict = strict.trimEnd().slice(0,-1) +
        "  throw Object.assign(new Error('Too many catalog pages.'), {fatal:true, retryCatalog:true});\n  }\n";
      // Commit the IDs on each page before requesting its continuation.
      strict = once(strict, '      let next;', '      await deps.pageRead?.();\n      let next;');
      code = once(code, walk, strict);
      // An empty shelf is a usable answer. A missing shelf cannot establish
      // that an artist has no matches or no releases. Retain the releases
      // collected on other shelves when one catalog route fails.
      code = once(code, '      const id = artistId(e?.browseId);', [
        '      const id = artistId(e?.browseId);',
        '      if (nameKey(title) === nameKey(name) && (!pageType(e) || pageType(e) === "MUSIC_PAGE_TYPE_ARTIST") &&',
        '          !/^UC[A-Za-z0-9_-]+$/.test(id || ""))',
        '        fail("YouTube Music omitted the profile address of a matching artist.");'
      ].join('\n'));
      code = once(code, ' albums.add(e.browseId);', [
        ' {',
        '      albums.add(e.browseId);',
        '      albums.linksChecked = (albums.linksChecked || 0) + 1;',
        '    } else if (r && cardTitle(r) && !e?.browseId && !r.navigationEndpoint?.watchEndpoint) {',
        '      albums.missingLinks = (albums.missingLinks || 0) + 1;',
        '      albums.linksChecked = (albums.linksChecked || 0) + 1;',
        '    }'
      ].join('\n'));
      // Only the result sections in the selected tab can identify an artist.
      // A menu or another tab can have its own shelf, messages and pagination.
      code = once(code, "    for (const r of find(root, 'musicCardShelfRenderer')) consume({ musicCardShelfRenderer: r });\n" +
        "    for (const shelf of find(root, 'musicShelfRenderer'))", [
        "    const sections = root?.sectionListRenderer?.contents ?? [root];",
        "    if (!Array.isArray(sections) || !sections.some(item => item?.musicCardShelfRenderer ||",
        "        item?.musicShelfRenderer || (item?.messageRenderer &&",
        "        /^no (?:results|matches)(?: found)?[.!]?$/i.test(textOf(item.messageRenderer.text).trim()))))",
        "      fail('YouTube Music omitted the artist search results.');",
        "    for (const item of sections) if (item?.musicCardShelfRenderer) consume(item);",
        "    for (const {musicShelfRenderer:shelf} of sections) if (shelf)"
      ].join('\n'));
      code = once(code, "    for (const scope of scopes)\n      await walk(scope, body,",
        "    if (!scopes.length) fail('YouTube Music omitted the list of releases.');\n" +
        "    for (const scope of scopes)\n      await walk(scope, body,");
      // The search supplied a channel ID. A missing preview for one
      // namesake cannot rule out every other match for the same name.
      code = once(code, '          if (mustStop(e)) throw e;\n        }\n      }\n    });\n    const groups =',
        '          if (e.canceled || (e.fatal && !e.retryCatalog)) throw e;\n' +
        '          artist.previewFailed = true;\n' +
        '          deps.previewFailure?.(e);\n        }\n      }\n    });\n    const groups =');
      const catalog = code.slice(code.indexOf('  async function artistCatalog('),code.indexOf('  function ownerFor('));
      let allShelves = once(catalog, '    if (artist.routes?.length > 1) {',
        '    let incomplete;\n' +
        '    function recordFailure(error) {\n' +
        '      if (error.canceled || (error.fatal && !error.retryCatalog)) throw error;\n' +
        '      incomplete ??= error;\n' +
        '    }\n' +
        '    if (artist.routes?.length > 1) {');
      allShelves = once(allShelves, '      return;\n    }\n    const json = await artistPage(artist.id),',
        '      if (incomplete) throw incomplete;\n      return;\n    }\n    const json = await artistPage(artist.id),');
      allShelves = once(allShelves, '    const takeRow = (item) => {',
        "    if (!root || !Object.keys(root).length) fail('YouTube Music omitted the artist catalog.');\n" +
        "    const takeRow = (item) => {");
      allShelves = allShelves.replaceAll('if (mustStop(e)) throw e;', 'recordFailure(e);');
      // Some artist pages offer the next tracks or releases on the shelf
      // itself. There need not be a separate link to a full list.
      for (const consume of ['takeRow(item)', 'albumCards(item, albums)']) {
        allShelves = once(allShelves, [
          '      for (const item of shelf.contents || [])',
          '        try {',
          '          ' + consume + ';',
          '        } catch (e) {',
          '          recordFailure(e);',
          '        }'
        ].join('\n'), [
          '      try {',
          "        await walk(shelf, {browseId:artist.id}, 'contents', item => {",
          "          try { " + consume + "; } catch (error) { recordFailure(error); }",
          "        });",
          '      } catch (e) {',
          '        recordFailure(e);',
          '      }'
        ].join('\n'));
      }
      allShelves = once(allShelves, '          for (const row of value.rows) if (row.album) albums.add(row.album.id);',
        '          for (const row of value.rows) if (row.album) albums.add(row.album.id);\n          await deps.pageRead?.();');
      allShelves = allShelves.trimEnd().slice(0,-1) + '  if (incomplete) throw incomplete;\n  }\n';
      code = once(code, catalog, allShelves);
    }
    parts.push('export ' + code + '\n');
  }
  parts.push(`
const entries = makeCollectionDuplicatesCore({});
const ratings = makeCollectionLikesCore({});
export function parseMusicRow(renderer, playlistId) {
  if (!renderer || typeof renderer !== 'object' || Array.isArray(renderer) || !Object.keys(renderer).length)
    throw new Error('YouTube Music returned an empty song entry.');
  const { removableIn, ...row } = entries.musicRow(renderer);
  const mask = ratings.ratingOf(renderer, row.id);
  row.rating = mask & 4 ? 'dislike' : mask & 2 ? 'like' : mask === 1 ? 'unrated' : 'unknown';
  row.removable = Boolean(row.setVideoId && playlistId && (!removableIn.length ||
    removableIn.some(id => id === playlistId || id === 'VL' + playlistId)));
  return row;
}
`);
  const result = parts.join('\n');
  const file = new URL('../extension/cores.js', import.meta.url);
  await writeFile(file, result);
}
