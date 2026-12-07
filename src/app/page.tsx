'use client';

import React, { useState, useEffect, useRef } from 'react';
import useSWR from 'swr';
import { useClerk, useUser } from '@clerk/nextjs';
import { Playmat } from '../components/game/Playmat';
import { DeckBuilder } from '../components/deck/DeckBuilder';
import { CardLibraryView } from '../components/deck/CardLibraryView';
import { MatchmakingLobby } from '../components/lobby/MatchmakingLobby';
import { RulebookModal } from '../components/game/RulebookModal';
import { AuthModal } from '../components/auth/AuthModal';
import { useClerkEnabled } from '../components/auth/ClerkAuthProvider';
import { ProfileMenu } from '../components/auth/ProfileMenu';
import { FriendsScreen, FRIENDS_KEY } from '../components/friends/FriendsScreen';
import { GameState, Card, PlayerState } from '../engine/types';
import {
  parseRoomCodeFromSearch,
  playerIdForSeat,
  reconnectGuestRoom,
  resumeHostRoom,
  type ConnectionStatusInfo,
  type MatchSession, type PlayerSetup, type RoomMode
} from '../engine/multiplayer';
import { createCardInstance, createLocalMatchState, shuffled, type LocalMatchSide } from '../engine/localMatch';
import { clearLocalMatch, loadLocalMatch, saveLocalMatchSides, type StoredLocalMatch } from '../engine/localMatchPersistence';
import {
  clearAllOnlineMatchPersistence,
  extractOwnLifeCardMap,
  loadHostMatchBackup,
  loadOnlineMatchSession,
  saveHostMatchBackup,
  saveOnlineMatchSession,
} from '../engine/onlineMatchPersistence';
import { ReconnectionOverlay } from '../components/game/ReconnectionOverlay';
import {
  loadActiveGuestDeckId,
  loadAiDeck,
  loadGuestDecks,
  saveActiveGuestDeckId,
  saveAiDeck,
  saveGuestDecks,
  type SavedAiDeck,
} from '../engine/localDeckPersistence';
import { buildAiQuickMatchSide } from '../engine/aiDeckPreset';
import {
  getCurrentUser, saveDeckForUser, deleteDeckForUser,
  type SavedDeck, type UserAccount
} from '../engine/authService';
import { dismissRoomInvite, fetchFriends, fetchRoomInvites, type FriendsSnapshot, type RoomInvite } from '../engine/friendsService';
import { rollOpeningOrder } from '../engine/opening';
import { normalizeCanonicalCard } from '../engine/reactionEngine';
import allCardsData from '../../cards_clean.json';
import sampleCardsData from '../engine/sampleCards.json';
import starterDeckData from '../engine/starterDeck.json';
import packageJson from '../../package.json';
import { Swords, Users, Library, Globe, User, Plus, Flame, Play, BookOpen, BookMarked, UserPlus, Bell, X, Bot } from 'lucide-react';
import { PwaInstallButton } from '../components/PwaInstallButton';
import { CARD_BACK_SRC, OrnamentDivider } from '../components/game/botTheme';
import { LobbyMusicToggle } from '../components/lobby/LobbyMusicToggle';
import { AiDeckModal } from '../components/lobby/AiDeckModal';
import { lobbyMusicManager } from '../engine/audio';

function resolveDecks(main: Card[] | undefined, life: Card[] | undefined) {
  return {
    main: (main && main.length === 50 ? main : (starterDeckData.mainDeck as Card[])).map(normalizeCanonicalCard),
    life: (life && life.length === 5 ? life : (starterDeckData.lifeDeck as Card[])).map(normalizeCanonicalCard)
  };
}

function createOnlinePlayer(playerId: string, seat: number, setup: PlayerSetup): PlayerState {
  const resolved = resolveDecks(setup.mainDeck, setup.lifeDeck);
  const main = shuffled(resolved.main);
  const life = shuffled(resolved.life);
  const prefix = `p${seat + 1}`;
  return {
    id: playerId,
    name: setup.name,
    seat,
    deck: main.slice(5).map((c, i) => createCardInstance(c, playerId, `${prefix}-deck-${i}`, false)),
    hand: main.slice(0, 5).map((c, i) => createCardInstance(c, playerId, `${prefix}-hand-${i}`, true)),
    lifeDeck: life.map((c, i) => createCardInstance(c, playerId, `${prefix}-life-${i}`, false)),
    avatarZone: [],
    constructZone: [],
    magicZone: [],
    hell: [],
    darkDimension: [],
    isCritical: false,
    reactMagicBudget: { ownTurnRemaining: 1, opponentTurnRemaining: 1 },
    usedMagicTypesThisTurn: new Set()
  };
}

function buildOnlineState(mode: RoomMode, setups: PlayerSetup[]): GameState {
  const ids = setups.map((_, seat) => playerIdForSeat(seat));
  const opening = rollOpeningOrder(ids);
  const players: Record<string, PlayerState> = {};
  setups.forEach((setup, seat) => {
    players[ids[seat]] = createOnlinePlayer(ids[seat], seat, setup);
  });

  return {
    id: `online-${Date.now()}`,
    mode,
    playerOrder: opening.order,
    openingRolls: opening.rolls,
    currentTurnPlayerIndex: 0,
    currentPhase: 'DRAW',
    turnNumber: 1,
    roundNumber: 1,
    roundStartPlayerId: opening.order[0],
    pendingMulliganPlayerId: opening.order[0],
    mulliganCompletedPlayerIds: [],
    landMagicZone: null,
    players,
    eventLog: [
      {
        timestamp: Date.now(),
        type: 'GAME_STARTED',
        description: `${setups.map(s => s.name).join(' vs ')} — ศึกออนไลน์โหมด ${mode === 'AD_MUA' ? 'อัดมั่ว' : 'Duel'} เริ่มแล้ว!`,
        actorId: 'system'
      }
    ]
  };
}

interface ClerkAuth {
  isLoaded: boolean;
  isSignedIn: boolean;
  signOut: () => Promise<void>;
}

export default function Home() {
  const clerkEnabled = useClerkEnabled();
  if (!clerkEnabled) {
    return <HomeShell clerkEnabled={false} clerk={{ isLoaded: true, isSignedIn: false, signOut: async () => {} }} />;
  }
  return <ClerkHomeShell />;
}

function ClerkHomeShell() {
  const { isLoaded: isClerkLoaded, isSignedIn } = useUser();
  const { signOut } = useClerk();
  return <HomeShell clerkEnabled={true} clerk={{ isLoaded: isClerkLoaded, isSignedIn, signOut }} />;
}

function HomeShell({ clerkEnabled, clerk }: { clerkEnabled: boolean; clerk: ClerkAuth }) {
  const [currentView, setCurrentView] = useState<'HOME' | 'DECK_BUILDER' | 'LIBRARY' | 'FRIENDS' | 'LOBBY' | 'GAME'>('HOME');
  const [gameMode, setGameMode] = useState<'DUEL' | 'AD_MUA'>('DUEL');
  const [initialGameState, setInitialGameState] = useState<GameState | null>(null);
  const [onlineSession, setOnlineSession] = useState<MatchSession | null>(null);
  const [inviteRoomCode, setInviteRoomCode] = useState<string>('');
  const [isRulebookOpen, setIsRulebookOpen] = useState<boolean>(false);
  // Bumped on resume/restart so Playmat remounts with the replacement state.
  const [matchKey, setMatchKey] = useState(0);
  const [resumableMatch, setResumableMatch] = useState<StoredLocalMatch | null>(null);

  const { isLoaded: isClerkLoaded, isSignedIn } = clerk;
  const [clerkLoadTimedOut, setClerkLoadTimedOut] = useState(false);
  useEffect(() => {
    if (!clerkEnabled || isClerkLoaded) {
      setClerkLoadTimedOut(false);
      return;
    }
    const timer = window.setTimeout(() => setClerkLoadTimedOut(true), 2500);
    return () => window.clearTimeout(timer);
  }, [clerkEnabled, isClerkLoaded]);
  const {
    data: user = null,
    error: userError,
    isLoading: isUserLoading,
    isValidating: isUserValidating,
    mutate: mutateUser,
  } = useSWR<UserAccount | null>(
    clerkEnabled && (isClerkLoaded || clerkLoadTimedOut) ? 'current-user' : null,
    getCurrentUser,
  );
  const { data: friendsSnapshot } = useSWR<FriendsSnapshot, Error>(
    user && currentView !== 'GAME' ? FRIENDS_KEY : null,
    fetchFriends,
    { refreshInterval: 20000, keepPreviousData: true },
  );
  const { data: roomInvites = [], mutate: mutateRoomInvites } = useSWR<RoomInvite[]>(
    user && currentView !== 'GAME' ? 'room-invites' : null,
    fetchRoomInvites,
    { refreshInterval: 10000, keepPreviousData: true },
  );
  const pendingFriendRequestsCount = friendsSnapshot?.incoming.length ?? 0;
  const [isAuthOpen, setIsAuthOpen] = useState(false);
  const [accountMessage, setAccountMessage] = useState<string | null>(null);
  const loadedDeckUserId = useRef<string | null>(null);

  // Custom User Decks & Quick-Match AI Deck
  const [activeDeckName, setActiveDeckName] = useState<string>('เด็คเริ่มต้นทางการ');
  const [activeDeckId, setActiveDeckId] = useState<string | null>(null);
  const [guestDecks, setGuestDecks] = useState<SavedDeck[]>([]);
  const deckSlots = user?.savedDecks ?? guestDecks;
  const [customMainDeck, setCustomMainDeck] = useState<Card[]>(starterDeckData.mainDeck as Card[]);
  const [customLifeDeck, setCustomLifeDeck] = useState<Card[]>(starterDeckData.lifeDeck as Card[]);
  const [customAiDeck, setCustomAiDeck] = useState<SavedAiDeck | null>(null);
  const [isAiDeckModalOpen, setIsAiDeckModalOpen] = useState<boolean>(false);

  useEffect(() => {
    if (!user || loadedDeckUserId.current === user.id) return;
    loadedDeckUserId.current = user.id;
    const firstDeck = user.savedDecks[0];
    if (firstDeck) {
      setActiveDeckId(firstDeck.id);
      setActiveDeckName(firstDeck.name);
      setCustomMainDeck(firstDeck.mainDeck.map(normalizeCanonicalCard));
      setCustomLifeDeck(firstDeck.lifeDeck.map(normalizeCanonicalCard));
    }
  }, [user]);

  const [pendingGuestRecoveryStatus, setPendingGuestRecoveryStatus] = useState<ConnectionStatusInfo>({ state: 'CONNECTED' });

  // Load persisted guest decks, custom AI deck, online reload recovery, + ?room=BOT-XXXX deep-link on mount.
  useEffect(() => {
    setResumableMatch(loadLocalMatch());
    setCustomAiDeck(loadAiDeck());

    const storedGuestDecks = loadGuestDecks();
    if (storedGuestDecks.length > 0) {
      setGuestDecks(storedGuestDecks);
      const preferredId = loadActiveGuestDeckId();
      const matched = (preferredId && storedGuestDecks.find((d) => d.id === preferredId)) || storedGuestDecks[0];
      if (matched) {
        setActiveDeckId(matched.id);
        setActiveDeckName(matched.name);
        setCustomMainDeck(matched.mainDeck);
        setCustomLifeDeck(matched.lifeDeck);
      }
    }

    const deepLinkedCode = parseRoomCodeFromSearch(window.location.search);
    const savedOnline = loadOnlineMatchSession();

    if (savedOnline && (!deepLinkedCode || deepLinkedCode === savedOnline.roomId)) {
      if (savedOnline.role === 'host') {
        const backup = loadHostMatchBackup();
        if (backup && backup.roomId === savedOnline.roomId && !backup.winnerName && !backup.state.winnerId) {
          const restored = resumeHostRoom({
            roomId: backup.roomId,
            state: backup.state,
            winnerName: null,
            playerRegistry: backup.playerRegistry,
          });
          setOnlineSession(restored);
          setGameMode(backup.state.mode);
          setInitialGameState(backup.state);
          setMatchKey(k => k + 1);
          setCurrentView('GAME');
          return;
        }
        clearAllOnlineMatchPersistence();
      } else {
        const fallbackState = savedOnline.lastKnownState;
        const restored = reconnectGuestRoom({
          roomId: savedOnline.roomId,
          matchId: savedOnline.matchId,
          playerId: savedOnline.playerId,
          playerName: savedOnline.playerName,
          reconnectToken: savedOnline.reconnectToken,
          ownLifeCards: savedOnline.ownLifeCards,
          lastKnownState: fallbackState ?? ({} as GameState),
        });
        setOnlineSession(restored);
        if (fallbackState) {
          setGameMode(fallbackState.mode);
          setInitialGameState(fallbackState);
        } else {
          setGameMode(savedOnline.mode);
          setInitialGameState(null);
        }
        setMatchKey(k => k + 1);
        setCurrentView('GAME');
        return;
      }
    }

    if (deepLinkedCode) {
      clearAllOnlineMatchPersistence();
      setInviteRoomCode(deepLinkedCode);
      setCurrentView('LOBBY');
    }
  }, []);

  // Fallback shell listener: if a Guest reloaded without cached lastKnownState, wait for the Host's RECONNECT_ACK SYNC.
  useEffect(() => {
    if (currentView !== 'GAME' || !onlineSession || initialGameState) return;
    const offStatus = onlineSession.link.onConnectionStatus?.(setPendingGuestRecoveryStatus);
    const offMsg = onlineSession.link.onMessage(msg => {
      if (msg.type === 'SYNC') {
        setGameMode(msg.state.mode);
        setInitialGameState(msg.state);
      }
    });
    const offClose = onlineSession.link.onClose(() => {
      clearAllOnlineMatchPersistence();
      setOnlineSession(null);
      setInitialGameState(null);
      setCurrentView('HOME');
    });
    return () => {
      offStatus?.();
      offMsg();
      offClose();
    };
  }, [currentView, onlineSession, initialGameState]);

  useEffect(() => {
    lobbyMusicManager.setActive(currentView !== 'GAME');
  }, [currentView]);

  useEffect(() => {
    return () => {
      lobbyMusicManager.dispose();
    };
  }, []);

  const handleLogout = async () => {
    await fetch('/api/auth/logout', { method: 'POST', cache: 'no-store' }).catch(() => {});
    if (isClerkLoaded) {
      await Promise.race([
        clerk.signOut().catch(() => {}),
        new Promise<void>((resolve) => window.setTimeout(resolve, 2500)),
      ]);
    }
    loadedDeckUserId.current = null;
    await mutateUser(null, { revalidate: false });
  };

  const handleOpenAuth = async () => {
    if (isSignedIn && !user) {
      await Promise.race([
        clerk.signOut().catch(() => {}),
        new Promise<void>((resolve) => window.setTimeout(resolve, 2500)),
      ]);
    }
    setIsAuthOpen(true);
  };

  const handleSaveDeck = async (main: Card[], life: Card[], deckName: string, deckId: string | null) => {
    setAccountMessage(null);

    if (user) {
      try {
        const updatedUser = await saveDeckForUser(deckName, main, life, deckId);
        const savedDeck = deckId
          ? updatedUser.savedDecks.find((deck) => deck.id === deckId)
          : updatedUser.savedDecks[0];
        setActiveDeckId(savedDeck?.id ?? null);
        await mutateUser(updatedUser, { revalidate: false });
      } catch (error) {
        setAccountMessage(error instanceof TypeError
          ? 'เชื่อมต่อเซิร์ฟเวอร์ไม่สำเร็จ ตรวจสอบอินเทอร์เน็ตแล้วลองอีกครั้ง'
          : error instanceof Error
            ? error.message
            : 'บันทึกเด็คออนไลน์ไม่สำเร็จ กรุณาลองอีกครั้ง');
        return;
      }
    } else {
      const existingDeck = deckId ? guestDecks.find((deck) => deck.id === deckId) : undefined;
      const savedDeck: SavedDeck = {
        id: existingDeck?.id ?? crypto.randomUUID(),
        name: deckName.trim() || `เด็คใหม่ ${guestDecks.length + 1}`,
        createdAt: existingDeck?.createdAt ?? Date.now(),
        mainDeck: main,
        lifeDeck: life,
      };
      const nextDecks = existingDeck
        ? guestDecks.map((deck) => deck.id === existingDeck.id ? savedDeck : deck)
        : [savedDeck, ...guestDecks];
      setGuestDecks(nextDecks);
      saveGuestDecks(nextDecks);
      setActiveDeckId(savedDeck.id);
      saveActiveGuestDeckId(savedDeck.id);
    }

    setCustomMainDeck(main);
    setCustomLifeDeck(life);
    setActiveDeckName(deckName.trim() || `เด็คใหม่ ${deckSlots.length + 1}`);
    setCurrentView('HOME');
  };

  const handleLoadSavedDeck = (deck: SavedDeck) => {
    setActiveDeckId(deck.id);
    if (!user) saveActiveGuestDeckId(deck.id);
    setActiveDeckName(deck.name);
    setCustomMainDeck(deck.mainDeck.map(normalizeCanonicalCard));
    setCustomLifeDeck(deck.lifeDeck.map(normalizeCanonicalCard));
  };

  const handleCreateDeck = () => {
    setAccountMessage(null);
    setActiveDeckId(null);
    setActiveDeckName(`เด็คใหม่ ${deckSlots.length + 1}`);
    setCustomMainDeck([]);
    setCustomLifeDeck([]);
    setCurrentView('DECK_BUILDER');
  };

  const handleDeleteSavedDeck = async (deckId: string) => {
    if (!user) {
      const nextDecks = guestDecks.filter((deck) => deck.id !== deckId);
      setGuestDecks(nextDecks);
      saveGuestDecks(nextDecks);
      if (activeDeckId === deckId) {
        const fallback = nextDecks[0] ?? null;
        setActiveDeckId(fallback?.id ?? null);
        saveActiveGuestDeckId(fallback?.id ?? null);
        setActiveDeckName(fallback?.name ?? 'เด็คเริ่มต้นทางการ');
        setCustomMainDeck(fallback?.mainDeck ?? (starterDeckData.mainDeck as Card[]));
        setCustomLifeDeck(fallback?.lifeDeck ?? (starterDeckData.lifeDeck as Card[]));
      }
      return;
    }
    try {
      const updated = await deleteDeckForUser(deckId);
      if (updated) await mutateUser(updated, { revalidate: false });
    } catch {
      setAccountMessage('ลบเด็คไม่สำเร็จ กรุณาลองอีกครั้ง');
    }
  };

  const handleApplyAiDeck = (deck: SavedAiDeck) => {
    setCustomAiDeck(deck);
    saveAiDeck(deck);
  };

  const handleResetAiDeck = () => {
    setCustomAiDeck(null);
    saveAiDeck(null);
  };

  const startMatch = (
    mode: 'DUEL' | 'AD_MUA',
    opponentName = 'ผู้เล่นฝ่ายตรงข้าม (AI Opponent)',
    adMuaPlayerCount: 3 | 4 = 3
  ) => {
    const sampleCards = sampleCardsData as Card[];

    // Ad-Mua: every AI seat draws its own shuffled 50-card sample pool so the
    // 3-4 player match does not play against N copies of one deck, while seat 0
    // uses the user-configured AI deck code when set.
    const buildAiSide = (seatIndex: number): LocalMatchSide =>
      buildAiQuickMatchSide({
        mode,
        seatIndex,
        defaultOpponentName: opponentName,
        customAiDeck,
        fallbackSampleCards: sampleCards,
        fallbackStarterMain: starterDeckData.mainDeck as Card[],
        fallbackStarterLife: starterDeckData.lifeDeck as Card[],
      });

    // Use custom decks if built, otherwise official starter deck
    const mainCardsPool = shuffled(
      customMainDeck && customMainDeck.length === 50 ? customMainDeck : (starterDeckData.mainDeck as Card[])
    );
    const lifeCardsPool = shuffled(
      customLifeDeck && customLifeDeck.length === 5 ? customLifeDeck : (starterDeckData.lifeDeck as Card[])
    );

    // Rule Book 3.2 Game Set up: every side starts with empty field zones —
    // no Avatar is pre-spawned; the AI summons during its own Main Phase.
    const aiSideCount = mode === 'AD_MUA' ? adMuaPlayerCount - 1 : 1;
    const sides: LocalMatchSide[] = [
      {
        name: user ? user.username : 'ผู้เล่นฝั่งเรา (You)',
        mainDeck: mainCardsPool,
        lifeDeck: lifeCardsPool
      },
      ...Array.from({ length: aiSideCount }, (_, seat) => buildAiSide(seat))
    ];
    const initialGame = createLocalMatchState(mode, sides);
    // Kept so the pause menu's Restart can rebuild this exact matchup.
    saveLocalMatchSides(sides);

    setGameMode(mode);
    setOnlineSession(null);
    setInitialGameState(initialGame);
    setCurrentView('GAME');
  };

  const handleExitToMenu = () => {
    if (onlineSession) {
      clearAllOnlineMatchPersistence();
      onlineSession.link.close();
    } else {
      clearLocalMatch();
      setResumableMatch(null);
    }
    setOnlineSession(null);
    setInitialGameState(null);
    setCurrentView('HOME');
  };

  const resumeLocalMatch = () => {
    if (!resumableMatch) return;
    setOnlineSession(null);
    setGameMode(resumableMatch.state.mode);
    setInitialGameState(resumableMatch.state);
    setMatchKey(key => key + 1);
    setCurrentView('GAME');
  };

  const handleRestartLocalMatch = () => {
    const stored = loadLocalMatch();
    if (!stored?.sides) {
      handleExitToMenu();
      return;
    }
    setOnlineSession(null);
    setGameMode(stored.state.mode);
    setInitialGameState(createLocalMatchState(stored.state.mode, stored.sides));
    setMatchKey(key => key + 1);
    setCurrentView('GAME');
  };

  if (currentView === 'DECK_BUILDER') {
    return (
      <DeckBuilder
        onBack={() => setCurrentView('HOME')}
        currentDeckName={activeDeckName}
        currentDeckId={activeDeckId}
        initialMainDeck={customMainDeck || []}
        initialLifeDeck={customLifeDeck || []}
        saveError={accountMessage}
        onSaveDeck={handleSaveDeck}
      />
    );
  }

  if (currentView === 'LIBRARY') {
    return (
      <>
        <CardLibraryView
          onBack={() => setCurrentView('HOME')}
          onOpenRulebook={() => setIsRulebookOpen(true)}
        />
        <RulebookModal
          isOpen={isRulebookOpen}
          onClose={() => setIsRulebookOpen(false)}
        />
      </>
    );
  }

  if (currentView === 'FRIENDS') {
    return (
      <FriendsScreen
        user={user}
        onBack={() => setCurrentView('HOME')}
      />
    );
  }

  if (currentView === 'LOBBY') {
    const { main, life } = resolveDecks(customMainDeck, customLifeDeck);
    return (
      <MatchmakingLobby
        onBack={() => {
          setInviteRoomCode('');
          setCurrentView('HOME');
        }}
        defaultPlayerName={user ? user.username : `ผู้เล่น-${Math.floor(100 + Math.random() * 900)}`}
        localDeck={{ mainDeck: main, lifeDeck: life }}
        activeDeckName={activeDeckName}
        deckOptions={deckSlots}
        onSelectDeck={handleLoadSavedDeck}
        initialRoomCode={inviteRoomCode}
        user={user}
        onOpenFriends={() => setCurrentView('FRIENDS')}
        buildState={buildOnlineState}
        onMatchReady={(session) => {
          setInviteRoomCode('');
          const now = Date.now();
          if (session.reconnectToken) {
            saveOnlineMatchSession({
              roomId: session.code,
              matchId: session.initialState.id,
              role: session.role,
              playerId: session.myPlayerId,
              playerName: session.myPlayerName ?? session.initialState.players[session.myPlayerId]?.name ?? 'ผู้เล่น',
              reconnectToken: session.reconnectToken,
              mode: session.initialState.mode,
              ruleMode: session.initialState.ruleMode,
              savedAt: now,
              ...(session.role === 'guest'
                ? {
                    ownLifeCards: extractOwnLifeCardMap(session.initialState, session.myPlayerId),
                    lastKnownState: session.initialState,
                  }
                : {}),
            });
            if (session.role === 'host' && session.playerRegistry) {
              saveHostMatchBackup({
                roomId: session.code,
                matchId: session.initialState.id,
                mode: session.initialState.mode,
                ruleMode: session.initialState.ruleMode,
                state: session.initialState,
                winnerName: null,
                playerRegistry: session.playerRegistry,
                savedAt: now,
              });
            }
          }
          setOnlineSession(session);
          setGameMode(session.initialState.mode);
          setInitialGameState(session.initialState);
          setMatchKey(k => k + 1);
          setCurrentView('GAME');
        }}
      />
    );
  }

  if (currentView === 'GAME' && onlineSession && !initialGameState) {
    return (
      <div className="bot-felt min-h-[100dvh] w-full bg-slate-950 text-slate-100">
        <ReconnectionOverlay
          status={
            pendingGuestRecoveryStatus.state === 'RECONNECTING'
              ? pendingGuestRecoveryStatus
              : {
                  state: 'RECONNECTING',
                  reason: `กำลังเชื่อมต่อกลับเข้าห้อง ${onlineSession.code}...`,
                }
          }
          roomCode={onlineSession.code}
          onLeaveMatch={handleExitToMenu}
        />
      </div>
    );
  }

  if (currentView === 'GAME' && initialGameState) {
    return (
      <Playmat
        key={matchKey}
        initialState={initialGameState}
        currentUserId={onlineSession ? onlineSession.myPlayerId : 'player-1'}
        isHost={!onlineSession || onlineSession.role === 'host'}
        link={onlineSession?.link}
        roomCode={onlineSession?.code}
        reconnectToken={onlineSession?.reconnectToken}
        playerRegistry={onlineSession?.playerRegistry}
        reconnected={onlineSession?.reconnected}
        onExitToMenu={handleExitToMenu}
        onRestartMatch={onlineSession ? undefined : handleRestartLocalMatch}
      />
    );
  }

  return (
    <div className="bot-felt relative min-h-[100dvh] overflow-hidden text-slate-100 font-kanit flex flex-col">
      {/* Diegetic title-screen backdrop: the official emblem printed on the felt */}
      <div aria-hidden="true" className="pointer-events-none absolute inset-0 z-0 flex items-center justify-center">
        <img
          src={CARD_BACK_SRC}
          alt=""
          className="max-h-[80%] max-w-[60%] object-contain opacity-[0.07] mix-blend-screen"
        />
      </div>
      <span aria-hidden="true" className="bot-corner bot-corner-tl" />
      <span aria-hidden="true" className="bot-corner bot-corner-tr" />
      <span aria-hidden="true" className="bot-corner bot-corner-bl" />
      <span aria-hidden="true" className="bot-corner bot-corner-br" />

      {/* Slim top bar: account + utilities only */}
      <header className="safe-top relative z-10 flex w-full flex-wrap items-center justify-between gap-2 px-3 pb-2 sm:px-6">
        <span className="flex items-center gap-1.5 text-[11px] font-bold tracking-wider text-amber-400 sm:text-xs">
          <Flame className="h-3.5 w-3.5 fill-red-500 text-red-500" aria-hidden="true" />
          RULE BOOK VER. 3.2
        </span>
        <div className="flex flex-wrap items-center justify-end gap-2 text-xs">
          <button
            type="button"
            onClick={() => setCurrentView('FRIENDS')}
            className="relative flex min-h-9 items-center gap-1.5 rounded-lg border border-amber-500/35 bg-slate-950/80 px-2.5 py-1.5 text-xs font-bold text-amber-300 shadow transition hover:border-amber-400 hover:bg-slate-900"
          >
            <UserPlus className="h-3.5 w-3.5" aria-hidden="true" />
            <span>เพื่อน</span>
            {pendingFriendRequestsCount > 0 && (
              <span className="rounded-full bg-red-600 px-1.5 py-px text-[10px] font-black leading-none text-white">
                {pendingFriendRequestsCount}
              </span>
            )}
          </button>
          <LobbyMusicToggle />
          <PwaInstallButton />
          {user ? (
            <ProfileMenu user={user} onLogout={() => void handleLogout()} />
          ) : !clerkEnabled ? (
            <span className="rounded-lg border border-slate-700 bg-slate-950/75 px-3 py-1.5 text-xs font-semibold text-slate-300">
              โหมดผู้เล่น (Guest)
            </span>
          ) : (!isClerkLoaded && !clerkLoadTimedOut) || (isSignedIn && (isUserLoading || isUserValidating) && !userError) ? (
            <span role="status" className="text-xs text-slate-400">กำลังโหลดบัญชี…</span>
          ) : (
            <div className="flex items-center gap-1.5">
              {isSignedIn && userError && (
                <button
                  type="button"
                  onClick={() => void mutateUser()}
                  className="flex min-h-9 items-center rounded-lg border border-slate-700 bg-slate-950/80 px-2.5 py-1.5 text-xs font-semibold text-slate-300 transition hover:border-amber-400/50 hover:text-amber-200"
                >
                  ลองใหม่
                </button>
              )}
              <button
                type="button"
                onClick={() => void handleOpenAuth()}
                className="flex min-h-9 items-center gap-1.5 rounded-lg border border-amber-500/40 bg-slate-950/80 px-3 py-1.5 text-xs font-bold text-amber-300 shadow transition hover:bg-amber-500 hover:text-slate-950"
              >
                <User className="h-3.5 w-3.5" aria-hidden="true" />
                เข้าสู่ระบบ
              </button>
            </div>
          )}
        </div>
      </header>

      {/* Title & Matchmaking hero */}
      <main className="safe-x relative z-10 mx-auto flex w-full max-w-md flex-1 flex-col items-center justify-center gap-3.5 py-4 text-center">
        {/* Official emblem in a gold ring */}
        <div className="relative h-20 w-20 sm:h-24 sm:w-24">
          <span aria-hidden="true" className="absolute -inset-1.5 rounded-full border border-amber-500/45 shadow-[0_0_28px_rgba(251,191,36,0.2)]" />
          <img
            src={CARD_BACK_SRC}
            alt="ตราสัญลักษณ์ศึกตลิ่งชัน"
            className="h-full w-full rounded-full border-2 border-amber-500/65 object-cover shadow-2xl"
          />
        </div>

        <div>
          <h1 className="bg-gradient-to-b from-amber-100 via-amber-400 to-amber-600 bg-clip-text text-3xl font-black tracking-wide text-transparent drop-shadow-[0_2px_14px_rgba(251,191,36,0.28)] sm:text-4xl">
            ศึกตลิ่งชัน
          </h1>
          <p className="mt-0.5 text-[10px] font-bold tracking-[0.32em] text-amber-400/85 sm:text-xs">
            BATTLE OF TALINGCHAN ONLINE
          </p>
        </div>

        <OrnamentDivider className="w-48 sm:w-64" />

        {/* Active deck selector pill */}
        <div className="flex w-full flex-col items-center gap-2">
          <div className="flex items-center gap-2 rounded-full border border-amber-500/45 bg-slate-950/85 px-3.5 py-1 shadow-lg">
            <Library className="h-3.5 w-3.5 shrink-0 text-amber-400" aria-hidden="true" />
            <span className="max-w-[11rem] truncate text-xs font-bold text-amber-200">{activeDeckName}</span>
            <span className="shrink-0 rounded-full border border-emerald-600/70 bg-emerald-950/75 px-2 py-0.5 font-mono text-[10px] font-semibold tabular-nums text-emerald-300">
              {customMainDeck.length}+{customLifeDeck.length} ใบ
            </span>
          </div>
          {accountMessage && <span role="status" className="text-xs font-medium text-red-300">{accountMessage}</span>}

          {/* Saved deck chips */}
          {deckSlots.length > 0 && (
            <div className="no-scrollbar flex w-full items-center gap-1.5 overflow-x-auto pb-0.5">
              {deckSlots.map((deck) => (
                <button
                  key={deck.id}
                  type="button"
                  aria-pressed={activeDeckId === deck.id}
                  onClick={() => handleLoadSavedDeck(deck)}
                  className={`min-h-8 shrink-0 rounded-full border px-3 py-1 text-[11px] font-semibold transition ${
                    activeDeckId === deck.id
                      ? 'border-amber-400/80 bg-amber-500/20 text-amber-200 shadow-sm'
                      : 'border-slate-700 bg-slate-950/70 text-slate-300 hover:border-slate-500 hover:text-white'
                  }`}
                >
                  {deck.name}
                </button>
              ))}
              <button
                type="button"
                onClick={handleCreateDeck}
                aria-label="สร้างเด็คใหม่"
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-dashed border-slate-600 bg-slate-950/50 text-slate-300 transition hover:border-amber-400/70 hover:text-amber-300"
              >
                <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>
          )}
        </div>

        {/* Primary & secondary triggers */}
        <div className="flex w-full flex-col gap-2.5">
          {resumableMatch && (
            <button
              type="button"
              onClick={resumeLocalMatch}
              className="flex min-h-11 w-full items-center justify-center gap-2 rounded-xl border border-emerald-500/55 bg-emerald-950/60 px-5 py-2.5 text-sm font-black text-emerald-100 shadow-lg transition hover:bg-emerald-900/70"
            >
              <Play className="h-4 w-4" aria-hidden="true" />
              กลับสู่เกมที่ยังไม่จบ
              <span className="text-[11px] font-semibold text-emerald-300">
                {resumableMatch.state.mode === 'DUEL' ? 'Duel' : 'อัดมั่ว'} • เทิร์น {resumableMatch.state.turnNumber}
              </span>
            </button>
          )}
          <button
            type="button"
            onClick={() => startMatch('DUEL')}
            className="group flex min-h-13 w-full items-center justify-center gap-2.5 rounded-xl bg-gradient-to-r from-red-700 via-red-600 to-amber-600 px-6 py-3.5 text-base font-black text-white shadow-xl shadow-red-950/55 ring-1 ring-amber-400/50 transition hover:from-red-600 hover:via-red-500 hover:to-amber-500 hover:shadow-amber-900/30 active:scale-[0.98]"
          >
            <Swords className="h-5 w-5 fill-white/20 transition-transform group-hover:scale-110" aria-hidden="true" />
            เข้าดวลทันที (Quick Match)
          </button>

          {/* AI Deck Code selector for Quick Match */}
          <div
            data-testid="ai-deck-bar"
            className="flex items-center justify-between gap-2 rounded-xl border border-amber-500/30 bg-slate-950/75 px-3 py-2 text-left shadow"
          >
            <div className="flex min-w-0 items-center gap-2">
              <Bot className={`h-4 w-4 shrink-0 ${customAiDeck ? 'text-amber-400' : 'text-slate-300'}`} aria-hidden="true" />
              <div className="min-w-0">
                <p className="text-[10px] font-semibold text-slate-400">เด็คฝ่าย AI (เล่นด่วน)</p>
                <p className={`truncate text-xs font-bold ${customAiDeck ? 'text-amber-300' : 'text-slate-100'}`}>
                  {customAiDeck ? `${customAiDeck.name} (50+5)` : 'เด็คมาตรฐาน (สุ่มชุดตัวอย่าง)'}
                </p>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                onClick={() => setIsAiDeckModalOpen(true)}
                className="min-h-8 rounded-lg border border-amber-500/50 bg-amber-500/15 px-2.5 py-1 text-[11px] font-bold text-amber-200 transition hover:bg-amber-500 hover:text-slate-950"
              >
                {customAiDeck ? 'เปลี่ยนรหัส' : 'ใส่รหัส AI'}
              </button>
              {customAiDeck && (
                <button
                  type="button"
                  onClick={handleResetAiDeck}
                  aria-label="รีเซ็ตเด็ค AI เป็นค่าเริ่มต้น"
                  title="รีเซ็ตเด็ค AI เป็นค่าเริ่มต้น"
                  className="flex h-8 w-8 items-center justify-center rounded-lg text-slate-300 transition hover:bg-slate-800 hover:text-white"
                >
                  <X className="h-4 w-4" aria-hidden="true" />
                </button>
              )}
            </div>
          </div>

          {user && roomInvites.length > 0 && (
            <div aria-label="คำเชิญเข้าห้องจากเพื่อน" className="space-y-2 text-left">
              {roomInvites.map((invite) => (
                <div
                  key={invite.id}
                  className="flex items-center gap-2 rounded-xl border border-amber-500/50 bg-amber-950/45 px-3 py-2 text-xs shadow"
                >
                  <Bell className="h-4 w-4 shrink-0 text-amber-400" aria-hidden="true" />
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-bold text-amber-100">
                      {invite.fromName} ชวนเข้าห้อง {invite.roomCode}
                    </p>
                    <p className="text-[11px] text-amber-300/90">
                      โหมด {invite.mode === 'AD_MUA' ? 'อัดมั่ว (3-4 คน)' : 'Duel (2 คน)'}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      void dismissRoomInvite(invite.id).then(() => mutateRoomInvites());
                      setInviteRoomCode(invite.roomCode);
                      setCurrentView('LOBBY');
                    }}
                    className="min-h-9 shrink-0 rounded-lg bg-amber-500 px-3 py-1.5 font-bold text-slate-950 transition hover:bg-amber-400"
                  >
                    เข้าร่วม
                  </button>
                  <button
                    type="button"
                    aria-label="ปัดคำเชิญทิ้ง"
                    onClick={() => void dismissRoomInvite(invite.id).then(() => mutateRoomInvites())}
                    className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-slate-300 transition hover:bg-slate-800 hover:text-white"
                  >
                    <X className="h-4 w-4" aria-hidden="true" />
                  </button>
                </div>
              ))}
            </div>
          )}

          {/* Other Match Modes (3-col compact) */}
          <div className="grid grid-cols-3 gap-2">
            <button
              type="button"
              onClick={() => setCurrentView('LOBBY')}
              className="flex min-h-11 flex-col items-center justify-center gap-1 rounded-xl border border-amber-500/35 bg-slate-950/80 px-2 py-2 text-[11px] font-bold text-amber-200 shadow transition hover:border-amber-400/70 hover:bg-slate-900"
            >
              <Globe className="h-4 w-4 text-amber-400" aria-hidden="true" />
              <span>ห้องออนไลน์</span>
            </button>
            <button
              type="button"
              onClick={() => startMatch('AD_MUA', 'AI ผู้เล่น 2', 3)}
              className="flex min-h-11 flex-col items-center justify-center gap-1 rounded-xl border border-purple-500/35 bg-slate-950/80 px-2 py-2 text-[11px] font-bold text-purple-200 shadow transition hover:border-purple-400/70 hover:bg-slate-900"
            >
              <Users className="h-4 w-4 text-purple-400" aria-hidden="true" />
              <span>อัดมั่ว 3 คน</span>
            </button>
            <button
              type="button"
              onClick={() => startMatch('AD_MUA', 'AI ผู้เล่น 2', 4)}
              className="flex min-h-11 flex-col items-center justify-center gap-1 rounded-xl border border-purple-500/35 bg-slate-950/80 px-2 py-2 text-[11px] font-bold text-purple-200 shadow transition hover:border-purple-400/70 hover:bg-slate-900"
            >
              <Users className="h-4 w-4 text-purple-400" aria-hidden="true" />
              <span>อัดมั่ว 4 คน</span>
            </button>
          </div>

          {/* Deck & Reference Utilities (3-col subtle bar) */}
          <div className="grid grid-cols-3 gap-2">
            <button
              type="button"
              onClick={() => {
                setAccountMessage(null);
                setCurrentView('DECK_BUILDER');
              }}
              className="flex min-h-10 items-center justify-center gap-1.5 rounded-xl border border-slate-700/80 bg-slate-900/70 px-2.5 py-2 text-xs font-semibold text-slate-200 transition hover:border-slate-500 hover:bg-slate-800"
            >
              <Library className="h-3.5 w-3.5 shrink-0 text-slate-300" aria-hidden="true" />
              <span>จัดเด็ค</span>
            </button>
            <button
              type="button"
              onClick={() => setCurrentView('LIBRARY')}
              className="flex min-h-10 items-center justify-center gap-1.5 rounded-xl border border-emerald-500/30 bg-slate-900/70 px-2.5 py-2 text-xs font-semibold text-emerald-200 transition hover:border-emerald-400/60 hover:bg-slate-800"
            >
              <BookMarked className="h-3.5 w-3.5 shrink-0 text-emerald-400" aria-hidden="true" />
              <span>คลังการ์ด</span>
            </button>
            <button
              type="button"
              onClick={() => setIsRulebookOpen(true)}
              className="flex min-h-10 items-center justify-center gap-1.5 rounded-xl border border-sky-500/30 bg-slate-900/70 px-2.5 py-2 text-xs font-semibold text-sky-200 transition hover:border-sky-400/60 hover:bg-slate-800"
            >
              <BookOpen className="h-3.5 w-3.5 shrink-0 text-sky-400" aria-hidden="true" />
              <span>กติกา v3.2</span>
            </button>
          </div>
        </div>
      </main>

      {/* Footer */}
      <footer className="safe-bottom relative z-10 mx-auto flex w-full max-w-3xl flex-col items-center justify-between gap-1 border-t border-amber-500/15 px-4 pt-2.5 text-center text-[11px] text-slate-400 sm:flex-row">
        <span>© 2026 Battle of Talingchan Online • Licensed by PASULOL &amp; Team YUK</span>
        <span>เวอร์ชัน {packageJson.version} • คลังการ์ด 2,014 ใบ</span>
      </footer>

      {/* Auth Modal — Clerk hooks require the provider, so it only mounts when Clerk is configured. */}
      {clerkEnabled && (
        <AuthModal
          isOpen={isAuthOpen}
          onClose={() => setIsAuthOpen(false)}
          onAuthenticated={() => void mutateUser()}
        />
      )}

      {/* In-App Rulebook v3.2 Modal */}
      <RulebookModal
        isOpen={isRulebookOpen}
        onClose={() => setIsRulebookOpen(false)}
      />

      {/* Quick-Match AI Deck Code Modal */}
      <AiDeckModal
        isOpen={isAiDeckModalOpen}
        catalog={allCardsData as unknown as Card[]}
        currentAiDeck={customAiDeck}
        savedDecks={deckSlots}
        onApply={handleApplyAiDeck}
        onResetDefault={handleResetAiDeck}
        onClose={() => setIsAiDeckModalOpen(false)}
      />
    </div>
  );
}
