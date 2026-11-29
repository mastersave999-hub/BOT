'use client';

import React, { useEffect, useState } from 'react';
import { Music, VolumeX } from 'lucide-react';
import {
  lobbyMusicManager,
  subscribeSoundPreferences,
} from '../../engine/audio';

interface LobbyMusicToggleProps {
  compact?: boolean;
}

export const LobbyMusicToggle: React.FC<LobbyMusicToggleProps> = ({ compact = false }) => {
  const [muted, setMuted] = useState(false);

  useEffect(() => {
    setMuted(lobbyMusicManager.isMuted());
    return subscribeSoundPreferences(() => {
      setMuted(lobbyMusicManager.isMuted());
    });
  }, []);

  const handleToggle = () => {
    lobbyMusicManager.toggleMute();
    setMuted(lobbyMusicManager.isMuted());
  };

  return (
    <button
      type="button"
      onClick={handleToggle}
      aria-pressed={!muted}
      aria-label={muted ? 'เปิดเพลงล็อบบี้' : 'ปิดเพลงล็อบบี้'}
      title={muted ? 'เปิดเพลงล็อบบี้' : 'ปิดเพลงล็อบบี้'}
      className={
        compact
          ? 'inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs font-semibold text-slate-200 transition hover:border-amber-500/60 hover:text-amber-300'
          : 'inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-amber-500/35 bg-slate-950/75 px-3 py-1.5 text-xs font-semibold text-amber-200 shadow transition hover:border-amber-400 hover:bg-slate-900 hover:text-amber-300'
      }
    >
      {muted ? (
        <VolumeX className="h-3.5 w-3.5 shrink-0 text-slate-400" aria-hidden="true" />
      ) : (
        <Music className="h-3.5 w-3.5 shrink-0 text-amber-400" aria-hidden="true" />
      )}
      <span>{muted ? 'ปิดเพลง' : 'เพลงล็อบบี้'}</span>
    </button>
  );
};
