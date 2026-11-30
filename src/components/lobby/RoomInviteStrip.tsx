'use client'

import React, { useState } from 'react'
import useSWR from 'swr'
import { Check, Send, Users } from 'lucide-react'
import type { FriendsSnapshot } from '../../engine/authTypes'
import type { RoomMode } from '../../engine/multiplayer'
import { fetchFriends, sendRoomInvite } from '../../engine/friendsService'
import { FRIENDS_KEY, FriendAvatar } from '../friends/FriendsScreen'

interface RoomInviteStripProps {
  user: { id: string; username: string; avatarUrl: string | null } | null
  roomCode: string | null
  mode: RoomMode
}

/**
 * Compact inline invite list shown inside the hosted-room box.
 * Friend management lives in the dedicated friends menu; this strip only sends room invites.
 */
export const RoomInviteStrip: React.FC<RoomInviteStripProps> = ({ user, roomCode, mode }) => {
  const { data } = useSWR<FriendsSnapshot, Error>(user && roomCode ? FRIENDS_KEY : null, fetchFriends, {
    keepPreviousData: true,
  })
  const [invitedIds, setInvitedIds] = useState<string[]>([])
  const [error, setError] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)

  if (!user || !roomCode) return null

  const handleInvite = async (friendId: string) => {
    setBusyId(friendId)
    setError(null)
    try {
      await sendRoomInvite(friendId, roomCode, mode)
      setInvitedIds((prev) => [...prev, friendId])
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'ส่งคำเชิญไม่สำเร็จ')
    } finally {
      setBusyId(null)
    }
  }

  return (
    <section aria-label="เชิญเพื่อนเข้าห้อง" className="space-y-1.5 border-t border-slate-800 pt-4 text-left">
      <h3 className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-slate-400">
        <Users className="h-3.5 w-3.5" aria-hidden="true" />
        เชิญเพื่อนเข้าห้อง
      </h3>

      {!data ? (
        <p className="text-[11px] text-slate-500">กำลังโหลดรายชื่อเพื่อน…</p>
      ) : data.friends.length === 0 ? (
        <p className="text-[11px] text-slate-500">ยังไม่มีเพื่อน — เพิ่มเพื่อนได้ที่เมนู &ldquo;เพื่อน&rdquo; บนหน้าแรก</p>
      ) : (
        <ul className="space-y-1.5">
          {data.friends.map((friend) => {
            const alreadyInvited = invitedIds.includes(friend.id)
            return (
              <li key={friend.id} className="flex items-center gap-2 rounded-xl border border-slate-800 bg-slate-950 px-3 py-2 text-xs">
                <FriendAvatar name={friend.username} avatarUrl={friend.avatarUrl} />
                <span className="min-w-0 truncate text-slate-200">{friend.username}</span>
                <button
                  type="button"
                  onClick={() => void handleInvite(friend.id)}
                  disabled={alreadyInvited || busyId !== null}
                  aria-label={`ส่งคำเชิญเข้าห้อง ${roomCode} ถึง ${friend.username}`}
                  className={`ml-auto flex shrink-0 items-center gap-1 rounded-lg px-2.5 py-1 font-bold transition disabled:cursor-not-allowed disabled:opacity-40 ${
                    alreadyInvited ? 'bg-emerald-950 text-emerald-400' : 'bg-amber-500 text-slate-950 hover:bg-amber-400'
                  }`}
                >
                  {busyId === friend.id ? (
                    <span className="h-3 w-3 animate-spin rounded-full border border-slate-950 border-t-transparent" aria-hidden="true" />
                  ) : alreadyInvited ? (
                    <Check className="h-3 w-3" aria-hidden="true" />
                  ) : (
                    <Send className="h-3 w-3" aria-hidden="true" />
                  )}
                  {alreadyInvited ? 'เชิญแล้ว' : 'เชิญ'}
                </button>
              </li>
            )
          })}
        </ul>
      )}

      {error && (
        <p role="alert" className="rounded-lg bg-red-950/60 px-3 py-2 text-[11px] text-red-300">
          {error}
        </p>
      )}
    </section>
  )
}
