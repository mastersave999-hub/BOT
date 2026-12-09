import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Card, CardInstance, GameState, PlayerState } from '../src/engine/types';
import { activateRegisteredCardTextAbility, parseCardText } from '../src/engine/cardTextAdapter';
import { avatarHasKeyword } from '../src/engine/abilityEngine';
import { confirmAttackTarget, declareAttack, resolveDeclaredBattle } from '../src/engine/combatKeywords';
import { recomputeContinuousEffects } from '../src/engine/continuousEffects';
import { resolveEffectPlan } from '../src/engine/effectResolver';
import { moveCardBetweenZones, validateAvatarSummonRules, validateMagicPlay } from '../src/engine/gameRules';
import { classifyCard } from '../src/engine/hybridMode';
import { calculateNetPower } from '../src/engine/layers';
import { deriveLegalActivatedAbilities } from '../src/engine/legalActions';
import { resolveModalChoice } from '../src/engine/modalChoice';
import {
  decodeNetMessage,
  encodeNetMessage,
  isDestructionReplacementCommandCurrent,
  isModalChoiceCommandCurrent,
  redactLifeCardsForViewer
} from '../src/engine/multiplayer';
import {
  findBt12065Candidates,
  getReactionEligibility,
  openAvatarSummonedWindowForNewAvatars,
  openReactionWindow,
  passReactionPriority,
  queueReactionCard
} from '../src/engine/reactionEngine';
import { resolveDestructionReplacement } from '../src/engine/replacement';
import { EffectCache, InMemoryLruEffectCacheStore } from '../src/engine/ai/effectCache';
import { listAutoVerifiedPrintIds, VERIFIED_AI_CARD_REGISTRY } from '../src/engine/ai/executionMode';
import { listVerifiedStaticAstPrintIds, resolveCardUiExecutionStatus, VERIFIED_STATIC_AST_REGISTRY } from '../src/engine/ai/verifiedStaticAsts';
import { runAiTurnStep } from '../src/engine/ai/aiDriver';

const REAL_CARD_DB = JSON.parse(
  readFileSync(new URL('../cards_clean.json', import.meta.url), 'utf8')
) as Card[];

function getRealCard(printId: string): Card {
  const card = REAL_CARD_DB.find(item => item.printId === printId);
  if (!card) throw new Error(`Missing card in cards_clean.json: ${printId}`);
  return structuredClone(card);
}

function makeInstance(
  card: Card,
  instanceId: string,
  ownerId = 'p1',
  controllerId = ownerId,
  overrides: Partial<CardInstance> = {}
): CardInstance {
  return {
    instanceId,
    card: structuredClone(card),
    ownerId,
    controllerId,
    isFaceUp: true,
    isRested: false,
    attachedInstances: [],
    layerModifiers: [],
    ...overrides
  };
}

function makeBlankPlayer(id: string, name: string, overrides: Partial<PlayerState> = {}): PlayerState {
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
    reactMagicBudget: { ownTurnRemaining: 1, opponentTurnRemaining: 1 },
    summonCountThisTurn: 0,
    ...overrides
  };
}

function makeState(overrides: Partial<GameState> = {}): GameState {
  return {
    id: 'test-phase13-4b',
    mode: 'DUEL',
    turnNumber: 2,
    currentTurnPlayerIndex: 0,
    playerOrder: ['p1', 'p2'],
    currentPhase: 'MAIN',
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

function collectAllInstanceIds(state: GameState): string[] {
  const ids: string[] = [];
  for (const player of Object.values(state.players)) {
    for (const zone of [player.hand, player.deck, player.lifeDeck, player.hell, player.darkDimension, player.avatarZone, player.constructZone, player.magicZone]) {
      for (const card of zone) {
        ids.push(card.instanceId);
        for (const att of card.attachedInstances) ids.push(att.instanceId);
      }
    }
    if (player.landMagicZone) ids.push(player.landMagicZone.instanceId);
  }
  return ids;
}

describe('Phase 13.4b — Freelance Remaining 5 Cards Certification (28/28 Auto 0ms)', () => {
  it('certifies all 5 target cards as Tier 1 VERIFIED_WORKING / ENGINE_VERIFIED with 0 AI calls and 81/81 registry parity', () => {
    const emptyCache = new EffectCache(new InMemoryLruEffectCacheStore(16));
    for (const printId of ['BT12-014', 'BT12-068', 'BT12-065', 'BT09-032', 'RM01-021']) {
      const card = getRealCard(printId);
      expect(parseCardText(card).status, `${printId} parse status`).toBe('PARSED_READY');
      expect(classifyCard(card).status, `${printId} classify status`).toBe('VERIFIED_WORKING');
      expect(resolveCardUiExecutionStatus(card, emptyCache).tier, `${printId} UI tier`).toBe('ENGINE_VERIFIED');
    }

    const aiIds = listAutoVerifiedPrintIds().sort();
    const staticIds = listVerifiedStaticAstPrintIds().sort();
    expect(aiIds).toHaveLength(81);
    expect(staticIds).toHaveLength(81);
    expect(Object.keys(VERIFIED_AI_CARD_REGISTRY)).toHaveLength(81);
    expect(Object.keys(VERIFIED_STATIC_AST_REGISTRY)).toHaveLength(81);
    expect(staticIds).toEqual(aiIds);
  });

  it('BT12-014 ฮิมไลน์: sets base POWER = 7 while equipped with Sacred Treasure, once-per-summon Hell equip replacement with optional wake, and respects blanking & playerMandated', () => {
    const himlein = makeInstance(getRealCard('BT12-014'), 'himlein-1', 'p1', 'p1', { isRested: true });
    const ascalon = makeInstance(getRealCard('BT12-068'), 'ascalon-1', 'p1');
    const ascalon2 = makeInstance(getRealCard('BT12-068'), 'ascalon-2', 'p1');

    // 1. Unequipped base POWER = 2
    let state = recomputeContinuousEffects(makeState({
      players: {
        p1: makeBlankPlayer('p1', 'P1', { avatarZone: [himlein], hell: [ascalon, ascalon2] }),
        p2: makeBlankPlayer('p2', 'P2')
      }
    }));
    expect(calculateNetPower(state.players.p1.avatarZone[0])).toBe(2);

    // 2. Effect destruction while unequipped opens EQUIP_FROM_HELL_REPLACEMENT
    const destroyAttempt = resolveEffectPlan(state, {
      actorId: 'p2',
      sourceCardType: 'Magic',
      effects: [{ kind: 'destroy_avatar', targetId: 'himlein-1' }]
    });
    expect(destroyAttempt.ok).toBe(true);
    expect(destroyAttempt.state.pendingDestructionReplacement?.targetCardId).toBe('himlein-1');
    expect(destroyAttempt.state.pendingDestructionReplacement?.candidates.some(c => c.action === 'EQUIP_FROM_HELL_REPLACEMENT')).toBe(true);

    // 3. Choose substitute with wakeTarget: false -> equips from Hell, stays rested, POWER becomes 7
    const replacedKeepRested = resolveDestructionReplacement(
      destroyAttempt.state,
      'p1',
      { choice: 'SUBSTITUTE', substituteInstanceId: 'ascalon-1', wakeTarget: false },
      destroyAttempt.state.pendingDestructionReplacement!.expectedRevision
    );
    expect(replacedKeepRested.ok).toBe(true);
    const savedRested = replacedKeepRested.state.players.p1.avatarZone.find(c => c.instanceId === 'himlein-1')!;
    expect(savedRested.isRested).toBe(true);
    expect(savedRested.attachedInstances.map(c => c.instanceId)).toEqual(['ascalon-1']);
    expect(savedRested.usedDestructionReplacementOncePerSummon).toBe(true);
    expect(calculateNetPower(savedRested)).toBe(7);

    // 4. Choose substitute with wakeTarget: true -> wakes Himlein + preserves unique instance invariant
    const replacedWake = resolveDestructionReplacement(
      destroyAttempt.state,
      'p1',
      { choice: 'SUBSTITUTE', substituteInstanceId: 'ascalon-1', wakeTarget: true },
      destroyAttempt.state.pendingDestructionReplacement!.expectedRevision
    );
    expect(replacedWake.ok).toBe(true);
    const savedWoken = replacedWake.state.players.p1.avatarZone.find(c => c.instanceId === 'himlein-1')!;
    expect(savedWoken.isRested).toBe(false);
    expect(calculateNetPower(savedWoken)).toBe(7);
    const allIds = collectAllInstanceIds(replacedWake.state);
    expect(new Set(allIds).size).toBe(allIds.length);
    expect(allIds).toHaveLength(3);

    // 5. Blanking drops base POWER back to 2
    const blanked = recomputeContinuousEffects({
      ...replacedWake.state,
      players: {
        ...replacedWake.state.players,
        p1: {
          ...replacedWake.state.players.p1,
          avatarZone: replacedWake.state.players.p1.avatarZone.map(c => ({ ...c, abilitiesBlankedUntilTurnNumber: 2 }))
        }
      }
    });
    expect(calculateNetPower(blanked.players.p1.avatarZone[0])).toBe(2);

    // 6. Negative: once-per-summon used -> even if unequipped again, cannot replace a 2nd time on same summon
    const strippedAfterUse: GameState = recomputeContinuousEffects({
      ...replacedWake.state,
      players: {
        ...replacedWake.state.players,
        p1: {
          ...replacedWake.state.players.p1,
          avatarZone: replacedWake.state.players.p1.avatarZone.map(c => ({ ...c, attachedInstances: [] })),
          hell: [...replacedWake.state.players.p1.hell, ascalon]
        }
      }
    });
    expect(calculateNetPower(strippedAfterUse.players.p1.avatarZone[0])).toBe(2);
    const secondDestroy = resolveEffectPlan(strippedAfterUse, {
      actorId: 'p2',
      sourceCardType: 'Magic',
      effects: [{ kind: 'destroy_avatar', targetId: 'himlein-1' }]
    });
    expect(secondDestroy.ok).toBe(true);
    expect(secondDestroy.state.pendingDestructionReplacement).toBeUndefined();
    expect(secondDestroy.state.players.p1.avatarZone).toHaveLength(0);
    expect(secondDestroy.state.players.p1.hell.some(c => c.instanceId === 'himlein-1')).toBe(true);

    // 7. Negative: playerMandated send-to-Hell bypasses destruction replacement
    const mandated = moveCardBetweenZones(state, {
      instanceId: 'himlein-1',
      actorId: 'p1',
      destination: 'hell',
      playerMandated: true
    });
    expect(mandated.ok).toBe(true);
    expect(mandated.state.pendingDestructionReplacement).toBeUndefined();
    expect(mandated.state.players.p1.avatarZone).toHaveLength(0);
  });

  it('BT12-068 สมบัติศักดิ์สิทธิ์ แอสคาลอน: grants Himlein +2 vs {Symbol นรก}, full {Symbol นรก} ability immunity, Deck return on host destruction, and max-2 control limit', () => {
    const ascalon1 = makeInstance(getRealCard('BT12-068'), 'asc-1', 'p1');
    const ascalon2 = makeInstance(getRealCard('BT12-068'), 'asc-2', 'p1');
    const ascalon3 = makeInstance(getRealCard('BT12-068'), 'asc-3', 'p1');
    const himlein = makeInstance(getRealCard('BT12-014'), 'himlein-1', 'p1', 'p1', { attachedInstances: [ascalon1] });
    const otherAvatar = makeInstance(getRealCard('BT12-015'), 'other-1', 'p1', 'p1', { attachedInstances: [ascalon2] });
    const hellAvatar = makeInstance({ ...getRealCard('BT12-053'), symbol: 'นรก', power: 8 }, 'hell-enemy', 'p2');
    const humanAvatar = makeInstance({ ...getRealCard('BT12-015'), symbol: 'คน', power: 5 }, 'human-enemy', 'p2');

    let state = recomputeContinuousEffects(makeState({
      currentPhase: 'BATTLE',
      players: {
        p1: makeBlankPlayer('p1', 'P1', { avatarZone: [himlein, otherAvatar], hand: [ascalon3], deck: [makeInstance(getRealCard('KD01-013'), 'd1', 'p1')] }),
        p2: makeBlankPlayer('p2', 'P2', { avatarZone: [hellAvatar, humanAvatar] })
      }
    }));

    // 1. Control limit: already controlling 2 Sacred Treasures -> 3rd blocked in validateMagicPlay
    expect(validateMagicPlay({ ...state, currentPhase: 'MAIN' }, 'p1', 'Modification', false, ascalon3)).toContain('สูงสุด 2 ใบ');

    // 2. Himlein has {Symbol นรก} immunity; non-Himlein with Ascalon does NOT
    const p1Himlein = state.players.p1.avatarZone.find(c => c.instanceId === 'himlein-1')!;
    const p1Other = state.players.p1.avatarZone.find(c => c.instanceId === 'other-1')!;
    expect(p1Himlein.immuneToCardSymbols).toContain('นรก');
    expect(p1Other.immuneToCardSymbols ?? []).not.toContain('นรก');

    // 3. {Symbol นรก} ability cannot destroy Himlein (targeted OR AOE), but destroys non-Himlein
    const hellTargeted = resolveEffectPlan(state, {
      actorId: 'p2',
      sourceCardType: 'Magic',
      sourceCardSymbol: 'นรก',
      effects: [{ kind: 'destroy_avatar', targetId: 'himlein-1' }]
    });
    expect(hellTargeted.state.players.p1.avatarZone.some(c => c.instanceId === 'himlein-1')).toBe(true);

    const hellAoe = resolveEffectPlan(state, {
      actorId: 'p2',
      sourceCardType: 'Avatar',
      sourceCardSymbol: 'นรก',
      effects: [{ kind: 'destroy_opponent_avatars', actorId: 'p2' }]
    });
    expect(hellAoe.state.players.p1.avatarZone.some(c => c.instanceId === 'himlein-1')).toBe(true);
    expect(hellAoe.state.players.p1.avatarZone.some(c => c.instanceId === 'other-1')).toBe(false);
    // Ascalon on destroyed non-Himlein returned to Deck instead of Hell!
    expect(hellAoe.state.players.p1.deck.some(c => c.instanceId === 'asc-2')).toBe(true);
    expect(hellAoe.state.players.p1.hell.some(c => c.instanceId === 'asc-2')).toBe(false);

    // 4. Combat vs {Symbol นรก}: Himlein (base 7 + Ascalon +2 = 9) beats POWER 8 Hell Avatar!
    const declared = declareAttack(state, 'himlein-1')!;
    const confirmed = confirmAttackTarget(declared, { type: 'AVATAR', playerId: 'p2', instanceId: 'hell-enemy' });
    expect(confirmed.ok).toBe(true);
    if (!confirmed.ok) return;
    const combatHimlein = confirmed.state.players.p1.avatarZone.find(c => c.instanceId === 'himlein-1')!;
    expect(calculateNetPower(combatHimlein)).toBe(9);
    const resolved = resolveDeclaredBattle(confirmed.state);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.state.players.p2.avatarZone.some(c => c.instanceId === 'hell-enemy')).toBe(false);
    expect(resolved.state.players.p1.avatarZone.some(c => c.instanceId === 'himlein-1')).toBe(true);

    // 5. Non-นรก destruction still destroys equipped Himlein, and Ascalon returns to Deck (not Hell)
    const nonHellDestroy = resolveEffectPlan(state, {
      actorId: 'p2',
      sourceCardType: 'Magic',
      sourceCardSymbol: 'จอมเวทย์',
      effects: [{ kind: 'destroy_avatar', targetId: 'himlein-1' }]
    });
    expect(nonHellDestroy.ok).toBe(true);
    expect(nonHellDestroy.state.players.p1.avatarZone.some(c => c.instanceId === 'himlein-1')).toBe(false);
    expect(nonHellDestroy.state.players.p1.deck.some(c => c.instanceId === 'asc-1')).toBe(true);
    expect(nonHellDestroy.state.players.p1.hell.some(c => c.instanceId === 'asc-1')).toBe(false);
  });

  it('BT12-065 ถ้าเป็นฮิมไลน์ก็คงทำแบบนี้: detaches {mod} from Himlein to Deck bottom and redirects attack onto Himlein', () => {
    const ascalon = makeInstance(getRealCard('BT12-068'), 'asc-1', 'p2');
    const himlein = makeInstance(getRealCard('BT12-014'), 'himlein-p2', 'p2', 'p2', { attachedInstances: [ascalon] });
    const ally = makeInstance(getRealCard('BT12-015'), 'ally-p2', 'p2');
    const reactCard = makeInstance(getRealCard('BT12-065'), 'react-065', 'p2');
    const attacker = makeInstance({ ...getRealCard('BT12-053'), power: 6 }, 'attacker-p1', 'p1');
    const p2DeckTop = makeInstance(getRealCard('KD01-013'), 'p2-d1', 'p2');

    let state = recomputeContinuousEffects(makeState({
      currentPhase: 'BATTLE',
      players: {
        p1: makeBlankPlayer('p1', 'P1', { avatarZone: [attacker] }),
        p2: makeBlankPlayer('p2', 'P2', { avatarZone: [himlein, ally], hand: [reactCard], deck: [p2DeckTop] })
      }
    }));

    // Negative: when Himlein itself is targeted, BT12-065 is NOT eligible
    const declaredSelf = declareAttack(state, 'attacker-p1')!;
    const confirmedSelf = confirmAttackTarget(declaredSelf, { type: 'AVATAR', playerId: 'p2', instanceId: 'himlein-p2' });
    expect(confirmedSelf.ok).toBe(true);
    if (!confirmedSelf.ok) return;
    const selfWindow = openReactionWindow(
      confirmedSelf.state,
      { type: 'AVATAR_TARGETED', actorId: 'p1', targetInstanceId: 'himlein-p2', targetCardName: himlein.card.name, sourceCardName: attacker.card.name },
      { type: 'RESOLVE_COMBAT', actorId: 'p1', sourceCard: attacker, targetPlayerId: 'p2', targetAvatarId: 'himlein-p2' }
    );
    expect(getReactionEligibility(selfWindow, 'p2', reactCard.card).eligible).toBe(false);

    // Positive: when ally (non-Himlein) is targeted, BT12-065 opens window, puts asc-1 on bottom of Deck, and redirects to Himlein
    const declaredAlly = declareAttack(state, 'attacker-p1')!;
    const confirmedAlly = confirmAttackTarget(declaredAlly, { type: 'AVATAR', playerId: 'p2', instanceId: 'ally-p2' });
    expect(confirmedAlly.ok).toBe(true);
    if (!confirmedAlly.ok) return;
    const win = openReactionWindow(
      confirmedAlly.state,
      { type: 'AVATAR_TARGETED', actorId: 'p1', targetInstanceId: 'ally-p2', targetCardName: ally.card.name, sourceCardName: attacker.card.name },
      { type: 'RESOLVE_COMBAT', actorId: 'p1', sourceCard: attacker, targetPlayerId: 'p2', targetAvatarId: 'ally-p2' }
    );
    expect(win.reactionWindow).toBeDefined();
    expect(getReactionEligibility(win, 'p2', reactCard.card).eligible).toBe(true);

    const candidates = findBt12065Candidates(win, 'p2');
    expect(candidates).toHaveLength(1);
    const queued = queueReactionCard(win, 'p2', 'react-065', candidates[0].himlein.instanceId, { costAttachmentId: candidates[0].mod.instanceId });
    expect(queued.ok).toBe(true);
    if (!queued.ok) return;
    // Detached {mod} is placed at bottom of p2's Deck immediately as cost
    expect(queued.state.players.p2.deck.map(c => c.instanceId)).toEqual(['p2-d1', 'asc-1']);
    expect(queued.state.players.p2.avatarZone.find(c => c.instanceId === 'himlein-p2')!.attachedInstances).toHaveLength(0);

    // Pass priority -> Chain resolves BT12-065 -> redirects battleContext & pendingAction to Himlein
    const pass1 = passReactionPriority(queued.state, 'p1');
    expect(pass1.ok).toBe(true);
    if (!pass1.ok) return;
    const pass2 = pass1.state.reactionWindow ? passReactionPriority(pass1.state, 'p2') : pass1;
    expect(pass2.ok).toBe(true);
    if (!pass2.ok) return;
    expect(pass2.state.battleContext?.targetInstanceId).toBe('himlein-p2');
    expect(pass2.pendingAction?.type).toBe('RESOLVE_COMBAT');
    if (pass2.pendingAction?.type === 'RESOLVE_COMBAT') {
      expect(pass2.pendingAction.targetAvatarId).toBe('himlein-p2');
    }
    const allIds = collectAllInstanceIds(pass2.state);
    expect(new Set(allIds).size).toBe(allIds.length);
  });

  it('BT09-032 วินดิโก้: blocks normal summon, triggers on opponent 3rd+ summon, opens opponent-side keep-1 wipe with Zero-Leak & playerMandated, and AI resolves without stalling', () => {
    const wendigo = makeInstance(getRealCard('BT09-032'), 'wendigo-1', 'p2');
    const oppAv1 = makeInstance({ ...getRealCard('BT12-015'), power: 4 }, 'opp-1', 'p1');
    const oppAv2 = makeInstance({ ...getRealCard('BT12-053'), power: 7 }, 'opp-2', 'p1', 'p1', {
      preventionShields: [{ id: 'shield-opp2', kind: 'DESTRUCTION', mode: 'AUTOMATIC', usesRemaining: 1 }]
    });
    const oppAv3 = makeInstance({ ...getRealCard('BT12-017'), power: 3 }, 'opp-3', 'p1');

    // 1. Normal summon from hand is blocked by # rule text
    const normalSummonState = makeState({
      currentTurnPlayerIndex: 1,
      players: {
        p1: makeBlankPlayer('p1', 'P1'),
        p2: makeBlankPlayer('p2', 'P2', { hand: [wendigo] })
      }
    });
    expect(validateAvatarSummonRules(normalSummonState, 'p2', wendigo)).toContain('ความสามารถของ');

    // 2. Negative: on opponent's 2nd summon, Wendigo cannot activate
    const secondSummonBase = makeState({
      players: {
        p1: makeBlankPlayer('p1', 'P1', { avatarZone: [oppAv1], summonedAvatarNamesThisTurn: [oppAv1.card.name] }),
        p2: makeBlankPlayer('p2', 'P2', { hand: [wendigo] })
      }
    });
    const afterSecond = {
      ...secondSummonBase,
      players: {
        ...secondSummonBase.players,
        p1: {
          ...secondSummonBase.players.p1,
          avatarZone: [oppAv1, oppAv2],
          summonedAvatarNamesThisTurn: [oppAv1.card.name, oppAv2.card.name]
        }
      }
    };
    const win2 = openAvatarSummonedWindowForNewAvatars(secondSummonBase, afterSecond);
    expect(win2.reactionWindow).toBeUndefined();
    expect(deriveLegalActivatedAbilities(win2, 'p2', wendigo, 'hand')[0].canActivate).toBe(false);

    // 3. Positive: on opponent's 3rd summon, window opens for p2 -> p2 activates Wendigo from hand
    const thirdSummonBase = afterSecond;
    const afterThird = {
      ...thirdSummonBase,
      players: {
        ...thirdSummonBase.players,
        p1: {
          ...thirdSummonBase.players.p1,
          avatarZone: [oppAv1, oppAv2, oppAv3],
          summonedAvatarNamesThisTurn: [oppAv1.card.name, oppAv2.card.name, oppAv3.card.name]
        }
      }
    };
    const win3 = openAvatarSummonedWindowForNewAvatars(thirdSummonBase, afterThird);
    expect(win3.reactionWindow?.priorityPlayerId).toBe('p2');
    const wendigoAbilities = deriveLegalActivatedAbilities(win3, 'p2', wendigo, 'hand');
    expect(wendigoAbilities[0].canActivate).toBe(true);

    const activated = activateRegisteredCardTextAbility(win3, 'wendigo-1', 0, { actorId: 'p2' });
    expect(activated.ok).toBe(true);
    expect(activated.state.players.p2.avatarZone.map(c => c.instanceId)).toEqual(['wendigo-1']);
    expect(activated.state.reactionWindow?.chain?.some(e => e.entryType === 'TRIGGER_ABILITY')).toBe(true);

    // Pass priority -> resolves bt09_032_wendigo_wipe -> opens BT09_032_KEEP_ONE modal for p1!
    const p1Pass = passReactionPriority(activated.state, 'p1');
    expect(p1Pass.ok).toBe(true);
    if (!p1Pass.ok) return;
    const p2Pass = p1Pass.state.reactionWindow ? passReactionPriority(p1Pass.state, 'p2') : p1Pass;
    expect(p2Pass.ok).toBe(true);
    if (!p2Pass.ok) return;

    const modalState = p2Pass.state;
    expect(modalState.pendingModalChoice?.kind).toBe('BT09_032_KEEP_ONE');
    expect(modalState.pendingModalChoice?.authorizedViewerId).toBe('p1');
    expect(modalState.pendingModalChoice?.options).toHaveLength(3);

    // Multiplayer Zero-Leak & auth checks
    const redactedForCaster = redactLifeCardsForViewer(modalState, 'p2');
    expect(redactedForCaster.pendingModalChoice?.commandId).toBeUndefined();
    expect(isModalChoiceCommandCurrent(modalState, {
      playerId: 'p2',
      commandId: 'spoof-1',
      expectedRevision: modalState.pendingModalChoice!.expectedRevision,
      selectedOptionIndex: 1
    }, 'p2')).toBe(false);

    // p1 chooses to keep opp-1 (index 1) -> opp-2 (even with DESTRUCTION shield!) and opp-3 go to Hell!
    const resolved = resolveModalChoice(modalState, 'p1', 1, modalState.pendingModalChoice!.expectedRevision, 'keep-opp1');
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.state.players.p1.avatarZone.map(c => c.instanceId)).toEqual(['opp-1']);
    expect(resolved.state.players.p1.hell.map(c => c.instanceId).sort()).toEqual(['opp-2', 'opp-3']);

    // AI non-stall check: if p1 is AI, AI keeps highest-POWER Avatar (opp-2, POWER 7) cleanly
    const aiModalState: GameState = {
      ...modalState,
      players: {
        ...modalState.players,
        p1: { ...modalState.players.p1, isAi: true }
      }
    };
    const aiStep = runAiTurnStep(aiModalState, 'p1');
    expect(aiStep.kind).toBe('APPLIED');
    expect(aiStep.state.pendingModalChoice).toBeUndefined();
    expect(aiStep.state.players.p1.avatarZone.map(c => c.instanceId)).toEqual(['opp-2']);
  });

  it('RM01-021 จ่ามะนาวแขนเหล็ก: parses both combat keywords, reacts to own Cost <= 3 Manao destruction (combat & effect), requires GEM when non-Critical, and is free when Critical', () => {
    const ironManao = makeInstance(getRealCard('RM01-021'), 'iron-manao', 'p1');
    expect(avatarHasKeyword(ironManao, 'โล่มนุษย์')).toBe(true);
    expect(avatarHasKeyword(ironManao, 'สามัคคี')).toBe(true);

    const smallManao = makeInstance({ ...getRealCard('BT12-017'), name: 'จ่ามะนาว', cost: 2, power: 2 }, 'small-manao', 'p1');
    const bigManao = makeInstance({ ...getRealCard('RM01-021'), name: 'จ่ามะนาวแขนเหล็ก', cost: 4, power: 5 }, 'big-manao', 'p1');
    const gemBlue2 = makeInstance({ ...getRealCard('BT12-015'), gem: 2, gemColor: 'ฟ้า' }, 'gem-b2', 'p1');
    const gemColorless2 = makeInstance({ ...getRealCard('KD02-016'), gem: 2, gemColor: 'ไร้สี' }, 'gem-c2', 'p1');

    // 1. Effect destruction of own Cost <= 3 "จ่ามะนาว" opens AVATAR_DESTROYED reaction window for p1
    const baseEffect = makeState({
      currentTurnPlayerIndex: 1,
      players: {
        p1: makeBlankPlayer('p1', 'P1', { avatarZone: [smallManao], hand: [ironManao, gemBlue2, gemColorless2], isCritical: false }),
        p2: makeBlankPlayer('p2', 'P2')
      }
    });
    const destroyed = resolveEffectPlan(baseEffect, {
      actorId: 'p2',
      sourceCardType: 'Magic',
      effects: [{ kind: 'destroy_avatar', targetId: 'small-manao' }]
    });
    expect(destroyed.ok).toBe(true);
    expect(destroyed.state.reactionWindow?.trigger.type).toBe('AVATAR_DESTROYED');
    expect(destroyed.state.reactionWindow?.priorityPlayerId).toBe('p1');

    // Non-Critical: legal ability demands rm01_021_gem_payment
    const nonCritAbilities = deriveLegalActivatedAbilities(destroyed.state, 'p1', ironManao, 'hand');
    expect(nonCritAbilities[0].canActivate).toBe(true);
    expect(nonCritAbilities[0].costSpec?.kind).toBe('rm01_021_gem_payment');

    // Negative: empty payment fails when not Critical
    const badPay = activateRegisteredCardTextAbility(destroyed.state, 'iron-manao', 0, { actorId: 'p1', costInstanceIds: [] });
    expect(badPay.ok).toBe(false);

    // Valid GEM payment (Blue 2 + Colorless 2 = 4 for Cost 4 Blue Avatar) succeeds
    const goodPay = activateRegisteredCardTextAbility(destroyed.state, 'iron-manao', 0, {
      actorId: 'p1',
      costInstanceIds: ['gem-b2', 'gem-c2']
    });
    expect(goodPay.ok).toBe(true);
    expect(goodPay.state.players.p1.avatarZone.map(c => c.instanceId)).toEqual(['iron-manao']);
    expect(goodPay.state.players.p1.hell.some(c => c.instanceId === 'gem-b2')).toBe(true);

    // 2. Critical: summons completely FREE with 0 payment cards!
    const critBase = makeState({
      currentTurnPlayerIndex: 1,
      players: {
        p1: makeBlankPlayer('p1', 'P1', { avatarZone: [smallManao], hand: [ironManao], isCritical: true }),
        p2: makeBlankPlayer('p2', 'P2')
      }
    });
    const critDestroyed = resolveEffectPlan(critBase, {
      actorId: 'p2',
      sourceCardType: 'Magic',
      effects: [{ kind: 'destroy_avatar', targetId: 'small-manao' }]
    });
    expect(critDestroyed.state.reactionWindow?.trigger.type).toBe('AVATAR_DESTROYED');
    const critAbilities = deriveLegalActivatedAbilities(critDestroyed.state, 'p1', ironManao, 'hand');
    expect(critAbilities[0].canActivate).toBe(true);
    expect(critAbilities[0].costSpec).toBeNull();
    const freeSummon = activateRegisteredCardTextAbility(critDestroyed.state, 'iron-manao', 0, { actorId: 'p1' });
    expect(freeSummon.ok).toBe(true);
    expect(freeSummon.state.players.p1.avatarZone.map(c => c.instanceId)).toEqual(['iron-manao']);

    // 3. Negative: Cost 4 "จ่ามะนาวแขนเหล็ก" destroyed does NOT trigger RM01-021
    const bigBase = makeState({
      currentTurnPlayerIndex: 1,
      players: {
        p1: makeBlankPlayer('p1', 'P1', { avatarZone: [bigManao], hand: [ironManao], isCritical: true }),
        p2: makeBlankPlayer('p2', 'P2')
      }
    });
    const bigDestroyed = resolveEffectPlan(bigBase, {
      actorId: 'p2',
      sourceCardType: 'Magic',
      effects: [{ kind: 'destroy_avatar', targetId: 'big-manao' }]
    });
    expect(bigDestroyed.state.reactionWindow).toBeUndefined();

    // 4. Combat destruction of own Cost <= 3 "จ่ามะนาว" opens AVATAR_DESTROYED_IN_BATTLE for RM01-021
    const strongAttacker = makeInstance({ ...getRealCard('BT12-053'), power: 6 }, 'atk-p2', 'p2');
    const combatBase = recomputeContinuousEffects(makeState({
      currentTurnPlayerIndex: 1,
      currentPhase: 'BATTLE',
      players: {
        p1: makeBlankPlayer('p1', 'P1', { avatarZone: [smallManao], hand: [ironManao], isCritical: true }),
        p2: makeBlankPlayer('p2', 'P2', { avatarZone: [strongAttacker] })
      }
    }));
    const atkDeclared = declareAttack(combatBase, 'atk-p2')!;
    const atkConfirmed = confirmAttackTarget(atkDeclared, { type: 'AVATAR', playerId: 'p1', instanceId: 'small-manao' });
    expect(atkConfirmed.ok).toBe(true);
    if (!atkConfirmed.ok) return;
    const combatResolved = resolveDeclaredBattle(atkConfirmed.state);
    expect(combatResolved.ok).toBe(true);
    if (!combatResolved.ok) return;
    expect(combatResolved.state.reactionWindow?.trigger.type).toBe('AVATAR_DESTROYED_IN_BATTLE');
    const combatAbilities = deriveLegalActivatedAbilities(combatResolved.state, 'p1', ironManao, 'hand');
    expect(combatAbilities[0].canActivate).toBe(true);
    const combatSummon = activateRegisteredCardTextAbility(combatResolved.state, 'iron-manao', 0, { actorId: 'p1' });
    expect(combatSummon.ok).toBe(true);
    expect(combatSummon.state.players.p1.avatarZone.map(c => c.instanceId)).toEqual(['iron-manao']);
  });

  it('validates new multiplayer command shapes (REACTION_COMMAND ACTIVATE_ABILITY / costAttachmentId and DESTRUCTION_REPLACEMENT_COMMAND wakeTarget)', () => {
    const reactPlay = decodeNetMessage(encodeNetMessage({
      type: 'REACTION_COMMAND',
      command: {
        kind: 'PLAY',
        playerId: 'p2',
        windowId: 'rw-1',
        expectedRevision: 1,
        cardInstanceId: 'react-065',
        targetInstanceId: 'himlein-1',
        costAttachmentId: 'asc-1'
      }
    }));
    expect(reactPlay?.type).toBe('REACTION_COMMAND');

    const reactActivate = decodeNetMessage(encodeNetMessage({
      type: 'REACTION_COMMAND',
      command: {
        kind: 'ACTIVATE_ABILITY',
        playerId: 'p2',
        windowId: 'rw-1',
        expectedRevision: 1,
        commandId: 'cmd-w-1',
        cardInstanceId: 'wendigo-1',
        abilityIndex: 0,
        costInstanceIds: []
      }
    }));
    expect(reactActivate?.type).toBe('REACTION_COMMAND');

    const replMsg = decodeNetMessage(encodeNetMessage({
      type: 'DESTRUCTION_REPLACEMENT_COMMAND',
      command: {
        kind: 'USE_DESTRUCTION_REPLACEMENT',
        playerId: 'p1',
        commandId: 'cmd-r-1',
        expectedRevision: 2,
        substituteInstanceId: 'asc-1',
        wakeTarget: false
      }
    }));
    expect(replMsg?.type).toBe('DESTRUCTION_REPLACEMENT_COMMAND');

    const replState = makeState({
      stateRevision: 2,
      pendingDestructionReplacement: {
        decisionPlayerId: 'p1',
        targetOwnerId: 'p1',
        targetCardId: 'himlein-1',
        actorId: 'p2',
        destination: 'hell',
        cause: 'EFFECT',
        expectedRevision: 2,
        candidates: [{
          action: 'EQUIP_FROM_HELL_REPLACEMENT',
          substituteInstanceId: 'asc-1',
          sourceZone: 'hell',
          label: 'สวมใส่จากนรก'
        }]
      }
    });
    expect(isDestructionReplacementCommandCurrent(replState, {
      kind: 'USE_DESTRUCTION_REPLACEMENT',
      playerId: 'p1',
      commandId: 'cmd-r-1',
      expectedRevision: 2,
      substituteInstanceId: 'asc-1',
      wakeTarget: false
    }, 'p1')).toBe(true);
  });
});
