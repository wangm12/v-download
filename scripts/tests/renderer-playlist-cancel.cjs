// Run with the bundled yt-dlp installed. The HTTP response stays open until yt-dlp exits.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter, once } = require('node:events')
const http = require('node:http')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { buildSync } = require('esbuild')

test('closing the owning picker stops its running playlist subprocess', { timeout: 20000 }, async () => {
  const root = path.resolve(__dirname, '../..')
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'vdl-playlist-cancel-'))
  const handlers = new Map()
  const server = http.createServer()
  const sender = Object.assign(new EventEmitter(), { id: 1 })
  const host = {
    ipcMain: { handle: (channel, listener) => handlers.set(channel, listener) },
    app: { isPackaged: false, isReady: () => false, getPath: () => profile, getLocale: () => 'en-US' }
  }
  const source = buildSync({
    entryPoints: [path.join(root, 'src/main/ipc/downloads.ts')], platform: 'node', packages: 'external',
    format: 'cjs', write: false, bundle: true,
    define: { 'import.meta.url': JSON.stringify(pathToFileURL(path.join(root, 'src/main/browserCookies.ts')).href) }
  }).outputFiles[0].text
  const compiled = { exports: {} }
  const load = (name) => name === 'electron' ? host : require(name)
  new Function('module', 'exports', 'require', '__dirname', '__filename', source)(compiled, compiled.exports, load, root, __filename)
  compiled.exports.registerDownloadHandlers()
  let listing
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const request = once(server, 'request', { signal: AbortSignal.timeout(12000) })
    listing = handlers.get('list-playlist-entries')({ sender }, 'http://127.0.0.1:' + server.address().port + '/playlist', 'current')
    const [incoming] = await request
    const connectionClosed = once(incoming.socket, 'close', { signal: AbortSignal.timeout(5000) })
    handlers.get('cancel-playlist-entries')({ sender }, 'obsolete')
    assert.equal(incoming.destroyed, false)
    handlers.get('cancel-playlist-entries')({ sender }, 'current')
    assert.match((await listing).error, /cancelled/i)
    await connectionClosed
    assert.equal(sender.listenerCount('destroyed'), 0)
  } finally {
    sender.emit('destroyed')
    server.closeAllConnections()
    await listing
    await new Promise((resolve) => server.close(resolve))
    fs.rmSync(profile, { recursive: true, force: true })
  }
})
