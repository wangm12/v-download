import { app, BrowserWindow } from 'electron'

export type UpdateState = 'disabled' | 'idle' | 'checking' | 'available' | 'downloaded' | 'error'

export interface UpdaterStatus {
  state: UpdateState
  version?: string
  error?: string
}

const PROVIDER_URL_ENV = 'VDOWNLOAD_UPDATE_PROVIDER_URL'
const UPDATE_URL_ENV = 'VDOWNLOAD_UPDATE_URL'
let status: UpdaterStatus = { state: 'disabled' }
let initialized = false

function configuredProviderUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  const value = (env[PROVIDER_URL_ENV] ?? env[UPDATE_URL_ENV] ?? '').trim()
  if (!value) return null
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return null
    return url.toString().replace(/\/$/, '')
  } catch {
    return null
  }
}

export function getUpdaterConfig(env: NodeJS.ProcessEnv = process.env): { providerUrl: string } | null {
  const providerUrl = configuredProviderUrl(env)
  return providerUrl ? { providerUrl } : null
}

export function getUpdaterStatus(): UpdaterStatus {
  return { ...status }
}

function publishStatus(next: UpdaterStatus, getWindow: () => BrowserWindow | null): void {
  status = next
  const win = getWindow()
  if (win && !win.isDestroyed()) win.webContents.send('update-status', getUpdaterStatus())
}

function safeError(error: unknown): string {
  const message = error instanceof Error ? error.message : 'Update check failed'
  return message.replace(/https?:\/\/[^\s]+/gi, '[redacted-url]').slice(0, 240)
}

export async function initializeUpdater(
  windowOrGetter: BrowserWindow | null | (() => BrowserWindow | null)
): Promise<boolean> {
  if (initialized || !app.isPackaged) return false
  const config = getUpdaterConfig()
  if (!config) return false
  initialized = true
  const getWindow = typeof windowOrGetter === 'function' ? windowOrGetter : () => windowOrGetter
  try {
    const { autoUpdater } = await import('electron-updater')
    autoUpdater.autoDownload = true
    autoUpdater.autoInstallOnAppQuit = true
    autoUpdater.setFeedURL({ provider: 'generic', url: config.providerUrl })
    autoUpdater.on('checking-for-update', () => publishStatus({ state: 'checking' }, getWindow))
    autoUpdater.on('update-available', (info) => publishStatus({ state: 'available', version: info.version }, getWindow))
    autoUpdater.on('update-not-available', () => publishStatus({ state: 'idle' }, getWindow))
    autoUpdater.on('update-downloaded', (info) => publishStatus({ state: 'downloaded', version: info.version }, getWindow))
    autoUpdater.on('error', (error) => publishStatus({ state: 'error', error: safeError(error) }, getWindow))
    publishStatus({ state: 'idle' }, getWindow)
    await autoUpdater.checkForUpdates()
    return true
  } catch (error) {
    publishStatus({ state: 'error', error: safeError(error) }, getWindow)
    return false
  }
}
