'use client'

import React, { useState } from 'react'
import useSWR, { useSWRConfig } from 'swr'
import { ArrowLeft, Check, Loader2, Send, Trash2, UserPlus, Users } from 'lucide-react'
import type { FriendRequestEntry, FriendSummary, FriendsSnapshot } from '../../engine/authTypes'
import {
  fetchFriends,
  removeFriend,
  respondToFriendRequest,
  sendFriendRequest,
} from '../../engine/friendsService'

// Shared SWR key so the lobby invite strip and this screen read the same snapshot.
export const FRIENDS_KEY = 'friends-snapshot'

export interface FriendsUser {
  id: string
  username: string
  avatarUrl: string | null
}

interface FriendsScreenProps {
  user: FriendsUser | null
  onBack: () => void
}

/**
 * Dedicated full-page friends menu — separate from the online lobby.
 * A real page with a working back button, not an overlay, so it can never trap the player.
 */
export const FriendsScreen: React.FC<FriendsScreenProps> = ({ user, onBack }) => {
  const { data } = useSWR<FriendsSnapshot, Error>(user ? FRIENDS_KEY : null, fetchFriends, {
    refreshInterval: 15000,
    keepPreviousData: true,
  })
  const pendingRequestCount = data?.incoming.length ?? 0

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 font-kanit flex flex-col items-center p-6">
      <header className="w-full max-w-2xl grid grid-cols-[auto_1fr_auto] items-center gap-2 py-4 border-b border-slate-800">
        <button
          type="button"
          onClick={onBack}
          className="whitespace-nowrap p-2 rounded-lg bg-slate-900 hover:bg-slate-800 text-slate-300 text-xs font-semibold flex items-center gap-1.5 transition"
        >
          <ArrowLeft className="w-4 h-4" /> ย้อนกลับ
        </button>
        <h1 className="text-center text-base sm:text-lg font-bold text-amber-400">เพื่อน</h1>
        <span className="w-[92px]" aria-hidden="true" />
      </header>

      <main className="w-full max-w-2xl flex-1 py-6">
        {!user ? (
          <div className="rounded-2xl border border-slate-800 bg-slate-900/90 p-8 text-center">
            <UserPlus className="mx-auto mb-3 h-8 w-8 text-slate-600" aria-hidden="true" />
            <p className="text-sm text-slate-300">ต้องเข้าสู่ระบบก่อนจึงจะเพิ่มเพื่อนและส่งคำเชิญเข้าห้องได้</p>
            <p className="mt-1 text-xs text-slate-500">กดปุ่ม &ldquo;เข้าสู่ระบบ / สมัคร&rdquo; ที่หน้าแรกก่อน แล้วกลับมาที่เมนูเพื่อนอีกครั้ง</p>
          </div>
        ) : (
          <FriendsManager />
        )}
      </main>
    </div>
  )
}

const FriendsManager: React.FC = () => {
  const { mutate } = useSWRConfig()
  const { data, error, isLoading } = useSWR<FriendsSnapshot, Error>(FRIENDS_KEY, fetchFriends, {
    keepPreviousData: true,
  })
  const [addName, setAddName] = useState('')
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null)

  const refresh = () => void mutate(FRIENDS_KEY)

  const run = async (action: () => Promise<string | void>, successText?: string) => {
    setBusy(true)
    setFeedback(null)
    try {
      const message = await action()
      if (typeof message === 'string') setFeedback({ tone: 'ok', text: message })
      else if (successText) setFeedback({ tone: 'ok', text: successText })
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
    <div className="space-y-4">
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
              <h2 className="text-[11px] font-bold uppercase tracking-wider text-slate-400">คำขอเป็นเพื่อน ({data.incoming.length})</h2>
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
              <h2 className="text-[11px] font-bold uppercase tracking-wider text-slate-400">รอการยอมรับ ({data.outgoing.length})</h2>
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
            <h2 className="text-[11px] font-bold uppercase tracking-wider text-slate-400">เพื่อนของคุณ ({data.friends.length})</h2>
            {data.friends.length === 0 ? (
              <p className="rounded-xl border border-dashed border-slate-800 px-3 py-4 text-center text-xs text-slate-500">
                ยังไม่มีเพื่อน — เพิ่มด้วยชื่อผู้เล่นด้านบน แล้วสร้างห้องใน &ldquo;ห้องออนไลน์&rdquo; เพื่อกดเชิญเพื่อนเข้าห้องได้
              </p>
            ) : (
              data.friends.map((friend) => (
                <FriendRow
                  key={friend.id}
                  friend={friend}
                  busy={busy}
                  onInvite={() => setFeedback({ tone: 'ok', text: 'สร้างห้องในเมนู “ห้องออนไลน์” ก่อน แล้วกดปุ่มเชิญข้างชื่อเพื่อนในห้องได้เลย' })}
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

export const FriendAvatar: React.FC<{ name: string; avatarUrl: string | null }> = ({ avatarUrl }) =>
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
  onInvite: () => void
  onRemove: () => void
}> = ({ friend, busy, onInvite, onRemove }) => (
  <div className="flex items-center gap-2 rounded-xl border border-slate-800 bg-slate-950 px-3 py-2 text-xs">
    <FriendAvatar name={friend.username} avatarUrl={friend.avatarUrl} />
    <span className="min-w-0 truncate text-slate-200">{friend.username}</span>
    <div className="ml-auto flex shrink-0 items-center gap-1.5">
      <button
        type="button"
        onClick={onInvite}
        disabled={busy}
        title="สร้างห้องในเมนู “ห้องออนไลน์” ก่อน จึงจะเชิญเพื่อนเข้าห้องได้"
        className="flex items-center gap-1 rounded-lg bg-slate-800 px-2.5 py-1 font-bold text-slate-300 transition hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-40"
      >
        <Send className="h-3 w-3" aria-hidden="true" />
        เชิญเข้าห้อง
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

