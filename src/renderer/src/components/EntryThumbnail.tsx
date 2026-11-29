import { useEffect, useRef, useState } from 'react'
import { ThumbnailImage } from './ThumbnailImage'
import { requestCachedThumbnail } from '@/utils/thumbnailRequestQueue'

interface EntryThumbnailProps {
  pageUrl: string
  thumbnail?: string
  referer?: string
}

const visibilityListeners = new Map<Element, () => void>()
let sharedObserver: IntersectionObserver | null = null

function observeElementOnceVisible(element: Element, onVisible: () => void): () => void {
  if (typeof IntersectionObserver === 'undefined') {
    onVisible()
    return () => {}
  }
  if (!sharedObserver) {
    sharedObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue
          const cb = visibilityListeners.get(entry.target)
          if (cb) {
            visibilityListeners.delete(entry.target)
            sharedObserver?.unobserve(entry.target)
            cb()
          }
        }
      },
      { rootMargin: '160px' }
    )
  }
  visibilityListeners.set(element, onVisible)
  sharedObserver.observe(element)
  return () => {
    visibilityListeners.delete(element)
    sharedObserver?.unobserve(element)
  }
}

/** Row cover — uses list thumbnail when present, otherwise fetches per page URL (Bilibili flat list). */
export function EntryThumbnail({ pageUrl, thumbnail, referer }: EntryThumbnailProps) {
  const requestKey = `${pageUrl}\n${thumbnail ?? ''}`
  const containerRef = useRef<HTMLDivElement>(null)
  const [hasEnteredView, setHasEnteredView] = useState(false)
  const [resolvedState, setResolvedState] = useState<{ key: string; src: string; failed?: boolean }>({
    key: requestKey,
    src: thumbnail ?? ''
  })
  const resolved = resolvedState.key === requestKey ? resolvedState.src : thumbnail ?? ''
  const alreadyFailed = resolvedState.key === requestKey && resolvedState.failed === true

  useEffect(() => {
    const element = containerRef.current
    if (!element || thumbnail) return
    return observeElementOnceVisible(element, () => setHasEnteredView(true))
  }, [requestKey, thumbnail])

  useEffect(() => {
    if (thumbnail) {
      setResolvedState({ key: requestKey, src: thumbnail })
      return
    }
    if (!hasEnteredView || resolved || alreadyFailed) return
    let cancelled = false
    const controller = new AbortController()
    ;(async () => {
      try {
        if (!window.api?.getEntryThumbnail) {
          if (!cancelled) setResolvedState({ key: requestKey, src: '', failed: true })
          return
        }
        const value = await requestCachedThumbnail(
          `entry:${pageUrl}`,
          async () => {
            const res = await window.api.getEntryThumbnail(pageUrl)
            return res?.data || null
          },
          controller.signal
        )
        if (!cancelled) {
          setResolvedState(
            value ? { key: requestKey, src: value } : { key: requestKey, src: '', failed: true }
          )
        }
      } catch {
        if (!cancelled) setResolvedState({ key: requestKey, src: '', failed: true })
      }
    })()
    return () => {
      cancelled = true
      controller.abort()
    }
  }, [pageUrl, requestKey, thumbnail, hasEnteredView, resolved, alreadyFailed])

  return (
    <div ref={containerRef} className="w-full h-full">
      <ThumbnailImage src={resolved} referer={(referer || pageUrl) || undefined} />
    </div>
  )
}
