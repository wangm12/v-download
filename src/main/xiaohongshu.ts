import { existsSync, mkdirSync, readFileSync } from 'fs'
import { rm, unlink } from 'fs/promises'
import { join } from 'path'
import { sanitizeDownloadBasename } from './sanitizeDownloadBasename'
import { delayWithAbort, fetchWithTimeout, readResponseText, streamResponseToFile } from './httpClient'
import { assertSafeRemoteUrl } from './securityValidation'

const DESKTOP_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

const GALLERY_IMAGE_PARALLEL = 6

export type XiaohongshuFetchOptions = { signal?: AbortSignal; outputBasename?: string; proxyUrl?: string }

export function throwIfXhsAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException('Xiaohongshu fetch aborted', 'AbortError')
  }
}

export function isXhsAbortError(e: unknown): boolean {
  return e instanceof DOMException && e.name === 'AbortError'
}

export interface XiaohongshuGalleryInfo {
  kind: 'gallery'
  id: string
  title: string
  author: string
  cover: string
  imageUrls: string[]
  description: string
}

export interface XiaohongshuTextInfo {
  kind: 'text'
  id: string
  title: string
  author: string
  cover: string
  description: string
}

export type XiaohongshuMediaResult = XiaohongshuGalleryInfo | XiaohongshuTextInfo

let lastGetXhsInfoError = ''

export function getLastXhsInfoError(): string {
  return lastGetXhsInfoError
}

function parseHostname(url: string): string | null {
  try {
    const parsed = new URL(url.trim())
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    return parsed.hostname.toLowerCase()
  } catch {
    return null
  }
}

function hostMatchesDomain(hostname: string, root: string): boolean {
  return hostname === root || hostname.endsWith(`.${root}`)
}

export function isXhsShortUrl(url: string): boolean {
  const host = parseHostname(url)
  return Boolean(host && (hostMatchesDomain(host, 'xhslink.com') || hostMatchesDomain(host, 'xhslink.cn')))
}

export function isXiaohongshuUrl(url: string): boolean {
  const host = parseHostname(url)
  if (!host) return false
  return hostMatchesDomain(host, 'xiaohongshu.com') || hostMatchesDomain(host, 'xhslink.com') || hostMatchesDomain(host, 'xhslink.cn')
}

export function extractNoteId(url: string): string | null {
  const host = parseHostname(url)
  if (!host || !hostMatchesDomain(host, 'xiaohongshu.com')) return null
  try {
    const pathname = new URL(url.trim()).pathname
    const m = pathname.match(/^\/(?:explore|discovery\/item|user\/profile\/[a-f0-9]+)\/([a-f0-9]+)/i)
    return m ? m[1] : null
  } catch {
    return null
  }
}

export function isXhsNoVideoFormatsError(message: string): boolean {
  return /No video formats found/i.test(message)
}

export function formatXhsResolveError(ytdlpMessage: string, hint: string): string {
  const trimmedHint = hint.trim()
  if (isXhsNoVideoFormatsError(ytdlpMessage)) {
    const parts = ['This Xiaohongshu post has no video formats (likely an image note).']
    parts.push(
      trimmedHint ||
        'Image gallery parse failed — paste the full explore link (with xsec_token) or sync Xiaohongshu cookies.'
    )
    return parts.join(' ')
  }
  if (trimmedHint) return `${ytdlpMessage} | ${trimmedHint}`
  return ytdlpMessage
}

export function isXiaohongshuGallery(
  info: XiaohongshuMediaResult | null
): info is XiaohongshuGalleryInfo {
  return info != null && info.kind === 'gallery' && info.imageUrls.length > 0
}

export function isXiaohongshuText(info: XiaohongshuMediaResult | null): info is XiaohongshuTextInfo {
  return info != null && info.kind === 'text' && Boolean(info.title.trim() || info.description.trim())
}

function normalizeHttpsUrl(url: string): string {
  const trimmed = url.trim()
  if (!trimmed) return ''
  if (trimmed.startsWith('http://')) return `https://${trimmed.slice('http://'.length)}`
  if (trimmed.startsWith('//')) return `https:${trimmed}`
  return trimmed
}

function buildXhsCookieHeader(cookiesFilePath?: string): string {
  if (!cookiesFilePath?.trim() || !existsSync(cookiesFilePath.trim())) return ''
  const map: Record<string, string> = {}
  const content = readFileSync(cookiesFilePath.trim(), 'utf-8')
  for (const rawLine of content.split('\n')) {
    const cleanLine = rawLine.replace(/\r$/, '')
    const line = cleanLine.startsWith('#HttpOnly_') ? cleanLine.slice('#HttpOnly_'.length) : cleanLine
    if (line.startsWith('#') || !line.trim()) continue
    const parts = line.split('\t')
    if (parts.length >= 7 && /xiaohongshu/i.test(parts[0])) {
      const name = parts[5]?.trim()
      const value = parts[6]?.trim()
      if (name && value != null) map[name] = value
    }
  }
  return Object.entries(map)
    .map(([k, v]) => `${k}=${v}`)
    .join('; ')
}

async function resolveShortUrl(url: string, options?: XiaohongshuFetchOptions): Promise<string> {
  if (!isXhsShortUrl(url)) return url.trim()
  const res = await fetchWithTimeout(url.trim(), {
    method: 'GET',
    redirect: 'follow',
    headers: {
      'User-Agent': DESKTOP_UA,
      Referer: 'https://www.xiaohongshu.com/',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    },
    signal: options?.signal,
  }, { proxyUrl: options?.proxyUrl })
  await res.body?.cancel().catch(() => undefined)
  return res.url
}

function replaceUndefinedOutsideStrings(raw: string): string {
  let out = ''
  let inString = false
  let escaped = false
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!
    if (inString) {
      out += ch
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      out += ch
      continue
    }
    if (
      raw.startsWith('undefined', i) &&
      !/[A-Za-z0-9_$]/.test(raw[i - 1] ?? '') &&
      !/[A-Za-z0-9_$]/.test(raw[i + 9] ?? '')
    ) {
      out += 'null'
      i += 8
      continue
    }
    out += ch
  }
  return out
}

function parseInitialState(html: string): Record<string, unknown> | null {
  const marker = /window\.__INITIAL_STATE__\s*=\s*/.exec(html)
  if (!marker) return null
  let pos = marker.index + marker[0].length
  if (html[pos] !== '{') return null
  let depth = 0
  let inString = false
  let quote = ''
  let escaped = false
  for (; pos < html.length; pos++) {
    const ch = html[pos]!
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === quote) inString = false
      continue
    }
    if (ch === '"' || ch === "'") {
      inString = true
      quote = ch
      continue
    }
    if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) {
        const raw = replaceUndefinedOutsideStrings(html.slice(marker.index + marker[0].length, pos + 1))
        try {
          return JSON.parse(raw) as Record<string, unknown>
        } catch {
          return null
        }
      }
    }
  }
  return null
}

function findNoteInState(
  state: Record<string, unknown>,
  noteId: string
): Record<string, unknown> | null {
  const note = state.note as Record<string, unknown> | undefined
  const map = note?.noteDetailMap as
    | Record<string, { note?: Record<string, unknown> }>
    | undefined
  if (!map) return null

  const direct = map[noteId]?.note
  if (direct && Object.keys(direct).length > 0) return direct

  for (const entry of Object.values(map)) {
    const candidate = entry?.note
    if (!candidate || Object.keys(candidate).length === 0) continue
    if (candidate.noteId === noteId || Array.isArray(candidate.imageList)) {
      return candidate
    }
  }
  return null
}

function bestImageUrl(img: Record<string, unknown>): string | null {
  const urlDefault = img.urlDefault
  if (typeof urlDefault === 'string' && /^https?:\/\//i.test(urlDefault)) {
    return normalizeHttpsUrl(urlDefault)
  }

  const infoList = img.infoList as Array<{ imageScene?: string; url?: string }> | undefined
  if (Array.isArray(infoList)) {
    const dft = infoList.find((i) => i.imageScene === 'WB_DFT' && typeof i.url === 'string')
    if (dft?.url) return normalizeHttpsUrl(dft.url)
    const any = infoList.find((i) => typeof i.url === 'string' && /^https?:\/\//i.test(i.url))
    if (any?.url) return normalizeHttpsUrl(any.url)
  }

  const urlPre = img.urlPre
  if (typeof urlPre === 'string' && /^https?:\/\//i.test(urlPre)) {
    return normalizeHttpsUrl(urlPre)
  }
  return null
}

function isVideoNote(note: Record<string, unknown>): boolean {
  if (note.type === 'video') return true
  return Boolean(note.video && typeof note.video === 'object')
}

function isGalleryNote(note: Record<string, unknown>): boolean {
  const imageList = note.imageList
  if (!Array.isArray(imageList) || imageList.length === 0) return false
  if (isVideoNote(note)) return false
  return true
}

function noteAuthor(note: Record<string, unknown>): string {
  const user = note.user as Record<string, unknown> | undefined
  return (
    (typeof user?.nickname === 'string' && user.nickname.trim()) ||
    (typeof user?.nickName === 'string' && user.nickName.trim()) ||
    ''
  )
}

function noteDescription(note: Record<string, unknown>): string {
  return typeof note.desc === 'string' ? note.desc.trim() : ''
}

function noteTitle(note: Record<string, unknown>, noteId: string, html: string): string {
  return (
    (typeof note.title === 'string' && note.title.trim()) ||
    (typeof note.desc === 'string' && note.desc.trim().split('\n')[0]) ||
    html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)/i)?.[1]?.trim() ||
    `xiaohongshu-${noteId}`
  )
}

function parseGalleryFromNote(
  note: Record<string, unknown>,
  noteId: string,
  pageUrl: string,
  html: string
): XiaohongshuGalleryInfo | null {
  if (!isGalleryNote(note)) return null

  const imageUrls: string[] = []
  for (const img of note.imageList as Record<string, unknown>[]) {
    const url = bestImageUrl(img)
    if (url) imageUrls.push(url)
  }
  if (imageUrls.length === 0) return null

  return {
    kind: 'gallery',
    id: noteId,
    title: noteTitle(note, noteId, html),
    author: noteAuthor(note),
    cover: imageUrls[0],
    imageUrls,
    description: noteDescription(note),
  }
}

function parseTextFromNote(
  note: Record<string, unknown>,
  noteId: string,
  html: string
): XiaohongshuTextInfo | null {
  if (isVideoNote(note) || isGalleryNote(note)) return null
  const description = noteDescription(note)
  const title = noteTitle(note, noteId, html)
  if (!title.trim() && !description) return null
  return {
    kind: 'text',
    id: noteId,
    title: title.trim() || 'Untitled',
    author: noteAuthor(note),
    cover: '',
    description,
  }
}

export function parseXiaohongshuNote(
  note: Record<string, unknown>,
  noteId: string,
  html = ''
): XiaohongshuMediaResult | null {
  return parseGalleryFromNote(note, noteId, '', html) ?? parseTextFromNote(note, noteId, html)
}

async function fetchPageHtml(
  pageUrl: string,
  cookiesFilePath?: string,
  options?: XiaohongshuFetchOptions
): Promise<string> {
  const cookieHeader = buildXhsCookieHeader(cookiesFilePath)
  const res = await fetchWithTimeout(pageUrl, {
    headers: {
      'User-Agent': DESKTOP_UA,
      Referer: 'https://www.xiaohongshu.com/',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      ...(cookieHeader ? { Cookie: cookieHeader } : {}),
    },
    redirect: 'follow',
    signal: options?.signal,
  }, { proxyUrl: options?.proxyUrl })
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined)
    throw new Error(`Xiaohongshu page fetch failed: ${res.status} ${res.statusText}`)
  }
  return readResponseText(res, { timeoutMs: 15_000, maxBytes: 16 * 1024 * 1024, signal: options?.signal })
}

export async function getXiaohongshuInfo(
  url: string,
  cookiesFilePath?: string,
  options?: XiaohongshuFetchOptions
): Promise<XiaohongshuMediaResult | null> {
  lastGetXhsInfoError = ''
  try {
    throwIfXhsAborted(options?.signal)
    const resolved = await resolveShortUrl(url, options)
    throwIfXhsAborted(options?.signal)
    const noteId = extractNoteId(resolved)
    if (!noteId) {
      lastGetXhsInfoError = 'Could not parse Xiaohongshu note id from URL'
      return null
    }

    const html = await fetchPageHtml(resolved, cookiesFilePath, options)
    throwIfXhsAborted(options?.signal)
    const state = parseInitialState(html)
    if (!state) {
      lastGetXhsInfoError = 'Xiaohongshu page did not include note data'
      return null
    }

    const note = findNoteInState(state, noteId)
    if (!note) {
      lastGetXhsInfoError =
        'Note data missing — paste the full explore link (with xsec_token) or sync Xiaohongshu cookies'
      return null
    }

    const parsed = parseXiaohongshuNote(note, noteId, html)
    if (!parsed) {
      lastGetXhsInfoError = isVideoNote(note)
        ? 'This Xiaohongshu post is not an image gallery'
        : 'Note has no images or text'
      return null
    }
    return parsed
  } catch (e) {
    if (isXhsAbortError(e) || options?.signal?.aborted) throw new DOMException('Xiaohongshu fetch aborted', 'AbortError')
    lastGetXhsInfoError = e instanceof Error ? e.message : String(e)
    return null
  }
}

function extFromImageUrl(u: string): string {
  try {
    const p = new URL(u).pathname.toLowerCase()
    if (p.includes('.png') || p.endsWith('png')) return 'png'
    if (p.includes('.webp') || p.endsWith('webp')) return 'webp'
    if (p.includes('.jpeg') || p.endsWith('jpeg')) return 'jpeg'
    if (p.includes('.jpg') || p.endsWith('jpg')) return 'jpg'
  } catch {
    /* ignore */
  }
  return 'jpg'
}

async function fetchWith429Backoff(
  url: string,
  init: RequestInit,
  proxyUrl?: string
): Promise<Response> {
  let res = await fetchWithTimeout(url, init, { timeoutMs: 30_000, proxyUrl })
  if (res.status === 429) {
    const ra = res.headers.get('retry-after')
    let ms = 3000
    if (ra) {
      const sec = parseInt(ra, 10)
      if (Number.isFinite(sec) && sec > 0 && sec <= 60) ms = sec * 1000
    }
    await res.body?.cancel().catch(() => undefined)
    await delayWithAbort(ms, init.signal)
    res = await fetchWithTimeout(url, init, { timeoutMs: 30_000, proxyUrl })
  }
  return res
}

/** Download all images from a Xiaohongshu note into `outputDir/<title>/`. */
export async function downloadXiaohongshuImageGallery(
  imageUrls: string[],
  outputDir: string,
  title: string,
  cookiesFilePath: string | undefined,
  onProgress?: (percent: number) => void,
  options?: XiaohongshuFetchOptions
): Promise<string> {
  throwIfXhsAborted(options?.signal)
  if (imageUrls.length === 0) throw new Error('No image URLs to download')

  const safeTitle = options?.outputBasename?.trim() || sanitizeDownloadBasename(title, 80)
  const subDir = join(outputDir, safeTitle)
  mkdirSync(subDir, { recursive: true })

  const cookieHeader = buildXhsCookieHeader(cookiesFilePath)
  const baseHeaders = {
    'User-Agent': DESKTOP_UA,
    Referer: 'https://www.xiaohongshu.com/',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
  } as Record<string, string>

  const n = imageUrls.length
  const controller = new AbortController()
  const abortFromParent = () => controller.abort()
  if (options?.signal?.aborted) controller.abort()
  else options?.signal?.addEventListener('abort', abortFromParent, { once: true })
  let failure: unknown
  let completed = 0
  const bump = () => {
    completed++
    onProgress?.(Math.min(99, Math.round((completed / n) * 100)))
  }

  let cursor = 0
  async function worker(): Promise<void> {
    try {
      while (true) {
        throwIfXhsAborted(controller.signal)
        const idx = cursor++
        if (idx >= n) break
        const url = imageUrls[idx]
        const i = idx + 1
        const safe = await assertSafeRemoteUrl(url)
        if (!safe) {
          throw new Error(`Image ${i} blocked: unsafe URL`)
        }
        const host = safe.url.hostname.toLowerCase()
        const sendCookie = cookieHeader && (hostMatchesDomain(host, 'xiaohongshu.com') || hostMatchesDomain(host, 'xhscdn.com'))
        const headers = sendCookie ? { ...baseHeaders, Cookie: cookieHeader } : baseHeaders
        const ext = extFromImageUrl(url)
        const dest = join(subDir, `${String(i).padStart(3, '0')}.${ext}`)
        const res = await fetchWith429Backoff(url, {
          headers,
          redirect: 'follow',
          signal: controller.signal,
        }, options?.proxyUrl)
        if (!res.ok) {
          await res.body?.cancel().catch(() => undefined)
          throw new Error(`Image ${i} failed: ${res.status} ${res.statusText}`)
        }
        const bytes = await streamResponseToFile(res, dest, {
          signal: controller.signal,
          idleTimeoutMs: 30_000,
          maxBytes: 128 * 1024 * 1024,
        })
        if (bytes < 64) {
          await unlink(dest).catch(() => undefined)
          throw new Error(`Image ${i} response too small`)
        }
        bump()
      }
    } catch (error) {
      if (failure === undefined) failure = error
      controller.abort()
      throw error
    }
  }

  const pool = Math.min(GALLERY_IMAGE_PARALLEL, n)
  try {
    await Promise.allSettled(Array.from({ length: pool }, () => worker()))
    if (failure !== undefined) {
      await rm(subDir, { recursive: true, force: true }).catch(() => undefined)
      throw failure
    }
    throwIfXhsAborted(options?.signal)
  } finally {
    options?.signal?.removeEventListener('abort', abortFromParent)
  }

  if (onProgress) onProgress(100)
  return subDir
}
