import { NextResponse } from 'next/server'
import { z } from 'zod'
import { getMongoDb } from '../../../lib/mongodb'
import { getAuthenticatedUser, getAuthenticatedUserId } from '../../../lib/serverAuth'

export const dynamic = 'force-dynamic'

interface ActiveRoomDocument {
  _id: string
  code: string
  hostId: string
  hostName: string
  mode: 'DUEL' | 'AD_MUA'
  createdAt: number
}

const registerRoomSchema = z.object({
  code: z.string().trim().min(4).max(16),
  mode: z.enum(['DUEL', 'AD_MUA']),
})

const deleteRoomSchema = z.object({
  code: z.string().trim().min(4).max(16),
})

function jsonResponse(body: unknown, status = 200) {
  return NextResponse.json(body, {
    status,
    headers: { 'Cache-Control': 'no-store' },
  })
}

// Rooms live for at most 2 hours — PeerJS rooms are ephemeral, so stale
// registry entries must never resurface as joinable invites.
const ROOM_TTL_MS = 2 * 60 * 60 * 1000

export async function POST(request: Request) {
  try {
    const authed = await getAuthenticatedUser()
    if (!authed) return jsonResponse({ message: 'กรุณาเข้าสู่ระบบก่อน' }, 401)
    const { userId, identity } = authed

    const body: unknown = await request.json().catch(() => null)
    const parsed = registerRoomSchema.safeParse(body)
    if (!parsed.success) return jsonResponse({ message: 'รหัสห้องไม่ถูกต้อง' }, 400)

    const hostName = identity.username || identity.firstName || 'โฮสต์'
    const rooms = (await getMongoDb()).collection<ActiveRoomDocument>('active_rooms')
    const now = Date.now()
    await rooms.updateOne(
      { code: parsed.data.code },
      {
        $set: { hostId: userId, hostName, mode: parsed.data.mode, createdAt: now },
        $setOnInsert: { code: parsed.data.code },
      },
      { upsert: true },
    )
    return jsonResponse({ ok: true })
  } catch (error) {
    console.error('[rooms] Failed to register room', error)
    return jsonResponse({ message: 'ลงทะเบียนห้องไม่สำเร็จ' }, 500)
  }
}

export async function DELETE(request: Request) {
  try {
    const userId = await getAuthenticatedUserId()
    if (!userId) return jsonResponse({ message: 'กรุณาเข้าสู่ระบบก่อน' }, 401)

    const body: unknown = await request.json().catch(() => null)
    const parsed = deleteRoomSchema.safeParse(body)
    if (!parsed.success) return jsonResponse({ message: 'รหัสห้องไม่ถูกต้อง' }, 400)

    const rooms = (await getMongoDb()).collection<ActiveRoomDocument>('active_rooms')
    await rooms.deleteOne({ code: parsed.data.code, hostId: userId })
    return jsonResponse({ ok: true })
  } catch (error) {
    console.error('[rooms] Failed to unregister room', error)
    return jsonResponse({ message: 'ยกเลิกห้องไม่สำเร็จ' }, 500)
  }
}
