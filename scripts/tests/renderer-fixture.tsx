import React from 'react'
import { createRoot } from 'react-dom/client'
import { CompactView } from '../../src/renderer/src/components/CompactView'
import { CollectionPickerDialog } from '../../src/renderer/src/components/CollectionPickerDialog'
import { PreferencesPanel } from '../../src/renderer/src/components/PreferencesPanel'
import { useUrlHandler } from '../../src/renderer/src/hooks/useUrlHandler'
import { DownloadActionsProvider } from '../../src/renderer/src/contexts/DownloadActionsContext'
import { DownloadInspector } from '../../src/renderer/src/components/DownloadInspector'
import { useDownloads } from '../../src/renderer/src/hooks/useDownloads'
import '../../src/renderer/src/i18n'

const settings = {
  downloadDir: '/fixture', proxyUrl: '', defaultVideoQuality: '1080', defaultAudioQuality: '320',
  showFormatDialog: false, uiLanguage: 'en', siteRules: [{ id: 'site', domain: 'example.com', format: 'video', quality: '720', enabled: true }]
}
const noop = () => {}
const subscriptions = {}
const results = new Map()
const calls = []
const rows = Array.from({ length: 2000 }, (_, i) => ({
  pageUrl: `https://fixture.invalid/${i}`, id: String(i), title: `Fixture ${i}`,
  playlistIndex: i + 1, thumbnail: '', duration: 60
}))
let pendingList
let queue = [{ id: 'working', status: 'resolving' }]
window.api = {
  readClipboard: async () => '',
  getSettings: async () => ({ data: { ...settings } }),
  updateSettings: async (key, value) => {
    calls.push([key, value])
    if (key === 'proxyUrl' && value && !/^https?:\/\/[^/]+$/.test(value)) return { ok: false, error: 'Invalid proxy' }
    if (key === 'siteRules' && value.some((rule) => rule.domain.includes(' '))) return { ok: false, error: 'Invalid site' }
    settings[key] = value
    return { ok: true }
  },
  listPlaylistEntries: async (url, requestId) => {
    calls.push(['playlist', requestId])
    if (url.endsWith('/pending')) return new Promise((resolve) => { pendingList = resolve })
    return { data: { sourceUrl: url, playlistTitle: 'Collection', playlistChannel: '', items: rows } }
  },
  cancelPlaylistEntries: async (requestId) => { calls.push(['cancelPlaylist', requestId]); pendingList({ error: 'Cancelled' }) },
  onTranscodeProgress: (fn) => { subscriptions.transcode = fn; return noop },
  getTranscodeProgress: async (id) => ({ data: id === 'complete' ? { id, status: 'progress', percent: 41 } : null }),
  openFile: async (file, id) => { calls.push(['open', file, id]); return { ok: false, error: 'Copy moved' } },
  openFileLocation: async (file, id) => { calls.push(['reveal', file, id]); return { ok: true } },
  finishLiveRecording: async (id) => { calls.push(['finish', id]); return { ok: true } },
  startDownloadsBulk: async (items) => { calls.push(['bulk', items.map(({ url }) => url)]); return { data: {} } },
  getInfoResolveResults: async () => ({data: []}),
  onInfoResolveResult: (fn) => { subscriptions.resolve = fn; return noop },
  startInfoResolve: async (options) => { calls.push(['resolve', options]); return { data: { id: 'one' } } },
  ensureInfoResolveReady: async (id) => ({ ok: true, data: results.get(id) }),
  promoteInfoResolve: async (options) => { calls.push(['promote', options.id]); return {} },
  onDownloadProgress: (fn) => { subscriptions.progress = fn; return noop },
  onNewDownload: (fn) => { subscriptions.created = fn; return noop },
  getDownloads: async (activeOnly) => { calls.push(['getDownloads', activeOnly]); return { data: queue } },
  getFinishedResolutions: async (ids) => { calls.push(['reconcile', ids]); return { data: [{ ...queue[0], status: 'ready' }] } }
}
function Flow() {
  const hook = useUrlHandler(settings)
  return <div>
    <button onClick={() => hook.handleUrl('https://fixture.invalid/watch')}>Paste</button>
    <button onClick={() => { hook.clearQueue(); hook.clearPending() }}>Skip</button>
    <button onClick={() => hook.selectReadyResolve('two')}>Select ready</button>
    <output>{hook.pendingVideoInfo?.title || 'closed'}|{hook.queueCount}</output>
  </div>
}
function Downloads({ activeOnly }) {
  const { downloads } = useDownloads(activeOnly)
  return <output>{downloads.map((task) => task.id + '-' + task.status).join(',')}</output>
}
const root = createRoot(document.getElementById('root'))
window.fixture = {
  calls,
  resolve(id, autoStart) {
    const event = { id, url: `https://fixture.invalid/${id}`, autoStart, data: { id, title: id, webpage_url: `https://fixture.invalid/${id}` } }
    results.set(id, event)
    subscriptions.resolve(event)
  },
  miniRefresh() {
    queue = [{ ...queue[0], title: 'Refreshed recording' }]
    subscriptions.progress({ bulkUpdated: true })
  },
  transcode() { subscriptions.transcode({ id: 'complete', status: 'complete', percent: 100, filePath: '/converted/output.mp4' }) },
  show(view, section = 'downloads') {
    if (view === 'prefs') root.render(<PreferencesPanel section={section} active themePreference="light" onThemePreference={noop} />)
    else if (view === 'collection' || view === 'pending') root.render(<CollectionPickerDialog settings={settings} sourceUrl={'https://fixture.invalid/' + view} onClose={() => this.show('flow')} />)
    else if (view === 'mini-recording') {
      queue = [{ id: 'recording', title: 'Initial recording', status: 'downloading', phase: 'live', speed: '2 MiB/s', progress: 0 }]
      root.render(<CompactView />)
    }
    else if (view === 'inspector') root.render(<DownloadActionsProvider refreshDownloads={noop} removeDownload={noop} removeDownloads={noop} downloadAgain={noop}>
      <DownloadInspector download={{ id: section, title: 'Example media', url: 'https://fixture.invalid/watch',
        status: section === 'complete' ? 'complete' : 'downloading', phase: section, progress: 81,
        file_path: section === 'complete' ? '/original.mp4' : null, format: 'video', quality: '1080', width: 640, height: 360,
        file_size: 1307 }} downloadDir="/fixture" />
    </DownloadActionsProvider>)
    else if (view === 'flow') root.render(<Flow />)
    else root.render(<Downloads activeOnly={view === 'mini'} />)
  }
}
