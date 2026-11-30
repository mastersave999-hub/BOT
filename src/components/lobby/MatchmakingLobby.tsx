'use client';

import React, { useEffect, useRef, useState } from 'react';
import useSWR from 'swr';
import { BellRing, Copy, Check, ArrowRight, Play, ArrowLeft, Loader2, AlertTriangle, User, ShieldAlert, Shapes, Link2, Library, Users } from 'lucide-react';
import type { GameState, RoomRuleMode } from '../../engine/types';
import type { FriendsSnapshot, RoomInvite, SavedDeck } from '../../engine/authTypes';
import {
  buildRoomInviteUrl,
  hostRoom,
  joinRoom,
  normalizeRoomCode,
  ROOM_LIMITS,
  type HostController,
  type MatchSession,
  type PlayerSetup,
  type RoomController,
  type RoomMode
} from '../../engine/multiplayer';
import { deckViolatesAutoStrict } from '../../engine/hybridMode';
import {
  dismissRoomInvite,
  fetchFriends,
  fetchRoomInvites,
  registerActiveRoom,
  unregisterActiveRoom
} from '../../engine/friendsService';
import { LobbyMusicToggle } from './LobbyMusicToggle';
import { FRIENDS_KEY, FriendsPanel } from './FriendsPanel';

export interface LobbyUser {
  id: string;
  username: string;
  avatarUrl: string | null;
}

interface MatchmakingLobbyProps {
  onBack: () => void;
  defaultPlayerName: string;
  localDeck: Pick<PlayerSetup, 'mainDeck' | 'lifeDeck'>;
  activeDeckName?: string;
  deckOptions?: SavedDeck[];
  onSelectDeck?: (deck: SavedDeck) => void;
  initialRoomCode?: string;
  buildState: (mode: RoomMode, setups: PlayerSetup[]) => GameState;
  onMatchReady: (session: MatchSession) => void;
  /** Signed-in account; null for guests (friends + invites are disabled). */
  user?: LobbyUser | null;
}

export const MatchmakingLobby: React.FC<MatchmakingLobbyProps> = ({
  onBack,
  defaultPlayerName,
  localDeck,
  activeDeckName = 'เด็คเริ่มต้นทางการ',
  deckOptions = [],
  onSelectDeck,
  initialRoomCode = '',
  buildState,
  onMatchReady,
  user = null
}) => {
  const [playerName, setPlayerName] = useState<string>(defaultPlayerName);
  const [roomCodeInput, setRoomCodeInput] = useState<string>(initialRoomCode);
  const [generatedRoomCode, setGeneratedRoomCode] = useState<string | null>(null);
  const [copied, setCopied] = useState<'CODE' | 'LINK' | null>(null);
  const [status, setStatus] = useState<string>('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<'HOST' | 'JOIN' | null>(null);
  const [hostMode, setHostMode] = useState<RoomMode>('DUEL');
  // Phase 5: Hybrid keeps all 1,833 cards playable; Auto-Strict allows only fully modeled cards.
  const [ruleMode, setRuleMode] = useState<RoomRuleMode>('HYBRID');
  const [roster, setRoster] = useState<string[]>([]);
  const [capacity, setCapacity] = useState<number>(2);
  const controllerRef = useRef<RoomController | HostController | null>(null);
  const hostControllerRef = useRef<HostController | null>(null);
  const [isFriendsOpen, setIsFriendsOpen] = useState(false);
  const registeredRoomRef = useRef<string | null>(null);

  // Friends + incoming room invites only exist for signed-in players.
  const { data: friendsSnapshot } = useSWR<FriendsSnapshot, Error>(
    user ? FRIENDS_KEY : null,
    fetchFriends,
    { refreshInterval: 15000, keepPreviousData: true }
  );
  const { data: invites = [], mutate: mutateInvites } = useSWR<RoomInvite[], Error>(
    user ? 'room-invites' : null,
    fetchRoomInvites,
    { refreshInterval: 8000, keepPreviousData: true }
  );
  const latestInvite = invites[0] ?? null;
  const pendingRequestCount = friendsSnapshot?.incoming.length ?? 0;

  useEffect(() => {
    return () => {
      controllerRef.current?.cancel();
      if (registeredRoomRef.current) void unregisterActiveRoom(registeredRoomRef.current);
    };
  }, []);

  const localSetup = (): PlayerSetup => ({
    name: playerName.trim() || 'ผู้เล่น',
    mainDeck: localDeck.mainDeck,
    lifeDeck: localDeck.lifeDeck
  });

  const resetRoom = () => {
    controllerRef.current?.cancel();
    controllerRef.current = null;
    hostControllerRef.current = null;
    if (registeredRoomRef.current) {
      void unregisterActiveRoom(registeredRoomRef.current);
      registeredRoomRef.current = null;
    }
    setGeneratedRoomCode(null);
    setBusy(null);
    setStatus('');
    setRoster([]);
  };

  const handleRoster = (names: string[], max: number) => {
    setRoster(names);
    setCapacity(max);
  };

  const handleCreateRoom = (mode: RoomMode) => {
    resetRoom();
    setError(null);
    if (ruleMode === 'AUTO_STRICT') {
      const offender = deckViolatesAutoStrict(localDeck.mainDeck);
      if (offender) {
        setError(`โหมด Auto-Strict รองรับเฉพาะการ์ดที่ระบบเล่นได้อัตโนมัติ — เด็คของคุณมี "${offender.name}" ที่ยังไม่รองรับ`);
        return;
      }
    }
    setHostMode(mode);
    setBusy('HOST');
    setStatus('กำลังสร้างห้อง...');
    const controller = hostRoom(mode, localSetup(), setups => buildState(mode, setups), {
      onCode: code => {
        setGeneratedRoomCode(code);
        // Register the room so friends can be invited into it by name.
        if (user) {
          registeredRoomRef.current = code;
          void registerActiveRoom(code, mode);
        }
      },
      onPlayers: handleRoster,
      onStatus: setStatus,
      onError: message => {
        setError(message);
        resetRoom();
      },
      onReady: onMatchReady
    }, { ruleMode });
    controllerRef.current = controller;
    hostControllerRef.current = controller;
  };

  const handleJoinRoom = (codeOverride?: string) => {
    const code = normalizeRoomCode(codeOverride ?? roomCodeInput);
    if (!code) return;
    resetRoom();
    setError(null);
    setBusy('JOIN');
    controllerRef.current = joinRoom(code, localSetup(), {
      onPlayers: handleRoster,
      onStatus: setStatus,
      onError: message => {
        setError(message);
        resetRoom();
      },
      onReady: onMatchReady
    });
  };

  const handleCopyCode = () => {
    if (!generatedRoomCode) return;
    void navigator.clipboard?.writeText(generatedRoomCode);
    setCopied('CODE');
    setTimeout(() => setCopied(null), 2000);
  };

  const handleCopyInviteLink = () => {
    if (!generatedRoomCode) return;
    const inviteUrl = buildRoomInviteUrl(generatedRoomCode);
    void navigator.clipboard?.writeText(inviteUrl);
    setCopied('LINK');
    setTimeout(() => setCopied(null), 2000);
  };

  const handleBack = () => {
    controllerRef.current?.cancel();
    onBack();
  };

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 font-kanit flex flex-col items-center justify-between p-6">
      {/* Header */}
      <header className="w-full max-w-2xl flex items-center justify-between gap-2 py-4 border-b border-slate-800">
        <button
          onClick={handleBack}
          className="shrink-0 whitespace-nowrap p-2 rounded-lg bg-slate-900 hover:bg-slate-800 text-slate-300 text-xs font-semibold flex items-center gap-1.5 transition"
        >
          <ArrowLeft className="w-4 h-4" /> ย้อนกลับ
        </button>
        <h1 className="text-center text-base sm:text-lg font-bold text-amber-400">ระบบจับคู่ & เล่นกับเพื่อนออนไลน์</h1>
        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={() => setIsFriendsOpen(true)}
            aria-label={`เปิดรายชื่อเพื่อน${pendingRequestCount > 0 ? ` (มีคำขอใหม่ ${pendingRequestCount} รายการ)` : ''}`}
            className="relative whitespace-nowrap p-2 rounded-lg bg-slate-900 hover:bg-slate-800 text-slate-300 text-xs font-semibold flex items-center gap-1.5 transition"
          >
            <Users className="w-4 h-4" />
            เพื่อน
            {pendingRequestCount > 0 && (
              <span className="absolute -right-1 -top-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-red-600 px-1 text-[9px] font-black text-white tabular-nums">
                {pendingRequestCount}
              </span>
            )}
          </button>
          <LobbyMusicToggle compact />
        </div>
      </header>

      {/* Main Form Box */}
      <div className="w-full max-w-xl bg-slate-900/90 border border-slate-800 rounded-2xl p-6 shadow-2xl space-y-6 my-auto">
        {/* Player Name & Active Deck Summary */}
        <div className="space-y-3">
          <div className="space-y-1.5">
            <label className="text-xs font-semibold text-slate-400">ชื่อของคุณในเกม:</label>
            <input
              type="text"
              value={playerName}
              onChange={(e) => setPlayerName(e.target.value)}
              className="w-full px-4 py-2.5 bg-slate-950 border border-slate-700 rounded-xl text-sm text-slate-100 focus:outline-none focus:border-amber-500 transition"
              placeholder="ตั้งชื่อผู้เล่น..."
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-800 bg-slate-950/75 px-3 py-2 text-xs">
            <div className="flex items-center gap-2 min-w-0">
              <Library className="h-4 w-4 shrink-0 text-amber-400" aria-hidden="true" />
              <div className="min-w-0">
                <span className="block truncate font-semibold text-slate-200">{activeDeckName}</span>
                <span className="font-mono text-[10px] tabular-nums text-emerald-400">
                  {localDeck.mainDeck.length}+{localDeck.lifeDeck.length} ใบ
                </span>
              </div>
            </div>
            {deckOptions.length > 0 && onSelectDeck && busy === null && (
              <select
                aria-label="สลับเด็คสำหรับลงสนาม"
                onChange={(e) => {
                  const found = deckOptions.find((d) => d.id === e.target.value);
                  if (found) onSelectDeck(found);
                }}
                defaultValue=""
                className="rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-[11px] text-slate-200 focus:border-amber-500 focus:outline-none"
              >
                <option value="" disabled>สลับเด็คที่บันทึกไว้…</option>
                {deckOptions.map((deck) => (
                  <option key={deck.id} value={deck.id}>
                    {deck.name} ({deck.mainDeck.length}+{deck.lifeDeck.length})
                  </option>
                ))}
              </select>
            )}
          </div>
        </div>

        {initialRoomCode && !busy && (
          <div className="rounded-xl border border-amber-500/40 bg-amber-950/35 px-3.5 py-2.5 text-xs text-amber-200">
            พบลิงก์เชิญเข้าห้อง <strong className="font-mono text-amber-300">{initialRoomCode}</strong> — กดปุ่ม &ldquo;เข้าร่วมห้อง&rdquo; ด้านล่างได้เลย
          </div>
        )}

        {latestInvite && !busy && (
          <div className="flex flex-wrap items-center gap-2 rounded-xl border border-emerald-500/40 bg-emerald-950/40 px-3.5 py-2.5 text-xs text-emerald-200">
            <BellRing className="h-4 w-4 shrink-0 text-emerald-400" aria-hidden="true" />
            <span className="min-w-0 flex-1">
              <strong className="text-emerald-300">{latestInvite.fromName}</strong> ชวนคุณเข้าห้อง{' '}
              <strong className="font-mono text-emerald-300">{latestInvite.roomCode}</strong>
              {' '}({latestInvite.mode === 'DUEL' ? 'Duel 2 คน' : 'อัดมั่ว 3-4 คน'})
            </span>
            <button
              type="button"
              onClick={() => {
                void dismissRoomInvite(latestInvite.id).then(() => void mutateInvites());
                handleJoinRoom(latestInvite.roomCode);
              }}
              className="rounded-lg bg-emerald-600 px-3 py-1.5 font-bold text-white transition hover:bg-emerald-500"
            >
              เข้าร่วม
            </button>
            <button
              type="button"
              onClick={() => {
                void dismissRoomInvite(latestInvite.id).then(() => void mutateInvites());
              }}
              className="rounded-lg bg-slate-800 px-3 py-1.5 text-slate-300 transition hover:bg-slate-700"
            >
              ปัดทิ้ง
            </button>
          </div>
        )}

        {error && (
          <div role="alert" className="flex items-start gap-2 p-3 rounded-xl bg-red-950/50 border border-red-500/40 text-xs text-red-300">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
            <span>{error}</span>
          </div>
        )}

        {busy === 'HOST' ? (
          <div className="space-y-5 text-center p-4 bg-slate-950 rounded-xl border border-slate-800">
            {generatedRoomCode ? (
              <>
                <div className="space-y-1">
                  <span className="text-xs text-slate-400 block">
                    สร้างห้อง {hostMode === 'DUEL' ? 'Duel (2 คน)' : 'อัดมั่ว (3-4 คน)'} สำเร็จแล้ว!
                  </span>
                  <span className="text-3xl font-extrabold text-amber-400 font-mono tracking-widest tabular-nums block">
                    {generatedRoomCode}
                  </span>
                </div>

                <div className="flex flex-wrap items-center justify-center gap-2">
                  <button
                    type="button"
                    onClick={handleCopyCode}
                    className="px-4 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs font-semibold flex items-center gap-1.5 transition text-slate-200 whitespace-nowrap"
                  >
                    {copied === 'CODE' ? <Check className="w-4 h-4 text-emerald-400" /> : <Copy className="w-4 h-4" />}
                    {copied === 'CODE' ? 'คัดลอกรหัสแล้ว!' : 'คัดลอกรหัสห้อง'}
                  </button>
                  <button
                    type="button"
                    onClick={handleCopyInviteLink}
                    className="px-4 py-2 rounded-lg bg-amber-500 hover:bg-amber-400 text-xs font-bold flex items-center gap-1.5 transition text-slate-950 whitespace-nowrap"
                  >
                    {copied === 'LINK' ? <Check className="w-4 h-4" /> : <Link2 className="w-4 h-4" />}
                    {copied === 'LINK' ? 'คัดลอกลิงก์เชิญแล้ว!' : 'คัดลอกลิงก์เชิญเพื่อน'}
                  </button>
                </div>

                <p className="text-xs text-slate-500">
                  {hostMode === 'DUEL'
                    ? 'ส่งรหัสนี้ให้เพื่อน แล้วอยู่หน้านี้ไว้ เมื่อเพื่อนใส่รหัส ระบบจะพาทั้งคู่เข้าสนามพร้อมกันอัตโนมัติ'
                    : 'ส่งรหัสนี้ให้เพื่อน 2-3 คน แล้วกด "เริ่มเกม" เมื่อทุกคนเข้าห้องครบ'}
                </p>

                <RosterList names={roster} capacity={capacity} />
              </>
            ) : null}

            <div role="status" className="flex items-center justify-center gap-2 text-sm text-emerald-400">
              <Loader2 className="w-4 h-4 animate-spin" />
              {status}
            </div>

            {hostMode === 'AD_MUA' && (
              <button
                onClick={() => hostControllerRef.current?.start()}
                disabled={roster.length < ROOM_LIMITS.AD_MUA.min}
                className="w-full py-3 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 disabled:cursor-not-allowed text-white font-bold text-sm flex items-center justify-center gap-2 transition"
              >
                <Play className="w-4 h-4 fill-white" />
                เริ่มเกม ({roster.length} คน)
              </button>
            )}

            <button
              onClick={resetRoom}
              className="w-full py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 font-semibold text-xs transition"
            >
              ยกเลิกห้อง
            </button>
          </div>
        ) : (
          <div className="space-y-4">
            <span className="text-xs font-semibold text-slate-400 block">เลือกสร้างห้องใหม่:</span>

            {/* Phase 5: Room rule mode selector */}
            <fieldset className="space-y-2 rounded-xl border border-slate-800 bg-slate-950/60 p-3">
              <legend className="px-1 text-[11px] font-semibold text-slate-400">โหมดกติกาของห้อง (Rule Mode)</legend>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <button
                  type="button"
                  aria-pressed={ruleMode === 'HYBRID'}
                  onClick={() => setRuleMode('HYBRID')}
                  className={`rounded-xl border p-3 text-left transition ${ruleMode === 'HYBRID' ? 'border-emerald-500/70 bg-emerald-950/40' : 'border-slate-800 bg-slate-950 hover:border-slate-600'}`}
                >
                  <span className={`flex items-center gap-1.5 text-xs font-bold ${ruleMode === 'HYBRID' ? 'text-emerald-300' : 'text-slate-300'}`}>
                    <Shapes className="w-3.5 h-3.5" /> Hybrid (เล่นได้ทุกการ์ด)
                  </span>
                  <span className="mt-1 block text-[10px] leading-relaxed text-slate-400">
                    การ์ดที่ระบบรองรับออกผลอัตโนมัติ 100% — การ์ดที่ยังไม่รองรับใช้ Manual Fallback โดยคู่แข่งต้องยืนยันทุกครั้ง
                  </span>
                </button>
                <button
                  type="button"
                  aria-pressed={ruleMode === 'AUTO_STRICT'}
                  onClick={() => setRuleMode('AUTO_STRICT')}
                  className={`rounded-xl border p-3 text-left transition ${ruleMode === 'AUTO_STRICT' ? 'border-amber-500/70 bg-amber-950/40' : 'border-slate-800 bg-slate-950 hover:border-slate-600'}`}
                >
                  <span className={`flex items-center gap-1.5 text-xs font-bold ${ruleMode === 'AUTO_STRICT' ? 'text-amber-300' : 'text-slate-300'}`}>
                    <ShieldAlert className="w-3.5 h-3.5" /> Auto-Strict (เฉพาะการ์ดที่รองรับ)
                  </span>
                  <span className="mt-1 block text-[10px] leading-relaxed text-slate-400">
                    จำกัดเด็คและเอฟเฟกต์เฉพาะการ์ด VERIFIED_WORKING ปิดช่องทางเล่นด้วยมือทั้งหมด เพื่อการแข่งขันที่เข้มงวด
                  </span>
                </button>
              </div>
            </fieldset>
            <div className="grid grid-cols-2 gap-3">
              <button
                onClick={() => handleCreateRoom('DUEL')}
                disabled={busy !== null}
                className="p-4 rounded-xl bg-gradient-to-br from-red-950/60 to-slate-900 border border-red-500/30 hover:border-red-500 disabled:opacity-50 text-left transition flex flex-col justify-between"
              >
                <div>
                  <span className="font-bold text-red-400 text-sm block">ห้อง Duel (2 คน)</span>
                  <span className="text-[11px] text-slate-400 mt-1 block">ดวลกติกาหลัก 1 ต่อ 1</span>
                </div>
                <span className="mt-3 text-xs text-amber-400 font-semibold flex items-center gap-1">
                  สร้างห้อง Duel <ArrowRight className="w-3.5 h-3.5" />
                </span>
              </button>

              <button
                onClick={() => handleCreateRoom('AD_MUA')}
                disabled={busy !== null}
                className="p-4 rounded-xl bg-gradient-to-br from-purple-950/60 to-slate-900 border border-purple-500/30 hover:border-purple-500 disabled:opacity-50 text-left transition flex flex-col justify-between"
              >
                <div>
                  <span className="font-bold text-purple-400 text-sm block">ห้องอัดมั่ว (3-4 คน)</span>
                  <span className="text-[11px] text-slate-400 mt-1 block">Multiplayer Free-for-all</span>
                </div>
                <span className="mt-3 text-xs text-amber-400 font-semibold flex items-center gap-1">
                  สร้างห้องอัดมั่ว <ArrowRight className="w-3.5 h-3.5" />
                </span>
              </button>
            </div>

            <div className="flex items-center my-4">
              <div className="flex-1 border-t border-slate-800" />
              <span className="px-3 text-slate-500 text-xs">หรือเข้าร่วมห้องเพื่อน</span>
              <div className="flex-1 border-t border-slate-800" />
            </div>

            <div className="space-y-2">
              <label htmlFor="room-code" className="text-xs font-semibold text-slate-400">กรอกรหัสห้อง (Room Code):</label>
              <div className="flex gap-2">
                <input
                  id="room-code"
                  type="text"
                  placeholder="เช่น BOT-K7M2Q"
                  value={roomCodeInput}
                  onChange={(e) => setRoomCodeInput(e.target.value.toUpperCase())}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229 && roomCodeInput.trim() && busy === null) {
                      handleJoinRoom();
                    }
                  }}
                  disabled={busy === 'JOIN'}
                  className="flex-1 px-4 py-2 bg-slate-950 border border-slate-700 rounded-xl text-sm font-mono tracking-wider focus:outline-none focus:border-amber-500 uppercase"
                />
                <button
                  disabled={!roomCodeInput.trim() || busy !== null}
                  onClick={() => handleJoinRoom()}
                  className="px-6 py-2 rounded-xl bg-amber-500 hover:bg-amber-400 disabled:opacity-40 text-slate-950 font-bold text-xs transition flex items-center gap-1.5"
                >
                  {busy === 'JOIN' ? (
                    <>
                      <Loader2 className="w-3.5 h-3.5 animate-spin" /> กำลังเชื่อมต่อ
                    </>
                  ) : (
                    <>
                      <Play className="w-3.5 h-3.5 fill-slate-950" /> เข้าร่วมห้อง
                    </>
                  )}
                </button>
              </div>
              {busy === 'JOIN' && (
                <div className="space-y-3">
                  <div className="flex items-center justify-between">
                    <span role="status" className="text-xs text-emerald-400">{status}</span>
                    <button onClick={resetRoom} className="text-xs text-slate-400 hover:text-slate-200 underline">
                      ยกเลิก
                    </button>
                  </div>
                  {roster.length > 0 && <RosterList names={roster} capacity={capacity} />}
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Footer Info */}
      <footer className="text-xs text-slate-600 text-center">
        เชื่อมต่อตรงระหว่างผู้เล่น (P2P) ไม่ต้องติดตั้งโปรแกรมเสริม
      </footer>

      <FriendsPanel
        isOpen={isFriendsOpen}
        onClose={() => setIsFriendsOpen(false)}
        user={user}
        hostedRoom={generatedRoomCode ? { code: generatedRoomCode, mode: hostMode } : null}
      />
    </div>
  );
};

const RosterList: React.FC<{ names: string[]; capacity: number }> = ({ names, capacity }) => (
  <ul aria-label="ผู้เล่นในห้อง" className="space-y-1.5 text-left">
    {Array.from({ length: capacity }, (_, index) => {
      const name = names[index];
      return (
        <li
          key={index}
          className={`flex items-center gap-2 px-3 py-2 rounded-lg border text-xs ${
            name ? 'bg-slate-900 border-emerald-700/50 text-slate-100' : 'bg-slate-950 border-dashed border-slate-800 text-slate-600'
          }`}
        >
          <User className="w-3.5 h-3.5 shrink-0" />
          <span className="truncate">{name ?? 'รอผู้เล่น...'}</span>
          {index === 0 && name && <span className="ml-auto text-[10px] text-amber-400 font-semibold">โฮสต์</span>}
        </li>
      );
    })}
  </ul>
);
