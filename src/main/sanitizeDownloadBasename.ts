const WINDOWS_RESERVED_BASENAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i

/**
 * Single-line basename safe for disk paths (no path chars / CR / LF).
 */
export function sanitizeDownloadBasename(title: string, maxLen = 100): string {
  const s = title
    .replace(/\r\n?|\n|\t/g, ' ')
    .replace(/[^\w\u4e00-\u9fff \-]/g, '')
    .replace(/ +/g, ' ')
    .trim()
    .substring(0, maxLen)
  if (!s || WINDOWS_RESERVED_BASENAME_RE.test(s)) return 'video'
  return s
}
