import { memo, useLayoutEffect, useRef, useState } from 'react'
import { normalizeThumbnailUrl } from '@/utils/thumbnail'
import { requestCachedThumbnail } from '@/utils/thumbnailRequestQueue'

interface ThumbnailImageProps {
  src: string | null | undefined
  referer?: string
  taskId?: string
  alt?: string
  className?: string
  placeholderClassName?: string
}

function cleanHttpReferer(referer?: string): string | undefined {
  const trimmed = (referer ?? '').trim()
  if (!trimmed) return undefined
  return /^https?:\/\//i.test(trimmed) ? trimmed : undefined
}

export const ThumbnailImage = memo(function ThumbnailImage({
  src,
  referer,
  taskId,
  alt = '',
  className = 'w-full h-full object-cover',
  placeholderClassName = 'w-full h-full bg-gradient-to-br from-elevated to-surface'
}: ThumbnailImageProps) {
  const normalized = normalizeThumbnailUrl(src)
  const validReferer = cleanHttpReferer(referer)
  const requestKey = `${normalized}\n${validReferer || ''}\n${taskId || ''}`
  const currentRequestKeyRef = useRef(requestKey)
  const proxyRequestControllerRef = useRef<AbortController | null>(null)
  useLayoutEffect(() => {
    currentRequestKeyRef.current = requestKey
  }, [requestKey])
  useLayoutEffect(() => {
    const controller = new AbortController()
    proxyRequestControllerRef.current = controller
    return () => {
      controller.abort()
      if (proxyRequestControllerRef.current === controller) proxyRequestControllerRef.current = null
    }
  }, [requestKey])
  const [resolvedState, setResolvedState] = useState({ key: requestKey, src: normalized })
  const [proxyAttemptState, setProxyAttemptState] = useState({ key: requestKey, tried: false })
  const resolved = resolvedState.key === requestKey ? resolvedState.src : normalized
  const proxyTried = proxyAttemptState.key === requestKey && proxyAttemptState.tried

  const tryProxy = async (key: string) => {
    if (currentRequestKeyRef.current !== key || proxyTried) return
    setProxyAttemptState({ key, tried: true })

    if (!normalized) {
      setResolvedState({ key, src: '' })
      return
    }

    let nextSrc: string | null = null
    try {
      if (taskId && window.api?.repairTaskThumbnail) {
        const res = await requestCachedThumbnail(
          `repair:${taskId}:${normalized}`,
          async () => {
            const repaired = await window.api.repairTaskThumbnail(taskId)
            return repaired?.data || null
          },
          proxyRequestControllerRef.current?.signal
        )
        if (res) nextSrc = res
      }

      if (
        !nextSrc &&
        !normalized.startsWith('data:') &&
        !normalized.startsWith('vdl-thumb:') &&
        window.api?.fetchThumbnailDataUrl
      ) {
        nextSrc = await requestCachedThumbnail(
          `proxy:${normalized}\n${validReferer || ''}`,
          async () => {
            const res = await window.api.fetchThumbnailDataUrl(normalized, validReferer)
            return res?.data || null
          },
          proxyRequestControllerRef.current?.signal
        )
      }
    } catch {
      nextSrc = null
    }

    if (currentRequestKeyRef.current === key) {
      setResolvedState({ key, src: nextSrc || '' })
    }
  }

  if (!resolved) {
    return <div className={placeholderClassName} />
  }

  return (
    <img
      src={resolved}
      alt={alt}
      className={className}
      loading="lazy"
      decoding="async"
      onError={() => {
        if (currentRequestKeyRef.current !== requestKey) return
        if (!proxyTried) void tryProxy(requestKey)
        else setResolvedState({ key: requestKey, src: '' })
      }}
    />
  )
})
