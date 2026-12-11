import React from 'react';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import catalogRaw from '../cards_clean.json';
import type { Card, CardInstance, GameState, PlayerState } from '../src/engine/types';
import { MOBILE_LANDSCAPE_MEDIA_QUERY } from '../src/hooks/useIsMobileLandscape';
import { DEFAULT_PLAYMAT_THEME, PLAYMAT_THEMES } from '../src/components/game/playmatThemes';
import { MobileLandscapePlaymat } from '../src/components/game/MobileLandscapePlaymat';

const CATALOG = catalogRaw as Card[];

function findCard(printId: string): Card {
  const found = CATALOG.find(c => c.printId === printId);
  if (!found) throw new Error(`Missing card ${printId}`);
  return found;
}

function makeInstance(printId: string, instanceId: string, ownerId: string, overrides: Partial<CardInstance> = {}): CardInstance {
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

describe('Mobile Landscape Playmat — hook, theme tokens, rendering & Portrait/Desktop isolation', () => {
  it('uses the exact mobile landscape media query (orientation: landscape) and (max-height: 540px)', () => {
    expect(MOBILE_LANDSCAPE_MEDIA_QUERY).toBe('(orientation: landscape) and (max-height: 540px)');
  });

  it('exports complete Dark Marker theme tokens without white paper backgrounds', () => {
    expect(DEFAULT_PLAYMAT_THEME).toBe(PLAYMAT_THEMES.darkMarker);
    expect(DEFAULT_PLAYMAT_THEME.id).toBe('darkMarker');
    expect(DEFAULT_PLAYMAT_THEME.rootShellClass).toContain('#0E1116');
    expect(DEFAULT_PLAYMAT_THEME.rootShellClass).not.toContain('bg-white');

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
      expect(DEFAULT_PLAYMAT_THEME.zones[key].playerSurface.length).toBeGreaterThan(0);
      expect(DEFAULT_PLAYMAT_THEME.zones[key].opponentSurface.length).toBeGreaterThan(0);
      expect(DEFAULT_PLAYMAT_THEME.zones[key].labelClass.length).toBeGreaterThan(0);
    }
  });

  it('isolates MobileLandscapePlaymat behind isMobileLandscape in Playmat.tsx and adapts CardDetailModal only in landscape', () => {
    const playmatSrc = readFileSync(new URL('../src/components/game/Playmat.tsx', import.meta.url), 'utf8');
    expect(playmatSrc).toContain('const isMobileLandscape = useIsMobileLandscape();');
    expect(playmatSrc).toContain('{isMobileLandscape ? (');
    expect(playmatSrc).toContain('<MobileLandscapePlaymat');
    expect(playmatSrc).toContain('{/* Top Header Bar */}');

    const modalSrc = readFileSync(new URL('../src/components/game/CardDetailModal.tsx', import.meta.url), 'utf8');
    expect(modalSrc).toContain('const isMobileLandscape = useIsMobileLandscape();');
    expect(modalSrc).toContain('max-h-[90dvh]');
    expect(modalSrc).toContain('flex flex-row');
    expect(modalSrc).toContain('flex flex-col md:flex-row max-h-[92dvh]');
  });

  it('renders authentic 2-row-per-side landscape board, Critical badges, Hand toggle, and BT11-024 thumb CTA cleanly', () => {
    const me = makePlayer('p1', 'SweetieFox', 0, true);
    const opp = makePlayer('p2', 'หมู หมูสี', 1, false);
    const state: GameState = {
      id: 'landscape-render-test',
      mode: 'DUEL',
      ruleMode: 'AUTO_STRICT',
      playerOrder: ['p1', 'p2'],
      currentTurnPlayerIndex: 1,
      currentPhase: 'BATTLE',
      turnNumber: 5,
      roundNumber: 3,
      players: { p1: me, p2: opp },
      landMagicZone: null,
      eventLog: [],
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
        id: 'rw-life-attack',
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
    };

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
      />
    );

    expect(html).toContain('data-testid="mobile-landscape-playmat"');
    expect(html).toContain('data-testid="player-critical-badge"');
    expect(html).toContain('สาหัส!');
    expect(html).toContain('data-testid="landscape-hand-toggle"');
    expect(html).toContain('กางมือ');
    expect(html).toContain('สั่งใช้ เพนกวิ้น ฮัท');
    expect(html).toContain('data-testid="reaction-pass-button"');
    expect(html).toContain('มิติมืด · คู่แข่ง');
    expect(html).toContain('มิติมืด · ของเรา');
    expect(html).toContain('CONSTRUCT');
    expect(html).toContain('LAND');
    expect(html).toContain('MAGIC');
    expect(html).toContain('HELL');
    expect(html).toContain('DECK');
  });

  it('collapses stacked Modification attachments into ONE pointer-events-none badge on board Avatars', () => {
    const modCards = [
      makeInstance('BT11-068', 'p1-mod-1', 'p1'),
      makeInstance('BT11-068', 'p1-mod-2', 'p1', { card: { ...findCard('BT11-068'), name: 'อาวุธหุ่น Alpha' } }),
      makeInstance('BT11-068', 'p1-mod-3', 'p1', { card: { ...findCard('BT11-068'), name: 'อาวุธหุ่น Beta' } }),
      makeInstance('BT11-068', 'p1-mod-4', 'p1', { card: { ...findCard('BT11-068'), name: 'อาวุธหุ่น Gamma' } }),
    ];
    const singleMod = makeInstance('BT11-068', 'p1-mod-single', 'p1');

    const me = makePlayer('p1', 'SweetieFox', 0, false);
    me.avatarZone = [
      makeInstance('BT10-008', 'p1-multi-mod-av', 'p1', { attachedInstances: modCards }),
      makeInstance('BT12-042', 'p1-single-mod-av', 'p1', { attachedInstances: [singleMod] }),
    ];
    const opp = makePlayer('p2', 'หมู หมูสี', 1, false);
    const state: GameState = {
      id: 'landscape-multi-mod-test',
      mode: 'DUEL',
      ruleMode: 'AUTO_STRICT',
      playerOrder: ['p1', 'p2'],
      currentTurnPlayerIndex: 0,
      currentPhase: 'MAIN',
      turnNumber: 3,
      roundNumber: 2,
      players: { p1: me, p2: opp },
      landMagicZone: null,
      eventLog: [],
    };

    const noop = () => {};
    const html = renderToStaticMarkup(
      <MobileLandscapePlaymat
        gameState={state}
        meId="p1"
        opponentId="p2"
        opponentIds={['p2']}
        focusedOpponentId="p2"
        activePlayerId="p1"
        isMyTurn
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
      />
    );

    const badgeMatches = html.match(/data-testid="avatar-equipped-badge"/g) ?? [];
    expect(badgeMatches).toHaveLength(2);
    expect(html).toContain('MOD×4');
    expect(html).toContain('หนึ่งเดียวเพื่อทุกอย่าง');
    expect(html).not.toContain('อาวุธหุ่น Alpha</span>');
    expect(html).toContain('pointer-events-none');
  });
});
