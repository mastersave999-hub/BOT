'use client';

import React, { useState } from 'react';
import useSWR from 'swr';
import { Check, Send } from 'lucide-react';
import { fetchFriends, sendRoomInvite, type FriendsSnapshot } from '../../engine/friendsService';
import { FRIENDS_KEY } from '../friends/FriendsScreen';

interface RoomInviteStripProps {
  user: { id: string; username: string; avatarUrl?: string | null } | null;
  roomCode: string;
  mode: 'DUEL' | 'AD_MUA';
}

export const RoomInviteStrip: React.FC<RoomInviteStripProps> = ({ user, roomCode, mode }) => {
  const [invitedIds, setInvitedIds] = useState<string[]>([]);
  const { data: snapshot } = useSWR<FriendsSnapshot>(
    user ? FRIENDS_KEY : null,
    fetchFriends
  );

  const friends = snapshot?.friends ?? [];
  if (!user || friends.length === 0) return null;

  const handleInvite = async (friendId: string) => {
    if (invitedIds.includes(friendId)) return;
    await sendRoomInvite(friendId, roomCode, mode);
    setInvitedIds(prev => [...prev, friendId]);
  };

  return (
    <div className="space-y-1.5 rounded-xl border border-amber-500/30 bg-slate-950/70 p-2.5 text-left">
      <p className="text-[10px] font-bold uppercase tracking-wider text-amber-300">
        ชวนเพื่อนเข้าห้อง
      </p>
      <div className="flex flex-wrap gap-1.5">
        {friends.map(friend => {
          const sent = invitedIds.includes(friend.id);
          return (
            <button
              key={friend.id}
              type="button"
              disabled={sent}
              onClick={() => void handleInvite(friend.id)}
              className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] font-bold transition ${
                sent
                  ? 'border-emerald-500/40 bg-emerald-950/50 text-emerald-200'
                  : 'border-amber-500/40 bg-amber-950/40 text-amber-200 hover:bg-amber-900/50'
              }`}
            >
              {sent ? (
                <Check className="h-3 w-3" aria-hidden="true" />
              ) : (
                <Send className="h-3 w-3" aria-hidden="true" />
              )}
              <span>{friend.username}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
};
