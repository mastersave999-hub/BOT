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

const FRIENDS_STORAGE_KEY = 'bot-friends-state-v1';
const INVITES_STORAGE_KEY = 'bot-room-invites-v1';

const EMPTY_SNAPSHOT: FriendsSnapshot = {
  friends: [],
  incoming: [],
  outgoing: []
};

function readStorage<T>(key: string, fallback: T): T {
  if (typeof window === 'undefined') return fallback;
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function writeStorage<T>(key: string, value: T): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore storage quota or private browsing restrictions.
  }
}

export async function fetchFriends(): Promise<FriendsSnapshot> {
  const stored = readStorage<FriendsSnapshot>(FRIENDS_STORAGE_KEY, EMPTY_SNAPSHOT);
  return {
    friends: Array.isArray(stored.friends) ? stored.friends : [],
    incoming: Array.isArray(stored.incoming) ? stored.incoming : [],
    outgoing: Array.isArray(stored.outgoing) ? stored.outgoing : []
  };
}

export async function fetchRoomInvites(): Promise<RoomInvite[]> {
  const stored = readStorage<RoomInvite[]>(INVITES_STORAGE_KEY, []);
  return Array.isArray(stored) ? stored : [];
}

export async function dismissRoomInvite(inviteId: string): Promise<void> {
  const invites = await fetchRoomInvites();
  writeStorage(
    INVITES_STORAGE_KEY,
    invites.filter(invite => invite.id !== inviteId)
  );
}

export async function sendRoomInvite(
  _friendId: string,
  _roomCode: string,
  _mode: 'DUEL' | 'AD_MUA'
): Promise<void> {
  // No-op until a shared multiplayer friend-invite backend is enabled.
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
  const snapshot = await fetchFriends();
  if (!trimmed) return snapshot;
  const entry: FriendRequestEntry = {
    id: `req-${Date.now()}`,
    fromId: trimmed.toLowerCase(),
    fromName: trimmed,
    fromAvatar: null,
    createdAt: Date.now()
  };
  const next: FriendsSnapshot = {
    ...snapshot,
    outgoing: [entry, ...snapshot.outgoing.filter(item => item.fromName !== trimmed)]
  };
  writeStorage(FRIENDS_STORAGE_KEY, next);
  return next;
}

export async function respondFriendRequest(
  requestId: string,
  action: 'accept' | 'decline'
): Promise<FriendsSnapshot> {
  const snapshot = await fetchFriends();
  const target = snapshot.incoming.find(item => item.id === requestId);
  const incoming = snapshot.incoming.filter(item => item.id !== requestId);
  const friends: FriendSummary[] =
    action === 'accept' && target
      ? [
          {
            id: target.fromId,
            username: target.fromName,
            avatarUrl: target.fromAvatar,
            since: Date.now()
          },
          ...snapshot.friends.filter(friend => friend.id !== target.fromId)
        ]
      : snapshot.friends;
  const next: FriendsSnapshot = { ...snapshot, friends, incoming };
  writeStorage(FRIENDS_STORAGE_KEY, next);
  return next;
}

export async function removeFriend(friendId: string): Promise<FriendsSnapshot> {
  const snapshot = await fetchFriends();
  const next: FriendsSnapshot = {
    ...snapshot,
    friends: snapshot.friends.filter(friend => friend.id !== friendId)
  };
  writeStorage(FRIENDS_STORAGE_KEY, next);
  return next;
}
