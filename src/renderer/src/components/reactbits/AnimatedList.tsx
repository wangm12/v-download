import type { ReactNode } from 'react'
import { cn } from '@/lib/cn'

interface AnimatedListProps<T> {
  items: T[]
  getKey: (item: T, index: number) => string
  children: (item: T, index: number) => ReactNode
  animate?: boolean
  className?: string
}

/**
 * Local, dependency-free Animated List primitive. It follows the same
 * source-owned approach as React Bits while keeping the large queue free of
 * an animation runtime and layout work.
 */
export function AnimatedList<T>({
  items,
  getKey,
  children,
  animate = true,
  className
}: AnimatedListProps<T>) {
  return (
    <div className={cn('v-animated-list', className)}>
      {items.map((item, index) => (
        <div
          key={getKey(item, index)}
          className={animate && index < 12 ? 'v-animated-list-item' : undefined}
          style={animate && index < 12 ? { animationDelay: `${index * 8}ms` } : undefined}
        >
          {children(item, index)}
        </div>
      ))}
    </div>
  )
}
