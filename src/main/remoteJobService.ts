import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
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
const MAX_FINISHED_REMOTE_JOBS = 200
const FINISHED_REMOTE_JOB_TTL_MS = 7 * 24 * 60 * 60 * 1000
const MAX_CONCURRENT_REMOTE_ENQUEUES = 2
const activeEnqueueControllers = new Map<string, AbortController>()
const activeEnqueueRuns = new Set<Promise<void>>()
const enqueueQueue: string[] = []
let activeEnqueues = 0

function isTerminalStoredJob(job: StoredRemoteJob): boolean {
  if (job.cancelled || job.error) return true
  if (job.downloadTaskIds.length === 0) return false
  const statuses = job.downloadTaskIds.map((id) => job.lastTaskStatus[id])
  return statuses.every((s) => s === 'complete' || s === 'error' || s === 'cancelled')
}

function pruneRemoteJobStore(): void {
  const store = loadStore()
  const now = Date.now()
  const finished = Object.values(store)
    .filter((job) => !activeEnqueueControllers.has(job.id) && isTerminalStoredJob(job))
    .sort((a, b) => Date.parse(b.updatedAt || b.createdAt) - Date.parse(a.updatedAt || a.createdAt))

  const toDelete: StoredRemoteJob[] = []
  finished.forEach((job, index) => {
    const updatedMs = Date.parse(job.updatedAt || job.createdAt)
    const expired = Number.isFinite(updatedMs) && now - updatedMs > FINISHED_REMOTE_JOB_TTL_MS
    if (index >= MAX_FINISHED_REMOTE_JOBS || expired) {
      toDelete.push(job)
    }
  })
  if (toDelete.length === 0) return
  const indexMap = taskJobIndex
  for (const job of toDelete) {
    delete store[job.id]
    if (indexMap) {
      for (const taskId of job.downloadTaskIds) indexMap.delete(taskId)
    }
    if (job.outputDir) {
      void rm(job.outputDir, { recursive: true, force: true }).catch(() => undefined)
    }
  }
}

export function configureRemoteJobStore(path: string): void {
  if (storeSaveTimer || (cache && storePath && path !== storePath)) flushRemoteJobStore()
  storePath = path
  cache = null
  taskJobIndex = null
  if (path) pruneRemoteJobStore()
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

let asyncWriteChain: Promise<void> = Promise.resolve()

function saveStoreSync(): void {
  const path = getStorePath()
  mkdirSync(dirname(path), { recursive: true })
  const temp = `${path}.tmp`
  writeFileSync(temp, JSON.stringify(cache ?? {}, null, 2), { encoding: 'utf-8', mode: 0o600 })
  chmodSync(temp, 0o600)
  renameSync(temp, path)
  chmodSync(path, 0o600)
}

function saveStoreAsync(): void {
  if (!storePath) return
  const path = getStorePath()
  const payload = JSON.stringify(cache ?? {}, null, 2)
  asyncWriteChain = asyncWriteChain
    .then(async () => {
      await mkdir(dirname(path), { recursive: true })
      const temp = `${path}.tmp`
      await writeFile(temp, payload, { encoding: 'utf-8', mode: 0o600 })
      await rename(temp, path)
    })
    .catch((error) => {
      worklogError('remote_job_store_save_failed', error)
    })
}

function scheduleStoreSave(): void {
  if (storeSaveTimer) return
  const scheduledPath = storePath
  const scheduledCache = cache
  storeSaveTimer = setTimeout(() => {
    storeSaveTimer = null
    if (storePath !== scheduledPath || cache !== scheduledCache) return
    saveStoreAsync()
  }, STORE_PROGRESS_SAVE_DELAY_MS)
  storeSaveTimer.unref?.()
}

/** Flush coalesced progress updates before app shutdown or switching the store path. */
export function flushRemoteJobStore(): void {
  if (storeSaveTimer) clearTimeout(storeSaveTimer)
  storeSaveTimer = null
  if (cache && storePath) saveStoreSync()
}

function putJob(job: StoredRemoteJob, persistence: 'immediate' | 'deferred' = 'deferred'): void {
  loadStore()[job.id] = job
  if (taskJobIndex) {
    for (const taskId of job.downloadTaskIds) taskJobIndex.set(taskId, job.id)
  }
  if (persistence === 'immediate') {
    scheduleStoreSave()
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

function ensureOutputDir(job: StoredRemoteJob): string {
  const outputDir = job.outputDir || remoteJobOutputDir(settings.get('downloadDir'), job.id)
  if (!job.outputDir) job.outputDir = outputDir
  mkdirSync(outputDir, { recursive: true })
  return outputDir
}

function remoteTaskMeta(
  job: StoredRemoteJob,
  extra?: Record<string, unknown>,
  options?: { includeNote?: boolean },
): Record<string, unknown> {
  return {
    ...(extra ?? {}),
    remoteJobId: job.id,
    remoteOutputDir: ensureOutputDir(job),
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

  const safe = await assertSafeRemoteUrl(job.url)
  if (!safe) {
    const latest = readJob(jobId)
    if (latest && canContinueRemoteJob(latest)) {
      failRemoteJob(latest, { code: 'invalid_url', message: 'Blocked private or unsafe remote URL' }, 'enqueue')
    }
    return
  }

  const quality = settings.get('defaultVideoQuality')
  const input = classifyInputUrl(job.url)
  try {
    if (input === 'collection') {
      if (settings.get('youtubePlaylistMode') === 'fanout') {
        const listed = await listPlaylistEntries(job.url, settings.getCookiesPath() || undefined, settings.get('ytdlpPath') || undefined)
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
        const ids: string[] = []
        for (const [index, item] of listed.items.entries()) {
          const current = readJob(jobId)
          if (!canContinueRemoteJob(current) || signal?.aborted || stoppingRemoteJobs) {
            for (const id of ids) downloadManager.cancelTask(id)
            return
          }
          const task = downloadManager.addTask({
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
          })
          ids.push(task.id)
          current.downloadTaskIds = [...ids]
          current.title = listed.playlistTitle || current.title
          current.updatedAt = nowIso()
          putJob(current)
        }
        return
      }

      const current = readJob(jobId)
      if (!canContinueRemoteJob(current) || signal?.aborted || stoppingRemoteJobs) return
      const task = downloadManager.addTask({
        url: current.url,
        title: current.title || 'Playlist',
        format: 'video',
        quality,
        playlistId: current.id,
        forceNew: true,
        metadata: remoteTaskMeta(current, { nativeYoutubePlaylist: true }),
      })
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
      const task = downloadManager.addResolvedMultiOutputTask({
        url: latest.url,
        title: resolvedTitle,
        format: 'video',
        quality,
        playlistId: latest.id,
        forceNew: true,
        metadata: remoteTaskMeta(latest, { playlistTitle: resolvedTitle }),
      })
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
    const task = downloadManager.addTask({
      url: latest.url,
      title: fields.title,
      format: fields.format,
      quality,
      thumbnail: fields.thumbnail,
      duration: fields.duration,
      forceNew: true,
      metadata: remoteTaskMeta(latest, fields.metadata),
    })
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
  putJob(job, task.status === 'downloading' && !stateChanged ? 'deferred' : 'immediate')
}

export function attachRemoteJobListener(): void {
  if (listenerAttached) return
  listenerAttached = true
  downloadManager.addDownloadListener((task) => {
    onDownloadTask(task)
  })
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
    ...(options?.includeNote === true ? { includeNote: true } : {}),
  }
  putJob(job)
  pruneRemoteJobStore()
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
