import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  beginGuestPendingAction,
  createGuestSyncTracker,
  decodeNetMessage,
  diagnoseGameStateSyncRejection,
  encodeNetMessage,
  evaluateGuestActionRejected,
  evaluateIncomingGuestSync,
  executeAuthoritativeGuestAction,
  GUEST_ACTION_TIMEOUT_MS,
  isGuestActionTimedOut,
  isReactionCommandCurrent,
  isExitPreventionCommandCurrent,
  isGameStateValidForSync,
  isLegalGameStateSync,
  redactLifeCardsForViewer,
  redactLifeCardsInSetup,
  restoreHiddenZonesFromCanonical,
  restoreOwnLifeCardsFromSetup,
  type GuestPlayerAction,
  type PlayerSetup
} from '../src/engine/multiplayer.js';
import type { Card, CardInstance, GameState, PlayerState } from '../src/engine/types.js';
import { passReactionPriority } from '../src/engine/reactionEngine.js';
import { parseCardAbility } from '../src/engine/abilityEngine.js';
import { applyKd01015DeckStep } from '../src/engine/modalContinuation.js';
import { finishEndPhaseTurn } from '../src/engine/turnEngine.js';

const CARDS_DATA = JSON.parse(readFileSync(new URL('../cards_clean.json', import.meta.url), 'utf8')) as Card[];

function makeCard(name: string, printId: string): Card {
  return {
    printId,
    name,
    type: 'Life',
    cost: 0,
    gem: 0,
    power: 0,
    color: 'ไร้สี',
    rarity: 'C',
    mainEffect: '',
    isOnlyOne: false,
    isBias: false,
    isCollab: false,
    imageUrl: `https://example.test/${printId}.png`
  };
}

function makeLifeInstance(ownerId: string, index: number, faceUp = false): CardInstance {
  const card = makeCard(`LIFE ${ownerId} ${index}`, `${ownerId}-life-${index}`);
  return {
    instanceId: `${ownerId}-life-instance-${index}`,
    ownerId,
    originalOwnerId: ownerId,
    controllerId: ownerId,
    isRested: false,
    isFaceUp: faceUp,
    attachedInstances: [],
    layerModifiers: [],
    card
  };
}

function makePlayer(id: string, lifeDeck: CardInstance[]): PlayerState {
  return {
    id,
    name: id,
    seat: id === 'player-1' ? 0 : 1,
    deck: [],
    hand: [],
    lifeDeck,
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

function makeState(): GameState {
  return {
    id: 'game',
    mode: 'DUEL',
    playerOrder: ['player-1', 'player-2'],
    currentTurnPlayerIndex: 0,
    currentPhase: 'DRAW',
    turnNumber: 1,
    roundNumber: 1,
    players: {
      'player-1': makePlayer('player-1', [makeLifeInstance('player-1', 0)]),
      'player-2': makePlayer('player-2', [
        makeLifeInstance('player-2', 0),
        makeLifeInstance('player-2', 1, true)
      ])
    },
    landMagicZone: null,
    eventLog: []
  };
}

describe('multiplayer LIFE card privacy', () => {
  it('requires the outgoing player to discard exactly to seven before ending their turn', () => {
    const previous = makeState();
    previous.currentPhase = 'END';
    previous.players['player-1'].hand = Array.from({ length: 9 }, (_, index) => ({
      ...makeLifeInstance('player-1', index), instanceId: `hand-${index}`, card: { ...makeCard(`Hand ${index}`, `hand-${index}`), type: 'Magic' }
    }));
    const incoming = structuredClone(previous);
    incoming.players['player-1'].hand = incoming.players['player-1'].hand.slice(0, 7);
    incoming.players['player-1'].hell = [previous.players['player-1'].hand[7], previous.players['player-1'].hand[8]];
    incoming.currentTurnPlayerIndex = 1;
    incoming.currentPhase = 'DRAW';
    incoming.turnNumber = 2;
    expect(isLegalGameStateSync(previous, incoming, 'player-1')).toBe(true);
    expect(isLegalGameStateSync(previous, incoming, 'player-2')).toBe(false);
    const invalid = structuredClone(incoming);
    invalid.players['player-1'].hell = [];
    expect(isLegalGameStateSync(previous, invalid, 'player-1')).toBe(false);
    const firstTurn = makeState();
    firstTurn.currentPhase = 'MAIN';
    firstTurn.turnNumber = 1;
    const battle = structuredClone(firstTurn);
    battle.currentPhase = 'BATTLE';
    expect(isLegalGameStateSync(firstTurn, battle, 'player-1')).toBe(false);
  });
  it('rejects incoming state with invalid Construct capacity and duplicate names', () => {
    const valid = makeState();
    expect(isGameStateValidForSync(valid)).toBe(true);
    const invalid = makeState();
    invalid.players['player-1'].constructZone = Array.from({ length: 4 }, (_, index) => ({
      ...makeLifeInstance('player-1', index),
      instanceId: `construct-${index}`,
      card: { ...makeCard(`Construct ${index}`, `construct-${index}`), type: 'Construct' }
    }));
    expect(isGameStateValidForSync(invalid)).toBe(false);
    invalid.players['player-1'].constructZone = [
      { ...invalid.players['player-1'].constructZone[0], instanceId: 'c1', card: { ...invalid.players['player-1'].constructZone[0].card, name: 'Duplicate' } },
      { ...invalid.players['player-1'].constructZone[1], instanceId: 'c2', card: { ...invalid.players['player-1'].constructZone[1].card, name: 'Duplicate' } }
    ];
    expect(isGameStateValidForSync(invalid)).toBe(false);
  });
  it('round-trips a controlled borrowed Avatar without changing its original owner', () => {
    const state = makeState();
    const borrowed = {
      ...makeLifeInstance('player-1', 4),
      instanceId: 'borrowed-avatar',
      originalOwnerId: 'player-1',
      controllerId: 'player-2',
      card: { ...makeCard('Borrowed Avatar', 'borrowed-avatar'), type: 'Avatar' as const }
    };
    state.players['player-2'].avatarZone = [borrowed];

    expect(isGameStateValidForSync(state)).toBe(true);
    const received = decodeNetMessage(encodeNetMessage({ type: 'SYNC', state, winner: null }));
    expect(received?.type).toBe('SYNC');
    if (received?.type !== 'SYNC') return;
    expect(received.state.players['player-2'].avatarZone[0]).toMatchObject({
      ownerId: 'player-1', originalOwnerId: 'player-1', controllerId: 'player-2'
    });
  });

  it('redacts face-down LIFE identity for opponents but preserves revealed cards', () => {
    const state = makeState();
    state.players['player-2'].hand = [makeLifeInstance('player-2', 2, true)];
    state.players['player-2'].deck = [makeLifeInstance('player-2', 3)];
    const view = redactLifeCardsForViewer(state, 'player-1');
    const opponentLife = view.players['player-2'].lifeDeck;

    expect(view.players['player-1'].lifeDeck[0].card.name).toBe('LIFE player-1 0');
    expect(view.players['player-2'].hand[0].card.name).toBe('Hidden card');
    expect(view.players['player-2'].deck[0].card.name).toBe('Hidden card');
    expect(opponentLife[0].card.name).toBe('Face-down LIFE');
    expect(opponentLife[0].instanceId).toBe('player-2-life-instance-0');
    expect(opponentLife[1].card.name).toBe('LIFE player-2 1');
    expect(JSON.stringify(view)).not.toContain('LIFE player-2 0');
  });

  it('sends identical Reaction Window priority and pending action state to both clients', () => {
    const state = makeState();
    const sourceCard = makeLifeInstance('player-1', 0);
    state.reactionWindow = {
      id: 'game:2:5:AVATAR_SUMMONED',
      trigger: {
        type: 'AVATAR_SUMMONED',
        actorId: 'player-1',
        targetInstanceId: 'avatar-1',
        targetCardName: 'Ghui'
      },
      turnOwnerId: 'player-1',
      priorityPlayerId: 'player-2',
      passedPlayerIds: [],
      pendingAction: { type: 'SUMMON_JUTI', actorId: 'player-1', sourceCard, paidCost: true }
    };
    state.players['player-2'].usedMagicTypesThisTurn.add('React');

    const receivedByPeer = decodeNetMessage(encodeNetMessage({ type: 'SYNC', state, winner: null }));
    expect(receivedByPeer?.type).toBe('SYNC');
    if (receivedByPeer?.type !== 'SYNC') return;
    expect(receivedByPeer.state.reactionWindow).toEqual(state.reactionWindow);
    expect(receivedByPeer.state.players['player-2'].usedMagicTypesThisTurn).toBeInstanceOf(Set);
  });

  it('restores canonical hidden identities after accepting a guest state projection', () => {
    const canonical = makeState();
    canonical.players['player-2'].hand = [makeLifeInstance('player-2', 2, true)];
    canonical.players['player-2'].deck = [makeLifeInstance('player-2', 3)];
    const guestProjection = redactLifeCardsForViewer(canonical, 'player-1');
    const restored = restoreHiddenZonesFromCanonical(guestProjection, canonical, 'player-1');

    expect(restored.players['player-2'].hand[0].card.name).toBe('LIFE player-2 2');
    expect(restored.players['player-2'].deck[0].card.name).toBe('LIFE player-2 3');
    expect(restored.players['player-2'].lifeDeck[0].card.name).toBe('LIFE player-2 0');
  });

  it('authenticates reaction commands against the peer identity and exact window revision', () => {
    const state = makeState();
    state.reactionWindow = {
      id: 'window-1',
      trigger: { type: 'ATTACK_DECLARED', actorId: 'player-1' },
      turnOwnerId: 'player-1',
      priorityPlayerId: 'player-2',
      passedPlayerIds: [],
      revision: 4,
      chain: []
    };
    const command = { kind: 'PASS' as const, playerId: 'player-2', windowId: 'window-1', expectedRevision: 4 };

    expect(isReactionCommandCurrent(state, command, 'player-2')).toBe(true);
    expect(isReactionCommandCurrent(state, command, 'player-1')).toBe(false);
    expect(isReactionCommandCurrent(state, { ...command, expectedRevision: 3 }, 'player-2')).toBe(false);
    expect(isReactionCommandCurrent(state, { ...command, windowId: 'stale-window' }, 'player-2')).toBe(false);
    expect(isReactionCommandCurrent(state, { ...command, playerId: 'player-1' }, 'player-2')).toBe(false);
    expect(decodeNetMessage(JSON.stringify({ type: 'REACTION_COMMAND', command }))?.type).toBe('REACTION_COMMAND');
    expect(decodeNetMessage(JSON.stringify({ type: 'REACTION_COMMAND', command: { ...command, expectedRevision: undefined } }))).toBeNull();
    expect(decodeNetMessage(JSON.stringify({ type: 'REACTION_COMMAND', command: { ...command, kind: 'EXECUTE' } }))).toBeNull();
    expect(decodeNetMessage(JSON.stringify({ type: 'UNKNOWN' }))).toBeNull();
  });

  it('rejects a duplicate serialized pass after the window revision advances', () => {
    const state = makeState();
    state.reactionWindow = {
      id: 'window-duplicate',
      trigger: { type: 'ATTACK_DECLARED', actorId: 'player-1' },
      turnOwnerId: 'player-1',
      priorityPlayerId: 'player-2',
      passedPlayerIds: [],
      revision: 4,
      chain: []
    };
    const serialized = encodeNetMessage({
      type: 'REACTION_COMMAND',
      command: { kind: 'PASS', playerId: 'player-2', windowId: 'window-duplicate', expectedRevision: 4 }
    });
    const received = decodeNetMessage(serialized);
    expect(received?.type).toBe('REACTION_COMMAND');
    if (received?.type !== 'REACTION_COMMAND') return;
    expect(isReactionCommandCurrent(state, received.command, 'player-2')).toBe(true);

    const accepted = passReactionPriority(state, 'player-2');
    expect(accepted.ok).toBe(true);
    if (!accepted.ok || !accepted.state.reactionWindow) return;
    expect(accepted.state.reactionWindow.revision).toBe(5);
    expect(isReactionCommandCurrent(accepted.state, received.command, 'player-2')).toBe(false);
  });

  it('syncs exit-prevention commands only for the authorized player at the exact pending revision', () => {
    const state = makeState();
    state.stateRevision = 7;
    const target = {
      ...makeLifeInstance('player-1', 4),
      instanceId: 'exit-avatar',
      card: { ...makeCard('Exit Avatar', 'exit-avatar'), type: 'Avatar' as const },
      preventionShields: [{ id: 'activated-shield', kind: 'DESTRUCTION' as const, mode: 'ACTIVATED' as const }]
    };
    state.players['player-1'].avatarZone = [target];
    state.pendingExitPrevention = {
      targetCardId: target.instanceId,
      destination: 'hell',
      actorId: 'player-2',
      preventionPlayerId: 'player-1',
      cause: 'EFFECT',
      expectedRevision: 7,
      usedActivatedPrevention: false
    };
    const useCommand = {
      kind: 'USE_EXIT_PREVENTION' as const,
      playerId: 'player-1',
      commandId: 'use-exit-1',
      expectedRevision: 7,
      sourceCardId: 'activated-shield'
    };
    const declineCommand = {
      kind: 'DECLINE_EXIT_PREVENTION' as const,
      playerId: 'player-1',
      commandId: 'decline-exit-1',
      expectedRevision: 7
    };
    for (const command of [useCommand, declineCommand]) {
      const decoded = decodeNetMessage(encodeNetMessage({ type: 'EXIT_PREVENTION_COMMAND', command }));
      expect(decoded?.type).toBe('EXIT_PREVENTION_COMMAND');
      expect(isExitPreventionCommandCurrent(state, command, 'player-1')).toBe(true);
      expect(isExitPreventionCommandCurrent(state, command, 'player-2')).toBe(false);
      expect(isExitPreventionCommandCurrent(state, { ...command, expectedRevision: 6 }, 'player-1')).toBe(false);
      expect(isExitPreventionCommandCurrent({ ...state, stateRevision: 8 }, command, 'player-1')).toBe(false);
    }
    expect(decodeNetMessage(JSON.stringify({
      type: 'EXIT_PREVENTION_COMMAND',
      command: { ...useCommand, expectedRevision: undefined }
    }))).toBeNull();
    state.processedCommandIds = ['use-exit-1'];
    expect(isExitPreventionCommandCurrent(state, useCommand, 'player-1')).toBe(false);
  });

  it('redacts setup LIFE cards before peer transmission and restores the owner copy', () => {
    const lifeDeck = Array.from({ length: 5 }, (_, index) => makeCard(`LIFE ${index}`, `print-${index}`));
    const setup: PlayerSetup = { name: 'Guest', mainDeck: [], lifeDeck };
    const transmittedSetup = redactLifeCardsInSetup(setup);

    expect(transmittedSetup.lifeDeck).toHaveLength(5);
    expect(transmittedSetup.lifeDeck.every(card => card.name === 'Face-down LIFE')).toBe(true);

    const state = makeState();
    state.players['player-2'].lifeDeck = lifeDeck.map((card, index) => ({
      ...makeLifeInstance('player-2', index),
      card: transmittedSetup.lifeDeck[index]
    }));
    const restored = restoreOwnLifeCardsFromSetup(state, setup, 'player-2');

    expect(restored.players['player-2'].lifeDeck.map(card => card.card.printId)).toEqual(
      lifeDeck.map(card => card.printId)
    );
  });

  it('redacts selectableInstanceIds on pendingDeckChoice for non-viewers while staying sync-valid', () => {
    const state = makeState();
    state.stateRevision = 3;
    const deckCardA = {
      ...makeLifeInstance('player-1', 10),
      instanceId: 'p1-deck-a',
      card: { ...makeCard('Avatar A', 'A-1'), type: 'Avatar' as const, cost: 2, power: 2 }
    };
    const deckCardB = {
      ...makeLifeInstance('player-1', 11),
      instanceId: 'p1-deck-b',
      card: { ...makeCard('Magic B', 'M-1'), type: 'Magic' as const, subtype: 'Normal' as const }
    };
    state.players['player-1'].deck = [deckCardA, deckCardB];
    state.pendingDeckChoice = {
      kind: 'SCOUT',
      deckOwnerId: 'player-1',
      actorId: 'player-1',
      authorizedViewerId: 'player-1',
      candidateInstanceIds: ['p1-deck-a', 'p1-deck-b'],
      selectableInstanceIds: ['p1-deck-a'],
      minSelect: 0,
      maxSelect: 1,
      destination: 'hand',
      unselectedDeckPosition: 'bottom',
      bottomOrderAllowed: true,
      expectedRevision: 3
    };

    expect(isGameStateValidForSync(state)).toBe(true);
    const opponentView = redactLifeCardsForViewer(state, 'player-2');
    expect(opponentView.pendingDeckChoice?.candidateInstanceIds).toEqual([]);
    expect(opponentView.pendingDeckChoice?.selectableInstanceIds).toBeUndefined();
    expect(opponentView.pendingDeckChoice?.bottomOrderAllowed).toBeUndefined();
    expect(isGameStateValidForSync(opponentView)).toBe(true);
    expect(JSON.stringify(opponentView.pendingDeckChoice)).not.toContain('p1-deck-a');
  });

  it('accepts Guest playing Land Magic, staging Land/Modification Magic for reaction window, and ending turn cleanly', () => {
    const previous = makeState();
    previous.currentTurnPlayerIndex = 1; // Guest's turn (player-2)
    previous.currentPhase = 'MAIN';
    previous.turnNumber = 2;
    const landCard: CardInstance = {
      ...makeLifeInstance('player-2', 20, true),
      instanceId: 'p2-land-1',
      card: { ...makeCard('โรงบาล', 'CC01-059'), type: 'Magic', subtype: 'Land' }
    };
    const modCard: CardInstance = {
      ...makeLifeInstance('player-2', 21, true),
      instanceId: 'p2-mod-1',
      card: { ...makeCard('ถุงมือ', 'MOD-1'), type: 'Magic', subtype: 'Modification' }
    };
    previous.players['player-2'].hand = [landCard, modCard];

    // 1. Direct Land Magic placement into shared landMagicZone
    const afterLand = structuredClone(previous);
    afterLand.players['player-2'].hand = [modCard];
    afterLand.players['player-2'].usedMagicTypesThisTurn.add('Land');
    afterLand.landMagicZone = { ...landCard, isFaceUp: true };
    expect(isGameStateValidForSync(afterLand)).toBe(true);
    expect(isLegalGameStateSync(previous, afterLand, 'player-2')).toBe(true);

    // 2. Staged Land Magic in magicZone while RESOLVE_MAGIC reaction window is open
    const stagedLand = structuredClone(previous);
    stagedLand.players['player-2'].hand = [modCard];
    stagedLand.players['player-2'].magicZone = [{ ...landCard, isFaceUp: true }];
    stagedLand.players['player-2'].usedMagicTypesThisTurn.add('Land');
    stagedLand.reactionSequence = 1;
    stagedLand.reactionWindow = {
      id: 'game:1:MAGIC_PLAYED',
      trigger: { type: 'MAGIC_PLAYED', actorId: 'player-2', sourceCardName: landCard.card.name, sourceInstanceId: landCard.instanceId },
      turnOwnerId: 'player-2',
      priorityPlayerId: 'player-1',
      passedPlayerIds: [],
      priorityOrder: ['player-1', 'player-2'],
      revision: 0,
      chain: [],
      pendingAction: { type: 'RESOLVE_MAGIC', actorId: 'player-2', sourceCard: { ...landCard, isFaceUp: true } }
    };
    expect(isGameStateValidForSync(stagedLand)).toBe(true);
    expect(isLegalGameStateSync(previous, stagedLand, 'player-2')).toBe(true);

    // 3. Staged Modification Magic in magicZone while RESOLVE_MAGIC reaction window is open
    const stagedMod = structuredClone(afterLand);
    stagedMod.players['player-2'].hand = [];
    stagedMod.players['player-2'].magicZone = [{ ...modCard, isFaceUp: true }];
    stagedMod.players['player-2'].usedMagicTypesThisTurn.add('Modification');
    stagedMod.reactionSequence = 1;
    stagedMod.reactionWindow = {
      id: 'game:1:MAGIC_PLAYED',
      trigger: { type: 'MAGIC_PLAYED', actorId: 'player-2', sourceCardName: modCard.card.name, sourceInstanceId: modCard.instanceId },
      turnOwnerId: 'player-2',
      priorityPlayerId: 'player-1',
      passedPlayerIds: [],
      priorityOrder: ['player-1', 'player-2'],
      revision: 0,
      chain: [],
      pendingAction: { type: 'RESOLVE_MAGIC', actorId: 'player-2', sourceCard: { ...modCard, isFaceUp: true }, targetAvatarId: 'some-avatar' }
    };
    expect(isGameStateValidForSync(stagedMod)).toBe(true);
    expect(isLegalGameStateSync(afterLand, stagedMod, 'player-2')).toBe(true);

    // 4. Subsequent End Turn handoff from Guest (player-2) back to Host (player-1)
    const endPhaseState = structuredClone(afterLand);
    endPhaseState.currentPhase = 'END';
    const handedOff = finishEndPhaseTurn(endPhaseState);
    expect(handedOff.currentTurnPlayerIndex).toBe(0);
    expect(handedOff.turnNumber).toBe(3);
    expect(isGameStateValidForSync(handedOff)).toBe(true);
    expect(isLegalGameStateSync(endPhaseState, handedOff, 'player-2')).toBe(true);
  });

  it('aligns stateRevision when applyKd01015DeckStep opens pendingDeckChoice from undefined stateRevision', () => {
    const state = makeState();
    delete state.stateRevision;
    state.players['player-1'].deck = [
      { ...makeLifeInstance('player-1', 30), instanceId: 'av-1', card: { ...makeCard('Av 1', 'AV-1'), type: 'Avatar', cost: 2, power: 2 } },
      { ...makeLifeInstance('player-1', 31), instanceId: 'av-2', card: { ...makeCard('Av 2', 'AV-2'), type: 'Avatar', cost: 3, power: 3 } }
    ];
    const result = applyKd01015DeckStep(state, 'player-1', 'player-1');
    expect(result.ok).toBe(true);
    expect(result.state.pendingDeckChoice).toBeDefined();
    expect(result.state.stateRevision).toBe(result.state.pendingDeckChoice?.expectedRevision);
    expect(isGameStateValidForSync(result.state)).toBe(true);
  });

  it('does not falsely require a field Avatar target on modal, scout, or Hell-choice cards', () => {
    for (const printId of ['KD01-015', 'CC02-042', 'KD02-022', 'KD02-023']) {
      const card = CARDS_DATA.find(item => item.printId === printId);
      expect(card, `card ${printId} should exist in catalog`).toBeDefined();
      expect(parseCardAbility(card!).needsTargetAvatar, `${printId} should open choice modal instead of field target`).toBe(false);
    }
  });

  it('preserves forceResync on SYNC messages across encode/decode', () => {
    const state = makeState();
    const decoded = decodeNetMessage(encodeNetMessage({ type: 'SYNC', state, winner: null, forceResync: true }));
    expect(decoded?.type).toBe('SYNC');
    if (decoded?.type !== 'SYNC') return;
    expect(decoded.forceResync).toBe(true);
  });
});

describe('multiplayer Guest Requiem Rollback prevention', () => {
  function makeTurn7GuestDrawState(): GameState {
    const state = makeState();
    state.turnNumber = 7;
    state.roundNumber = 4;
    state.currentTurnPlayerIndex = 1; // Guest's turn (player-2)
    state.currentPhase = 'DRAW';
    state.players['player-2'].deck = Array.from({ length: 35 }, (_, idx) => ({
      ...makeLifeInstance('player-2', 100 + idx),
      instanceId: `p2-deck-${idx}`,
      card: { ...makeCard(`Deck Card ${idx}`, `D-${idx}`), type: 'Avatar', cost: 1, gem: 1, power: 2, color: 'แดง' }
    }));
    state.players['player-2'].hand = [
      {
        ...makeLifeInstance('player-2', 200, true),
        instanceId: 'p2-hand-0',
        card: { ...makeCard('Existing Hand', 'H-0'), type: 'Avatar', cost: 1, gem: 1, power: 2, color: 'แดง' }
      }
    ];
    state.players['player-2'].avatarZone = [
      {
        ...makeLifeInstance('player-2', 201, true),
        instanceId: 'p2-rested-avatar',
        isRested: true,
        card: { ...makeCard('Rested Fighter', 'AV-REST'), type: 'Avatar', cost: 1, gem: 1, power: 3, color: 'แดง' }
      }
    ];
    return state;
  }

  it('Guest DRAW on their turn is applied authoritatively by Host and never rolls back on periodic/older SYNC', () => {
    const hostInitial = makeTurn7GuestDrawState();
    let guestTracker = createGuestSyncTracker(10);
    const drawAction: GuestPlayerAction = {
      kind: 'DRAW_PHASE',
      actionId: 'guest-draw-turn7-1',
      playerId: 'player-2'
    };

    // Wire serialization check
    const decodedAction = decodeNetMessage(encodeNetMessage({ type: 'PLAYER_ACTION', action: drawAction }));
    expect(decodedAction?.type).toBe('PLAYER_ACTION');
    if (decodedAction?.type !== 'PLAYER_ACTION') return;

    // Guest marks action in-flight at t = 1000
    guestTracker = beginGuestPendingAction(guestTracker, drawAction.actionId, 1000);

    // A stale/periodic Host heartbeat SYNC arrives BEFORE Host confirms our DRAW
    const heartbeatBeforeAck = evaluateIncomingGuestSync(
      guestTracker,
      { stateVersion: 10, forceResync: false },
      1500
    );
    expect(heartbeatBeforeAck.apply).toBe(false);
    expect(heartbeatBeforeAck.reason).toBe('PROTECTED_IN_FLIGHT_ACTION');

    // Host authoritatively executes Guest DRAW_PHASE
    const outcome = executeAuthoritativeGuestAction(hostInitial, decodedAction.action, 'player-2');
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.state.currentPhase).toBe('MAIN');
    expect(outcome.state.players['player-2'].deck).toHaveLength(33);
    expect(outcome.state.players['player-2'].hand).toHaveLength(3);
    expect(outcome.state.players['player-2'].avatarZone[0].isRested).toBe(false);

    // Host broadcasts versioned SYNC with lastAppliedActionId = drawAction.actionId
    const wireSync = decodeNetMessage(encodeNetMessage({
      type: 'SYNC',
      state: redactLifeCardsForViewer(outcome.state, 'player-2'),
      winner: null,
      stateVersion: 11,
      lastAppliedActionId: drawAction.actionId
    }));
    expect(wireSync?.type).toBe('SYNC');
    if (wireSync?.type !== 'SYNC') return;

    const confirmed = evaluateIncomingGuestSync(guestTracker, wireSync, 1600);
    expect(confirmed.apply).toBe(true);
    expect(confirmed.clearedPending).toBe(true);
    expect(confirmed.tracker.lastConfirmedVersion).toBe(11);
    expect(confirmed.tracker.pendingActionId).toBeNull();
    guestTracker = confirmed.tracker;

    // Even if a delayed Turn 7 DRAW heartbeat (version 10) arrives afterwards, Guest ignores it
    const lateHeartbeat = evaluateIncomingGuestSync(
      guestTracker,
      { stateVersion: 10, forceResync: true },
      2200
    );
    expect(lateHeartbeat.apply).toBe(false);
    expect(lateHeartbeat.reason).toBe('STALE_VERSION');
  });

  it('Guest pays GEM and summons Avatar -> Host validates and Avatar stays on board without bouncing back to Hand', () => {
    const state = makeTurn7GuestDrawState();
    state.currentPhase = 'MAIN';
    const avatarToSummon: CardInstance = {
      ...makeLifeInstance('player-2', 301, true),
      instanceId: 'p2-summon-avatar',
      card: { ...makeCard('นักรบตลิ่งชัน', 'TEST-AV-1'), type: 'Avatar', cost: 2, gem: 1, power: 4, color: 'แดง' }
    };
    const gemFodder: CardInstance = {
      ...makeLifeInstance('player-2', 302, true),
      instanceId: 'p2-gem-card',
      card: { ...makeCard('พลังเจ็มแดง', 'TEST-GEM-2'), type: 'Avatar', cost: 1, gem: 2, power: 1, color: 'แดง' }
    };
    state.players['player-2'].hand = [avatarToSummon, gemFodder];
    state.players['player-2'].avatarZone = [];

    const summonAction: GuestPlayerAction = {
      kind: 'SUMMON_AVATAR',
      actionId: 'guest-summon-1',
      playerId: 'player-2',
      cardInstanceId: avatarToSummon.instanceId,
      discardInstanceIds: [gemFodder.instanceId],
      slotIndex: 1,
      paidCost: true
    };

    const outcome = executeAuthoritativeGuestAction(state, summonAction, 'player-2');
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;

    const p2 = outcome.state.players['player-2'];
    expect(p2.avatarZone.map(c => c.instanceId)).toEqual([avatarToSummon.instanceId]);
    expect(p2.hand).toHaveLength(0);
    expect(p2.hell.map(c => c.instanceId)).toEqual([gemFodder.instanceId]);
    expect(isGameStateValidForSync(outcome.state)).toBe(true);

    // Duplicate delivery of the same actionId is idempotent and does not fail or bounce back
    const duplicate = executeAuthoritativeGuestAction(outcome.state, summonAction, 'player-2');
    expect(duplicate.ok).toBe(true);
    if (!duplicate.ok) return;
    expect(duplicate.duplicate).toBe(true);
    expect(duplicate.state.players['player-2'].avatarZone).toHaveLength(1);
  });

  it('ignores stale/out-of-order SYNC packets and releases pending lock cleanly after timeout', () => {
    let tracker = createGuestSyncTracker(5);

    // Out-of-order SYNC (version 4 < 5) is ignored
    const stale = evaluateIncomingGuestSync(tracker, { stateVersion: 4 }, 1000);
    expect(stale.apply).toBe(false);
    expect(stale.reason).toBe('STALE_VERSION');

    // In-flight action at t = 2000 protects against unrelated sync at t = 3500
    tracker = beginGuestPendingAction(tracker, 'act-99', 2000);
    expect(isGuestActionTimedOut(tracker, 3500)).toBe(false);
    const unrelatedSync = evaluateIncomingGuestSync(tracker, { stateVersion: 6 }, 3500);
    expect(unrelatedSync.apply).toBe(false);
    expect(unrelatedSync.reason).toBe('PROTECTED_IN_FLIGHT_ACTION');

    // After 3s timeout, tracker reports timed out and accepts recovery SYNC
    expect(isGuestActionTimedOut(tracker, 2000 + GUEST_ACTION_TIMEOUT_MS)).toBe(true);
    const timeoutRecovery = evaluateIncomingGuestSync(
      tracker,
      { stateVersion: 6 },
      2000 + GUEST_ACTION_TIMEOUT_MS
    );
    expect(timeoutRecovery.apply).toBe(true);
    expect(timeoutRecovery.clearedPending).toBe(true);
    expect(timeoutRecovery.tracker.lastConfirmedVersion).toBe(6);
    expect(timeoutRecovery.tracker.pendingActionId).toBeNull();
  });

  it('returns explicit ACTION_REJECTED reasons instead of silent rollback and blocks forged AST payloads', () => {
    const state = makeTurn7GuestDrawState();

    // Wrong turn rejection
    state.currentTurnPlayerIndex = 0; // Host's turn
    const wrongTurn = executeAuthoritativeGuestAction(
      state,
      { kind: 'DRAW_PHASE', actionId: 'bad-turn-1', playerId: 'player-2' },
      'player-2'
    );
    expect(wrongTurn.ok).toBe(false);
    if (wrongTurn.ok) return;
    expect(wrongTurn.reason.length).toBeGreaterThan(0);

    // Insufficient GEM rejection
    state.currentTurnPlayerIndex = 1;
    state.currentPhase = 'MAIN';
    state.players['player-2'].hand = [
      {
        ...makeLifeInstance('player-2', 401, true),
        instanceId: 'expensive-av',
        card: { ...makeCard('แพงมาก', 'EXP-1'), type: 'Avatar', cost: 4, gem: 1, power: 6, color: 'แดง' }
      },
      {
        ...makeLifeInstance('player-2', 402, true),
        instanceId: 'tiny-gem',
        card: { ...makeCard('เจ็มน้อย', 'GEM-1'), type: 'Avatar', cost: 1, gem: 1, power: 1, color: 'แดง' }
      }
    ];
    const insufficientGem = executeAuthoritativeGuestAction(
      state,
      {
        kind: 'SUMMON_AVATAR',
        actionId: 'bad-gem-1',
        playerId: 'player-2',
        cardInstanceId: 'expensive-av',
        discardInstanceIds: ['tiny-gem'],
        slotIndex: 1,
        paidCost: true
      },
      'player-2'
    );
    expect(insufficientGem.ok).toBe(false);
    if (insufficientGem.ok) return;
    expect(insufficientGem.reason).toContain('GEM');

    // ACTION_REJECTED message round-trips over wire and clears matching pendingActionId on Guest
    const rejectedWire = decodeNetMessage(encodeNetMessage({
      type: 'ACTION_REJECTED',
      actionId: 'bad-gem-1',
      reason: insufficientGem.reason,
      stateVersion: 12,
      state: redactLifeCardsForViewer(state, 'player-2'),
      winner: null
    }));
    expect(rejectedWire?.type).toBe('ACTION_REJECTED');
    if (rejectedWire?.type !== 'ACTION_REJECTED') return;
    expect(rejectedWire.reason).toBe(insufficientGem.reason);

    const trackerWithPending = beginGuestPendingAction(createGuestSyncTracker(11), 'bad-gem-1', 5000);
    const rejectionEval = evaluateGuestActionRejected(trackerWithPending, rejectedWire);
    expect(rejectionEval.apply).toBe(true);
    expect(rejectionEval.tracker.pendingActionId).toBeNull();
    expect(rejectionEval.tracker.lastConfirmedVersion).toBe(12);

    // Diagnostic reason for rejected raw SYNC
    const diagWrongTurn = diagnoseGameStateSyncRejection(
      { ...state, currentTurnPlayerIndex: 0 },
      state,
      'player-2'
    );
    expect(diagWrongTurn).toBeTruthy();

    // Forged PLAYER_ACTION attempting to smuggle AST keys is dropped at transport boundary
    expect(decodeNetMessage(JSON.stringify({
      type: 'PLAYER_ACTION',
      action: { kind: 'DRAW_PHASE', actionId: 'evil-1', playerId: 'player-2', ast: { cheat: true } }
    }))).toBeNull();
  });
});


