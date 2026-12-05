import { useState, useCallback, useEffect, useRef } from 'react'
import type { QueueAdmissionOutcome, QueueNotice } from '@v-download/shared'
import type { Download, VideoInfo, SettingsData } from '@/types'
import { extractUrlFromClipboard, isMediaUrl, isYouTubeUrl, filenameFromUrl } from '@/utils/youtube'
import { douyinProfileUrlFromInfo, normalizeDouyinProfileUrl } from '@/utils/douyinBulk'
import { shouldOpenCollectionPicker } from '@/utils/collectionPicker'
import { normalizeThumbnailUrl } from '@/utils/thumbnail'
import { noteMetadataFromVideoInfo, withIncludeNote } from '@/utils/noteMetadata'
import { shouldPromptFormatDialog } from '@/components/formatDialogPresentation'
import { useTranslation } from 'react-i18next'

interface PendingPlaylistMeta {
  title?: string
  url: string
}

type UrlMeta = {
  type?: string
  quality?: string
  autoStart?: boolean
  referer?: string
  title?: string
  headers?: Record<string, string>
  forceNew?: boolean
  skipAdoptExisting?: boolean
}

export type LoadingPhase = '' | 'info'

interface InfoResolveResult {
  id: string
  url: string
  autoStart: boolean
  format?: string
  quality?: string
  requestedTitle?: string
  data?: unknown
  error?: string
}

function toVideoInfo(data: unknown, fallbackUrl: string): VideoInfo {
  const info = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>
  return {
    id: String(info.id ?? ''),
    title: String(info.title ?? ''),
    thumbnail: normalizeThumbnailUrl(String(info.thumbnail ?? '')),
    duration: Number(info.duration ?? 0),
    channel: String(info.channel ?? ''),
    view_count: Number(info.view_count ?? 0),
    webpage_url: String(info.webpage_url ?? info.url ?? fallbackUrl),
    _type: typeof info._type === 'string' ? info._type : undefined,
    formats: Array.isArray(info.formats) ? info.formats as VideoInfo['formats'] : undefined,
    image_urls: Array.isArray(info.image_urls)
      ? info.image_urls.filter((item): item is string => typeof item === 'string')
      : undefined,
    description: typeof info.description === 'string' ? info.description : undefined,
  }
}

function isGalleryInfo(info: VideoInfo): boolean {
  return (info._type === 'douyin_gallery' || info._type === 'xhs_gallery') && Boolean(info.image_urls?.length)
}

export interface QueueNoticeState extends QueueNotice {
  taskId?: string
  filePath?: string | null
}

type AdmitResponse = {
  data?: unknown
  error?: string
  outcome?: QueueAdmissionOutcome
  notice?: QueueNotice
}

function taskFromAdmit(data: unknown): { id?: string; filePath?: string | null } {
  if (!data || typeof data !== 'object') return {}
  const row = data as Record<string, unknown>
  const filePath = typeof row.filePath === 'string'
    ? row.filePath
    : typeof row.file_path === 'string'
      ? row.file_path
      : null
  return {
    id: typeof row.id === 'string' ? row.id : undefined,
    filePath
  }
}

function ipcErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

export function useUrlHandler(settings: SettingsData) {
  const { t } = useTranslation()
  const siteDefaults = useCallback((url: string) => {
    try {
      const hostname = new URL(url).hostname.toLowerCase()
      return (settings.siteRules ?? []).find((rule) => {
        const domain = rule.domain.trim().toLowerCase()
        return rule.enabled && domain && (hostname === domain || hostname.endsWith(`.${domain}`))
      })
    } catch {
      return undefined
    }
  }, [settings.siteRules])

  const [errorMsg, setErrorMsg] = useState('')
  const [queueNotice, setQueueNotice] = useState<QueueNoticeState | null>(null)
  const [focusTaskId, setFocusTaskId] = useState<string | null>(null)
  const [focusNonce, setFocusNonce] = useState(0)
  const [showFormatDialog, setShowFormatDialog] = useState(false)
  const [showDouyinProfilePicker, setShowDouyinProfilePicker] = useState(false)
  const [douyinProfileUrl, setDouyinProfileUrl] = useState('')
  const [showCollectionPicker, setShowCollectionPicker] = useState(false)
  const [collectionPickerUrl, setCollectionPickerUrl] = useState('')
  const [pendingVideoInfo, setPendingVideoInfo] = useState<VideoInfo | null>(null)
  const [pendingResolverId, setPendingResolverId] = useState<string | null>(null)
  const [pendingEntries, setPendingEntries] = useState<VideoInfo[] | null>(null)
  const [pendingPlaylistMeta, setPendingPlaylistMeta] = useState<PendingPlaylistMeta | null>(null)
  const [dialogQueueCount, setDialogQueueCount] = useState(0)

  const dialogOpenRef = useRef(false)
  const pendingResolverIdRef = useRef<string | null>(null)
  const collectionResolverIdRef = useRef<string | null>(null)
  const readyResultsRef = useRef(new Map<string, InfoResolveResult>())
  const consumedProfileResultsRef = useRef(new Set<string>())
  const promotionInFlightRef = useRef(new Set<string>())
  const readyOrderRef = useRef<string[]>([])
  const queuedDirectPickerSeqRef = useRef(0)

  const markConsumedProfileResult = useCallback((id: string) => {
    const consumed = consumedProfileResultsRef.current
    if (consumed.has(id)) {
      consumed.delete(id)
    } else if (consumed.size >= 256) {
      const oldest = consumed.values().next().value
      if (oldest !== undefined) consumed.delete(oldest)
    }
    consumed.add(id)
  }, [])

  const refreshDialogQueueCount = useCallback(() => {
    setDialogQueueCount(readyOrderRef.current.length)
  }, [])

  const removeReadyId = useCallback((id: string) => {
    readyOrderRef.current = readyOrderRef.current.filter((candidate) => candidate !== id)
    refreshDialogQueueCount()
  }, [refreshDialogQueueCount])

  const openReadyResult = useCallback((id: string): boolean => {
    if (dialogOpenRef.current) return false
    const result = readyResultsRef.current.get(id)
    if (!result || result.data === undefined || result.error) return false
    removeReadyId(id)
    const profileUrl = douyinProfileUrlFromInfo(result.data)
    if (profileUrl) {
      setErrorMsg('')
      setDouyinProfileUrl(profileUrl)
      setShowDouyinProfilePicker(true)
      dialogOpenRef.current = true
      markConsumedProfileResult(id)
      readyResultsRef.current.delete(id)
      // Synthetic queued dialogs (not backed by a main-process task) do not need deleteTasks.
      if (!id.startsWith('__queued_picker_:')) {
        // This row only resolved a short link. The picker creates the individual download tasks.
        void window.api.deleteTasks([id]).catch((error: unknown) => {
          setErrorMsg(ipcErrorMessage(error, 'Could not remove the resolved profile link from the queue'))
        })
      }
      return true
    }
    const rawInfo = result.data as Record<string, unknown>
    const entries = rawInfo?.entries as unknown[] | undefined
    if (Array.isArray(entries) && entries.length > 1) {
      collectionResolverIdRef.current = id
      setCollectionPickerUrl(result.url.trim())
      setShowCollectionPicker(true)
      dialogOpenRef.current = true
      return true
    }

    const info = toVideoInfo(result.data, result.url)
    setPendingVideoInfo(info)
    setPendingResolverId(id)
    pendingResolverIdRef.current = id
    setPendingEntries(null)
    setPendingPlaylistMeta(null)
    setShowFormatDialog(true)
    dialogOpenRef.current = true
    return true
  }, [markConsumedProfileResult, removeReadyId])

  const advanceDialogQueue = useCallback(() => {
    if (dialogOpenRef.current) return
    while (readyOrderRef.current.length > 0) {
      const id = readyOrderRef.current.shift()!
      refreshDialogQueueCount()
      if (openReadyResult(id)) return
    }
  }, [openReadyResult, refreshDialogQueueCount])

  const clearPending = useCallback((options: { consumeResolver?: boolean } = {}) => {
    const currentId = pendingResolverIdRef.current
    if (currentId) {
      removeReadyId(currentId)
      if (options.consumeResolver) readyResultsRef.current.delete(currentId)
    }
    pendingResolverIdRef.current = null
    setPendingResolverId(null)
    setShowFormatDialog(false)
    setPendingVideoInfo(null)
    setPendingEntries(null)
    setPendingPlaylistMeta(null)
    dialogOpenRef.current = false
    advanceDialogQueue()
  }, [advanceDialogQueue, removeReadyId])

  const closeDouyinProfilePicker = useCallback(() => {
    setShowDouyinProfilePicker(false)
    setDouyinProfileUrl('')
    dialogOpenRef.current = false
    advanceDialogQueue()
  }, [advanceDialogQueue])

  const closeCollectionPicker = useCallback(() => {
    if (collectionResolverIdRef.current) {
      readyResultsRef.current.delete(collectionResolverIdRef.current)
      collectionResolverIdRef.current = null
    }
    setShowCollectionPicker(false)
    setCollectionPickerUrl('')
    dialogOpenRef.current = false
    advanceDialogQueue()
  }, [advanceDialogQueue])

  const clearQueue = useCallback(() => {
    for (const queuedId of readyOrderRef.current) {
      readyResultsRef.current.delete(queuedId)
    }
    readyOrderRef.current = []
    refreshDialogQueueCount()
  }, [refreshDialogQueueCount])

  const promoteResolvedInfo = useCallback(async (result: InfoResolveResult, format?: string, quality?: string, includeNote = false) => {
    if (!window.api || result.data === undefined) return false
    const info = toVideoInfo(result.data, result.url)
    const rule = siteDefaults(result.url)
    const selectedFormat = format || result.format || (rule?.format === 'audio' ? 'mp3' : 'video')
    const selectedQuality = quality || result.quality || rule?.quality || settings.defaultVideoQuality
    const noteMeta = noteMetadataFromVideoInfo(info)
    const metadata = withIncludeNote(
      isGalleryInfo(info)
        ? {
            [info._type === 'xhs_gallery' ? 'xhsImageUrls' : 'douyinImageUrls']: info.image_urls,
            channel: info.channel,
            ...noteMeta
          }
        : {
            ...(info.channel ? { channel: info.channel } : {}),
            ...(info.id ? { ytdlpId: info.id } : {}),
            ...noteMeta
          },
      includeNote
    )
    let promoted
    try {
      promoted = await window.api.promoteInfoResolve({
        id: result.id,
        url: info.webpage_url || result.url,
        title: result.requestedTitle || info.title || filenameFromUrl(result.url),
        format: selectedFormat,
        quality: selectedQuality,
        thumbnail: info.thumbnail,
        duration: info.duration,
        metadata
      })
    } catch (error) {
      setErrorMsg(ipcErrorMessage(error, 'Could not add this item to the download queue'))
      return false
    }
    if (promoted?.error) {
      setErrorMsg(promoted.error)
      return false
    }
    readyResultsRef.current.delete(result.id)
    removeReadyId(result.id)
    return true
  }, [removeReadyId, settings.defaultVideoQuality, siteDefaults])

  const handleResolveResult = useCallback((raw: unknown) => {
    if (!raw || typeof raw !== 'object') return
    const result = raw as InfoResolveResult
    if (!result.id || typeof result.url !== 'string') return
    if (pendingResolverIdRef.current === result.id || collectionResolverIdRef.current === result.id) return
    if (consumedProfileResultsRef.current.has(result.id)) return
    if (result.error) {
      setErrorMsg(result.error)
      return
    }
    if (result.data === undefined) return

    if (douyinProfileUrlFromInfo(result.data)) {
      readyResultsRef.current.set(result.id, result)
      if (!readyOrderRef.current.includes(result.id)) readyOrderRef.current.push(result.id)
      refreshDialogQueueCount()
      advanceDialogQueue()
      return
    }

    const rawInfo = result.data as Record<string, unknown>
    const entries = rawInfo?.entries as unknown[] | undefined
    if (Array.isArray(entries) && entries.length > 1) {
      readyResultsRef.current.set(result.id, result)
      if (result.autoStart && !dialogOpenRef.current) {
        collectionResolverIdRef.current = result.id
        setCollectionPickerUrl(result.url.trim())
        setShowCollectionPicker(true)
        dialogOpenRef.current = true
      } else if (!readyOrderRef.current.includes(result.id)) {
        readyOrderRef.current.push(result.id)
        refreshDialogQueueCount()
        advanceDialogQueue()
      }
      return
    }

    if (!shouldPromptFormatDialog({ autoStart: result.autoStart })) {
      if (promotionInFlightRef.current.has(result.id)) return
      promotionInFlightRef.current.add(result.id)
      void promoteResolvedInfo(result, undefined, undefined, false).finally(() => promotionInFlightRef.current.delete(result.id))
      return
    }
    readyResultsRef.current.set(result.id, result)
    if (!readyOrderRef.current.includes(result.id)) readyOrderRef.current.push(result.id)
    refreshDialogQueueCount()
    advanceDialogQueue()
  }, [advanceDialogQueue, promoteResolvedInfo, refreshDialogQueueCount])

  const handleResolveResultRef = useRef(handleResolveResult)
  handleResolveResultRef.current = handleResolveResult

  useEffect(() => {
    if (!window.api?.onInfoResolveResult) return
    const unsubscribe = window.api.onInfoResolveResult((raw: unknown) => {
      handleResolveResultRef.current(raw)
    })
    void window.api.getInfoResolveResults?.().then((response) => {
      const results = (response as { data?: unknown[] })?.data
      if (Array.isArray(results)) results.forEach((raw) => handleResolveResultRef.current(raw))
    }).catch(() => undefined)
    return unsubscribe
  }, [])

  const selectReadyResolve = useCallback((id: string) => {
    if (dialogOpenRef.current) return
    if (openReadyResult(id)) return
    void window.api.ensureInfoResolveReady(id).then((result) => {
      if (!result.ok) { setErrorMsg(result.error || t('ui.loadFailed')); return }
      if (result.data) {
        readyResultsRef.current.set(id, result.data)
        if (!openReadyResult(id) && !readyOrderRef.current.includes(id)) {
          readyOrderRef.current.push(id)
          refreshDialogQueueCount()
        }
      }
    }).catch((error: unknown) => setErrorMsg(ipcErrorMessage(error, t('ui.loadFailed'))))
  }, [openReadyResult, refreshDialogQueueCount, t])

  const applyAdmitResponse = useCallback((response: AdmitResponse | undefined) => {
    if (response?.error) {
      setErrorMsg(response.error)
      setQueueNotice(null)
      return
    }
    setErrorMsg('')
    const task = taskFromAdmit(response?.data)
    if (task.id) {
      setFocusTaskId(task.id)
      setFocusNonce((value) => value + 1)
    }
    if (response?.notice?.message) {
      setQueueNotice({
        ...response.notice,
        taskId: task.id,
        filePath: task.filePath
      })
    } else {
      setQueueNotice(null)
    }
    if (response?.notice?.actions.includes('select-format') && task.id) {
      selectReadyResolve(task.id)
    }
  }, [selectReadyResolve])

  useEffect(() => {
    if (!window.api?.onQueueAdmission || window.location.hash === '#/compact') return
    return window.api.onQueueAdmission((payload) => applyAdmitResponse(payload))
  }, [applyAdmitResponse])

  const handleUrl = useCallback(async (rawUrl: string, meta?: UrlMeta) => {
    if (!window.api) {
      setErrorMsg(t('url.apiUnavailable'))
      return
    }
    const url = rawUrl.trim()
    if (!url) return

    try {
    // Extension passes mediaType for raw CDN URLs that do not match isMediaUrl
    // (for example Douyin tos paths without ".mp4"). These remain immediate
    // direct-media downloads and do not need an info placeholder.
    const extensionDirectTypes = ['mp4', 'hls', 'webm', 'flv', 'jpeg', 'mp3'] as const
    const fromExtension =
      !!meta?.type &&
      (extensionDirectTypes as readonly string[]).includes(meta.type) &&
      /^https?:\/\//i.test(url)
    if ((isMediaUrl(url) || fromExtension) && !isYouTubeUrl(url)) {
      const rule = siteDefaults(url)
      const response = await window.api.startDownload({
        url,
        title: meta?.title || filenameFromUrl(url),
        format: rule?.format === 'audio' ? 'mp3' : 'video',
        quality: meta?.quality || rule?.quality || settings.defaultVideoQuality,
        referer: meta?.referer,
        customHeaders: meta?.headers,
        mediaType: meta?.type,
        forceNew: meta?.forceNew
      })
      applyAdmitResponse(response)
      return
    }

    const profileUrl = normalizeDouyinProfileUrl(url)
    if (!meta?.forceNew && profileUrl) {
      if (dialogOpenRef.current) {
        const queuedId = `__queued_picker_:${++queuedDirectPickerSeqRef.current}`
        readyResultsRef.current.set(queuedId, {
          id: queuedId,
          url: profileUrl,
          autoStart: false,
          data: { douyinProfileUrl: profileUrl }
        })
        readyOrderRef.current.push(queuedId)
        refreshDialogQueueCount()
        return
      }
      setErrorMsg('')
      setDouyinProfileUrl(profileUrl)
      setShowDouyinProfilePicker(true)
      dialogOpenRef.current = true
      return
    }

    if (!meta?.forceNew && shouldOpenCollectionPicker(url)) {
      if (dialogOpenRef.current) {
        const queuedId = `__queued_picker_:${++queuedDirectPickerSeqRef.current}`
        readyResultsRef.current.set(queuedId, {
          id: queuedId,
          url,
          autoStart: false,
          data: { entries: [null, null] }
        })
        readyOrderRef.current.push(queuedId)
        refreshDialogQueueCount()
        return
      }
      collectionResolverIdRef.current = null
      setCollectionPickerUrl(url)
      setShowCollectionPicker(true)
      dialogOpenRef.current = true
      return
    }

    const rule = siteDefaults(url)
    const response = await window.api.startInfoResolve({
      url,
      title: meta?.title,
      format: rule?.format === 'audio' ? 'mp3' : 'video',
      quality: meta?.quality || rule?.quality || settings.defaultVideoQuality,
      metadata: {
        resolveAutoStart: meta?.autoStart ?? !settings.showFormatDialog,
        ...(meta?.type ? { mediaType: meta.type } : {}),
        ...(meta?.skipAdoptExisting ? { skipAdoptExisting: true } : {})
      },
      referer: meta?.referer,
      customHeaders: meta?.headers,
      forceNew: meta?.forceNew
    })
    applyAdmitResponse(response)
    } catch (error) {
      setErrorMsg(ipcErrorMessage(error, 'Could not add this URL to the download queue'))
    }
  }, [applyAdmitResponse, settings.defaultVideoQuality, settings.showFormatDialog, siteDefaults, t])

  const downloadAgain = useCallback(async (download: Pick<Download, 'id'>) => {
    if (!window.api?.downloadAgain) return
    try {
      applyAdmitResponse(await window.api.downloadAgain(download.id))
    } catch (error) {
      setErrorMsg(ipcErrorMessage(error, 'Could not retry this download'))
    }
  }, [applyAdmitResponse])

  const applyBulkNotice = useCallback((notice?: QueueNotice | null, focusId?: string) => {
    if (focusId) {
      setFocusTaskId(focusId)
      setFocusNonce((value) => value + 1)
    }
    if (notice?.message) {
      setErrorMsg('')
      setQueueNotice(notice)
      return
    }
    setQueueNotice(null)
  }, [])

  const completeCollection = useCallback((notice?: QueueNotice | null, focusId?: string) => {
    applyBulkNotice(notice, focusId)
    const id = collectionResolverIdRef.current
    if (!id || id.startsWith('__queued_picker_:')) return
    void window.api.deleteTasks([id]).catch((error: unknown) => {
      setErrorMsg(ipcErrorMessage(error, 'Could not remove the resolved collection from the queue'))
    })
  }, [applyBulkNotice])

  const clearQueueNotice = useCallback(() => setQueueNotice(null), [])

  const handlePaste = useCallback(async () => {
    if (!window.api) return
    try {
      const text = await window.api.readClipboard()
      const url = extractUrlFromClipboard(text)
      if (!url) {
        if (text.trim()) setErrorMsg(t('url.noLinkInClipboard'))
        return
      }
      await handleUrl(url)
    } catch (error) {
      setErrorMsg(ipcErrorMessage(error, 'Could not read from clipboard'))
    }
  }, [handleUrl, t])

  const handleExternalUrl = useCallback(async (rawUrl: string) => {
    let url = rawUrl
    let meta: UrlMeta | undefined

    if (url.startsWith('ytdl://') || url.startsWith('vdownload://')) {
      try {
        const parsed = new URL(url)
        if (parsed.hostname === 'wake' || parsed.hostname === 'open') return
        url = parsed.searchParams.get('url') || ''
        const type = parsed.searchParams.get('type') || undefined
        const quality = parsed.searchParams.get('quality') || undefined
        const autoStart = parsed.searchParams.get('autoStart') === '1' ? true : undefined
        const referer = parsed.searchParams.get('referer') || undefined
        const title = parsed.searchParams.get('title') || undefined
        const headersStr = parsed.searchParams.get('headers')
        const headers = headersStr ? JSON.parse(headersStr) : undefined
        if (type || quality || autoStart || referer || title || headers) meta = { type, quality, autoStart, referer, title, headers }
      } catch {
        return
      }
    }

    if (url) await handleUrl(url, meta)
  }, [handleUrl])

  return {
    // Kept in the return shape for callers that still consume the old hook
    // contract. Ordinary resolution no longer toggles this global overlay.
    loading: false,
    loadingPhase: '' as LoadingPhase,
    errorMsg,
    queueNotice,
    focusTaskId,
    focusNonce,
    showFormatDialog,
    showDouyinProfilePicker,
    douyinProfileUrl,
    showCollectionPicker,
    collectionPickerUrl,
    pendingVideoInfo,
    pendingResolverId,
    pendingEntries,
    pendingPlaylistMeta,
    queueCount: dialogQueueCount,
    handleUrl,
    handlePaste,
    handleExternalUrl,
    downloadAgain,
    applyBulkNotice,
    completeCollection,
    clearQueueNotice,
    clearPending,
    clearQueue,
    selectReadyResolve,
    setShowFormatDialog,
    closeDouyinProfilePicker,
    closeCollectionPicker
  }
}
