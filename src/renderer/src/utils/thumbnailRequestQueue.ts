type ThumbnailFetcher = () => Promise<string | null>

const MAX_CONCURRENT_REQUESTS = 3
const MAX_CACHE_ENTRIES = 256
const MAX_CACHE_BYTES = 16 * 1024 * 1024
const FAILURE_TTL_MS = 30_000
const SUCCESS_TTL_MS = 10 * 60_000

type CacheEntry = {
  value: string | null
  bytes: number
  expiresAt: number
}

type QueueJob = {
  key: string
  fetcher: ThumbnailFetcher
  consumers: Set<ThumbnailConsumer>
  started: boolean
  settled: boolean
}

type ThumbnailConsumer = {
  resolve: (value: string | null) => void
  signal?: AbortSignal
  onAbort?: () => void
}

const cache = new Map<string, CacheEntry>()
let totalCacheBytes = 0
const pending = new Map<string, QueueJob>()
const queue: QueueJob[] = []
let activeRequests = 0

function deleteCacheEntry(key: string): void {
  const existing = cache.get(key)
  if (!existing) return
  totalCacheBytes = Math.max(0, totalCacheBytes - existing.bytes)
  cache.delete(key)
}

function sweepExpiredCache(now: number): void {
  for (const [key, entry] of cache.entries()) {
    if (entry.expiresAt <= now) {
      deleteCacheEntry(key)
    }
  }
}

function remember(key: string, value: string | null): void {
  const now = Date.now()
  sweepExpiredCache(now)
  deleteCacheEntry(key)
  const bytes = value ? value.length * 2 : 0
  if (bytes > MAX_CACHE_BYTES) return
  while ((cache.size >= MAX_CACHE_ENTRIES || totalCacheBytes + bytes > MAX_CACHE_BYTES) && cache.size > 0) {
    const oldest = cache.keys().next().value
    if (!oldest) break
    deleteCacheEntry(oldest)
  }
  cache.set(key, {
    value,
    bytes,
    expiresAt: now + (value ? SUCCESS_TTL_MS : FAILURE_TTL_MS)
  })
  totalCacheBytes += bytes
}

function settle(job: QueueJob, value: string | null): void {
  if (job.settled) return
  job.settled = true
  if (pending.get(job.key) === job) pending.delete(job.key)
  if (value || job.consumers.size > 0) remember(job.key, value)
  const consumers = [...job.consumers]
  job.consumers.clear()
  for (const consumer of consumers) {
    if (consumer.signal && consumer.onAbort) consumer.signal.removeEventListener('abort', consumer.onAbort)
    consumer.resolve(value)
  }
}

function pump(): void {
  while (activeRequests < MAX_CONCURRENT_REQUESTS && queue.length > 0) {
    const job = queue.shift()!
    if (pending.get(job.key) !== job || job.consumers.size === 0) continue
    job.started = true
    activeRequests += 1
    Promise.resolve()
      .then(job.fetcher)
      .then((value) => {
        const normalized = typeof value === 'string' && value ? value : null
        settle(job, normalized)
      })
      .catch(() => settle(job, null))
      .finally(() => {
        activeRequests -= 1
        if (pending.get(job.key) === job) pending.delete(job.key)
        pump()
      })
  }
}

export function requestCachedThumbnail(
  key: string,
  fetcher: ThumbnailFetcher,
  signal?: AbortSignal
): Promise<string | null> {
  const normalizedKey = key.trim()
  if (!normalizedKey || signal?.aborted) return Promise.resolve(null)

  const now = Date.now()
  const cached = cache.get(normalizedKey)
  if (cached) {
    if (cached.expiresAt > now) {
      cache.delete(normalizedKey)
      cache.set(normalizedKey, cached)
      return Promise.resolve(cached.value)
    }
    deleteCacheEntry(normalizedKey)
  }
  if (cache.size > 64) sweepExpiredCache(now)

  let job = pending.get(normalizedKey)
  if (!job) {
    job = { key: normalizedKey, fetcher, consumers: new Set(), started: false, settled: false }
    pending.set(normalizedKey, job)
    queue.push(job)
  }
  const promise = new Promise<string | null>((resolve) => {
    const consumer: ThumbnailConsumer = { resolve, signal }
    if (signal) {
      consumer.onAbort = () => {
        if (!job?.consumers.delete(consumer)) return
        resolve(null)
        if (!job.started && job.consumers.size === 0) {
          pending.delete(job.key)
          const index = queue.indexOf(job)
          if (index >= 0) queue.splice(index, 1)
        }
      }
      signal.addEventListener('abort', consumer.onAbort, { once: true })
    }
    job!.consumers.add(consumer)
  })
  pump()
  return promise
}
