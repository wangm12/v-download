import { BrowserWindow } from 'electron'
import { join } from 'path'
import { pathToFileURL } from 'node:url'
import { COMPACT_HASH, compactLoadHash, compactWindowOptions } from './compactWindow'

let compactWindow: BrowserWindow | null = null

function getCompactWindow(): BrowserWindow | null {
  return compactWindow && !compactWindow.isDestroyed() ? compactWindow : null
}

export function closeCompactWindow(): void {
  if (compactWindow && !compactWindow.isDestroyed()) {
    compactWindow.close()
  }
  compactWindow = null
}

export function showCompactWindow(options: {
  preloadPath: string
  iconPath: string
  backgroundColor?: string
  devServerUrl?: string | null
}): BrowserWindow {
  const existing = getCompactWindow()
  if (existing) {
    existing.show()
    existing.focus()
    return existing
  }

  const win = new BrowserWindow({
    ...compactWindowOptions(),
    icon: options.iconPath,
    backgroundColor: options.backgroundColor ?? '#0B0B0B',
    webPreferences: {
      preload: options.preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })
  compactWindow = win
  win.setMenuBarVisibility(false)
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  const canonicalCompactFileUrl = pathToFileURL(join(__dirname, '../renderer/index.html')).href
  const allowedDevOrigin = options.devServerUrl
    ? (() => {
        try { return new URL(options.devServerUrl).origin } catch { return null }
      })()
    : null
  const isAllowedCompactUrl = (url: string): boolean => {
    try {
      const parsed = new URL(url)
      if (`${parsed.origin}${parsed.pathname}` === canonicalCompactFileUrl) return true
      return Boolean(allowedDevOrigin && parsed.origin === allowedDevOrigin)
    } catch {
      return false
    }
  }
  const blockNavigation = (event: Electron.Event, url: string): void => {
    if (!isAllowedCompactUrl(url)) event.preventDefault()
  }
  win.webContents.on('will-navigate', blockNavigation)
  win.webContents.on('will-redirect', blockNavigation)

  const hash = compactLoadHash()
  const loadPromise = options.devServerUrl
    ? (() => {
        const base = options.devServerUrl!.replace(/\/$/, '')
        return win.loadURL(`${base}/${hash}`)
      })()
    : win.loadFile(join(__dirname, '../renderer/index.html'), { hash: COMPACT_HASH.replace(/^#/, '') })
  void loadPromise.catch((error) => {
    console.warn('[compactWindow] failed to load window:', error instanceof Error ? error.message : error)
  })

  win.on('closed', () => {
    if (compactWindow === win) compactWindow = null
  })
  win.show()
  win.focus()
  return win
}
