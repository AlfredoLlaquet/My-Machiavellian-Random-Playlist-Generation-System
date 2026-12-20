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
      code = once(code, 'fail(' + conflict + ');', 'throw Object.assign(new Error(' + conflict + '), {fatal:true});');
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
      strict = once(strict, 'if (mustStop(e)) throw e;\n        }',
        'if (mustStop(e)) throw e;\n          ' + retry + '\n        }');
      strict = once(strict, '} catch {\n        return;', '} catch (e) {\n        ' + retry);
      strict = once(strict, 'if (!next || seen.has(next.token)) return;',
        "if (!next) return;\n      if (seen.has(next.token)) throw Object.assign(new Error('Repeated catalog page.'), {fatal:true, retryCatalog:true});");
      strict = once(strict, 'if (mustStop(e)) throw e;\n        return;',
        'if (mustStop(e)) throw e;\n        ' + retry);
      strict = strict.trimEnd().slice(0,-1) +
        "  throw Object.assign(new Error('Too many catalog pages.'), {fatal:true, retryCatalog:true});\n  }\n";
      code = once(code, walk, strict);
    }
    parts.push('export ' + code + '\n');
  }
  parts.push(`
const entries = makeCollectionDuplicatesCore({});
const ratings = makeCollectionLikesCore({});
export function parseMusicRow(renderer, playlistId) {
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
