import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Card, CardInstance, GameState, ReactionTriggerType } from '../src/engine/types';
import { openReactionWindow } from '../src/engine/reactionEngine';
import { describeChainEntry, describeReactionTrigger } from '../src/engine/reactionPresentation';

const catalog = JSON.parse(readFileSync(new URL('../cards_clean.json', import.meta.url), 'utf8')) as Card[];

function deckCard(printId: string): Card {
  const card = catalog.find(entry => entry.printId === printId);
  expect(card, printId).toBeDefined();
  return card!;
}

function inst(instanceId: string, playerId: string, card: Card): CardInstance {
  return {
    instanceId,
    card,
    ownerId: playerId,
    originalOwnerId: playerId,
    controllerId: playerId,
    isRested: false,
    isFaceUp: true,
    attachedInstances: [],
    layerModifiers: []
  };
}

function baseState(): GameState {
  const mkPlayer = (id: string, name: string) => ({
    id,
    name,
    deck: [],
    hand: [],
    lifeDeck: [],
    avatarZone: [],
    constructZone: [],
    magicZone: [],
    hell: [],
    darkDimension: [],
    removedFromGame: [],
    isCritical: false,
    usedMagicTypesThisTurn: new Set<import('../src/engine/types').MagicSubtype>(),
    reactMagicBudget: { ownTurnRemaining: 1, opponentTurnRemaining: 1 },
    hasPerformedDrawPhase: false,
    hasSummonedThisTurn: false,
    hasConstructedThisTurn: false,
    usedOncePerTurnKeys: []
  });
  return {
    id: 'rw-ui-test',
    mode: 'DUEL',
    playerOrder: ['p1', 'p2'],
    currentTurnPlayerIndex: 0,
    currentPhase: 'BATTLE',
    turnNumber: 1,
    roundNumber: 1,
    players: { p1: mkPlayer('p1', 'ผู้เล่น 1'), p2: mkPlayer('p2', 'คู่แข่ง') },
    landMagicZone: null,
    activeModifiers: [],
    eventLog: [],
    gameEvents: [],
    stateRevision: 1,
    ruleMode: 'AUTO_STRICT'
  };
}

describe('ReactionWindowBanner copy & ATTACK_DECLARED opponent priority', () => {
  it('translates every ReactionTriggerType into clean Thai with zero raw enum tokens', () => {
    const state = baseState();
    const types: ReactionTriggerType[] = [
      'ATTACK_DECLARED',
      'AVATAR_TARGETED',
      'COMBAT_STARTED',
      'LIFE_ATTACK',
      'AVATAR_SUMMONED',
      'CONSTRUCT_BUILT',
      'MAGIC_PLAYED',
      'ABILITY_USED',
      'AVATAR_WOULD_BE_DESTROYED',
      'AVATAR_DESTROYED',
      'BEFORE_PHASE_CHANGE',
      'TRIGGER_QUEUED'
    ];
    for (const type of types) {
      const pres = describeReactionTrigger(
        { type, actorId: 'p1', sourceCardName: 'พญายม', targetCardName: 'พญายม', nextPhase: 'BATTLE' },
        state,
        'p2'
      );
      expect(pres.badge).not.toContain('_');
      expect(pres.headline).not.toContain(type);
      expect(pres.badge.length).toBeGreaterThan(2);
      expect(pres.headline.length).toBeGreaterThan(4);
    }
  });

  it('resolves TRIGGER_ABILITY chain entries to real card names instead of raw triggerId', () => {
    const s0 = baseState();
    const jack = inst('jack-1', 'p1', deckCard('BT02-012'));
    const state: GameState = {
      ...s0,
      players: { ...s0.players, p1: { ...s0.players.p1, avatarZone: [jack] } }
    };
    const desc = describeChainEntry(
      {
        entryType: 'TRIGGER_ABILITY',
        sourceCardId: jack.instanceId,
        controllerId: 'p1',
        triggerId: 'jack-1:jack-1:trigger:0',
        effects: [],
        eventId: 'ev-1',
        respondedTo: { type: 'AVATAR_SUMMONED', actorId: 'p1', targetInstanceId: jack.instanceId }
      },
      state
    );
    expect(desc.cardName).toBe(jack.card.name);
    expect(desc.cardName).not.toContain('trigger:');
    expect(desc.kindLabel).toBe('อัตโนมัติ');
  });

  it('opens ATTACK_DECLARED Reaction Window with opponent priority when forceOpen or opponent has โล่มนุษย์', () => {
    const s0 = baseState();
    const attacker = inst('p1-atk', 'p1', deckCard('KD02-012'));
    const bodyguard = inst('p2-bg', 'p2', {
      ...deckCard('KD02-010'),
      mainEffect: 'โล่มนุษย์'
    });
    const stateWithBg: GameState = {
      ...s0,
      players: {
        ...s0.players,
        p1: { ...s0.players.p1, avatarZone: [attacker] },
        p2: { ...s0.players.p2, avatarZone: [bodyguard] }
      }
    };
    const rwBg = openReactionWindow(stateWithBg, {
      type: 'ATTACK_DECLARED',
      actorId: 'p1',
      sourceInstanceId: attacker.instanceId,
      targetInstanceId: attacker.instanceId,
      sourceCardName: attacker.card.name
    });
    expect(rwBg.reactionWindow).toBeDefined();
    expect(rwBg.reactionWindow?.priorityPlayerId).toBe('p2');

    // Even without React/Bodyguard, forceOpen opens ATTACK_DECLARED for opponent reaction (PvP / attack step 1)
    const stateEmpty: GameState = {
      ...s0,
      players: { ...s0.players, p1: { ...s0.players.p1, avatarZone: [attacker] } }
    };
    const rwForced = openReactionWindow(
      stateEmpty,
      {
        type: 'ATTACK_DECLARED',
        actorId: 'p1',
        sourceInstanceId: attacker.instanceId,
        targetInstanceId: attacker.instanceId,
        sourceCardName: attacker.card.name
      },
      { type: 'START_ATTACK', actorId: 'p1', sourceCard: attacker },
      { forceOpen: true }
    );
    expect(rwForced.reactionWindow).toBeDefined();
    expect(rwForced.reactionWindow?.priorityPlayerId).toBe('p2');
  });
});
