'use client';

import React, { useState } from 'react';
import useSWR from 'swr';
import { ArrowLeft, Check, UserMinus, UserPlus, Users, X } from 'lucide-react';
import type { UserAccount } from '../../engine/authTypes';
import {
  fetchFriends,
  removeFriend,
  respondFriendRequest,
  sendFriendRequest,
  type FriendsSnapshot
} from '../../engine/friendsService';

export const FRIENDS_KEY = 'bot-friends-snapshot';

interface FriendsScreenProps {
  user: UserAccount | null;
  onBack: () => void;
}

export const FriendsScreen: React.FC<FriendsScreenProps> = ({ user, onBack }) => {
  const [usernameInput, setUsernameInput] = useState('');
  const [feedback, setFeedback] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const { data: snapshot, mutate } = useSWR<FriendsSnapshot>(
    user ? FRIENDS_KEY : null,
    fetchFriends
  );

  const handleAddFriend = async (event: React.FormEvent) => {
    event.preventDefault();
    const target = usernameInput.trim();
    if (!target || submitting) return;
    setErrorMsg(null);
    setFeedback(null);
    setSubmitting(true);
    try {
      const next = await sendFriendRequest(target);
      await mutate(next, false);
      setUsernameInput('');
      setFeedback(`ส่งคำขอเป็นเพื่อนถึง "${target}" แล้ว`);
    } catch (error) {
      setErrorMsg(error instanceof Error ? error.message : 'ส่งคำขอเพื่อนไม่สำเร็จ');
    } finally {
      setSubmitting(false);
    }
  };

  const handleRespond = async (requestId: string, action: 'accept' | 'decline') => {
    setErrorMsg(null);
    try {
      const next = await respondFriendRequest(requestId, action);
      await mutate(next, false);
    } catch (error) {
      setErrorMsg(error instanceof Error ? error.message : 'ตอบคำขอเพื่อนไม่สำเร็จ');
    }
  };

  const handleRemove = async (friendId: string) => {
    setErrorMsg(null);
    try {
      const next = await removeFriend(friendId);
      await mutate(next, false);
    } catch (error) {
      setErrorMsg(error instanceof Error ? error.message : 'ลบเพื่อนไม่สำเร็จ');
    }
  };

  const friends = snapshot?.friends ?? [];
  const incoming = snapshot?.incoming ?? [];
  const outgoing = snapshot?.outgoing ?? [];

  return (
    <div className="bot-felt safe-top safe-bottom min-h-[100dvh] text-slate-100 px-4 py-4 sm:px-6">
      <div className="mx-auto max-w-2xl space-y-5">
        <div className="flex items-center justify-between gap-3 border-b border-amber-500/20 pb-3">
          <button
            type="button"
            onClick={onBack}
            className="inline-flex min-h-10 items-center gap-1.5 rounded-xl border border-slate-700 bg-slate-900/90 px-3 py-1.5 text-xs font-bold text-slate-200 transition hover:border-amber-400/50 hover:text-white"
          >
            <ArrowLeft className="h-4 w-4" aria-hidden="true" />
            กลับหน้าหลัก
          </button>
          <h1 className="flex items-center gap-2 text-base font-black text-amber-300">
            <Users className="h-4 w-4 text-amber-400" aria-hidden="true" />
            รายชื่อเพื่อน
          </h1>
          <div className="w-20" />
        </div>

        {!user ? (
          <div className="bot-panel rounded-2xl p-6 text-center text-sm text-slate-200">
            กรุณาเข้าสู่ระบบก่อนใช้งานรายชื่อเพื่อนและคำเชิญเข้าห้อง
          </div>
        ) : (
          <>
            <form
              onSubmit={handleAddFriend}
              className="bot-panel flex gap-2 rounded-2xl p-3"
            >
              <input
                type="text"
                value={usernameInput}
                onChange={event => setUsernameInput(event.target.value)}
                aria-label="ชื่อผู้เล่นที่ต้องการเพิ่มเพื่อน"
                placeholder="พิมพ์ชื่อผู้เล่นเพื่อส่งคำขอเป็นเพื่อน..."
                className="flex-1 rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white placeholder:text-slate-400 focus:border-amber-400"
              />
              <button
                type="submit"
                disabled={!usernameInput.trim() || submitting}
                className="inline-flex min-h-10 items-center gap-1.5 rounded-xl bg-amber-500 px-3.5 py-2 text-xs font-bold text-slate-950 transition hover:bg-amber-400 disabled:opacity-40"
              >
                <UserPlus className="h-3.5 w-3.5" aria-hidden="true" />
                {submitting ? 'กำลังส่ง...' : 'เพิ่มเพื่อน'}
              </button>
            </form>

            {errorMsg && (
              <p role="alert" className="rounded-xl border border-red-500/40 bg-red-950/50 px-3 py-2 text-xs text-red-200">
                {errorMsg}
              </p>
            )}

            {feedback && (
              <p role="status" aria-live="polite" className="rounded-xl border border-emerald-500/40 bg-emerald-950/50 px-3 py-2 text-xs text-emerald-200">
                {feedback}
              </p>
            )}

            {incoming.length > 0 && (
              <section className="bot-panel space-y-2 rounded-2xl p-4">
                <h2 className="text-xs font-black uppercase tracking-wider text-amber-300">
                  คำขอเป็นเพื่อนที่รอตอบรับ ({incoming.length})
                </h2>
                <div className="space-y-2">
                  {incoming.map(req => (
                    <div
                      key={req.id}
                      className="flex items-center justify-between gap-2 rounded-xl border border-slate-800 bg-slate-950/80 px-3 py-2"
                    >
                      <span className="truncate text-xs font-bold text-white">{req.fromName}</span>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => void handleRespond(req.id, 'accept')}
                          className="inline-flex min-h-8 items-center gap-1 rounded-lg bg-emerald-600 px-2.5 py-1 text-[11px] font-bold text-white hover:bg-emerald-500"
                        >
                          <Check className="h-3 w-3" aria-hidden="true" />
                          ยอมรับ
                        </button>
                        <button
                          type="button"
                          aria-label={`ปฏิเสธคำขอเป็นเพื่อนจาก ${req.fromName}`}
                          onClick={() => void handleRespond(req.id, 'decline')}
                          className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-slate-700 bg-slate-800 text-slate-300 hover:bg-slate-700 hover:text-white"
                        >
                          <X className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            )}

            <section className="space-y-2 rounded-2xl border border-slate-800 bg-slate-900/70 p-4">
              <h2 className="text-xs font-black uppercase tracking-wider text-slate-300">
                เพื่อนของคุณ ({friends.length})
              </h2>
              {friends.length === 0 ? (
                <p className="py-4 text-center text-xs text-slate-500">
                  ยังไม่มีรายชื่อเพื่อนในตอนนี้
                </p>
              ) : (
                <div className="space-y-2">
                  {friends.map(friend => (
                    <div
                      key={friend.id}
                      className="flex items-center justify-between gap-2 rounded-xl border border-slate-800 bg-slate-950/80 px-3 py-2"
                    >
                      <span className="truncate text-xs font-bold text-white">{friend.username}</span>
                      <button
                        type="button"
                        onClick={() => void handleRemove(friend.id)}
                        className="inline-flex items-center gap-1 rounded-lg border border-red-500/40 px-2 py-1 text-[10px] font-bold text-red-300 hover:bg-red-950/50"
                      >
                        <UserMinus className="h-3 w-3" aria-hidden="true" />
                        ลบ
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </section>

            {outgoing.length > 0 && (
              <section className="space-y-2 rounded-2xl border border-slate-800 bg-slate-900/70 p-4">
                <h2 className="text-xs font-black uppercase tracking-wider text-slate-400">
                  คำขอที่ส่งออก ({outgoing.length})
                </h2>
                <div className="space-y-1.5">
                  {outgoing.map(req => (
                    <div
                      key={req.id}
                      className="flex items-center justify-between rounded-xl border border-slate-800 bg-slate-950/60 px-3 py-1.5 text-xs text-slate-300"
                    >
                      <span className="truncate">{req.fromName}</span>
                      <span className="text-[10px] text-amber-300/80">รอตอบรับ</span>
                    </div>
                  ))}
                </div>
              </section>
            )}
          </>
        )}
      </div>
    </div>
  );
};
