/** Run from the repository root with "node scripts/tests/hls-download.cjs" after fetching the bundled engines. */
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { buildSync } = require('esbuild')
const { defaultDownloadSelection } = require('@v-download/shared')

const root = path.resolve(__dirname, '../..')
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'v-download-hls-'))
const media = path.join(temp, 'media')
const profile = path.join(temp, 'profile')
const outputs = path.join(temp, 'downloads')
for (const directory of [media, profile, outputs]) fs.mkdirSync(directory)
const engineDir = path.join(root, 'resources', 'engines', process.platform + '-' + process.arch)
const bin = (name) => path.join(engineDir, name + (process.platform === 'win32' ? '.exe' : ''))
process.env.TMPDIR = temp
process.env.XDG_CACHE_HOME = path.join(temp, 'cache')
process.env.XDG_CONFIG_HOME = path.join(temp, 'config')
const progress = new Map()

function loadMain() {
  const app = { isPackaged: false, isReady: () => false, getPath: (key) => key === 'userData' ? profile : outputs, getLocale: () => 'en-US' }
  const window = {
    isDestroyed: () => false, setProgressBar() {},
    webContents: { send(channel, event) { if (channel === 'download-progress') progress.set(event.id, event) } }
  }
  const source = buildSync({
    stdin: { contents: "export * as db from './src/main/database'; export * as manager from './src/main/downloadManager'; export * as settings from './src/main/settings'", resolveDir: root },
    platform: 'node', packages: 'external', format: 'cjs', write: false, bundle: true,
    define: { 'import.meta.url': JSON.stringify(pathToFileURL(path.join(root, 'src/main/browserCookies.ts')).href) }
  }).outputFiles[0].text
  const compiled = { exports: {} }
  const load = (name) => name === 'electron' ? { app, BrowserWindow: { getAllWindows: () => [window] } } : require(name)
  new Function('module', 'exports', 'require', '__dirname', '__filename', source)(compiled, compiled.exports, load, root, __filename)
  return compiled.exports
}

function hls(name, inputs, duration = 6) {
  execFileSync(bin('ffmpeg'), ['-v', 'error', '-y', ...inputs, '-t', String(duration), '-f', 'hls', '-hls_time', '1', '-hls_list_size', '0',
    '-hls_segment_filename', path.join(media, name + '-%d.ts'), path.join(media, name + '.m3u8')])
}

function createFixtures() {
  const video = ['-f', 'lavfi', '-i', 'testsrc2=size=160x96:rate=10']
  const audio = ['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000']
  const h264 = ['-c:v', 'libx264', '-g', '10', '-bf', '0', '-sc_threshold', '0']
  hls('mux', [...video, ...audio, ...h264, '-c:a', 'aac'])
  execFileSync(bin('ffmpeg'), ['-v', 'error', '-i', path.join(media, 'mux.m3u8'), '-c', 'copy', path.join(media, 'direct.mp4')])
  hls('paced', [...video, ...audio, ...h264, '-c:a', 'aac'], 24)
  hls('low', ['-f', 'lavfi', '-i', 'testsrc2=size=80x48:rate=10', ...audio, ...h264, '-c:a', 'aac'])
  hls('video', [...video, ...h264])
  for (const codec of ['aac', 'ac3']) {
    hls(codec, [...audio, '-c:a', codec])
    const master = [
      '#EXTM3U', '#EXT-X-VERSION:4',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="English",DEFAULT=YES,AUTOSELECT=YES,LANGUAGE="en",URI="' + codec + '.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=400000,RESOLUTION=160x96,CODECS="avc1.64000a,' + (codec === 'aac' ? 'mp4a.40.2' : 'ac-3') + '",AUDIO="audio"', 'video.m3u8', ''
    ]
    fs.writeFileSync(path.join(media, 'master-' + codec + '.m3u8'), master.join('\n'))
  }
  const manifest = fs.readFileSync(path.join(media, 'mux.m3u8'), 'utf8')
  fs.writeFileSync(path.join(media, 'gap.m3u8'), manifest.replace('mux-2.ts', 'broken.ts'))
  const audioManifest = fs.readFileSync(path.join(media, 'aac.m3u8'), 'utf8')
  fs.writeFileSync(path.join(media, 'audio-gap.m3u8'), audioManifest.replace('aac-2.ts', 'missing-audio.ts'))
  const master = fs.readFileSync(path.join(media, 'master-aac.m3u8'), 'utf8')
  fs.writeFileSync(path.join(media, 'master-audio-gap.m3u8'), master.replace('URI="aac.m3u8"', 'URI="audio-gap.m3u8"'))
  const low = fs.readFileSync(path.join(media, 'low.m3u8'), 'utf8')
  fs.writeFileSync(path.join(media, 'low-gap.m3u8'), low.replace('low-1.ts', 'unselected-missing.ts'))
  fs.writeFileSync(path.join(media, 'master-unused-gap.m3u8'), [
    '#EXTM3U', '#EXT-X-STREAM-INF:BANDWIDTH=50000,RESOLUTION=80x48', 'low-gap.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=400000,RESOLUTION=160x96', 'mux.m3u8', ''
  ].join('\n'))
}

function streams(file) {
  const json = execFileSync(bin('ffprobe'), ['-v', 'error', '-count_frames', '-show_entries', 'stream=codec_type,codec_name,nb_read_frames:stream_tags=language', '-of', 'json', file])
  return JSON.parse(json).streams
}

async function until(read, message, timeout = 30000) {
  const deadline = Date.now() + timeout
  for (;;) {
    const value = read()
    if (value) return value
    if (Date.now() > deadline) throw Error(message)
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

async function run() {
  createFixtures()
  const { db, manager, settings } = loadMain()
  let gapAvailable = false
  let segmentRequests = 0
  let liveStart = 0
  let holdLateSegments = false
  let firstSegmentRequests = 0
  const held = new Set()
  const server = http.createServer((req, res) => {
    let name = path.basename(new URL(req.url, 'http://localhost').pathname)
    if (name === 'watch.html') {
      res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html><head><title>HLS sample</title></head><body><video src="/gap.m3u8" controls></video></body></html>')
      return
    }
    if (name === 'live.m3u8') {
      const seq = Math.floor((Date.now() - liveStart) / 1000)
      const rows = ['#EXTM3U', '#EXT-X-VERSION:4', '#EXT-X-TARGETDURATION:1', '#EXT-X-MEDIA-SEQUENCE:' + seq]
      for (let i = seq; i < seq + 4; i++) rows.push('#EXTINF:1.0,', 'live-' + i + '.ts')
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' }).end(rows.join('\n') + '\n')
      return
    }
    if (/^live-\d+\.ts$/.test(name)) name = 'mux-' + (Number(name.slice(5, -3)) % 6) + '.ts'
    if (name === 'broken.ts' && gapAvailable) name = 'mux-2.ts'
    if (name.endsWith('.ts')) segmentRequests++
    const file = path.join(media, name)
    if (!fs.existsSync(file)) { res.writeHead(404).end(); return }
    const bytes = fs.readFileSync(file)
    const contentType = name.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : name.endsWith('.mp4') ? 'video/mp4' : 'video/mp2t'
    const send = () => res.writeHead(200, { 'Content-Length': bytes.length, 'Content-Type': contentType }).end(bytes)
    if (name.startsWith('paced-')) {
      if (name === 'paced-0.ts') firstSegmentRequests++
      if (holdLateSegments && Number(name.slice(6, -3)) >= 16) {
        held.add(res)
        res.once('close', () => held.delete(res))
      } else setTimeout(send, 120)
    } else send()
  })
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  db.initDB()
  try {
    const add = (name, selection) => manager.addTask({ url: 'http://127.0.0.1:' + server.address().port + '/' + name + '.m3u8',
      title: name, mediaType: 'hls', format: 'video', quality: 'best', selection, forceNew: true }).id
    const terminal = (id) => until(() => {
      const row = db.getDownload(id)
      return ['complete', 'error'].includes(row.status) && row
    }, 'Timed out downloading ' + id)
    const verify = (row, codec = 'aac', frames = 60) => {
      assert.equal(row.status, 'complete', row.error)
      const tracks = streams(row.file_path)
      assert.equal(Number(tracks.find((s) => s.codec_type === 'video').nb_read_frames), frames)
      const audioTrack = tracks.find((s) => s.codec_type === 'audio')
      assert.equal(audioTrack.codec_name, codec)
      assert.ok(Number(audioTrack.nb_read_frames) >= Math.floor(frames / 10 * 48000 / (codec === 'ac3' ? 1536 : 1024)) - 1, 'Decoded audio must cover the selected duration')
      assert.deepEqual([JSON.parse(row.extras).width, JSON.parse(row.extras).height], [160, 96])
    }
    const engines = process.argv[2] ? [process.argv[2]] : ['auto', 'ffmpeg']
    for (const engine of engines) {
      assert.ok(['auto', 'ffmpeg'].includes(engine), 'Use auto or ffmpeg to select one engine')
      settings.set('directMediaEngine', engine)
      segmentRequests = 0
      verify(await terminal(add('mux')))
      if (engine === 'auto') assert.equal(segmentRequests, 6, 'Remote thumbnails must not refetch HLS segments')
      gapAvailable = false
      const gap = add('gap')
      const failed = await terminal(gap)
      assert.equal(failed.status, 'error', 'A permanent missing fragment must fail')
      assert.equal(failed.error_code, 'NETWORK_RETRYABLE')
      assert.equal(failed.file_path, null)
      gapAvailable = true
      assert.equal(manager.retryTask(gap), true)
      verify(await terminal(gap))
      const selection = { ...defaultDownloadSelection('best'), audioLanguage: 'en', output: 'mp4' }
      verify(await terminal(add('master-aac', selection)))
      const audioGap = await terminal(add('master-audio-gap', selection))
      assert.equal(audioGap.status, 'error', 'A missing selected audio segment must fail')
      assert.equal(audioGap.file_path, null)
      if (engine === 'ffmpeg') {
        verify(await terminal(add('master-ac3')), 'ac3')
        verify(await terminal(add('master-unused-gap')))
      }
      if (engine === 'auto') {
        const direct = manager.addTask({ url: 'http://127.0.0.1:' + server.address().port + '/direct.mp4?fixture=1',
          title: 'Progressive MP4', format: 'video', quality: 'best', forceNew: true }).id
        verify(await terminal(direct))
        settings.set('ytdlpExternalDownloader', 'ffmpeg')
        gapAvailable = false
        const watch = manager.addTask({ url: 'http://127.0.0.1:' + server.address().port + '/watch.html',
          title: 'HLS embedded in a page', format: 'video', quality: 'best', forceNew: true }).id
        const failedPage = await terminal(watch)
        assert.equal(failedPage.status, 'error', 'An HLS VOD extracted from a page with an external downloader must reject a missing segment')
        assert.equal(failedPage.error_code, 'NETWORK_RETRYABLE', failedPage.error)
        gapAvailable = true
        assert.equal(manager.retryTask(watch), true)
        verify(await terminal(watch))
        settings.set('ytdlpExternalDownloader', '')
      }

      settings.set('concurrentFragments', 1)
      holdLateSegments = true
      const paused = add('paced')
      await until(() => held.size && db.getDownload(paused).progress > 0, 'Could not reach a partial transfer for ' + engine)
      assert.equal(manager.pauseTask(paused), true)
      await until(() => {
        const row = db.getDownload(paused)
        return row.status === 'paused' && (engine === 'auto' ? row.progress > 0 : row.progress === 0)
      }, 'Wrong paused progress for ' + engine)
      holdLateSegments = false
      for (const response of held) response.destroy()
      const firstBeforeRetry = firstSegmentRequests
      assert.equal(manager.retryTask(paused), true)
      verify(await terminal(paused), 'aac', 240)
      if (engine === 'auto') assert.equal(firstSegmentRequests, firstBeforeRetry, 'Native HLS must resume from its saved fragment')
      else assert.ok(firstSegmentRequests > firstBeforeRetry, 'FFmpeg must restart its discarded partial')
      settings.set('concurrentFragments', 5)
      if (engine === 'ffmpeg' || process.platform !== 'win32') {
        liveStart = Date.now()
        const live = add('live')
        await until(() => progress.get(live)?.phase === 'live', 'No live recording indicator for ' + engine)
        assert.equal(manager.getByStatus('downloading', 'queued', 'resolving').find((row) => row.id === live)?.phase, 'live')
        assert.equal(manager.getAll().find((row) => row.id === live)?.phase, 'live')
        assert.equal(manager.finishLiveRecording(live), true, 'Could not finish ' + engine + ' live recording')
        const ended = await terminal(live)
        assert.equal(ended.status, 'complete', ended.error)
        assert.ok(!manager.getById(live).phase, 'A completed recording must clear its live indicator')
        assert.ok(Number(streams(ended.file_path).find((s) => s.codec_type === 'video').nb_read_frames) > 0)
      }
      console.log(engine + ' passed HLS output, missing video/audio, retry, pause/resume and recording checks')
    }
  } finally {
    for (const response of held) response.destroy()
    await manager.stopActiveDownloads()
    db.closeDB()
    await new Promise((resolve) => server.close(resolve))
  }
}
run().catch((error) => { console.error(error); process.exitCode = 1 }).finally(() => fs.rmSync(temp, { recursive: true, force: true }))
