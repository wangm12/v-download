import { useEffect, useRef, useState, type ReactNode } from 'react'
import { AnimatedList } from './reactbits/AnimatedList'

const ROW_HEIGHT = 80
const OVERSCAN = 8

export function PickerList<T>({ items, getKey, children, label }: {
  items: T[]
  getKey: (item: T) => string
  children: (item: T) => ReactNode
  label: string
}) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const [scrollTop, setScrollTop] = useState(0)
  const [height, setHeight] = useState(360)
  const windowed = items.length > 60
  useEffect(() => {
    const element = scrollRef.current
    if (!element || !windowed) return
    const resize = new ResizeObserver(() => setHeight(element.clientHeight))
    resize.observe(element)
    setHeight(element.clientHeight)
    setScrollTop(element.scrollTop)
    return () => resize.disconnect()
  }, [windowed])

  const first = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN)
  const end = Math.min(items.length, Math.ceil((scrollTop + height) / ROW_HEIGHT) + OVERSCAN)
  return <div ref={scrollRef} aria-label={label} className="min-h-0 flex-1 overflow-y-auto"
    onScroll={windowed ? (event) => setScrollTop(event.currentTarget.scrollTop) : undefined}>
    {windowed ? <div style={{ paddingTop: first * ROW_HEIGHT, paddingBottom: (items.length - end) * ROW_HEIGHT }}>
      {items.slice(first, end).map((item) => <div key={getKey(item)} style={{ height: ROW_HEIGHT }}>{children(item)}</div>)}
    </div> : <AnimatedList items={items} getKey={getKey}>{children}</AnimatedList>}
  </div>
}
