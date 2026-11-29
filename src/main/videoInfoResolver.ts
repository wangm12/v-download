import * as settings from './settings'
import { parseDouyinProfileUrl } from '@v-download/shared'
import * as ytdlp from './ytdlp'
import { resolveDouyinShareUrl } from './douyinUrlResolution'
import {
  getDouyinInfo,
  getLastDouyinInfoError,
  isDouyinGallery,
  isDouyinPostUnavailableError,
} from './douyin'
import {
  formatXhsResolveError,
  getXiaohongshuInfo,
  getLastXhsInfoError,
  isXiaohongshuGallery,
  isXiaohongshuText,
  isXiaohongshuUrl,
} from './xiaohongshu'
import { protocolFor, resolveMediaCandidates } from './mediaResolver'

export interface VideoInfoResolveResult {
  data?: unknown
  error?: string
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException('Video info resolution aborted', 'AbortError')
}

function isDouyinUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase()
    return host === 'douyin.com' || host.endsWith('.douyin.com') || host === 'iesdouyin.com' || host.endsWith('.iesdouyin.com')
  } catch {
    return false
  }
}

/** Chromium fallback is useful, but an unavailable browser bridge must not hold a resolver worker for minutes. */
export const DOUYIN_INFO_RESOLVE_TIMEOUT_MS = 45_000

type TimeboxedSignal = {
  signal: AbortSignal
  timedOut: () => boolean
  dispose: () => void
}

function timeboxSignal(parent: AbortSignal | undefined, timeoutMs: number): TimeboxedSignal {
  const controller = new AbortController()
  let didTimeout = false
  const abortFromParent = () => controller.abort()
  if (parent?.aborted) controller.abort()
  else parent?.addEventListener('abort', abortFromParent, { once: true })
  const timer = setTimeout(() => {
    didTimeout = true
    controller.abort()
  }, timeoutMs)
  return {
    signal: controller.signal,
    timedOut: () => didTimeout,
    dispose: () => {
      clearTimeout(timer)
      parent?.removeEventListener('abort', abortFromParent)
    }
  }
}

function douyinTimeoutError(): string {
  const hint = getLastDouyinInfoError()
  return [
    `Douyin resolution exceeded the ${Math.round(DOUYIN_INFO_RESOLVE_TIMEOUT_MS / 1000)}-second fallback budget.`,
    hint,
    'Reload V-Download in chrome://extensions and retry if the Chrome bridge is unavailable.'
  ].filter(Boolean).join(' ')
}

function toDouyinData(
  url: string,
  douyin: NonNullable<Awaited<ReturnType<typeof getDouyinInfo>>>
): Record<string, unknown> {
  if (isDouyinGallery(douyin)) {
    return {
      id: douyin.id,
      title: douyin.title,
      thumbnail: ytdlp.normalizeThumbnailUrl(douyin.cover),
      duration: 0,
      channel: douyin.author,
      view_count: 0,
      formats: [],
      webpage_url: url,
      _type: 'douyin_gallery',
      image_urls: douyin.imageUrls,
      description: douyin.title,
    }
  }
  return {
    id: douyin.id,
    title: douyin.title,
    thumbnail: ytdlp.normalizeThumbnailUrl(douyin.cover),
    duration: douyin.duration,
    channel: douyin.author,
    view_count: 0,
    formats: [],
    webpage_url: url,
    _type: 'video',
    description: douyin.title,
  }
}

function toXhsData(
  url: string,
  xhs: NonNullable<Awaited<ReturnType<typeof getXiaohongshuInfo>>>
): Record<string, unknown> {
  if (xhs.kind === 'text') {
    return {
      id: xhs.id,
      title: xhs.title,
      thumbnail: '',
      duration: 0,
      channel: xhs.author,
      view_count: 0,
      formats: [],
      webpage_url: url,
      _type: 'text',
      description: xhs.description,
    }
  }
  return {
    id: xhs.id,
    title: xhs.title,
    thumbnail: ytdlp.normalizeThumbnailUrl(xhs.cover),
    duration: 0,
    channel: xhs.author,
    view_count: 0,
    formats: [],
    webpage_url: url,
    _type: 'xhs_gallery',
    image_urls: xhs.imageUrls,
    description: xhs.description,
  }
}

/**
 * Shared implementation for the legacy synchronous IPC call and background
 * resolver workers. Signed format URLs only live in this returned value; the
 * task database stores the original URL and safe task metadata instead.
 */
export async function resolveVideoInfo(url: string, signal?: AbortSignal): Promise<VideoInfoResolveResult> {
  let douyinTimebox: TimeboxedSignal | null = null
  try {
    if (typeof url !== 'string' || !ytdlp.isValidDownloadUrl(url)) {
      return { error: 'Invalid URL' }
    }
    throwIfAborted(signal)

    const cookiesPath = settings.getCookiesPath()
    const ytdlpPath = settings.get('ytdlpPath')
    const douyinUrl = isDouyinUrl(url)
    const xhsUrl = isXiaohongshuUrl(url)
    const resolveSignal = douyinUrl
      ? (douyinTimebox = timeboxSignal(signal, DOUYIN_INFO_RESOLVE_TIMEOUT_MS)).signal
      : signal

    if (ytdlp.isMediaUrl(url)) {
      const candidate = resolveMediaCandidates([{ url, type: protocolFor(url), pageUrl: url, source: 'extension' }])[0]
      return {
        data: {
          id: url,
          title: 'Direct media',
          thumbnail: '',
          duration: 0,
          channel: '',
          view_count: 0,
          formats: candidate ? [candidate] : [],
          candidates: candidate ? [candidate] : [],
          webpage_url: url,
          _type: 'video'
        }
      }
    }

    const infoProxyUrl = settings.get('proxyUrl') || undefined
    let douyinHint: Awaited<ReturnType<typeof getDouyinInfo>> = null
    let douyinAttempted = false
    let douyinPageUrl = url
    if (douyinUrl) {
      try {
        douyinPageUrl = await resolveDouyinShareUrl(url, { signal: resolveSignal, proxyUrl: infoProxyUrl })
      } catch (error) {
        throwIfAborted(resolveSignal)
        console.warn('[douyin] Short-link inspection failed; trying existing media sources:', error instanceof Error ? error.message : error)
      }
      throwIfAborted(resolveSignal)
      const profile = parseDouyinProfileUrl(douyinPageUrl)
      if (profile) {
        return { data: { _type: 'douyin_profile', id: profile.secUid, title: 'Douyin profile', webpage_url: profile.url } }
      }
      douyinAttempted = true
      douyinHint = await getDouyinInfo(douyinPageUrl, cookiesPath || undefined, {
        signal: resolveSignal,
        proxyUrl: infoProxyUrl,
      })
      throwIfAborted(resolveSignal)
      const douyinError = getLastDouyinInfoError()
      if (isDouyinPostUnavailableError(douyinError)) return { error: douyinError }
      // Gallery must bypass yt-dlp format-info path; UI should treat it as image set.
      if (isDouyinGallery(douyinHint)) return { data: toDouyinData(url, douyinHint) }
    }

    let xhsHint: Awaited<ReturnType<typeof getXiaohongshuInfo>> = null
    let xhsAttempted = false
    if (xhsUrl) {
      xhsAttempted = true
      xhsHint = await getXiaohongshuInfo(url, cookiesPath || undefined, {
        signal: resolveSignal,
        proxyUrl: infoProxyUrl,
      })
      throwIfAborted(resolveSignal)
      if (xhsHint && (isXiaohongshuGallery(xhsHint) || isXiaohongshuText(xhsHint))) {
        return { data: toXhsData(url, xhsHint) }
      }
    }

    try {
      const info = await ytdlp.getVideoInfo(
        url,
        cookiesPath || undefined,
        ytdlpPath,
        resolveSignal,
        settings.get('proxyUrl') || undefined
      )
      throwIfAborted(resolveSignal)
      return { data: info }
    } catch (err) {
      if (douyinTimebox?.timedOut()) return { error: douyinTimeoutError() }
      throwIfAborted(signal)
      const msg = err instanceof Error ? err.message : String(err)
      if (err instanceof ytdlp.YtdlpInfoError && ytdlp.isYtdlpNoFormatsError(msg)) {
        const text = ytdlp.textInfoFromYtdlpDump(err.stdout)
        if (text) return { data: text }
      }
      if (douyinUrl) {
        const douyin = douyinHint ?? (douyinAttempted ? null : await getDouyinInfo(douyinPageUrl, cookiesPath || undefined, {
          signal: resolveSignal,
          proxyUrl: infoProxyUrl,
        }))
        if (douyin) return { data: toDouyinData(url, douyin) }
        const hint = getLastDouyinInfoError()
        if (hint) return { error: `${msg} | ${hint}` }
      }
      if (xhsUrl) {
        const xhs = xhsHint ?? (xhsAttempted ? null : await getXiaohongshuInfo(url, cookiesPath || undefined, {
          signal: resolveSignal,
          proxyUrl: infoProxyUrl,
        }))
        if (xhs && (isXiaohongshuGallery(xhs) || isXiaohongshuText(xhs))) return { data: toXhsData(url, xhs) }
        return { error: formatXhsResolveError(msg, getLastXhsInfoError()) }
      }
      return { error: msg }
    }
  } catch (err) {
    if (douyinTimebox?.timedOut()) return { error: douyinTimeoutError() }
    if (err instanceof DOMException && err.name === 'AbortError') throw err
    return { error: err instanceof Error ? err.message : String(err) }
  } finally {
    douyinTimebox?.dispose()
  }
}
