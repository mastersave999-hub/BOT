'use client';

import React, { useState, useEffect, useRef } from 'react';
import useSWR from 'swr';
import { useClerk, useUser } from '@clerk/nextjs';
import { Playmat } from '../components/game/Playmat';
import { DeckBuilder } from '../components/deck/DeckBuilder';
import { DeckMenuView } from '../components/deck/DeckMenuView';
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
import { Swords, Users, Library, Globe, LogIn, Play, BookOpen, BookMarked, UserPlus, Bell, X, Bot, ArrowRightLeft, Settings } from 'lucide-react';
import { PwaInstallButton } from '../components/PwaInstallButton';
import { LobbyMusicToggle } from '../components/lobby/LobbyMusicToggle';
import { AiDeckModal } from '../components/lobby/AiDeckModal';
import { LobbySettingsModal } from '../components/lobby/LobbySettingsModal';
import { useLobbyTheme } from '../hooks/useLobbyTheme';
import { usePlaymatTheme } from '../hooks/usePlaymatTheme';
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
  const [currentView, setCurrentView] = useState<'HOME' | 'DECK_MENU' | 'DECK_BUILDER' | 'LIBRARY' | 'FRIENDS' | 'LOBBY' | 'GAME'>('HOME');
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
  const [builderDraft, setBuilderDraft] = useState<{
    id: string | null;
    name: string;
    mainDeck: Card[];
    lifeDeck: Card[];
  }>({
    id: null,
    name: 'เด็คเริ่มต้นทางการ',
    mainDeck: starterDeckData.mainDeck as Card[],
    lifeDeck: starterDeckData.lifeDeck as Card[],
  });
  const [customAiDeck, setCustomAiDeck] = useState<SavedAiDeck | null>(null);
  const [isAiDeckModalOpen, setIsAiDeckModalOpen] = useState<boolean>(false);
  const [isSettingsOpen, setIsSettingsOpen] = useState<boolean>(false);
  const { theme: lobbyTheme, isDark: isLobbyDark, setTheme: setLobbyTheme } = useLobbyTheme();
  const { themeId: playmatThemeId, setThemeId: setPlaymatThemeId } = usePlaymatTheme();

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
    setCurrentView('DECK_MENU');
  };

  const handleLoadSavedDeck = (deck: SavedDeck) => {
    setAccountMessage(null);
    setActiveDeckId(deck.id);
    if (!user) saveActiveGuestDeckId(deck.id);
    setActiveDeckName(deck.name);
    setCustomMainDeck(deck.mainDeck.map(normalizeCanonicalCard));
    setCustomLifeDeck(deck.lifeDeck.map(normalizeCanonicalCard));
  };

  const handleEquipStarterDeck = () => {
    setAccountMessage(null);
    setActiveDeckId(null);
    if (!user) saveActiveGuestDeckId(null);
    setActiveDeckName('เด็คเริ่มต้นทางการ');
    setCustomMainDeck((starterDeckData.mainDeck as Card[]).map(normalizeCanonicalCard));
    setCustomLifeDeck((starterDeckData.lifeDeck as Card[]).map(normalizeCanonicalCard));
  };

  const handleCreateDeck = () => {
    setAccountMessage(null);
    setBuilderDraft({
      id: null,
      name: `เด็คใหม่ ${deckSlots.length + 1}`,
      mainDeck: [],
      lifeDeck: [],
    });
    setCurrentView('DECK_BUILDER');
  };

  const handleEditSavedDeck = (deck: SavedDeck) => {
    setAccountMessage(null);
    setBuilderDraft({
      id: deck.id || null,
      name: deck.name,
      mainDeck: deck.mainDeck.map(normalizeCanonicalCard),
      lifeDeck: deck.lifeDeck.map(normalizeCanonicalCard),
    });
    setCurrentView('DECK_BUILDER');
  };

  const handleDuplicateSavedDeck = async (deck: SavedDeck) => {
    setAccountMessage(null);
    const copyName = `${deck.name} (สำเนา)`.slice(0, 40);
    const copiedMain = deck.mainDeck.map(normalizeCanonicalCard);
    const copiedLife = deck.lifeDeck.map(normalizeCanonicalCard);

    if (user) {
      try {
        const updatedUser = await saveDeckForUser(copyName, copiedMain, copiedLife, null);
        await mutateUser(updatedUser, { revalidate: false });
      } catch (error) {
        setAccountMessage(error instanceof TypeError
          ? 'เชื่อมต่อเซิร์ฟเวอร์ไม่สำเร็จ ตรวจสอบอินเทอร์เน็ตแล้วลองอีกครั้ง'
          : error instanceof Error
            ? error.message
            : 'คัดลอกเด็คออนไลน์ไม่สำเร็จ กรุณาลองอีกครั้ง');
      }
      return;
    }

    const copiedDeck: SavedDeck = {
      id: crypto.randomUUID(),
      name: copyName,
      createdAt: Date.now(),
      mainDeck: copiedMain,
      lifeDeck: copiedLife,
    };
    const nextDecks = [copiedDeck, ...guestDecks];
    setGuestDecks(nextDecks);
    saveGuestDecks(nextDecks);
  };

  const handleDeleteSavedDeck = async (deckId: string) => {
    setAccountMessage(null);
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
      if (updated) {
        await mutateUser(updated, { revalidate: false });
        if (activeDeckId === deckId) {
          const fallback = updated.savedDecks[0] ?? null;
          setActiveDeckId(fallback?.id ?? null);
          setActiveDeckName(fallback?.name ?? 'เด็คเริ่มต้นทางการ');
          setCustomMainDeck(
            (fallback?.mainDeck ?? (starterDeckData.mainDeck as Card[])).map(normalizeCanonicalCard)
          );
          setCustomLifeDeck(
            (fallback?.lifeDeck ?? (starterDeckData.lifeDeck as Card[])).map(normalizeCanonicalCard)
          );
        }
      }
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

  if (currentView === 'DECK_MENU') {
    return (
      <DeckMenuView
        decks={deckSlots}
        activeDeckId={activeDeckId}
        activeDeckName={activeDeckName}
        starterMainDeck={starterDeckData.mainDeck as Card[]}
        starterLifeDeck={starterDeckData.lifeDeck as Card[]}
        accountMessage={accountMessage}
        isSignedIn={Boolean(user)}
        lobbyTheme={lobbyTheme}
        onBack={() => setCurrentView('HOME')}
        onEquipDeck={handleLoadSavedDeck}
        onEquipStarterDeck={handleEquipStarterDeck}
        onCreateDeck={handleCreateDeck}
        onEditDeck={handleEditSavedDeck}
        onDuplicateDeck={handleDuplicateSavedDeck}
        onDeleteDeck={handleDeleteSavedDeck}
      />
    );
  }

  if (currentView === 'DECK_BUILDER') {
    return (
      <DeckBuilder
        onBack={() => setCurrentView('DECK_MENU')}
        currentDeckName={builderDraft.name}
        currentDeckId={builderDraft.id}
        initialMainDeck={builderDraft.mainDeck}
        initialLifeDeck={builderDraft.lifeDeck}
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

  const cardSurfaceClass = isLobbyDark ? 'bot-comic-card-dark' : 'bot-comic-card';
  const btnSurfaceClass = isLobbyDark ? 'bot-comic-btn-dark' : 'bot-comic-btn';
  const btnSmSurfaceClass = isLobbyDark ? 'bot-comic-btn-sm-dark' : 'bot-comic-btn-sm';

  return (
    <div
      data-testid="lobby-notebook-root"
      data-lobby-theme={lobbyTheme}
      className={`${
        isLobbyDark ? 'bot-notebook-paper-dark text-slate-100' : 'bot-notebook-paper text-neutral-950'
      } relative flex min-h-[100dvh] flex-col overflow-x-hidden font-kanit`}
    >
      {/* Solid Black Top Header Bar (BotTCG aesthetic) */}
      <header
        data-testid="lobby-top-header"
        className={`safe-top sticky top-0 z-20 flex w-full items-center justify-end gap-2 border-b-2 px-3 pb-2.5 text-white sm:justify-between sm:px-6 ${
          isLobbyDark ? 'border-slate-700 bg-slate-950' : 'border-black bg-black'
        }`}
      >
        {/* Hidden below sm so narrow mobile viewports never collide with the right action cluster (Hero logo sits directly below) */}
        <div
          data-testid="lobby-header-brand"
          className="hidden min-w-0 items-center gap-2 sm:flex"
        >
          <div className="h-9 w-9 shrink-0 overflow-hidden rounded-lg border-2 border-white bg-black shadow-sm">
            <img
              src="/icons/app-icon.png"
              alt="ตราสัญลักษณ์ Battle of Talingchan"
              className="h-full w-full object-cover"
            />
          </div>
          <span className="truncate rounded border border-black bg-white px-2 py-0.5 text-xs font-black tracking-wider text-black">
            BATTLE OF TALINGCHAN
          </span>
          <span className="hidden whitespace-nowrap text-[11px] font-bold text-neutral-300 md:inline">
            Rule Book v3.2
          </span>
        </div>

        <div className="flex min-w-0 shrink-0 items-center justify-end gap-1.5 text-xs sm:gap-2">
          <button
            type="button"
            onClick={() => setCurrentView('FRIENDS')}
            aria-label="เพื่อน (แอดเพื่อน / คำขอ / เชิญเข้าห้อง)"
            title="เพื่อน (แอดเพื่อน / คำขอ / เชิญเข้าห้อง)"
            className="relative inline-flex min-h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl border border-white/25 bg-neutral-900 px-2.5 py-1.5 text-xs font-bold text-white transition hover:bg-neutral-800"
          >
            <UserPlus className="h-3.5 w-3.5 shrink-0 text-amber-300" aria-hidden="true" />
            <span>เพื่อน</span>
            {pendingFriendRequestsCount > 0 && (
              <span className="rounded-full bg-red-600 px-1.5 py-px text-[10px] font-black leading-none text-white">
                {pendingFriendRequestsCount}
              </span>
            )}
          </button>
          <LobbyMusicToggle variant="notebook" hideSlider />
          <button
            type="button"
            data-testid="lobby-settings-btn"
            onClick={() => setIsSettingsOpen(true)}
            aria-label="ตั้งค่า"
            title="ตั้งค่า (ธีมและเสียง)"
            className="inline-flex min-h-9 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-xl border border-white/25 bg-neutral-900 px-2.5 py-1.5 text-xs font-bold text-white transition hover:border-amber-300/70 hover:bg-neutral-800"
          >
            <Settings className="h-3.5 w-3.5 shrink-0 text-amber-300" aria-hidden="true" />
            <span className="hidden sm:inline">ตั้งค่า</span>
          </button>
          <PwaInstallButton variant="notebook" />
          {user ? (
            <ProfileMenu user={user} onLogout={() => void handleLogout()} variant="notebook" />
          ) : !clerkEnabled ? (
            <span className="inline-flex min-h-9 shrink-0 items-center whitespace-nowrap rounded-full border-2 border-white bg-white px-3 py-1.5 text-xs font-black text-black">
              Guest
            </span>
          ) : (!isClerkLoaded && !clerkLoadTimedOut) || (isSignedIn && (isUserLoading || isUserValidating) && !userError) ? (
            <span role="status" className="whitespace-nowrap text-xs font-semibold text-neutral-300">กำลังโหลด…</span>
          ) : (
            <div className="flex shrink-0 items-center gap-1.5">
              {isSignedIn && userError && (
                <button
                  type="button"
                  onClick={() => void mutateUser()}
                  className="inline-flex min-h-9 shrink-0 items-center whitespace-nowrap rounded-xl border border-white/25 bg-neutral-900 px-2.5 py-1.5 text-xs font-bold text-white transition hover:bg-neutral-800"
                >
                  ลองใหม่
                </button>
              )}
              <button
                type="button"
                onClick={() => void handleOpenAuth()}
                className="inline-flex min-h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border-2 border-white bg-white px-3 py-1.5 text-xs font-black text-black transition hover:bg-amber-300 active:translate-y-0.5 sm:px-3.5"
              >
                <LogIn className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>เข้าสู่ระบบ</span>
              </button>
            </div>
          )}
        </div>
      </header>

      {/* Main Ruled Notebook Lobby */}
      <main className="safe-x relative z-10 mx-auto flex w-full max-w-md flex-1 flex-col items-center justify-center gap-4 py-6 text-center sm:max-w-lg sm:py-8">
        {/* Title Lockup */}
        <div className="flex flex-col items-center gap-2.5">
          <div
            className={`h-20 w-20 overflow-hidden rounded-2xl border-2 bg-black p-1 sm:h-24 sm:w-24 ${
              isLobbyDark
                ? 'border-slate-500 shadow-[0_4px_0_#020617]'
                : 'border-black shadow-[0_4px_0_#000]'
            }`}
          >
            <img
              src="/icons/app-icon.png"
              alt="Battle of Talingchan"
              className="h-full w-full rounded-xl object-cover"
            />
          </div>
          <div>
            <h1
              className={`text-3xl font-black tracking-tight sm:text-4xl ${
                isLobbyDark ? 'text-white' : 'text-black'
              }`}
            >
              ศึกตลิ่งชัน
            </h1>
            <p
              className={`mt-0.5 text-xs font-bold tracking-[0.2em] ${
                isLobbyDark ? 'text-slate-300' : 'text-neutral-700'
              }`}
            >
              BATTLE OF TALINGCHAN ONLINE · Ver. 3.2
            </p>
          </div>
        </div>

        {/* Single Clean Active Deck Card (All switching/creating lives in จัดเด็ค) */}
        <section
          data-testid="lobby-active-deck-card"
          aria-label="เด็คที่ใช้งานอยู่"
          className={`${cardSurfaceClass} flex w-full items-center justify-between gap-3 rounded-2xl px-4 py-3 text-left`}
        >
          <div className="flex min-w-0 items-center gap-3">
            <div
              className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border-2 bg-amber-300 text-black ${
                isLobbyDark ? 'border-slate-950' : 'border-black'
              }`}
            >
              <Library className="h-5 w-5" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <div
                className={`flex items-center gap-1.5 text-[11px] font-bold ${
                  isLobbyDark ? 'text-slate-300' : 'text-neutral-600'
                }`}
              >
                <span>เด็คที่ใช้งานอยู่</span>
                <span aria-hidden="true">·</span>
                <span className={`tabular-nums ${isLobbyDark ? 'text-emerald-300' : 'text-emerald-700'}`}>
                  {customMainDeck.length}+{customLifeDeck.length} ใบ
                </span>
              </div>
              <p
                data-testid="lobby-active-deck-name"
                className={`truncate text-sm font-black sm:text-base ${
                  isLobbyDark ? 'text-white' : 'text-black'
                }`}
              >
                {activeDeckName}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => {
              setAccountMessage(null);
              setCurrentView('DECK_MENU');
            }}
            data-testid="lobby-change-deck-btn"
            className={`${btnSmSurfaceClass} inline-flex min-h-10 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl bg-amber-300 px-3 py-1.5 text-xs font-black text-black hover:bg-amber-200`}
          >
            <ArrowRightLeft className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>เปลี่ยนเด็ค</span>
          </button>
        </section>

        {accountMessage && (
          <div
            role="status"
            className={`${cardSurfaceClass} w-full rounded-xl px-3.5 py-2 text-xs font-bold ${
              isLobbyDark ? '!bg-red-950/90 text-red-200' : 'bg-red-50 text-red-700'
            }`}
          >
            {accountMessage}
          </div>
        )}

        {/* Primary & Secondary Game Action Buttons */}
        <div className="flex w-full flex-col gap-3">
          {resumableMatch && (
            <button
              type="button"
              onClick={resumeLocalMatch}
              className={`${btnSurfaceClass} flex min-h-12 w-full items-center justify-center gap-2 rounded-2xl bg-emerald-400 px-5 py-2.5 text-sm font-black text-black hover:bg-emerald-300`}
            >
              <Play className="h-4 w-4 shrink-0 fill-black" aria-hidden="true" />
              <span>กลับสู่เกมที่ยังไม่จบ</span>
              <span className="text-xs font-bold text-neutral-900">
                · {resumableMatch.state.mode === 'DUEL' ? 'Duel' : 'อัดมั่ว'} เทิร์น {resumableMatch.state.turnNumber}
              </span>
            </button>
          )}

          <button
            type="button"
            onClick={() => startMatch('DUEL')}
            className={`${btnSurfaceClass} group flex min-h-14 w-full items-center justify-center gap-2.5 rounded-2xl bg-gradient-to-b from-red-500 to-orange-600 px-6 py-3.5 text-base font-black text-white hover:from-red-500 hover:to-orange-500`}
          >
            <Swords className="h-5 w-5 shrink-0 transition-transform group-hover:scale-110" aria-hidden="true" />
            <span>เข้าดวลทันที (Quick Match)</span>
          </button>

          {/* Compact AI Deck Code Selector Card */}
          <div
            data-testid="ai-deck-bar"
            className={`${cardSurfaceClass} flex items-center justify-between gap-2.5 rounded-2xl px-3.5 py-2.5 text-left`}
          >
            <div className="flex min-w-0 items-center gap-2.5">
              <div
                className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border-2 ${
                  customAiDeck
                    ? 'border-black bg-amber-300 text-black'
                    : isLobbyDark
                      ? 'border-slate-500 bg-slate-900 text-amber-300'
                      : 'border-black bg-neutral-100 text-black'
                }`}
              >
                <Bot className="h-4 w-4" aria-hidden="true" />
              </div>
              <div className="min-w-0">
                <p className={`text-[11px] font-bold ${isLobbyDark ? 'text-slate-300' : 'text-neutral-600'}`}>
                  เด็คฝ่าย AI (เล่นด่วน)
                </p>
                <p className={`truncate text-xs font-black ${isLobbyDark ? 'text-white' : 'text-black'}`}>
                  {customAiDeck ? `${customAiDeck.name} (50+5)` : 'เด็คมาตรฐาน (สุ่มชุดตัวอย่าง)'}
                </p>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                onClick={() => setIsAiDeckModalOpen(true)}
                className={`${btnSmSurfaceClass} min-h-9 whitespace-nowrap rounded-xl px-3 py-1.5 text-xs font-black ${
                  isLobbyDark
                    ? 'bg-slate-800 text-slate-100 hover:bg-slate-700'
                    : 'bg-white text-black hover:bg-amber-100'
                }`}
              >
                {customAiDeck ? 'เปลี่ยนรหัส' : 'ใส่รหัส AI'}
              </button>
              {customAiDeck && (
                <button
                  type="button"
                  onClick={handleResetAiDeck}
                  aria-label="รีเซ็ตเด็ค AI เป็นค่าเริ่มต้น"
                  title="รีเซ็ตเด็ค AI เป็นค่าเริ่มต้น"
                  className={`${btnSmSurfaceClass} flex h-9 w-9 items-center justify-center rounded-xl ${
                    isLobbyDark
                      ? 'bg-slate-800 text-slate-100 hover:bg-red-950 hover:text-red-300'
                      : 'bg-white text-black hover:bg-red-50 hover:text-red-700'
                  }`}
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
                  className={`${cardSurfaceClass} flex items-center gap-2 rounded-2xl px-3.5 py-2.5 text-xs ${
                    isLobbyDark ? '!bg-amber-950/70' : 'bg-amber-50'
                  }`}
                >
                  <Bell className={`h-4 w-4 shrink-0 ${isLobbyDark ? 'text-amber-300' : 'text-orange-600'}`} aria-hidden="true" />
                  <div className="min-w-0 flex-1">
                    <p className={`truncate font-black ${isLobbyDark ? 'text-white' : 'text-black'}`}>
                      {invite.fromName} ชวนเข้าห้อง {invite.roomCode}
                    </p>
                    <p className={`text-[11px] font-semibold ${isLobbyDark ? 'text-amber-200' : 'text-neutral-700'}`}>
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
                    className={`${btnSmSurfaceClass} min-h-9 shrink-0 rounded-xl bg-emerald-400 px-3 py-1.5 font-black text-black hover:bg-emerald-300`}
                  >
                    เข้าร่วม
                  </button>
                  <button
                    type="button"
                    aria-label="ปัดคำเชิญทิ้ง"
                    onClick={() => void dismissRoomInvite(invite.id).then(() => mutateRoomInvites())}
                    className={`${btnSmSurfaceClass} flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ${
                      isLobbyDark ? 'bg-slate-800 text-slate-100 hover:bg-slate-700' : 'bg-white text-black hover:bg-neutral-100'
                    }`}
                  >
                    <X className="h-4 w-4" aria-hidden="true" />
                  </button>
                </div>
              ))}
            </div>
          )}

          {/* 3-Column Multiplayer Row */}
          <div className="grid grid-cols-3 gap-2.5">
            <button
              type="button"
              onClick={() => setCurrentView('LOBBY')}
              className={`${btnSurfaceClass} flex min-h-16 flex-col items-center justify-center gap-1 rounded-2xl bg-amber-300 px-2 py-2.5 text-xs font-black text-black hover:bg-amber-200`}
            >
              <Globe className="h-4 w-4 shrink-0 text-black" aria-hidden="true" />
              <span className="whitespace-nowrap">ห้องออนไลน์</span>
            </button>
            <button
              type="button"
              onClick={() => startMatch('AD_MUA', 'AI ผู้เล่น 2', 3)}
              className={`${btnSurfaceClass} flex min-h-16 flex-col items-center justify-center gap-1 rounded-2xl px-2 py-2.5 text-xs font-black ${
                isLobbyDark
                  ? 'bg-slate-800 text-slate-100 hover:bg-slate-700'
                  : 'bg-white text-black hover:bg-neutral-100'
              }`}
            >
              <Users className={`h-4 w-4 shrink-0 ${isLobbyDark ? 'text-purple-300' : 'text-purple-700'}`} aria-hidden="true" />
              <span className="whitespace-nowrap">อัดมั่ว 3 คน</span>
            </button>
            <button
              type="button"
              onClick={() => startMatch('AD_MUA', 'AI ผู้เล่น 2', 4)}
              className={`${btnSurfaceClass} flex min-h-16 flex-col items-center justify-center gap-1 rounded-2xl px-2 py-2.5 text-xs font-black ${
                isLobbyDark
                  ? 'bg-slate-800 text-slate-100 hover:bg-slate-700'
                  : 'bg-white text-black hover:bg-neutral-100'
              }`}
            >
              <Users className={`h-4 w-4 shrink-0 ${isLobbyDark ? 'text-purple-300' : 'text-purple-700'}`} aria-hidden="true" />
              <span className="whitespace-nowrap">อัดมั่ว 4 คน</span>
            </button>
          </div>

          {/* 3-Column Bottom Navigation Row */}
          <div className="grid grid-cols-3 gap-2.5">
            <button
              type="button"
              onClick={() => {
                setAccountMessage(null);
                setCurrentView('DECK_MENU');
              }}
              className={`${btnSmSurfaceClass} flex min-h-11 items-center justify-center gap-1.5 whitespace-nowrap rounded-2xl px-2.5 py-2 text-xs font-black ${
                isLobbyDark
                  ? 'bg-slate-800 text-slate-100 hover:bg-slate-700'
                  : 'bg-white text-black hover:bg-amber-100'
              }`}
            >
              <Library className={`h-3.5 w-3.5 shrink-0 ${isLobbyDark ? 'text-amber-300' : 'text-black'}`} aria-hidden="true" />
              <span>จัดเด็ค</span>
            </button>
            <button
              type="button"
              onClick={() => setCurrentView('LIBRARY')}
              className={`${btnSmSurfaceClass} flex min-h-11 items-center justify-center gap-1.5 whitespace-nowrap rounded-2xl px-2.5 py-2 text-xs font-black ${
                isLobbyDark
                  ? 'bg-slate-800 text-slate-100 hover:bg-slate-700'
                  : 'bg-white text-black hover:bg-emerald-100'
              }`}
            >
              <BookMarked className={`h-3.5 w-3.5 shrink-0 ${isLobbyDark ? 'text-emerald-300' : 'text-emerald-700'}`} aria-hidden="true" />
              <span>คลังการ์ด</span>
            </button>
            <button
              type="button"
              onClick={() => setIsRulebookOpen(true)}
              className={`${btnSmSurfaceClass} flex min-h-11 items-center justify-center gap-1.5 whitespace-nowrap rounded-2xl px-2.5 py-2 text-xs font-black ${
                isLobbyDark
                  ? 'bg-slate-800 text-slate-100 hover:bg-slate-700'
                  : 'bg-white text-black hover:bg-sky-100'
              }`}
            >
              <BookOpen className={`h-3.5 w-3.5 shrink-0 ${isLobbyDark ? 'text-sky-300' : 'text-sky-700'}`} aria-hidden="true" />
              <span>กติกา v3.2</span>
            </button>
          </div>
        </div>
      </main>

      {/* Fanmade Footer */}
      <footer
        className={`safe-bottom relative z-10 mx-auto flex w-full max-w-3xl flex-col items-center justify-between gap-1 border-t-2 px-4 pt-3 text-center text-[11px] font-semibold sm:flex-row ${
          isLobbyDark
            ? 'border-slate-700/70 text-slate-400'
            : 'border-black/15 text-neutral-700'
        }`}
      >
        <span>Fanmade by Save • โปรเจกต์แฟนเมดเพื่อความบันเทิง</span>
        <span className="tabular-nums">เวอร์ชัน {packageJson.version} • คลังการ์ด 2,014 ใบ</span>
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

      {/* Lobby Settings Modal (Dual Independent Themes + Audio Controls) */}
      <LobbySettingsModal
        open={isSettingsOpen}
        lobbyTheme={lobbyTheme}
        playmatThemeId={playmatThemeId}
        onChangeLobbyTheme={setLobbyTheme}
        onChangePlaymatTheme={setPlaymatThemeId}
        onClose={() => setIsSettingsOpen(false)}
      />
    </div>
  );
}
