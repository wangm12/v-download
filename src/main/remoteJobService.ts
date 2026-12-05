import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { basename, dirname } from 'node:path'
import { randomBytes } from 'node:crypto'
import * as downloadManager from './downloadManager'
import * as settings from './settings'
import * as db from './database'
import { listPlaylistEntries } from './playlistList'
import { assertSafeRemoteUrl } from './securityValidation'
import {
  JOB_ID_PATTERN,
  MAX_ATTEMPTS,
  assignUniqueJobArtifactNames,
  classifyFailureMessage,
  classifyInputUrl,
  collectionTooLarge,
  listOwnedJobArtifactFiles,
  parseStoredError,
  shouldRetryError,
  type Artifact,
  type JobError,
  type JobRecord,
} from './apiJobsModel'
import {
  canContinueRemoteJob,
  collectOwnedPaths,
  deriveJobRecord,
  emptyPlaylistError,
  missingTaskStatus,
  remoteJobOutputDir,
  remoteJobStorageRoots,
  siblingTaskIds,
  type StoredRemoteJob,
} from './remoteJobModel'
import type { RemoteJobBackend } from './remoteApiHandler'
import { resolveVideoInfo } from './videoInfoResolver'
import { isResolvePlaylist, taskOptionsFromResolveData } from './remoteResolveTask'
import { worklog, worklogError } from './worklog'

export const MAX_COLLECTION_ITEMS = 50
export type { StoredRemoteJob }

let storePath = ''
let cache: Record<string, StoredRemoteJob> | null = null
let taskJobIndex: Map<string, string> | null = null
let storeSaveTimer: ReturnType<typeof setTimeout> | null = null
let listenerAttached = false
let stoppingRemoteJobs = false
const STORE_PROGRESS_SAVE_DELAY_MS = 1200
const MAX_CONCURRENT_REMOTE_ENQUEUES = 2
const activeEnqueueControllers = new Map<string, AbortController>()
const activeEnqueueRuns = new Set<Promise<void>>()
const enqueueQueue: string[] = []
let activeEnqueues = 0

function isTerminalStoredJob(job: StoredRemoteJob): boolean {
  if (job.cancelled || job.error) return true
  if (job.fanout && job.fanout !== 'admitted') return false
  if (job.downloadTaskIds.length === 0) return false
  const statuses = job.downloadTaskIds.map((id) => job.lastTaskStatus[id])
  return statuses.every((s) => s === 'complete' || s === 'error' || s === 'cancelled')
}

export function configureRemoteJobStore(path: string): void {
  if (storeSaveTimer || (cache && storePath && path !== storePath)) flushRemoteJobStore()
  storePath = path
  cache = null
  taskJobIndex = null
}

function getStorePath(): string {
  if (!storePath) throw new Error('Remote job store path is not configured')
  return storePath
}

function loadStore(): Record<string, StoredRemoteJob> {
  if (cache) return cache
  try {
    const parsed = JSON.parse(readFileSync(getStorePath(), 'utf-8')) as Record<string, StoredRemoteJob>
    cache = parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    cache = {}
  }
  return cache
}

function getTaskJobIndex(): Map<string, string> {
  if (taskJobIndex) return taskJobIndex
  taskJobIndex = new Map()
  for (const job of Object.values(loadStore())) {
    for (const taskId of job.downloadTaskIds) taskJobIndex.set(taskId, job.id)
  }
  return taskJobIndex
}

function saveStoreSync(): void {
  const path = getStorePath()
  mkdirSync(dirname(path), { recursive: true })
  const temp = `${path}.tmp`
  writeFileSync(temp, JSON.stringify(cache ?? {}, null, 2), { encoding: 'utf-8', mode: 0o600 })
  chmodSync(temp, 0o600)
  renameSync(temp, path)
  chmodSync(path, 0o600)
}

function scheduleStoreSave(): void {
  if (storeSaveTimer) return
  const scheduledPath = storePath
  const scheduledCache = cache
  storeSaveTimer = setTimeout(() => {
    storeSaveTimer = null
    if (storePath !== scheduledPath || cache !== scheduledCache) return
    try { saveStoreSync() } catch (error) { worklogError('remote_job_store_save_failed', error) }
  }, STORE_PROGRESS_SAVE_DELAY_MS)
  storeSaveTimer.unref?.()
}

/** Flush coalesced progress updates before app shutdown or switching the store path. */
export function flushRemoteJobStore(): void {
  if (storeSaveTimer) clearTimeout(storeSaveTimer)
  storeSaveTimer = null
  if (cache && storePath) saveStoreSync()
}

function putJob(job: StoredRemoteJob, persistence: 'immediate' | 'deferred' = 'immediate'): void {
  loadStore()[job.id] = job
  if (taskJobIndex) {
    for (const taskId of job.downloadTaskIds) taskJobIndex.set(taskId, job.id)
  }
  if (persistence === 'immediate') {
    flushRemoteJobStore()
  } else {
    scheduleStoreSave()
  }
}

function nowIso(): string {
  return new Date().toISOString()
}

function newJobId(): string {
  let id = randomBytes(8).toString('hex')
  while (!JOB_ID_PATTERN.test(id) || loadStore()[id]) {
    id = randomBytes(8).toString('hex')
  }
  return id
}

function readJob(id: string): StoredRemoteJob | null {
  return loadStore()[id] ?? null
}

function ensureOutputDir(job: StoredRemoteJob): void {
  const outputDir = job.outputDir || remoteJobOutputDir(settings.get('downloadDir'), job.id)
  if (!job.outputDir) job.outputDir = outputDir
  mkdirSync(outputDir, { recursive: true })
}

function remoteTaskMeta(
  job: StoredRemoteJob,
  extra?: Record<string, unknown>,
  options?: { includeNote?: boolean },
): Record<string, unknown> {
  return {
    ...(extra ?? {}),
    ...(options?.includeNote !== false && job.includeNote === true ? { includeNote: true } : {}),
  }
}

function ownedPathsForJob(job: StoredRemoteJob): string[] {
  const records = db.getDownloadsByIds(job.downloadTaskIds)
  const outputDir = job.outputDir || remoteJobOutputDir(settings.get('downloadDir'), job.id)
  const roots = remoteJobStorageRoots(outputDir, job.id)
  if (!roots) return []
  return collectOwnedPaths({
    downloadDir: roots.downloadDir,
    jobOutputDir: roots.jobOutputDir,
    taskPaths: records.map((row) => row.file_path),
  })
}

function artifactsFromOwnedPaths(paths: string[]): Artifact[] {
  return assignUniqueJobArtifactNames(listOwnedJobArtifactFiles(paths))
    .map(({ name, sizeBytes }) => ({ name, sizeBytes }))
}

function worklogHost(url: string): string {
  try {
    return new URL(url).hostname
  } catch {
    return ''
  }
}

function failRemoteJob(
  job: StoredRemoteJob,
  error: JobError,
  stage: 'resolve' | 'enqueue' | 'download',
  extra?: Record<string, unknown>,
): void {
  job.error = error
  job.updatedAt = nowIso()
  putJob(job)
  const host = worklogHost(job.url)
  worklog('remote_job_failed', {
    jobId: job.id,
    ...(host ? { host } : {}),
    stage,
    code: error.code,
    error: error.message.slice(0, 500),
    ...(extra ?? {}),
  })
}

function pumpRemoteEnqueueQueue(): void {
  while (!stoppingRemoteJobs && activeEnqueues < MAX_CONCURRENT_REMOTE_ENQUEUES && enqueueQueue.length > 0) {
    const jobId = enqueueQueue.shift()!
    const job = readJob(jobId)
    if (!canContinueRemoteJob(job)) continue
    activeEnqueues += 1
    const controller = new AbortController()
    activeEnqueueControllers.set(jobId, controller)
    let run!: Promise<void>
    run = enqueueJob(jobId, controller.signal).finally(() => {
      activeEnqueues -= 1
      if (activeEnqueueControllers.get(jobId) === controller) activeEnqueueControllers.delete(jobId)
      activeEnqueueRuns.delete(run)
      pumpRemoteEnqueueQueue()
    })
    activeEnqueueRuns.add(run)
  }
}

export async function stopRemoteJobService(): Promise<void> {
  stoppingRemoteJobs = true
  enqueueQueue.length = 0
  for (const controller of activeEnqueueControllers.values()) controller.abort()
  await Promise.allSettled([...activeEnqueueRuns])
  flushRemoteJobStore()
}

async function enqueueJob(jobId: string, signal?: AbortSignal): Promise<void> {
  const job = readJob(jobId)
  if (!canContinueRemoteJob(job) || signal?.aborted || stoppingRemoteJobs) return

  try {
    const safe = await assertSafeRemoteUrl(job.url)
    if (!safe) {
      const latest = readJob(jobId)
      if (latest && canContinueRemoteJob(latest) && !signal?.aborted && !stoppingRemoteJobs) {
        failRemoteJob(latest, { code: 'invalid_url', message: 'Blocked private or unsafe remote URL' }, 'enqueue')
      }
      return
    }

    ensureOutputDir(job)
    const quality = settings.get('defaultVideoQuality')
    const input = classifyInputUrl(job.url)
    if (input === 'collection') {
      if (job.fanout || settings.get('youtubePlaylistMode') === 'fanout') {
        const listed = typeof job.fanout === 'object' ? job.fanout : await listPlaylistEntries(
          job.url, settings.getCookiesPath() || undefined, settings.get('ytdlpPath') || undefined,
          { signal, deferThumbnails: true },
        )
        const latest = readJob(jobId)
        if (!canContinueRemoteJob(latest) || signal?.aborted || stoppingRemoteJobs) return
        if (listed.items.length === 0) {
          failRemoteJob(latest, emptyPlaylistError(), 'enqueue')
          return
        }
        if (listed.items.length > MAX_COLLECTION_ITEMS) {
          failRemoteJob(latest, collectionTooLarge(listed.items.length, MAX_COLLECTION_ITEMS), 'enqueue')
          return
        }
        if (typeof latest.fanout !== 'object') {
          latest.fanout = { items: listed.items, playlistTitle: listed.playlistTitle }
          putJob(latest)
        }
        const existingRows = db.getDownloadsByIds(latest.downloadTaskIds)
        const existingItems = new Map(existingRows.map((row) => [row.playlist_index, row]))
        const existingIds = new Set(existingRows.map((row) => row.id))
        const listedUrls = new Map(listed.items.map((item, i) => [item.playlistIndex ?? i + 1, item.pageUrl]))
        if (latest.downloadTaskIds.length > listed.items.length ||
            existingRows.some((row) => row.playlist_index == null || listedUrls.get(row.playlist_index) !== row.url)) {
          failRemoteJob(latest, { code: 'collection_item_failed', message: 'The playlist changed before its entries could be restored.' }, 'enqueue')
          for (const row of existingRows) downloadManager.cancelTask(row.id)
          return
        }
        const ids: string[] = []
        for (const [index, item] of listed.items.entries()) {
          const current = readJob(jobId)
          if (!canContinueRemoteJob(current) || signal?.aborted || stoppingRemoteJobs) {
            for (const id of ids) downloadManager.cancelTask(id)
            return
          }
          const previous = existingItems.get(item.playlistIndex ?? index + 1)
          if (previous) {
            ids.push(previous.id)
            continue
          }
          // Older stores persisted the ordered prefix of the playlist. Respect an item
          // whose history was already cleared instead of downloading it a second time.
          const previousId = latest.downloadTaskIds[index]
          if (previousId && !existingIds.has(previousId)) {
            ids.push(previousId)
            continue
          }
          const task = downloadManager.addRemoteTask({
            url: item.pageUrl,
            title: item.title || `Item ${index + 1}`,
            format: 'video',
            quality,
            thumbnail: item.thumbnail,
            duration: item.duration || undefined,
            playlistId: current.id,
            playlistIndex: item.playlistIndex ?? index + 1,
            playlistTitle: listed.playlistTitle,
            forceNew: true,
            metadata: remoteTaskMeta(current, { playlistTitle: listed.playlistTitle }, { includeNote: false }),
          }, current)
          ids.push(task.id)
        }
        latest.downloadTaskIds = ids
        latest.fanout = 'admitted'
        latest.title = listed.playlistTitle || latest.title
        latest.updatedAt = nowIso()
        putJob(latest)
        return
      }

      const current = readJob(jobId)
      if (!canContinueRemoteJob(current) || signal?.aborted || stoppingRemoteJobs) return
      const task = downloadManager.addRemoteTask({
        url: current.url,
        title: current.title || 'Playlist',
        format: 'video',
        quality,
        playlistId: current.id,
        forceNew: true,
        metadata: remoteTaskMeta(current, { nativeYoutubePlaylist: true }),
      }, current)
      current.downloadTaskIds = [task.id]
      current.updatedAt = nowIso()
      putJob(current)
      return
    }

    const current = readJob(jobId)
    if (!canContinueRemoteJob(current) || signal?.aborted || stoppingRemoteJobs) return
    const resolved = await resolveVideoInfo(current.url, signal)
    const latest = readJob(jobId)
    if (!canContinueRemoteJob(latest) || signal?.aborted || stoppingRemoteJobs) return
    if (resolved.error) {
      failRemoteJob(latest, classifyFailureMessage(resolved.error), 'resolve')
      return
    }
    if (resolved.data && typeof resolved.data === 'object' && (resolved.data as { _type?: unknown })._type === 'douyin_profile') {
      failRemoteJob(
        latest,
        { code: 'invalid_request', message: 'This Douyin link is a creator profile. Open it in V-Download and use the profile post picker for bulk downloads.' },
        'resolve',
      )
      return
    }
    if (isResolvePlaylist(resolved.data)) {
      const playlistInfo = resolved.data as { playlist_title?: unknown; title?: unknown }
      const resolvedTitle =
        (typeof playlistInfo.playlist_title === 'string' && playlistInfo.playlist_title.trim()) ||
        (typeof playlistInfo.title === 'string' && playlistInfo.title.trim()) ||
        latest.title ||
        'Playlist'
      const task = downloadManager.addRemoteTask({
        url: latest.url,
        title: resolvedTitle,
        format: 'video',
        quality,
        playlistId: latest.id,
        forceNew: true,
        metadata: remoteTaskMeta(latest, { playlistTitle: resolvedTitle }),
      }, latest, true)
      latest.downloadTaskIds = [task.id]
      latest.title = resolvedTitle
      latest.updatedAt = nowIso()
      putJob(latest)
      return
    }
    const fields = taskOptionsFromResolveData(resolved.data, latest.url)
    if (fields.metadata.noteOnly === true && latest.includeNote !== true) {
      failRemoteJob(latest, { code: 'no_media', message: 'This post has no video or images to download' }, 'resolve')
      return
    }
    const task = downloadManager.addRemoteTask({
      url: latest.url,
      title: fields.title,
      format: fields.format,
      quality,
      thumbnail: fields.thumbnail,
      duration: fields.duration,
      forceNew: true,
      metadata: remoteTaskMeta(latest, fields.metadata),
    }, latest)
    latest.downloadTaskIds = [task.id]
    latest.title = fields.title
    latest.updatedAt = nowIso()
    putJob(latest)
  } catch (err) {
    if (signal?.aborted || stoppingRemoteJobs) return
    const latest = readJob(jobId)
    if (!latest || latest.cancelled) return
    failRemoteJob(latest, classifyFailureMessage(err instanceof Error ? err.message : String(err)), 'enqueue')
  }
}

function onDownloadTask(task: { id: string; status: string; error?: string | null; title?: string }): void {
  const jobId = getTaskJobIndex().get(task.id)
  const job = jobId ? readJob(jobId) : null
  if (!job || job.cancelled || job.error) return
  const previous = job.lastTaskStatus[task.id]
  const stateChanged = previous !== task.status
  if (!stateChanged && (!task.title || job.title)) return
  if (stateChanged) job.lastTaskStatus[task.id] = task.status
  if (task.title && !job.title) job.title = task.title
  job.updatedAt = nowIso()

  if (task.status === 'error' && previous !== 'error') {
    const nextAttempt = (job.attempts[task.id] ?? 0) + 1
    job.attempts[task.id] = nextAttempt
    const classified = classifyFailureMessage(task.error || 'Download failed')
    if (nextAttempt < MAX_ATTEMPTS && shouldRetryError(classified.code)) {
      putJob(job)
      downloadManager.retryTask(task.id)
      return
    }
    const error = job.downloadTaskIds.length > 1
      ? { code: 'collection_item_failed', message: classified.message, details: { id: task.id, attempts: nextAttempt } }
      : classified
    failRemoteJob(job, error, 'download', { taskId: task.id, attempts: nextAttempt })
    if (job.downloadTaskIds.length > 1) {
      for (const siblingId of siblingTaskIds(job.downloadTaskIds, task.id)) {
        downloadManager.cancelTask(siblingId)
      }
    }
    return
  }
  putJob(job, task.status === 'complete' || task.status === 'cancelled' ? 'immediate' : 'deferred')
}

export function attachRemoteJobListener(): void {
  if (listenerAttached) return
  listenerAttached = true
  downloadManager.addDownloadListener(onDownloadTask)
  const pending = Object.values(loadStore()).filter((job) => !isTerminalStoredJob(job))
  for (const job of pending) {
    const collection = classifyInputUrl(job.url) === 'collection'
    const rows = db.getDownloadsByIds(job.downloadTaskIds)
    const foundIds = new Set(rows.map((row) => row.id))
    let changed = false
    if (!job.downloadTaskIds.length || (collection && job.fanout !== 'admitted')) {
      for (const row of db.getRemoteJobDownloads(job.id)) {
        if (foundIds.has(row.id)) continue
        rows.push(row)
        foundIds.add(row.id)
        job.downloadTaskIds.push(row.id)
        changed = true
      }
    }
    for (const id of job.downloadTaskIds) {
      if (foundIds.has(id)) continue
      const status = missingTaskStatus(job.lastTaskStatus[id])
      if (job.lastTaskStatus[id] !== status) {
        job.lastTaskStatus[id] = status
        changed = true
      }
    }
    if (!job.fanout && collection && (rows.some((row) => row.playlist_index != null) ||
        (!job.downloadTaskIds.length && settings.get('youtubePlaylistMode') === 'fanout'))) {
      job.fanout = 'listing'
      changed = true
    }
    if (changed) putJob(job)
    for (const row of rows) {
      if (row.status !== job.lastTaskStatus[row.id]) onDownloadTask(row)
      if (row.status === 'interrupted' && canContinueRemoteJob(job)) downloadManager.resumeInterrupted([row.id])
    }
    if (job.downloadTaskIds.length === 0 || (job.fanout && job.fanout !== 'admitted')) enqueueQueue.push(job.id)
  }
  pumpRemoteEnqueueQueue()
}

export function createRemoteJob(
  url: string,
  options?: { includeNote?: boolean },
): { id: string; status: string; url: string } {
  const id = newJobId()
  const outputDir = remoteJobOutputDir(settings.get('downloadDir'), id)
  mkdirSync(outputDir, { recursive: true })
  const job: StoredRemoteJob = {
    id,
    url,
    title: null,
    error: null,
    downloadTaskIds: [],
    outputDir,
    createdAt: nowIso(),
    updatedAt: nowIso(),
    cancelled: false,
    attempts: {},
    lastTaskStatus: {},
    ...(classifyInputUrl(url) === 'collection' && settings.get('youtubePlaylistMode') === 'fanout' ? { fanout: 'listing' } : {}),
    ...(options?.includeNote === true ? { includeNote: true } : {}),
  }
  putJob(job)
  if (!stoppingRemoteJobs) {
    enqueueQueue.push(job.id)
    pumpRemoteEnqueueQueue()
  }
  return { id, status: 'queued', url }
}

export function getStoredJob(id: string): StoredRemoteJob | null {
  return readJob(id)
}

export function getJobRecord(id: string): JobRecord | null {
  const job = getStoredJob(id)
  if (!job) return null
  const records = db.getDownloadsByIds(job.downloadTaskIds)
  return deriveJobRecord(job, records)
}

export function artifactsForJob(id: string): Artifact[] {
  const job = getStoredJob(id)
  if (!job) return []
  return artifactsFromOwnedPaths(ownedPathsForJob(job))
}

export function ownedPathsForStoredJob(id: string): string[] {
  const job = getStoredJob(id)
  return job ? ownedPathsForJob(job) : []
}

export function cancelRemoteJob(id: string): 'ok' | 'not_found' | 'not_cancellable' {
  const job = getStoredJob(id)
  if (!job) return 'not_found'
  const current = deriveJobRecord(
    job,
    db.getDownloadsByIds(job.downloadTaskIds),
  )
  if (current.status === 'complete' || current.status === 'error' || current.status === 'cancelled') {
    return 'not_cancellable'
  }
  job.cancelled = true
  job.updatedAt = nowIso()
  putJob(job)
  const qIdx = enqueueQueue.indexOf(id)
  if (qIdx >= 0) enqueueQueue.splice(qIdx, 1)
  activeEnqueueControllers.get(id)?.abort()
  for (const taskId of job.downloadTaskIds) {
    downloadManager.cancelTask(taskId)
  }
  if (job.outputDir) {
    void rm(job.outputDir, { recursive: true, force: true }).catch(() => undefined)
  }
  return 'ok'
}

export function listJobRecords(): JobRecord[] {
  const jobs = Object.values(loadStore())
  const recordsById = new Map(db.getDownloadsByIds([...new Set(jobs.flatMap((job) => job.downloadTaskIds))]).map((row) => [row.id, row]))
  return jobs
    .map((job) => deriveJobRecord(job, job.downloadTaskIds.flatMap((taskId) => {
      const record = recordsById.get(taskId)
      return record ? [record] : []
    })))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
}

export function createElectronRemoteJobBackend(): RemoteJobBackend {
  return {
    getToken: () => settings.get('remoteApiToken'),
    createJob: createRemoteJob,
    getJob: getJobRecord,
    listJobs: listJobRecords,
    artifactsFor: artifactsForJob,
    ownedPathsFor: ownedPathsForStoredJob,
    cancelJob: cancelRemoteJob,
    allowMcpWrite: () => settings.get('remoteApiMcpAllowWrite'),
    requireMcpConfirm: () => settings.get('remoteApiMcpRequireConfirm'),
  }
}

export function parseStoredJobError(raw: JobError | string | null): JobError | null {
  return parseStoredError(raw)
}
