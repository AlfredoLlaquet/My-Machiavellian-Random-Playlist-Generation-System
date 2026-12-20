import assert from 'node:assert/strict';
import {test} from 'node:test';
import {scanArtists, addFromCatalog, checkSavedAdditions} from '../extension/imports.js';
import {refreshPlaylist} from '../extension/collection.js';
import {createReport} from '../extension/diagnostics.js';
import {nativeFixture as fixture} from './native-fixture.mjs';

const video = i => 'v' + String(i).padStart(10, '0');
const first = 'UC' + 'A'.repeat(22);
const second = 'UC' + 'B'.repeat(22);
const link = browseId => ({navigationEndpoint: {browseEndpoint: {browseId}}});
const card = (name, id) => ({musicTwoRowItemRenderer: {title: {simpleText: name}, ...link(id)}});
function profile(id, name, releases, alias = id) {
  return {
    header: {musicImmersiveHeaderRenderer: {
      title: {simpleText: name}, subscriptionButton: {subscribeButtonRenderer: {channelId: alias}}
    }},
    contents: {musicCarouselShelfRenderer: {
      header: {musicCarouselShelfBasicHeaderRenderer: {title: {simpleText: 'Albums'}}},
      contents: releases.map(album => card('Album', album))
    }}
  };
}

function track(n, id, name) {
  return {musicResponsiveListItemRenderer: {
    playlistItemData: {videoId: video(n)},
    flexColumns: [[{text: 'Song ' + n}], [{text: name, ...(id ? link(id) : {})}]].map(runs => ({
      musicResponsiveListItemFlexColumnRenderer: {text: {runs}}
    }))
  }};
}
function album(rows, id = first, name = 'Artist') {
  return {
    header: {musicResponsiveHeaderRenderer: {title: {simpleText: 'A record'},
      straplineTextOne: {runs: [{text: name, ...link(id)}]}}},
    contents: {musicShelfRenderer: {contents: rows}}
  };
}
const added = actions => ({status: 'STATUS_SUCCEEDED', playlistEditResults: actions.map(a => ({
  playlistEditVideoAddedResultData: {videoId: a.addedVideoId, setVideoId: 'entry-' + a.addedVideoId}
}))});

function recordDiagnostics(ui) {
  const counts = {}, warnings = [];
  ui.progress = values => Object.assign(counts, values);
  ui.warn = (message, values, error) => warnings.push({message, values, status: error?.httpStatus});
  return {counts, warnings};
}

test('After playlist creation, a restart resumes from disk without reading artists or the collection', async t => {
  const ui = await fixture(t);
  const {counts, warnings} = recordDiagnostics(ui);
  const calls = [];
  ui.post = async (endpoint, body) => {
    calls.push(endpoint + '/' + (body.browseId || ''));
    if (body.browseId === first) return profile(first, 'Artist', ['MPRE_one']);
    if (body.browseId === 'MPRE_one') return album(Array.from({length: 55}, (_, i) => track(i, first, 'Artist')));
    if (endpoint === 'playlist/create') return {playlistId: 'PLone'};
    if (endpoint === 'browse/edit_playlist') throw Object.assign(Error('Not editable yet.'), {httpStatus: 403});
    throw Error('Unexpected request.');
  };
  const last = await scanArtists(ui, first);
  assert.equal(last.found, 55);
  await assert.rejects(addFromCatalog(ui, last.id), /editable/);
  assert.equal(counts['Playlists created'], 1);
  assert.equal(counts['Songs in the latest batch'], 50);
  assert.equal(counts['Songs left to add'], 55);
  assert.deepEqual(calls, ['browse/' + first, 'browse/MPRE_one', 'playlist/create/', 'browse/edit_playlist/']);
  await ui.restart();
  assert.equal((await ui.db('imports.status')).destination.id, 'PLone');
  const batches = [];
  ui.post = async (endpoint, body, options) => {
    assert.equal(endpoint, 'browse/edit_playlist');
    assert.equal(options.write, true);
    assert.equal(body.playlistId, 'PLone');
    batches.push(body.actions.length);
    return added(body.actions);
  };
  assert.equal((await addFromCatalog(ui, last.id)).added, 55);
  assert.deepEqual(batches, [50, 5]);
  assert.equal((await ui.db('collection.status')).eligible, 55);
  assert.equal((await ui.db('collection.search', {query: 'A record'})).rows[0].title, 'Song 0');
  assert.equal(counts['Songs added'], 55);
  assert.equal(counts['Songs left to add'], 0);
  assert.deepEqual(warnings, []);
});

test('Add Songs reports each missing artist without copying names, channel IDs or Music responses', async t => {
  const ui = await fixture(t);
  const report = createReport('Add Songs', 'Add missing songs', {});
  ui.warn = report.warn;
  ui.progress = report.progress;
  ui.post = async (endpoint, {browseId}) => {
    if (endpoint === 'search') return {contents: {musicShelfRenderer: {contents: []}}};
    if (browseId === first) throw Object.assign(Error('Private Music response'), {httpStatus: 404});
    return profile(second, 'Private artist', []);
  };
  const last = await scanArtists(ui, 'Private search, ' + first + ', ' + second);
  assert.equal(last.matched, 1);
  const text = report.render('Finished with warnings');
  assert.equal(report.warnings, 2);
  assert.match(text, /Names and channel IDs processed: 3/);
  assert.match(text, /no exact match for a requested artist name/);
  assert.match(text, /profile could not be found/);
  assert.match(text, /HTTP 404/);
  assert.doesNotMatch(text, /Private|UC[A-B]+/);
});

test('an unfinished lookup and a successful addition without entry IDs have different warnings', async t => {
  const ui = await fixture(t);
  const {warnings} = recordDiagnostics(ui);
  ui.post = async () => { throw Object.assign(Error('Page unavailable'), {httpStatus: 503}); };
  assert.equal(await scanArtists(ui, first), null);
  assert.equal(warnings[0].message, 'Add Songs could not finish looking up a requested artist.');
  assert.equal(warnings[0].status, 503);
  ui.post = async (endpoint, {browseId}) => {
    if (browseId === first) return profile(first, 'Artist', ['MPRE_one']);
    if (browseId === 'MPRE_one') return album([track(0, first, 'Artist')]);
    if (endpoint === 'playlist/create') return {playlistId: 'PLone'};
    if (endpoint === 'browse/edit_playlist') return {status: 'STATUS_SUCCEEDED'};
    throw Error('Unexpected request.');
  };
  const last = await scanArtists(ui);
  assert.equal((await addFromCatalog(ui, last.id)).added, 1);
  assert.equal(warnings[1].message, 'YouTube Music confirmed the additions but omitted some playlist entry IDs.');
  assert.deepEqual(warnings[1].values, {'Entries without IDs in this batch': 1});
  assert.equal((await ui.db('imports.status')).pending, null);
});

test('A failed release holds the draft apart from the last completed scan and only that release is retried', async t => {
  const ui = await fixture(t);
  const {counts, warnings} = recordDiagnostics(ui);
  ui.post = async () => profile(first, 'Empty catalog', []);
  const previous = await scanArtists(ui, first);
  ui.post = async (_, {browseId}) => {
    if (browseId === first) return profile(first, 'Artist', ['MPRE_one', 'MPRE_two']);
    if (browseId === 'MPRE_one') return album([track(0, first, 'Artist')]);
    throw Error('Temporary error.');
  };
  assert.equal(await scanArtists(ui, first), null);
  assert.equal(warnings[0].message, 'Add Songs could not finish reading a release.');
  assert.equal(counts['Releases read'], 1);
  assert.equal(counts['Releases found'], 2);
  await ui.restart();
  const status = await ui.db('imports.status');
  assert.equal(status.last.id, previous.id);
  assert.equal(status.scan.found, 1);
  const retried = [];
  ui.post = async (_, {browseId}) => {
    retried.push(browseId);
    return album([track(1, first, 'Artist')]);
  };
  assert.equal((await scanArtists(ui)).remaining, 2);
  assert.deepEqual(retried, ['MPRE_two']);
});

test('A direct ID keeps a saved name exclusion, and a text-only namesake cannot claim a compilation track', async t => {
  const ui = await fixture(t);
  const {warnings} = recordDiagnostics(ui);
  const name = 'Search, Me';
  ui.post = async (endpoint, {browseId}) => {
    if (endpoint === 'search') return {contents: {musicShelfRenderer: {contents: [card(name, first), card(name, second)]}}};
    if (browseId === first || browseId === second) return profile(browseId, name, ['MPRE_one']);
    if (browseId === 'MPRE_one') return album([
      track(1, first, name), track(2, second, name), track(3, null, name)
    ], second, 'Various Artists');
    throw Error('Unexpected request.');
  };
  assert.equal(await scanArtists(ui, '"' + name + '"'), null);
  const {scan} = await ui.db('imports.status');
  assert.equal(scan.undecided, 2);
  await ui.db('imports.choose', {job: scan.id, decisions: [
    {index: 0, id: first, use: false}, {index: 0, id: second, use: false}
  ]});
  await ui.restart();
  assert.equal((await scanArtists(ui)).found, 0);
  const again = await scanArtists(ui, '"' + name + '", ' + first);
  assert.equal(again.matched, 1);
  assert.equal(again.found, 1);
  assert.equal((await ui.db('imports.tracks', {job: again.id}))[0].id, video(1));
  assert.ok((await ui.db('imports.choices')).every(p => !p.included));
  assert.deepEqual(warnings, []);
});

test('A lost reply keeps the exact batch pending. Neither cancel nor resume replays the write', async t => {
  const ui = await fixture(t);
  const {counts, warnings} = recordDiagnostics(ui);
  let edits = 0;
  ui.post = async (endpoint, {browseId}) => {
    if (browseId === first) return profile(first, 'Artist', ['MPRE_one']);
    if (browseId === 'MPRE_one') return album([track(0, first, 'Artist')]);
    if (endpoint === 'playlist/create') return {playlistId: 'PLone'};
    if (endpoint === 'browse/edit_playlist') {
      edits++;
      throw Object.assign(Error('Canceled after sending.'), {canceled: true});
    }
    throw Error('Unexpected request.');
  };
  const last = await scanArtists(ui, first);
  await assert.rejects(addFromCatalog(ui, last.id), /Canceled/);
  await ui.restart();
  await assert.rejects(addFromCatalog(ui, last.id), /unconfirmed/);
  assert.equal(edits, 1);
  const {pending} = await ui.db('imports.status');
  assert.deepEqual(pending.ids, [video(0)]);
  assert.equal(pending.id, 'PLone');
  ui.refreshPlaylist = async id => {
    assert.equal(id, 'PLone');
    await ui.db('refresh.begin', {mode: 'selected', playlists: [{id, title: "Alfredo's __I__"}]});
    await ui.db('refresh.playlist', {id, owned: true, rows: []});
    await ui.db('refresh.finish');
  };
  await checkSavedAdditions(ui, last, pending);
  assert.equal(edits, 1);
  assert.equal(counts['Songs left to add'], 1);
  assert.deepEqual(warnings.map(issue => issue.message), [
    'The playlist did not contain every song from the last batch.'
  ]);
  assert.deepEqual(warnings[0].values, {'Songs missing from the batch': 1});
});

test('Verified aliases keep both release routes, a continuation, and a single distinct song count', async t => {
  const ui = await fixture(t);
  const names = [];
  ui.post = async (endpoint, body) => {
    if (endpoint === 'search') {
      names.push(body.query);
      return {contents: {musicShelfRenderer: {contents: [card('Artist', first)]}}};
    }
    if (body.browseId === first) return profile(first, 'Artist', ['MPRE_one'], second);
    if (body.browseId === second) return profile(second, 'Artist', ['MPRE_two']);
    if (body.browseId === 'MPRE_one') {
      const part = album([track(0, first, 'Artist')]);
      part.contents.musicShelfRenderer.contents.push({continuationItemRenderer: {
        continuationEndpoint: {continuationCommand: {token: 'more'}}
      }});
      return part;
    }
    if (body.continuation === 'more') return {continuationContents: {
      musicShelfContinuation: {contents: [track(1, first, 'Artist')]}
    }};
    if (body.browseId === 'MPRE_two') return album([track(0, second, 'Artist'), track(2, second, 'Artist')], second);
    throw Error('Unexpected request.');
  };
  const last = await scanArtists(ui, second + ', Artist');
  assert.deepEqual(names, ['Artist']);
  assert.equal(last.matched, 1);
  assert.equal(last.releasesRead, 2);
  assert.equal(last.found, 3);
  assert.deepEqual((await ui.db('imports.tracks', {job: last.id})).map(x => x.id).sort(), [video(0), video(1), video(2)]);
});

test('A malformed artist link never causes an implicit collection playlist read', async t => {
  const ui = await fixture(t);
  const {warnings} = recordDiagnostics(ui);
  const playlist = {id: 'PLone', title: "Alfredo's __I__"};
  await ui.db('refresh.begin', {mode: 'all', playlists: [playlist]});
  await ui.db('refresh.playlist', {id: playlist.id, owned: true, rows: []});
  await ui.db('refresh.finish');
  const pages = [];
  ui.post = async (_, {browseId}) => {
    pages.push(browseId);
    const header = profile(first, 'Artist', []);
    header.contents.musicShelfRenderer = {title: {simpleText: 'Top songs', ...link('VLPLone')}, contents: []};
    return header;
  };
  assert.equal(await scanArtists(ui, first), null);
  assert.deepEqual(pages, [first]);
  const {scan, last} = await ui.db('imports.status');
  assert.equal(last, null);
  assert.equal(warnings[0].message, 'Add Songs could not read the list of releases for an artist.');
  assert.match((await ui.db('imports.issues', {job: scan.id}))[0].detail, /did not read/);
});

test('An explicit URL recovers a missing creation reply using only the supplied playlist', async t => {
  const ui = await fixture(t);
  const title = "Alfredo's __I__";
  const playlistId = 'PLrecovered';
  const actions = [];
  ui.post = async (endpoint, body) => {
    actions.push(body.browseId || endpoint);
    if (body.browseId === first) return profile(first, 'Artist', ['MPRE_one']);
    if (body.browseId === 'MPRE_one') return album([track(0, first, 'Artist')]);
    if (endpoint === 'playlist/create') return {};
    if (body.browseId === 'VL' + playlistId) return {
      header: {musicEditablePlaylistDetailHeaderRenderer: {playlistId, title: {simpleText: title}}},
      contents: {musicPlaylistShelfRenderer: {playlistId, contents: []}}
    };
    if (endpoint === 'browse/edit_playlist' && body.playlistId === playlistId) return added(body.actions);
    throw Error('Unexpected request.');
  };
  const last = await scanArtists(ui, first);
  await assert.rejects(addFromCatalog(ui, last.id), /playlist address/);
  await ui.restart();
  const {pending} = await ui.db('imports.status');
  assert.equal(pending.kind, 'create');
  assert.equal(pending.title, title);
  await refreshPlaylist(ui, playlistId);
  await ui.db('imports.resolve', {job: last.id, token: pending.token, id: playlistId});
  assert.equal((await addFromCatalog(ui, last.id)).added, 1);
  assert.deepEqual(actions, [first, 'MPRE_one', 'playlist/create', 'VL' + playlistId, 'browse/edit_playlist']);
});
