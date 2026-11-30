import type { Card } from './types'

export interface SavedDeck {
  id: string
  name: string
  createdAt: number
  mainDeck: Card[]
  lifeDeck: Card[]
}

export interface UserAccount {
  id: string
  email: string
  username: string
  avatarUrl: string | null
  savedDecks: SavedDeck[]
}

export interface FriendSummary {
  id: string
  username: string
  avatarUrl: string | null
  since: number
}

export interface FriendRequestEntry {
  id: string
  fromId: string
  fromName: string
  fromAvatar: string | null
  createdAt: number
}

export interface FriendsSnapshot {
  friends: FriendSummary[]
  incoming: FriendRequestEntry[]
  outgoing: FriendRequestEntry[]
}

export interface RoomInvite {
  id: string
  fromName: string
  roomCode: string
  mode: 'DUEL' | 'AD_MUA'
  createdAt: number
}
