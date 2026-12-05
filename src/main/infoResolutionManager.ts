import * as downloadManager from './downloadManager'
import { resolveVideoInfo, type VideoInfoResolveResult } from './videoInfoResolver'
import { InfoResolutionScheduler } from './infoResolutionScheduler'

export interface InfoResolveEvent {
  id: string
  url: string
  autoStart: boolean
  format: string
  quality: string
  requestedTitle?: string
  data?: unknown
  error?: string
}

type ActiveResolve = {
  controller: AbortController
}

const MAX_CONCURRENT_RESOLVERS = 2
const MAX_READY_RESULTS = 64
const READY_RESULT_TTL_MS = 30 * 60_000
/** A resolver must never leave a task (and a hidden browser) running forever. */
export const INFO_RESOLVE_TIMEOUT_MS = 90_000
let scheduler: InfoResolutionScheduler | null = null
const active = new Map<string, ActiveResolve>()
const resolveWindows = new Map<string, number>()
const readyResults = new Map<string, { event: InfoResolveEvent; storedAt: number; ownerId?: number }>()
const resolverRuns = new Set<Promise<void>>()
let stoppingResolvers = false
let stopResolversPromise: Promise<void> | null = null

function storeReadyResult(id: string, event: InfoResolveEvent, ownerId?: number): void {
  const now = Date.now()
  for (const [key, entry] of readyResults.entries()) {
    if (now - entry.storedAt > READY_RESULT_TTL_MS) readyResults.delete(key)
  }
  readyResults.delete(id)
  while (readyResults.size >= MAX_READY_RESULTS) {
    const oldest = readyResults.keys().next().value
    if (!oldest) break
    readyResults.delete(oldest)
  }
  readyResults.set(id, { event, storedAt: now, ownerId })
}

function getTask(id: string): downloadManager.DownloadTask | undefined {
  return downloadManager.getById(id)
}

function isResolverTask(task: downloadManager.DownloadTask | undefined): boolean {
  return Boolean(task?.metadata?.infoResolve === true)
}

function autoStartForTask(task: downloadManager.DownloadTask): boolean {
  return task.metadata.resolveAutoStart === true
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError'
}

function emitResult(task: downloadManager.DownloadTask, result: VideoInfoResolveResult): void {
  const event: InfoResolveEvent = {
    id: task.id,
    url: task.url,
    autoStart: autoStartForTask(task),
    format: task.format,
    quality: task.quality,
    ...(typeof task.metadata.resolveTitle === 'string' ? { requestedTitle: task.metadata.resolveTitle } : {}),
    ...(result.data !== undefined ? { data: result.data } : {}),
    ...(result.error ? { error: result.error } : {})
  }
  const ownerId = resolveWindows.get(task.id)
  resolveWindows.delete(task.id)
  if (result.data !== undefined) storeReadyResult(task.id, event, ownerId)
  downloadManager.infoResolveWindow(ownerId)?.webContents.send('info-resolve-result', event)
}

function failAndEmit(id: string, message: string): void {
  downloadManager.failInfoResolveTask(id, message)
  readyResults.delete(id)
  const failed = getTask(id)
  if (failed) emitResult(failed, { error: message })
}

async function resolveOne(id: string): Promise<void> {
  const task = getTask(id)
  if (!task || !isResolverTask(task) || task.status !== 'resolving') return

  const controller = new AbortController()
  active.set(id, { controller })
  let timedOut = false
  let timeout: ReturnType<typeof setTimeout> | undefined
  let resolution: Promise<VideoInfoResolveResult> | null = null
  try {
    resolution = resolveVideoInfo(task.url, controller.signal)
    // Prevent unhandled rejection when timeout wins the race before resolution settles.
    resolution.catch(() => undefined)
    const timeoutResult = new Promise<VideoInfoResolveResult>((_, reject) => {
      timeout = setTimeout(() => {
        timedOut = true
        controller.abort()
        reject(new Error(`Resolution timed out after ${Math.round(INFO_RESOLVE_TIMEOUT_MS / 1000)} seconds`))
      }, INFO_RESOLVE_TIMEOUT_MS)
      timeout.unref?.()
    })
    const result = await Promise.race([resolution, timeoutResult])
    const current = getTask(id)
    if (controller.signal.aborted || !isResolverTask(current) || current?.status !== 'resolving') return

    if (result.data !== undefined) {
      const data = result.data as Record<string, unknown>
      downloadManager.markInfoResolveReady(id, {
        title: typeof data.title === 'string' ? data.title : undefined,
        thumbnail: typeof data.thumbnail === 'string' ? data.thumbnail : undefined,
        duration: typeof data.duration === 'number' ? data.duration : undefined,
        channel: typeof data.channel === 'string' ? data.channel : undefined
      })
      const ready = getTask(id)
      if (ready) emitResult(ready, result)
    } else {
      failAndEmit(id, result.error || 'Failed to fetch video info')
    }
  } catch (error) {
    const current = getTask(id)
    if (timedOut) {
      if (isResolverTask(current) && current?.status === 'resolving') {
        const message = `Resolution timed out after ${Math.round(INFO_RESOLVE_TIMEOUT_MS / 1000)} seconds`
        console.warn(`[info-resolve] ${id.slice(0, 8)} timed out; marking task retryable`)
        failAndEmit(id, message)
      }
    } else if (!controller.signal.aborted && !isAbortError(error) && isResolverTask(current) && current?.status === 'resolving') {
      const message = error instanceof Error ? error.message : String(error)
      failAndEmit(id, message)
    }
  } finally {
    if (timeout) clearTimeout(timeout)
    if (resolution) {
      // Wait briefly for underlying cleanup (child process / browser window) before releasing resolverRuns.
      await Promise.race([
        resolution.catch(() => undefined),
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 3_000)
          t.unref?.()
        })
      ])
    }
    if (active.get(id)?.controller === controller) active.delete(id)
  }
}

export function initializeInfoResolutionManager(): void {
  if (scheduler || stoppingResolvers) return
  scheduler = new InfoResolutionScheduler((id) => {
    let trackedRun!: Promise<void>
    trackedRun = resolveOne(id).finally(() => resolverRuns.delete(trackedRun))
    resolverRuns.add(trackedRun)
    return trackedRun
  }, {
    maxConcurrent: MAX_CONCURRENT_RESOLVERS,
    onCancelActive: (id) => active.get(id)?.controller.abort()
  })
  downloadManager.setInfoResolveHooks({
    onCancel: cancelInfoResolve,
    onRetry: retryInfoResolve
  })
  resumePersistedInfoResolves()
}

export function enqueueInfoResolve(id: string, ownerId?: number): boolean {
  if (stoppingResolvers) return false
  if (!scheduler) initializeInfoResolutionManager()
  const task = getTask(id)
  if (!task || !isResolverTask(task) || task.status !== 'resolving') return false
  if (ownerId !== undefined) resolveWindows.set(id, ownerId)
  return scheduler!.enqueue(id)
}

export function cancelInfoResolve(id: string): boolean {
  if (!scheduler) initializeInfoResolutionManager()
  resolveWindows.delete(id)
  const cancelled = scheduler!.cancel(id)
  readyResults.delete(id)
  const persisted = downloadManager.cancelInfoResolveTask(id)
  return cancelled || persisted
}

export function retryInfoResolve(id: string): boolean {
  if (stoppingResolvers) return false
  if (!scheduler) initializeInfoResolutionManager()
  const task = getTask(id)
  if (!task || !isResolverTask(task)) return false
  readyResults.delete(id)
  if (task.status === 'error' || task.status === 'ready') {
    downloadManager.markInfoResolveResolving(id)
  }
  return scheduler!.retry(id) || scheduler!.enqueue(id)
}

export function resumePersistedInfoResolves(): void {
  if (!scheduler || stoppingResolvers) return
  for (const task of downloadManager.getByStatus('resolving', 'ready')) {
    if (!isResolverTask(task)) continue
    if (task.status === 'ready') downloadManager.markInfoResolveResolving(task.id)
    if (task.status === 'resolving' || task.status === 'ready') enqueueInfoResolve(task.id)
  }
}

export function getPendingInfoResolveResults(windowId: number | undefined): InfoResolveEvent[] {
  const now = Date.now()
  const out: InfoResolveEvent[] = []
  for (const [id, entry] of readyResults.entries()) {
    const task = getTask(id)
    if (!task || task.status !== 'ready' || !isResolverTask(task) || now - entry.storedAt > READY_RESULT_TTL_MS) {
      readyResults.delete(id)
      continue
    }
    if (downloadManager.infoResolveWindow(entry.ownerId)?.id === windowId) out.push(entry.event)
  }
  return out
}

export function readyInfoResolveResult(id: string): InfoResolveEvent | undefined {
  const entry = readyResults.get(id)
  if (!entry) return undefined
  if (Date.now() - entry.storedAt > READY_RESULT_TTL_MS) {
    readyResults.delete(id)
    return undefined
  }
  return entry.event
}

export function ensureInfoResolveReady(id: string, ownerId?: number): boolean {
  if (readyInfoResolveResult(id)) return true
  const task = getTask(id)
  if (!task || !isResolverTask(task)) return false
  if (task.status === 'ready' || task.status === 'error') {
    downloadManager.markInfoResolveResolving(id)
  }
  return enqueueInfoResolve(id, ownerId)
}

export function markInfoResolveReadyFromRenderer(
  id: string,
  patch: { title?: string; thumbnail?: string | null; duration?: number | null; channel?: string | null }
): boolean {
  return Boolean(downloadManager.markInfoResolveReady(id, patch))
}

export function promoteInfoResolve(id: string, options: downloadManager.PromoteInfoResolveOptions): downloadManager.DownloadTask | null {
  const task = downloadManager.promoteInfoResolveTask(id, options)
  if (task) readyResults.delete(id)
  return task
}

export function getInfoResolveStats(): { maxConcurrent: number; active: number; queued: number } {
  return {
    maxConcurrent: MAX_CONCURRENT_RESOLVERS,
    active: scheduler?.activeCount ?? 0,
    queued: scheduler?.queuedCount ?? 0
  }
}

/** Stop queued and active resolver work before database teardown. */
export function stopInfoResolutionManager(): Promise<void> {
  if (stopResolversPromise) return stopResolversPromise
  stoppingResolvers = true
  scheduler?.stop()
  for (const resolve of active.values()) resolve.controller.abort()
  resolveWindows.clear()
  readyResults.clear()
  stopResolversPromise = Promise.allSettled([...resolverRuns]).then(() => undefined)
  return stopResolversPromise
}
