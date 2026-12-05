// Run after npm run build. Uses the bundled engines and a disposable Electron profile.
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const { _electron: electron, chromium } = require('playwright-core')

const project = path.resolve(__dirname, '../..')
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vdl-desktop-test-')))
const profile = path.join(root, 'profile')
const outputs = path.join(root, 'downloads')
const engineDir = path.join(project, 'resources', 'engines', process.platform + '-' + process.arch)
const engine = (name) => path.join(engineDir, name + (process.platform === 'win32' ? '.exe' : ''))
const extension = path.join(root, 'extension')
const extensionId = createHash('sha256').update(extension).digest('hex').slice(0, 32).replace(/[0-9a-f]/g, (c) => String.fromCharCode(97 + parseInt(c, 16)))
let app, page, chrome, server
let hold = true
const held = new Set()
const requests = new Map()
const serveFile = (res, file) => {
  if (!res.destroyed) res.end(fs.readFileSync(file))
}
async function until(read, label, timeout = 75000) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    const result = await read()
    if (result) return result
    await delay(150)
  }
  throw new Error('Timed out waiting for ' + label)
}
function media(width, height, quality) {
  const folder = path.join(root, quality)
  fs.mkdirSync(folder)
  execFileSync(engine('ffmpeg'), ['-v','error','-f','lavfi','-i',`testsrc2=size=${width}x${height}:rate=12`,
    '-f','lavfi','-i','sine=frequency=440:sample_rate=48000','-t','6','-c:v','libx264','-preset','ultrafast',
    '-g','12','-sc_threshold','0','-c:a','aac','-f','hls','-hls_time','1','-hls_list_size','0',
    '-hls_segment_filename',path.join(folder,'part%02d.ts'),path.join(folder,'index.m3u8')])
}
function streams(file) {
  return JSON.parse(execFileSync(engine('ffprobe'), ['-v','error','-count_frames','-show_streams','-of','json',file])).streams
}
async function launch(startupLink) {
  app = await electron.launch({executablePath: require('electron'), args:['--user-data-dir='+profile, path.join(root,'bootstrap.cjs'), ...(startupLink ? [startupLink] : [])],
    env:{...process.env, TMPDIR:root, V_DOWNLOAD_FORCE_EXTENSION_AUTH:'1', V_DOWNLOAD_EXTENSION_ID:extensionId}})
  assert.equal(fs.realpathSync(await app.evaluate(({app}) => app.getPath('userData'))), profile)
  page = await app.firstWindow()
  await page.waitForFunction(() => !!window.api)
}
const ipc = (method, ...args) => page.evaluate(([name, values]) => window.api[name](...values), [method, args])
const tasks = async () => (await ipc('getDownloads')).data
async function start(url, title) {
  const admitted = await ipc('startDownload', {url, title, format:'video', quality:'1080'})
  assert.ok(admitted.data, admitted.error)
  return admitted.data.id
}
async function complete(id) {
  return until(async () => {
    const row = (await tasks()).find((item) => item.id === id)
    if (row?.status === 'error') throw new Error(row.error)
    return row?.status === 'complete' && row
  }, id)
}
function parts(dir) {
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir, {withFileTypes:true}).flatMap((entry) => {
    const name = path.join(dir,entry.name)
    return entry.isDirectory() ? parts(name) : /\.part(?:$|-)|\.ytdl$/.test(name) && fs.statSync(name).size ? [name] : []
  })
}
async function verifyRemoteJobs() {
  await app.close()
  app = null
  const storePath = path.join(profile,'remote-jobs.json')
  const date = '2025-01-01T00:00:00.000Z'
  const stored = {}
  const url = process.env.VDL_TEST_PUBLIC_HLS
  for (let index = 0; index < 201; index++) {
    const id = 'history-' + String(index).padStart(3,'0')
    const taskId = 'old-' + index
    stored[id] = {id, url:'https://example.org/video', title:id, error:null, downloadTaskIds:[taskId],
      outputDir:path.join(outputs,'remote-jobs',id), createdAt:date, updatedAt:date, cancelled:false, attempts:{},
      lastTaskStatus:{[taskId]:'complete'}}
  }
  const historical = stored['history-000']
  fs.mkdirSync(historical.outputDir,{recursive:true})
  const bytes = Buffer.from('historical output')
  fs.writeFileSync(path.join(historical.outputDir,'saved.mp4'), bytes)
  if (url) stored['pending-test'] = {...historical,id:'pending-test',url,downloadTaskIds:[],lastTaskStatus:{},outputDir:path.join(outputs,'remote-jobs','pending-test')}
  fs.writeFileSync(storePath,JSON.stringify(stored))
  const settingsPath = path.join(profile,'settings.json')
  const settings = JSON.parse(fs.readFileSync(settingsPath,'utf8'))
  settings.remoteApiEnabled = true
  settings.remoteApiToken = require('node:crypto').randomBytes(24).toString('hex')
  settings.remoteApiPort = 18766
  fs.writeFileSync(settingsPath,JSON.stringify(settings))
  await launch()
  const remotePort = await until(() => fs.existsSync(path.join(root,'remote-port')) && fs.readFileSync(path.join(root,'remote-port'),'utf8'),'private remote API')
  const request = (route) => fetch('http://127.0.0.1:'+remotePort+'/v1/jobs/'+route,{headers:{authorization:'Bearer '+settings.remoteApiToken}})
  assert.equal((await (await request('history-000')).json()).status,'complete')
  assert.deepEqual(Buffer.from(await (await request('history-000/file')).arrayBuffer()),bytes)
  console.log('Remote API retained history and files beyond 7 days and 200 jobs')
  if (!url) return
  const finished = await until(async () => {
    const record = await (await request('pending-test')).json()
    if (record.status === 'error') throw Error(JSON.stringify(record.error))
    return record.status === 'complete' && record
  },'restart of remote admission',150000)
  assert.ok(finished.files?.length)
  await ipc('clearDownloads','completed')
  const afterClear = await (await request('pending-test')).json()
  assert.equal(afterClear.status,'complete')
  assert.deepEqual(afterClear.files,finished.files)
  const file = path.join(root,'remote-check.mp4')
  fs.writeFileSync(file,Buffer.from(await (await request('pending-test/file')).arrayBuffer()))
  assert.ok(streams(file).some((track) => track.codec_type === 'video' && Number(track.nb_read_frames) > 0))
  console.log('Restarted public HLS job still serves playable media after clearing local history',fs.statSync(file).size)
}
async function verify() {
  for (const dir of [profile,outputs]) fs.mkdirSync(dir)
  fs.writeFileSync(path.join(profile,'settings.json'), JSON.stringify({downloadDir:outputs, ytdlpPath:engine('yt-dlp'),
    ffmpegPath:engine('ffmpeg'), concurrency:1, concurrentFragments:1, showFormatDialog:false, sleepInterval:0, showTray:false,
    onboardingCompleted:true, notifyOnComplete:false, notifyOnError:false, warnBeforeQuit:false, cookiesFromBrowser:'', uiLanguage:'en'}))
  media(640,360,'low')
  media(1280,720,'high')
  const mp4 = path.join(root,'direct.mp4')
  execFileSync(engine('ffmpeg'), ['-v','error','-i',path.join(root,'low','index.m3u8'),'-c','copy','-movflags','+faststart',mp4])
  server = http.createServer((req,res) => {
    const pathname = new URL(req.url,'http://localhost').pathname
    requests.set(pathname,(requests.get(pathname) ?? 0)+1)
    if (pathname === '/direct.mp4') {
      const file = fs.readFileSync(mp4)
      const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '')
      const start = range ? Number(range[1]) : 0
      const end = range && range[2] ? Math.min(file.length-1,Number(range[2])) : file.length-1
      res.setHeader('Content-Type','video/mp4')
      res.setHeader('Accept-Ranges','bytes')
      if (range) res.setHeader('Content-Range',`bytes ${start}-${end}/${file.length}`)
      res.writeHead(range ? 206 : 200,{'Content-Length':end-start+1}).end(file.subarray(start,end+1))
      return
    }
    if (pathname === '/watch') {
      res.setHeader('Content-Type','text/html')
      res.end('<title>Browser sample</title><video controls muted autoplay loop width="720" height="405" src="/browser/index.m3u8"></video>')
      return
    }
    const match = /^\/(low|high|resume|browser)\/(index\.m3u8|part\d+\.ts)$/.exec(pathname)
    if (!match) { res.writeHead(404).end(); return }
    const folder = match[1] === 'low' || match[1] === 'browser' ? 'low' : 'high'
    const file = path.join(root,folder,match[2])
    res.setHeader('Content-Type',match[2] === 'index.m3u8' ? 'application/vnd.apple.mpegurl' : 'video/mp2t')
    if (hold && match[1] === 'resume' && /part0[3-5]/.test(match[2])) {
      const entry = {res,file}
      held.add(entry)
      res.once('close',() => held.delete(entry))
    } else serveFile(res,file)
  })
  await new Promise((resolve) => server.listen(0,'127.0.0.1',resolve))
  const base = 'http://127.0.0.1:'+server.address().port
  // Keep the test bridge and remote API on ports allocated by the OS, independent of the user's app.
  fs.writeFileSync(path.join(root,'bootstrap.cjs'), `
    const net = require('node:net')
    const listen = net.Server.prototype.listen
    net.Server.prototype.listen = function(port, ...args) {
      if (port === 18765 || port === 18766) {
        const file = require('node:path').join(${JSON.stringify(root)}, port === 18765 ? 'bridge' : 'remote-port')
        this.once('listening', () => require('node:fs').writeFileSync(file, String(this.address().port)))
        return listen.call(this, 0, ...args)
      }
      return listen.call(this, port, ...args)
    }
    require(${JSON.stringify(path.join(project,'out/main/index.js'))})
  `)
  const coldUrl = base+'/low/index.m3u8?episode=cold'
  await launch('vdownload://download?type=hls&url='+encodeURIComponent(coldUrl))
  const cold = await until(async () => (await tasks()).find((t) => t.url === coldUrl),'cold-start download link')
  assert.equal(streams((await complete(cold.id)).filePath).find((s) => s.codec_type === 'video').nb_read_frames,'72')
  await ipc('clearDownloads','completed')
  for (const [name, expected] of [['low',360],['high',720]]) {
    const row = await complete(await start(base+'/'+name+'/index.m3u8', 'index'))
    const track = streams(row.filePath).find((s) => s.codec_type === 'video')
    assert.equal(track.height, expected)
    assert.equal(track.nb_read_frames, '72')
    assert.ok(row.fileSize > 0 && requests.get('/'+name+'/part04.ts'))
    if (name === 'low') {
      for (const preset of ['mp3','mp4']) {
        let result
        if (preset === 'mp4') {
          await page.evaluate((id) => { window.transcodeResult = window.api.transcodeDownload(id, 'mp4') },row.id)
          await until(async () => (await ipc('getTranscodeProgress',row.id)).data, 'active transcode')
          await ipc('clearDownloads','completed')
          result = await page.evaluate(() => window.transcodeResult)
        } else result = await ipc('transcodeDownload',row.id,preset)
        assert.ok(result.data, JSON.stringify(result))
        const updated = (await tasks()).find((t) => t.id === row.id)
        assert.equal(updated.filePath,row.filePath)
        const tracks = streams(updated.metadata.transcodePath)
        if (preset === 'mp4') assert.ok(tracks.some((s) => s.codec_name === 'h264' && s.nb_read_frames === '72'))
        else assert.deepEqual(tracks.map((s) => s.codec_name),['mp3'])
      }
    }
    console.log(name, track.width, track.height, row.fileSize, path.basename(row.filePath))
  }
  const done = await tasks()
  assert.equal(new Set(done.map((t) => t.filePath)).size,2)
  const directUrl = base+'/direct.mp4'
  await page.getByText('Drop a link here or press Cmd+V to paste from the clipboard',{exact:true}).locator('..').evaluate((zone,url) => {
    const transfer = new DataTransfer()
    transfer.setData('text/uri-list',url)
    zone.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:transfer}))
  },directUrl)
  const dropped = await until(async () => (await tasks()).find((t) => t.url === directUrl), 'desktop drop')
  const direct = await complete(dropped.id)
  assert.equal(streams(direct.filePath).find((s) => s.codec_type === 'video').nb_read_frames,'72')
  console.log('Dropped ordinary MP4 downloaded automatically',direct.fileSize)
  if (process.env.VDL_TEST_CHROME) {
    const bridgePort = fs.readFileSync(path.join(root,'bridge'),'utf8')
    fs.cpSync(path.join(project,'extension'),extension,{recursive:true})
    for (const name of ['background.js','manifest.json']) {
      const file = path.join(extension,name)
      fs.writeFileSync(file,fs.readFileSync(file,'utf8').replaceAll('127.0.0.1:18765','127.0.0.1:'+bridgePort))
    }
    chrome = await chromium.launchPersistentContext(path.join(root,'chrome'),{headless:true, executablePath:process.env.VDL_TEST_CHROME,
      args:['--enable-unsafe-extension-debugging','--autoplay-policy=no-user-gesture-required'],ignoreDefaultArgs:['--disable-extensions']})
    const debuggerSession = await chrome.browser().newBrowserCDPSession()
    const loaded = await debuggerSession.send('Extensions.loadUnpacked',{path:extension})
    assert.equal(loaded.id,extensionId)
    const web = await chrome.newPage()
    await web.goto(base+'/watch')
    await web.locator('video').hover()
    await web.locator('.vdl-overlay-btn.vdl-visible').first().click({timeout:20000})
    await web.locator('.vdl-format-dl-btn').first().click()
    const picked = await until(async () => (await tasks()).find((t) => t.url.includes('/browser/')), 'actual extension dispatch')
    const result = await complete(picked.id)
    assert.equal(streams(result.filePath).find((s) => s.codec_type === 'video').nb_read_frames,'72')
    console.log('Chrome overlay → Electron → verified media', result.fileSize)
    const publicPage = process.env.VDL_TEST_PUBLIC_PAGE
    if (publicPage && process.env.VDL_TEST_PUBLIC_HLS) {
      const publicUrl = process.env.VDL_TEST_PUBLIC_HLS
      await web.goto(publicPage,{waitUntil:'domcontentloaded'})
      await web.locator('video').first().hover()
      await web.locator('.vdl-overlay-btn.vdl-visible').first().click({timeout:30000})
      await web.locator('.vdl-format-dl-btn').first().click()
      const candidate = await until(async () => (await tasks()).find((t) => t.url === publicUrl),'public website capture')
      const saved = await complete(candidate.id)
      const tracks = streams(saved.filePath)
      assert.ok(tracks.some((t) => t.codec_type === 'audio'))
      const video = tracks.find((t) => t.codec_type === 'video')
      assert.ok(Number(video?.nb_read_frames) > 0)
      console.log('Public website overlay → Electron → file', video.width, video.height, video.duration, saved.fileSize)
    }
    await chrome.close()
    chrome = null
  }
  const id = await start(base+'/resume/index.m3u8','Interrupted download')
  const staged = path.join(outputs,'.vdl-staging',id)
  await until(() => held.size && parts(staged).length,'real partial download')
  await app.close()
  app = null
  await launch()
  const interrupted = (await tasks()).find((row) => row.id === id)
  assert.equal(interrupted?.status,'interrupted')
  const before = parts(staged).map((file) => [file,createHash('sha256').update(fs.readFileSync(file)).digest('hex')])
  assert.ok(before.length)
  await ipc('clearDownloads','completed')
  assert.deepEqual((await tasks()).map((row) => row.id),[id])
  for (const [file,hash] of before) assert.equal(createHash('sha256').update(fs.readFileSync(file)).digest('hex'), hash)
  for (const row of done) assert.ok(fs.statSync(row.filePath).size > 0)
  hold = false
  for (const {res,file} of held) serveFile(res,file)
  await ipc('resumeSessionInterrupted',[id])
  const result = await complete(id)
  assert.equal(streams(result.filePath).find((s) => s.codec_type === 'video').nb_read_frames,'72')
  console.log('Queue clear preserved',before.length,'checkpoint files; resumed 72/72 frames')
  await verifyRemoteJobs()
}
verify().catch((error) => { console.error(error); process.exitCode = 1 }).finally(async () => {
  for (const {res} of held) res.destroy()
  if (chrome) await chrome.close()
  if (app) await app.close()
  if (server) { server.closeAllConnections(); server.close() }
  fs.rmSync(root,{recursive:true,force:true})
})
