import { randomUUID } from 'node:crypto'
import { auth, currentUser } from '@clerk/nextjs/server'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { FriendRequestEntry, FriendSummary, FriendsSnapshot } from '../../../engine/authTypes'
import { getMongoDb } from '../../../lib/mongodb'

export const dynamic = 'force-dynamic'

interface PlayerProfileDocument {
  _id: string
  email: string
  username: string
  avatarUrl?: string | null
  friends: FriendSummary[]
  savedDecks?: unknown[]
  createdAt?: Date
  updatedAt?: Date
}

interface FriendRequestDocument {
  _id: string
  fromId: string
  fromName: string
  fromAvatar: string | null
  toId: string
  createdAt: number
}

const addFriendSchema = z.object({
  username: z.string().trim().min(1).max(24),
})

const respondSchema = z.object({
  requestId: z.string().min(1).max(64),
  action: z.enum(['accept', 'decline']),
})

const removeFriendSchema = z.object({
  friendId: z.string().min(1).max(64),
})

function jsonResponse(body: unknown, status = 200) {
  return NextResponse.json(body, {
    status,
    headers: { 'Cache-Control': 'no-store' },
  })
}

async function getMyProfile() {
  if (!process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY || !process.env.CLERK_SECRET_KEY) {
    return null
  }
  const { userId } = await auth()
  if (!userId) return null
  const identity = await currentUser()
  if (!identity) return null

  const db = await getMongoDb()
  const profiles = db.collection<PlayerProfileDocument>('player_profiles')
  const profile = await profiles.findOne({ _id: userId })
  if (!profile) return null
  return { db, profiles, profile, identity }
}

function toSummary(friend: FriendSummary): FriendSummary {
  return { id: friend.id, username: friend.username, avatarUrl: friend.avatarUrl ?? null, since: friend.since }
}

function toRequestEntry(request: FriendRequestDocument): FriendRequestEntry {
  return {
    id: request._id,
    fromId: request.fromId,
    fromName: request.fromName,
    fromAvatar: request.fromAvatar ?? null,
    createdAt: request.createdAt,
  }
}

export async function GET() {
  try {
    const context = await getMyProfile()
    if (!context) return jsonResponse({ message: 'กรุณาเข้าสู่ระบบก่อน' }, 401)

    const requests = context.db.collection<FriendRequestDocument>('friend_requests')
    const [incomingDocs, outgoingDocs] = await Promise.all([
      requests.find({ toId: context.profile._id }).toArray(),
      requests.find({ fromId: context.profile._id }).toArray(),
    ])

    const snapshot: FriendsSnapshot = {
      friends: (context.profile.friends ?? []).map(toSummary),
      incoming: incomingDocs.map(toRequestEntry).sort((a, b) => b.createdAt - a.createdAt),
      outgoing: outgoingDocs.map(toRequestEntry).sort((a, b) => b.createdAt - a.createdAt),
    }
    return jsonResponse(snapshot)
  } catch (error) {
    console.error('[friends] Failed to load friends', error)
    return jsonResponse({ message: 'โหลดรายชื่อเพื่อนไม่สำเร็จ กรุณาลองอีกครั้ง' }, 500)
  }
}

export async function POST(request: Request) {
  try {
    const context = await getMyProfile()
    if (!context) return jsonResponse({ message: 'กรุณาเข้าสู่ระบบก่อน' }, 401)

    const body: unknown = await request.json().catch(() => null)
    const parsed = addFriendSchema.safeParse(body)
    if (!parsed.success) return jsonResponse({ message: 'กรุณาระบุชื่อผู้เล่นที่ต้องการเพิ่ม' }, 400)

    const targetUsername = parsed.data.username
    const profiles = context.profiles
    const target = await profiles.findOne({ username: targetUsername })
    if (!target) return jsonResponse({ message: `ไม่พบผู้เล่นชื่อ "${targetUsername}"` }, 404)
    if (target._id === context.profile._id) {
      return jsonResponse({ message: 'ไม่สามารถเพิ่มตัวเองเป็นเพื่อนได้' }, 400)
    }

    const friends = context.profile.friends ?? []
    if (friends.some((friend) => friend.id === target._id)) {
      return jsonResponse({ message: `${target.username} เป็นเพื่อนกับคุณอยู่แล้ว` }, 409)
    }

    const requests = context.db.collection<FriendRequestDocument>('friend_requests')
    const existingIncoming = await requests.findOne({ fromId: target._id, toId: context.profile._id })
    if (existingIncoming) {
      return jsonResponse({ message: `${target.username} ส่งคำขอเป็นเพื่อนถึงคุณอยู่ — กดยอมรับในรายการคำขอ` }, 409)
    }
    const existingOutgoing = await requests.findOne({ fromId: context.profile._id, toId: target._id })
    if (existingOutgoing) {
      return jsonResponse({ message: `ส่งคำขอถึง ${target.username} ไปแล้ว รออีกฝ่ายยอมรับ` }, 409)
    }

    const now = Date.now()
    await requests.insertOne({
      _id: randomUUID(),
      fromId: context.profile._id,
      fromName: context.profile.username,
      fromAvatar: context.identity.imageUrl || null,
      toId: target._id,
      createdAt: now,
    })

    return jsonResponse({ message: `ส่งคำขอเพื่อนถึง ${target.username} แล้ว` })
  } catch (error) {
    console.error('[friends] Failed to send friend request', error)
    return jsonResponse({ message: 'ส่งคำขอเพื่อนไม่สำเร็จ กรุณาลองอีกครั้ง' }, 500)
  }
}

export async function PATCH(request: Request) {
  try {
    const context = await getMyProfile()
    if (!context) return jsonResponse({ message: 'กรุณาเข้าสู่ระบบก่อน' }, 401)

    const body: unknown = await request.json().catch(() => null)
    const parsed = respondSchema.safeParse(body)
    if (!parsed.success) return jsonResponse({ message: 'คำขอไม่ถูกต้อง' }, 400)

    const requests = context.db.collection<FriendRequestDocument>('friend_requests')
    const friendRequest = await requests.findOne({ _id: parsed.data.requestId, toId: context.profile._id })
    if (!friendRequest) return jsonResponse({ message: 'ไม่พบคำขอเป็นเพื่อนนี้' }, 404)

    await requests.deleteOne({ _id: friendRequest._id })
    if (parsed.data.action === 'decline') {
      return jsonResponse({ message: 'ปฏิเสธคำขอเป็นเพื่อนแล้ว' })
    }

    const profiles = context.profiles
    const requester = await profiles.findOne({ _id: friendRequest.fromId })
    if (!requester) return jsonResponse({ message: 'ผู้เล่นที่ส่งคำขอไม่มีอยู่แล้ว' }, 404)

    const now = Date.now()
    const meAsFriend: FriendSummary = { id: context.profile._id, username: context.profile.username, avatarUrl: context.identity.imageUrl || null, since: now }
    const requesterAsFriend: FriendSummary = { id: requester._id, username: requester.username, avatarUrl: requester.avatarUrl ?? null, since: now }

    await profiles.updateOne(
      { _id: context.profile._id },
      { $push: { friends: { $each: [requesterAsFriend] } }, $set: { updatedAt: new Date() } },
    )
    await profiles.updateOne(
      { _id: requester._id },
      { $push: { friends: { $each: [meAsFriend] } }, $set: { updatedAt: new Date() } },
    )

    return jsonResponse({ message: `ตอนนี้คุณและ ${requester.username} เป็นเพื่อนกันแล้ว` })
  } catch (error) {
    console.error('[friends] Failed to respond to friend request', error)
    return jsonResponse({ message: 'ตอบคำขอเพื่อนไม่สำเร็จ กรุณาลองอีกครั้ง' }, 500)
  }
}

export async function DELETE(request: Request) {
  try {
    const context = await getMyProfile()
    if (!context) return jsonResponse({ message: 'กรุณาเข้าสู่ระบบก่อน' }, 401)

    const body: unknown = await request.json().catch(() => null)
    const parsed = removeFriendSchema.safeParse(body)
    if (!parsed.success) return jsonResponse({ message: 'รหัสเพื่อนไม่ถูกต้อง' }, 400)

    const profiles = context.profiles
    await profiles.updateOne(
      { _id: context.profile._id },
      { $pull: { friends: { id: parsed.data.friendId } }, $set: { updatedAt: new Date() } },
    )
    await profiles.updateOne(
      { _id: parsed.data.friendId },
      { $pull: { friends: { id: context.profile._id } }, $set: { updatedAt: new Date() } },
    )

    return jsonResponse({ message: 'ลบเพื่อนออกจากรายชื่อแล้ว' })
  } catch (error) {
    console.error('[friends] Failed to remove friend', error)
    return jsonResponse({ message: 'ลบเพื่อนไม่สำเร็จ กรุณาลองอีกครั้ง' }, 500)
  }
}
