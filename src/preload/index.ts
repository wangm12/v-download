import type { DownloadSelectionRequest, DownloadPlanLibrary, DownloadPlanMutation } from '@v-download/shared'
import { contextBridge, ipcRenderer } from 'electron'
import type { StartDownloadOptions } from '@v-download/shared'
import { parseSessionInterrupted } from './sessionInterrupted'

let lastSessionInterrupted: { count: number; ids: string[] } | null = null
ipcRenderer.on('session-interrupted', (_event, payload: unknown) => {
  const parsed = parseSessionInterrupted(payload)
  if (parsed) lastSessionInterrupted = parsed
})

// A cold-start deep link can arrive before the window's React view has mounted.
function startupEvent<T>(channel: string): (callback: (value: T) => void) => () => void {
  const listeners = new Set<(value: T) => void>()
  const pending: T[] = []
  ipcRenderer.on(channel, (_event, value: T) => {
    if (!listeners.size) pending.push(value)
    else for (const listener of listeners) listener(value)
  })
  return (listener) => {
    listeners.add(listener)
    for (const value of pending.splice(0)) listener(value)
    return () => { listeners.delete(listener) }
  }
}

const api = {
  beginMediaCapture: (id: string, pageUrl?: string) => ipcRenderer.invoke('begin-media-capture', id, pageUrl),
  cancelMediaCapture: (id: string) => ipcRenderer.invoke('cancel-media-capture', id),
  inspectDownloadMedia: (id: string) => ipcRenderer.invoke('inspect-download-media', id),
  cancelMediaInspection: (id: string) => ipcRenderer.invoke('cancel-media-inspection', id),
  getDownloadPlans: () => ipcRenderer.invoke('get-download-plans'),
  mutateDownloadPlan: (mutation: DownloadPlanMutation) => ipcRenderer.invoke('mutate-download-plan', mutation),
  startInfoResolve: (options: DownloadSelectionRequest & {
    url: string
    title?: string
    format?: string
    quality?: string
    metadata?: Record<string, unknown>
    referer?: string
    customHeaders?: Record<string, string>
    forceNew?: boolean
  }) => ipcRenderer.invoke('start-info-resolve', options),
  getInfoResolveResults: () => ipcRenderer.invoke('get-info-resolve-results'),
  downloadAgain: (id: string) => ipcRenderer.invoke('download-again', id),
  ensureInfoResolveReady: (id: string) => ipcRenderer.invoke('ensure-info-resolve-ready', id),
  promoteInfoResolve: (options: DownloadSelectionRequest & {
    id: string
    url?: string
    title?: string
    format: string
    quality?: string
    thumbnail?: string
    duration?: number
    metadata?: Record<string, unknown>
    mediaType?: string
    referer?: string
    customHeaders?: Record<string, string>
    outputDir?: string
    proxyUrl?: string
  }) => ipcRenderer.invoke('promote-info-resolve', options),
  markInfoResolveReady: (options: { id: string; title?: string; thumbnail?: string | null; duration?: number | null }) =>
    ipcRenderer.invoke('mark-info-resolve-ready', options),
  listPlaylistEntries: (url: string, requestId: string) => ipcRenderer.invoke('list-playlist-entries', url, requestId),
  cancelPlaylistEntries: (requestId: string) => ipcRenderer.invoke('cancel-playlist-entries', requestId),
  getEntryThumbnail: (pageUrl: string) => ipcRenderer.invoke('get-entry-thumbnail', pageUrl),
  openExternalUrl: (url: string) => ipcRenderer.invoke('open-external-url', url),
  fetchThumbnailDataUrl: (url: string, referer?: string) =>
    ipcRenderer.invoke('fetch-thumbnail-data-url', url, referer),
  repairTaskThumbnail: (taskId: string) =>
    ipcRenderer.invoke('repair-task-thumbnail', taskId),
  startDownload: (options: StartDownloadOptions) => ipcRenderer.invoke('start-download', options),
  cancelDownload: (id: string) => ipcRenderer.invoke('cancel-download', id),
  pauseDownload: (id: string) => ipcRenderer.invoke('pause-download', id),
  deleteTask: (id: string) => ipcRenderer.invoke('delete-task', id),
  deleteTaskWithFiles: (id: string) => ipcRenderer.invoke('delete-task-with-files', id),
  deleteTasksWithFiles: (ids: string[]) => ipcRenderer.invoke('delete-tasks-with-files', ids),
  deleteTasks: (ids: string[]) => ipcRenderer.invoke('delete-tasks', ids),
  retryDownload: (id: string) => ipcRenderer.invoke('retry-download', id),
  finishLiveRecording: (id: string) => ipcRenderer.invoke('finish-live-recording', id),
  getTranscodeProgress: (id: string) => ipcRenderer.invoke('get-transcode-progress', id),
  transcodeDownload: (id: string, preset: string) => ipcRenderer.invoke('transcode-download', { id, preset }),
  getFinishedResolutions: (ids: string[]) => ipcRenderer.invoke('get-finished-resolutions', ids),
  getDownloads: (activeOnly?: boolean) => ipcRenderer.invoke('get-downloads', activeOnly),
  resumeAll: () => ipcRenderer.invoke('resume-all'),
  resumeSessionInterrupted: (ids: string[]) => ipcRenderer.invoke('resume-session-interrupted', ids),
  pauseAll: () => ipcRenderer.invoke('pause-all'),
  showMainWindow: () => ipcRenderer.invoke('show-main-window'),
  clearDownloads: (mode: string) => ipcRenderer.invoke('clear-downloads', mode),
  openFileLocation: (path: string, taskId?: string) => ipcRenderer.invoke('open-file-location', path, taskId),
  openFile: (path: string, taskId?: string) => ipcRenderer.invoke('open-file', path, taskId),
  getSettings: () => ipcRenderer.invoke('get-settings'),
  updateSettings: (key: string, value: unknown) => ipcRenderer.invoke('update-settings', key, value),
  getRemoteMcpLogs: (limit?: number) => ipcRenderer.invoke('get-remote-mcp-logs', limit),
  applyDownloadSpeedMode: (
    mode: 'balanced' | 'turbo' | 'gentle',
    options?: { acknowledgeTurboRisk?: boolean }
  ) => ipcRenderer.invoke('apply-download-speed-mode', mode, options ?? {}),
  onDownloadProgress: (callback: (data: unknown) => void) => {
    const sub = (_event: Electron.IpcRendererEvent, data: unknown) => callback(data)
    ipcRenderer.on('download-progress', sub)
    return () => ipcRenderer.removeListener('download-progress', sub)
  },
  onTranscodeProgress: (callback: (data: unknown) => void) => {
    const sub = (_event: Electron.IpcRendererEvent, data: unknown) => callback(data)
    ipcRenderer.on('transcode-progress', sub)
    return () => ipcRenderer.removeListener('transcode-progress', sub)
  },
  onNewDownload: (callback: (data: unknown) => void) => {
    const sub = (_event: Electron.IpcRendererEvent, data: unknown) => callback(data)
    ipcRenderer.on('new-download', sub)
    return () => ipcRenderer.removeListener('new-download', sub)
  },
  onQueueAdmission: (callback: (data: unknown) => void) => {
    const sub = (_event: Electron.IpcRendererEvent, data: unknown) => callback(data)
    ipcRenderer.on('queue-admission', sub)
    return () => ipcRenderer.removeListener('queue-admission', sub)
  },
  onInfoResolveResult: (callback: (data: unknown) => void) => {
    const sub = (_event: Electron.IpcRendererEvent, data: unknown) => callback(data)
    ipcRenderer.on('info-resolve-result', sub)
    return () => ipcRenderer.removeListener('info-resolve-result', sub)
  },
  selectDownloadFolder: () => ipcRenderer.invoke('select-download-folder'),
  openSettings: () => ipcRenderer.invoke('open-settings'),
  onOpenPreferences: (callback: () => void) => {
    const sub = () => callback()
    ipcRenderer.on('open-preferences', sub)
    return () => ipcRenderer.removeListener('open-preferences', sub)
  },
  onFocusDownloadSearch: (callback: () => void) => {
    const sub = () => callback()
    ipcRenderer.on('focus-download-search', sub)
    return () => ipcRenderer.removeListener('focus-download-search', sub)
  },
  onRefreshDownloads: (callback: () => void) => {
    const sub = () => callback()
    ipcRenderer.on('refresh-downloads', sub)
    return () => ipcRenderer.removeListener('refresh-downloads', sub)
  },
  onOpenUrls: (callback: () => void) => {
    const sub = () => callback()
    ipcRenderer.on('open-urls', sub)
    return () => ipcRenderer.removeListener('open-urls', sub)
  },
  onOpenClearDownloads: (callback: () => void) => {
    const sub = () => callback()
    ipcRenderer.on('open-clear-downloads', sub)
    return () => ipcRenderer.removeListener('open-clear-downloads', sub)
  },
  onSettingsChanged: (callback: () => void) => {
    const sub = () => callback()
    ipcRenderer.on('settings-changed', sub)
    return () => ipcRenderer.removeListener('settings-changed', sub)
  },
  onCookiesSynced: (callback: (data: { count: number }) => void) => {
    const sub = (_event: Electron.IpcRendererEvent, data: { count: number }) => callback(data)
    ipcRenderer.on('cookies-synced', sub)
    return () => ipcRenderer.removeListener('cookies-synced', sub)
  },
  onYtdlUrl: startupEvent<string>('ytdl-url'),
  onFocusDownload: startupEvent<{ id: string }>('focus-download'),
  onSessionInterrupted: (callback: (payload: { count: number; ids: string[] }) => void) => {
    let active = true
    const sub = (_event: Electron.IpcRendererEvent, payload: unknown) => {
      const parsed = parseSessionInterrupted(payload)
      if (!parsed) return
      lastSessionInterrupted = parsed
      callback(parsed)
    }
    ipcRenderer.on('session-interrupted', sub)
    if (lastSessionInterrupted) {
      const snapshot = lastSessionInterrupted
      queueMicrotask(() => {
        if (active) callback(snapshot)
      })
    }
    return () => {
      active = false
      ipcRenderer.removeListener('session-interrupted', sub)
    }
  },
  douyinProfileListPosts: (
    profileUrl: string,
    cursor?: string | null,
    limit?: number,
    firstPageMode?: 'merged' | 'api_quick' | 'html_only',
    options?: { existingAwemeIds?: string[]; abortKey?: string; browserRecovery?: boolean }
  ) =>
    ipcRenderer.invoke('douyin-profile-list-posts', {
      profileUrl,
      cursor: cursor ?? null,
      limit,
      firstPageMode,
      existingAwemeIds: options?.existingAwemeIds,
      abortKey: options?.abortKey,
      browserRecovery: options?.browserRecovery === true,
    }),
  douyinProfileListPostsAbort: (abortKey: string) =>
    ipcRenderer.invoke('douyin-profile-list-posts-abort', abortKey),
  startDownloadsBulk: (
    tasks: Array<{
      url: string
      title: string
      format?: string
      quality?: string
      thumbnail?: string
      duration?: number
      metadata?: Record<string, unknown>
      playlistId?: string
      playlistIndex?: number
      playlistTitle?: string
    }>
  ) => ipcRenderer.invoke('start-downloads-bulk', tasks),
  startDouyinBulk: (url: string) => ipcRenderer.invoke('start-douyin-bulk', url),
  getDouyinBulkStatus: (id: string) => ipcRenderer.invoke('get-douyin-bulk-status', id),
  cancelDouyinBulk: (id: string) => ipcRenderer.invoke('cancel-douyin-bulk', id),
  readClipboard: () => ipcRenderer.invoke('read-clipboard'),
  getChromeExtensionPath: () => ipcRenderer.invoke('get-chrome-extension-path'),
  installChromeExtension: () => ipcRenderer.invoke('install-chrome-extension'),
  requestBrowserCookieSync: () => ipcRenderer.invoke('request-browser-cookie-sync'),
  openDouyinProfileUrl: (profileUrl: string) =>
    ipcRenderer.invoke('open-douyin-profile-url', profileUrl),
  setNativeThemeSource: (source: 'dark' | 'light' | 'system') =>
    ipcRenderer.invoke('set-native-theme-source', source),
  getAppVersion: () => ipcRenderer.invoke('get-app-version'),
  getUpdateStatus: () => ipcRenderer.invoke('get-update-status'),
  getEngineStatus: () => ipcRenderer.invoke('get-engine-status'),
  checkEngineUpdates: () => ipcRenderer.invoke('check-engine-updates'),
  updateEngine: (name: 'yt-dlp' | 'ffmpeg') => ipcRenderer.invoke('update-engine', name),
  getNativeAuthAccounts: () => ipcRenderer.invoke('get-native-auth-accounts'),
  startNativeAuth: (site: string) => ipcRenderer.invoke('start-native-auth', site),
  clearNativeAuth: (site: string) => ipcRenderer.invoke('clear-native-auth', site),
  onNativeAuthEvent: (callback: (data: unknown) => void) => {
    const sub = (_event: Electron.IpcRendererEvent, data: unknown) => callback(data)
    ipcRenderer.on('native-auth-event', sub)
    return () => ipcRenderer.removeListener('native-auth-event', sub)
  },
  onUpdateStatus: (callback: (data: unknown) => void) => {
    const sub = (_event: Electron.IpcRendererEvent, data: unknown) => callback(data)
    ipcRenderer.on('update-status', sub)
    return () => ipcRenderer.removeListener('update-status', sub)
  },
  minimizeWindow: () => ipcRenderer.invoke('minimize-window'),
  maximizeWindow: () => ipcRenderer.invoke('maximize-window'),
  closeWindow: () => ipcRenderer.invoke('close-window'),
  isWindowMaximized: () => ipcRenderer.invoke('is-window-maximized'),
  onWindowMaximizeChanged: (callback: (maximized: boolean) => void) => {
    const sub = (_event: Electron.IpcRendererEvent, maximized: boolean) => callback(maximized)
    ipcRenderer.on('window-maximize-changed', sub)
    return () => ipcRenderer.removeListener('window-maximize-changed', sub)
  },
  platform: process.platform
}

contextBridge.exposeInMainWorld('api', api)
