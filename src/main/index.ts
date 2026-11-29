import { app, BrowserWindow, dialog, Notification, powerMonitor, protocol, Menu, Tray, nativeImage, screen, session, shell } from 'electron'
import { join } from 'path'
import { pathToFileURL } from 'node:url'
import { readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { optimizer, is } from '@electron-toolkit/utils'
import * as database from './database'
import * as downloadManager from './downloadManager'
import { initializeInfoResolutionManager, enqueueInfoResolve, stopInfoResolutionManager } from './infoResolutionManager'
import { stopManagedChildProcesses } from './managedChildProcesses'
import * as dockProgress from './dockProgress'
import { initializePoTokenServer, stopPoTokenServer } from './poTokenServer'
import { reconcileYtdlpPathSetting } from './ytdlp'
import { startLocalServer, stopLocalServer, setDownloadHandler, setMediaDownloadHandler, DownloadRequest, DownloadDispatchResult, LOCAL_SERVER_PORT } from './localServer'
import { stopRemoteApiServer, syncRemoteApiServer } from './remoteApiServer'
import { attachRemoteJobListener, configureRemoteJobStore, flushRemoteJobStore, stopRemoteJobService } from './remoteJobService'
import { stopDouyinBrowserFetches } from './douyinBrowserFetch'
import { stopDouyinProfileRecoveryBrowsers } from './douyinProfileBrowserRecovery'
import { stopDouyinProfileExtension } from './douyinProfileExtension'
import { stopDouyinResolveExtension } from './douyinResolveExtension'
import * as settings from './settings'
import { registerDownloadHandlers } from './ipc/downloads'
import { registerSettingsHandlers } from './ipc/settings'
import { registerWindowHandlers } from './ipc/window'
import { initWorklog, worklog, worklogError } from './worklog'
import { initializeUpdater } from './updater'
import { registerUpdaterHandlers } from './ipc/updater'
import { registerEngineHandlers } from './ipc/engines'
import { registerNativeAuthHandlers } from './ipc/nativeAuth'
import { initializeNativeAuth, stopNativeAuthWindows } from './nativeAuth'
import { runAppCommand } from './appCommands'
import { APP_HELP_URL, APP_REPO_URL, buildApplicationMenuTemplate } from './appMenu'
import { syncLoginItem } from './loginItem'
import { quitDialogCopy, shouldWarnBeforeQuit } from './quitGuard'
import { configureTray, syncTray } from './tray'
import { destroyOrphanTray, forgetTray, prepareTrayNativeImage, rememberTray } from './trayIcon'
import { osNotificationCopy, parseTaskDeepLink, shouldNotifyOs } from './taskNotify'
import { onUiLanguageChanged } from './localizedChrome'
import { getUiLanguage } from './uiLanguage'
import { closeCompactWindow, showCompactWindow } from './compactWindowHost'
import { stopDouyinBulkJobs } from './douyinBulkJobs'
import { closeProxyDispatchers } from './httpClient'
import { isCanonicalUserDataProfile } from './profilePaths'
import {
  THUMBNAIL_PROTOCOL,
  pruneOrphanThumbnails,
  registerThumbnailProtocolHandler,
  stopThumbnailCache
} from './thumbnailCache'

app.setName('V-Download')

let mainWindow: BrowserWindow | null = null
let pendingYtdlUrl: string[] = []
let pendingSessionInterrupted: { count: number; ids: string[] } | null = null
let isQuitting = false
let quitConfirmed = false
let quitPromptOpen = false
const MAX_TERMINAL_NOTIFY_ENTRIES = 500
const lastTerminalNotify = new Map<string, string>()
const activeOsNotifications = new Map<string, Notification>()

const DEEP_LINK_SCHEMES = new Set(['ytdl:', 'vdownload:'])

function isDeepLinkUrl(url: string): boolean {
  try {
    return DEEP_LINK_SCHEMES.has(new URL(url).protocol)
  } catch {
    return false
  }
}

/** Browser extension cold-start: activate app without queuing (download follows via localhost POST). */
function isWakeDeepLink(url: string): boolean {
  if (!isDeepLinkUrl(url)) return false
  try {
    const u = new URL(url)
    return u.hostname === 'wake' || u.hostname === 'open'
  } catch {
    return false
  }
}

const VITE_DEV_SERVER_URL = process.env.ELECTRON_RENDERER_URL

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'ytdl',
    privileges: { standard: true, secure: true, supportFetchAPI: false }
  },
  {
    scheme: 'vdownload',
    privileges: { standard: true, secure: true, supportFetchAPI: false }
  },
  {
    scheme: THUMBNAIL_PROTOCOL,
    privileges: { standard: true, secure: true, supportFetchAPI: false }
  }
])

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  console.error(
    app.isPackaged
      ? 'Another V-Download window is already open.'
      : 'Another V-Download is already running (usually /Applications/V-Download.app). Quit it, then retry make dev.'
  )
  app.quit()
}

const launchUrl = process.argv.find((arg) => isDeepLinkUrl(arg))
if (launchUrl) {
  pendingYtdlUrl.push(launchUrl)
}

function createWindow(): void {
  const { workAreaSize } = screen.getPrimaryDisplay()
  const margin = 40
  const maxW = Math.max(400, workAreaSize.width - margin)
  const maxH = Math.max(400, workAreaSize.height - margin)
  const defaultWidth = Math.min(1328, maxW)
  const defaultHeight = Math.min(848, maxH)
  const minWidth = Math.min(900, Math.max(560, Math.floor(workAreaSize.width * 0.92)))

  mainWindow = new BrowserWindow({
    width: defaultWidth,
    height: defaultHeight,
    minWidth,
    minHeight: 480,
    icon: join(__dirname, '../../resources/icon.png'),
    backgroundColor: '#0B0B0B',
    titleBarStyle: 'hiddenInset',
    frame: false,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })

  downloadManager.setMainWindow(mainWindow)

  const canonicalRendererFileUrl = pathToFileURL(join(__dirname, '../renderer/index.html')).href
  const allowedDevOrigin = is.dev && VITE_DEV_SERVER_URL
    ? (() => {
        try { return new URL(VITE_DEV_SERVER_URL).origin } catch { return null }
      })()
    : null
  const isAllowedRendererUrl = (url: string): boolean => {
    try {
      const parsed = new URL(url)
      if (`${parsed.origin}${parsed.pathname}` === canonicalRendererFileUrl) return true
      return Boolean(allowedDevOrigin && parsed.origin === allowedDevOrigin)
    } catch {
      return false
    }
  }
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  const blockExternalNavigation = (event: Electron.Event, url: string): void => {
    if (!isAllowedRendererUrl(url)) event.preventDefault()
  }
  mainWindow.webContents.on('will-navigate', blockExternalNavigation)
  mainWindow.webContents.on('will-redirect', blockExternalNavigation)

  if (is.dev && VITE_DEV_SERVER_URL) {
    mainWindow.loadURL(VITE_DEV_SERVER_URL)
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }

  mainWindow.on('close', (e) => {
    const shouldHideToTray = (process.platform === 'darwin' || settings.get('showTray')) && !isQuitting
    if (shouldHideToTray) {
      e.preventDefault()
      mainWindow?.hide()
    }
  })

  mainWindow.on('maximize', () => {
    mainWindow?.webContents.send('window-maximize-changed', true)
  })

  mainWindow.on('unmaximize', () => {
    mainWindow?.webContents.send('window-maximize-changed', false)
  })

  mainWindow.on('closed', () => {
    mainWindow = null
    downloadManager.setMainWindow(null)
  })

  mainWindow.webContents.on('before-input-event', (event, input) => {
    if ((input.meta || input.control) && input.key === 'w') {
      event.preventDefault()
      const shouldHideToTray = (process.platform === 'darwin' || settings.get('showTray')) && !isQuitting
      if (shouldHideToTray) {
        mainWindow?.hide()
      } else {
        mainWindow?.close()
      }
    }
  })

  mainWindow.webContents.on('did-finish-load', () => {
    sendSessionInterrupted()
    if (!pendingYtdlUrl.length || !mainWindow || mainWindow.isDestroyed()) return
    const pending = pendingYtdlUrl.splice(0)
    for (const url of pending) {
      const taskId = parseTaskDeepLink(url)
      if (taskId) {
        mainWindow.show()
        mainWindow.focus()
        mainWindow.webContents.send('focus-download', { id: taskId })
      } else if (isWakeDeepLink(url)) {
        mainWindow.show()
        mainWindow.focus()
      } else {
        mainWindow.webContents.send('ytdl-url', url)
      }
    }
  })
}

function handleDownloadRequest(request: DownloadRequest): DownloadDispatchResult {
  try {
    const shared = { url: request.url, title: request.title || 'download',
      quality: request.quality, selection: request.selection, planId: request.planId, planRevision: request.planRevision,
      referer: request.referer, customHeaders: request.headers,
      metadata: request.sourceContext ? { sourceContext: request.sourceContext } : {} }
    const admitted = request.type
      ? downloadManager.addTaskAdmitted({ ...shared, format: 'video', mediaType: request.type })
      : downloadManager.createInfoResolveTask({ ...shared, metadata: { ...shared.metadata, resolveAutoStart: request.autoStart !== false } })
    if (!request.type && admitted.task.status === 'resolving') initializeInfoResolutionManager()
    if (!request.type && admitted.outcome === 'created') enqueueInfoResolve(admitted.task.id)
    downloadManager.emitQueueAdmission(admitted)
    if (mainWindow && !mainWindow.isDestroyed()) { mainWindow.show(); mainWindow.focus() }
    return { ok: true, accepted: true }
  } catch (error) {
    return { ok: false, accepted: false, status: 400, error: error instanceof Error ? error.message : 'Invalid download request' }
  }
}

function isMainWindowFocused(): boolean {
  return Boolean(
    mainWindow &&
    !mainWindow.isDestroyed() &&
    mainWindow.isVisible() &&
    mainWindow.isFocused()
  )
}

function focusTask(id: string): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.show()
    mainWindow.focus()
    if (mainWindow.webContents.isLoading()) {
      pendingYtdlUrl.push(`vdownload://task/${id}`)
      return
    }
    mainWindow.webContents.send('focus-download', { id })
    return
  }
  pendingYtdlUrl.push(`vdownload://task/${id}`)
  if (app.isReady()) createWindow()
}

function attachOsTaskNotifications(): void {
  downloadManager.addDownloadListener((task) => {
    if (task.status !== 'complete' && task.status !== 'error') {
      lastTerminalNotify.delete(task.id)
      return
    }
    if (lastTerminalNotify.get(task.id) === task.status) return
    lastTerminalNotify.delete(task.id)
    while (lastTerminalNotify.size >= MAX_TERMINAL_NOTIFY_ENTRIES) {
      const oldest = lastTerminalNotify.keys().next().value
      if (!oldest) break
      lastTerminalNotify.delete(oldest)
    }
    lastTerminalNotify.set(task.id, task.status)
    if (
      !shouldNotifyOs({
        status: task.status,
        notifyOnComplete: settings.get('notifyOnComplete'),
        notifyOnError: settings.get('notifyOnError'),
        windowFocused: isMainWindowFocused()
      })
    ) {
      return
    }
    if (!Notification.isSupported()) return
    const copy = osNotificationCopy(task.status, task.title || '', getUiLanguage())
    let notification: Notification | null = null
    let releaseTimer: ReturnType<typeof setTimeout> | null = null
    const releaseNotification = () => {
      if (releaseTimer) {
        clearTimeout(releaseTimer)
        releaseTimer = null
      }
      if (notification && activeOsNotifications.get(task.id) === notification) {
        activeOsNotifications.delete(task.id)
      }
    }
    try {
      notification = new Notification({
        title: copy.title,
        body: copy.body
      })
      notification.on('click', () => focusTask(task.id))
      notification.on('close', releaseNotification)
      notification.on('failed', (_event, error) => {
        releaseNotification()
        worklogError('os_notification_failed', new Error(error || 'OS notification failed'), {
          taskId: task.id,
          status: task.status
        })
      })
      activeOsNotifications.set(task.id, notification)
      releaseTimer = setTimeout(releaseNotification, 30_000)
      releaseTimer.unref?.()
      notification.show()
    } catch (error) {
      releaseNotification()
      worklogError('os_notification_show_failed', error, { taskId: task.id, status: task.status })
    }
  })
}

function handleYtdlUrl(url: string): void {
  // The macOS app can stay resident after its window closes. Keep the
  // localhost bridge available for extension requests in that state.
  if (app.isReady()) startLocalServer()
  const taskId = parseTaskDeepLink(url)
  if (taskId) {
    focusTask(taskId)
    return
  }
  if (isWakeDeepLink(url)) {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show()
      mainWindow.focus()
    } else {
      pendingYtdlUrl.push(url)
      if (app.isReady()) createWindow()
    }
    return
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.show()
    mainWindow.focus()
    if (mainWindow.webContents.isLoading()) {
      pendingYtdlUrl.push(url)
      return
    }
    mainWindow.webContents.send('ytdl-url', url)
  } else {
    pendingYtdlUrl.push(url)
    if (app.isReady()) createWindow()
  }
}

function sendSessionInterrupted(): void {
  if (!pendingSessionInterrupted || !mainWindow || mainWindow.isDestroyed()) return
  mainWindow.webContents.send('session-interrupted', pendingSessionInterrupted)
  pendingSessionInterrupted = null
}

async function sweepStaleTempArtifacts(): Promise<void> {
  const cutoff = Date.now() - 24 * 60 * 60 * 1000
  const sweepDir = async (dirPath: string, filter?: (name: string) => boolean): Promise<void> => {
    const entries = await readdir(dirPath).catch(() => null)
    if (!entries) return
    for (const entry of entries) {
      if (filter && !filter(entry)) continue
      const fullPath = join(dirPath, entry)
      const st = await stat(fullPath).catch(() => null)
      if (!st || st.mtimeMs >= cutoff) continue
      await rm(fullPath, { recursive: true, force: true }).catch(() => undefined)
    }
  }
  await Promise.allSettled([
    sweepDir(join(tmpdir(), 'v-download', 'yt-dlp-temp')),
    sweepDir(join(tmpdir(), 'v-download', 'thumb-extract')),
    sweepDir(join(app.getPath('userData'), 'tmp'), (name) => name.startsWith('vdl-cookies-')),
    sweepDir(
      join(app.getPath('userData'), 'engines', `${process.platform}-${process.arch}`),
      (name) => /\.(download|candidate|extract|backup)$/.test(name) || name.includes('.extract')
    )
  ])
}

function showOrCreateWindow(): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.show()
    mainWindow.focus()
    return
  }
  createWindow()
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.show()
    mainWindow.focus()
  }
}

function setupIpcHandlers(): void {
  registerDownloadHandlers()
  registerSettingsHandlers()
  registerWindowHandlers({
    getMainWindow: () => mainWindow
  })
  registerUpdaterHandlers()
  registerEngineHandlers()
  registerNativeAuthHandlers()
}

app.whenReady().then(() => {
  if (!gotLock) return
  initWorklog()
  worklog('app_ready', { packaged: app.isPackaged, version: app.getVersion() })

  const sendToRenderer = (channel: string): void => {
    if (!mainWindow || mainWindow.isDestroyed()) return
    mainWindow.show()
    mainWindow.focus()
    mainWindow.webContents.send(channel)
  }
  const commandActions = {
    sendToRenderer,
    pauseAll: () => downloadManager.pauseAll(),
    resumeAll: () => downloadManager.resumeAll(),
    openCompactWindow: () => {
      showCompactWindow({
        preloadPath: join(__dirname, '../preload/index.js'),
        iconPath: join(__dirname, '../../resources/icon.png'),
        devServerUrl: is.dev && VITE_DEV_SERVER_URL ? VITE_DEV_SERVER_URL : null
      })
    },
    quit: () => app.quit()
  }

  configureTray({
    createTray: (iconPath) => {
      destroyOrphanTray()
      const icon = prepareTrayNativeImage(iconPath)
      const instance = new Tray(icon ?? iconPath)
      rememberTray(instance)
      return {
        setToolTip: (text) => instance.setToolTip(text),
        setContextMenu: (menu) => instance.setContextMenu(menu),
        on: (event, listener) => {
          if (event === 'click') instance.on('click', listener)
        },
        destroy: () => {
          instance.destroy()
          forgetTray(instance)
        },
        popUpContextMenu: () => instance.popUpContextMenu()
      }
    },
    buildMenu: (template) => Menu.buildFromTemplate(template),
    showWindow: showOrCreateWindow,
    runCommand: (id) => runAppCommand(id, commandActions)
  })
  const applyApplicationMenu = (): void => {
    Menu.setApplicationMenu(
      Menu.buildFromTemplate(
        buildApplicationMenuTemplate(app.name, {
          openSettings: () => runAppCommand('preferences', commandActions),
          openUrls: () => runAppCommand('open-urls', commandActions),
          clearDownloads: () => runAppCommand('clear-finished', commandActions),
          findDownloads: () => runAppCommand('find-downloads', commandActions),
          refreshDownloads: () => runAppCommand('refresh-downloads', commandActions),
          pauseAll: () => runAppCommand('pause-all', commandActions),
          resumeAll: () => runAppCommand('resume-all', commandActions),
          openCompactWindow: () => runAppCommand('compact-window', commandActions),
          openHelp: () => {
            void shell.openExternal(APP_HELP_URL)
          },
          openRepository: () => {
            void shell.openExternal(APP_REPO_URL)
          }
        }, getUiLanguage())
      )
    )
  }

  syncTray(settings.get('showTray'), { language: getUiLanguage() })
  applyApplicationMenu()
  onUiLanguageChanged(() => {
    applyApplicationMenu()
    syncTray(settings.get('showTray'), { language: getUiLanguage() })
  })

  dockProgress.init()
  if (app.isPackaged && isCanonicalUserDataProfile()) {
    syncLoginItem(settings.get('launchAtStartup'), app.setLoginItemSettings?.bind(app))
  }

  database.initDB()
  registerThumbnailProtocolHandler()
  if (app.isPackaged) {
    const rendererUrl = pathToFileURL(join(__dirname, '../renderer/index.html')).href
    session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
      if (details.url.split(/[?#]/)[0] !== rendererUrl) {
        callback({ responseHeaders: details.responseHeaders })
        return
      }
      callback({
        responseHeaders: {
          ...details.responseHeaders,
          'Content-Security-Policy': [
            "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data: https: blob: vdl-thumb:; connect-src 'self' ws://localhost:* http://localhost:* blob:; worker-src 'self' blob:; base-uri 'self'; form-action 'self'; frame-ancestors 'none'"
          ]
        }
      })
    })
  }
  setTimeout(() => {
    try {
      void pruneOrphanThumbnails(database.getReferencedThumbnails())
      database.maintenanceCheckpoint()
    } catch {
      /* ignore startup maintenance failure */
    }
    void sweepStaleTempArtifacts()
  }, 5_000).unref?.()
  powerMonitor.on('resume', () => {
    worklog('system_resume', {})
  })
  initializeNativeAuth()
  reconcileYtdlpPathSetting()
  const { recoveredIds } = downloadManager.loadFromDbAndRecover()
  pendingSessionInterrupted =
    recoveredIds.length > 0 ? { count: recoveredIds.length, ids: recoveredIds } : null
  attachOsTaskNotifications()
  initializeInfoResolutionManager()
  initializePoTokenServer()
  setDownloadHandler((request) => handleDownloadRequest(request))
  setMediaDownloadHandler((request) => handleDownloadRequest(request))
  // Register handlers before opening the port. The extension uses /ping as a
  // readiness check during cold start, so a successful probe must mean that
  // /download can already enqueue work instead of briefly returning 503.
  startLocalServer()
  worklog('local_server_started', { port: LOCAL_SERVER_PORT })
  configureRemoteJobStore(join(app.getPath('userData'), 'remote-jobs.json'))
  attachRemoteJobListener()
  syncRemoteApiServer()
  // Only the packaged app should claim URL schemes. Dev Electron from
  // node_modules would otherwise become the OS handler and open the generic
  // Electron splash when the extension triggers ytdl:// or vdownload:// wake.
  if (app.isPackaged && isCanonicalUserDataProfile()) {
    app.setAsDefaultProtocolClient('ytdl')
    app.setAsDefaultProtocolClient('vdownload')
  }
  setupIpcHandlers()
  optimizer.registerFramelessWindowIpc()

  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window)
  })

  createWindow()
  void initializeUpdater(() => mainWindow).catch(() => undefined)

  app.on('activate', () => {
    if (isQuitting) return
    startLocalServer()
    syncRemoteApiServer()
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show()
      mainWindow.focus()
    } else {
      createWindow()
    }
  })
})

app.on('open-url', (event, url) => {
  event.preventDefault()
  if (isDeepLinkUrl(url)) {
    if (app.isReady()) {
      handleYtdlUrl(url)
    } else {
      pendingYtdlUrl.push(url)
    }
  }
})

app.on('second-instance', (_event, commandLine) => {
  if (isQuitting) return
  startLocalServer()
  const deepLink = commandLine.find((arg) => isDeepLinkUrl(arg))
  if (deepLink) {
    handleYtdlUrl(deepLink)
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.show()
    mainWindow.focus()
  }
})

app.on('before-quit', (event) => {
  if (isQuitting) return

  if (
    !quitConfirmed &&
    shouldWarnBeforeQuit({
      warnBeforeQuit: settings.get('warnBeforeQuit'),
      statuses: downloadManager.getByStatus('downloading', 'resolving').map((task) => task.status),
      hasActiveTranscodes: downloadManager.hasActiveTranscodes()
    })
  ) {
    event.preventDefault()
    if (quitPromptOpen) return
    quitPromptOpen = true
    const copy = quitDialogCopy(getUiLanguage())
    const options = {
      type: 'warning' as const,
      title: copy.title,
      message: copy.message,
      buttons: [...copy.buttons],
      defaultId: 0,
      cancelId: 0
    }
    const parent =
      mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() ? mainWindow : undefined
    const prompt = parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options)
    void prompt
      .then((result) => {
        if (result.response === 1) {
          quitConfirmed = true
          app.quit()
        }
      })
      .finally(() => {
        quitPromptOpen = false
      })
    return
  }

  event.preventDefault()
  isQuitting = true
  closeCompactWindow()
  stopNativeAuthWindows()
  stopThumbnailCache()

  const waitForShutdownStep = async (
    name: string,
    operation: Promise<unknown>,
    timeoutMs: number
  ): Promise<boolean> => {
    let timeout: ReturnType<typeof setTimeout> | null = null
    const deadline = new Promise<{ completed: false; success: false }>((resolve) => {
      timeout = setTimeout(() => resolve({ completed: false, success: false }), timeoutMs)
    })
    const finished = operation.then(
      () => ({ completed: true as const, success: true as const }),
      (error) => {
        worklogError('shutdown_step_failed', error, { step: name })
        return { completed: true as const, success: false as const }
      }
    )
    const outcome = await Promise.race([finished, deadline])
    if (timeout) clearTimeout(timeout)
    if (!outcome.completed) {
      worklogError('shutdown_step_timeout', new Error(`Timed out waiting for ${name}`))
    }
    return outcome.completed && outcome.success
  }

  void (async () => {
    stopDouyinProfileExtension()
    stopDouyinResolveExtension()
    await Promise.all([
      waitForShutdownStep('local_server', stopLocalServer(), 3500),
      waitForShutdownStep('remote_api_server', stopRemoteApiServer(), 3500)
    ])
    const [
      downloadsStopped,
      resolversStopped,
      remoteJobsStopped,
      douyinBrowsersStopped,
      douyinRecoveryStopped,
      douyinBulkStopped,
    ] = await Promise.all([
      waitForShutdownStep('active_downloads', downloadManager.stopActiveDownloads(), 20_000),
      waitForShutdownStep('info_resolvers', stopInfoResolutionManager(), 20_000),
      waitForShutdownStep('remote_jobs', stopRemoteJobService(), 20_000),
      waitForShutdownStep('douyin_browsers', stopDouyinBrowserFetches(), 6_000),
      waitForShutdownStep('douyin_profile_recovery', stopDouyinProfileRecoveryBrowsers(), 6_000),
      waitForShutdownStep('douyin_bulk_jobs', stopDouyinBulkJobs(), 6_000),
    ])
    await waitForShutdownStep('po_token_provider', stopPoTokenServer(), 2500)
    const childProcessesStopped = await waitForShutdownStep(
      'managed_child_processes',
      stopManagedChildProcesses(),
      20_000
    )
    await waitForShutdownStep('proxy_http_clients', closeProxyDispatchers(), 3500)
    try {
      flushRemoteJobStore()
    } catch (error) {
      worklogError('remote_job_store_flush_failed', error)
    }
    if (
      downloadsStopped &&
      resolversStopped &&
      remoteJobsStopped &&
      douyinBrowsersStopped &&
      douyinRecoveryStopped &&
      douyinBulkStopped &&
      childProcessesStopped
    ) {
      try {
        database.closeDB()
      } catch (error) {
        worklogError('database_close_failed', error)
      }
    } else {
      worklogError(
        'database_close_skipped',
        new Error('Active downloader cleanup is still running; preserve its database handle until process exit')
      )
    }
    // Do not re-enter Electron's native before-quit dispatch if cleanup
    // settles in a microtask before the first quit call has unwound.
    setImmediate(() => app.quit())
  })()
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    if (!settings.get('showTray')) {
      app.quit()
    }
  }
})
