import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Card, CardInstance, GameState, PlayerState } from '../src/engine/types';
import { transferLayerFourModifiers } from '../src/engine/abilityEngine';
import { abortCombatIfParticipantsMissing } from '../src/engine/combatEngine';
import {
  confirmAttackTarget,
  declareAttack,
  resolveDeclaredBattle
} from '../src/engine/combatKeywords';
import { recomputeContinuousEffects } from '../src/engine/continuousEffects';
import { resolveEffectPlan } from '../src/engine/effectResolver';
import { calculateNetPower } from '../src/engine/layers';
import { passReactionPriority } from '../src/engine/reactionEngine';
import { finishEndPhaseTurn, transitionGamePhase } from '../src/engine/turnEngine';

function closeReactionWindowIfOpen(initialState: GameState): GameState {
  let current = initialState;
  let guard = 0;
  while (current.reactionWindow && guard < 6) {
    guard += 1;
    const passed = passReactionPriority(current, current.reactionWindow.priorityPlayerId);
    if (!passed.ok) break;
    current = passed.state;
  }
  return current;
}

const REAL_CARD_DB = JSON.parse(
  readFileSync(new URL('../cards_clean.json', import.meta.url), 'utf8')
) as Card[];

function getRealCard(printId: string): Card {
  const card = REAL_CARD_DB.find(item => item.printId === printId);
  if (!card) throw new Error(`Missing card in cards_clean.json: ${printId}`);
  return structuredClone(card);
}

function makeInstance(
  printId: string,
  instanceId: string,
  ownerId: string,
  controllerId = ownerId,
  overrides: Partial<CardInstance> = {}
): CardInstance {
  return {
    instanceId,
    card: getRealCard(printId),
    ownerId,
    controllerId,
    isFaceUp: true,
    isRested: false,
    attachedInstances: [],
    layerModifiers: [],
    ...overrides
  };
}

function makeBlankPlayer(id: string, name: string): PlayerState {
  return {
    id,
    name,
    isAi: false,
    hand: [],
    deck: [],
    lifeDeck: [],
    hell: [],
    darkDimension: [],
    avatarZone: [],
    constructZone: [],
    magicZone: [],
    usedMagicTypesThisTurn: new Set(),
    summonCountThisTurn: 0
  };
}

function makeState(overrides: Partial<GameState> = {}): GameState {
  return {
    id: 'test-battle-buff-duration',
    mode: 'DUEL',
    turnNumber: 3,
    currentTurnPlayerIndex: 0,
    playerOrder: ['p1', 'p2'],
    currentPhase: 'BATTLE',
    players: {
      p1: makeBlankPlayer('p1', 'Player 1'),
      p2: makeBlankPlayer('p2', 'Player 2')
    },
    eventLog: [],
    stateRevision: 1,
    processedCommandIds: [],
    triggerUsage: [],
    ...overrides
  };
}

function findAvatar(state: GameState, instanceId: string): CardInstance | undefined {
  for (const player of Object.values(state.players)) {
    const found = player.avatarZone.find(card => card.instanceId === instanceId);
    if (found) return found;
  }
  return undefined;
}

describe('END_OF_BATTLE ("จนจบการต่อสู้นั้น") power buff duration & BT08-010 root-cause fix', () => {
  it('transferLayerFourModifiers drops END_OF_BATTLE modifiers instead of promoting them to permanent Layer 1', () => {
    const sirNat = makeInstance('BT08-010', 'nat-1', 'p1', 'p1', {
      layerModifiers: [
        {
          layer: 4,
          powerMod: 3,
          sourceCardId: 'bt08-010:nat-1:purple-1',
          expiresAt: 'END_OF_BATTLE'
        },
        {
          layer: 4,
          powerMod: 2,
          sourceCardId: 'turn-buff',
          expiresAt: 'END_OF_TURN'
        }
      ]
    });
    const state = makeState({
      players: {
        p1: { ...makeBlankPlayer('p1', 'Player 1'), avatarZone: [sirNat] },
        p2: makeBlankPlayer('p2', 'Player 2')
      }
    });

    const transferred = transferLayerFourModifiers(state);
    const updated = findAvatar(transferred, 'nat-1')!;
    expect(updated.layerModifiers.some(mod => mod.expiresAt === 'END_OF_BATTLE')).toBe(false);
    expect(updated.layerModifiers).toEqual([
      {
        layer: 1,
        powerMod: 2,
        sourceCardId: 'turn-buff',
        expiresAt: 'END_OF_TURN'
      }
    ]);
    expect(calculateNetPower(updated)).toBe(6);
  });

  it('grants BT08-010 +3 POWER during combat vs Purple Avatar (4 -> 7) and reverts to 4 immediately on battle end without stacking', () => {
    const sirNat = makeInstance('BT08-010', 'nat-1', 'p1');
    const purple1 = makeInstance('SD03-001', 'purple-1', 'p2');
    const purple2 = makeInstance('SD03-008', 'purple-2', 'p2');

    let state = recomputeContinuousEffects(
      makeState({
        players: {
          p1: { ...makeBlankPlayer('p1', 'Player 1'), avatarZone: [sirNat] },
          p2: { ...makeBlankPlayer('p2', 'Player 2'), avatarZone: [purple1, purple2] }
        }
      })
    );

    expect(calculateNetPower(findAvatar(state, 'nat-1')!)).toBe(4);

    // Battle 1: BT08-010 (Power 4) attacks SD03-001 (Purple, Power 5) -> becomes 7 and wins
    const step1 = declareAttack(state, 'nat-1');
    expect(step1).not.toBeNull();
    if (!step1) return;

    const step3 = confirmAttackTarget(step1, {
      type: 'AVATAR',
      playerId: 'p2',
      instanceId: 'purple-1'
    });
    expect(step3.ok).toBe(true);
    if (!step3.ok) return;

    const natDuringBattle1 = findAvatar(step3.state, 'nat-1')!;
    expect(calculateNetPower(natDuringBattle1)).toBe(7);
    expect(
      natDuringBattle1.layerModifiers.filter(mod => mod.expiresAt === 'END_OF_BATTLE')
    ).toHaveLength(1);

    const readyBattle1 = closeReactionWindowIfOpen(step3.state);
    expect(calculateNetPower(findAvatar(readyBattle1, 'nat-1')!)).toBe(7);

    const afterBattle1 = resolveDeclaredBattle(readyBattle1);
    expect(afterBattle1.ok).toBe(true);
    if (!afterBattle1.ok) return;

    expect(findAvatar(afterBattle1.state, 'purple-1')).toBeUndefined();
    expect(afterBattle1.state.players.p2.hell.some(c => c.instanceId === 'purple-1')).toBe(true);

    const natAfterBattle1 = findAvatar(afterBattle1.state, 'nat-1')!;
    expect(calculateNetPower(natAfterBattle1)).toBe(4);
    expect(natAfterBattle1.layerModifiers.filter(mod => mod.expiresAt === 'END_OF_BATTLE')).toHaveLength(0);
    expect(natAfterBattle1.layerModifiers.filter(mod => mod.layer === 1 && !mod.expiresAt)).toHaveLength(0);

    // Unrest BT08-010 for a second battle and confirm it gets +3 (7), NOT +6 (10) or +9 (13)
    const readyForBattle2: GameState = {
      ...afterBattle1.state,
      players: {
        ...afterBattle1.state.players,
        p1: {
          ...afterBattle1.state.players.p1,
          avatarZone: afterBattle1.state.players.p1.avatarZone.map(card =>
            card.instanceId === 'nat-1' ? { ...card, isRested: false } : card
          )
        }
      }
    };

    const step1b = declareAttack(readyForBattle2, 'nat-1');
    expect(step1b).not.toBeNull();
    if (!step1b) return;

    const step3b = confirmAttackTarget(step1b, {
      type: 'AVATAR',
      playerId: 'p2',
      instanceId: 'purple-2'
    });
    expect(step3b.ok).toBe(true);
    if (!step3b.ok) return;

    const readyBattle2 = closeReactionWindowIfOpen(step3b.state);
    expect(calculateNetPower(findAvatar(readyBattle2, 'nat-1')!)).toBe(7);

    const afterBattle2 = resolveDeclaredBattle(readyBattle2);
    expect(afterBattle2.ok).toBe(true);
    if (!afterBattle2.ok) return;

    const natAfterBattle2 = findAvatar(afterBattle2.state, 'nat-1')!;
    expect(calculateNetPower(natAfterBattle2)).toBe(4);
    expect(natAfterBattle2.layerModifiers.filter(mod => mod.expiresAt === 'END_OF_BATTLE')).toHaveLength(0);
    expect(natAfterBattle2.layerModifiers.filter(mod => mod.layer === 1 && !mod.expiresAt)).toHaveLength(0);
  });

  it('grants BT08-010 +3 POWER when defending against a Purple Avatar (4 -> 7) and reverts to 4 after battle', () => {
    const sirNat = makeInstance('BT08-010', 'nat-1', 'p2');
    const purpleAttacker = makeInstance('SD03-001', 'purple-attacker', 'p1');

    const state = recomputeContinuousEffects(
      makeState({
        currentTurnPlayerIndex: 0,
        players: {
          p1: { ...makeBlankPlayer('p1', 'Player 1'), avatarZone: [purpleAttacker] },
          p2: { ...makeBlankPlayer('p2', 'Player 2'), avatarZone: [sirNat] }
        }
      })
    );

    const declared = declareAttack(state, 'purple-attacker');
    expect(declared).not.toBeNull();
    if (!declared) return;

    const confirmed = confirmAttackTarget(declared, {
      type: 'AVATAR',
      playerId: 'p2',
      instanceId: 'nat-1'
    });
    expect(confirmed.ok).toBe(true);
    if (!confirmed.ok) return;

    expect(calculateNetPower(findAvatar(confirmed.state, 'nat-1')!)).toBe(7);

    const resolved = resolveDeclaredBattle(confirmed.state);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;

    // Purple attacker (Power 5) loses to defending BT08-010 (Power 7), and BT08-010 reverts to 4
    expect(findAvatar(resolved.state, 'purple-attacker')).toBeUndefined();
    const natAfter = findAvatar(resolved.state, 'nat-1')!;
    expect(calculateNetPower(natAfter)).toBe(4);
    expect(natAfter.layerModifiers.filter(mod => mod.expiresAt === 'END_OF_BATTLE')).toHaveLength(0);
    expect(natAfter.layerModifiers.filter(mod => mod.layer === 1 && !mod.expiresAt)).toHaveLength(0);
  });

  it('never leaks BT08-010 battle +3 buff onto friendly Avatars (including BT11-033 Lertik)', () => {
    const bt11064 = makeInstance('BT11-064', 'equip-64', 'p1');
    const sirNat = makeInstance('BT08-010', 'nat-1', 'p1', 'p1', {
      attachedInstances: [bt11064]
    });
    const lertik = makeInstance('BT11-033', 'lertik-1', 'p1');
    const vanillaAlly = makeInstance('SD01-008', 'ally-1', 'p1');
    const purpleEnemy = makeInstance('SD03-001', 'purple-1', 'p2');

    const state = recomputeContinuousEffects(
      makeState({
        players: {
          p1: { ...makeBlankPlayer('p1', 'Player 1'), avatarZone: [sirNat, lertik, vanillaAlly] },
          p2: { ...makeBlankPlayer('p2', 'Player 2'), avatarZone: [purpleEnemy] }
        }
      })
    );

    // BT11-033 (base 3) gets +2 from BT08-010 Lertik aura and +1 from equipped BT11-064 ("อัศวินตลิ่งชัน") = 6
    expect(calculateNetPower(findAvatar(state, 'lertik-1')!)).toBe(6);
    expect(calculateNetPower(findAvatar(state, 'ally-1')!)).toBe(4);

    const step1 = declareAttack(state, 'nat-1');
    expect(step1).not.toBeNull();
    if (!step1) return;

    const step3 = confirmAttackTarget(step1, {
      type: 'AVATAR',
      playerId: 'p2',
      instanceId: 'purple-1'
    });
    expect(step3.ok).toBe(true);
    if (!step3.ok) return;

    expect(calculateNetPower(findAvatar(step3.state, 'nat-1')!)).toBe(7);
    expect(calculateNetPower(findAvatar(step3.state, 'lertik-1')!)).toBe(6);
    expect(calculateNetPower(findAvatar(step3.state, 'ally-1')!)).toBe(4);

    const after = resolveDeclaredBattle(closeReactionWindowIfOpen(step3.state));
    expect(after.ok).toBe(true);
    if (!after.ok) return;

    expect(calculateNetPower(findAvatar(after.state, 'nat-1')!)).toBe(4);
    expect(calculateNetPower(findAvatar(after.state, 'lertik-1')!)).toBe(6);
    expect(calculateNetPower(findAvatar(after.state, 'ally-1')!)).toBe(4);
  });

  it('clears END_OF_BATTLE buffs on canceled/aborted combat and phase/turn transitions, and adds +0 vs non-Purple', () => {
    const sirNat = makeInstance('BT08-010', 'nat-1', 'p1');
    const redEnemy = makeInstance('SD01-008', 'red-1', 'p2');
    const purpleEnemy = makeInstance('SD03-008', 'purple-1', 'p2');

    const baseState = recomputeContinuousEffects(
      makeState({
        players: {
          p1: { ...makeBlankPlayer('p1', 'Player 1'), avatarZone: [sirNat] },
          p2: { ...makeBlankPlayer('p2', 'Player 2'), avatarZone: [redEnemy, purpleEnemy] }
        }
      })
    );

    // Non-Purple battle adds +0
    const vsRedStep1 = declareAttack(baseState, 'nat-1');
    expect(vsRedStep1).not.toBeNull();
    if (!vsRedStep1) return;
    const vsRedStep3 = confirmAttackTarget(vsRedStep1, {
      type: 'AVATAR',
      playerId: 'p2',
      instanceId: 'red-1'
    });
    expect(vsRedStep3.ok).toBe(true);
    if (!vsRedStep3.ok) return;
    expect(calculateNetPower(findAvatar(closeReactionWindowIfOpen(vsRedStep3.state), 'nat-1')!)).toBe(4);

    // Cancel attack clears battleContext & END_OF_BATTLE modifiers
    const vsPurpleStep1 = declareAttack(baseState, 'nat-1');
    expect(vsPurpleStep1).not.toBeNull();
    if (!vsPurpleStep1) return;
    const vsPurpleStep3 = confirmAttackTarget(vsPurpleStep1, {
      type: 'AVATAR',
      playerId: 'p2',
      instanceId: 'purple-1'
    });
    expect(vsPurpleStep3.ok).toBe(true);
    if (!vsPurpleStep3.ok) return;
    expect(calculateNetPower(findAvatar(vsPurpleStep3.state, 'nat-1')!)).toBe(7);

    const canceled = resolveEffectPlan(vsPurpleStep3.state, {
      actorId: 'p2',
      sourceInstanceId: 'react-cancel',
      effects: [{ kind: 'cancel_attack' }]
    });
    expect(canceled.ok).toBe(true);
    expect(canceled.state.battleContext).toBeUndefined();
    expect(calculateNetPower(findAvatar(canceled.state, 'nat-1')!)).toBe(4);

    // Aborted combat when target leaves field clears END_OF_BATTLE modifiers
    const missingTargetState: GameState = {
      ...vsPurpleStep3.state,
      players: {
        ...vsPurpleStep3.state.players,
        p2: {
          ...vsPurpleStep3.state.players.p2,
          avatarZone: vsPurpleStep3.state.players.p2.avatarZone.filter(c => c.instanceId !== 'purple-1')
        }
      }
    };
    const aborted = abortCombatIfParticipantsMissing(missingTargetState);
    expect(aborted.battleContext).toBeUndefined();
    expect(calculateNetPower(findAvatar(aborted, 'nat-1')!)).toBe(4);

    // Defensive cleanup on transitionGamePhase & finishEndPhaseTurn clears any dangling END_OF_BATTLE buff
    const danglingState: GameState = {
      ...baseState,
      players: {
        ...baseState.players,
        p1: {
          ...baseState.players.p1,
          avatarZone: [
            makeInstance('BT08-010', 'nat-1', 'p1', 'p1', {
              layerModifiers: [
                {
                  layer: 4,
                  powerMod: 3,
                  sourceCardId: 'dangling-battle',
                  expiresAt: 'END_OF_BATTLE'
                }
              ]
            })
          ]
        }
      }
    };
    const afterEndPhase = transitionGamePhase(danglingState, 'p1', 'END');
    expect(calculateNetPower(findAvatar(afterEndPhase, 'nat-1')!)).toBe(4);

    const afterTurnEnd = finishEndPhaseTurn({ ...danglingState, currentPhase: 'END' });
    expect(calculateNetPower(findAvatar(afterTurnEnd, 'nat-1')!)).toBe(4);
  });
});
