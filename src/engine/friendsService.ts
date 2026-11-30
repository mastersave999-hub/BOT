'use client'

import type { FriendsSnapshot, RoomInvite } from './authTypes'
import type { RoomMode } from './multiplayer'

export type { FriendsSnapshot, RoomInvite } from './authTypes'

async function readJson<T>(response: Response, fallbackMessage: string): Promise<T> {
  const payload = await response.json().catch(() => null) as { message?: string } | null
  if (!response.ok) {
    throw new Error(payload?.message ?? fallbackMessage)
  }
  return payload as T
}

export async function fetchFriends(): Promise<FriendsSnapshot> {
  const response = await fetch('/api/friends', { cache: 'no-store' })
  if (response.status === 401) throw new Error('กรุณาเข้าสู่ระบบก่อน')
  return readJson<FriendsSnapshot>(response, 'โหลดรายชื่อเพื่อนไม่สำเร็จ')
}

export async function sendFriendRequest(username: string): Promise<string> {
  const response = await fetch('/api/friends', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username }),
  })
  const payload = await readJson<{ message: string }>(response, 'ส่งคำขอเพื่อนไม่สำเร็จ')
  return payload.message
}

export async function respondToFriendRequest(requestId: string, action: 'accept' | 'decline'): Promise<string> {
  const response = await fetch('/api/friends', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ requestId, action }),
  })
  const payload = await readJson<{ message: string }>(response, 'ตอบคำขอเพื่อนไม่สำเร็จ')
  return payload.message
}

export async function removeFriend(friendId: string): Promise<void> {
  const response = await fetch('/api/friends', {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ friendId }),
  })
  await readJson(response, 'ลบเพื่อนไม่สำเร็จ')
}

export async function fetchRoomInvites(): Promise<RoomInvite[]> {
  const response = await fetch('/api/friends/invites', { cache: 'no-store' })
  if (response.status === 401) return []
  return readJson<RoomInvite[]>(response, 'โหลดคำเชิญไม่สำเร็จ')
}

export async function sendRoomInvite(friendId: string, roomCode: string, mode: RoomMode): Promise<string> {
  const response = await fetch('/api/friends/invites', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ friendId, roomCode, mode }),
  })
  const payload = await readJson<{ message: string }>(response, 'ส่งคำเชิญไม่สำเร็จ')
  return payload.message
}

export async function dismissRoomInvite(inviteId: string): Promise<void> {
  await fetch('/api/friends/invites', {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ inviteId }),
  })
}

export async function registerActiveRoom(roomCode: string, mode: RoomMode): Promise<void> {
  await fetch('/api/rooms', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: roomCode, mode }),
  }).catch(() => undefined)
}

export async function unregisterActiveRoom(roomCode: string): Promise<void> {
  await fetch('/api/rooms', {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: roomCode }),
  }).catch(() => undefined)
}
