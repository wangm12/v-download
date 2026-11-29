import { Agent, fetch as undiciFetch, type Dispatcher } from 'undici'
import { dispatcherForProxy } from './httpClient'
import { assertSafeRemoteUrl, isPrivateOrReservedIp, sanitizeHttpReferer } from './securityValidation'
import * as settings from './settings'
import { normalizeThumbnailUrl } from './ytdlp'

const MAX_BYTES = 2 * 1024 * 1024
const MAX_REDIRECTS = 3
const REQUEST_TIMEOUT_MS = 12_000
const ALLOWED_DATA_URL_RE = /^data:image\/(?:png|jpeg|jpg|gif|webp|avif);base64,[A-Za-z0-9+/=]+$/i

const pinnedDirectDispatcher = new Agent({
  connect: {
    lookup: (hostname, options, callback) => {
      import('node:dns').then((dns) => {
        dns.lookup(hostname, { ...options, all: true, verbatim: true }, (err, addresses) => {
          if (err) return callback(err, '')
          const list = Array.isArray(addresses) ? addresses : []
          const safe = list.filter((entry) => !isPrivateOrReservedIp(entry.address))
          if (safe.length === 0) {
            return callback(new Error('Blocked private or reserved IP address'), '')
          }
          if ((options as { all?: boolean })?.all) {
            return (callback as unknown as (e: NodeJS.ErrnoException | null, a: typeof safe) => void)(null, safe)
          }
          return callback(null, safe[0]!.address, safe[0]!.family)
        })
      }).catch((err) => callback(err as NodeJS.ErrnoException, ''))
    }
  }
})

export function imageMimeFromBytes(buf: Buffer): string | null {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png'
  if (buf.length >= 3 && buf.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'image/jpeg'
  if (buf.length >= 6 && (buf.subarray(0, 6).toString('ascii') === 'GIF87a' || buf.subarray(0, 6).toString('ascii') === 'GIF89a')) return 'image/gif'
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp'
  if (buf.length >= 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp' && /avif|avis/.test(buf.subarray(8, 12).toString('ascii'))) return 'image/avif'
  return null
}

async function readLimitedBody(res: Response): Promise<Buffer | null> {
  if (!res.body) return null
  const reader = res.body.getReader()
  const chunks: Buffer[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      const chunk = Buffer.from(value)
      total += chunk.length
      if (total > MAX_BYTES) {
        await reader.cancel()
        return null
      }
      chunks.push(chunk)
    }
    return Buffer.concat(chunks, total)
  } catch {
    await reader.cancel().catch(() => {})
    return null
  }
}

function hostDefaultReferer(url: string): string | undefined {
  try {
    const host = new URL(url).hostname.toLowerCase()
    if (host.endsWith('hdslb.com') || host.endsWith('bilibili.com')) return 'https://www.bilibili.com/'
    if (host.endsWith('xhscdn.com') || host.endsWith('xiaohongshu.com')) return 'https://www.xiaohongshu.com/'
    if (host.endsWith('douyinpic.com') || host.endsWith('byteimg.com') || host.endsWith('douyin.com')) return 'https://www.douyin.com/'
    if (host.endsWith('tiktokcdn.com') || host.endsWith('tiktokcdn-us.com') || host.endsWith('tiktokcdn-eu.com')) return 'https://www.tiktok.com/'
  } catch {
    /* ignore */
  }
  return undefined
}

function refererForUrl(url: string, explicit?: string): string | undefined {
  return sanitizeHttpReferer(explicit) ?? hostDefaultReferer(url)
}

function parseAllowedDataUrl(dataUrl: string): { buffer: Buffer; mime: string } | null {
  if (dataUrl.length > MAX_BYTES * 2 || !ALLOWED_DATA_URL_RE.test(dataUrl)) return null
  const commaIdx = dataUrl.indexOf(',')
  if (commaIdx <= 0) return null
  const rawBase64 = dataUrl.slice(commaIdx + 1)
  const buf = Buffer.from(rawBase64, 'base64')
  if (buf.length < 64 || buf.length > MAX_BYTES) return null
  const mime = imageMimeFromBytes(buf)
  return mime ? { buffer: buf, mime } : null
}

/** Fetch a remote thumbnail as validated image bytes + magic-checked MIME type. */
export async function fetchRemoteThumbnailBuffer(
  url: string,
  referer?: string,
  options: { signal?: AbortSignal; proxyUrl?: string } = {}
): Promise<{ buffer: Buffer; mime: string } | null> {
  if (options.signal?.aborted) return null
  const normalized = normalizeThumbnailUrl(url)
  if (!normalized) return null
  if (normalized.startsWith('data:')) {
    return parseAllowedDataUrl(normalized)
  }

  const initialSafe = await assertSafeRemoteUrl(normalized)
  if (!initialSafe) return null

  const proxyUrl = (options.proxyUrl ?? settings.get('proxyUrl') ?? '').trim()
  let dispatcher: Dispatcher = pinnedDirectDispatcher
  if (proxyUrl) {
    try {
      dispatcher = dispatcherForProxy(proxyUrl)
    } catch {
      dispatcher = pinnedDirectDispatcher
    }
  }

  const baseHeaders: Record<string, string> = {
    'User-Agent':
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8'
  }

  let currentUrl = initialSafe.url.toString()
  let currentOrigin = initialSafe.url.origin
  let currentReferer = refererForUrl(currentUrl, referer)

  for (let redirect = 0; redirect <= MAX_REDIRECTS; redirect += 1) {
    if (options.signal?.aborted) return null
    const safeHop = redirect === 0 ? initialSafe : await assertSafeRemoteUrl(currentUrl)
    if (!safeHop) return null

    if (redirect > 0 && safeHop.url.origin !== currentOrigin) {
      // Never forward an origin-specific Referer across cross-origin redirects.
      currentReferer = hostDefaultReferer(currentUrl)
      currentOrigin = safeHop.url.origin
    }

    const headers: Record<string, string> = { ...baseHeaders }
    if (currentReferer) headers.Referer = currentReferer

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
    timer.unref?.()
    const onAbort = () => controller.abort()
    options.signal?.addEventListener('abort', onAbort, { once: true })

    try {
      const res = (await undiciFetch(currentUrl, {
        headers,
        redirect: 'manual',
        signal: controller.signal,
        dispatcher
      } as NonNullable<Parameters<typeof undiciFetch>[1]>)) as unknown as Response

      if ([301, 302, 303, 307, 308].includes(res.status)) {
        const location = res.headers.get('location')
        await res.body?.cancel().catch(() => {})
        if (!location || redirect === MAX_REDIRECTS) return null
        try {
          currentUrl = new URL(location, currentUrl).toString()
        } catch {
          return null
        }
        continue
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => {})
        return null
      }

      const declaredMime = (res.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase()
      if (declaredMime === 'image/svg+xml' || (declaredMime && !declaredMime.startsWith('image/'))) {
        await res.body?.cancel().catch(() => {})
        return null
      }
      const buf = await readLimitedBody(res)
      if (!buf || buf.length < 64) return null
      // Always verify actual image magic bytes to block SVG/HTML/binary smuggling.
      const mime = imageMimeFromBytes(buf)
      if (!mime) return null
      return { buffer: buf, mime }
    } catch {
      return null
    } finally {
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
    }
  }
  return null
}

/** Fetch a remote cover through the main process (CSP-safe data URL for renderer). */
export async function fetchRemoteThumbnailDataUrl(
  url: string,
  referer?: string,
  options: { signal?: AbortSignal; proxyUrl?: string } = {}
): Promise<string | null> {
  const result = await fetchRemoteThumbnailBuffer(url, referer, options)
  if (!result) return null
  return `data:${result.mime};base64,${result.buffer.toString('base64')}`
}
