import { createHash, timingSafeEqual } from 'node:crypto'

export function extractBearerToken(
  headers: Record<string, string | string[] | undefined> | undefined,
): string {
  const authorization = headers?.authorization
  const value = Array.isArray(authorization) ? authorization[0] : authorization
  if (typeof value === 'string' && value.slice(0, 7).toLowerCase() === 'bearer ') {
    return value.slice(7).trim()
  }
  return ''
}

export function hasApiAuth(
  headers: Record<string, string | string[] | undefined>,
  expected: string,
): boolean {
  if (!expected) return false
  const provided = extractBearerToken(headers)
  if (!provided) return false
  // Fixed-length SHA-256 digests avoid leaking the expected token length via timing.
  const a = createHash('sha256').update(provided).digest()
  const b = createHash('sha256').update(expected).digest()
  return timingSafeEqual(a, b)
}
