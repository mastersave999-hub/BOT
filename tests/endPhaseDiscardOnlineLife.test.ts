import { describe, expect, it } from 'vitest';
import { appendGameEvents, dispatchGameEvents } from '../src/engine/gameEvents';
import { isReactionWindowStructurallyValid, openReactionWindow } from '../src/engine/reactionEngine';
import { expireModifiersAt } from '../src/engine/abilityEngine';
import { calculateNetPower } from '../src/engine/layers';
import {
  beginEndPhaseDiscard,
  canUseMagicTypeThisTurn,
  changeAvatarControl,
  discardToHandLimit,
  moveCardBetweenZones,
  validateMagicPlay
} from '../src/engine/gameRules';
import { runGameTransaction } from '../src/engine/gameTransaction';
import { resolveEffectPlan } from '../src/engine/effectResolver';
import {
  decodeNetMessage,
  encodeNetMessage,
  isEndPhaseDiscardCommandCurrent,
  isGameStateValidForSync,
  isLegalGameStateSync,
  redactLifeCardsForViewer,
  restoreHiddenZonesFromCanonical
} from '../src/engine/multiplayer';
import { executeDrawPhase, finishEndPhaseTurn, isFirstPlayerFirstTurn, nextPhaseAfterMain } from '../src/engine/turnEngine';
import type { Card, CardInstance, GameState, MagicSubtype, PlayerState } from '../src/engine/types';

function makeCard(name: string, type: Card['type'] = 'Construct', subtype: Card['subtype'] = null): Card {
  return {
    printId: name,
    name,
    type,
    subtype,
    cost: 0,
    gem: 1,
    power: 3,
    color: 'แดง',
    rarity: 'C',
    mainEffect: '',
    isOnlyOne: false,
    isBias: false,
    isCollab: false,
    imageUrl: ''
  };
}

function makeInstance(
  id: string,
  type: Card['type'] = 'Construct',
  ownerId = 'p1',
  name = id,
  subtype: Card['subtype'] = null,
  controllerId = ownerId,
  modifiers: CardInstance['layerModifiers'] = []
): CardInstance {
  return {
    instanceId: id,
    card: makeCard(name, type, subtype),
    ownerId,
    originalOwnerId: ownerId,
    controllerId,
    isRested: false,
    isFaceUp: true,
    attachedInstances: [],
    layerModifiers: modifiers
  };
}

function makePlayer(id: string, overrides: Partial<PlayerState> = {}): PlayerState {
  return {
    id,
    name: id,
    seat: id === 'p1' ? 0 : 1,
    deck: [],
    hand: [],
    lifeDeck: [],
    avatarZone: [],
    constructZone: [],
    magicZone: [],
    hell: [],
    darkDimension: [],
    isCritical: false,
    reactMagicBudget: { ownTurnRemaining: 1, opponentTurnRemaining: 1 },
    usedMagicTypesThisTurn: new Set<MagicSubtype>(),
    ...overrides
  };
}

function makeState(p1 = makePlayer('p1'), p2 = makePlayer('p2')): GameState {
  return {
    id: 'phase22',
    mode: 'DUEL',
    playerOrder: ['p1', 'p2'],
    currentTurnPlayerIndex: 0,
    currentPhase: 'MAIN',
    turnNumber: 1,
    roundNumber: 1,
    players: { p1, p2 },
    landMagicZone: null,
    eventLog: []
  };
}


describe('Online End Phase discard with redacted LIFE zones', () => {
  it('host accepts guest discard-selection SYNC and command when LIFE cards exist', () => {
    const mk = (pre: string, n: number, owner: string) => Array.from({ length: n }, (_, i) => makeInstance(`${pre}${i}`, 'Magic', owner, `${pre}${i}`, 'Normal'));
    const p1 = makePlayer('p1', { deck: mk('d1-', 3, 'p1'), hand: mk('h1-', 3, 'p1'), lifeDeck: mk('l1-', 3, 'p1') as never });
    const p2 = makePlayer('p2', { deck: mk('d2-', 3, 'p2'), hand: mk('h2-', 8, 'p2'), lifeDeck: mk('l2-', 3, 'p2') as never });
    const canonical = makeState(p1, p2);
    canonical.currentTurnPlayerIndex = 1; canonical.currentPhase = 'END'; canonical.stateRevision = 5;
    const guestView = structuredClone(redactLifeCardsForViewer(canonical, "p2"));
    const pending = beginEndPhaseDiscard(guestView, 'p2');
    expect(pending.ok).toBe(true);
    expect(isLegalGameStateSync(canonical, pending.state, 'p2')).toBe(true);
    const restored = restoreHiddenZonesFromCanonical(pending.state, canonical, 'p2');
    const cmd = { playerId: 'p2', commandId: 'c', expectedRevision: pending.state.stateRevision!, selectedInstanceIds: ['h2-0'] };
    expect(isEndPhaseDiscardCommandCurrent(restored, cmd, 'p2')).toBe(true);
    expect(discardToHandLimit(restored, 'p2', cmd.selectedInstanceIds, cmd.expectedRevision, 'c').ok).toBe(true);
  });
});
