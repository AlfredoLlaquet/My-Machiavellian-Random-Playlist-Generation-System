import assert from 'node:assert/strict';
import {test} from 'node:test';
import {addMissingSongs, scanArtists, addFromCatalog, checkSavedAdditions} from '../extension/imports.js';
import {createImportProgress, importStatistics, operationStatistics} from '../extension/import-progress.js';
import {refreshPlaylist} from '../extension/collection.js';
import {checkedReport, createReport} from '../extension/diagnostics.js';
import {nativeFixture as fixture} from './native-fixture.mjs';
import {makeCollectionImporterCore} from '../extension/cores.js';

test('An older catalog page must belong to the requested shelf', () => {
  const core = makeCollectionImporterCore({});
  const page = {continuationContents:{musicShelfContinuation:{targetId:'original', contents:[]}}};
  assert.equal(core.continuationScope(page, 'original', 'contents').targetId, 'original');
  assert.throws(() => core.continuationScope(page, 'other', 'contents'), /different catalog/);
});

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

test('An undecided name cannot block another artist, and later choices reuse a shared compilation', async t => {
  const ui = await fixture(t);
  const third = 'UC' + 'C'.repeat(22);
  const pages = [];
  ui.post = async (endpoint, {browseId}) => {
    pages.push(browseId || endpoint);
    if (endpoint === 'search') return {contents: {musicShelfRenderer: {contents: [
      card('Twins', second), card('Twins', third)
    ]}}};
    if (browseId === first) return profile(first, 'Solo', ['MPRE_shared']);
    if (browseId === second || browseId === third) return profile(browseId, 'Twins', ['MPRE_shared']);
    if (browseId === 'MPRE_shared') return album([
      track(1, first, 'Solo'), track(2, second, 'Twins'), track(3, third, 'Twins'),
      track(4, null, 'Twins'), track(1, first, 'Solo')
    ], first, 'Various Artists');
    throw Error('Unexpected request.');
  };
  assert.equal(await scanArtists(ui, 'Twins, ' + first), null);
  const {scan} = await ui.db('imports.status');
  assert.equal(scan.undecided, 2);
  assert.equal(scan.artistsRead, 1);
  assert.equal(scan.releasesRead, 1);
  assert.equal(scan.found, 1);
  await ui.restart();
  await ui.db('imports.choose', {job: scan.id, decisions: [{index: 0, id: second, use: true}]});
  assert.equal(await scanArtists(ui), null);
  assert.equal((await ui.db('imports.status')).scan.found, 2);
  await ui.restart();
  await ui.db('imports.choose', {job: scan.id, decisions: [{index: 0, id: third, use: true}]});
  const last = await scanArtists(ui);
  assert.equal(last.matched, 3);
  assert.deepEqual((await ui.db('imports.tracks', {job: last.id})).map(x => x.id), [video(1), video(2), video(3)]);
  assert.deepEqual(pages, ['search', second, third, first, 'MPRE_shared', second, third]);
});

test('A later namesake removes ambiguous credits locally after other releases have been read', async t => {
  const ui = await fixture(t);
  const calls = [], delays = [];
  let clock = 5000, attempts = 0;
  ui.now = () => clock;
  ui.delay = async ms => { clock += ms; delays.push(ms); };
  ui.post = async (endpoint, {browseId}, options) => {
    assert.equal(endpoint, 'browse');
    assert.equal(options.managedRetry, true);
    calls.push(browseId);
    if (browseId === first) return profile(first, 'Twins', ['MPRE_text', 'MPRE_linked']);
    if (browseId === second) {
      if (++attempts < 3) throw Object.assign(Error('Timeout'), {httpStatus: 503});
      return profile(second, 'Twins', ['MPRE_text', 'MPRE_linked']);
    }
    if (browseId === 'MPRE_text') {
      const result = album([track(0, null, 'Twins'), track(1, null, 'Twins')], first, 'Twins');
      delete result.header.musicResponsiveHeaderRenderer.straplineTextOne.runs[0].navigationEndpoint;
      return result;
    }
    if (browseId === 'MPRE_linked') return album([track(1, second, 'Twins')], second, 'Twins');
    throw Error('Unexpected request.');
  };
  const last = await scanArtists(ui, second + ', ' + first);
  assert.deepEqual(calls, [second, first, 'MPRE_text', 'MPRE_linked', second, second]);
  assert.equal(delays.length, 2);
  assert.ok(delays[0] >= 1000 && delays[0] < 1250);
  assert.ok(delays[1] >= 3000 && delays[1] < 3250);
  assert.equal(last.matched, 2);
  assert.equal(last.recovered, 1);
  assert.equal(last.unfinished, 0);
  assert.equal(last.found, 1);
  const tracks = await ui.db('imports.tracks', {job: last.id});
  assert.equal(tracks[0].id, video(1));
  assert.equal(tracks[0].owner.id, second);
});

test('A missing preview leaves both namesakes available for a decision', async t => {
  const ui = await fixture(t);
  const {warnings} = recordDiagnostics(ui);
  const calls = [];
  ui.post = async (endpoint, {browseId}) => {
    calls.push(browseId || endpoint);
    if (endpoint === 'search') return {contents: {musicShelfRenderer: {contents: [
      card('Twins', first), card('Twins', second)
    ]}}};
    if (browseId === first) throw Object.assign(Error('Missing profile.'), {httpStatus: 404});
    if (browseId === second) return profile(second, 'Twins', ['MPRE_next']);
    if (browseId === 'MPRE_next') return album([track(0, second, 'Twins')], second, 'Twins');
    throw Error('Unexpected request.');
  };
  assert.equal(await scanArtists(ui, 'Twins'), null);
  const {scan} = await ui.db('imports.status');
  assert.equal(scan.undecided, 2);
  assert.equal(scan.skipped, 0);
  assert.equal(warnings[0].status, 404);
  await ui.db('imports.choose', {job: scan.id, decisions: [
    {index: 0, id: first, use: false}, {index: 0, id: second, use: true}
  ]});
  await ui.restart();
  assert.equal((await scanArtists(ui)).found, 1);
  assert.deepEqual(calls, ['search', first, second, second, 'MPRE_next']);
});

test('An unreadable track cannot hide another song on the same release', async t => {
  const ui = await fixture(t);
  let brokenReads = 0;
  ui.post = async (_, {browseId}) => {
    if (browseId === first) return profile(first, 'Artist', ['MPRE_broken', 'MPRE_empty']);
    if (browseId === 'MPRE_empty') return album([]);
    if (browseId === 'MPRE_broken') {
      brokenReads++;
      return album([{}, track(1, first, 'Artist')]);
    }
    throw Error('Unexpected request.');
  };
  const saved = await scanArtists(ui, first);
  assert.equal(saved.releasesRead, 2);
  assert.equal(saved.unreadableTracks, 1);
  assert.equal(saved.found, 1);
  assert.equal(saved.unfinished, 0);
  assert.equal(brokenReads, 1);
});

test('A missing release list does not discard releases from the same artist or the next artist', async t => {
  const ui = await fixture(t);
  const calls = [];
  ui.post = async (_, {browseId}) => {
    calls.push(browseId);
    if (browseId === first) {
      const result = profile(first, 'First', ['MPRE_early']);
      const shelf = result.contents.musicCarouselShelfRenderer;
      shelf.header.musicCarouselShelfBasicHeaderRenderer.title.navigationEndpoint = {
        browseEndpoint: {browseId: 'MPADfirst', params: 'more'}
      };
      return result;
    }
    if (browseId === 'MPADfirst') return {contents: {}};
    if (browseId === second) return profile(second, 'Second', ['MPRE_late']);
    if (browseId === 'MPRE_early') return album([track(1, first, 'First')], first, 'First');
    if (browseId === 'MPRE_late') return album([track(2, second, 'Second')], second, 'Second');
    throw Error('Unexpected request.');
  };
  assert.equal(await scanArtists(ui, first + ',' + second), null);
  const {scan} = await ui.db('imports.status');
  assert.deepEqual([scan.artistsRead, scan.releasesRead, scan.unfinished, scan.found], [1, 2, 1, 2]);
  assert.equal(calls.filter(id => id === 'MPADfirst').length, 3);
  assert.equal(calls.filter(id => id === second).length, 1);
  await ui.restart();
  calls.length = 0;
  await ui.db('imports.skip', {job: scan.id});
  const last = await scanArtists(ui);
  assert.equal(last.skipped, 1);
  assert.equal(last.found, 2);
  assert.deepEqual(calls, []);
});

test('An unread playlist delays additions but the complete artist scan survives a restart', async t => {
  const ui = await fixture(t);
  await ui.db('refresh.begin', {mode: 'list', playlists: [{id: 'PLone', title: "Alfredo's __I__"}]});
  const calls = [];
  ui.post = async (endpoint, {browseId}) => {
    calls.push(browseId || endpoint);
    if (browseId === first) return profile(first, 'Artist', ['MPRE_one']);
    if (browseId === 'MPRE_one') return album([track(1, first, 'Artist')]);
    throw Error('Unexpected request.');
  };
  const last = await scanArtists(ui, first);
  assert.equal((await addFromCatalog(ui, last.id)).remaining, 1);
  await ui.restart();
  const status = await ui.db('imports.status');
  assert.equal(status.scan, null);
  assert.equal(status.last.id, last.id);
  assert.equal(status.pending, null);
  assert.deepEqual(calls, [first, 'MPRE_one']);
});

test('Canceling an automatic wait preserves the specific failed release and the successful ones', async t => {
  const ui = await fixture(t);
  const pages = [];
  ui.post = async (_, {browseId}) => {
    pages.push(browseId);
    if (browseId === first) return profile(first, 'Artist', ['MPRE_bad', 'MPRE_good']);
    if (browseId === 'MPRE_bad') throw Object.assign(Error('Timeout'), {httpStatus: 503});
    return album([track(1, first, 'Artist')]);
  };
  ui.delay = async () => { throw Object.assign(Error('Canceled.'), {canceled: true}); };
  await assert.rejects(scanArtists(ui, first), /Canceled/);
  assert.deepEqual(pages, [first, 'MPRE_bad', 'MPRE_good']);
  await ui.restart();
  const {scan} = await ui.db('imports.status');
  const [issue] = await ui.db('imports.issues', {job: scan.id});
  assert.deepEqual(scan.firstFailure, {stage: 'release', reason: 'temporary', httpStatus: 503});
  assert.equal(scan.found, 1);
  assert.equal(issue.reason, 'temporary');
  assert.equal(issue.failures, 1);
  assert.ok(issue.due > 0);
  ui.post = async (_, {browseId}) => {
    pages.push(browseId);
    return album([track(2, first, 'Artist')]);
  };
  const saved = await scanArtists(ui);
  assert.equal(saved.recovered, 1);
  assert.equal(saved.found, 2);
  assert.deepEqual(pages, [first, 'MPRE_bad', 'MPRE_good', 'MPRE_bad']);
});

test('A namesake without a profile address cannot turn another artist into the only match', async t => {
  const ui = await fixture(t);
  const {warnings} = recordDiagnostics(ui);
  let repaired = false;
  const reads = [];
  ui.post = async (endpoint, {browseId}) => {
    reads.push(browseId || endpoint);
    if (endpoint === 'search') return {contents: {musicShelfRenderer: {contents: [
      card('Duo', first), repaired ? card('Duo', second) :
        {musicTwoRowItemRenderer: {title: {simpleText: 'Duo'}}}
    ]}}};
    if (browseId === first || browseId === second) return profile(browseId, 'Duo', ['MPRE_shared']);
    if (browseId === 'MPRE_shared') return album([track(1, first, 'Duo')], first, 'Duo');
    throw Error('Unexpected request.');
  };
  const previous = await scanArtists(ui, first);
  reads.length = 0;
  assert.equal(await scanArtists(ui, 'Duo', previous.id), null);
  assert.equal(warnings[0].message, 'Add Songs could not finish looking up a requested artist.');
  assert.equal(reads.includes('MPRE_shared'), false);
  await ui.restart();
  const {scan, last} = await ui.db('imports.status');
  assert.equal(last.id, previous.id);
  assert.equal(scan.unfinished, 1);
  assert.equal(scan.found, 0);
  repaired = true;
  assert.equal(await scanArtists(ui), null);
  assert.equal((await ui.db('imports.status')).scan.undecided, 2);
  assert.equal(reads.includes('MPRE_shared'), false);
});

test('A service error in artist search keeps the previous scan until Music returns a real result', async t => {
  const ui = await fixture(t);
  const {warnings} = recordDiagnostics(ui);
  let repaired = false;
  ui.post = async (endpoint, {browseId}) => {
    if (endpoint === 'search') return {contents: repaired ? {musicShelfRenderer: {contents: []}} :
      {messageRenderer: {text: {simpleText: 'Service unavailable.'}}}};
    if (browseId === first) return profile(first, 'Artist', ['MPRE_previous']);
    if (browseId === 'MPRE_previous') return album([track(1, first, 'Artist')]);
    throw Error('Unexpected request.');
  };
  const previous = await scanArtists(ui, first);
  assert.equal(await scanArtists(ui, 'Duo', previous.id), null);
  assert.equal(warnings[0].message, 'Add Songs could not finish looking up a requested artist.');
  await ui.restart();
  const {scan, last} = await ui.db('imports.status');
  assert.equal(last.id, previous.id);
  assert.equal(scan.unfinished, 1);
  assert.equal(scan.skipped, 0);
  repaired = true;
  const completed = await scanArtists(ui);
  assert.equal(completed.id, scan.id);
  assert.equal(completed.skipped, 1);
  assert.equal(completed.found, 0);
  assert.equal(warnings.at(-1).message, 'YouTube Music found no exact match for a requested artist name.');
});

test('An album title without its address cannot reopen the artist or hide another release', async t => {
  const ui = await fixture(t);
  const {warnings} = recordDiagnostics(ui);
  const reads = [];
  ui.post = async (endpoint, {browseId}) => {
    reads.push(browseId || endpoint);
    if (browseId === first) return profile(first, 'Artist', ['MPRE_previous']);
    if (browseId === 'MPRE_previous') return album([track(1, first, 'Artist')]);
    if (browseId === second) {
      const page = profile(second, 'Duo', ['MPRE_good']);
      page.contents.musicCarouselShelfRenderer.contents.unshift({musicTwoRowItemRenderer: {title: {simpleText: 'Another album'}}});
      return page;
    }
    if (browseId === 'MPRE_good') return album([track(2, second, 'Duo')], second, 'Duo');
    if (browseId === 'MPRE_missing') return album([track(3, second, 'Duo')], second, 'Duo');
    throw Error('Unexpected request.');
  };
  const previous = await scanArtists(ui, first);
  const completed = await scanArtists(ui, second, previous.id);
  assert.match(warnings[0].message, /individual missing links/);
  await ui.restart();
  const {scan, last} = await ui.db('imports.status');
  assert.equal(scan, null);
  assert.equal(last.id, completed.id);
  assert.equal(last.missingLinks, 1);
  assert.equal(last.artistsRead, 1);
  assert.equal(last.releasesRead, 1);
  assert.equal(last.found, 1);
  assert.equal(reads.filter(id => id === second).length, 1);
  assert.equal(reads.filter(id => id === 'MPRE_good').length, 1);
});

const notice = simpleText => ({messageRenderer:{text:{simpleText}}});

test('Add Songs uses the selected results even when other parts of the reply contain warnings', async t => {
  const ui = await fixture(t);
  const {warnings} = recordDiagnostics(ui);
  const shelf = {musicShelfRenderer:{contents:[notice('Showing results near you.'), card('Duo', first)]}};
  const selected = {sectionListRenderer:{contents:[notice('Top results'), {itemSectionRenderer:{contents:[shelf]}}]}};
  const menus = {musicShelfRenderer:{contents:[card('Duo', second), notice('Service unavailable.')]}};
  const calls = [];
  ui.post = async (endpoint, body) => {
    calls.push(body.browseId || endpoint);
    if (endpoint === 'search') return {contents:{tabbedSearchResultsRenderer:{tabs:[
      {tabRenderer:{content:notice('Something went wrong.')}},
      {tabRenderer:{selected:true, content:{...selected, menu:menus}}}
    ]}}};
    if (body.browseId === first) return {...profile(first, 'Duo', ['MPRE_one']), menu:menus};
    if (body.browseId === 'MPRE_one') return album([notice('Available tracks'), track(1, first, 'Duo')], first, 'Duo');
    if (endpoint === 'playlist/create') return {playlistId:'PLone'};
    if (endpoint === 'browse/edit_playlist') return added(body.actions);
    throw Error('Unexpected request.');
  };
  assert.equal((await addMissingSongs(ui, 'Duo')).added, 1);
  assert.deepEqual(calls, ['search',first,'MPRE_one','playlist/create','browse/edit_playlist']);
  assert.deepEqual(warnings, []);
});

function observeSearch(ui, search) {
  const log = createReport('Add Songs', 'Add missing songs', {});
  const privateLog = [], requests = [], writes = [];
  ui.record = text => privateLog.push(text);
  ui.warn = log.warn;
  ui.progress = log.progress;
  ui.rejectedRead = log.rejected;
  ui.post = async (endpoint, body, options) => {
    if (endpoint === 'search') {
      requests.push(body);
      const result = search(requests.length, body);
      log.music(endpoint, body, options, 0, 100, {metadata:{status:200}, result});
      return result;
    }
    if (body.browseId === first || body.browseId === second)
      return profile(body.browseId, 'Private artist', ['MPRE_one']);
    if (body.browseId === 'MPRE_one') return album([track(1, first, 'Private artist')], first, 'Private artist');
    if (endpoint === 'playlist/create') return {playlistId:'PLone'};
    if (endpoint === 'browse/edit_playlist') {
      writes.push(...body.actions.map(action => action.addedVideoId));
      return added(body.actions);
    }
    throw Error('Unexpected artist or request.');
  };
  return {requests, writes, privateLog, report() {
    const text = log.render('Finished with warnings');
    assert.equal(checkedReport(text), text);
    assert.doesNotMatch(text, /Private|UC[A-B]+|MPRE_one|v0000000001|private-token/);
    return text;
  }};
}

const results = (message, ...rows) => ({contents:{tabbedSearchResultsRenderer:{tabs:[
  {tabRenderer:{selected:true, content:{sectionListRenderer:{contents:[
    message, {itemSectionRenderer:{contents:[{musicShelfRenderer:{contents:rows}}]}}
  ]}}}}
]}}});

test('A blank or separate regional message does not cancel a usable exact match', async t => {
  for (const message of [{messageRenderer:{}}, notice('Private content is unavailable in your country.'),
    {messageRenderer:{type:'ERROR',text:{simpleText:'Private text'}}}, notice('No results found.')]) {
    const ui = await fixture(t);
    const check = observeSearch(ui, () => results(message, card('Private artist', first)));
    assert.equal((await addMissingSongs(ui, 'Private artist')).added, 1);
    assert.equal(check.requests.length, 1);
    assert.deepEqual(check.writes, [video(1)]);
    const text = check.report();
    assert.match(text, /Failed attempts: 0/);
    assert.match(text, /Messages beside the artist list: 1/);
    assert.match(text, /Exact artist names with profile links: 1/);
    assert.match(text, /kept the artist results/);
    if (!message.messageRenderer.text) assert.match(text, /Messages without readable text: 1/);
    if (message.messageRenderer.type) assert.match(text, /Messages marked as errors: 1/);
  }
});

test('A message-only reply followed by two results records the failed attempt and uses the one exact match', async t => {
  const ui = await fixture(t);
  const check = observeSearch(ui, attempt => attempt === 1 ? {contents:notice('Private first reply')} :
    results(notice('Private content is unavailable here.'), card('Different', second), card('Private artist', first)));
  assert.equal((await addMissingSongs(ui, 'Private artist')).added, 1);
  assert.deepEqual(check.writes, [video(1)]);
  assert.equal(check.requests.length, 2);
  assert.ok(check.requests.every(body => body.params && body.query === 'Private artist'));
  assert.ok(check.privateLog.some(line => line.includes('Private first reply')));
  const text = check.report();
  assert.match(text, /Failed attempts: 1/);
  assert.match(text, /#1 · search · attempt 1 · HTTP 200[\s\S]*Artist rows: 0/);
  assert.match(text, /#2 · search · attempt 2 · HTTP 200[\s\S]*Artist rows: 2/);
  assert.match(text, /Artist rows with profile links: 2/);
  assert.match(text, /Exact artist names with profile links: 1/);
});

function typedCard(name, id, type = 'ARTIST') {
  const item = card(name, id).musicTwoRowItemRenderer;
  item.navigationEndpoint.browseEndpoint.browseEndpointContextSupportedConfigs =
    {browseEndpointContextMusicConfig:{pageType:'MUSIC_PAGE_TYPE_' + type}};
  return {musicCardShelfRenderer:item};
}

test('Two absent artist lists lead to a general search that accepts only an exact artist link', async t => {
  const ui = await fixture(t);
  const check = observeSearch(ui, attempt => attempt < 3 ? {contents:notice('Private message')} :
    {contents:{sectionListRenderer:{contents:[typedCard('Private artist', second, 'USER_CHANNEL'),
      card('Private artist', second), typedCard('Private artist', first),
      {itemSectionRenderer:{contents:[typedCard('Private artist', 'MPLA' + first)]}}]}}});
  assert.equal((await addMissingSongs(ui, 'Private artist')).added, 1);
  assert.equal(check.requests.length, 3);
  assert.deepEqual(check.requests[2], {query:'Private artist'});
  assert.deepEqual(check.writes, [video(1)]);
  const text = check.report();
  assert.match(text, /Failed attempts: 2/);
  assert.match(text, /General search used: 1/);
  assert.match(text, /Distinct matching profiles so far: 1/);
});

test('A general search cannot turn a song or ordinary channel into an artist', async t => {
  const ui = await fixture(t);
  const check = observeSearch(ui, attempt => attempt < 3 ? {contents:notice('Private text')} :
    {contents:{sectionListRenderer:{contents:[typedCard('Private artist', second, 'USER_CHANNEL'),
      card('Private artist', first), typedCard('Someone else', first)]}}});
  assert.equal(await addMissingSongs(ui, 'Private artist'), null);
  assert.deepEqual(check.writes, []);
  assert.equal((await ui.db('imports.status')).scan.unfinished, 1);
  assert.match(check.report(), /general search did not confirm an exact artist match/);
});

test('The next page can reveal another namesake even after a notice and a good first match', async t => {
  const ui = await fixture(t);
  const next = {continuationItemRenderer:{continuationEndpoint:{continuationCommand:{token:'private-token'}}}};
  const check = observeSearch(ui, (attempt, body) => body.continuation ?
    {continuationContents:{musicShelfContinuation:{contents:[{messageRenderer:{}}, card('Private artist', second)]}}} :
    results({messageRenderer:{}}, card('Private artist', first), next));
  assert.equal(await addMissingSongs(ui, 'Private artist'), null);
  assert.equal((await ui.db('imports.status')).scan.undecided, 2);
  assert.deepEqual(check.writes, []);
  assert.equal(check.requests.length, 2);
  const text = check.report();
  assert.match(text, /Next artist pages announced: 1/);
  assert.match(text, /Messages inside the artist list: 1/);
  assert.match(text, /Distinct matching profiles so far: 2/);
});

test('Resuming an exhausted name lookup gives the next usable reply a chance without reentering the name', async t => {
  const ui = await fixture(t);
  const old = observeSearch(ui, () => ({contents:notice('Private message')}));
  assert.equal(await addMissingSongs(ui, 'Private artist'), null);
  assert.equal(old.requests.length, 3);
  const {scan} = await ui.db('imports.status');
  await ui.restart();
  const resumed = observeSearch(ui, attempt => attempt === 1 ? {contents:notice('Private message')} :
    results({messageRenderer:{}}, card('Private artist', first)));
  const saved = await addMissingSongs(ui);
  assert.equal(saved?.id, scan.id);
  assert.equal(saved.added, 1);
  assert.equal(saved.recovered, 1);
  assert.deepEqual(resumed.requests.map(body => body.query), ['Private artist','Private artist']);
  assert.deepEqual(resumed.writes, [video(1)]);
  assert.match(resumed.report(), /#2 · search · attempt 2 · HTTP 200/);
});

test('Three unsuccessful searches preserve the previous queue, end the lookup and explain all attempts', async t => {
  const ui = await fixture(t);
  ui.post = async (endpoint, body) => body.browseId === first ? profile(first, 'Duo', ['MPRE_one']) :
    album([track(1, first, 'Duo')], first, 'Duo');
  const previous = await scanArtists(ui, first);
  const log = createReport('Add Songs','Add missing songs',{app:'5.4.1',firefox:'162',os:'linux'});
  const updates = [], waits = [];
  ui.activity = ui.report = text => updates.push(text);
  ui.delay = ms => waits.push(ms);
  ui.progress = facts => log.progress(facts);
  ui.warn = (...args) => log.warn(...args);
  ui.rejectedRead = (...args) => log.rejected(...args);
  ui.post = async (endpoint, body, options) => {
    const result = {contents:notice('Private warning text')};
    log.music(endpoint, body, options, 0, 100, {metadata:{status:200}, result});
    return result;
  };
  assert.equal(await addMissingSongs(ui, 'Private name', previous.id), null);
  assert.equal(waits.length, 2);
  assert.match(updates.at(-2), /Saving the lookup/);
  assert.match(updates.at(-1), /Resume Add Songs/);
  const report = log.render('Finished with warnings');
  assert.equal(checkedReport(report), report);
  assert.match(report, /Failed attempts: 3/);
  assert.match(report, /Artist and release attempts: 3/);
  assert.match(report, /message instead of a list of artists/);
  for (let attempt = 1; attempt <= 3; attempt++)
    assert.ok(report.includes('#' + attempt + ' · search · attempt ' + attempt + ' · HTTP 200'));
  assert.equal(report.match(/Warning at /g).length, 3);
  assert.match(report, /General search used: 1/);
  assert.doesNotMatch(report, /Private/);
  await ui.restart();
  const {scan, last} = await ui.db('imports.status');
  assert.equal(last.id, previous.id);
  assert.equal(last.remaining, 1);
  assert.equal(scan.unfinished, 1);
  ui.post = async () => ({contents:notice('No results found.')});
  assert.equal((await addMissingSongs(ui)).skipped, 1);
});

test('A failed status, an error alert or a damaged results list prevents automatic selection', async t => {
  for (const extra of [{status:'STATUS_ERROR'}, {alerts:[{alertRenderer:{type:'ERROR'}}]},
    {error:{code:502}}, {row:notice('Some results could not be loaded.')}, {row:{alertRenderer:{type:'ERROR'}}},
    {row:{messageRenderer:{type:'ERROR',text:{simpleText:'No results.'}}}}]) {
    const ui = await fixture(t);
    const {row, ...fields} = extra;
    const attempts = [];
    ui.post = async endpoint => {
      attempts.push(endpoint);
      return {...fields, contents:{musicShelfRenderer:{contents:[card('Duo', first), ...(row ? [row] : [])]}}};
    };
    assert.equal(await addMissingSongs(ui, 'Duo'), null);
    assert.deepEqual(attempts, ['search','search','search']);
    assert.equal((await ui.db('imports.status')).scan.unfinished, 1);
  }
});

test('A damaged second search page cannot make the first namesake the only match', async t => {
  const ui = await fixture(t);
  recordDiagnostics(ui);
  const next = {continuationItemRenderer:{continuationEndpoint:{continuationCommand:{token:'page2'}}}};
  let broken = true;
  ui.post = async (endpoint, body) => {
    if (endpoint !== 'search') return profile(body.browseId, 'Duo', []);
    if (!body.continuation) return {contents:{musicShelfRenderer:{contents:[card('Duo', first), next]}}};
    return {continuationContents:{musicShelfContinuation:{contents:broken ?
      [notice('Service unavailable.')] : [notice('More results'), card('Duo', second)]}}};
  };
  assert.equal(await scanArtists(ui, 'Duo'), null);
  assert.equal((await ui.db('imports.status')).scan.unfinished, 1);
  await ui.restart();
  broken = false;
  assert.equal(await scanArtists(ui), null);
  assert.equal((await ui.db('imports.status')).scan.undecided, 2);
});

test('A release shelf can continue without a separate link to the full catalog', async t => {
  const ui = await fixture(t);
  recordDiagnostics(ui);
  const next = {continuationItemRenderer:{continuationEndpoint:{continuationCommand:{token:'page2'}}}};
  ui.post = async (_, body) => {
    if (body.browseId === first) {
      const result = profile(first, 'Duo', ['MPRE_first']);
      result.contents.musicCarouselShelfRenderer.contents.push(next);
      return result;
    }
    if (body.continuation === 'page2') return {continuationContents:{musicShelfContinuation:{
      contents:[card('Album', 'MPRE_second')]}}};
    return album([track(body.browseId === 'MPRE_first' ? 1 : 2, first, 'Duo')], first, 'Duo');
  };
  const saved = await scanArtists(ui, first);
  assert.equal(saved.found, 2);
});

test('Music receives the first release before the next page. Bad entries do not stop other additions', async t => {
  const ui = await fixture(t);
  const order = [], sent = [], counters = [];
  ui.tally = scan => counters.push(scan);
  ui.post = async (endpoint, body) => {
    order.push(body.browseId || body.continuation || endpoint);
    if (body.browseId === first) {
      const result = profile(first, 'Duo', ['MPRE_first', 'VLother', '']);
      result.contents.musicCarouselShelfRenderer.contents.push(
        {continuationItemRenderer:{continuationEndpoint:{continuationCommand:{token:'page2'}}}});
      return result;
    }
    if (body.continuation === 'page2') return {continuationContents:{musicShelfContinuation:{
      contents:['MPRE_first','MPRE_broken','MPRE_last'].map(id => card('Album', id))}}};
    if (body.browseId === 'MPRE_first') return album([track(1, first, 'Duo'), {}], first, 'Duo');
    if (body.browseId === 'MPRE_broken') return {};
    if (body.browseId === 'MPRE_last') return album([track(1, first, 'Duo'),track(2, first, 'Duo')], first, 'Duo');
    if (endpoint === 'playlist/create') return {playlistId:'PLone'};
    if (endpoint === 'browse/edit_playlist') {
      sent.push(...body.actions.map(a => a.addedVideoId));
      return added(body.actions);
    }
    throw Error('Unexpected request.');
  };
  const last = await addMissingSongs(ui, first);
  assert.deepEqual(order.slice(0,5), [first, 'MPRE_first','playlist/create','browse/edit_playlist','page2']);
  assert.deepEqual(sent, [video(1),video(2)]);
  assert.equal(last.missingLinks, 1);
  assert.equal(last.unreadableTracks, 1);
  assert.equal(last.releasesSkipped, 1);
  assert.equal(last.unfinished, 0);
  assert.equal(last.artistsRead, 1);
  assert.equal(last.releasesRead, 2);
  assert.equal(last.added, 2);
  assert.ok(counters.some(job => job.added === 1 && job.artistsRead === 0));
  assert.equal((await ui.db('collection.status')).songs, 2);
  assert.equal((await ui.db('imports.status')).scan, null);
});

test('A lost edit during discovery survives restart and cannot be discarded or sent twice', async t => {
  const ui = await fixture(t);
  let edits = 0, releases = 0;
  ui.post = async (endpoint, {browseId}) => {
    if (browseId === first) return profile(first, 'Artist', ['MPRE_one']);
    if (browseId === 'MPRE_one') {
      releases++;
      return album([track(0, first, 'Artist')]);
    }
    if (endpoint === 'playlist/create') return {playlistId:'PLone'};
    if (endpoint === 'browse/edit_playlist') {
      edits++;
      throw Error('Reply lost');
    }
    throw Error('Unexpected request.');
  };
  await assert.rejects(addMissingSongs(ui, first), /Reply lost/);
  await ui.restart();
  const {scan, pending, last} = await ui.db('imports.status');
  assert.equal(last, null);
  assert.equal(scan.id, pending.job);
  assert.equal(scan.remaining, 1);
  await assert.rejects(ui.db('imports.discard', {job:scan.id}), /unconfirmed/);
  await assert.rejects(addMissingSongs(ui), /unconfirmed/);
  ui.refreshPlaylist = id => ui.db('refresh.one', {id, title:pending.title, owned:true, change:1,
    rows:[{id:video(0), title:'Song 0', artists:[{id:first,name:'Artist'}]}]});
  await checkSavedAdditions(ui, scan, pending);
  const saved = await addMissingSongs(ui);
  assert.equal(saved.added, 1);
  assert.equal(saved.remaining, 0);
  assert.equal(edits, 1);
  assert.equal(releases, 1);
});

test('A canceled request resumes with the additions already saved and no duplicate releases', async t => {
  const ui = await fixture(t);
  const sent = [], albums = [];
  let cancel = true;
  ui.checkpoint = () => {
    if (cancel && sent.length) throw Object.assign(Error('Canceled'), {canceled:true});
  };
  ui.post = async (endpoint, body) => {
    if (body.browseId === first) return profile(first, 'Artist', ['MPRE_first','MPRE_last']);
    if (body.browseId?.startsWith('MPRE')) {
      albums.push(body.browseId);
      return album([track(body.browseId === 'MPRE_first' ? 1 : 2, first, 'Artist')]);
    }
    if (endpoint === 'playlist/create') return {playlistId:'PLone'};
    sent.push(...body.actions.map(a => a.addedVideoId));
    return added(body.actions);
  };
  await assert.rejects(addMissingSongs(ui, first), /Canceled/);
  await ui.restart();
  cancel = false;
  assert.equal((await ui.db('imports.status')).scan.added, 1);
  assert.equal((await addMissingSongs(ui)).added, 2);
  assert.deepEqual(sent, [video(1),video(2)]);
  assert.deepEqual(albums, ['MPRE_first','MPRE_last']);
});

test('An early linked song survives a restart. Only unique names qualify after the last lookup', async t => {
  const ui = await fixture(t);
  const third = 'UC' + 'C'.repeat(22);
  const calls = [], sent = [], counters = [];
  let stop = true;
  ui.tally = scan => counters.push(scan);
  ui.checkpoint = () => {
    if (stop && sent.length) throw Object.assign(Error('Canceled'), {canceled:true});
  };
  ui.post = async (endpoint, body) => {
    const id = body.browseId;
    calls.push(id || endpoint);
    if (id === first) return profile(id, 'Duo', ['MPRE_shared']);
    if (id === second) return profile(id, 'Solo', ['MPRE_shared']);
    if (id === third) return profile(id, 'Duo', []);
    if (id === 'MPRE_shared') return album([
      track(1, first, 'Duo'), track(2, null, 'Duo'), track(3, second, 'Solo'),
      track(4, null, 'Solo'), track(1, null, 'Solo'), track(5, 'UCother', 'Solo')
    ], first, 'Various Artists');
    if (endpoint === 'playlist/create') return {playlistId:'PLone'};
    if (endpoint === 'browse/edit_playlist') {
      sent.push(body.actions.map(a => a.addedVideoId));
      return added(body.actions);
    }
    throw Error('Unexpected request.');
  };
  await assert.rejects(addMissingSongs(ui, [first, second, third].join(',')), /Canceled/);
  assert.deepEqual(calls, [first, 'MPRE_shared', 'playlist/create', 'browse/edit_playlist']);
  assert.deepEqual(sent, [[video(1)]]);
  stop = false;
  await ui.restart();
  const {scan} = await ui.db('imports.status');
  assert.deepEqual([scan.resolved, scan.requested, scan.added, scan.deferredNames], [1, 3, 1, 3]);
  const last = await addMissingSongs(ui);
  assert.deepEqual(calls.slice(4), [second, 'browse/edit_playlist', third, 'browse/edit_playlist']);
  assert.deepEqual(sent, [[video(1)], [video(3)], [video(4)]]);
  assert.deepEqual([last.found, last.added, last.remaining, last.releasesRead], [3, 3, 0, 1]);
  assert.equal(last.deferredNames, 0);
  assert.ok(counters.some(c => c.added === 2 && c.resolved === 2 && c.deferredNames === 3));
});

test('A later alias qualifies a song on a saved album before the final artist lookup', async t => {
  const ui = await fixture(t);
  const third = 'UC' + 'C'.repeat(22);
  const calls = [], sent = [];
  ui.post = async (endpoint, body) => {
    const id = body.browseId;
    calls.push(id || endpoint);
    if (id === first) return profile(id, 'Band', ['MPRE_shared']);
    if (id === second) return profile(id, 'Band', ['MPRE_shared'], first);
    if (id === third) return profile(id, 'Other', []);
    if (id === 'MPRE_shared') return album([track(1, second, 'Band')], second, 'Band');
    if (endpoint === 'playlist/create') return {playlistId:'PLone'};
    if (endpoint === 'browse/edit_playlist') {
      sent.push(...body.actions.map(a => a.addedVideoId));
      return added(body.actions);
    }
    throw Error('Unexpected request.');
  };
  const last = await addMissingSongs(ui, [first, second, third].join(','));
  assert.deepEqual(calls, [first, 'MPRE_shared', second, 'playlist/create', 'browse/edit_playlist', third]);
  assert.deepEqual(sent, [video(1)]);
  assert.deepEqual([last.matched, last.artistsRead, last.releasesRead], [2, 2, 1]);
});

test('A lookup failure and a namesake awaiting a decision cannot block linked songs', async t => {
  const ui = await fixture(t);
  const third = 'UC' + 'C'.repeat(22);
  const attempts = [], sent = [];
  ui.post = async (endpoint, body) => {
    const id = body.browseId;
    if (endpoint === 'search') {
      attempts.push(sent.slice());
      if (attempts.length === 1) throw Object.assign(Error('Temporary failure'), {httpStatus:503});
      return {contents:{musicShelfRenderer:{contents:[card('Band', second), card('Band', third)]}}};
    }
    if (id === first) return profile(id, 'Band', ['MPRE_shared']);
    if (id === second || id === third) return profile(id, 'Band', ['MPRE_shared']);
    if (id === 'MPRE_shared') return album([
      track(1, first, 'Band'), track(2, null, 'Band'), track(3, second, 'Band'), track(4, third, 'Band')
    ], first, 'Various Artists');
    if (endpoint === 'playlist/create') return {playlistId:'PLone'};
    if (endpoint === 'browse/edit_playlist') {
      sent.push(...body.actions.map(a => a.addedVideoId));
      return added(body.actions);
    }
    throw Error('Unexpected request.');
  };
  assert.equal(await addMissingSongs(ui, 'Band, ' + first), null);
  assert.deepEqual(attempts, [[], [video(1)]]);
  const {scan} = await ui.db('imports.status');
  assert.deepEqual([scan.undecided, scan.added, scan.recovered], [2, 1, 1]);
  await ui.db('imports.choose', {job:scan.id, decisions:[
    {index:0, id:second, use:true}, {index:0, id:third, use:false}
  ]});
  await ui.restart();
  const last = await addMissingSongs(ui);
  assert.equal(last.releasesRead, 1);
  assert.deepEqual(sent, [video(1), video(3)]);
});

test('A request for 340 artists keeps all useful catalogs when 292 have missing links', async t => {
  const ui = await fixture(t);
  const channel = n => 'UC' + String(n).padStart(22, '0');
  const channels = Array.from({length:340}, (_, i) => channel(i));
  const edits = [], warnings = [], operations = [];
  let playlists = 0, releaseReads = 0, lookups = 0, firstEdit;
  ui.warn = text => warnings.push(text);
  const log = [];
  ui.record = text => log.push(text);
  ui.report = text => operations.push(text);
  ui.post = async (endpoint, body) => {
    const id = body.browseId;
    if (id?.startsWith('UC')) {
      lookups++;
      const n = Number(id.slice(2));
      const ids = ['MPRE_' + n];
      if (n < 292) ids.push('');
      if (n < 4) ids.push('MPRE_empty' + n);
      return profile(id, 'Artist ' + n, ids);
    }
    if (id?.startsWith('MPRE_empty')) return {};
    if (id?.startsWith('MPRE_')) {
      const n = Number(id.slice(5));
      releaseReads++;
      return album([track(n, channel(n), 'Artist ' + n)], channel(n), 'Artist ' + n);
    }
    if (endpoint === 'playlist/create') return {playlistId:'PL' + (++playlists)};
    if (endpoint === 'browse/edit_playlist') {
      firstEdit ??= lookups;
      edits.push(...body.actions.map(a => a.addedVideoId));
      return added(body.actions);
    }
    throw Error('Unexpected request.');
  };
  const last = await addMissingSongs(ui, channels.join('\n'));
  assert.equal(firstEdit, 1);
  assert.equal(lookups, 340);
  assert.equal(last.artistsRead, 340);
  assert.equal(last.missingLinks, 292);
  assert.equal(last.linksChecked, 636);
  assert.equal(last.releases, 344);
  assert.equal(last.releasesSkipped, 4);
  assert.equal(last.releasesRead, 340);
  assert.equal(releaseReads, 340);
  assert.equal(last.added, 340);
  assert.equal(new Set(edits).size, 340);
  assert.equal(edits.length, 340);
  assert.equal(last.remaining, 0);
  assert.equal(operations.filter(s => s.startsWith('Reading releases for')).length, 340);
  assert.equal(warnings.filter(s => s.includes('individual missing links')).length, 1);
  assert.equal(log.filter(s => s.includes('Missing release links')).length, 292);
  assert.ok(log.some(s => s.startsWith('Skipped ')));
  assert.ok(!operations.some(s => /Missing release links|^Skipped |warning/i.test(s)));
  assert.match(operations.at(-1), /340 songs.*skipped 4 names, artist pages or releases/);
  assert.equal((await ui.db('imports.status')).scan, null);
});

test('Rates use new work only. Missing links, artists and releases have independent denominators', () => {
  const values = importStatistics({requested:340, resolved:340, matched:340, artistsRead:339, artistsPartial:1,
    releases:118295, releasesRead:118291, releasesSkipped:4, linksChecked:200000, missingLinks:292,
    added:100050, found:977765, remaining:600000}, {releasesRead:118281, added:100000}, 30000);
  assert.equal(values.releaseSpeed, '20');
  assert.equal(values.songSpeed, '100');
  assert.equal(values.artistsLeft, '0');
  assert.equal(values.releasesLeft, '0');
  assert.equal(values.links, '292 (0.15%)');
  assert.equal(values.missed, '4 (<0.01%)');
  assert.equal(values.artistsPartial, '1 (0.29%)');
});

test('The dashboard follows new operations and copies even the lines outside the visible log', async t => {
  const buttons = new Map();
  let log, copied;
  const panel = createImportProgress((tag, attrs, ...items) => {
    const node = {scrollIntoView() {}, scrollHeight:1000, ...attrs};
    if (tag === 'button') buttons.set(items[0], node);
    if (tag === 'textarea') log = node;
    return node;
  });
  const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', {configurable:true, value:{
    clipboard:{async writeText(text) {copied = text;}}
  }});
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'navigator', original);
    else delete globalThis.navigator;
  });
  panel.begin('Add missing songs');
  try {
    for (let i=1; i<=1250; i++) panel.record('Reading release ' + i);
    panel.pause(true);
    assert.equal(log.scrollTop, log.scrollHeight);
    assert.equal(log.value.split('\n').length, 300);
    buttons.get('Pause scrolling').onclick();
    panel.record('New line while reading older entries');
    panel.pause(false);
    assert.doesNotMatch(log.value, /New line/);
    await buttons.get('Copy entire log').onclick();
    assert.equal(copied.split('\n').length, 1254);
    assert.match(copied, /Add missing songs/);
    assert.match(copied, /Reading release 1\n/);
    assert.match(copied, /Reading release 1250/);
    assert.match(copied, /New line/);
    buttons.get('Pause scrolling').onclick();
    assert.match(log.value, /New line/);
  } finally {
    panel.finish();
  }
});

test('each operation measures only new work in active minutes, and averages all saved groups', () => {
  for (const [tool, metric] of [['artists','Profiles checked'], ['duplicates','Repeated songs reviewed'], ['likes','Songs liked']]) {
    const stats = operationStatistics(tool, {[metric]:125}, {[metric]:120}, 30000);
    assert.equal(stats.speed, '10');
    assert.equal(stats[metric], '125');
  }
  const current = {'Songs accepted':149, 'Completed groups':3, 'Songs not yet sent':51};
  const stats = operationStatistics('random', current, {'Songs accepted':99}, 60000);
  assert.equal(stats.speed, '50');
  assert.equal(stats['Songs per completed group'], '49.67');
  assert.equal(stats.estimate, '00:01:01');
  assert.equal(operationStatistics('random', current, current, 0).speed, '—');
});
