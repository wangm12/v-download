const assert = require('node:assert/strict')
const { test } = require('node:test')
require('../../extension/media-patterns.js')
const media = globalThis.VDownloadMediaPatterns

function candidate(path, timestamp, frameId = 0) {
  return {
    url: 'https://cdn.example' + path,
    type: 'hls',
    source: 'network',
    timestamp,
    sourceContext: { version: 1, pageUrl: 'https://video.example/watch', tabId: 1, frameId }
  }
}

test('independent playlists remain unselected until inspection confirms their relationship', () => {
  const master = candidate('/entry.m3u8', 1000)
  const low = candidate('/360/index.m3u8', 1200)
  const selected = (items) => media.selectDefaultMedia(media.classifyMediaRole(items, {})).map((item) => item.url)
  assert.deepEqual(selected([master, low]), [])
  master.inspection = { kind: 'hls-master', resources: [{ relation: 'variant', url: low.url }] }
  assert.deepEqual(selected([master, low]), [master.url])
  assert.deepEqual(selected([master, low, candidate('/next-episode.m3u8', 1800)]), [])
  assert.deepEqual(selected([master, { ...low, sourceContext: { ...low.sourceContext, frameId: 9 } }]), [])
})

test('a signed resource refresh preserves content parameters, requesting frame and the wire URL', () => {
  const old = candidate('/playlist?key=ep1&sig=old', 1)
  const fresh = candidate('/playlist?key=ep1&sig=a%2Fb', 2)
  const otherEpisode = candidate('/playlist?key=ep2&sig=new', 3)
  const otherFrame = candidate('/playlist?key=ep1&sig=foreign', 4, 2)
  assert.equal(media.mergeCandidates([fresh, otherEpisode, old, otherFrame]).length, 3)
  assert.equal(media.pickRefreshedSniffedCandidate(old, [fresh, otherEpisode, otherFrame]).url, fresh.url)
  assert.equal(media.pickRefreshedSniffedCandidate(old, [otherEpisode, otherFrame]), null)
})

test('a source change excludes old episodes from Smart while initial discovery includes earlier manifests', () => {
  const old = candidate('/episode-one.m3u8', 1000)
  const next = candidate('/episode-two.m3u8', 5000)
  assert.deepEqual(media.filterSniffedForOverlay([old, next], 5000), [next])
  assert.deepEqual(media.filterSniffedForOverlay([old, next], 0), [old, next])
})

test('HLS MIME or extension identifies a playlist in a segment directory without admitting segment files', () => {
  assert.equal(media.inferType('https://cdn.example/stream', 'audio/x-mpegurl'), 'hls')
  assert.equal(media.isReliableCandidate({ url: 'https://cdn.example/segment-1/index.m3u8' }), true)
  assert.equal(media.isReliableCandidate({ url: 'https://cdn.example/segment-1.ts', mime: 'video/mp2t' }), false)
  assert.equal(media.isReliableCandidate({ url: 'https://cdn.example/content', mime: 'text/plain' }), false)
})
