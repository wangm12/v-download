/**
 * Shared browser profile config for Douyin cookies and Playwright recovery launch.
 */
import { existsSync } from 'fs'
import { platform } from 'os'
import { join } from 'path'
import * as settings from './settings'

export interface PlaywrightLaunchOptions {
  channel?: 'chrome' | 'msedge' | 'chrome-beta' | 'chrome-dev' | 'msedge-beta' | 'msedge-dev'
  executablePath?: string
}

const BROWSER_NAME_RE = /^[a-zA-Z0-9_.\-: ]+$/

/** yt-dlp `--cookies-from-browser` value; sanitized so argv cannot be abused via settings.json. */
export function resolvedCookiesBrowser(): string {
  const raw = settings.get('cookiesFromBrowser')
  const s = typeof raw === 'string' ? raw.trim() : ''
  if (!s || s.length > 120 || s.startsWith('-') || s.includes('..')) return 'chrome'
  if (!BROWSER_NAME_RE.test(s)) return 'chrome'
  return s
}

function macAppPath(appName: string, binary: string): string {
  return join('/Applications', `${appName}.app`, 'Contents', 'MacOS', binary)
}

function resolveMacExecutable(browser: string): string | undefined {
  switch (browser) {
    case 'chrome':
      return macAppPath('Google Chrome', 'Google Chrome')
    case 'chromium':
      return macAppPath('Chromium', 'Chromium')
    case 'brave':
      return macAppPath('Brave Browser', 'Brave Browser')
    case 'edge':
      return macAppPath('Microsoft Edge', 'Microsoft Edge')
    case 'opera':
      return macAppPath('Opera', 'Opera')
    case 'vivaldi':
      return macAppPath('Vivaldi', 'Vivaldi')
    default:
      return undefined
  }
}

/**
 * macOS app bundles need their real executable when Chromium command-line
 * switches are required. `open -a … --args` does not forward those switches
 * to an already-running Chrome session, so it silently drops background-tab
 * requests.
 */
export function mapBrowserToMacExecutable(browser: string): string | undefined {
  const executable = resolveMacExecutable(browser.trim().toLowerCase())
  return executable && existsSync(executable) ? executable : undefined
}

function resolveLinuxExecutable(browser: string): string | undefined {
  const snapBin = '/snap/bin'
  const firstExisting = (candidates: string[]): string => candidates.find((c) => existsSync(c)) ?? candidates[0]!

  switch (browser) {
    case 'chrome':
      return firstExisting([
        '/usr/bin/google-chrome',
        '/usr/bin/google-chrome-stable',
        join(snapBin, 'google-chrome')
      ])
    case 'chromium':
      return firstExisting([
        '/usr/bin/chromium-browser',
        '/usr/bin/chromium',
        join(snapBin, 'chromium')
      ])
    case 'brave':
      return firstExisting([
        '/usr/bin/brave-browser',
        join(snapBin, 'brave')
      ])
    case 'edge':
      return firstExisting([
        '/usr/bin/microsoft-edge',
        join(snapBin, 'microsoft-edge')
      ])
    case 'opera':
      return firstExisting([
        '/usr/bin/opera',
        join(snapBin, 'opera')
      ])
    case 'vivaldi':
      return firstExisting([
        '/usr/bin/vivaldi',
        join(snapBin, 'vivaldi')
      ])
    default:
      // A .desktop file is a launcher descriptor, not an executable. Callers
      // use exec/spawn and must fall back to the desktop URL handler instead.
      return undefined
  }
}

function resolveWinExecutable(browser: string): string | undefined {
  const local = process.env.LOCALAPPDATA ?? ''
  const pf = process.env.ProgramFiles ?? 'C:\\Program Files'
  const pf86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)'
  switch (browser) {
    case 'chrome':
      return join(local, 'Google', 'Chrome', 'Application', 'chrome.exe')
    case 'chromium':
      return join(pf, 'Chromium', 'Application', 'chrome.exe')
    case 'brave':
      return join(local, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe')
    case 'edge':
      return join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe')
    case 'opera':
      return join(local, 'Programs', 'Opera', 'launcher.exe')
    case 'vivaldi':
      return join(local, 'Vivaldi', 'Application', 'vivaldi.exe')
    default:
      return undefined
  }
}

/** Map settings browser id → Playwright launch options. null = auto-recovery unsupported (Firefox/Safari). */
export function mapBrowserToPlaywrightLaunch(browser: string): PlaywrightLaunchOptions | null {
  const b = browser.trim().toLowerCase()
  if (b === 'firefox' || b === 'safari') return null
  if (b === 'chrome') return { channel: 'chrome' }
  if (b === 'edge') return { channel: 'msedge' }

  let executablePath: string | undefined
  if (platform() === 'darwin') {
    executablePath = mapBrowserToMacExecutable(b)
  } else if (platform() === 'win32') {
    executablePath = resolveWinExecutable(b)
  } else {
    executablePath = resolveLinuxExecutable(b)
  }
  if (executablePath && existsSync(executablePath)) {
    return { executablePath }
  }
  // Chromium-based fallback when path unknown
  if (b === 'chromium') return { channel: 'chrome' }
  return { channel: 'chrome' }
}

/** macOS `open -a` application name for configured browser. */
export function mapBrowserToOpenApp(browser: string): string | null {
  switch (browser.trim().toLowerCase()) {
    case 'chrome':
      return 'Google Chrome'
    case 'chromium':
      return 'Chromium'
    case 'brave':
      return 'Brave Browser'
    case 'edge':
      return 'Microsoft Edge'
    case 'opera':
      return 'Opera'
    case 'vivaldi':
      return 'Vivaldi'
    case 'firefox':
      return 'Firefox'
    case 'safari':
      return 'Safari'
    default:
      return null
  }
}

/** Windows executable for configured browser (best-effort). */
export function mapBrowserToWinExecutable(browser: string): string | undefined {
  const p = resolveWinExecutable(browser.trim().toLowerCase())
  return p && existsSync(p) ? p : undefined
}

/** Linux executable for configured browser (best-effort). */
export function mapBrowserToLinuxExecutable(browser: string): string | undefined {
  const p = resolveLinuxExecutable(browser.trim().toLowerCase())
  return p && existsSync(p) ? p : undefined
}
