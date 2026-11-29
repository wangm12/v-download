export type NativeAuthSite = 'youtube' | 'douyin' | 'tiktok' | 'bilibili' | 'xiaohongshu' | 'x' | 'reddit'

const SITE_HOSTS: Record<NativeAuthSite, string[]> = {
  youtube: ['youtube.com', 'youtu.be'],
  douyin: ['douyin.com', 'iesdouyin.com'],
  tiktok: ['tiktok.com'],
  bilibili: ['bilibili.com', 'b23.tv'],
  xiaohongshu: ['xiaohongshu.com', 'xhslink.com', 'xhslink.cn'],
  x: ['x.com', 'twitter.com'],
  reddit: ['reddit.com', 'redd.it']
}

export interface NativeCookie {
  name: string
  value: string
  domain: string
  path: string
  secure: boolean
  httpOnly?: boolean
  expirationDate?: number
}

export function nativeAuthSiteForUrl(value: string): NativeAuthSite | null {
  try {
    const host = new URL(value).hostname.toLowerCase()
    for (const [site, hosts] of Object.entries(SITE_HOSTS) as Array<[NativeAuthSite, string[]]>) {
      if (hosts.some((candidate) => host === candidate || host.endsWith(`.${candidate}`))) return site
    }
  } catch {
    /* invalid URL */
  }
  return null
}

export function nativeAuthHost(site: NativeAuthSite): string {
  return SITE_HOSTS[site][0]!
}

export function cookieDomainMatchesHost(domain: string, host: string): boolean {
  const normalizedDomain = domain.trim().toLowerCase().replace(/^\./, '')
  const normalizedHost = host.trim().toLowerCase()
  return Boolean(normalizedDomain && normalizedHost && (normalizedHost === normalizedDomain || normalizedHost.endsWith(`.${normalizedDomain}`)))
}

export function sanitizeNativeCookie(value: unknown): NativeCookie | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as Record<string, unknown>
  const stripUnsafe = (input: string) => input.replace(/[\t\r\n\u0000-\u001f\u007f]/g, '')
  const name = typeof raw.name === 'string' ? stripUnsafe(raw.name) : ''
  const cookieValue = typeof raw.value === 'string' ? stripUnsafe(raw.value) : ''
  const domain = typeof raw.domain === 'string' ? stripUnsafe(raw.domain).trim() : ''
  const rawPath = typeof raw.path === 'string' ? stripUnsafe(raw.path) : '/'
  const path = rawPath.startsWith('/') ? rawPath : '/'
  if (!name || !domain || !cookieValue) return null
  const expirationDate = Number(raw.expirationDate)
  return {
    name,
    value: cookieValue,
    domain,
    path,
    secure: raw.secure === true,
    ...(Number.isFinite(expirationDate) && expirationDate > 0 ? { expirationDate } : {})
  }
}

export function nativeAuthSites(): NativeAuthSite[] {
  return Object.keys(SITE_HOSTS) as NativeAuthSite[]
}
