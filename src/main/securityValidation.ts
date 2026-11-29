import { readMediaSourceContext, mediaSourceReferer, readDownloadSelection } from '@v-download/shared'
import { COOKIE_SYNC_DOMAINS, type ChromeSyncedCookie } from '@v-download/shared'
import { timingSafeEqual } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'

const MEDIA_TYPES = new Set(['hls', 'dash', 'mpd', 'mp4', 'webm', 'flv', 'mkv', 'mp3', 'm4a', 'aac', 'opus', 'ogg', 'wav', 'flac', 'jpeg'])
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/
export const CHROME_EXTENSION_ID_PATTERN = /^[a-p]{32}$/

export function isAllowedOrigin(
  origin: unknown,
  options: { allowedExtensionIds?: ReadonlySet<string>; allowUnpinned?: boolean } = {}
): boolean {
  if (typeof origin !== 'string') return false
  try {
    const u = new URL(origin)
    if (u.protocol !== 'chrome-extension:' || !CHROME_EXTENSION_ID_PATTERN.test(u.hostname)) return false
    // Development uses unpacked extensions whose ID can change when the
    // folder is moved. Keep the explicit unpinned opt-in authoritative even
    // when the current app also knows one configured extension ID.
    if (options.allowUnpinned === true) return true
    if (options.allowedExtensionIds?.size) return options.allowedExtensionIds.has(u.hostname)
    return false
  } catch { return false }
}

export function hasValidCapability(provided: unknown, expected: string): boolean {
  if (typeof provided !== 'string' || !/^[a-f0-9]{64}$/.test(provided) || !/^[a-f0-9]{64}$/.test(expected)) return false
  const a = Buffer.from(provided); const b = Buffer.from(expected)
  return timingSafeEqual(a, b)
}

export function isAuthorizedExtensionRequest(
  origin: unknown,
  capability: unknown,
  expectedCapability: string,
  options: { allowedExtensionIds?: ReadonlySet<string>; allowUnpinned?: boolean } = {}
): boolean {
  if (!isAllowedOrigin(origin, options)) return false
  // A development app intentionally accepts any unpacked extension origin.
  // The loopback server remains bound to 127.0.0.1, while packaged builds
  // continue to require the per-install capability below.
  if (options.allowUnpinned === true) return true
  return hasValidCapability(capability, expectedCapability)
}

export function isAllowedCookieDomain(domain: unknown): boolean {
  if (typeof domain !== 'string' || domain.length < 2 || domain.length > 255) return false
  const normalized = domain.toLowerCase().replace(/^\./, '')
  return COOKIE_SYNC_DOMAINS.some((allowed) => {
    const base = allowed.replace(/^\./, '')
    return normalized === base || normalized.endsWith(`.${base}`)
  })
}

export function validateCookieRecord(cookie: unknown): cookie is ChromeSyncedCookie {
  if (!cookie || typeof cookie !== 'object') return false
  const c = cookie as Record<string, unknown>
  const controlChars = /[\u0000-\u001f\u007f]/
  const cookieName = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
  if (!isAllowedCookieDomain(c.domain) || typeof c.domain !== 'string' || controlChars.test(c.domain) || typeof c.name !== 'string' || c.name.length < 1 || c.name.length > 256 || controlChars.test(c.name) || !cookieName.test(c.name) || typeof c.value !== 'string' || controlChars.test(c.value) || Buffer.byteLength(c.value) > 16 * 1024) return false
  if (typeof c.path !== 'string' || c.path.length < 1 || c.path.length > 1024 || !/^\/[\x20-\x7e]*$/.test(c.path)) return false
  if (typeof c.secure !== 'boolean' || typeof c.httpOnly !== 'boolean') return false
  if (c.session !== undefined && typeof c.session !== 'boolean') return false
  if (c.expirationDate !== undefined && (typeof c.expirationDate !== 'number' || !Number.isFinite(c.expirationDate) || c.expirationDate < 0)) return false
  return true
}

/**
 * Chrome can expose legacy/malformed cookie records (for example an empty
 * cookie name). One bad record must not prevent the rest of the browser
 * session from being synced.
 */
export function filterValidCookieRecords(cookies: unknown[]): { valid: ChromeSyncedCookie[]; skipped: number } {
  const valid = cookies.filter(validateCookieRecord)
  return { valid, skipped: cookies.length - valid.length }
}

export function validateDownloadPayload(payload: unknown): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return { ok: false, error: 'Invalid payload' }
  const p = payload as Record<string, unknown>
  const keys = new Set(['url', 'type', 'quality', 'autoStart', 'referer', 'headers', 'title', 'filename', 'selection', 'planId', 'planRevision', 'sourceContext'])
  if (Object.keys(p).some((k) => !keys.has(k)) || typeof p.url !== 'string' || p.url.length < 1 || p.url.length > 8192) return { ok: false, error: 'Invalid download payload' }
  try { const u = new URL(p.url); if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false, error: 'Invalid download URL' } } catch { return { ok: false, error: 'Invalid download URL' } }
  for (const key of ['title', 'filename']) if (p[key] !== undefined && (typeof p[key] !== 'string' || p[key].length > 512)) return { ok: false, error: 'Invalid download field' }
  if (p.selection !== undefined) { try { readDownloadSelection(p.selection) } catch { return { ok: false, error: 'Invalid download selection' } } }
  if (p.planId !== undefined && (typeof p.planId !== 'string' || !/^[A-Za-z0-9:_-]+$/.test(p.planId))) return { ok: false, error: 'Invalid download plan' }
  if (p.planRevision !== undefined && (!Number.isInteger(p.planRevision) || Number(p.planRevision) < 1)) return { ok: false, error: 'Invalid download plan revision' }
  if (p.quality !== undefined && (typeof p.quality !== 'string' || !/^(?:\d{1,4}|best)$/.test(p.quality))) return { ok: false, error: 'Invalid download quality' }
  if (p.autoStart !== undefined && typeof p.autoStart !== 'boolean') return { ok: false, error: 'Invalid download option' }
  if (p.referer !== undefined && (typeof p.referer !== 'string' || p.referer.length > 8192 || /[\u0000-\u0020\u007f]/.test(p.referer))) return { ok: false, error: 'Invalid referer' }
  if (p.referer !== undefined) { try { const r = new URL(p.referer as string); if (r.protocol !== 'http:' && r.protocol !== 'https:') return { ok: false, error: 'Invalid referer' } } catch { return { ok: false, error: 'Invalid referer' } } }
  if (p.type !== undefined && (typeof p.type !== 'string' || !MEDIA_TYPES.has(p.type.toLowerCase()))) return { ok: false, error: 'Invalid media type' }
  if (p.headers !== undefined) {
    if (!p.headers || typeof p.headers !== 'object' || Array.isArray(p.headers)) return { ok: false, error: 'Invalid headers' }
    const h = p.headers as Record<string, unknown>
    if (Object.keys(h).length > 32 || Object.entries(h).some(([k, v]) => !HEADER_NAME.test(k) || typeof v !== 'string' || v.length > 4096 || /[\u0000-\u0008\u000a-\u001f\u007f]/.test(v))) return { ok: false, error: 'Invalid headers' }
  }
  if (p.sourceContext !== undefined) {
    try {
      const sourceContext = readMediaSourceContext(p.sourceContext)
      return { ok: true, value: { ...p, sourceContext, referer: mediaSourceReferer(sourceContext) ?? p.referer } }
    } catch { return { ok: false, error: 'Invalid media source context' } }
  }
  return { ok: true, value: p }
}

const LOCAL_HOSTNAMES = new Set(['localhost', 'localhost.localdomain', 'ip6-localhost'])
const DNS_LOOKUP_TIMEOUT_MS = 2_500

function isPrivateIpv4Octets(octets: number[]): boolean {
  if (octets.length !== 4 || octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true
  const [a, b, c] = octets
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true
  if (a === 192 && b === 168) return true
  if (a === 198 && (b === 18 || b === 19)) return true
  if (a === 198 && b === 51 && c === 100) return true
  if (a === 203 && b === 0 && c === 113) return true
  return a >= 224
}

function expandIpv6Hextets(raw: string): number[] | null {
  const withoutZone = raw.split('%')[0]?.toLowerCase() ?? ''
  if (!withoutZone) return null
  const halves = withoutZone.split('::')
  if (halves.length > 2) return null

  const parsePart = (part: string): number[] | null => {
    if (!part) return []
    const tokens = part.split(':')
    const out: number[] = []
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]!
      if (token.includes('.')) {
        if (i !== tokens.length - 1) return null
        const octets = token.split('.').map(Number)
        if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null
        out.push((octets[0]! << 8) | octets[1]!, (octets[2]! << 8) | octets[3]!)
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(token)) return null
        out.push(Number.parseInt(token, 16))
      }
    }
    return out
  }

  const head = parsePart(halves[0] ?? '')
  const tail = halves.length === 2 ? parsePart(halves[1] ?? '') : []
  if (!head || !tail) return null
  if (halves.length === 1) return head.length === 8 ? head : null
  const missing = 8 - (head.length + tail.length)
  if (missing < 1) return null
  return [...head, ...new Array<number>(missing).fill(0), ...tail]
}

function hextetsToIpv4Octets(high: number, low: number): number[] {
  return [(high >> 8) & 0xff, high & 0xff, (low >> 8) & 0xff, low & 0xff]
}

/** True for loopback, private, link-local, carrier-grade NAT, multicast, and embedded-IPv4 tunnels. */
export function isPrivateOrReservedIp(address: string): boolean {
  const trimmed = address.trim().replace(/^\[|\]$/g, '').split('%')[0]?.toLowerCase() ?? ''
  const addressType = isIP(trimmed)
  if (addressType === 0) return false
  if (addressType === 4) {
    return isPrivateIpv4Octets(trimmed.split('.').map(Number))
  }
  const h = expandIpv6Hextets(trimmed)
  if (!h) return true
  const isAllZeroPrefix = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0
  // :: (unspecified), ::1 (loopback), ::/96 (IPv4-compatible)
  if (isAllZeroPrefix && h[5] === 0) {
    if (h[6] === 0 && (h[7] === 0 || h[7] === 1)) return true
    if (h[6] !== 0 || h[7] > 1) return isPrivateIpv4Octets(hextetsToIpv4Octets(h[6]!, h[7]!))
  }
  // ::ffff:0:0/96 (IPv4-mapped IPv6, both dotted and hex forms)
  if (isAllZeroPrefix && h[5] === 0xffff) {
    return isPrivateIpv4Octets(hextetsToIpv4Octets(h[6]!, h[7]!))
  }
  // ::ffff:0:0:0/96 (IPv4-translated SIIT)
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0xffff && h[5] === 0) {
    return isPrivateIpv4Octets(hextetsToIpv4Octets(h[6]!, h[7]!))
  }
  // NAT64 64:ff9b::/96 and 64:ff9b:1::/48
  if (h[0] === 0x0064 && h[1] === 0xff9b && (h[2] === 0 || h[2] === 1)) {
    return isPrivateIpv4Octets(hextetsToIpv4Octets(h[6]!, h[7]!))
  }
  // 6to4 2002::/16
  if (h[0] === 0x2002) {
    return isPrivateIpv4Octets(hextetsToIpv4Octets(h[1]!, h[2]!))
  }
  // Teredo 2001::/32 and documentation 2001:db8::/32
  if (h[0] === 0x2001 && (h[1] === 0x0000 || h[1] === 0x0db8)) return true
  // ULA fc00::/7
  if ((h[0]! & 0xfe00) === 0xfc00) return true
  // Link-local fe80::/10, site-local fec0::/10
  if ((h[0]! & 0xffc0) === 0xfe80 || (h[0]! & 0xffc0) === 0xfec0) return true
  // Multicast ff00::/8
  if ((h[0]! & 0xff00) === 0xff00) return true
  return false
}

export interface SafeRemoteUrlResult {
  url: URL
  addresses: Array<{ address: string; family: number }>
}

export async function assertSafeRemoteUrl(
  rawUrl: string,
  options: { timeoutMs?: number } = {}
): Promise<SafeRemoteUrlResult | null> {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return null
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password) {
    return null
  }
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (
    !hostname ||
    LOCAL_HOSTNAMES.has(hostname) ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal')
  ) {
    return null
  }
  if (isIP(hostname) !== 0) {
    if (isPrivateOrReservedIp(hostname)) return null
    return { url: parsed, addresses: [{ address: hostname, family: isIP(hostname) }] }
  }

  let timer: ReturnType<typeof setTimeout> | null = null
  try {
    const lookupPromise = lookup(hostname, { all: true, verbatim: true }).catch(() => null)
    const timeoutPromise = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), options.timeoutMs ?? DNS_LOOKUP_TIMEOUT_MS)
      timer.unref?.()
    })
    const addresses = await Promise.race([lookupPromise, timeoutPromise])
    if (!addresses || addresses.length === 0) return null
    if (addresses.some((entry) => isPrivateOrReservedIp(entry.address))) return null
    return { url: parsed, addresses }
  } catch {
    return null
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export function sanitizeHttpReferer(referer: unknown): string | undefined {
  if (typeof referer !== 'string') return undefined
  const trimmed = referer.trim()
  if (!trimmed || trimmed.length > 4096 || /[\u0000-\u0020\u007f]/.test(trimmed)) return undefined
  if (trimmed.startsWith('-')) return undefined
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
    return parsed.toString()
  } catch {
    return undefined
  }
}

export function sanitizeHttpHeaderRecord(headers: unknown): Record<string, string> | undefined {
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return undefined
  const entries = Object.entries(headers as Record<string, unknown>)
  if (entries.length === 0 || entries.length > 32) return undefined
  const clean: Record<string, string> = {}
  for (const [k, v] of entries) {
    if (!HEADER_NAME.test(k) || typeof v !== 'string') return undefined
    if (v.length > 4096 || /[\u0000-\u0008\u000a-\u001f\u007f]/.test(v)) return undefined
    clean[k] = v
  }
  return Object.keys(clean).length > 0 ? clean : undefined
}
