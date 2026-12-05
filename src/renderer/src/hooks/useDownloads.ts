import { readDownloadSelection, readMediaSourceContext } from '@v-download/shared'
import { useState, useEffect, useCallback, useRef } from 'react'
import type { Download, DownloadStatus } from '@/types'
import { progressPatchFromIpc } from './downloadProgress'

function normalizeTask(t: Record<string, unknown>): Download {
  const request = (t.metadata as Record<string, unknown> | undefined)?.downloadRequest as { selection?: unknown; plan?: { name?: string; id?: string } } | undefined
  let selection: Download['selection']
  try { if (request?.selection) selection = readDownloadSelection(request.selection) } catch { /* Legacy malformed metadata has no selection claim. */ }
  let sourceContext: Download['sourceContext']
  try { const raw = (t.metadata as Record<string, unknown> | undefined)?.sourceContext; if (raw) sourceContext = readMediaSourceContext(raw) } catch { /* No source claim from malformed legacy metadata. */ }
  return {
    mediaUrl: ((t.metadata as Record<string, unknown> | undefined)?.candidate as { url?: string } | undefined)?.url,
    recaptureAt: (t.metadata as Record<string, unknown> | undefined)?.recaptureAt as string | undefined,
    sourceContext, selection, planName: request?.plan?.name, planId: request?.plan?.id,
    id: String(t.id ?? ''),
    url: String(t.url ?? ''),
    title: String(t.title ?? ''),
    format: String(t.format ?? ''),
    quality: String(t.quality ?? ''),
    status: (t.status as DownloadStatus) ?? 'queued',
    progress: Number(t.progress ?? 0),
    speed: (t.speed as string) || null,
    eta: (t.eta as string) || null,
    totalSize: (t.totalSize as string) || null,
    phase: (t.phase as string) || null,
    file_path: (t.file_path ?? t.filePath) as string | null,
    outputDir: typeof t.outputDir === 'string' ? t.outputDir : null,
    width: typeof t.width === 'number' ? t.width : undefined,
    height: typeof t.height === 'number' ? t.height : undefined,
    transcodePath: (t.metadata as { transcodePath?: string } | undefined)?.transcodePath ?? null,
    file_size: (t.file_size ?? t.fileSize) as number | null,
    thumbnail: (t.thumbnail ?? null) as string | null,
    duration: (t.duration ?? null) as number | null,
    channel: (t.channel ?? (t.metadata as Record<string, unknown>)?.channel ?? null) as string | null,
    playlist_id: (t.playlist_id ?? t.playlistId ?? null) as string | null,
    playlist_index: (t.playlist_index ?? t.playlistIndex ?? null) as number | null,
    error: (t.error ?? null) as string | null,
    error_code: (t.error_code ?? t.errorCode ?? null) as Download['error_code'],
    created_at: String(t.created_at ?? t.createdAt ?? ''),
    updated_at: String(t.updated_at ?? t.updatedAt ?? '')
  }
}

function normalizeTasks(data: unknown[]): Download[] {
  return data.map((t) => normalizeTask(t as Record<string, unknown>))
}

// The main-process reporter already throttles progress to roughly this cadence.
// Matching it avoids rendering intermediate IPC events that cannot be displayed.
const PROGRESS_FLUSH_MS = 400

const compactStatuses = new Set<DownloadStatus>(['queued', 'resolving', 'downloading'])

export function useDownloads(activeOnly = false) {
  const [downloads, setDownloads] = useState<Download[]>([])
  const pendingRef = useRef(new Map<string, Partial<Download>>())
  const resolvingIds = useRef(new Set<string>())
  const downloadIndexRef = useRef(new Map<string, number>())
  const flushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const refreshPromiseRef = useRef<Promise<void> | null>(null)
  const refreshInFlightRef = useRef(false)
  const refreshAgainRef = useRef(false)
  const refreshInvalidatedRef = useRef(false)
  const refreshUpdatesRef = useRef(new Map<string, Partial<Download>>())
  const refreshRemovedIdsRef = useRef(new Set<string>())

  const rebuildDownloadIndex = useCallback((items: Download[]) => {
    const index = new Map<string, number>()
    const resolving = new Set<string>()
    items.forEach((download, position) => {
      index.set(download.id, position)
      if (download.status === 'resolving') resolving.add(download.id)
    })
    resolvingIds.current = resolving
    downloadIndexRef.current = index
  }, [])

  const flushPending = useCallback(() => {
    flushTimerRef.current = null
    const batch = pendingRef.current
    if (batch.size === 0) return
    const snapshot = new Map(batch)
    batch.clear()
    setDownloads((prev) => {
      let next: Download[] | null = null
      for (const [id, updates] of snapshot) {
        let position = downloadIndexRef.current.get(id)
        if (position == null || prev[position]?.id !== id) {
          position = prev.findIndex((download) => download.id === id)
        }
        if (position < 0 || position >= prev.length) continue

        const current = next?.[position] ?? prev[position]
        const changed = Object.entries(updates).some(
          ([key, value]) => current[key as keyof Download] !== value
        )
        if (!changed) continue

        if (!next) next = prev.slice()
        next[position] = { ...current, ...updates }
        if (updates.status && updates.status !== current.status) {
          if (updates.status === 'resolving') resolvingIds.current.add(id)
          else resolvingIds.current.delete(id)
        }
      }
      if (!next) return prev
      return next
    })
  }, [])

  const queueProgressUpdate = useCallback(
    (id: string, updates: Partial<Download>, immediate = false) => {
      if (refreshInFlightRef.current) {
        const duringRefresh = refreshUpdatesRef.current.get(id) ?? {}
        refreshUpdatesRef.current.set(id, { ...duringRefresh, ...updates })
      }
      const existing = pendingRef.current.get(id) ?? {}
      pendingRef.current.set(id, { ...existing, ...updates })
      if (immediate) {
        if (flushTimerRef.current) {
          clearTimeout(flushTimerRef.current)
          flushTimerRef.current = null
        }
        flushPending()
        return
      }
      if (!flushTimerRef.current) {
        flushTimerRef.current = setTimeout(flushPending, PROGRESS_FLUSH_MS)
      }
    },
    [flushPending]
  )

  const removeDownload = useCallback((id: string) => {
    if (refreshInFlightRef.current) refreshRemovedIdsRef.current.add(id)
    pendingRef.current.delete(id)
    setDownloads((prev) => {
      const next = prev.filter((d) => d.id !== id)
      if (next.length === prev.length) return prev
      rebuildDownloadIndex(next)
      return next
    })
  }, [rebuildDownloadIndex])

  const removeDownloads = useCallback((ids: string[]) => {
    if (ids.length === 0) return
    const drop = new Set(ids)
    if (refreshInFlightRef.current) {
      for (const id of drop) refreshRemovedIdsRef.current.add(id)
    }
    for (const id of drop) pendingRef.current.delete(id)
    setDownloads((prev) => {
      const next = prev.filter((d) => !drop.has(d.id))
      if (next.length === prev.length) return prev
      rebuildDownloadIndex(next)
      return next
    })
  }, [rebuildDownloadIndex])

  const updateDownload = useCallback((id: string, updates: Partial<Download>) => {
    queueProgressUpdate(id, updates, true)
  }, [queueProgressUpdate])

  const refreshDownloads = useCallback(async () => {
    if (typeof window === 'undefined' || !window.api) return
    if (refreshPromiseRef.current) {
      refreshAgainRef.current = true
      return refreshPromiseRef.current
    }
    refreshInFlightRef.current = true
    refreshInvalidatedRef.current = false
    refreshUpdatesRef.current.clear()
    refreshRemovedIdsRef.current.clear()
    const refresh = (async () => {
      try {
        const res = await window.api.getDownloads(activeOnly)
        const data = (res as { data?: unknown[] })?.data ?? res
        if (refreshInvalidatedRef.current) return
        const refreshUpdates = new Map(refreshUpdatesRef.current)
        refreshUpdatesRef.current.clear()
        const removedDuringRefresh = new Set(refreshRemovedIdsRef.current)
        refreshRemovedIdsRef.current.clear()
        pendingRef.current.clear()
        if (flushTimerRef.current) {
          clearTimeout(flushTimerRef.current)
          flushTimerRef.current = null
        }
        const next = Array.isArray(data) ? normalizeTasks(data) : []
        if (refreshUpdates.size > 0) {
          const index = new Map<string, number>()
          next.forEach((download, position) => index.set(download.id, position))
          for (const [id, updates] of refreshUpdates) {
            const position = index.get(id)
            if (position == null) {
              // A task event arrived after the IPC snapshot was requested. Fetch again so
              // an add/terminal event cannot disappear behind an older full-list response.
              if (!activeOnly || (updates.status && compactStatuses.has(updates.status))) refreshAgainRef.current = true
              continue
            }
            next[position] = { ...next[position], ...updates }
          }
        }
        const filtered = next.filter((download) => !removedDuringRefresh.has(download.id)
          && (!activeOnly || compactStatuses.has(download.status)))
        rebuildDownloadIndex(filtered)
        setDownloads(filtered)
      } catch {
        /* Keep the current queue visible when a transient IPC refresh fails. */
      } finally {
        refreshInFlightRef.current = false
        refreshPromiseRef.current = null
        if (refreshAgainRef.current) {
          refreshAgainRef.current = false
          void refreshDownloads()
        }
      }
    })()
    refreshPromiseRef.current = refresh
    return refresh
  }, [activeOnly, rebuildDownloadIndex])

  useEffect(() => {
    if (typeof window === 'undefined' || !window.api) return

    void refreshDownloads()

    const unsubProgress = window.api.onDownloadProgress((data) => {
      if (data?.cleared || data?.bulkAdded || data?.bulkRemoved || data?.bulkUpdated) {
        if (refreshInFlightRef.current) refreshInvalidatedRef.current = true
        if (flushTimerRef.current) {
          clearTimeout(flushTimerRef.current)
          flushTimerRef.current = null
        }
        pendingRef.current.clear()
        void refreshDownloads()
        return
      }
      const id = data?.id as string | undefined
      if (id) {
        const status = data.status as DownloadStatus | undefined
        if (activeOnly && status && !compactStatuses.has(status)) {
          removeDownload(id)
          return
        }
        if (activeOnly && status && !downloadIndexRef.current.has(id)) {
          void refreshDownloads()
          return
        }
        const terminal =
          status === 'complete' ||
          status === 'resolving' ||
          status === 'ready' ||
          status === 'error' ||
          status === 'cancelled' ||
          status === 'paused' ||
          status === 'interrupted'
        const selectionChanged = typeof data.format === 'string' || typeof data.quality === 'string'
        queueProgressUpdate(id, progressPatchFromIpc(data as Record<string, unknown>), terminal || selectionChanged)
      }
    })

    const unsubNew = window.api.onNewDownload((data) => {
      if (data && typeof data === 'object') {
        const nextTask = normalizeTask(data)
        if (activeOnly && !compactStatuses.has(nextTask.status)) return
        if (refreshInFlightRef.current) {
          const current = refreshUpdatesRef.current.get(nextTask.id) ?? {}
          refreshUpdatesRef.current.set(nextTask.id, { ...current, ...nextTask })
        }
        setDownloads((prev) => {
          if (prev.some((download) => download.id === nextTask.id)) return prev
          const next = [nextTask, ...prev]
          rebuildDownloadIndex(next)
          return next
        })
      }
    })

    return () => {
      unsubProgress()
      unsubNew()
      if (flushTimerRef.current) {
        clearTimeout(flushTimerRef.current)
        flushTimerRef.current = null
      }
      pendingRef.current.clear()
    }
  }, [activeOnly, queueProgressUpdate, rebuildDownloadIndex, removeDownload, refreshDownloads])

  const hasResolving = resolvingIds.current.size > 0
  useEffect(() => {
    if (!hasResolving) return
    let disposed = false
    let pending = false
    const reconcile = async () => {
      if (pending || !resolvingIds.current.size) return
      pending = true
      try {
        const { data } = await window.api.getFinishedResolutions([...resolvingIds.current])
        if (disposed || !data.length) return
        const changed = new Map(normalizeTasks(data).map((download) => [download.id, download]))
        setDownloads((current) => {
          const next = current.flatMap((download) => {
            const update = download.status === 'resolving' ? changed.get(download.id) : undefined
            if (!update) return [download]
            return activeOnly && !compactStatuses.has(update.status) ? [] : [update]
          })
          rebuildDownloadIndex(next)
          return next
        })
      } catch {
        // An interrupted IPC is retried on the next reconciliation tick.
      } finally {
        pending = false
      }
    }
    const timer = setInterval(() => void reconcile(), 2000)
    return () => { disposed = true; clearInterval(timer) }
  }, [activeOnly, hasResolving, rebuildDownloadIndex])

  return { downloads, removeDownload, removeDownloads, updateDownload, refreshDownloads }
}
