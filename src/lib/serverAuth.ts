import { createHmac, timingSafeEqual } from 'node:crypto'
import { auth, clerkClient, currentUser } from '@clerk/nextjs/server'
import { cookies } from 'next/headers'

export const FALLBACK_SESSION_COOKIE_NAME = 'bot_fallback_session'
export const FALLBACK_SESSION_MAX_AGE_SECONDS = 60 * 60 * 24 * 7 // 7 days

function getSigningSecret(): string | null {
  const secret = process.env.CLERK_SECRET_KEY?.trim()
  return secret || null
}

function signPayload(payloadB64: string, secret: string): string {
  return createHmac('sha256', secret).update(payloadB64).digest('base64url')
}

export function createFallbackSessionCookieValue(userId: string): string {
  const secret = getSigningSecret()
  if (!secret) {
    throw new Error('CLERK_SECRET_KEY is not configured')
  }
  const exp = Math.floor(Date.now() / 1000) + FALLBACK_SESSION_MAX_AGE_SECONDS
  const payloadB64 = Buffer.from(JSON.stringify({ userId, exp }), 'utf8').toString('base64url')
  const sig = signPayload(payloadB64, secret)
  return `${payloadB64}.${sig}`
}

export function verifyFallbackSessionCookieValue(raw: string | undefined): string | null {
  if (!raw) return null
  const secret = getSigningSecret()
  if (!secret) return null
  const dot = raw.indexOf('.')
  if (dot <= 0) return null
  const payloadB64 = raw.slice(0, dot)
  const sig = raw.slice(dot + 1)
  if (!payloadB64 || !sig) return null

  const expectedSig = signPayload(payloadB64, secret)
  const sigBuf = Buffer.from(sig, 'utf8')
  const expectedBuf = Buffer.from(expectedSig, 'utf8')
  if (sigBuf.length !== expectedBuf.length || !timingSafeEqual(sigBuf, expectedBuf)) {
    return null
  }

  try {
    const decoded = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as {
      userId?: unknown
      exp?: unknown
    }
    if (typeof decoded.userId !== 'string' || !decoded.userId) return null
    if (typeof decoded.exp !== 'number' || decoded.exp < Math.floor(Date.now() / 1000)) return null
    return decoded.userId
  } catch {
    return null
  }
}

export async function getAuthenticatedUserId(): Promise<string | null> {
  if (!process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY || !process.env.CLERK_SECRET_KEY) {
    return null
  }
  try {
    const { userId } = await auth()
    if (userId) return userId
  } catch {
    // Fall through to signed fallback session cookie when Clerk client session is unavailable.
  }

  const cookieStore = await cookies()
  const fallbackRaw = cookieStore.get(FALLBACK_SESSION_COOKIE_NAME)?.value
  return verifyFallbackSessionCookieValue(fallbackRaw)
}

export async function getAuthenticatedUser() {
  if (!process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY || !process.env.CLERK_SECRET_KEY) {
    return null
  }
  try {
    const { userId } = await auth()
    if (userId) {
      const identity = await currentUser()
      if (identity) return { userId, identity }
    }
  } catch {
    // Fall through to signed fallback session cookie.
  }

  const cookieStore = await cookies()
  const fallbackUserId = verifyFallbackSessionCookieValue(
    cookieStore.get(FALLBACK_SESSION_COOKIE_NAME)?.value,
  )
  if (!fallbackUserId) return null

  try {
    const client = await clerkClient()
    const identity = await client.users.getUser(fallbackUserId)
    return { userId: fallbackUserId, identity }
  } catch {
    return null
  }
}
