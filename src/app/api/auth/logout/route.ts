import { NextResponse } from 'next/server'
import { FALLBACK_SESSION_COOKIE_NAME } from '../../../../lib/serverAuth'

export const dynamic = 'force-dynamic'

export async function POST() {
  const response = NextResponse.json(
    { ok: true },
    { status: 200, headers: { 'Cache-Control': 'no-store' } },
  )
  response.cookies.set({
    name: FALLBACK_SESSION_COOKIE_NAME,
    value: '',
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    maxAge: 0,
  })
  return response
}
