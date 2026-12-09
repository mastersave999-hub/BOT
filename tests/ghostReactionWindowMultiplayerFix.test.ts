import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import cardsCatalog from '../cards_clean.json';
import { ReactionWindowBanner } from '../src/components/game/ReactionWindowBanner';
import { confirmAttackTarget, declareAttack, resolveDeclaredBattle } from '../src/engine/combatKeywords';
import {
  decodeNetMessage,
  encodeNetMessage,
  isGameStateValidForSync,
  isLegalGameStateSync,
  isReactionCommandCurrent,
  redactLifeCardsForViewer,
  restoreHiddenZonesFromCanonical
} from '../src/engine/multiplayer';
import {
  advanceSmartAutoPass,
  isHoldPriorityEnabled,
  isReactionWindowStructurallyValid,
  openReactionWindow,
  passReactionPriority,
  reevaluateReactionWindowOnHost
} from '../src/engine/reactionEngine';
import type { Card, CardInstance, GameState, PlayerState } from '../src/engine/types';

function lookupCard(printId: string): Card {
  const found = (cardsCatalog as Card[]).find(c => c.printId === printId);
  if (!found) {
    throw new Error(`Card ${printId} not found in cards_clean.json`);
  }
  return found;
}

function makeInstance(card: Card, instanceId: string, ownerId: string): CardInstance {
  return {
    instanceId,
    card,
    ownerId,
    originalOwnerId: ownerId,
    controllerId: ownerId,
    isFaceUp: true,
    isRested: false,
    attachedInstances: [],
    layerModifiers: []
  };
}

function makeDummyCard(id: string, type: Card['type'] = 'Avatar', overrides: Partial<Card> = {}): Card {
  return {
    printId: id,
    name: id,
    type,
    subtype: null,
    cost: 0,
    gem: 1,
    power: 4,
    color: 'แดง',
    rarity: 'C',
    mainEffect: '',
    isOnlyOne: false,
    isBias: false,
    isCollab: false,
    imageUrl: '',
    ...overrides
  };
}

function makePlayer(id: string, seat: number, overrides: Partial<PlayerState> = {}): PlayerState {
  const defaultLife = makeInstance(makeDummyCard(`${id}-life`, 'Life', { power: 0, gem: 0 }), `${id}-life-1`, id);
  defaultLife.isFaceUp = false;
  return {
    id,
    name: seat === 0 ? 'Host' : 'Guest',
    seat,
    deck: [makeInstance(makeDummyCard(`${id}-deck-1`), `${id}-deck-1`, id)],
    hand: [],
    lifeDeck: [defaultLife],
    avatarZone: [],
    constructZone: [],
    magicZone: [],
    hell: [],
    darkDimension: [],
    isCritical: false,
    reactMagicBudget: { ownTurnRemaining: 1, opponentTurnRemaining: 1 },
    usedMagicTypesThisTurn: new Set(),
    ...overrides
  };
}

function makeOnlineMatchState(overrides: Partial<GameState> = {}): GameState {
  return {
    id: 'ghost-rw-match-t11',
    mode: 'DUEL',
    ruleMode: 'AUTO_STRICT',
    playerOrder: ['player-1', 'player-2'],
    currentTurnPlayerIndex: 1, // Guest ('player-2') turn
    currentPhase: 'MAIN',
    turnNumber: 11,
    roundNumber: 6,
    players: {
      'player-1': makePlayer('player-1', 0),
      'player-2': makePlayer('player-2', 1)
    },
    landMagicZone: null,
    eventLog: [],
    ...overrides
  };
}

const BANK_KNIGHT_CARD = lookupCard('BT07-021'); // อัศวินแบงค์
const LAWYER_KICK_CARD = lookupCard('BT07-025'); // ทนายเตะปาก
const ACCIDENT_REACT_CARD = lookupCard('SD01-017'); // อุบัติเหตุ!!! (React on AVATAR_SUMMONED)
const PREVENT_DESTROY_REACT = lookupCard('BT01-040'); // หมอมาแล้วววว (certified React on AVATAR_WOULD_BE_DESTROYED)

/** Simulates Guest -> Wire -> Host validation + canonical restore + Host re-evaluation -> Wire -> Guest. */
function simulateGuestSyncToHost(
  hostCanonical: GameState,
  guestOutgoing: GameState
): {
  accepted: boolean;
  hostState: GameState;
  guestReceivedState: GameState;
  closed: boolean;
  changed: boolean;
  pendingAction?: NonNullable<GameState['reactionWindow']>['pendingAction'];
} {
  const decodedFromGuest = decodeNetMessage(
    encodeNetMessage({ type: 'SYNC', state: guestOutgoing, winner: null })
  );
  if (!decodedFromGuest || decodedFromGuest.type !== 'SYNC') {
    throw new Error('Failed to decode Guest SYNC');
  }
  const incoming = decodedFromGuest.state;
  const valid =
    isGameStateValidForSync(incoming) &&
    isLegalGameStateSync(hostCanonical, incoming, 'player-2');
  if (!valid) {
    return {
      accepted: false,
      hostState: hostCanonical,
      guestReceivedState: redactLifeCardsForViewer(hostCanonical, 'player-2'),
      closed: false,
      changed: false
    };
  }
  const authoritativeView = restoreHiddenZonesFromCanonical(incoming, hostCanonical, 'player-2');
  if (authoritativeView.reactionWindow) {
    if (!isReactionWindowStructurallyValid(authoritativeView)) {
      return {
        accepted: false,
        hostState: hostCanonical,
        guestReceivedState: redactLifeCardsForViewer(hostCanonical, 'player-2'),
        closed: false,
        changed: false
      };
    }
    const reevaluated = reevaluateReactionWindowOnHost(authoritativeView);
    const decodedBackToGuest = decodeNetMessage(
      encodeNetMessage({
        type: 'SYNC',
        state: redactLifeCardsForViewer(reevaluated.state, 'player-2'),
        winner: null
      })
    );
    if (!decodedBackToGuest || decodedBackToGuest.type !== 'SYNC') {
      throw new Error('Failed to decode Host SYNC');
    }
    return {
      accepted: true,
      hostState: reevaluated.state,
      guestReceivedState: decodedBackToGuest.state,
      closed: reevaluated.closed,
      changed: reevaluated.changed,
      pendingAction: reevaluated.pendingAction
    };
  }
  return {
    accepted: true,
    hostState: authoritativeView,
    guestReceivedState: redactLifeCardsForViewer(authoritativeView, 'player-2'),
    closed: false,
    changed: false
  };
}

describe('Ghost Reaction Window Multiplayer Fix with Smart Auto-Pass', () => {
  it('auto-resolves summoning "อัศวินแบงค์" completely with reactionWindow === undefined on both Host & Guest when Smart Auto-Pass is ON for both', () => {
    const bankKnight = makeInstance(BANK_KNIGHT_CARD, 'p2-bank-knight', 'player-2');
    const hostFiller = makeInstance(makeDummyCard('p1-filler'), 'p1-filler-1', 'player-1');
    const hostCanonical = makeOnlineMatchState({
      players: {
        'player-1': makePlayer('player-1', 0, { hand: [hostFiller] }),
        'player-2': makePlayer('player-2', 1, { hand: [bankKnight] })
      }
    });

    // Guest receives redacted view (Host hand is HIDDEN_PRIVATE_CARD) and summons อัศวินแบงค์.
    const guestView = redactLifeCardsForViewer(hostCanonical, 'player-2');
    expect(guestView.players['player-1'].hand[0].card.printId).toBe('hidden-private-card');

    const guestSummonedBoard: GameState = {
      ...guestView,
      players: {
        ...guestView.players,
        'player-2': {
          ...guestView.players['player-2'],
          hand: [],
          avatarZone: [bankKnight],
          summonedAvatarNamesThisTurn: [BANK_KNIGHT_CARD.name]
        }
      }
    };
    const guestHandoff = openReactionWindow(
      guestSummonedBoard,
      {
        type: 'AVATAR_SUMMONED',
        actorId: 'player-2',
        targetInstanceId: bankKnight.instanceId,
        targetCardName: BANK_KNIGHT_CARD.name,
        sourceCardName: BANK_KNIGHT_CARD.name
      },
      undefined,
      { forceOpen: true }
    );
    expect(guestHandoff.reactionWindow).toBeDefined();
    expect(guestHandoff.reactionWindow?.passedPlayerIds).toEqual([]);

    // Host validates, re-evaluates canonically, closes window atomically, and broadcasts back.
    const sync = simulateGuestSyncToHost(hostCanonical, guestHandoff);
    expect(sync.accepted).toBe(true);
    expect(sync.closed).toBe(true);
    expect(sync.hostState.reactionWindow).toBeUndefined();
    expect(sync.guestReceivedState.reactionWindow).toBeUndefined();
    // อัศวินแบงค์ stays on the board (never snapped back to hand!) on BOTH Host and Guest.
    expect(sync.hostState.players['player-2'].avatarZone.map(c => c.instanceId)).toEqual(['p2-bank-knight']);
    expect(sync.guestReceivedState.players['player-2'].avatarZone.map(c => c.instanceId)).toEqual(['p2-bank-knight']);
    expect(sync.hostState.players['player-2'].hand).toHaveLength(0);
    expect(sync.guestReceivedState.players['player-2'].hand).toHaveLength(0);

    // Also verify Host's own turn: Smart Auto-Pass skips without opening any window (no misleading toast).
    const hostTurnState = makeOnlineMatchState({
      currentTurnPlayerIndex: 0,
      players: {
        'player-1': makePlayer('player-1', 0, {
          avatarZone: [makeInstance(BANK_KNIGHT_CARD, 'p1-bank-knight', 'player-1')]
        }),
        'player-2': makePlayer('player-2', 1, {
          hand: [makeInstance(makeDummyCard('p2-filler'), 'p2-filler-1', 'player-2')]
        })
      }
    });
    const hostAttempt = openReactionWindow(hostTurnState, {
      type: 'AVATAR_SUMMONED',
      actorId: 'player-1',
      targetInstanceId: 'p1-bank-knight',
      targetCardName: BANK_KNIGHT_CARD.name,
      sourceCardName: BANK_KNIGHT_CARD.name
    });
    expect(hostAttempt).toBe(hostTurnState);
    expect(hostAttempt.reactionWindow).toBeUndefined();
  });

  it('auto-resolves "ทนายเตะปาก กำลังจะออกจากสนาม" (leaving-field) completely on both Host & Guest when Smart Auto-Pass is ON for both', () => {
    const lawyer = makeInstance(LAWYER_KICK_CARD, 'p2-lawyer', 'player-2');
    const hostBoss = makeInstance(makeDummyCard('p1-boss', 'Avatar', { power: 9 }), 'p1-boss', 'player-1');
    const hostFiller = makeInstance(makeDummyCard('p1-filler'), 'p1-filler-1', 'player-1');
    const hostCanonical = makeOnlineMatchState({
      currentPhase: 'BATTLE',
      players: {
        'player-1': makePlayer('player-1', 0, { avatarZone: [hostBoss], hand: [hostFiller] }),
        'player-2': makePlayer('player-2', 1, { avatarZone: [lawyer] })
      }
    });

    // Guest declares attack with ทนายเตะปาก into Host's 9-POWER defender -> ทนายเตะปาก is about to leave field.
    const guestView = redactLifeCardsForViewer(hostCanonical, 'player-2');
    const declared = declareAttack(guestView, lawyer.instanceId)!;
    const confirmed = confirmAttackTarget(declared, {
      type: 'AVATAR',
      playerId: 'player-1',
      instanceId: hostBoss.instanceId
    });
    expect(confirmed.ok).toBe(true);
    if (!confirmed.ok) return;

    const guestLeavingWindow = openReactionWindow(
      confirmed.state,
      {
        type: 'AVATAR_WOULD_BE_DESTROYED',
        actorId: 'player-2',
        targetInstanceId: lawyer.instanceId,
        targetCardName: LAWYER_KICK_CARD.name,
        sourceCardName: LAWYER_KICK_CARD.name
      },
      {
        type: 'RESOLVE_COMBAT',
        actorId: 'player-2',
        sourceCard: lawyer,
        targetPlayerId: 'player-1',
        targetAvatarId: hostBoss.instanceId,
        checkedAvatarIds: [lawyer.instanceId]
      },
      { forceOpen: true }
    );
    expect(guestLeavingWindow.reactionWindow?.trigger.type).toBe('AVATAR_WOULD_BE_DESTROYED');

    // Host receives SYNC -> re-evaluates canonically -> closes window + returns RESOLVE_COMBAT pendingAction.
    const sync = simulateGuestSyncToHost(hostCanonical, guestLeavingWindow);
    expect(sync.accepted).toBe(true);
    expect(sync.closed).toBe(true);
    expect(sync.hostState.reactionWindow).toBeUndefined();
    expect(sync.pendingAction?.type).toBe('RESOLVE_COMBAT');

    // Host resolves deferred combat atomically and broadcasts final board to Guest.
    const resolved = resolveDeclaredBattle(sync.hostState);
    expect(resolved.ok).toBe(true);
    expect(resolved.state.reactionWindow).toBeUndefined();
    expect(resolved.state.players['player-2'].avatarZone).toHaveLength(0);
    expect(resolved.state.players['player-2'].hell.map(c => c.instanceId)).toContain('p2-lawyer');

    const echoedGuest = redactLifeCardsForViewer(resolved.state, 'player-2');
    expect(echoedGuest.reactionWindow).toBeUndefined();
    expect(echoedGuest.players['player-2'].avatarZone).toHaveLength(0);
    expect(echoedGuest.players['player-2'].hell.map(c => c.instanceId)).toContain('p2-lawyer');

    // Also verify effect-destroy leaving-field (RESOLVE_EFFECT_DESTROY) resolves inside reevaluateReactionWindowOnHost itself.
    const hostEffectCanonical = makeOnlineMatchState({
      currentPhase: 'MAIN',
      players: {
        'player-1': makePlayer('player-1', 0, { hand: [hostFiller] }),
        'player-2': makePlayer('player-2', 1, { avatarZone: [lawyer] })
      }
    });
    const guestEffectView = redactLifeCardsForViewer(hostEffectCanonical, 'player-2');
    const effectLeaveWindow = openReactionWindow(
      guestEffectView,
      {
        type: 'AVATAR_WOULD_BE_DESTROYED',
        actorId: 'player-2',
        targetInstanceId: lawyer.instanceId,
        targetCardName: LAWYER_KICK_CARD.name
      },
      {
        type: 'RESOLVE_EFFECT_DESTROY',
        actorId: 'player-2',
        targetAvatarId: lawyer.instanceId
      },
      { forceOpen: true }
    );
    const effectSync = simulateGuestSyncToHost(hostEffectCanonical, effectLeaveWindow);
    expect(effectSync.accepted).toBe(true);
    expect(effectSync.closed).toBe(true);
    expect(effectSync.hostState.reactionWindow).toBeUndefined();
    expect(effectSync.guestReceivedState.reactionWindow).toBeUndefined();
    expect(effectSync.hostState.players['player-2'].hell.map(c => c.instanceId)).toContain('p2-lawyer');
    expect(effectSync.guestReceivedState.players['player-2'].hell.map(c => c.instanceId)).toContain('p2-lawyer');
  });

  it('keeps Reaction Window open ONLY for the player with a playable React / Hold Priority and resolves cleanly on Pass for both Host and Guest', () => {
    // Scenario A: Host has a playable React ("อุบัติเหตุ!!!") while Guest has Smart Auto-Pass ON.
    const bankKnight = makeInstance(BANK_KNIGHT_CARD, 'p2-bank-a', 'player-2');
    const hostReact = makeInstance(ACCIDENT_REACT_CARD, 'p1-accident', 'player-1');
    const hostCanonicalA = makeOnlineMatchState({
      players: {
        'player-1': makePlayer('player-1', 0, { hand: [hostReact] }),
        'player-2': makePlayer('player-2', 1, { hand: [bankKnight] })
      }
    });
    const guestViewA = redactLifeCardsForViewer(hostCanonicalA, 'player-2');
    const guestSummonedA: GameState = {
      ...guestViewA,
      players: {
        ...guestViewA.players,
        'player-2': {
          ...guestViewA.players['player-2'],
          hand: [],
          avatarZone: [bankKnight],
          summonedAvatarNamesThisTurn: [BANK_KNIGHT_CARD.name]
        }
      }
    };
    // Even without forceOpen, openReactionWindow never blindly auto-passes Host's redacted hand.
    const guestWindowA = openReactionWindow(guestSummonedA, {
      type: 'AVATAR_SUMMONED',
      actorId: 'player-2',
      targetInstanceId: bankKnight.instanceId,
      targetCardName: BANK_KNIGHT_CARD.name,
      sourceCardName: BANK_KNIGHT_CARD.name
    });
    expect(guestWindowA.reactionWindow?.priorityPlayerId).toBe('player-1');
    expect(guestWindowA.reactionWindow?.passedPlayerIds).toEqual([]);

    const syncA = simulateGuestSyncToHost(hostCanonicalA, guestWindowA);
    expect(syncA.accepted).toBe(true);
    expect(syncA.closed).toBe(false);
    expect(syncA.hostState.reactionWindow?.priorityPlayerId).toBe('player-1');
    expect(syncA.guestReceivedState.reactionWindow?.priorityPlayerId).toBe('player-1');
    expect(syncA.hostState.playerOrder).toContain(syncA.hostState.reactionWindow?.priorityPlayerId);

    // Host clicks Pass -> Smart Auto-Pass automatically passes Guest (0 Reacts) and closes window cleanly.
    const afterHostPass = passReactionPriority(syncA.hostState, 'player-1');
    expect(afterHostPass.ok).toBe(true);
    if (!afterHostPass.ok) return;
    expect(afterHostPass.state.reactionWindow).toBeUndefined();
    expect(redactLifeCardsForViewer(afterHostPass.state, 'player-2').reactionWindow).toBeUndefined();

    // Scenario B: Host has Smart Auto-Pass ON (0 Reacts), Guest has Hold Priority ON (or playable React).
    // Previously this caused the exact Ghost Reaction Window softlock!
    const lawyer = makeInstance(LAWYER_KICK_CARD, 'p2-lawyer-b', 'player-2');
    const guestReact = makeInstance(PREVENT_DESTROY_REACT, 'p2-prevent', 'player-2');
    const hostFiller = makeInstance(makeDummyCard('p1-filler-b'), 'p1-filler-b', 'player-1');
    const hostCanonicalB = makeOnlineMatchState({
      holdPriorityPlayerIds: ['player-2'],
      players: {
        'player-1': makePlayer('player-1', 0, { hand: [hostFiller] }),
        'player-2': makePlayer('player-2', 1, { avatarZone: [lawyer], hand: [guestReact] })
      }
    });
    const guestViewB = redactLifeCardsForViewer(hostCanonicalB, 'player-2');
    expect(isHoldPriorityEnabled(guestViewB, 'player-2')).toBe(true);
    expect(isHoldPriorityEnabled(guestViewB, 'player-1')).toBe(false);

    const guestWindowB = openReactionWindow(
      guestViewB,
      {
        type: 'AVATAR_WOULD_BE_DESTROYED',
        actorId: 'player-2',
        targetInstanceId: lawyer.instanceId,
        targetCardName: LAWYER_KICK_CARD.name
      },
      {
        type: 'RESOLVE_EFFECT_DESTROY',
        actorId: 'player-2',
        targetAvatarId: lawyer.instanceId
      },
      { forceOpen: true }
    );
    const syncB = simulateGuestSyncToHost(hostCanonicalB, guestWindowB);
    expect(syncB.accepted).toBe(true);
    expect(syncB.closed).toBe(false);
    expect(syncB.changed).toBe(true);
    // Host auto-passed itself and passed priority ONLY to Guest ('player-2')!
    expect(syncB.hostState.reactionWindow?.priorityPlayerId).toBe('player-2');
    expect(syncB.hostState.reactionWindow?.passedPlayerIds).toEqual(['player-1']);
    expect(syncB.guestReceivedState.reactionWindow?.priorityPlayerId).toBe('player-2');
    expect(syncB.guestReceivedState.reactionWindow?.revision).toBe(syncB.hostState.reactionWindow?.revision);

    // Guest clicks Pass via REACTION_COMMAND -> Host authenticates & resolves leaving-field cleanly!
    const passCmd = {
      kind: 'PASS' as const,
      playerId: 'player-2',
      windowId: syncB.guestReceivedState.reactionWindow!.id,
      expectedRevision: syncB.guestReceivedState.reactionWindow!.revision
    };
    expect(isReactionCommandCurrent(syncB.hostState, passCmd, 'player-2')).toBe(true);
    const afterGuestPass = passReactionPriority(syncB.hostState, 'player-2');
    expect(afterGuestPass.ok).toBe(true);
    if (!afterGuestPass.ok) return;
    expect(afterGuestPass.state.players['player-2'].hell.map(c => c.instanceId)).toContain('p2-lawyer-b');
    // Because Guest still has Hold Priority (Bluff Mode) ON, the post-destruction AVATAR_DESTROYED
    // window pauses ONLY for Guest (Host auto-passed), and passing it closes cleanly.
    expect(afterGuestPass.state.reactionWindow?.trigger.type).toBe('AVATAR_DESTROYED');
    expect(afterGuestPass.state.reactionWindow?.priorityPlayerId).toBe('player-2');
    const afterDestroyedPass = passReactionPriority(afterGuestPass.state, 'player-2');
    expect(afterDestroyedPass.ok).toBe(true);
    if (!afterDestroyedPass.ok) return;
    expect(afterDestroyedPass.state.reactionWindow).toBeUndefined();
    expect(redactLifeCardsForViewer(afterDestroyedPass.state, 'player-2').reactionWindow).toBeUndefined();

    // Scenario C: Both players have Smart Auto-Pass ON, and Guest has a playable React ONLY for
    // AVATAR_WOULD_BE_DESTROYED -> passing ONCE resolves destruction AND auto-skips AVATAR_DESTROYED!
    const hostCanonicalC = makeOnlineMatchState({
      players: {
        'player-1': makePlayer('player-1', 0, { hand: [hostFiller] }),
        'player-2': makePlayer('player-2', 1, {
          avatarZone: [makeInstance(LAWYER_KICK_CARD, 'p2-lawyer-c', 'player-2')],
          hand: [makeInstance(PREVENT_DESTROY_REACT, 'p2-prevent-c', 'player-2')]
        })
      }
    });
    const guestViewC = redactLifeCardsForViewer(hostCanonicalC, 'player-2');
    const guestWindowC = openReactionWindow(
      guestViewC,
      {
        type: 'AVATAR_WOULD_BE_DESTROYED',
        actorId: 'player-2',
        targetInstanceId: 'p2-lawyer-c',
        targetCardName: LAWYER_KICK_CARD.name
      },
      {
        type: 'RESOLVE_EFFECT_DESTROY',
        actorId: 'player-2',
        targetAvatarId: 'p2-lawyer-c'
      },
      { forceOpen: true }
    );
    const syncC = simulateGuestSyncToHost(hostCanonicalC, guestWindowC);
    expect(syncC.accepted).toBe(true);
    expect(syncC.closed).toBe(false);
    expect(syncC.hostState.reactionWindow?.priorityPlayerId).toBe('player-2');
    expect(syncC.guestReceivedState.reactionWindow?.priorityPlayerId).toBe('player-2');
    const afterPassC = passReactionPriority(syncC.hostState, 'player-2');
    expect(afterPassC.ok).toBe(true);
    if (!afterPassC.ok) return;
    expect(afterPassC.state.reactionWindow).toBeUndefined();
    expect(afterPassC.state.players['player-2'].hell.map(c => c.instanceId)).toContain('p2-lawyer-c');
    expect(redactLifeCardsForViewer(afterPassC.state, 'player-2').reactionWindow).toBeUndefined();
  });

  it('syncs SET_HOLD_PRIORITY messages cleanly with zero-leak redaction and recovers from stale priorityPlayerId without deadlock', () => {
    const encoded = encodeNetMessage({ type: 'SET_HOLD_PRIORITY', playerId: 'player-2', enabled: true });
    const decoded = decodeNetMessage(encoded);
    expect(decoded).toEqual({ type: 'SET_HOLD_PRIORITY', playerId: 'player-2', enabled: true });

    const bothHolding = makeOnlineMatchState({ holdPriorityPlayerIds: ['player-1', 'player-2'] });
    const guestRedacted = redactLifeCardsForViewer(bothHolding, 'player-2');
    expect(guestRedacted.holdPriorityPlayerIds).toEqual(['player-2']);
    const hostRedacted = redactLifeCardsForViewer(bothHolding, 'player-1');
    expect(hostRedacted.holdPriorityPlayerIds).toEqual(['player-1']);

    // Deadlock safety guard: stale priorityPlayerId (not in playerOrder) recovers instead of locking forever.
    const staleState = makeOnlineMatchState({
      reactionWindow: {
        id: 'ghost-rw-match-t11:1:AVATAR_SUMMONED',
        trigger: { type: 'AVATAR_SUMMONED', actorId: 'player-2', targetCardName: BANK_KNIGHT_CARD.name },
        turnOwnerId: 'player-2',
        priorityPlayerId: 'player-eliminated-ghost',
        passedPlayerIds: [],
        priorityOrder: ['player-eliminated-ghost', 'player-1', 'player-2'],
        chain: [],
        revision: 0
      }
    });
    const recovered = advanceSmartAutoPass(staleState);
    expect(recovered.autoPassed).toBe(true);
    expect(recovered.state.reactionWindow).toBeUndefined();
  });

  it('guarantees UI renders the Pass button for the priority player and waiting banner for the opponent whenever reactionWindow is non-null (no ghost lock possible)', () => {
    const stateWithOpenWindow = makeOnlineMatchState({
      reactionWindow: {
        id: 'ghost-rw-match-t11:1:AVATAR_SUMMONED',
        trigger: {
          type: 'AVATAR_SUMMONED',
          actorId: 'player-2',
          targetInstanceId: 'p2-bank-knight',
          targetCardName: BANK_KNIGHT_CARD.name,
          sourceCardName: BANK_KNIGHT_CARD.name
        },
        turnOwnerId: 'player-2',
        priorityPlayerId: 'player-1',
        passedPlayerIds: [],
        priorityOrder: ['player-1', 'player-2'],
        chain: [],
        revision: 0
      }
    });

    // Even when priority player has 0 eligible cards, 0 abilities, 0 combat keywords, and Hold Priority OFF:
    // the Pass button MUST ALWAYS render!
    const priorityHtml = renderToStaticMarkup(
      React.createElement(ReactionWindowBanner, {
        gameState: stateWithOpenWindow,
        meId: 'player-1',
        eligibleReactCards: [],
        reactiveAbilities: [],
        combatKeywordHelpers: [],
        hasBodyguardOrShield: false,
        isHoldPriority: false,
        onPlayReactCard: () => {},
        onActivateAbility: () => {},
        onPass: () => {}
      })
    );
    expect(priorityHtml).toContain('data-testid="reaction-window-banner"');
    expect(priorityHtml).toContain('data-testid="reaction-pass-button"');
    expect(priorityHtml).toContain('ผ่าน / ไม่ตอบโต้');
    expect(priorityHtml).toContain('shrink-0');

    // Waiting player MUST see the explicit Reaction Window waiting banner and NOT the Pass button.
    const waitingHtml = renderToStaticMarkup(
      React.createElement(ReactionWindowBanner, {
        gameState: stateWithOpenWindow,
        meId: 'player-2',
        eligibleReactCards: [],
        reactiveAbilities: [],
        combatKeywordHelpers: [],
        hasBodyguardOrShield: false,
        isHoldPriority: false,
        onPlayReactCard: () => {},
        onActivateAbility: () => {},
        onPass: () => {}
      })
    );
    expect(waitingHtml).toContain('data-testid="reaction-window-banner"');
    expect(waitingHtml).toContain('data-testid="reaction-waiting-banner"');
    expect(waitingHtml).toContain('รออีกฝั่งตอบสนอง (Reaction Window)...');
    expect(waitingHtml).not.toContain('data-testid="reaction-pass-button"');
  });
});
