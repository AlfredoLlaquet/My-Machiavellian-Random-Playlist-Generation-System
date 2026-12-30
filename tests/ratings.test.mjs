import { test } from 'node:test';
import assert from 'node:assert/strict';
import { playback, queueRatings } from '../extension/ratings.js';

const id = 'video000001', other = 'video000002';
const entry = (fields = {}) => ({ content: { playlistPanelVideoRenderer: { videoId: id, ...fields } } });
const action = (status, videoId) => ({ likeEndpoint: { target: { videoId }, status } });

test('An unsuccessful playback lookup overrides an apparently playable song', async () => {
  const warnings = [];
  const ui = {post:async () => ({status:'STATUS_FAILED', playabilityStatus:{status:'OK'}}),
    warn:(_message, _counts, cause) => warnings.push(cause.message)};
  assert.equal(await playback(ui, id), null);
  assert.deepEqual(warnings, ['YouTube Music reported a problem checking playback.']);
});

test('an offer to remove a rating identifies the current choice, but an offer to dislike does not', () => {
  function read(first, second, isToggled, videoId = id) {
    const item = { toggleMenuServiceItemRenderer: {
      defaultServiceEndpoint: action(first, videoId), toggledServiceEndpoint: action(second, videoId), isToggled
    } };
    const row = entry({ menu: { menuRenderer: { items: [item] } } });
    return queueRatings({ queueDatas: [row] }, [id]);
  }
  assert.deepEqual(read('DISLIKE', 'INDIFFERENT', false), []);
  assert.deepEqual(read('LIKE', 'INDIFFERENT', false), []);
  assert.deepEqual(read('INDIFFERENT', 'DISLIKE', true), []);
  assert.deepEqual(read('DISLIKE', 'INDIFFERENT', true, other), []);
  assert.deepEqual(read('DISLIKE', 'INDIFFERENT', true), [{ id, rating: 'dislike' }]);
  assert.deepEqual(read('INDIFFERENT', 'LIKE', false), [{ id, rating: 'like' }]);
});

test('both rating buttons must be off to establish an unrated song', () => {
  const button = (status, isToggled) => ({ toggleButtonRenderer: {
    isToggled, defaultServiceEndpoint: action(status, id)
  } });
  function read(...topLevelButtons) {
    const row = entry({ menu: { menuRenderer: { topLevelButtons } } });
    return queueRatings({ queueDatas: [row] }, [id]);
  }
  assert.deepEqual(read(button('LIKE', false)), []);
  assert.deepEqual(read(button('LIKE', false), button('DISLIKE', false)), [{ id, rating: 'unrated' }]);
  assert.deepEqual(read(button('DISLIKE', true)), [{ id, rating: 'dislike' }]);
  assert.deepEqual(read(button('LIKE', true), button('DISLIKE', true)), []);
});

test('an alternate recording and a button targeting another video cannot change the requested rating', () => {
  const button = { likeButtonRenderer: { likeStatus: 'DISLIKE', target: { videoId: other } } };
  const primaryRenderer = entry({ menu: { menuRenderer: { topLevelButtons: [button] } } }).content;
  const alternate = entry({ videoId: other, likeStatus: 'DISLIKE' }).content;
  const wrapper = { primaryRenderer, counterpart: [{ counterpartRenderer: alternate }] };
  const queueDatas = [{ content: { playlistPanelVideoWrapperRenderer: wrapper } }];
  assert.deepEqual(queueRatings({ queueDatas }, [id, other]), []);
  assert.deepEqual(queueRatings({ queueDatas: [...queueDatas, entry({ likeStatus: 'LIKE' })] }, [id]),
    [{ id, rating: 'like' }]);
});
