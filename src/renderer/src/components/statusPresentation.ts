import type { TFunction } from 'i18next'
import type { Download, DownloadStatus } from '../types'

export type StatusTone = 'neutral' | 'accent' | 'success' | 'warning' | 'error'

export function getStatusTone(status: DownloadStatus): StatusTone {
  switch (status) {
    case 'complete':
      return 'success'
    case 'downloading':
    case 'resolving':
    case 'ready':
      return 'accent'
    case 'paused':
    case 'interrupted':
      return 'warning'
    case 'error':
      return 'error'
    case 'queued':
    case 'cancelled':
    default:
      return 'neutral'
  }
}

export function getStatusLabel(status: DownloadStatus): string {
  switch (status) {
    case 'complete':
      return 'status.complete'
    case 'downloading':
      return 'status.downloading'
    case 'resolving':
      return 'status.resolving'
    case 'ready':
      return 'status.ready'
    case 'queued':
      return 'status.queued'
    case 'paused':
      return 'status.paused'
    case 'error':
      return 'status.error'
    case 'interrupted':
      return 'status.interrupted'
    case 'cancelled':
      return 'status.cancelled'
    default:
      return status
  }
}

export function getCollectionStatus(input: {
  hasErrors: boolean
  remainingCount: number
  hasActiveItems: boolean
}): { label: 'status.needsAttention' | 'status.complete' | 'status.inProgress' | 'status.queued'; tone: StatusTone } {
  if (input.hasErrors) return { label: 'status.needsAttention', tone: 'warning' }
  if (input.remainingCount === 0) return { label: 'status.complete', tone: 'success' }
  if (input.hasActiveItems) return { label: 'status.inProgress', tone: 'accent' }
  return { label: 'status.queued', tone: 'neutral' }
}

export function indeterminatePhase(phase: string | null): phase is 'live' | 'live-uncontrolled' | 'indeterminate' {
  return phase === 'live' || phase === 'live-uncontrolled' || phase === 'indeterminate'
}

export function requestedQualityLabel(download: Download, t: TFunction): string {
  const { format, quality, selection } = download
  const audio = selection?.target === 'audio' || ['audio', 'mp3', 'm4a', 'opus'].includes(format)
  if (audio) {
    const bitrate = selection?.audioBitrate || quality
    if (bitrate === 'best') return t('plans.best')
    return /^\d+$/.test(String(bitrate)) ? `${bitrate} kbps` : String(bitrate || '')
  }
  const limit = selection?.maxHeight ?? quality
  if (limit === 'best') return t('status.bestAvailable')
  return /^\d+$/.test(String(limit)) ? t('status.limit', { quality: limit }) : String(limit)
}
