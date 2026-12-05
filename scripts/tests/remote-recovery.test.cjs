const assert = require('node:assert/strict')
const test = require('node:test')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { buildSync } = require('esbuild')

const serviceCode = buildSync({
  entryPoints: [path.join(__dirname, '../../src/main/remoteJobService.ts')],
  bundle: true, platform: 'node', format: 'cjs', write: false,
  external: ['./downloadManager', './database', './settings', './playlistList', './videoInfoResolver', './securityValidation', './worklog']
}).outputFiles[0].text
const jobId = 'fixture001'
const playlistUrl = 'https://www.youtube.com/playlist?list=PLfixture'
const episode = (index) => 'https://www.youtube.com/watch?v=fixture' + index
const items = [1, 2, 3].map((index) => ({
  id: String(index), pageUrl: episode(index), title: 'Episode ' + index, playlistIndex: index,
  duration: 20, thumbnail: '', channel: ''
}))
const turn = () => new Promise((resolve) => setImmediate(resolve))

function fixture(t, fields, initialRows) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vdl-job-recovery-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const store = path.join(dir, 'jobs.json')
  const job = {
    id: jobId, url: playlistUrl, title: 'Series', error: null, downloadTaskIds: [],
    outputDir: path.join(dir, 'remote-jobs', jobId), createdAt: '', updatedAt: '',
    cancelled: false, attempts: {}, lastTaskStatus: {}, ...fields
  }
  fs.writeFileSync(store, JSON.stringify({ [jobId]: job }))
  const rows = new Map(initialRows.map((row) => [row.id, row]))
  function boot({ list, inserted = () => {}, mode = 'fanout' }) {
    const mocks = {
      './database': {
        getDownloadsByIds: (ids) => ids.map((id) => rows.get(id)).filter(Boolean),
        getRemoteJobDownloads: (id) => [...rows.values()].filter((row) => row.remoteJobId === id)
      },
      './settings': { getCookiesPath: () => '', get: (name) => ({ youtubePlaylistMode: mode, downloadDir: dir })[name] },
      './securityValidation': { assertSafeRemoteUrl: async () => true },
      './playlistList': { listPlaylistEntries: list },
      './downloadManager': {
        addDownloadListener: () => {}, resumeInterrupted: () => {}, cancelTask: () => {},
        addRemoteTask: (options, owner) => {
          const row = { id: randomUUID(), url: options.url, playlist_index: options.playlistIndex,
            remoteJobId: owner.id, status: 'queued', progress: 0 }
          rows.set(row.id, row)
          inserted(row)
          return row
        }
      },
      './worklog': { worklog: () => {} }, './videoInfoResolver': {}
    }
    const module = { exports: {} }
    new Function('require', 'module', 'exports', serviceCode)((id) => mocks[id] || require(id), module, module.exports)
    const service = module.exports
    service.configureRemoteJobStore(store)
    service.attachRemoteJobListener()
    return service
  }
  return { boot, rows, store }
}

test('legacy partial playlist survives two interrupted admissions, preserves trusted IDs and the original listed entries', async (t) => {
  const first = { id: 'legacy-first', url: episode(1), playlist_index: 1, status: 'queued', progress: 0 }
  const { boot, rows, store } = fixture(t, { downloadTaskIds: [first.id], lastTaskStatus: { [first.id]: 'queued' } }, [first])
  let signal
  let service = boot({ mode: 'native', list: (_url, _cookies, _engine, options) => {
    assert.equal(options.deferThumbnails, true)
    signal = options.signal
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('cancelled'))))
  } })
  await turn()
  assert.ok(signal)
  await service.stopRemoteJobService()
  assert.equal(signal.aborted, true)
  first.status = 'complete'
  first.progress = 100

  let interruptedStore, interruptedRows
  service = boot({ mode: 'native', list: async () => ({ items, playlistTitle: 'Series' }), inserted: (row) => {
    if (row.playlist_index !== 2) return
    interruptedStore = fs.readFileSync(store)
    interruptedRows = [...rows.values()].map((r) => ({ ...r }))
  } })
  await turn()
  assert.ok(interruptedStore)
  await service.stopRemoteJobService()
  fs.writeFileSync(store, interruptedStore)
  rows.clear()
  for (const row of interruptedRows) rows.set(row.id, row)

  const inserted = []
  service = boot({ mode: 'native', list: () => { throw Error('a persisted playlist was fetched twice') },
    inserted: (row) => inserted.push(row.playlist_index) })
  await turn()
  assert.deepEqual(inserted, [3])
  assert.equal(service.getStoredJob(jobId).downloadTaskIds[0], first.id)
  assert.equal(service.getStoredJob(jobId).downloadTaskIds.length, 3)
  assert.equal(new Set(service.getStoredJob(jobId).downloadTaskIds).size, 3)
  assert.equal(service.getStoredJob(jobId).error, null)
  await service.stopRemoteJobService()
})

test('removing paused history terminates a remote job and clearing completed history preserves completion', async (t) => {
  const paused = { id: 'part-1', url: episode(1), status: 'paused', progress: 35 }
  const { boot, rows } = fixture(t, { url: episode(1), downloadTaskIds: [paused.id], lastTaskStatus: { [paused.id]: 'paused' } }, [paused])
  let service = boot({})
  rows.delete(paused.id)
  assert.equal(service.getJobRecord(jobId).status, 'cancelled')
  await service.stopRemoteJobService()
  service = boot({})
  assert.equal(service.getStoredJob(jobId).lastTaskStatus[paused.id], 'cancelled')
  await service.stopRemoteJobService()

  const completed = fixture(t, { downloadTaskIds: [paused.id], lastTaskStatus: { [paused.id]: 'complete' } }, [])
  const history = completed.boot({})
  assert.equal(history.getJobRecord(jobId).status, 'complete')
  assert.equal(history.getJobRecord(jobId).progress, 100)
  await history.stopRemoteJobService()
})

test('a changed legacy playlist never substitutes a different episode for an admitted index', async (t) => {
  const first = { id: 'old-task', url: episode(9), playlist_index: 1, status: 'queued', progress: 0 }
  const { boot, rows } = fixture(t, { downloadTaskIds: [first.id] }, [first])
  const service = boot({ list: async () => ({ items, playlistTitle: 'Series' }) })
  await turn()
  const record = service.getJobRecord(jobId)
  assert.equal(record.status, 'error')
  assert.equal(record.error.code, 'collection_item_failed')
  assert.equal(rows.size, 1)
  assert.equal(rows.get(first.id).url, first.url)
  await service.stopRemoteJobService()
})
