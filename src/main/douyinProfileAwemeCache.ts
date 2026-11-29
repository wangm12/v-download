/**
 * In-memory cache of raw aweme items from profile aweme/post listing.
 * Profile downloads reuse this instead of per-video aweme/detail calls.
 */
const MAX_CACHE_ENTRIES = 10_000
const MAX_CACHE_BYTES = 32 * 1024 * 1024
const CACHE_TTL_MS = 60 * 60 * 1000
const cache = new Map<string, { item: Record<string, unknown>; bytes: number; expiresAt: number }>()
let totalCacheBytes = 0

function deleteCacheKey(id: string): void {
  const existing = cache.get(id)
  if (!existing) return
  totalCacheBytes = Math.max(0, totalCacheBytes - existing.bytes)
  cache.delete(id)
}

function estimateBytes(item: Record<string, unknown>): number {
  try {
    return JSON.stringify(item).length * 2
  } catch {
    return 16 * 1024
  }
}

function pruneExpired(now = Date.now()): void {
  for (const [id, entry] of cache) {
    if (entry.expiresAt <= now) deleteCacheKey(id)
  }
}

export function cacheProfileAwemeItems(items: Record<string, unknown>[]): void {
  const now = Date.now()
  pruneExpired(now)
  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    const id = String(item.aweme_id ?? (item as { awemeId?: string }).awemeId ?? '').trim()
    if (!/^\d{10,}$/.test(id)) continue
    const bytes = estimateBytes(item)
    if (bytes > MAX_CACHE_BYTES) continue
    deleteCacheKey(id)
    cache.set(id, { item, bytes, expiresAt: now + CACHE_TTL_MS })
    totalCacheBytes += bytes
    while ((cache.size > MAX_CACHE_ENTRIES || totalCacheBytes > MAX_CACHE_BYTES) && cache.size > 0) {
      const oldest = cache.keys().next().value as string | undefined
      if (!oldest) break
      deleteCacheKey(oldest)
    }
  }
}

export function getCachedProfileAwemeItem(awemeId: string): Record<string, unknown> | undefined {
  const id = awemeId.trim()
  if (!id) return undefined
  const entry = cache.get(id)
  if (!entry) return undefined
  if (entry.expiresAt <= Date.now()) {
    deleteCacheKey(id)
    return undefined
  }
  cache.delete(id)
  cache.set(id, entry)
  return entry.item
}

export function clearProfileAwemeCache(): void {
  cache.clear()
  totalCacheBytes = 0
}

export function profileAwemeCacheSize(): number {
  pruneExpired()
  return cache.size
}
