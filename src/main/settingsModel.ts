import { join, resolve } from 'path'

export function defaultDownloadDirectory(systemDownloadsDirectory: string): string {
  return join(systemDownloadsDirectory, 'v-download')
}

/**
 * The system Downloads directory was the app's original built-in default.
 * Treat an empty value or that legacy default as V-Download's own subfolder,
 * while preserving every explicitly selected directory as entered.
 */
export function normalizeDownloadDirectory(value: unknown, systemDownloadsDirectory: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    return defaultDownloadDirectory(systemDownloadsDirectory)
  }
  if (resolve(value) === resolve(systemDownloadsDirectory)) {
    return defaultDownloadDirectory(systemDownloadsDirectory)
  }
  return value
}

export function normalizeProxyUrl(value: unknown): string {
  if (typeof value !== 'string') return ''
  const input = value.trim()
  if (!input) return ''
  try {
    const url = new URL(input)
    if (!['http:', 'https:', 'socks5:', 'socks5h:'].includes(url.protocol)) return ''
    if (url.username || url.password || !['', '/'].includes(url.pathname) || url.search || url.hash) return ''
    return url.toString().replace(/\/$/, '')
  } catch {
    return ''
  }
}
