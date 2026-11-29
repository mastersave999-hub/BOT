'use client';

import React from 'react';
import { Flame, ShieldAlert, Sparkles, Swords, Zap } from 'lucide-react';

export interface CombatVfxEvent {
  id: string;
  kind: 'ATTACK' | 'DAMAGE' | 'LIFE_BREAK' | 'SUMMON' | 'MAGIC' | 'TURN';
  title: string;
  subtitle?: string;
}

export interface FriendEmoteBubble {
  id: string;
  senderName: string;
  text: string;
  isMe: boolean;
}

export const FRIEND_EMOTE_PRESETS = [
  { id: 'greet', text: 'สวัสดีเพื่อน! ลุยกันเลย' },
  { id: 'nice', text: 'ช็อตนี้สวยมาก!' },
  { id: 'think', text: 'ขอคิดแป๊บนะ…' },
  { id: 'close', text: 'เกือบไปแล้ว!' },
  { id: 'gg', text: 'สุดยอดเลย GG!' },
  { id: 'rematch', text: 'ขออีกรอบนะ!' },
] as const;

export const CombatVfxLayer: React.FC<{
  vfxQueue: CombatVfxEvent[];
  emoteBubbles: FriendEmoteBubble[];
}> = ({ vfxQueue, emoteBubbles }) => {
  if (vfxQueue.length === 0 && emoteBubbles.length === 0) return null;

  return (
    <div className="pointer-events-none fixed inset-0 z-[55] flex flex-col items-center justify-center overflow-hidden">
      {/* Friend Emote Toasts (top-right safe area, never covering center playmat) */}
      {emoteBubbles.length > 0 && (
        <div className="fixed right-3 top-14 flex max-w-[16rem] flex-col items-end gap-1.5 sm:right-5">
          {emoteBubbles.map((bubble) => (
            <div
              key={bubble.id}
              className={`bot-vfx-float rounded-xl border px-3 py-1.5 text-xs shadow-xl backdrop-blur-sm ${
                bubble.isMe
                  ? 'border-amber-400/50 bg-amber-950/90 text-amber-100'
                  : 'border-emerald-400/50 bg-slate-900/95 text-slate-100'
              }`}
            >
              <span className="block text-[10px] font-bold text-amber-300">{bubble.senderName}</span>
              <span className="font-medium">{bubble.text}</span>
            </div>
          ))}
        </div>
      )}

      {/* Center-stage non-blocking Combat & Action Callouts */}
      {vfxQueue.slice(-2).map((vfx) => {
        const tone =
          vfx.kind === 'LIFE_BREAK'
            ? 'border-rose-400/80 bg-rose-950/90 text-rose-100 shadow-[0_0_32px_rgba(244,63,94,0.45)]'
            : vfx.kind === 'ATTACK' || vfx.kind === 'DAMAGE'
              ? 'border-amber-400/75 bg-red-950/90 text-amber-100 shadow-[0_0_28px_rgba(239,68,68,0.35)]'
              : vfx.kind === 'MAGIC'
                ? 'border-violet-400/75 bg-violet-950/90 text-violet-100 shadow-[0_0_24px_rgba(139,92,246,0.35)]'
                : vfx.kind === 'SUMMON'
                  ? 'border-emerald-400/70 bg-slate-900/90 text-emerald-100 shadow-[0_0_24px_rgba(16,185,129,0.28)]'
                  : 'border-amber-400/60 bg-slate-950/90 text-amber-200 shadow-2xl';

        const Icon =
          vfx.kind === 'LIFE_BREAK'
            ? ShieldAlert
            : vfx.kind === 'ATTACK' || vfx.kind === 'DAMAGE'
              ? Swords
              : vfx.kind === 'MAGIC'
                ? Zap
                : vfx.kind === 'SUMMON'
                  ? Sparkles
                  : Flame;

        return (
          <div
            key={vfx.id}
            className={`bot-vfx-burst my-1 flex items-center gap-2.5 rounded-2xl border px-4 py-2 backdrop-blur-sm ${tone}`}
          >
            <Icon className="h-5 w-5 shrink-0" aria-hidden="true" />
            <div className="text-left">
              <p className="text-xs font-extrabold tracking-wide sm:text-sm">{vfx.title}</p>
              {vfx.subtitle && (
                <p className="text-[10px] opacity-90 sm:text-xs">{vfx.subtitle}</p>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
};
