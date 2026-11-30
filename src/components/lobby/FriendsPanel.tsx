'use client'

import React, { useState } from 'react'
import useSWR, { useSWRConfig } from 'swr'
import { Check, Loader2, Send, Trash2, UserPlus, Users, X } from 'lucide-react'
import type { FriendRequestEntry, FriendSummary, FriendsSnapshot } from '../../engine/authTypes'
import type { RoomMode } from '../../engine/multiplayer'
import {
  fetchFriends,
  removeFriend,
  respondToFriendRequest,
  sendFriendRequest,
  sendRoomInvite,
} from '../../engine/friendsService'

// Shared SWR key so the lobby badge and this panel read the same snapshot.
export const FRIENDS_KEY = 'friends-snapshot'

interface FriendsPanelProps {
  isOpen: boolean
  onClose: () => void
  /** Null when the visitor is a guest — friends require an account. */
  user: { id: string; username: string; avatarUrl: string | null } | null
  /** Active hosted room; when present friends can be invited with one tap. */
  hostedRoom: { code: string; mode: RoomMode } | null
}

export const FriendsPanel: React.FC<FriendsPanelProps> = ({ isOpen, onClose, user, hostedRoom }) => {
  const { data } = useSWR<FriendsSnapshot, Error>(user ? FRIENDS_KEY : null, fetchFriends, {
    keepPreviousData: true,
  })
  const pendingRequestCount = data?.incoming.length ?? 0

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 backdrop-blur-sm font-kanit" onClick={onClose}>
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby="friends-title"
        className="relative flex max-h-[85vh] w-full max-w-md flex-col rounded-2xl border border-slate-800 bg-slate-900 shadow-2xl"
        onClick={(event) => event.stopPropagation()}
      >
        <header className="flex items-center justify-between border-b border-slate-800 px-5 py-3.5">
          <h2 id="friends-title" className="flex items-center gap-2 text-sm font-bold text-amber-400">
            <Users className="h-4 w-4" aria-hidden="true" />
            เพื่อน
            {pendingRequestCount > 0 && (
              <span className="rounded-full bg-red-600 px-1.5 text-[10px] font-black text-white tabular-nums">{pendingRequestCount}</span>
            )}
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="ปิดรายชื่อเพื่อน"
            className="rounded-full bg-slate-800 p-1 text-slate-400 transition hover:bg-slate-700 hover:text-white"
          >
            <X aria-hidden="true" className="h-4 w-4" />
          </button>
        </header>

        {!user ? (
          <div className="px-6 py-10 text-center">
            <UserPlus className="mx-auto mb-3 h-8 w-8 text-slate-600" aria-hidden="true" />
            <p className="text-sm text-slate-300">ต้องเข้าสู่ระบบก่อนจึงจะเพิ่มเพื่อนและส่งคำเชิญเข้าห้องได้</p>
            <p className="mt-1 text-xs text-slate-500">กดปุ่ม &ldquo;เข้าสู่ระบบ / สมัคร&rdquo; ที่หน้าแรกก่อน แล้วกลับมาที่นี่อีกครั้ง</p>
          </div>
        ) : (
          <FriendsPanelBody user={user} hostedRoom={hostedRoom} />
        )}
      </section>
    </div>
  )
}

const FriendsPanelBody: React.FC<{
  user: { id: string; username: string; avatarUrl: string | null }
  hostedRoom: { code: string; mode: RoomMode } | null
}> = ({ user, hostedRoom }) => {
  const { mutate } = useSWRConfig()
  const { data, error, isLoading } = useSWR<FriendsSnapshot, Error>(FRIENDS_KEY, fetchFriends, {
    keepPreviousData: true,
  })
  const [addName, setAddName] = useState('')
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null)
  const [invitedIds, setInvitedIds] = useState<string[]>([])

  const refresh = () => void mutate(FRIENDS_KEY)

  const run = async (action: () => Promise<string | void>, successText?: string) => {
    setBusy(true)
    setFeedback(null)
    try {
      const message = await action()
      if (typeof message === 'string') setFeedback({ tone: 'ok', text: message })
      refresh()
    } catch (caught) {
      setFeedback({ tone: 'error', text: caught instanceof Error ? caught.message : 'ทำรายการไม่สำเร็จ' })
    } finally {
      setBusy(false)
    }
  }

  const handleAddFriend = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const username = addName.trim()
    if (!username || busy) return
    void run(() => sendFriendRequest(username)).then(() => setAddName(''))
  }

  return (
    <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
      <form onSubmit={handleAddFriend} className="flex gap-2">
        <input
          type="text"
          value={addName}
          onChange={(event) => setAddName(event.target.value)}
          placeholder="เพิ่มเพื่อนด้วยชื่อผู้เล่น…"
          aria-label="ชื่อผู้เล่นที่ต้องการเพิ่มเป็นเพื่อน"
          maxLength={24}
          className="min-w-0 flex-1 rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-100 outline-none transition focus:border-amber-500"
        />
        <button
          type="submit"
          disabled={busy || !addName.trim()}
          className="flex shrink-0 items-center gap-1.5 rounded-xl bg-amber-500 px-3 py-2 text-xs font-bold text-slate-950 transition hover:bg-amber-400 disabled:opacity-40"
        >
          {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : <UserPlus className="h-3.5 w-3.5" aria-hidden="true" />}
          เพิ่ม
        </button>
      </form>

      {feedback && (
        <p role="status" className={`rounded-lg px-3 py-2 text-xs ${feedback.tone === 'ok' ? 'bg-emerald-950/60 text-emerald-300' : 'bg-red-950/60 text-red-300'}`}>
          {feedback.text}
        </p>
      )}

      {isLoading && <p className="py-4 text-center text-xs text-slate-500">กำลังโหลดรายชื่อ…</p>}
      {error && !isLoading && <p role="alert" className="rounded-lg bg-red-950/60 px-3 py-2 text-xs text-red-300">{error.message}</p>}

      {data && (
        <>
          {data.incoming.length > 0 && (
            <section aria-label="คำขอเป็นเพื่อน" className="space-y-1.5">
              <h3 className="text-[11px] font-bold uppercase tracking-wider text-slate-400">คำขอเป็นเพื่อน ({data.incoming.length})</h3>
              {data.incoming.map((request) => (
                <RequestRow
                  key={request.id}
                  request={request}
                  busy={busy}
                  onRespond={(id, action) => void run(() => respondToFriendRequest(id, action))}
                />
              ))}
            </section>
          )}

          {data.outgoing.length > 0 && (
            <section aria-label="คำขอที่ส่งไป" className="space-y-1.5">
              <h3 className="text-[11px] font-bold uppercase tracking-wider text-slate-400">รอการยอมรับ ({data.outgoing.length})</h3>
              {data.outgoing.map((request) => (
                <div key={request.id} className="flex items-center gap-2 rounded-xl border border-slate-800 bg-slate-950 px-3 py-2 text-xs">
                  <FriendAvatar name={request.fromName} avatarUrl={request.fromAvatar} />
                  <span className="min-w-0 truncate text-slate-300">{request.fromName}</span>
                  <span className="ml-auto shrink-0 text-[10px] text-slate-500">รอยอมรับ…</span>
                </div>
              ))}
            </section>
          )}

          <section aria-label="รายชื่อเพื่อน" className="space-y-1.5">
            <h3 className="text-[11px] font-bold uppercase tracking-wider text-slate-400">เพื่อนของคุณ ({data.friends.length})</h3>
            {data.friends.length === 0 ? (
              <p className="rounded-xl border border-dashed border-slate-800 px-3 py-4 text-center text-xs text-slate-500">
                ยังไม่มีเพื่อน — เพิ่มด้วยชื่อผู้เล่นด้านบน แล้วกด &ldquo;เชิญ&rdquo; เพื่อดึงเพื่อนเข้าห้องได้เลย
              </p>
            ) : (
              data.friends.map((friend) => (
                <FriendRow
                  key={friend.id}
                  friend={friend}
                  busy={busy}
                  hostedRoom={hostedRoom}
                  alreadyInvited={invitedIds.includes(friend.id)}
                  onInvite={() => void run(() => sendRoomInvite(friend.id, hostedRoom?.code ?? '', hostedRoom?.mode ?? 'DUEL'))}
                  onRemove={() => void run(() => removeFriend(friend.id))}
                />
              ))
            )}
          </section>
        </>
      )}
    </div>
  )
}

const FriendAvatar: React.FC<{ name: string; avatarUrl: string | null }> = ({ avatarUrl }) =>
  avatarUrl ? (
    <img src={avatarUrl} alt="" className="h-7 w-7 shrink-0 rounded-full border border-amber-500/40 object-cover" />
  ) : (
    <span aria-hidden="true" className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-slate-700 bg-slate-800 text-amber-400">
      <Users className="h-3.5 w-3.5" />
    </span>
  )

const RequestRow: React.FC<{ request: FriendRequestEntry; busy: boolean; onRespond: (id: string, action: 'accept' | 'decline') => void }> = ({ request, busy, onRespond }) => (
  <div className="flex items-center gap-2 rounded-xl border border-amber-500/30 bg-amber-950/20 px-3 py-2 text-xs">
    <FriendAvatar name={request.fromName} avatarUrl={request.fromAvatar} />
    <span className="min-w-0 truncate text-slate-200">{request.fromName}</span>
    <div className="ml-auto flex shrink-0 gap-1.5">
      <button
        type="button"
        onClick={() => onRespond(request.id, 'accept')}
        disabled={busy}
        aria-label={`ยอมรับคำขอเป็นเพื่อนของ ${request.fromName}`}
        className="rounded-lg bg-emerald-600 px-2.5 py-1 font-bold text-white transition hover:bg-emerald-500 disabled:opacity-40"
      >
        ยอมรับ
      </button>
      <button
        type="button"
        onClick={() => onRespond(request.id, 'decline')}
        disabled={busy}
        aria-label={`ปฏิเสธคำขอเป็นเพื่อนของ ${request.fromName}`}
        className="rounded-lg bg-slate-800 px-2.5 py-1 text-slate-300 transition hover:bg-slate-700 disabled:opacity-40"
      >
        ปฏิเสธ
      </button>
    </div>
  </div>
)

const FriendRow: React.FC<{
  friend: FriendSummary
  busy: boolean
  hostedRoom: { code: string; mode: RoomMode } | null
  alreadyInvited: boolean
  onInvite: () => void
  onRemove: () => void
}> = ({ friend, busy, hostedRoom, alreadyInvited, onInvite, onRemove }) => (
  <div className="flex items-center gap-2 rounded-xl border border-slate-800 bg-slate-950 px-3 py-2 text-xs">
    <FriendAvatar name={friend.username} avatarUrl={friend.avatarUrl} />
    <span className="min-w-0 truncate text-slate-200">{friend.username}</span>
    <div className="ml-auto flex shrink-0 items-center gap-1.5">
      <button
        type="button"
        onClick={onInvite}
        disabled={busy || hostedRoom === null || alreadyInvited}
        title={hostedRoom ? `ส่งคำเชิญเข้าห้อง ${hostedRoom.code}` : 'สร้างห้องก่อนจึงจะเชิญเพื่อนได้'}
        className={`flex items-center gap-1 rounded-lg px-2.5 py-1 font-bold transition disabled:cursor-not-allowed disabled:opacity-40 ${
          alreadyInvited ? 'bg-emerald-950 text-emerald-400' : 'bg-amber-500 text-slate-950 hover:bg-amber-400'
        }`}
      >
        {alreadyInvited ? <Check className="h-3 w-3" aria-hidden="true" /> : <Send className="h-3 w-3" aria-hidden="true" />}
        {alreadyInvited ? 'เชิญแล้ว' : 'เชิญ'}
      </button>
      <button
        type="button"
        onClick={onRemove}
        disabled={busy}
        aria-label={`ลบ ${friend.username} ออกจากรายชื่อเพื่อน`}
        className="rounded-lg p-1 text-slate-600 transition hover:bg-slate-800 hover:text-red-400 disabled:opacity-40"
      >
        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
      </button>
    </div>
  </div>
)
