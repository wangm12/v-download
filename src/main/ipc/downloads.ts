import type { DownloadSelectionRequest, StartDownloadOptions } from '@v-download/shared'
import { BrowserWindow, ipcMain } from 'electron'
import * as downloadManager from '../downloadManager'
import * as ytdlp from '../ytdlp'
import * as infoResolutionManager from '../infoResolutionManager'
import { listDouyinProfilePosts } from '../douyinProfile'
import { cancelDouyinBulkJob, getDouyinBulkJobStatus, startDouyinBulkJob } from '../douyinBulkJobs'
import * as settings from '../settings'
import { fetchRemoteThumbnailDataUrl } from '../thumbnailFetch'
import { listPlaylistEntries } from '../playlistList'
import { resolveMediaCandidates, mediaTypeForCandidate } from '../mediaResolver'
import { LOCAL_SERVER_PORT, getLocalServerPort } from '../localServer'
import { sanitizeHttpHeaderRecord, sanitizeHttpReferer } from '../securityValidation'
import { beginDouyinProfileExtensionRequest } from '../douyinProfileExtension'
import { openUrlInConfiguredBrowser } from '../openUrlInBrowser'
import { getTranscodePreset, type TranscodePresetId } from '../transcodeModel'
import { localizeQueueNotice } from '../mediaIdentity'
import { getUiLanguage } from '../uiLanguage'
import { parseInterruptedDownloadIds } from '../sessionRecover'
import { beginMediaCapture, cancelMediaCapture } from '../mediaCapture'
import { inspectCapturedMedia } from '../mediaInspection'
import { mediaSourceReferer } from '@v-download/shared'
import type { MediaSourceContext } from '@v-download/shared'

const profileListAbortControllers = new Map<string, AbortController>()
const playlistControllers = new Map<number, { requestId: string; controller: AbortController }>()
const mediaInspectionControllers = new Map<string, AbortController>()
const entryThumbInFlight = new Map<string, Promise<string | null>>()
const entryThumbQueue: Array<() => void> = []
let activeEntryThumbFetches = 0
const MAX_CONCURRENT_ENTRY_THUMBS = 3

function runEntryThumbnailWithLimit(pageUrl: string): Promise<string | null> {
  const existing = entryThumbInFlight.get(pageUrl)
  if (existing) return existing
  const promise = new Promise<string | null>((resolve) => {
    const start = () => {
      activeEntryThumbFetches += 1
      const cookiesPath = settings.getCookiesPath()
      const ytdlpPath = settings.get('ytdlpPath')
      ytdlp.fetchThumbnailForPageUrl(pageUrl, cookiesPath || undefined, ytdlpPath)
        .then((res) => resolve(res || null))
        .catch(() => resolve(null))
        .finally(() => {
          activeEntryThumbFetches -= 1
          if (entryThumbInFlight.get(pageUrl) === promise) entryThumbInFlight.delete(pageUrl)
          const next = entryThumbQueue.shift()
          if (next) next()
        })
    }
    if (activeEntryThumbFetches < MAX_CONCURRENT_ENTRY_THUMBS) {
      start()
    } else if (entryThumbQueue.length < 64) {
      entryThumbQueue.push(start)
    } else {
      resolve(null)
    }
  })
  entryThumbInFlight.set(pageUrl, promise)
  return promise
}

function isHttpUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > 8192) return false
  try {
    const parsed = new URL(value.trim())
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

function isDouyinUrl(value: unknown): value is string {
  if (!isHttpUrl(value)) return false
  try {
    const host = new URL(value).hostname.toLowerCase()
    return host === 'douyin.com' || host.endsWith('.douyin.com') || host === 'iesdouyin.com' || host.endsWith('.iesdouyin.com')
  } catch {
    return false
  }
}

export function registerDownloadHandlers(): void {
  ipcMain.handle('begin-media-capture', async (_event, id: string, pageUrl?: string) => {
    try {
      const command = beginMediaCapture(id, pageUrl)
      const opened = await openUrlInConfiguredBrowser(`http://127.0.0.1:${getLocalServerPort()}/media-capture-landing?requestId=${command.requestId}`, { browser: 'chrome' })
      if (!opened.ok) { cancelMediaCapture(id); return { error: opened.error || 'Could not open Chrome' } }
      return { data: command }
    } catch (error) { return { error: error instanceof Error ? error.message : 'Could not start browser capture' } }
  })
  ipcMain.handle('cancel-media-capture', (_event, id: string) => { cancelMediaCapture(id); return { ok: true } })
  ipcMain.handle('cancel-media-inspection', (event, id: string) => { mediaInspectionControllers.get(`${event.sender.id}:${id}`)?.abort(); return { ok: true } })
  ipcMain.handle('inspect-download-media', async (event, id: string) => {
    const key = `${event.sender.id}:${id}`
    mediaInspectionControllers.get(key)?.abort()
    const ac = new AbortController()
    mediaInspectionControllers.set(key, ac)
    const abort = () => ac.abort()
    event.sender.once('destroyed', abort)
    try {
      const task = downloadManager.getById(id)
      if (!task) throw new Error('Download not found')
      const m = task.metadata
      const candidate = m.candidate as { url?: string } | undefined
      const context = m.sourceContext as MediaSourceContext | undefined
      const data = await inspectCapturedMedia({ url: candidate?.url || task.url,
        type: typeof m.mediaType === 'string' ? m.mediaType : undefined, sourceContext: context,
        proxyUrl: typeof m.proxyUrl === 'string' ? m.proxyUrl : undefined,
        referer: context ? mediaSourceReferer(context) : typeof m.referer === 'string' ? m.referer : undefined,
        headers: m.customHeaders as Record<string, string> | undefined }, ac.signal)
      return { data }
    } catch (error) { return { error: error instanceof Error ? error.message : 'Media inspection failed' } }
    finally { if (mediaInspectionControllers.get(key) === ac) mediaInspectionControllers.delete(key); event.sender.removeListener('destroyed', abort) }
  })
  ipcMain.handle('start-info-resolve', async (event, options: DownloadSelectionRequest & {
    url: string
    title?: string
    format?: string
    quality?: string
    metadata?: Record<string, unknown>
    referer?: string
    customHeaders?: Record<string, string>
    forceNew?: boolean
  }) => {
    try {
      if (!options || typeof options.url !== 'string' || !ytdlp.isValidDownloadUrl(options.url)) {
        return { error: 'Invalid URL' }
      }
      const cleanReferer = options.referer !== undefined ? sanitizeHttpReferer(options.referer) : undefined
      if (options.referer !== undefined && options.referer.trim() && !cleanReferer) {
        return { error: 'Invalid referer' }
      }
      const cleanHeaders = options.customHeaders !== undefined ? sanitizeHttpHeaderRecord(options.customHeaders) : undefined
      if (options.customHeaders !== undefined && Object.keys(options.customHeaders).length > 0 && !cleanHeaders) {
        return { error: 'Invalid custom headers' }
      }
      const admitted = downloadManager.createInfoResolveTask({
        ...options,
        referer: cleanReferer,
        customHeaders: cleanHeaders
      })
      let task = admitted.task
      if (admitted.outcome === 'created') {
        infoResolutionManager.enqueueInfoResolve(task.id, BrowserWindow.fromWebContents(event.sender)?.id)
      } else if (
        admitted.outcome === 'focused'
        && task.status === 'ready'
        && !infoResolutionManager.readyInfoResolveResult(task.id)
      ) {
        const resolving = downloadManager.markInfoResolveResolving(task.id)
        if (resolving) {
          task = resolving
          infoResolutionManager.enqueueInfoResolve(task.id, BrowserWindow.fromWebContents(event.sender)?.id)
          return {
            data: task,
            outcome: admitted.outcome,
            notice: localizeQueueNotice({ tone: 'neutral', message: 'admit.alreadyResolving', actions: [] }, getUiLanguage())
          }
        }
      }
      return { data: task, outcome: admitted.outcome, notice: admitted.notice }
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) }
    }
  })

  ipcMain.handle('get-info-resolve-results', async (event) => ({ data: infoResolutionManager.getPendingInfoResolveResults(BrowserWindow.fromWebContents(event.sender)?.id) }))

  ipcMain.handle('download-again', async (event, id: string) => {
    try {
      if (typeof id !== 'string' || !id.trim()) return { error: 'Invalid download id' }
      const result = downloadManager.downloadAgainFromId(id.trim())
      if ('error' in result) return { error: result.error }
      if (result.outcome === 'created' && downloadManager.isInfoResolveTask(result.task.id)) {
        infoResolutionManager.enqueueInfoResolve(result.task.id, BrowserWindow.fromWebContents(event.sender)?.id)
      }
      return { data: result.task, outcome: result.outcome, notice: result.notice }
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) }
    }
  })

  ipcMain.handle('ensure-info-resolve-ready', async (event, id: string) => {
    if (typeof id !== 'string' || !id.trim()) return { ok: false, error: 'Invalid resolver task' }
    const cached = infoResolutionManager.readyInfoResolveResult(id.trim())
    if (cached) return { ok: true, data: cached }
    const ok = infoResolutionManager.ensureInfoResolveReady(id.trim(), BrowserWindow.fromWebContents(event.sender)?.id)
    return ok ? { ok: true } : { ok: false, error: 'Resolver task is no longer available' }
  })

  ipcMain.handle('promote-info-resolve', async (_event, payload: DownloadSelectionRequest & {
    id: string
    url?: string
    title?: string
    format: string
    quality?: string
    thumbnail?: string
    duration?: number
    metadata?: Record<string, unknown>
    mediaType?: string
    referer?: string
    customHeaders?: Record<string, string>
    outputDir?: string
    proxyUrl?: string
  }) => {
    try {
      if (!payload || typeof payload.id !== 'string' || typeof payload.format !== 'string') {
        return { error: 'Invalid resolver task' }
      }
      if (payload.url !== undefined && !ytdlp.isValidDownloadUrl(payload.url)) {
        return { error: 'Invalid URL' }
      }
      const cleanReferer = payload.referer !== undefined ? sanitizeHttpReferer(payload.referer) : undefined
      if (payload.referer !== undefined && payload.referer.trim() && !cleanReferer) {
        return { error: 'Invalid referer' }
      }
      const cleanHeaders = payload.customHeaders !== undefined ? sanitizeHttpHeaderRecord(payload.customHeaders) : undefined
      if (payload.customHeaders !== undefined && Object.keys(payload.customHeaders).length > 0 && !cleanHeaders) {
        return { error: 'Invalid custom headers' }
      }
      const task = infoResolutionManager.promoteInfoResolve(payload.id, {
        ...payload,
        referer: cleanReferer,
        customHeaders: cleanHeaders
      })
      return task ? { data: task } : { error: 'Resolver task is no longer available' }
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) }
    }
  })

  ipcMain.handle('mark-info-resolve-ready', async (_event, payload: DownloadSelectionRequest & {
    id: string
    title?: string
    thumbnail?: string | null
    duration?: number | null
  }) => {
    const ok = Boolean(payload && typeof payload.id === 'string' && infoResolutionManager.markInfoResolveReadyFromRenderer(payload.id, payload))
    return ok ? { ok: true } : { ok: false, error: 'Resolver task is no longer available' }
  })

  ipcMain.handle('get-entry-thumbnail', async (_event, pageUrl: string) => {
    try {
      if (!isHttpUrl(pageUrl) || !ytdlp.isValidDownloadUrl(pageUrl)) {
        return { error: 'Invalid URL' }
      }
      const data = await runEntryThumbnailWithLimit(pageUrl.trim())
      if (!data) return { error: 'No thumbnail' }
      return { data }
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) }
    }
  })

  ipcMain.handle('cancel-playlist-entries', (event, requestId: string) => {
    const request = playlistControllers.get(event.sender.id)
    if (request?.requestId === requestId) request.controller.abort()
  })
  ipcMain.handle('list-playlist-entries', async (event, url: string, requestId: string) => {
    if (typeof url !== 'string' || !ytdlp.isValidDownloadUrl(url) || typeof requestId !== 'string' || !requestId) {
      return { error: 'Invalid playlist request' }
    }
    const sender = event.sender
    const senderId = sender.id
    playlistControllers.get(senderId)?.controller.abort()
    const controller = new AbortController()
    const abort = () => controller.abort()
    playlistControllers.set(senderId, { requestId, controller })
    sender.once('destroyed', abort)
    try {
      const data = await listPlaylistEntries(url, settings.getCookiesPath() || undefined, settings.get('ytdlpPath'), {
        signal: controller.signal, deferThumbnails: true
      })
      return { data }
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) }
    } finally {
      sender.removeListener('destroyed', abort)
      if (playlistControllers.get(senderId)?.controller === controller) playlistControllers.delete(senderId)
    }
  })

  ipcMain.handle(
    'fetch-thumbnail-data-url',
    async (_event, url: string, referer?: string) => {
      try {
        if (!isHttpUrl(url)) return { error: 'Invalid thumbnail URL' }
        const normalizedReferer = typeof referer === 'string' && referer.trim() ? referer.trim() : undefined
        if (normalizedReferer !== undefined && !isHttpUrl(normalizedReferer)) {
          return { error: 'Invalid thumbnail referer' }
        }
        const data = await fetchRemoteThumbnailDataUrl(url, normalizedReferer)
        if (!data) return { error: 'Thumbnail fetch failed' }
        return { data }
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) }
      }
    }
  )

  ipcMain.handle('repair-task-thumbnail', async (_event, taskId: unknown) => {
    try {
      if (typeof taskId !== 'string' || !taskId.trim()) return { error: 'Invalid task ID' }
      const data = await downloadManager.repairTaskThumbnail(taskId.trim())
      if (!data) return { error: 'Thumbnail unavailable' }
      return { data }
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) }
    }
  })

  ipcMain.handle('start-download', async (_event, options: DownloadSelectionRequest & {
    url: string
    title: string
    format: string
    quality?: string
    outputDir?: string
    thumbnail?: string
    duration?: number
    metadata?: Record<string, unknown>
    playlistId?: string
    playlistIndex?: number
    isPlaylist?: boolean
    playlistTitle?: string
    mediaType?: string
    referer?: string
    customHeaders?: Record<string, string>
    proxyUrl?: string
    candidates?: Array<Record<string, unknown>>
    forceNew?: boolean
  }) => {
    try {
      if (!options || typeof options.url !== 'string' || !ytdlp.isValidDownloadUrl(options.url)) {
        return { error: 'Invalid URL' }
      }
      const cleanReferer = options.referer !== undefined ? sanitizeHttpReferer(options.referer) : undefined
      if (options.referer !== undefined && options.referer.trim() && !cleanReferer) {
        return { error: 'Invalid referer' }
      }
      const cleanHeaders = options.customHeaders !== undefined ? sanitizeHttpHeaderRecord(options.customHeaders) : undefined
      if (options.customHeaders !== undefined && Object.keys(options.customHeaders).length > 0 && !cleanHeaders) {
        return { error: 'Invalid custom headers' }
      }
      const candidates = resolveMediaCandidates((options.candidates || []).filter((c) => typeof c?.url === 'string') as Array<{ url: string } & Record<string, unknown>>)
      const selected = candidates[0]
      const admitted = downloadManager.addTaskAdmitted({
        ...options,
        referer: cleanReferer,
        customHeaders: cleanHeaders,
        mediaType: options.mediaType || (selected ? mediaTypeForCandidate(selected) : undefined),
        metadata: {
          ...(options.metadata || {}),
          ...(selected ? { candidate: { url: selected.url, formatId: selected.formatId, container: selected.container, protocol: selected.protocol, mimeType: selected.mimeType } } : {})
        }
      })
      return { data: admitted.task, outcome: admitted.outcome, notice: admitted.notice }
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) }
    }
  })

  ipcMain.handle(
    'douyin-profile-list-posts',
    async (
      _event,
      payload: {
        profileUrl: string
        cursor?: string | null
        limit?: number
        firstPageMode?: 'merged' | 'api_quick' | 'html_only'
        existingAwemeIds?: string[]
        abortKey?: string
        browserRecovery?: boolean
      }
    ) => {
      const abortKey = payload?.abortKey?.trim()
      let ac: AbortController | undefined
      if (abortKey) {
        profileListAbortControllers.get(abortKey)?.abort()
        ac = new AbortController()
        profileListAbortControllers.set(abortKey, ac)
      }
      try {
        const cookiesPath = settings.getCookiesPath()

        if (payload?.browserRecovery === true) {
          const extensionRequest = beginDouyinProfileExtensionRequest({
            profileUrl: String(payload?.profileUrl ?? '').trim(),
            existingAwemeIds: payload?.existingAwemeIds,
          })
          const bridgeUrl = `http://127.0.0.1:${getLocalServerPort()}/douyin-profile-import-landing?requestId=${encodeURIComponent(extensionRequest.requestId)}`

          const opened = await openUrlInConfiguredBrowser(bridgeUrl)
          if (!opened.ok) {
            extensionRequest.cancel()
            return {
              data: {
                ok: false,
                code: 'BROWSER_REQUIRED',
                message: `Could not open the configured browser: ${opened.error ?? 'unknown error'}`,
              },
            }
          }

          const onAbort = () => extensionRequest.cancel()
          if (ac) {
            if (ac.signal.aborted) extensionRequest.cancel()
            else ac.signal.addEventListener('abort', onAbort, { once: true })
          }
          try {
            return { data: await extensionRequest.promise }
          } finally {
            ac?.signal.removeEventListener('abort', onAbort)
          }
        }

        const result = await listDouyinProfilePosts({
          profileUrl: String(payload?.profileUrl ?? '').trim(),
          cursor: payload?.cursor ?? null,
          limit: payload?.limit,
          cookiesFilePath: cookiesPath || undefined,
          firstPageMode: payload?.firstPageMode,
          existingAwemeIds: payload?.existingAwemeIds,
          browserRecovery: false,
          signal: ac?.signal,
        })
        return { data: result }
      } catch (err) {
        return {
          data: {
            ok: false,
            code: 'TIMEOUT',
            message: err instanceof Error ? err.message : String(err),
          },
        }
      } finally {
        if (abortKey && ac && profileListAbortControllers.get(abortKey) === ac) {
          profileListAbortControllers.delete(abortKey)
        }
      }
    }
  )

  ipcMain.handle('douyin-profile-list-posts-abort', (_event, abortKey: string) => {
    const key = String(abortKey ?? '').trim()
    if (!key) return { ok: false }
    profileListAbortControllers.get(key)?.abort()
    profileListAbortControllers.delete(key)
    return { ok: true }
  })

  ipcMain.handle(
    'start-downloads-bulk',
    async (
      _event,
      tasks: Array<StartDownloadOptions & {
        url: string
        title: string
        format?: string
        quality?: string
        thumbnail?: string
        duration?: number
        metadata?: Record<string, unknown>
        playlistId?: string
        playlistIndex?: number
        playlistTitle?: string
      }>
    ) => {
      try {
        if (!Array.isArray(tasks) || tasks.length === 0) {
          return { error: 'No tasks' }
        }
        const defaultQ = settings.get('defaultVideoQuality')
        const normalized = tasks
          .map((t) => {
            const url = String(t?.url ?? '').trim()
            if (!url || !ytdlp.isValidDownloadUrl(url)) return null
            const cleanReferer = t.referer !== undefined ? sanitizeHttpReferer(t.referer) : undefined
            if (t.referer !== undefined && t.referer.trim() && !cleanReferer) return null
            const cleanHeaders = t.customHeaders !== undefined ? sanitizeHttpHeaderRecord(t.customHeaders) : undefined
            if (t.customHeaders !== undefined && Object.keys(t.customHeaders).length > 0 && !cleanHeaders) return null
            return {
              url,
              title: (t.title && t.title.trim()) || 'Download',
              format: t.format ?? 'mp4',
              quality: t.quality ?? defaultQ,
              selection: t.selection, entryIndex: t.entryIndex, planId: t.planId, planRevision: t.planRevision,
              includeNote: t.includeNote, outputDir: t.outputDir, filenameTemplate: t.filenameTemplate,
              referer: cleanReferer,
              customHeaders: cleanHeaders,
              thumbnail: t.thumbnail,
              duration: t.duration,
              playlistId: t.playlistId,
              playlistIndex: t.playlistIndex,
              playlistTitle: t.playlistTitle,
              metadata: {
                ...t.metadata,
                channel: String(t.metadata?.channel ?? ''),
                ...(t.playlistTitle ? { playlistTitle: t.playlistTitle } : {}),
              },
            }
          })
          .filter(Boolean) as Parameters<typeof downloadManager.addTasksBulk>[0]

        if (normalized.length === 0) {
          return { error: 'No tasks' }
        }

        const { count, ids, skipped, notice } = downloadManager.addTasksBulk(normalized)
        return { data: { count, ids, skipped, notice } }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        return { error: msg }
      }
    }
  )

  ipcMain.handle('cancel-download', async (_event, id: string) => {
    const cancelled = downloadManager.cancelTask(id)
    return { cancelled }
  })

  ipcMain.handle('pause-download', async (_event, id: string) => {
    const paused = downloadManager.pauseTask(id)
    return { paused }
  })

  ipcMain.handle('retry-download', async (_event, id: string) => {
    const retried = downloadManager.retryTask(id)
    return { retried }
  })

  ipcMain.handle('finish-live-recording', (_event, id: string) => ({ ok: downloadManager.finishLiveRecording(id) }))
  ipcMain.handle('get-transcode-progress', (_event, id: string) => ({ data: downloadManager.getTranscodeProgress(id) ?? null }))

  ipcMain.handle('transcode-download', async (_event, payload: { id: string; preset: string }) => {
    try {
      const id = String(payload?.id ?? '').trim()
      if (!id || id.length > 128) return { error: 'Invalid download id' }
      const preset = String(payload?.preset ?? '').trim() as TranscodePresetId
      getTranscodePreset(preset)
      const task = await downloadManager.transcodeTask(id, preset)
      return { data: task }
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) }
    }
  })

  ipcMain.handle('delete-task', async (_event, id: string) => {
    await downloadManager.deleteTask(id)
    return { ok: true }
  })

  ipcMain.handle('delete-task-with-files', async (_event, id: string) => {
    await downloadManager.deleteTaskWithFiles(id)
    return { ok: true }
  })

  ipcMain.handle('delete-tasks-with-files', async (_event, ids: unknown) => {
    if (!Array.isArray(ids)) return { ok: false, removed: 0 }
    const cleanIds = ids.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
    const result = await downloadManager.deleteTasksWithFiles(cleanIds)
    return { ok: true, ...result }
  })

  ipcMain.handle('delete-tasks', async (_event, ids: unknown) => {
    if (!Array.isArray(ids)) return { ok: false, removed: 0 }
    const cleanIds = ids.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
    const result = await downloadManager.deleteTasks(cleanIds)
    return { ok: true, ...result }
  })

  ipcMain.handle('get-finished-resolutions', (_event, ids: unknown) => {
    if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string')) throw new Error('Invalid resolver IDs')
    return { data: downloadManager.getFinishedResolutions(ids) }
  })

  ipcMain.handle('get-downloads', async (_event, activeOnly?: boolean) => {
    const tasks = activeOnly === true ? downloadManager.getByStatus('downloading', 'queued', 'resolving').reverse() : downloadManager.getAll()
    return { data: tasks }
  })

  ipcMain.handle('resume-all', async () => {
    downloadManager.resumeAll()
    return { ok: true }
  })

  ipcMain.handle('resume-session-interrupted', async (_event, value: unknown) => {
    const ids = parseInterruptedDownloadIds(value)
    if (!ids) return { ok: false, error: 'Invalid interrupted download ids' }
    return { ok: true, resumedIds: downloadManager.resumeInterrupted(ids) }
  })

  ipcMain.handle('pause-all', async () => {
    downloadManager.pauseAll()
    return { ok: true }
  })

  ipcMain.handle('clear-downloads', async (_event, mode: string) => {
    if (mode === 'all') {
      downloadManager.clearAll()
    } else {
      await downloadManager.clearCompleted()
    }
    return { ok: true }
  })

  ipcMain.handle('start-douyin-bulk', async (_event, url: string) => {
    try {
      if (!isDouyinUrl(url)) return { error: 'Invalid Douyin URL' }
      return { data: startDouyinBulkJob(url) }
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) }
    }
  })

  ipcMain.handle('get-douyin-bulk-status', async (_event, id: string) => {
    try {
      const job = getDouyinBulkJobStatus(id)
      if (!job) {
        return { error: 'Bulk job not found' }
      }
      return { data: job }
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) }
    }
  })

  ipcMain.handle('cancel-douyin-bulk', async (_event, id: string) => {
    try {
      return { ok: cancelDouyinBulkJob(id) }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  })

}
