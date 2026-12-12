'use client';

import React, { useEffect, useRef, useState } from 'react';
import {
  Check,
  Minus,
  Moon,
  Music,
  NotebookPen,
  Plus,
  Settings,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import type { LobbyThemeId } from '../../hooks/useLobbyTheme';
import type { PlaymatThemeId } from '../game/playmatThemes';
import {
  getSoundPreferences,
  lobbyMusicManager,
  playGameSfx,
  setSoundPreferences,
  subscribeSoundPreferences,
  type SoundPreferences,
} from '../../engine/audio';

export interface LobbySettingsModalProps {
  open: boolean;
  lobbyTheme: LobbyThemeId;
  playmatThemeId: PlaymatThemeId;
  onChangeLobbyTheme: (next: LobbyThemeId) => void;
  onChangePlaymatTheme: (next: PlaymatThemeId) => void;
  onClose: () => void;
}

export const LobbySettingsModal: React.FC<LobbySettingsModalProps> = ({
  open,
  lobbyTheme,
  playmatThemeId,
  onChangeLobbyTheme,
  onChangePlaymatTheme,
  onClose,
}) => {
  const [soundPrefs, setSoundPrefsState] = useState<SoundPreferences>(() => getSoundPreferences());
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setSoundPrefsState(getSoundPreferences());
    const unsubscribe = subscribeSoundPreferences((next) => {
      setSoundPrefsState(next);
    });
    const timer = window.setTimeout(() => {
      closeButtonRef.current?.focus();
    }, 0);
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      unsubscribe();
      window.clearTimeout(timer);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [open, onClose]);

  if (!open) return null;

  const isDark = lobbyTheme === 'notebookDark';
  const bgmMuted = soundPrefs.muted || soundPrefs.bgmMuted || soundPrefs.bgmVolume <= 0.01;
  const sfxMuted = soundPrefs.muted || soundPrefs.volume <= 0.01;
  const bgmPct = Math.round(soundPrefs.bgmVolume * 100);
  const sfxPct = Math.round(soundPrefs.volume * 100);

  const handleToggleBgm = () => {
    const next = lobbyMusicManager.toggleMute();
    setSoundPrefsState(next);
  };

  const handleBgmVolume = (nextPct: number) => {
    const clamped = Math.max(0, Math.min(100, Math.round(nextPct)));
    const next = lobbyMusicManager.setVolume(clamped / 100);
    setSoundPrefsState(next);
  };

  const handleToggleSfx = () => {
    const nextMuted = !sfxMuted;
    const next = setSoundPreferences({
      muted: nextMuted,
      ...(!nextMuted && soundPrefs.volume <= 0.01 ? { volume: 0.55 } : {}),
    });
    setSoundPrefsState(next);
    if (!next.muted) {
      playGameSfx('tap');
    }
  };

  const handleSfxVolume = (nextPct: number) => {
    const clamped = Math.max(0, Math.min(100, Math.round(nextPct)));
    const next = setSoundPreferences({
      volume: clamped / 100,
      muted: clamped <= 0,
    });
    setSoundPrefsState(next);
  };

  const cardSurface = isDark
    ? 'bot-comic-card-dark bg-slate-900 text-slate-100'
    : 'bot-comic-card bg-[#FCFCFA] text-neutral-950';

  const sectionBorder = isDark ? 'border-slate-700/80' : 'border-black/15';
  const mutedText = isDark ? 'text-slate-300' : 'text-neutral-600';
  const headingText = isDark ? 'text-white' : 'text-black';

  const optionCardClass = (selected: boolean) => {
    if (isDark) {
      return selected
        ? 'bot-comic-btn-sm-dark border-amber-400 bg-slate-800 text-white ring-2 ring-amber-400/50'
        : 'bot-comic-btn-sm-dark border-slate-600 bg-slate-900/80 text-slate-200 hover:bg-slate-800';
    }
    return selected
      ? 'bot-comic-btn-sm border-black bg-amber-100 text-black ring-2 ring-amber-400/60'
      : 'bot-comic-btn-sm border-black bg-white text-black hover:bg-neutral-50';
  };

  const stepBtnClass = isDark
    ? 'inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border-2 border-slate-500 bg-slate-800 text-white transition hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-40'
    : 'inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border-2 border-black bg-white text-black transition hover:bg-neutral-100 disabled:cursor-not-allowed disabled:opacity-40';

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs"
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="lobby-settings-title"
        data-testid="lobby-settings-modal"
        data-lobby-theme={lobbyTheme}
        className={`bot-modal-in flex max-h-[90dvh] w-full max-w-md flex-col overflow-hidden rounded-2xl ${cardSurface}`}
      >
        {/* Solid Black Header Bar matching BotTCG style */}
        <div className="flex items-center justify-between gap-3 border-b-2 border-black bg-black px-4 py-3 text-white">
          <div className="flex items-center gap-2">
            <Settings className="h-4 w-4 text-amber-300" aria-hidden="true" />
            <h2 id="lobby-settings-title" className="text-base font-black tracking-tight">
              ตั้งค่า
            </h2>
          </div>
          <button
            ref={closeButtonRef}
            type="button"
            onClick={onClose}
            aria-label="ปิดหน้าต่างตั้งค่า"
            className="inline-flex h-8 w-8 items-center justify-center rounded-xl border border-white/25 bg-neutral-900 text-white transition hover:bg-white hover:text-black"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        {/* Scrollable Modal Body */}
        <div className="flex flex-col gap-5 overflow-y-auto p-4 sm:p-5 text-left">
          {/* Section 1: Lobby / Menu Theme */}
          <section aria-labelledby="settings-lobby-theme-heading" className="space-y-2.5">
            <div>
              <h3 id="settings-lobby-theme-heading" className={`text-sm font-black ${headingText}`}>
                ธีมหน้า Lobby / เมนู
              </h3>
              <p className={`text-xs ${mutedText}`}>
                เลือกโทนสีของหน้าหลัก เมนูจัดเด็ค และหน้าต่างตั้งค่า (แยกอิสระจากกระดานเล่น)
              </p>
            </div>
            <div className="grid grid-cols-2 gap-2.5">
              <button
                type="button"
                data-testid="lobby-theme-option-notebookLight"
                aria-pressed={lobbyTheme === 'notebookLight'}
                onClick={() => onChangeLobbyTheme('notebookLight')}
                className={`flex flex-col items-start gap-2 rounded-xl p-3 text-left transition ${optionCardClass(lobbyTheme === 'notebookLight')}`}
              >
                <div className="flex w-full items-center justify-between">
                  <span className="bot-notebook-paper inline-flex h-8 w-12 items-center justify-center rounded-lg border-2 border-black">
                    <NotebookPen className="h-4 w-4 text-black" aria-hidden="true" />
                  </span>
                  {lobbyTheme === 'notebookLight' && (
                    <span className="inline-flex h-5 w-5 items-center justify-center rounded-full border border-black bg-emerald-400 text-black">
                      <Check className="h-3 w-3 stroke-[3]" aria-hidden="true" />
                    </span>
                  )}
                </div>
                <div>
                  <p className="text-xs font-black leading-snug">📓 กระดาษสมุด</p>
                  <p className={`text-[11px] font-medium ${isDark ? 'text-slate-300' : 'text-neutral-600'}`}>
                    สว่าง · เส้นสมุดฟ้า-แดง
                  </p>
                </div>
              </button>

              <button
                type="button"
                data-testid="lobby-theme-option-notebookDark"
                aria-pressed={lobbyTheme === 'notebookDark'}
                onClick={() => onChangeLobbyTheme('notebookDark')}
                className={`flex flex-col items-start gap-2 rounded-xl p-3 text-left transition ${optionCardClass(lobbyTheme === 'notebookDark')}`}
              >
                <div className="flex w-full items-center justify-between">
                  <span className="bot-notebook-paper-dark inline-flex h-8 w-12 items-center justify-center rounded-lg border-2 border-slate-400">
                    <Moon className="h-4 w-4 text-amber-300" aria-hidden="true" />
                  </span>
                  {lobbyTheme === 'notebookDark' && (
                    <span className="inline-flex h-5 w-5 items-center justify-center rounded-full border border-black bg-emerald-400 text-black">
                      <Check className="h-3 w-3 stroke-[3]" aria-hidden="true" />
                    </span>
                  )}
                </div>
                <div>
                  <p className="text-xs font-black leading-snug">🌙 โหมดมืด</p>
                  <p className={`text-[11px] font-medium ${isDark ? 'text-slate-300' : 'text-neutral-600'}`}>
                    Dark Mode · ถนอมสายตา
                  </p>
                </div>
              </button>
            </div>
          </section>

          {/* Section 2: Playmat Theme */}
          <section
            aria-labelledby="settings-playmat-theme-heading"
            className={`space-y-2.5 border-t-2 pt-4 ${sectionBorder}`}
          >
            <div>
              <h3 id="settings-playmat-theme-heading" className={`text-sm font-black ${headingText}`}>
                ธีมกระดานเล่น (Playmat)
              </h3>
              <p className={`text-xs ${mutedText}`}>
                ใช้กับทั้งกระดานแนวตั้ง/เดสก์ท็อป และแนวนอนบนมือถือ
              </p>
            </div>
            <div className="grid grid-cols-2 gap-2.5">
              <button
                type="button"
                data-testid="playmat-theme-option-darkMarker"
                aria-pressed={playmatThemeId === 'darkMarker'}
                onClick={() => onChangePlaymatTheme('darkMarker')}
                className={`flex flex-col items-start gap-2 rounded-xl p-3 text-left transition ${optionCardClass(playmatThemeId === 'darkMarker')}`}
              >
                <div className="flex w-full items-center justify-between">
                  <span className="inline-flex h-8 w-12 items-center justify-center gap-0.5 rounded-lg border-2 border-slate-500 bg-[#0E1116] p-1">
                    <span className="h-full flex-1 rounded-xs bg-rose-700/90" />
                    <span className="h-full flex-1 rounded-xs bg-blue-700/90" />
                    <span className="h-full flex-1 rounded-xs bg-amber-600/90" />
                  </span>
                  {playmatThemeId === 'darkMarker' && (
                    <span className="inline-flex h-5 w-5 items-center justify-center rounded-full border border-black bg-emerald-400 text-black">
                      <Check className="h-3 w-3 stroke-[3]" aria-hidden="true" />
                    </span>
                  )}
                </div>
                <div>
                  <p className="text-xs font-black leading-snug">🌙 Dark Marker</p>
                  <p className={`text-[11px] font-medium ${isDark ? 'text-slate-300' : 'text-neutral-600'}`}>
                    กระดานมืด · ลายปากกาเมจิก
                  </p>
                </div>
              </button>

              <button
                type="button"
                data-testid="playmat-theme-option-notebookPaper"
                aria-pressed={playmatThemeId === 'notebookPaper'}
                onClick={() => onChangePlaymatTheme('notebookPaper')}
                className={`flex flex-col items-start gap-2 rounded-xl p-3 text-left transition ${optionCardClass(playmatThemeId === 'notebookPaper')}`}
              >
                <div className="flex w-full items-center justify-between">
                  <span className="bot-playmat-paper inline-flex h-8 w-12 items-center justify-center gap-0.5 rounded-lg border-2 border-black p-1">
                    <span className="h-full flex-1 rounded-xs border border-red-600 bg-rose-200/80" />
                    <span className="h-full flex-1 rounded-xs border border-blue-600 bg-sky-200/80" />
                    <span className="h-full flex-1 rounded-xs border border-amber-600 bg-amber-200/80" />
                  </span>
                  {playmatThemeId === 'notebookPaper' && (
                    <span className="inline-flex h-5 w-5 items-center justify-center rounded-full border border-black bg-emerald-400 text-black">
                      <Check className="h-3 w-3 stroke-[3]" aria-hidden="true" />
                    </span>
                  )}
                </div>
                <div>
                  <p className="text-xs font-black leading-snug">📓 กระดาษสมุด</p>
                  <p className={`text-[11px] font-medium ${isDark ? 'text-slate-300' : 'text-neutral-600'}`}>
                    Notebook Paper · ไฮไลต์สีพาสเทล
                  </p>
                </div>
              </button>
            </div>
          </section>

          {/* Section 3: Audio Controls (BGM + SFX) */}
          <section
            aria-labelledby="settings-audio-heading"
            className={`space-y-3 border-t-2 pt-4 ${sectionBorder}`}
          >
            <h3 id="settings-audio-heading" className={`text-sm font-black ${headingText}`}>
              เสียงและเพลงประกอบ
            </h3>

            {/* BGM Row */}
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={handleToggleBgm}
                  aria-pressed={!bgmMuted}
                  className={`inline-flex min-h-9 items-center gap-2 rounded-xl px-3 py-1.5 text-xs font-black transition ${
                    isDark
                      ? 'bot-comic-btn-sm-dark bg-slate-800 text-white hover:bg-slate-700'
                      : 'bot-comic-btn-sm bg-white text-black hover:bg-neutral-100'
                  }`}
                >
                  {bgmMuted ? (
                    <VolumeX className="h-4 w-4 text-red-500" aria-hidden="true" />
                  ) : (
                    <Music className="h-4 w-4 text-amber-500" aria-hidden="true" />
                  )}
                  <span>เพลงล็อบบี้ (BGM): {bgmMuted ? 'ปิดอยู่' : 'เปิดอยู่'}</span>
                </button>
                <span className={`text-xs font-black tabular-nums ${headingText}`}>
                  {bgmMuted ? '0%' : `${bgmPct}%`}
                </span>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => handleBgmVolume(bgmPct - 10)}
                  disabled={bgmPct <= 0}
                  aria-label="ลดเสียงเพลงล็อบบี้"
                  className={stepBtnClass}
                >
                  <Minus className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
                <input
                  type="range"
                  min={0}
                  max={100}
                  step={1}
                  value={bgmPct}
                  onChange={(event) => handleBgmVolume(Number(event.target.value))}
                  aria-label="ระดับเสียงเพลงล็อบบี้ (BGM)"
                  className={`h-3 w-full cursor-pointer touch-none ${isDark ? 'accent-amber-400' : 'accent-black'}`}
                />
                <button
                  type="button"
                  onClick={() => handleBgmVolume(bgmPct + 10)}
                  disabled={bgmPct >= 100}
                  aria-label="เพิ่มเสียงเพลงล็อบบี้"
                  className={stepBtnClass}
                >
                  <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </div>
            </div>

            {/* SFX Row */}
            <div className="space-y-2 pt-1">
              <div className="flex items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={handleToggleSfx}
                  aria-pressed={!sfxMuted}
                  className={`inline-flex min-h-9 items-center gap-2 rounded-xl px-3 py-1.5 text-xs font-black transition ${
                    isDark
                      ? 'bot-comic-btn-sm-dark bg-slate-800 text-white hover:bg-slate-700'
                      : 'bot-comic-btn-sm bg-white text-black hover:bg-neutral-100'
                  }`}
                >
                  {sfxMuted ? (
                    <VolumeX className="h-4 w-4 text-red-500" aria-hidden="true" />
                  ) : (
                    <Volume2 className="h-4 w-4 text-emerald-500" aria-hidden="true" />
                  )}
                  <span>เสียงเอฟเฟกต์ (SFX): {sfxMuted ? 'ปิดอยู่' : 'เปิดอยู่'}</span>
                </button>
                <span className={`text-xs font-black tabular-nums ${headingText}`}>
                  {sfxMuted ? '0%' : `${sfxPct}%`}
                </span>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => handleSfxVolume(sfxPct - 10)}
                  disabled={sfxPct <= 0}
                  aria-label="ลดเสียงเอฟเฟกต์"
                  className={stepBtnClass}
                >
                  <Minus className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
                <input
                  type="range"
                  min={0}
                  max={100}
                  step={1}
                  value={sfxPct}
                  onChange={(event) => handleSfxVolume(Number(event.target.value))}
                  aria-label="ระดับเสียงเอฟเฟกต์ (SFX)"
                  className={`h-3 w-full cursor-pointer touch-none ${isDark ? 'accent-amber-400' : 'accent-black'}`}
                />
                <button
                  type="button"
                  onClick={() => handleSfxVolume(sfxPct + 10)}
                  disabled={sfxPct >= 100}
                  aria-label="เพิ่มเสียงเอฟเฟกต์"
                  className={stepBtnClass}
                >
                  <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </div>
            </div>
          </section>
        </div>

        {/* Footer Action */}
        <div className={`flex justify-end border-t-2 px-4 py-3 ${sectionBorder}`}>
          <button
            type="button"
            onClick={onClose}
            className="bot-comic-btn-sm inline-flex min-h-10 items-center justify-center rounded-xl bg-amber-300 px-5 py-1.5 text-xs font-black text-black hover:bg-amber-200"
          >
            เสร็จสิ้น
          </button>
        </div>
      </div>
    </div>
  );
};
