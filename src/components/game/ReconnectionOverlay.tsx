'use client';

import React, { useEffect, useState } from 'react';
import { Loader2, LogOut, WifiOff } from 'lucide-react';
import { HEARTBEAT_TIMEOUT_MS, type ConnectionStatusInfo } from '../../engine/multiplayer';
import { useDialogA11y } from '../ui/useDialogA11y';

interface ReconnectionOverlayProps {
  status: ConnectionStatusInfo;
  roomCode?: string;
  reconnectingNames?: string[];
  onLeaveMatch: () => void;
}

function computeRemainingSeconds(deadlineAt: number | undefined, now: number): number {
  if (!deadlineAt) return Math.ceil(HEARTBEAT_TIMEOUT_MS / 1000);
  return Math.max(0, Math.ceil((deadlineAt - now) / 1000));
}

/**
 * Full-screen Reconnecting modal overlay shown when the match cannot continue
 * until the peer link recovers (Guest waiting for Host, Host reclaiming roomId,
 * or all opponents temporarily disconnected). Always offers a manual Leave Match
 * button so the player is never trapped if the opponent actually quit.
 */
export const ReconnectionOverlay: React.FC<ReconnectionOverlayProps> = ({
  status,
  roomCode,
  reconnectingNames = [],
  onLeaveMatch,
}) => {
  const isBlocking = status.state === 'RECONNECTING';
  const [now, setNow] = useState<number>(() => Date.now());
  const dialogRef = useDialogA11y({ isOpen: isBlocking });

  useEffect(() => {
    if (!isBlocking && reconnectingNames.length === 0) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(timer);
  }, [isBlocking, reconnectingNames.length, status.deadlineAt]);

  const totalSeconds = Math.max(1, Math.ceil(HEARTBEAT_TIMEOUT_MS / 1000));
  const remainingSeconds = computeRemainingSeconds(status.deadlineAt, now);
  const progressPct = Math.max(0, Math.min(100, (remainingSeconds / totalSeconds) * 100));

  if (isBlocking) {
    return (
      <div
        role="dialog"
        aria-modal="true"
        aria-label="กำลังเชื่อมต่อกลับเข้าห้อง"
        data-testid="reconnection-overlay"
        className="fixed inset-0 z-[75] flex items-center justify-center bg-slate-950/90 p-4 backdrop-blur-md safe-top safe-bottom"
      >
        <div
          ref={dialogRef}
          tabIndex={-1}
          className="bot-modal-in w-full max-w-sm space-y-4 rounded-2xl border-2 border-amber-500/70 bg-slate-900 p-6 text-center shadow-2xl outline-none"
        >
          <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-full border border-amber-500/40 bg-amber-950/50">
            <Loader2 className="h-7 w-7 animate-spin text-amber-400" aria-hidden="true" />
          </div>

          <div className="space-y-1.5">
            <h2 className="text-lg font-black text-amber-300">กำลังเชื่อมต่อใหม่…</h2>
            <p className="text-xs leading-relaxed text-slate-200">
              {status.reason ?? 'การเชื่อมต่อขาดชั่วคราว — กำลังพยายามเชื่อมต่อกลับเข้าสู่แมตช์'}
            </p>
            {roomCode && (
              <p className="font-mono text-[11px] font-semibold tracking-wider text-amber-400/90">
                ห้อง {roomCode}
              </p>
            )}
            {reconnectingNames.length > 0 && (
              <p className="text-[11px] text-slate-400">
                รอผู้เล่น: <span className="font-semibold text-amber-200">{reconnectingNames.join(', ')}</span>
              </p>
            )}
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-[11px] text-slate-300">
              <span>เวลาที่เหลือก่อนหมดเวลา</span>
              <span
                data-testid="reconnection-countdown"
                className="font-mono font-bold tabular-nums text-amber-300"
              >
                {remainingSeconds} วินาที
              </span>
            </div>
            <div className="h-2 w-full overflow-hidden rounded-full bg-slate-800">
              <div
                className="h-full rounded-full bg-gradient-to-r from-amber-500 to-emerald-400 transition-[width] duration-300"
                style={{ width: `${progressPct}%` }}
              />
            </div>
          </div>

          <button
            type="button"
            onClick={onLeaveMatch}
            className="flex min-h-11 w-full items-center justify-center gap-2 rounded-xl border border-red-500/60 bg-red-950/60 px-4 py-2.5 text-sm font-bold text-red-100 transition hover:bg-red-900/75"
          >
            <LogOut className="h-4 w-4" aria-hidden="true" />
            ออกจากห้อง (Leave Match)
          </button>
        </div>
      </div>
    );
  }

  // Non-blocking top banner for 3-4 player Ad-Mua when a subset of players are reconnecting.
  if (status.state === 'CONNECTED' && reconnectingNames.length > 0) {
    return (
      <div
        role="status"
        aria-live="polite"
        data-testid="reconnection-banner"
        className="z-30 flex flex-wrap items-center justify-between gap-2 border-b border-amber-500/40 bg-amber-950/90 px-4 py-1.5 text-xs font-semibold text-amber-100"
      >
        <span className="flex items-center gap-2">
          <WifiOff className="h-3.5 w-3.5 shrink-0 text-amber-400" aria-hidden="true" />
          <span>
            กำลังรอ {reconnectingNames.join(', ')} เชื่อมต่อกลับ… (เหลือ{' '}
            <span className="font-mono tabular-nums text-amber-300">{remainingSeconds}</span> วินาที)
          </span>
        </span>
      </div>
    );
  }

  return null;
};
