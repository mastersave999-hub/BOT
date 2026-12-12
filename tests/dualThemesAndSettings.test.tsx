import React from 'react';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import catalogRaw from '../cards_clean.json';
import starterDeckData from '../src/engine/starterDeck.json';
import type { SavedDeck } from '../src/engine/authTypes';
import type { Card, CardInstance, GameState, PlayerState } from '../src/engine/types';
import Home from '../src/app/page';
import { DeckMenuView } from '../src/components/deck/DeckMenuView';
import { LobbySettingsModal } from '../src/components/lobby/LobbySettingsModal';
import { MobileLandscapePlaymat } from '../src/components/game/MobileLandscapePlaymat';
import { Playmat } from '../src/components/game/Playmat';
import { ReactionWindowBanner } from '../src/components/game/ReactionWindowBanner';
import {
  DEFAULT_PLAYMAT_THEME,
  DEFAULT_PLAYMAT_THEME_ID,
  PLAYMAT_THEMES,
  isValidPlaymatThemeId,
} from '../src/components/game/playmatThemes';
import {
  DEFAULT_LOBBY_THEME,
  LOBBY_THEME_STORAGE_KEY,
  isValidLobbyTheme,
  readLobbyTheme,
  writeLobbyTheme,
} from '../src/hooks/useLobbyTheme';
import {
  PLAYMAT_THEME_STORAGE_KEY,
  readPlaymatThemeId,
  writePlaymatThemeId,
} from '../src/hooks/usePlaymatTheme';

vi.mock('@clerk/nextjs', () => ({
  useClerk: () => ({ signOut: vi.fn(), openUserProfile: vi.fn() }),
  useUser: () => ({ isLoaded: true, isSignedIn: false }),
}));

const CATALOG = catalogRaw as Card[];
const starterMain = starterDeckData.mainDeck as Card[];
const starterLife = starterDeckData.lifeDeck as Card[];

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

function findCard(printId: string): Card {
  const found = CATALOG.find((c) => c.printId === printId);
  if (!found) throw new Error(`Missing card ${printId}`);
  return found;
}

function makeInstance(
  printId: string,
  instanceId: string,
  ownerId: string,
  overrides: Partial<CardInstance> = {}
): CardInstance {
  return {
    instanceId,
    card: findCard(printId),
    ownerId,
    originalOwnerId: ownerId,
    controllerId: ownerId,
    isRested: false,
    isFaceUp: true,
    attachedInstances: [],
    layerModifiers: [],
    ...overrides,
  };
}

function makePlayer(id: string, name: string, seat: number, critical = false): PlayerState {
  return {
    id,
    name,
    seat,
    deck: [makeInstance('BT01-038', `${id}-d1`, id, { isFaceUp: false })],
    hand: [makeInstance('BT11-024', `${id}-pen`, id)],
    lifeDeck: Array.from({ length: 5 }, (_, i) =>
      makeInstance('SD01-023', `${id}-l${i}`, id, { isFaceUp: critical })
    ),
    avatarZone: [makeInstance('BT10-008', `${id}-av1`, id)],
    constructZone: [],
    magicZone: [],
    hell: [],
    darkDimension: [],
    isCritical: critical,
    reactMagicBudget: { ownTurnRemaining: 1, opponentTurnRemaining: 1 },
    usedMagicTypesThisTurn: new Set(),
  };
}

function makeDuelState(withReaction = false): GameState {
  const me = makePlayer('p1', 'SweetieFox', 0, withReaction);
  const opp = makePlayer('p2', 'AI คู่แข่ง', 1, false);
  return {
    id: 'dual-theme-test',
    mode: 'DUEL',
    ruleMode: 'AUTO_STRICT',
    playerOrder: ['p1', 'p2'],
    currentTurnPlayerIndex: withReaction ? 1 : 0,
    currentPhase: withReaction ? 'BATTLE' : 'MAIN',
    turnNumber: 4,
    roundNumber: 2,
    players: { p1: me, p2: opp },
    landMagicZone: null,
    eventLog: [],
    ...(withReaction
      ? {
          battleContext: {
            attackerInstanceId: opp.avatarZone[0].instanceId,
            targetType: 'LIFE',
            targetPlayerId: 'p1',
            step: 3,
            snapshotPower: 3,
            unityHelpers: [],
            isDirectEggKick: false,
          },
          reactionWindow: {
            id: 'rw-paper-check',
            trigger: {
              type: 'LIFE_ATTACK',
              actorId: 'p2',
              sourceInstanceId: opp.avatarZone[0].instanceId,
              sourceCardName: opp.avatarZone[0].card.name,
              targetCardName: 'LIFE Card Zone',
            },
            turnOwnerId: 'p2',
            priorityPlayerId: 'p1',
            passedPlayerIds: [],
            priorityOrder: ['p1', 'p2'],
            chain: [],
            revision: 1,
          },
        }
      : {}),
  };
}

describe('Dual Independent Theme Persistence (Lobby vs Playmat)', () => {
  it('defaults Lobby to notebookLight and Playmat to darkMarker when storage is empty or null', () => {
    const storage = createMemoryStorage();
    expect(LOBBY_THEME_STORAGE_KEY).toBe('bot_lobby_theme');
    expect(PLAYMAT_THEME_STORAGE_KEY).toBe('bot_playmat_theme');
    expect(DEFAULT_LOBBY_THEME).toBe('notebookLight');
    expect(DEFAULT_PLAYMAT_THEME_ID).toBe('darkMarker');

    expect(readLobbyTheme(storage)).toBe('notebookLight');
    expect(readLobbyTheme(null)).toBe('notebookLight');
    expect(readPlaymatThemeId(storage)).toBe('darkMarker');
    expect(readPlaymatThemeId(null)).toBe('darkMarker');
  });

  it('persists bot_lobby_theme and bot_playmat_theme completely independently', () => {
    const storage = createMemoryStorage();

    // Switch Lobby to Dark -> Playmat remains Dark Marker
    writeLobbyTheme('notebookDark', storage);
    expect(storage.getItem(LOBBY_THEME_STORAGE_KEY)).toBe('notebookDark');
    expect(readLobbyTheme(storage)).toBe('notebookDark');
    expect(readPlaymatThemeId(storage)).toBe('darkMarker');

    // Switch Playmat to Notebook Paper -> Lobby stays Dark
    writePlaymatThemeId('notebookPaper', storage);
    expect(storage.getItem(PLAYMAT_THEME_STORAGE_KEY)).toBe('notebookPaper');
    expect(readPlaymatThemeId(storage)).toBe('notebookPaper');
    expect(readLobbyTheme(storage)).toBe('notebookDark');

    // Switch Lobby back to Light -> Playmat stays Notebook Paper
    writeLobbyTheme('notebookLight', storage);
    expect(readLobbyTheme(storage)).toBe('notebookLight');
    expect(readPlaymatThemeId(storage)).toBe('notebookPaper');
  });

  it('rejects invalid stored values and safely falls back to defaults', () => {
    const storage = createMemoryStorage();
    storage.setItem(LOBBY_THEME_STORAGE_KEY, 'neon-garbage');
    storage.setItem(PLAYMAT_THEME_STORAGE_KEY, 'unknown-board');

    expect(isValidLobbyTheme('notebookLight')).toBe(true);
    expect(isValidLobbyTheme('notebookDark')).toBe(true);
    expect(isValidLobbyTheme('darkMarker')).toBe(false);

    expect(isValidPlaymatThemeId('darkMarker')).toBe(true);
    expect(isValidPlaymatThemeId('notebookPaper')).toBe(true);
    expect(isValidPlaymatThemeId('notebookLight')).toBe(false);

    expect(readLobbyTheme(storage)).toBe('notebookLight');
    expect(readPlaymatThemeId(storage)).toBe('darkMarker');
  });
});

describe('Playmat Theme Tokens (darkMarker vs notebookPaper)', () => {
  it('defines complete light-paper tokens for notebookPaper while keeping darkMarker intact', () => {
    const dark = PLAYMAT_THEMES.darkMarker;
    const paper = PLAYMAT_THEMES.notebookPaper;

    expect(DEFAULT_PLAYMAT_THEME).toBe(dark);
    expect(dark.isLight).toBe(false);
    expect(paper.isLight).toBe(true);

    expect(paper.rootShellClass).toContain('bot-playmat-paper');
    expect(paper.feltSurfaceClass).toContain('bot-playmat-paper');
    expect(paper.portraitBoardShellClass).toContain('paper-board-shell');
    expect(paper.headerBarClass).toContain('text-slate-900');

    const zoneKeys = [
      'avatar',
      'magic',
      'construct',
      'land',
      'hell',
      'deck',
      'life',
      'darkDimension',
    ] as const;

    for (const key of zoneKeys) {
      expect(paper.zones[key].playerSurface.length).toBeGreaterThan(0);
      expect(paper.zones[key].opponentSurface.length).toBeGreaterThan(0);
      expect(paper.zones[key].labelClass.length).toBeGreaterThan(0);
      expect(paper.zones[key].emptyTextClass.length).toBeGreaterThan(0);
      expect(paper.zones[key].countBadgeClass.length).toBeGreaterThan(0);
    }
  });
});

describe('Lobby Header Overlap Fix, Settings Modal, and Dark Theme', () => {
  it('renders Lobby header with mobile brand hidden below sm and settings button present', () => {
    const html = renderToStaticMarkup(<Home />);

    expect(html).toContain('data-testid="lobby-top-header"');
    expect(html).toContain('data-testid="lobby-header-brand"');
    expect(html).toMatch(/data-testid="lobby-header-brand"[^>]*class="[^"]*hidden[^"]*sm:flex/);
    expect(html).toContain('data-testid="lobby-settings-btn"');
    expect(html).toContain('aria-label="ตั้งค่า"');
    expect(html).toContain('data-lobby-theme="notebookLight"');
  });

  it('renders LobbySettingsModal with both independent theme selectors and BGM/SFX controls', () => {
    const noop = () => {};

    expect(
      renderToStaticMarkup(
        <LobbySettingsModal
          open={false}
          lobbyTheme="notebookLight"
          playmatThemeId="darkMarker"
          onChangeLobbyTheme={noop}
          onChangePlaymatTheme={noop}
          onClose={noop}
        />
      )
    ).toBe('');

    const lightHtml = renderToStaticMarkup(
      <LobbySettingsModal
        open
        lobbyTheme="notebookLight"
        playmatThemeId="darkMarker"
        onChangeLobbyTheme={noop}
        onChangePlaymatTheme={noop}
        onClose={noop}
      />
    );
    expect(lightHtml).toContain('data-testid="lobby-settings-modal"');
    expect(lightHtml).toContain('data-lobby-theme="notebookLight"');
    expect(lightHtml).toContain('ธีมหน้า Lobby / เมนู');
    expect(lightHtml).toContain('ธีมกระดานเล่น (Playmat)');
    expect(lightHtml).toContain('เสียงและเพลงประกอบ');
    expect(lightHtml).toContain('data-testid="lobby-theme-option-notebookLight"');
    expect(lightHtml).toContain('data-testid="lobby-theme-option-notebookDark"');
    expect(lightHtml).toContain('data-testid="playmat-theme-option-darkMarker"');
    expect(lightHtml).toContain('data-testid="playmat-theme-option-notebookPaper"');
    expect(lightHtml).toContain('aria-label="ระดับเสียงเพลงล็อบบี้ (BGM)"');
    expect(lightHtml).toContain('aria-label="ระดับเสียงเอฟเฟกต์ (SFX)"');

    const darkHtml = renderToStaticMarkup(
      <LobbySettingsModal
        open
        lobbyTheme="notebookDark"
        playmatThemeId="notebookPaper"
        onChangeLobbyTheme={noop}
        onChangePlaymatTheme={noop}
        onClose={noop}
      />
    );
    expect(darkHtml).toContain('data-lobby-theme="notebookDark"');
    expect(darkHtml).toContain('bot-comic-card-dark');
  });

  it('renders DeckMenuView cleanly under notebookDark theme', () => {
    const savedDecks: SavedDeck[] = [
      {
        id: 'deck-dark-1',
        name: 'โหนกระแส Control',
        createdAt: 1000,
        mainDeck: starterMain,
        lifeDeck: starterLife,
      },
    ];

    const html = renderToStaticMarkup(
      <DeckMenuView
        decks={savedDecks}
        activeDeckId="deck-dark-1"
        activeDeckName="โหนกระแส Control"
        starterMainDeck={starterMain}
        starterLifeDeck={starterLife}
        isSignedIn
        lobbyTheme="notebookDark"
        onBack={() => {}}
        onEquipDeck={() => {}}
        onEquipStarterDeck={() => {}}
        onCreateDeck={() => {}}
        onEditDeck={() => {}}
        onDuplicateDeck={() => {}}
        onDeleteDeck={() => {}}
      />
    );

    expect(html).toContain('data-testid="deck-menu-view"');
    expect(html).toContain('data-lobby-theme="notebookDark"');
    expect(html).toContain('bot-notebook-paper-dark');
    expect(html).toContain('bot-comic-card-dark');
    expect(html).toContain('โหนกระแส Control');
  });
});

describe('Playmat Portrait/Desktop, Mobile Landscape, and ReactionWindowBanner under notebookPaper', () => {
  it('renders Portrait/Desktop Playmat wired to usePlaymatTheme with zero theme toggle buttons on Playmat HUD', () => {
    const state = makeDuelState(false);
    const html = renderToStaticMarkup(
      <Playmat initialState={state} currentUserId="p1" isHost />
    );

    expect(html).toContain('data-testid="portrait-desktop-playmat"');
    expect(html).toContain('data-playmat-theme="darkMarker"');
    expect(html).not.toContain('playmat-theme-option-');
    expect(html).not.toContain('lobby-settings-btn');

    const playmatSrc = readFileSync(
      new URL('../src/components/game/Playmat.tsx', import.meta.url),
      'utf8'
    );
    expect(playmatSrc).toContain('const { theme: playmatTheme } = usePlaymatTheme();');
    expect(playmatSrc).toContain('theme={playmatTheme}');
  });

  it('renders MobileLandscapePlaymat under PLAYMAT_THEMES.notebookPaper with crisp light surfaces and no theme button', () => {
    const state = makeDuelState(true);
    const noop = () => {};
    const html = renderToStaticMarkup(
      <MobileLandscapePlaymat
        gameState={state}
        meId="p1"
        opponentId="p2"
        opponentIds={['p2']}
        focusedOpponentId="p2"
        activePlayerId="p2"
        isMyTurn={false}
        isOnline={false}
        isHost
        isEliminated={false}
        isAttackLockedInFirstRound={false}
        winnerName={null}
        opponentLeft={false}
        connectionStatus={{ state: 'CONNECTED' }}
        disconnectedPlayerNames={[]}
        boardImpact={null}
        summonPopIds={{}}
        powerDeltas={{}}
        getAvatarLungeClass={() => ''}
        selectedHandCardId={null}
        onSelectHandCardId={noop}
        selectedAttackerId={null}
        pendingAttackId={null}
        attackCommittedId={null}
        isAttackDeclared={false}
        activeDeclaredAttackerId={null}
        pendingHelperInstanceId={null}
        pendingAbility={null}
        pendingSummonSlot={null}
        summonSlotCount={4}
        pendingSummonLegalSlots={[]}
        isMulliganPending={false}
        mulliganSelection={[]}
        pendingEndPhaseDiscards={null}
        isSubmittingEndPhaseDiscard={false}
        pendingBt12065Choice={null}
        pendingBt10063Choice={null}
        manualResolution={null}
        activeRuleMode="AUTO_STRICT"
        combatKeywordHelpers={[]}
        isHoldPriority={false}
        soundMuted={false}
        showEventLog={false}
        emoteMenuOpen={false}
        customEmoteText=""
        ownDeckZoneRef={{ current: null }}
        handFanRef={{ current: null }}
        canAttackOpponentLife={() => false}
        canTargetOpponentConstruct={() => false}
        onSetFocusedOpponentId={noop}
        onInspectCard={noop}
        onAvatarClick={noop}
        onConstructClick={noop}
        onTargetEnemyConstruct={noop}
        onAttackLifeZone={noop}
        onPlaceSummonInSlot={noop}
        onCancelPendingSummonSlot={noop}
        onCancelPendingAbility={noop}
        onConfirmDeclareAttack={noop}
        onCancelAttackerSelection={noop}
        onPayCombatHelper={noop}
        onInitiatePlayCard={noop}
        onDispatchConfirmedHandAction={noop}
        onStartActivateEngineAbility={noop}
        onDrawAction={noop}
        onNextPhase={noop}
        onToggleMulliganCard={noop}
        onConfirmMulligan={noop}
        onClearEndPhaseDiscards={noop}
        onConfirmEndPhaseDiscards={noop}
        onReactionCard={noop}
        onReactionPass={noop}
        onUseReactionCombatKeyword={noop}
        onResolveExitChoice={noop}
        onResolveDestructionReplacementChoice={noop}
        onResolveBt12065Choice={noop}
        onCancelBt12065Choice={noop}
        onSelectBt10063Cost={noop}
        onResolveBt10063Choice={noop}
        onCancelBt10063Choice={noop}
        onRespondManualOverride={noop}
        onOpenManualControls={noop}
        onOpenManualResolverShortcut={noop}
        onToggleHoldPriority={noop}
        onToggleSoundMute={noop}
        onToggleEventLog={noop}
        onCloseEventLog={noop}
        onOpenRulebook={noop}
        onOpenKeywords={noop}
        onOpenPause={noop}
        onOpenLeaveOnline={noop}
        onLeaveMatch={noop}
        onOpenHellModal={noop}
        onOpenVoidModal={noop}
        onOpenMagicModal={noop}
        onOpenConstructModal={noop}
        onToggleEmoteMenu={noop}
        onCustomEmoteTextChange={noop}
        onSendFriendEmote={noop}
        onNotify={noop}
        theme={PLAYMAT_THEMES.notebookPaper}
      />
    );

    expect(html).toContain('data-testid="mobile-landscape-playmat"');
    expect(html).toContain('data-playmat-theme="notebookPaper"');
    expect(html).toContain('bot-playmat-paper');
    expect(html).toContain('paper-zone-avatar');
    expect(html).toContain('paper-zone-magic');
    expect(html).toContain('สาหัส!');
    expect(html).toContain('สั่งใช้ เพนกวิ้น ฮัท');
    expect(html).not.toContain('playmat-theme-option-');
  });

  it('renders ReactionWindowBanner with crisp dark-ink contrast under notebookPaper', () => {
    const state = makeDuelState(true);
    const penguin = state.players.p1.hand[0];
    const noop = () => {};

    const paperHtml = renderToStaticMarkup(
      <ReactionWindowBanner
        gameState={state}
        meId="p1"
        eligibleReactCards={[penguin]}
        reactiveAbilities={[]}
        hasBodyguardOrShield={false}
        theme={PLAYMAT_THEMES.notebookPaper}
        onPlayReactCard={noop}
        onActivateAbility={noop}
        onPass={noop}
      />
    );

    expect(paperHtml).toContain('data-testid="reaction-window-banner"');
    expect(paperHtml).toContain('data-playmat-theme="notebookPaper"');
    expect(paperHtml).toContain('text-slate-900');
    expect(paperHtml).toContain('เพนกวิ้น ฮัท');

    const darkHtml = renderToStaticMarkup(
      <ReactionWindowBanner
        gameState={state}
        meId="p1"
        eligibleReactCards={[penguin]}
        reactiveAbilities={[]}
        hasBodyguardOrShield={false}
        theme={PLAYMAT_THEMES.darkMarker}
        onPlayReactCard={noop}
        onActivateAbility={noop}
        onPass={noop}
      />
    );

    expect(darkHtml).toContain('data-playmat-theme="darkMarker"');
  });
});
