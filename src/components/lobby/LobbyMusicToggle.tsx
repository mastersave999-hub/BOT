'use client';

import React, { useEffect, useRef, useState } from 'react';
import { Minus, Music, Plus, SlidersHorizontal, VolumeX } from 'lucide-react';
import {
  lobbyMusicManager,
  subscribeSoundPreferences,
} from '../../engine/audio';

interface LobbyMusicToggleProps {
  compact?: boolean;
  variant?: 'dark' | 'notebook';
  hideSlider?: boolean;
}

export const LobbyMusicToggle: React.FC<LobbyMusicToggleProps> = ({
  compact = false,
  variant = 'dark',
  hideSlider = false,
}) => {
  const [muted, setMuted] = useState(false);
  const [volumePct, setVolumePct] = useState(25);
  const [sliderOpen, setSliderOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const syncState = () => {
      setMuted(lobbyMusicManager.isMuted());
      setVolumePct(Math.round(lobbyMusicManager.getVolume() * 100));
    };
    syncState();
    return subscribeSoundPreferences(syncState);
  }, []);

  useEffect(() => {
    if (!sliderOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setSliderOpen(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [sliderOpen]);

  const handleToggle = () => {
    lobbyMusicManager.toggleMute();
    setMuted(lobbyMusicManager.isMuted());
  };

  const applyVolumePct = (nextPct: number) => {
    const clamped = Math.max(0, Math.min(100, Math.round(nextPct)));
    setVolumePct(clamped);
    lobbyMusicManager.setVolume(clamped / 100);
    setMuted(lobbyMusicManager.isMuted());
  };

  const handleVolumeChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    applyVolumePct(Number(event.target.value));
  };

  const isNotebook = variant === 'notebook';
  const shellClass = isNotebook
    ? `inline-flex shrink-0 items-center ${hideSlider ? '' : 'divide-x divide-white/20 '}rounded-xl border border-white/25 bg-neutral-900 text-xs font-bold text-white`
    : compact
      ? 'inline-flex shrink-0 items-center divide-x divide-slate-700/80 rounded-lg border border-slate-700 bg-slate-900 text-xs font-semibold text-slate-200'
      : 'inline-flex shrink-0 items-center divide-x divide-amber-500/25 rounded-lg border border-amber-500/35 bg-slate-950/75 text-xs font-semibold text-amber-200 shadow';

  return (
    <div ref={containerRef} className="relative inline-flex shrink-0">
      <div className={shellClass}>
        <button
          type="button"
          onClick={handleToggle}
          aria-pressed={!muted}
          aria-label={muted ? 'เปิดเพลงล็อบบี้' : 'ปิดเพลงล็อบบี้'}
          title={muted ? 'เปิดเพลงล็อบบี้' : 'ปิดเพลงล็อบบี้'}
          className={
            isNotebook
              ? `inline-flex min-h-9 items-center gap-1.5 whitespace-nowrap ${hideSlider ? 'rounded-xl' : 'rounded-l-xl'} px-2.5 py-1.5 transition hover:bg-neutral-800`
              : compact
                ? 'inline-flex items-center gap-1.5 whitespace-nowrap rounded-l-lg px-2.5 py-2 transition hover:bg-slate-800 hover:text-amber-300'
                : 'inline-flex items-center gap-1.5 whitespace-nowrap rounded-l-lg px-2.5 py-1.5 transition hover:bg-slate-900 hover:text-amber-300'
          }
        >
          {muted ? (
            <VolumeX className={`h-3.5 w-3.5 shrink-0 ${isNotebook ? 'text-neutral-400' : 'text-slate-400'}`} aria-hidden="true" />
          ) : (
            <Music className={`h-3.5 w-3.5 shrink-0 ${isNotebook ? 'text-amber-300' : 'text-amber-400'}`} aria-hidden="true" />
          )}
          <span className={isNotebook ? 'hidden md:inline' : ''}>{muted ? 'ปิดเพลง' : 'เพลงล็อบบี้'}</span>
        </button>

        {!hideSlider && (
          <button
            type="button"
            onClick={() => setSliderOpen((prev) => !prev)}
            aria-expanded={sliderOpen}
            aria-label="ปรับระดับเสียงเพลงล็อบบี้"
            title="ปรับระดับเสียงเพลงล็อบบี้"
            className={
              isNotebook
                ? 'inline-flex min-h-9 items-center justify-center rounded-r-xl px-2 py-1.5 text-neutral-300 transition hover:bg-neutral-800 hover:text-white'
                : compact
                  ? 'inline-flex items-center justify-center rounded-r-lg px-2 py-2 text-slate-400 transition hover:bg-slate-800 hover:text-amber-300'
                  : 'inline-flex items-center justify-center rounded-r-lg px-2 py-1.5 text-amber-300/80 transition hover:bg-slate-900 hover:text-amber-200'
            }
          >
            <SlidersHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        )}
      </div>

      {!hideSlider && sliderOpen && (
        <>
          <div
            aria-hidden="true"
            onClick={() => setSliderOpen(false)}
            className="fixed inset-0 z-40"
          />
          <div
            role="dialog"
            aria-label="ปรับระดับเสียงเพลงล็อบบี้"
            className={
              isNotebook
                ? 'bot-comic-card absolute right-0 top-full z-50 mt-2 w-60 rounded-2xl p-3 text-left text-black'
                : 'absolute right-0 top-full z-50 mt-1.5 w-60 rounded-xl border border-amber-500/35 bg-slate-950/95 p-3 text-left shadow-2xl backdrop-blur-md'
            }
          >
          <div className={`mb-2 flex items-center justify-between text-[11px] font-bold ${isNotebook ? 'text-neutral-800' : 'text-slate-300'}`}>
            <span>ระดับเสียงเพลง</span>
            <span className={`tabular-nums ${isNotebook ? 'text-black' : 'text-amber-300'}`}>{muted ? 'ปิดอยู่' : `${volumePct}%`}</span>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => applyVolumePct(volumePct - 10)}
              disabled={volumePct <= 0}
              aria-label="ลดเสียงเพลง"
              title="ลดเสียงเพลง (-10%)"
              className={
                isNotebook
                  ? 'inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border-2 border-black bg-white text-black transition hover:bg-neutral-100 disabled:cursor-not-allowed disabled:opacity-40'
                  : 'inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-slate-700 bg-slate-900 text-slate-200 transition hover:border-amber-400/50 hover:bg-slate-800 hover:text-amber-300 disabled:cursor-not-allowed disabled:opacity-40'
              }
            >
              <Minus className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
            <input
              type="range"
              min={0}
              max={100}
              step={1}
              value={volumePct}
              onChange={handleVolumeChange}
              aria-label="ความดังเพลงล็อบบี้"
              aria-valuetext={muted ? `ปิดอยู่ (ตั้งไว้ ${volumePct}%)` : `${volumePct}%`}
              className={`h-3 w-full cursor-pointer touch-none select-none ${isNotebook ? 'accent-black' : 'accent-amber-400'}`}
            />
            <button
              type="button"
              onClick={() => applyVolumePct(volumePct + 10)}
              disabled={volumePct >= 100}
              aria-label="เพิ่มเสียงเพลง"
              title="เพิ่มเสียงเพลง (+10%)"
              className={
                isNotebook
                  ? 'inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border-2 border-black bg-white text-black transition hover:bg-neutral-100 disabled:cursor-not-allowed disabled:opacity-40'
                  : 'inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-slate-700 bg-slate-900 text-slate-200 transition hover:border-amber-400/50 hover:bg-slate-800 hover:text-amber-300 disabled:cursor-not-allowed disabled:opacity-40'
              }
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>
          </div>
        </>
      )}
    </div>
  );
};
