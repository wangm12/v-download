import { app, ipcMain, shell, dialog, BrowserWindow, nativeTheme } from 'electron'
import { execFile, spawn } from 'child_process'
import { promisify } from 'util'
import { existsSync, statSync, realpathSync } from 'fs'
import { resolve, relative, isAbsolute, sep } from 'path'
import * as database from '../database'
import * as settings from '../settings'
import { extractSecUidFromProfileUrl } from '../douyinProfile'
import { resolveExtensionDir } from '../extensionPath'
import {
  mapBrowserToLinuxExecutable,
  mapBrowserToOpenApp,
  mapBrowserToWinExecutable,
  resolvedCookiesBrowser,
} from '../cookiesBrowser'

const CHROME_EXTENSIONS_URL = 'chrome://extensions'
const execFileAsync = promisify(execFile)

function launchDetached(command: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      detached: process.platform !== 'win32',
      stdio: 'ignore',
      windowsHide: true
    })
    child.once('error', reject)
    child.once('spawn', () => {
      child.unref()
      resolve()
    })
  })
}

async function openChromeExtensionsPage(): Promise<boolean> {
  const browser = resolvedCookiesBrowser()
  try {
    if (process.platform === 'darwin') {
      const appName = mapBrowserToOpenApp(browser) || 'Google Chrome'
      await execFileAsync('open', ['-a', appName, CHROME_EXTENSIONS_URL])
      return true
    }
    if (process.platform === 'win32') {
      const exe = mapBrowserToWinExecutable(browser)
      if (exe) {
        await launchDetached(exe, [CHROME_EXTENSIONS_URL])
        return true
      }
    }
    if (process.platform === 'linux') {
      const exe = mapBrowserToLinuxExecutable(browser)
      if (exe) {
        await launchDetached(exe, [CHROME_EXTENSIONS_URL])
        return true
      }
    }
    await shell.openExternal(CHROME_EXTENSIONS_URL)
    return true
  } catch {
    try {
      await shell.openExternal(CHROME_EXTENSIONS_URL)
      return true
    } catch {
      return false
    }
  }
}

const WINDOW_BG_DARK = '#0B0B0B'
const WINDOW_BG_LIGHT = '#FFFFFF'

interface WindowContext {
  getMainWindow: () => BrowserWindow | null
}

export function registerWindowHandlers(ctx: WindowContext): void {
  ipcMain.handle('get-app-version', () => app.getVersion())
  ipcMain.handle('is-window-maximized', () => ctx.getMainWindow()?.isMaximized() ?? false)
  ipcMain.handle('minimize-window', () => {
    ctx.getMainWindow()?.minimize()
    return true
  })
  ipcMain.handle('maximize-window', () => {
    const win = ctx.getMainWindow()
    if (!win) return false
    if (win.isMaximized()) win.unmaximize()
    else win.maximize()
    return win.isMaximized()
  })
  ipcMain.handle('close-window', () => {
    ctx.getMainWindow()?.close()
    return true
  })

  const safeDownloadPath = (candidate: unknown, taskId?: unknown): string | null => {
    if (typeof candidate !== 'string' || candidate.length === 0 || candidate.length > 4096 || !existsSync(candidate)) return null
    try {
      const canonicalPath = realpathSync(candidate)
      const targetStat = statSync(canonicalPath)
      const isRegularFile = targetStat.isFile()
      const isDirectory = targetStat.isDirectory()
      if (!isRegularFile && !isDirectory) return null

      if (isRegularFile) {
        try {
          const root = realpathSync(settings.get('downloadDir'))
          const rel = relative(root, canonicalPath)
          const isInsideDownloadDir =
            rel !== '..' &&
            !rel.startsWith(`..${sep}`) &&
            !isAbsolute(rel) &&
            resolve(root, rel) === canonicalPath
          if (isInsideDownloadDir) return canonicalPath
        } catch {
          // A missing or inaccessible current download folder does not invalidate
          // a completed output recorded elsewhere in the queue database.
        }
      }

      if (isRegularFile && typeof taskId === 'string') {
        const record = database.getDownload(taskId)
        if (record?.status === 'complete' && record.extras) {
          const extras = JSON.parse(record.extras)
          if (extras.transcodePath === candidate && typeof extras.ownedOutputRoot === 'string' && Array.isArray(extras.ownedOutputFiles)) {
            const root = realpathSync(extras.ownedOutputRoot)
            const rel = relative(root, canonicalPath)
            const file = statSync(canonicalPath, { bigint: true })
            if (rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel) &&
              extras.ownedOutputFiles.some((entry: { path: string; dev: string; ino: string; size: string; birthtimeNs?: string }) =>
                entry.path === rel && entry.dev === String(file.dev) && entry.ino === String(file.ino) &&
                entry.size === String(file.size) && (!entry.birthtimeNs || entry.birthtimeNs === String(file.birthtimeNs))
              )) return canonicalPath
          }
        }
      }

      // Custom per-task output folders and historical outputs can live outside
      // the current default folder. Only allow their exact persisted path, and
      // only while it still resolves to the same regular file or gallery folder.
      const record = database.getCompletedDownloadByFilePath(candidate)
      if (!record?.file_path) return null
      const recordedPath = realpathSync(record.file_path)
      if (recordedPath !== canonicalPath) return null
      const recordedStat = statSync(recordedPath)
      if (isRegularFile && recordedStat.isFile()) return canonicalPath
      if (isDirectory && recordedStat.isDirectory()) return canonicalPath
      return null
    } catch { return null }
  }
  ipcMain.handle('set-native-theme-source', (_event, source: unknown) => {
    if (source !== 'dark' && source !== 'light' && source !== 'system') {
      return { ok: false as const, error: 'invalid theme source' }
    }
    nativeTheme.themeSource = source
    const win = ctx.getMainWindow()
    if (win && !win.isDestroyed()) {
      const useDark =
        source === 'dark' ? true : source === 'light' ? false : nativeTheme.shouldUseDarkColors
      win.setBackgroundColor(useDark ? WINDOW_BG_DARK : WINDOW_BG_LIGHT)
    }
    return { ok: true as const }
  })

  nativeTheme.on('updated', () => {
    if (nativeTheme.themeSource !== 'system') return
    const win = ctx.getMainWindow()
    if (win && !win.isDestroyed()) {
      win.setBackgroundColor(nativeTheme.shouldUseDarkColors ? WINDOW_BG_DARK : WINDOW_BG_LIGHT)
    }
  })

  ipcMain.handle('open-file-location', async (_event, path: unknown, taskId?: unknown) => {
    try {
      const safePath = safeDownloadPath(path, taskId); if (!safePath) return { ok: false, error: 'File is outside the download folder' }
      shell.showItemInFolder(safePath)
      return { ok: true }
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) }
    }
  })

const BLOCKED_OPEN_EXTENSIONS = new Set([
  '.sh', '.command', '.app', '.exe', '.bat', '.cmd', '.vbs', '.vbe',
  '.ps1', '.psm1', '.msi', '.msp', '.pkg', '.dmg', '.scr', '.jar',
  '.py', '.rb', '.pl', '.js', '.mjs', '.cjs', '.wsf', '.hta'
])

  ipcMain.handle('open-file', async (_event, path: unknown, taskId?: unknown) => {
    try {
      const safePath = safeDownloadPath(path, taskId); if (!safePath) return { ok: false, error: 'File is outside the download folder' }
      const lower = safePath.toLowerCase()
      for (const ext of BLOCKED_OPEN_EXTENSIONS) {
        if (lower.endsWith(ext)) {
          return { ok: false, error: 'Executable and script files cannot be launched directly; reveal in folder instead' }
        }
      }
      const openError = await shell.openPath(safePath)
      if (openError) return { ok: false, error: openError }
      return { ok: true }
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) }
    }
  })

  ipcMain.handle('select-download-folder', async (event) => {
    const candidate = BrowserWindow.fromWebContents(event.sender) ?? ctx.getMainWindow()
    const win = candidate && !candidate.isDestroyed() ? candidate : undefined
    const dialogOpts: Electron.OpenDialogOptions = {
      properties: ['openDirectory'],
      title: 'Select Download Location'
    }
    const result = win
      ? await dialog.showOpenDialog(win, dialogOpts)
      : await dialog.showOpenDialog(dialogOpts)
    if (!result.canceled && result.filePaths[0]) {
      return result.filePaths[0]
    }
    return undefined
  })

  ipcMain.handle('show-main-window', async () => {
    const mainWindow = ctx.getMainWindow()
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show()
      mainWindow.focus()
    }
    return { ok: true }
  })

  ipcMain.handle('open-settings', async () => {
    const mainWindow = ctx.getMainWindow()
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show()
      mainWindow.focus()
      mainWindow.webContents.send('open-preferences')
    }
  })

  ipcMain.handle('get-chrome-extension-path', async () => {
    const path = resolveExtensionDir()
    return { ok: !!path, path: path ?? undefined }
  })

  ipcMain.handle('install-chrome-extension', async (event) => {
    const candidate = BrowserWindow.fromWebContents(event.sender) ?? ctx.getMainWindow()
    const win = candidate && !candidate.isDestroyed() ? candidate : undefined
    const extensionPath = resolveExtensionDir()
    if (!extensionPath) {
      const missingOpts: Electron.MessageBoxOptions = {
        type: 'error',
        title: 'Extension not found',
        message: 'Could not locate the V-Download extension folder',
        detail:
          'If you built from source, ensure the extension/ folder exists next to the app.\n\n' +
          'In a packaged app it should be at:\n' +
          'V-Download.app → Contents → Resources → extension',
        buttons: ['OK'],
      }
      await (win ? dialog.showMessageBox(win, missingOpts) : dialog.showMessageBox(missingOpts))
      return { ok: false, error: 'Extension folder not found' }
    }

    const openedFolder = (await shell.openPath(extensionPath)) === ''
    const openedChrome = await openChromeExtensionsPage()

    const chromeHint = openedChrome
      ? 'Chrome Extensions should have opened.'
      : `Open ${CHROME_EXTENSIONS_URL} in Chrome manually.`

    const readyOpts: Electron.MessageBoxOptions = {
      type: 'info',
      title: 'Install Chrome Extension',
      message: 'Extension folder ready — load it in Chrome',
      detail:
        `1. In Chrome, enable Developer mode (top right)\n` +
        `2. Click "Load unpacked"\n` +
        `3. Select this folder:\n\n${extensionPath}\n\n` +
        chromeHint,
      buttons: openedFolder ? ['Open folder again', 'OK'] : ['OK'],
      defaultId: openedFolder ? 1 : 0,
      cancelId: openedFolder ? 1 : 0,
    }
    const result = await (win ? dialog.showMessageBox(win, readyOpts) : dialog.showMessageBox(readyOpts))

    if (openedFolder && result.response === 0) {
      await shell.openPath(extensionPath)
    }

    return {
      ok: true,
      path: extensionPath,
      openedFolder,
      openedChrome,
    }
  })

  ipcMain.handle('open-external-url', async (_event, url: unknown) => {
    try {
      const parsed = new URL(String(url ?? ''))
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return { ok: false, error: 'Invalid URL' }
      }
      await shell.openExternal(parsed.toString())
      return { ok: true }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  })

  ipcMain.handle('open-douyin-profile-url', async (_event, profileUrl: unknown) => {
    if (typeof profileUrl !== 'string' || !profileUrl.trim()) {
      return { ok: false, error: 'Invalid profile URL' }
    }
    const url = profileUrl.trim()
    const secUid = extractSecUidFromProfileUrl(url)
    if (!secUid) {
      return { ok: false, error: 'Not a valid Douyin profile URL' }
    }
    try {
      const parsed = new URL(/^https?:\/\//i.test(url) ? url : `https://${url}`)
      const host = parsed.hostname.toLowerCase()
      if (host !== 'douyin.com' && !host.endsWith('.douyin.com')) {
        return { ok: false, error: 'URL host not allowed' }
      }
      if (!/\/user\//.test(parsed.pathname)) {
        return { ok: false, error: 'URL path not allowed' }
      }
      const canonical = `https://www.douyin.com/user/${secUid}`
      const browser = resolvedCookiesBrowser()
      const appName = mapBrowserToOpenApp(browser)

      if (process.platform === 'darwin' && appName) {
        await execFileAsync('open', ['-a', appName, canonical])
        return { ok: true, openedIn: appName, url: canonical }
      }

      if (process.platform === 'win32') {
        const exe = mapBrowserToWinExecutable(browser)
        if (exe) {
          await launchDetached(exe, [canonical])
          return { ok: true, openedIn: browser, url: canonical }
        }
      }

      if (process.platform === 'linux') {
        const exe = mapBrowserToLinuxExecutable(browser)
        if (exe) {
          await launchDetached(exe, [canonical])
          return { ok: true, openedIn: browser, url: canonical }
        }
      }

      await shell.openExternal(canonical)
      return { ok: true, openedIn: 'default', url: canonical }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  })
}
