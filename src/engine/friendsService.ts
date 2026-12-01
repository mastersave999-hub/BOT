'use client';

import type {
  FriendRequestEntry,
  FriendsSnapshot,
  FriendSummary,
  RoomInvite
} from './authTypes';

export type {
  FriendRequestEntry,
  FriendsSnapshot,
  FriendSummary,
  RoomInvite
} from './authTypes';

const EMPTY_SNAPSHOT: FriendsSnapshot = {
  friends: [],
  incoming: [],
  outgoing: []
};

async function readErrorMessage(response: Response, fallback: string): Promise<string> {
  try {
    const data = (await response.json()) as { message?: string };
    if (data?.message) return data.message;
  } catch {
    // Ignore non-JSON error bodies.
  }
  return fallback;
}

export async function fetchFriends(): Promise<FriendsSnapshot> {
  const response = await fetch('/api/friends', { cache: 'no-store' });
  if (response.status === 401) return EMPTY_SNAPSHOT;
  if (!response.ok) {
    throw new Error(await readErrorMessage(response, 'โหลดรายชื่อเพื่อนไม่สำเร็จ'));
  }
  const data = (await response.json()) as Partial<FriendsSnapshot>;
  return {
    friends: Array.isArray(data.friends) ? data.friends : [],
    incoming: Array.isArray(data.incoming) ? data.incoming : [],
    outgoing: Array.isArray(data.outgoing) ? data.outgoing : []
  };
}

export async function fetchRoomInvites(): Promise<RoomInvite[]> {
  const response = await fetch('/api/friends/invites', { cache: 'no-store' });
  if (response.status === 401) return [];
  if (!response.ok) return [];
  const data = (await response.json()) as unknown;
  return Array.isArray(data) ? (data as RoomInvite[]) : [];
}

export async function dismissRoomInvite(inviteId: string): Promise<void> {
  await fetch('/api/friends/invites', {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ inviteId })
  }).catch(() => undefined);
}

export async function sendRoomInvite(
  friendId: string,
  roomCode: string,
  mode: 'DUEL' | 'AD_MUA'
): Promise<void> {
  const response = await fetch('/api/friends/invites', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ friendId, roomCode, mode })
  });
  if (!response.ok) {
    throw new Error(await readErrorMessage(response, 'ส่งคำเชิญเข้าห้องไม่สำเร็จ'));
  }
}

export async function registerActiveRoom(
  _roomCode: string,
  _mode: 'DUEL' | 'AD_MUA'
): Promise<void> {
  // Active room registration hook for presence backends.
}

export async function unregisterActiveRoom(_roomCode: string): Promise<void> {
  // Active room cleanup hook for presence backends.
}

export async function sendFriendRequest(username: string): Promise<FriendsSnapshot> {
  const trimmed = username.trim();
  if (!trimmed) {
    throw new Error('กรุณาระบุชื่อผู้เล่นที่ต้องการเพิ่ม');
  }
  const response = await fetch('/api/friends', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: trimmed })
  });
  if (!response.ok) {
    throw new Error(await readErrorMessage(response, 'ส่งคำขอเพื่อนไม่สำเร็จ กรุณาลองอีกครั้ง'));
  }
  return fetchFriends();
}

export async function respondFriendRequest(
  requestId: string,
  action: 'accept' | 'decline'
): Promise<FriendsSnapshot> {
  const response = await fetch('/api/friends', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ requestId, action })
  });
  if (!response.ok) {
    throw new Error(await readErrorMessage(response, 'ตอบคำขอเพื่อนไม่สำเร็จ กรุณาลองอีกครั้ง'));
  }
  return fetchFriends();
}

export async function removeFriend(friendId: string): Promise<FriendsSnapshot> {
  const response = await fetch('/api/friends', {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ friendId })
  });
  if (!response.ok) {
    throw new Error(await readErrorMessage(response, 'ลบเพื่อนไม่สำเร็จ กรุณาลองอีกครั้ง'));
  }
  return fetchFriends();
}
