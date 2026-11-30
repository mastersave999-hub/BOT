import { randomUUID } from 'node:crypto'
import { auth } from '@clerk/nextjs/server'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { FriendSummary, RoomInvite } from '../../../../engine/authTypes'
import { getMongoDb } from '../../../../lib/mongodb'

export const dynamic = 'force-dynamic'

interface PlayerProfileDocument {
  _id: string
  username: string
  friends: FriendSummary[]
}

interface RoomInviteDocument {
  _id: string
  fromId: string
  fromName: string
  toId: string
  roomCode: string
  mode: 'DUEL' | 'AD_MUA'
  createdAt: number
}

const sendInviteSchema = z.object({
  friendId: z.string().min(1).max(64),
  roomCode: z.string().trim().min(4).max(16),
  mode: z.enum(['DUEL', 'AD_MUA']),
})

const dismissInviteSchema = z.object({
  inviteId: z.string().min(1).max(64),
})

function jsonResponse(body: unknown, status = 200) {
  return NextResponse.json(body, {
    status,
    headers: { 'Cache-Control': 'no-store' },
  })
}

// Invites older than 10 minutes are considered stale — the host room is
// almost certainly gone by then (PeerJS rooms die with the host tab).
const INVITE_TTL_MS = 10 * 60 * 1000

export async function GET() {
  try {
    if (!process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY || !process.env.CLERK_SECRET_KEY) {
      return jsonResponse({ message: 'กรุณาเข้าสู่ระบบก่อน' }, 401)
    }
    const { userId } = await auth()
    if (!userId) return jsonResponse({ message: 'กรุณาเข้าสู่ระบบก่อน' }, 401)

    const db = await getMongoDb()
    const invites = db.collection<RoomInviteDocument>('room_invites')
    const docs = await invites.find({ toId: userId }).toArray()
    const cutoff = Date.now() - INVITE_TTL_MS
    const payload: RoomInvite[] = docs
      .filter((doc) => doc.createdAt >= cutoff)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 5)
      .map((doc) => ({
        id: doc._id,
        fromName: doc.fromName,
        roomCode: doc.roomCode,
        mode: doc.mode,
        createdAt: doc.createdAt,
      }))
    return jsonResponse(payload)
  } catch (error) {
    console.error('[invites] Failed to load invites', error)
    return jsonResponse({ message: 'โหลดคำเชิญไม่สำเร็จ' }, 500)
  }
}

export async function POST(request: Request) {
  try {
    if (!process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY || !process.env.CLERK_SECRET_KEY) {
      return jsonResponse({ message: 'กรุณาเข้าสู่ระบบก่อน' }, 401)
    }
    const { userId } = await auth()
    if (!userId) return jsonResponse({ message: 'กรุณาเข้าสู่ระบบก่อน' }, 401)

    const body: unknown = await request.json().catch(() => null)
    const parsed = sendInviteSchema.safeParse(body)
    if (!parsed.success) return jsonResponse({ message: 'ข้อมูลคำเชิญไม่ถูกต้อง' }, 400)

    const db = await getMongoDb()
    const profiles = db.collection<PlayerProfileDocument>('player_profiles')
    const me = await profiles.findOne({ _id: userId })
    if (!me) return jsonResponse({ message: 'กรุณาเข้าสู่ระบบก่อน' }, 401)

    const friends = me.friends ?? []
    if (!friends.some((friend) => friend.id === parsed.data.friendId)) {
      return jsonResponse({ message: 'ส่งคำเชิญได้เฉพาะเพื่อนเท่านั้น' }, 403)
    }

    const invites = db.collection<RoomInviteDocument>('room_invites')
    const cutoff = Date.now() - INVITE_TTL_MS
    const existing = await invites.find({ fromId: userId, toId: parsed.data.friendId, roomCode: parsed.data.roomCode }).toArray()
    if (existing.some((doc) => doc.createdAt >= cutoff)) {
      return jsonResponse({ message: 'ส่งคำเชิญห้องนี้ไปแล้ว รอสักครู่' }, 409)
    }

    await invites.insertOne({
      _id: randomUUID(),
      fromId: userId,
      fromName: me.username,
      toId: parsed.data.friendId,
      roomCode: parsed.data.roomCode,
      mode: parsed.data.mode,
      createdAt: Date.now(),
    })

    return jsonResponse({ message: 'ส่งคำเชิญเข้าห้องแล้ว' })
  } catch (error) {
    console.error('[invites] Failed to send invite', error)
    return jsonResponse({ message: 'ส่งคำเชิญไม่สำเร็จ กรุณาลองอีกครั้ง' }, 500)
  }
}

export async function DELETE(request: Request) {
  try {
    if (!process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY || !process.env.CLERK_SECRET_KEY) {
      return jsonResponse({ message: 'กรุณาเข้าสู่ระบบก่อน' }, 401)
    }
    const { userId } = await auth()
    if (!userId) return jsonResponse({ message: 'กรุณาเข้าสู่ระบบก่อน' }, 401)

    const body: unknown = await request.json().catch(() => null)
    const parsed = dismissInviteSchema.safeParse(body)
    if (!parsed.success) return jsonResponse({ message: 'รหัสคำเชิญไม่ถูกต้อง' }, 400)

    const invites = (await getMongoDb()).collection<RoomInviteDocument>('room_invites')
    await invites.deleteOne({ _id: parsed.data.inviteId, toId: userId })
    return jsonResponse({ ok: true })
  } catch (error) {
    console.error('[invites] Failed to dismiss invite', error)
    return jsonResponse({ message: 'ปัดคำเชิญทิ้งไม่สำเร็จ' }, 500)
  }
}
