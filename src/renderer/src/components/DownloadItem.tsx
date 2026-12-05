import { FinishRecordingButton } from './FinishRecordingButton'
import { memo } from 'react'
import { X, FolderOpen, Trash2, Play, RotateCcw, Pause, Loader2, Download as DownloadAgainIcon } from 'lucide-react'
import type { Download } from '@/types'
import { useDownloadActions } from '@/contexts/DownloadActionsContext'
import { ActionButton } from './ActionButton'
import { formatDuration } from '@/utils/format'
import { cn } from '@/lib/cn'
import { ThumbnailImage } from './ThumbnailImage'
import { StatusPill } from './ui'
import { ActionMenu } from './ui/ActionMenu'
import { revealFolderLabel } from './downloadInspectorPresentation'
import { getStatusTone, indeterminatePhase, requestedQualityLabel } from './statusPresentation'
import { useTranslation } from 'react-i18next'
import type { SelectionModifiers } from '@/utils/selection'

const folderActionLabel = revealFolderLabel(typeof window !== 'undefined' ? window.api?.platform : undefined)

interface DownloadItemProps {
  download: Download
  selected?: boolean
  onSelect?: (id: string, modifiers?: SelectionModifiers) => void
  onSelectReadyResolve?: (id: string) => void
}

export const DownloadItem = memo(function DownloadItem({ download, selected = false, onSelect, onSelectReadyResolve }: DownloadItemProps) {
  const { t } = useTranslation()
  const actions = useDownloadActions()
  const { id, title, format, status, progress, speed, eta, phase, thumbnail, duration, channel, error, url } = download

  const formatLabel = format === 'video' ? t('format.video') : format === 'audio' ? t('format.audio') : format
  const qualityLabel = requestedQualityLabel(download, t)
  const metadataParts = [channel, formatLabel, qualityLabel, duration ? formatDuration(duration) : ''].filter(Boolean)
  const metadata = metadataParts.join(' · ')
  const isResolverPlaceholder = /^resolving(?:…|\.\.\.)?$/i.test(title.trim())
  let sourceLabel = t('inspector.sourcePage')
  try {
    sourceLabel = new URL(url).hostname.replace(/^www\./i, '') || sourceLabel
  } catch {
    /* Keep a concise fallback title for malformed legacy rows. */
  }
  const displayTitle = isResolverPlaceholder
    ? status === 'error'
      ? t('queue.resolveFailed', { source: sourceLabel })
      : status === 'ready'
        ? t('queue.readyNamed', { source: sourceLabel })
        : t('queue.resolvingNamed', { source: sourceLabel })
    : title

  const statusContent = () => {
    switch (status) {
      case 'downloading': {
        const phaseLabel =
          indeterminatePhase(phase) ? t(`status.${phase}`) :
          phase === 'retrying' ? t('status.retrying') :
          phase === 'audio' ? t('status.audio') :
          phase === 'merging' ? t('status.merging') :
          phase === 'transcoding' ? t('status.transcoding') :
          phase === 'video' ? t('status.video') : ''
        const leftParts: string[] = []
        if (phaseLabel) leftParts.push(phaseLabel)
        if (phase !== 'retrying' && !indeterminatePhase(phase)) leftParts.push(progress < 1 ? t('queue.starting') : `${Math.round(progress)}%`)
        if (download.totalSize) leftParts.push(download.totalSize)
        if (speed) leftParts.push(speed)

        const showEta = eta && eta !== '00:00' && eta !== '0:00'
        const isMerging = phase === 'merging' || phase === 'transcoding'

        return (
          <div className="flex flex-col gap-1 w-full min-w-0 self-stretch">
            {!indeterminatePhase(phase) && <div className="h-1 w-full rounded-full bg-control overflow-hidden">
              <div
                className={cn(
                  'h-full rounded-full transition-all duration-300',
                  isMerging ? 'bg-progress-muted' : 'bg-progress'
                )}
                style={{ width: `${isMerging ? 100 : progress}%` }}
              />
            </div>}
            <div className="flex items-center text-xs text-muted-foreground">
              <span className="tabular-nums">{leftParts.join(' · ')}</span>
              {showEta && <span className="ml-auto tabular-nums">{t('queue.eta', { eta })}</span>}
            </div>
          </div>
        )
      }
      case 'complete':
        return <StatusPill tone={getStatusTone('complete')}>{t('status.complete')}</StatusPill>
      case 'resolving':
        return (
          <StatusPill tone={getStatusTone('resolving')}>
            <Loader2 className="h-3 w-3 animate-spin" aria-hidden />
            {t('status.resolving')}
          </StatusPill>
        )
      case 'ready':
        return <StatusPill tone={getStatusTone('ready')}>{t('status.ready')}</StatusPill>
      case 'queued':
        return <StatusPill tone={getStatusTone('queued')}>{t('status.queued')}</StatusPill>
      case 'paused':
        return (
          <StatusPill tone={getStatusTone('paused')}>
            {t('status.paused')} · {Math.round(progress)}%
          </StatusPill>
        )
      case 'error':
        return (
          <span title={error || t('status.error')} className="max-w-full min-w-0">
            <StatusPill tone={getStatusTone('error')} className="max-w-full min-w-0">
              <span className="truncate">{t(download.error_code === 'STORAGE_UNAVAILABLE' ? 'status.storageError' : 'status.error')}</span>
            </StatusPill>
          </span>
        )
      case 'interrupted':
        return <StatusPill tone={getStatusTone('interrupted')}>{t('status.interrupted')}</StatusPill>
      case 'cancelled':
        return <StatusPill tone={getStatusTone('cancelled')}>{t('status.cancelled')}</StatusPill>
      default:
        return null
    }
  }

  return (
    <div
      role="button"
      tabIndex={0}
      data-selected={selected}
      data-attention={status === 'error' || status === 'interrupted' ? 'true' : undefined}
      aria-pressed={selected}
      aria-selected={selected}
      onClick={(event) => onSelect?.(id, event)}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          onSelect?.(id)
        }
      }}
      className={cn(
        'v-list-row min-h-[98px] flex items-center gap-4 px-4 py-3 rounded-lg mx-1 transition-colors cursor-default focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-border-focus [content-visibility:auto] [contain-intrinsic-size:98px]',
        (status === 'error' || status === 'interrupted') && 'border border-dashed border-border-strong',
        selected
          ? 'text-foreground'
          : 'text-foreground'
      )}
      style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
      onDoubleClick={(e) => {
        e.stopPropagation()
        if (status === 'complete' && download.file_path) actions.openFile(download.file_path)
      }}
    >
      <div className="flex-shrink-0 relative w-[106px] h-[60px] rounded-lg overflow-hidden bg-surface ring-1 ring-inset ring-divider-subtle">
        <ThumbnailImage src={thumbnail} referer={url || undefined} taskId={id} />
        <div className="absolute inset-0 flex items-center justify-center bg-black/25">
          <Play className="w-6 h-6 text-white/90" fill="currentColor" />
        </div>
      </div>

      <div className="flex-1 min-w-0 flex flex-col gap-1 items-start">
        <p className="text-sm font-semibold text-foreground truncate w-full">{displayTitle}</p>
        {metadata && <p className="text-xs text-muted-foreground truncate w-full">{metadata}</p>}
        {statusContent()}
      </div>

      <div className="flex-shrink-0 flex items-center gap-1" onClick={(e) => e.stopPropagation()}>
        {status === 'downloading' && phase === 'live' && <FinishRecordingButton id={id} compact />}
        {status === 'downloading' && (
          <>
            <ActionButton icon={Pause} title={t(phase === 'live' || phase === 'live-uncontrolled' ? 'status.livePause' : 'queue.pause')} onClick={() => actions.pause(id)} />
          </>
        )}
        {status === 'paused' && (
          <>
            <ActionButton icon={Play} title={t('queue.resume')} onClick={() => actions.retry(id)} />
          </>
        )}
        {status === 'complete' && (
          <>
            {download.file_path && (
              <ActionButton icon={FolderOpen} title={t(folderActionLabel === 'Reveal in Finder' ? 'inspector.revealFinder' : 'inspector.revealFolder')} onClick={() => actions.openFolder(download.file_path!)} />
            )}
            <ActionMenu actions={[
              { label: t('queue.downloadAgain'), icon: <DownloadAgainIcon className="h-4 w-4" />, onSelect: () => actions.downloadAgain(download) },
              { label: t('queue.removeFromList'), icon: <Trash2 className="h-4 w-4" />, onSelect: () => actions.remove(id), destructive: true }
            ]} />
          </>
        )}
        {status === 'queued' && (
          <ActionButton icon={X} title={t('common.cancel')} onClick={() => actions.cancel(id)} />
        )}
        {status === 'resolving' && (
          <ActionButton icon={X} title={t('queue.cancelResolving')} onClick={() => actions.cancel(id)} />
        )}
        {status === 'ready' && (
          <>
            <button
              type="button"
              className="rounded-md bg-action px-2.5 py-1.5 text-[11px] font-semibold text-action-fg hover:bg-action-hover transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-focus"
              onClick={() => onSelectReadyResolve?.(id)}
            >
              {t('queue.selectFormat')}
            </button>
          </>
        )}
        {(status === 'interrupted' || status === 'error' || status === 'cancelled') && (
          <>
            <ActionButton icon={RotateCcw} title={t('common.retry')} onClick={() => actions.retry(id)} />
          </>
        )}
        {['downloading', 'paused', 'ready', 'interrupted', 'error', 'cancelled'].includes(status) && <ActionMenu actions={[
          { label: t(['downloading', 'paused'].includes(status) ? 'queue.deleteWithFiles' : 'queue.removeFromList'), icon: <Trash2 className="h-4 w-4" />, onSelect: () => ['downloading', 'paused'].includes(status) ? actions.removeWithFiles(id) : actions.remove(id), destructive: true }
        ]} />}
      </div>
    </div>
  )
})
