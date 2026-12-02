import { clerkClient } from '@clerk/nextjs/server'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import {
  createFallbackSessionCookieValue,
  FALLBACK_SESSION_COOKIE_NAME,
  FALLBACK_SESSION_MAX_AGE_SECONDS,
} from '../../../../lib/serverAuth'

export const dynamic = 'force-dynamic'

const loginSchema = z.object({
  identifier: z.string().trim().min(1).max(200),
  password: z.string().min(1).max(200),
})

export async function POST(request: Request) {
  try {
    if (!process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY || !process.env.CLERK_SECRET_KEY) {
      return NextResponse.json({ message: 'ระบบบัญชียังไม่ได้ตั้งค่าบนเซิร์ฟเวอร์' }, { status: 503 })
    }

    const body: unknown = await request.json().catch(() => null)
    const parsed = loginSchema.safeParse(body)
    if (!parsed.success) {
      return NextResponse.json({ message: 'กรุณากรอกชื่อผู้ใช้หรืออีเมล และรหัสผ่าน' }, { status: 400 })
    }

    const { identifier, password } = parsed.data
    const client = await clerkClient()
    const list = identifier.includes('@')
      ? await client.users.getUserList({ emailAddress: [identifier], limit: 1 })
      : await client.users.getUserList({ username: [identifier], limit: 1 })

    const matchedUser = list.data[0]
    if (!matchedUser) {
      return NextResponse.json({ message: 'ชื่อผู้ใช้/อีเมล หรือรหัสผ่านไม่ถูกต้อง' }, { status: 401 })
    }

    try {
      const verification = await client.users.verifyPassword({
        userId: matchedUser.id,
        password,
      })
      if (!verification.verified) {
        return NextResponse.json({ message: 'ชื่อผู้ใช้/อีเมล หรือรหัสผ่านไม่ถูกต้อง' }, { status: 401 })
      }
    } catch {
      return NextResponse.json({ message: 'ชื่อผู้ใช้/อีเมล หรือรหัสผ่านไม่ถูกต้อง' }, { status: 401 })
    }

    const cookieValue = createFallbackSessionCookieValue(matchedUser.id)
    const response = NextResponse.json(
      { ok: true },
      { status: 200, headers: { 'Cache-Control': 'no-store' } },
    )
    response.cookies.set({
      name: FALLBACK_SESSION_COOKIE_NAME,
      value: cookieValue,
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
      path: '/',
      maxAge: FALLBACK_SESSION_MAX_AGE_SECONDS,
    })
    return response
  } catch (error) {
    console.error('[auth/login] Server fallback login failed', error)
    return NextResponse.json({ message: 'เข้าสู่ระบบไม่สำเร็จ กรุณาลองอีกครั้ง' }, { status: 500 })
  }
}
