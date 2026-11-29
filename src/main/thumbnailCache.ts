import { app, nativeImage, protocol } from 'electron'
import { createHash, randomBytes } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { lstat, mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { extractLocalVideoThumbnailBuffer } from './ffmpegDownload'
import { fetchRemoteThumbnailBuffer, imageMimeFromBytes } from './thumbnailFetch'

export const THUMBNAIL_PROTOCOL = 'vdl-thumb'
const THUMBNAIL_HOST = 'asset'
const THUMBNAIL_URL_PREFIX = `${THUMBNAIL_PROTOCOL}://${THUMBNAIL_HOST}/`
const THUMBNAIL_FILENAME_RE = /^[a-f0-9]{32}\.(jpg|png|webp|gif|avif)$/
const MAX_THUMBNAIL_WIDTH = 480
const MAX_RAW_KEEP_BYTES = 256 * 1024
const MAX_CONCURRENT_PERSISTS = 3
const MAX_PERSIST_QUEUE = 128

const MIME_TO_EXT: Record<string, 'jpg' | 'png' | 'webp' | 'gif' | 'avif'> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif'
}

const EXT_TO_MIME: Record<string, string> = {
  jpg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  avif: 'image/avif'
}

const IMAGE_FILE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.avif'])
const VIDEO_FILE_EXTS = new Set(['.mp4', '.mkv', '.webm', '.mov', '.m4v', '.flv', '.ts', '.avi'])

interface PersistJob {
  taskId: string
  thumbnail?: string | null
  referer?: string
  filePath?: string | null
  onUpdated?: (cachedUrl: string) => void
  controller: AbortController
  resolve: (value: string | null) => void
}

let stoppingThumbnailCache = false
let activePersists = 0
const persistQueue: PersistJob[] = []
const inFlightByTask = new Map<string, Promise<string | null>>()
const persistControllers = new Map<string, AbortController>()

export function getThumbnailsDir(): string {
  return join(app.getPath('userData'), 'thumbnails')
}

export function isLocalThumbnailUrl(url: string | null | undefined): boolean {
  return parseLocalThumbnailFilename(url) !== null
}

export function parseLocalThumbnailFilename(url: string | null | undefined): string | null {
  if (typeof url !== 'string') return null
  const trimmed = url.trim()
  if (!trimmed.startsWith(THUMBNAIL_URL_PREFIX)) return null
  const candidate = trimmed.slice(THUMBNAIL_URL_PREFIX.length)
  if (!THUMBNAIL_FILENAME_RE.test(candidate)) return null
  return candidate
}

export function localThumbnailExists(url: string | null | undefined): boolean {
  const filename = parseLocalThumbnailFilename(url)
  if (!filename) return false
  try {
    const st = lstatSync(join(getThumbnailsDir(), filename))
    return st.isFile() && !st.isSymbolicLink() && st.size >= 64
  } catch {
    return false
  }
}

export function registerThumbnailProtocolHandler(): void {
  protocol.handle(THUMBNAIL_PROTOCOL, async (request) => {
    try {
      const parsed = new URL(request.url)
      if (parsed.protocol !== `${THUMBNAIL_PROTOCOL}:` || parsed.hostname !== THUMBNAIL_HOST) {
        return new Response('Not found', { status: 404 })
      }
      const rawName = parsed.pathname.replace(/^\/+/, '')
      if (!THUMBNAIL_FILENAME_RE.test(rawName)) {
        return new Response('Not found', { status: 404 })
      }
      const filePath = join(getThumbnailsDir(), rawName)
      const st = await lstat(filePath).catch(() => null)
      if (!st || !st.isFile() || st.isSymbolicLink()) {
        return new Response('Not found', { status: 404 })
      }
      const ext = rawName.split('.').pop() ?? 'jpg'
      const mime = EXT_TO_MIME[ext] ?? 'image/jpeg'
      const data = await readFile(filePath)
      return new Response(new Uint8Array(data), {
        status: 200,
        headers: {
          'Content-Type': mime,
          'Cache-Control': 'public, max-age=31536000, immutable'
        }
      })
    } catch {
      return new Response('Not found', { status: 404 })
    }
  })
}

export async function saveThumbnailBufferToCache(buf: Buffer, declaredMime?: string): Promise<string | null> {
  const detectedMime = imageMimeFromBytes(buf)
  if (!detectedMime) return null

  let finalBuffer = buf
  let finalExt = MIME_TO_EXT[detectedMime] ?? MIME_TO_EXT[declaredMime ?? ''] ?? 'jpg'

  try {
    const img = nativeImage.createFromBuffer(buf)
    if (!img.isEmpty()) {
      const size = img.getSize()
      const needsResize = size.width > MAX_THUMBNAIL_WIDTH
      const needsReencode = buf.length > MAX_RAW_KEEP_BYTES && detectedMime !== 'image/gif'
      if (needsResize || needsReencode) {
        const resized = needsResize ? img.resize({ width: MAX_THUMBNAIL_WIDTH }) : img
        const encoded = resized.toJPEG(82)
        if (encoded.length >= 64) {
          finalBuffer = encoded
          finalExt = 'jpg'
        }
      }
    }
  } catch {
    /* keep original validated raster buffer when nativeImage decode isn't available (e.g. webp/avif) */
  }

  const hash = createHash('sha256').update(finalBuffer).digest('hex').slice(0, 32)
  const filename = `${hash}.${finalExt}`
  const dir = getThumbnailsDir()
  const targetPath = join(dir, filename)

  try {
    const existing = await lstat(targetPath).catch(() => null)
    if (existing && existing.isFile() && !existing.isSymbolicLink() && existing.size >= 64) {
      return `${THUMBNAIL_URL_PREFIX}${filename}`
    }
    await mkdir(dir, { recursive: true })
    const tmpPath = join(dir, `.tmp-${hash}-${randomBytes(6).toString('hex')}`)
    await writeFile(tmpPath, finalBuffer, { mode: 0o600 })
    await rename(tmpPath, targetPath)
    return `${THUMBNAIL_URL_PREFIX}${filename}`
  } catch {
    return null
  }
}

async function readFirstImageInDirectory(dirPath: string): Promise<Buffer | null> {
  try {
    const entries = await readdir(dirPath, { withFileTypes: true })
    const imageNames = entries
      .filter((entry) => entry.isFile() && IMAGE_FILE_EXTS.has(extname(entry.name).toLowerCase()))
      .map((entry) => entry.name)
      .sort()
    for (const name of imageNames) {
      const buf = await readFile(join(dirPath, name)).catch(() => null)
      if (buf && imageMimeFromBytes(buf)) return buf
    }
    return null
  } catch {
    return null
  }
}

export async function extractLocalFileThumbnailToCache(
  filePath: string,
  signal?: AbortSignal
): Promise<string | null> {
  if (!filePath || signal?.aborted) return null
  const st = await stat(filePath).catch(() => null)
  if (!st) return null

  if (st.isDirectory()) {
    const buf = await readFirstImageInDirectory(filePath)
    return buf ? saveThumbnailBufferToCache(buf) : null
  }
  if (!st.isFile()) return null

  const ext = extname(filePath).toLowerCase()
  if (IMAGE_FILE_EXTS.has(ext)) {
    if (st.size > 20 * 1024 * 1024) return null
    const buf = await readFile(filePath).catch(() => null)
    return buf ? saveThumbnailBufferToCache(buf) : null
  }
  if (VIDEO_FILE_EXTS.has(ext) || ext === '') {
    const frameBuf = await extractLocalVideoThumbnailBuffer(filePath, signal)
    return frameBuf ? saveThumbnailBufferToCache(frameBuf, 'image/jpeg') : null
  }
  return null
}

async function runPersistJob(job: PersistJob): Promise<string | null> {
  const { thumbnail, referer, filePath, controller } = job
  if (controller.signal.aborted || stoppingThumbnailCache) return null

  if (isLocalThumbnailUrl(thumbnail) && localThumbnailExists(thumbnail)) {
    return thumbnail!.trim()
  }

  let cachedUrl: string | null = null
  const trimmedThumb = (thumbnail ?? '').trim()
  if (trimmedThumb && !isLocalThumbnailUrl(trimmedThumb)) {
    const remote = await fetchRemoteThumbnailBuffer(trimmedThumb, referer, {
      signal: controller.signal
    })
    if (remote && !controller.signal.aborted) {
      cachedUrl = await saveThumbnailBufferToCache(remote.buffer, remote.mime)
    }
  }

  if (!cachedUrl && filePath && !controller.signal.aborted) {
    cachedUrl = await extractLocalFileThumbnailToCache(filePath, controller.signal)
  }

  if (cachedUrl && !controller.signal.aborted) {
    try {
      job.onUpdated?.(cachedUrl)
    } catch {
      /* ignore */
    }
  }
  return cachedUrl
}

function pumpPersistQueue(): void {
  while (!stoppingThumbnailCache && activePersists < MAX_CONCURRENT_PERSISTS && persistQueue.length > 0) {
    const job = persistQueue.shift()!
    if (job.controller.signal.aborted) {
      if (persistControllers.get(job.taskId) === job.controller) persistControllers.delete(job.taskId)
      job.resolve(null)
      continue
    }
    activePersists += 1
    void runPersistJob(job)
      .then((res) => job.resolve(res))
      .catch(() => job.resolve(null))
      .finally(() => {
        activePersists -= 1
        if (persistControllers.get(job.taskId) === job.controller) persistControllers.delete(job.taskId)
        pumpPersistQueue()
      })
  }
}

export function persistTaskThumbnail(options: {
  taskId: string
  thumbnail?: string | null
  referer?: string
  filePath?: string | null
  onUpdated?: (cachedUrl: string) => void
}): Promise<string | null> {
  if (stoppingThumbnailCache) return Promise.resolve(null)
  if (isLocalThumbnailUrl(options.thumbnail) && localThumbnailExists(options.thumbnail)) {
    return Promise.resolve(options.thumbnail!.trim())
  }
  const existing = inFlightByTask.get(options.taskId)
  if (existing) return existing
  if (persistQueue.length >= MAX_PERSIST_QUEUE) return Promise.resolve(null)

  const controller = new AbortController()
  persistControllers.set(options.taskId, controller)
  const promise = new Promise<string | null>((resolve) => {
    persistQueue.push({
      ...options,
      controller,
      resolve: (value) => {
        if (inFlightByTask.get(options.taskId) === promise) inFlightByTask.delete(options.taskId)
        resolve(value)
      }
    })
  })
  inFlightByTask.set(options.taskId, promise)
  pumpPersistQueue()
  return promise
}

export function cancelTaskThumbnailPersist(taskId: string): void {
  const controller = persistControllers.get(taskId)
  if (controller) {
    controller.abort()
    persistControllers.delete(taskId)
  }
}

export function stopThumbnailCache(): void {
  stoppingThumbnailCache = true
  for (const controller of persistControllers.values()) controller.abort()
  persistControllers.clear()
  while (persistQueue.length > 0) {
    const job = persistQueue.shift()!
    job.resolve(null)
  }
  inFlightByTask.clear()
}

export async function pruneOrphanThumbnails(referencedUrls: Iterable<string>): Promise<void> {
  const dir = getThumbnailsDir()
  const referenced = new Set<string>()
  for (const url of referencedUrls) {
    const filename = parseLocalThumbnailFilename(url)
    if (filename) referenced.add(filename)
  }

  let entries: string[]
  try {
    entries = await readdir(dir)
  } catch {
    return
  }

  const now = Date.now()
  for (const entry of entries) {
    if (referenced.has(entry)) continue
    const fullPath = join(dir, entry)
    try {
      const st = await lstat(fullPath)
      if (entry.startsWith('.tmp-') && now - st.mtimeMs < 60_000) continue
      if (st.isFile() || st.isSymbolicLink()) {
        await unlink(fullPath).catch(() => {})
      }
    } catch {
      /* ignore */
    }
  }
}
