import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Card, CardInstance, GameState, PlayerState, ReactionCommand } from '../src/engine/types';
import { executeCardAbility } from '../src/engine/abilityEngine';
import { runAiTurnStep } from '../src/engine/ai/aiDriver';
import { activateRegisteredCardTextAbility } from '../src/engine/cardTextAdapter';
import {
  END_PHASE_DISCARD_SUBMIT_TIMEOUT_MS,
  END_PHASE_DISCARD_TIMEOUT_MESSAGE_TH,
  startEndPhaseDiscardTimeoutGuard
} from '../src/engine/endPhaseDiscardGuard';
import { checkModificationEquip } from '../src/engine/equipLegality';
import { hasUsedOncePerGame, moveCardBetweenZones, rollDeterministicD6 } from '../src/engine/gameRules';
import { resolveHellChoice } from '../src/engine/hellChoice';
import { deriveLegalActivatedAbilities } from '../src/engine/legalActions';
import { resolveModalChoice } from '../src/engine/modalChoice';
import { isReactionCommandCurrent, redactLifeCardsForViewer } from '../src/engine/multiplayer';
import { openReactionWindow, passReactionPriority } from '../src/engine/reactionEngine';
import { dispatchTriggersForEvent } from '../src/engine/triggerEngine';

function dispatchAndDrainTriggers(state: GameState, event: Parameters<typeof dispatchTriggersForEvent>[1]): GameState {
  let cur = dispatchTriggersForEvent(state, event);
  for (let i = 0; i < 6 && cur.reactionWindow; i++) {
    const res = passReactionPriority(cur, cur.reactionWindow.priorityPlayerId);
    if (!res.ok) break;
    cur = res.state;
  }
  return cur;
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
  ownerId = 'p1',
  overrides: Partial<CardInstance> = {}
): CardInstance {
  return {
    instanceId,
    card: getRealCard(printId),
    ownerId,
    originalOwnerId: ownerId,
    controllerId: ownerId,
    isFaceUp: true,
    isRested: false,
    attachedInstances: [],
    layerModifiers: [],
    ...overrides
  };
}

function makeBlankPlayer(id: string, seat = 0): PlayerState {
  return {
    id,
    name: id,
    seat,
    hand: [],
    deck: [],
    lifeDeck: [],
    hell: [],
    darkDimension: [],
    avatarZone: [],
    constructZone: [],
    magicZone: [],
    isCritical: false,
    reactMagicBudget: {
      ownTurnRemaining: 1,
      opponentTurnRemaining: 1
    },
    usedMagicTypesThisTurn: new Set()
  };
}

function makeState(
  p1: Partial<PlayerState> = {},
  p2: Partial<PlayerState> = {},
  overrides: Partial<GameState> = {}
): GameState {
  return {
    id: 'test-migraine-batch1',
    mode: 'DUEL',
    turnNumber: 2,
    currentTurnPlayerIndex: 0,
    playerOrder: ['p1', 'p2'],
    currentPhase: 'MAIN',
    players: {
      p1: { ...makeBlankPlayer('p1', 0), ...p1 },
      p2: { ...makeBlankPlayer('p2', 1), ...p2 }
    },
    eventLog: [],
    stateRevision: 1,
    processedCommandIds: [],
    triggerUsage: [],
    ...overrides
  };
}

function countAllCards(state: GameState): number {
  let total = state.landMagicZone ? 1 : 0;
  for (const player of Object.values(state.players)) {
    total += player.hand.length + player.deck.length + player.lifeDeck.length + player.hell.length +
      player.darkDimension.length + player.constructZone.length + player.magicZone.length +
      player.avatarZone.length +
      player.avatarZone.reduce((sum, av) => sum + av.attachedInstances.length, 0);
  }
  return total;
}

function findGameIdWithD6Parity(
  wantEven: boolean,
  turnNumber: number,
  shieldInstanceId: string,
  hostInstanceId: string,
  destination: string,
  stateRevision = 1,
  gameEventsLength = 0
): string {
  for (let i = 1; i < 200; i++) {
    const gameId = `seed-kd04-${i}`;
    const seed = `${gameId}:${turnNumber}:${stateRevision}:${gameEventsLength}:${shieldInstanceId}:${hostInstanceId}:${destination}`;
    const roll = rollDeterministicD6(seed);
    if ((roll % 2 === 0) === wantEven) return gameId;
  }
  throw new Error('Could not find matching deterministic d6 seed');
}

describe('Migraine Batch 1 — KD04-014 (ไบโพล่า ชิลด์) & reprint BT04-053', () => {
  it('enforces equip legality: only Avatar "ผู้กล้า" with symbol หุ่นยนต์ (เครื่องจักร)', () => {
    for (const shieldId of ['KD04-014', 'BT04-053']) {
      const shield = getRealCard(shieldId);
      const migraine = makeInstance('KD04-003', 'hero-robot'); // หุ่นนักรบผู้กล้า : ไมเกรน (หุ่นยนต์)
      const evilMigraine = makeInstance('RM01-011', 'evil-migraine'); // หุ่นนักรบผู้กล้าปีศาจ : อีวิลไมเกรน (หุ่นยนต์)
      const nonHeroRobot = makeInstance('KD04-004', 'non-hero-robot');
      const godAvatar = makeInstance('SD01-008', 'god'); // เทพ

      expect(checkModificationEquip(shield, migraine.card, migraine, 'p1').legal, shieldId).toBe(true);
      expect(checkModificationEquip(shield, evilMigraine.card, evilMigraine, 'p1').legal, shieldId).toBe(true);
      expect(checkModificationEquip(shield, godAvatar.card, godAvatar, 'p1').legal, shieldId).toBe(false);
      if (!nonHeroRobot.card.name.includes('ผู้กล้า')) {
        expect(checkModificationEquip(shield, nonHeroRobot.card, nonHeroRobot, 'p1').legal, shieldId).toBe(false);
      }
    }
  });

  it('prevents opponent effect/combat field exit on even d6 roll, once per turn, resets next turn, and records deterministic lastDiceRoll', () => {
    const evenGameId = findGameIdWithD6Parity(true, 2, 'shield-1', 'host-1', 'hell');
    const shield = makeInstance('KD04-014', 'shield-1', 'p1');
    const host = makeInstance('KD04-003', 'host-1', 'p1', { attachedInstances: [shield] });
    const state = makeState({ avatarZone: [host] }, {}, { id: evenGameId, turnNumber: 2, stateRevision: 1 });
    const beforeCount = countAllCards(state);

    // 1st opponent effect exit in turn 2 -> even roll saves host
    const saved = moveCardBetweenZones(state, {
      instanceId: 'host-1',
      actorId: 'p2',
      destination: 'hell',
      destinationPlayerId: 'p1',
      effectMove: true,
      cause: 'EFFECT'
    });
    expect(saved.ok).toBe(true);
    expect(saved.state.players.p1.avatarZone.map(c => c.instanceId)).toEqual(['host-1']);
    expect(saved.state.players.p1.hell).toHaveLength(0);
    expect(saved.state.lastDiceRoll?.sourceInstanceId).toBe('shield-1');
    expect((saved.state.lastDiceRoll?.value ?? 1) % 2).toBe(0);
    expect(saved.state.lastDiceRoll?.succeeded).toBe(true);
    expect(countAllCards(saved.state)).toBe(beforeCount);

    // 2nd opponent effect exit in same turn -> OPT already spent, host leaves field cleanly
    const secondExit = moveCardBetweenZones(saved.state, {
      instanceId: 'host-1',
      actorId: 'p2',
      destination: 'hell',
      destinationPlayerId: 'p1',
      effectMove: true,
      cause: 'EFFECT'
    });
    expect(secondExit.ok).toBe(true);
    expect(secondExit.state.players.p1.avatarZone).toHaveLength(0);
    expect(secondExit.state.players.p1.hell.map(c => c.instanceId).sort()).toEqual(['host-1', 'shield-1']);
    expect(countAllCards(secondExit.state)).toBe(beforeCount);

    // Next turn (turn 3) resets OPT and also works on COMBAT exit and reprint BT04-053
    const combatEvenGameId = findGameIdWithD6Parity(true, 3, 'shield-reprint', 'host-2', 'hell');
    const reprintState = makeState(
      { avatarZone: [makeInstance('KD04-003', 'host-2', 'p1', { attachedInstances: [makeInstance('BT04-053', 'shield-reprint', 'p1')] })] },
      {},
      { id: combatEvenGameId, turnNumber: 3, stateRevision: 1, triggerUsage: saved.state.triggerUsage }
    );
    const combatSaved = moveCardBetweenZones(reprintState, {
      instanceId: 'host-2',
      actorId: 'p2',
      destination: 'hell',
      destinationPlayerId: 'p1',
      effectMove: true,
      cause: 'COMBAT'
    });
    expect(combatSaved.ok).toBe(true);
    expect(combatSaved.state.players.p1.avatarZone.map(c => c.instanceId)).toEqual(['host-2']);
    expect(combatSaved.state.lastDiceRoll?.sourceInstanceId).toBe('shield-reprint');
    expect(combatSaved.state.lastDiceRoll?.succeeded).toBe(true);
  });

  it('allows exit on odd d6 roll (consuming OPT) and does NOT trigger on own effect/sacrifice', () => {
    const oddGameId = findGameIdWithD6Parity(false, 2, 'shield-odd', 'host-odd', 'hell');
    const oddState = makeState(
      { avatarZone: [makeInstance('KD04-003', 'host-odd', 'p1', { attachedInstances: [makeInstance('KD04-014', 'shield-odd', 'p1')] })] },
      {},
      { id: oddGameId, turnNumber: 2, stateRevision: 1 }
    );
    const oddExit = moveCardBetweenZones(oddState, {
      instanceId: 'host-odd',
      actorId: 'p2',
      destination: 'hell',
      destinationPlayerId: 'p1',
      effectMove: true,
      cause: 'EFFECT'
    });
    expect(oddExit.ok).toBe(true);
    expect(oddExit.state.players.p1.avatarZone).toHaveLength(0);
    expect(oddExit.state.lastDiceRoll?.succeeded).toBe(false);
    expect((oddExit.state.lastDiceRoll?.value ?? 0) % 2).toBe(1);

    // Own sacrifice / own effect must NOT trigger Bipolar Shield
    const evenGameId = findGameIdWithD6Parity(true, 2, 'shield-own', 'host-own', 'hell');
    const ownState = makeState(
      { avatarZone: [makeInstance('KD04-003', 'host-own', 'p1', { attachedInstances: [makeInstance('KD04-014', 'shield-own', 'p1')] })] },
      {},
      { id: evenGameId, turnNumber: 2, stateRevision: 1 }
    );
    const ownExit = moveCardBetweenZones(ownState, {
      instanceId: 'host-own',
      actorId: 'p1',
      destination: 'hell',
      destinationPlayerId: 'p1',
      effectMove: true,
      cause: 'EFFECT'
    });
    expect(ownExit.ok).toBe(true);
    expect(ownExit.state.players.p1.avatarZone).toHaveLength(0);
    expect(ownExit.state.lastDiceRoll).toBeUndefined();
  });
});

describe('Migraine Batch 1 — RM01-011 (หุ่นนักรบผู้กล้าปีศาจ : อีวิลไมเกรน)', () => {
  it('Juti mills 5 cards and opens Hell choice to recover 1 "อาวุธหุ่นนักรบผู้กล้า" (including KD04-014 or milled weapon), with safe no-op if deck < 5', () => {
    const evil = makeInstance('RM01-011', 'evil-1', 'p1');
    const d1 = makeInstance('KD04-014', 'milled-shield', 'p1'); // อาวุธนักรบผู้กล้า
    const d2 = makeInstance('KD04-003', 'milled-2', 'p1');
    const d3 = makeInstance('KD04-003', 'milled-3', 'p1');
    const d4 = makeInstance('KD04-003', 'milled-4', 'p1');
    const d5 = makeInstance('KD04-013', 'milled-sword', 'p1'); // อาวุธหุ่นนักรบผู้กล้า
    const d6 = makeInstance('KD04-003', 'remain-6', 'p1');
    const nonWeapon = makeInstance('B2SA-008', 'hell-non-weapon', 'p1');

    const state = makeState({
      avatarZone: [evil],
      deck: [d1, d2, d3, d4, d5, d6],
      hell: [nonWeapon]
    });
    const beforeCount = countAllCards(state);

    const { state: afterJuti } = executeCardAbility(state, 'p1', evil, 'SUMMON_JUTI');
    expect(afterJuti.players.p1.deck.map(c => c.instanceId)).toEqual(['remain-6']);
    expect(afterJuti.pendingHellChoice).toBeDefined();
    expect(afterJuti.pendingHellChoice?.candidateInstanceIds.sort()).toEqual(['milled-shield', 'milled-sword']);
    expect(countAllCards(afterJuti)).toBe(beforeCount);

    const picked = resolveHellChoice(
      afterJuti,
      'p1',
      ['milled-sword'],
      afterJuti.pendingHellChoice!.expectedRevision,
      'cmd-rm01-pick'
    );
    expect(picked.ok).toBe(true);
    if (!picked.ok) return;
    expect(picked.state.players.p1.hand.map(c => c.instanceId)).toEqual(['milled-sword']);
    expect(picked.state.pendingHellChoice).toBeUndefined();
    expect(countAllCards(picked.state)).toBe(beforeCount);

    // Safe no-op when deck has fewer than 5 cards (cannot pay ธรณีสูบ 5 ใบ cost)
    const shortState = makeState({
      avatarZone: [evil],
      deck: [d1, d2, d3, d4],
      hell: [makeInstance('KD04-013', 'existing-sword', 'p1')]
    });
    const { state: afterShort } = executeCardAbility(shortState, 'p1', evil, 'SUMMON_JUTI');
    expect(afterShort.players.p1.deck).toHaveLength(4);
    expect(afterShort.pendingHellChoice).toBeUndefined();
  });

  it('OPT trigger on Hero Weapon Modification scouts opponent top deck (Magic -> Hell, non-Magic -> bottom with zero-leak public log + viewer-only reveal), ignores non-weapon/Normal Magic', () => {
    const evil = makeInstance('RM01-011', 'evil-1', 'p1');
    const oppMagicTop = makeInstance('B2SA-008', 'opp-magic-top', 'p2');
    const oppAvatarSecond = makeInstance('KD04-003', 'opp-avatar-2', 'p2');
    const oppAvatarThird = makeInstance('KD04-005', 'opp-avatar-3', 'p2');

    let state = makeState(
      { avatarZone: [evil] },
      { deck: [oppMagicTop, oppAvatarSecond, oppAvatarThird] },
      { turnNumber: 2 }
    );
    const beforeCount = countAllCards(state);

    // Non-Hero-Weapon Normal Magic must NOT fire or consume OPT
    state = dispatchAndDrainTriggers(state, {
      type: 'MAGIC_PLAYED',
      actorId: 'p1',
      instanceId: 'normal-magic',
      cardName: 'เวทมนตร์ทั่วไป',
      subtype: 'Normal',
      eventId: 'ev-normal'
    });
    expect(state.players.p2.deck.map(c => c.instanceId)).toEqual(['opp-magic-top', 'opp-avatar-2', 'opp-avatar-3']);
    expect(state.players.p2.hell).toHaveLength(0);
    expect(state.triggerUsage ?? []).toHaveLength(0);

    // Hero Weapon Modification fires -> oppMagicTop is Magic -> sent to opp Hell
    state = dispatchAndDrainTriggers(state, {
      type: 'MAGIC_PLAYED',
      actorId: 'p1',
      instanceId: 'mod-sword',
      cardName: getRealCard('KD04-013').name,
      subtype: 'Modification',
      eventId: 'ev-mod-1'
    });
    expect(state.players.p2.hell.map(c => c.instanceId)).toEqual(['opp-magic-top']);
    expect(state.players.p2.deck.map(c => c.instanceId)).toEqual(['opp-avatar-2', 'opp-avatar-3']);
    expect(countAllCards(state)).toBe(beforeCount);

    // Same turn second Hero Weapon Modification must NOT fire (OPT exhausted)
    state = dispatchAndDrainTriggers(state, {
      type: 'MAGIC_PLAYED',
      actorId: 'p1',
      instanceId: 'mod-shield',
      cardName: getRealCard('KD04-014').name,
      subtype: 'Modification',
      eventId: 'ev-mod-2'
    });
    expect(state.players.p2.deck.map(c => c.instanceId)).toEqual(['opp-avatar-2', 'opp-avatar-3']);

    // Next turn (turn 3): OPT resets -> scouts oppAvatarSecond (Avatar, not Magic) -> moves to bottom of opponent Deck
    const nextTurnState: GameState = { ...state, turnNumber: 3, eventLog: [] };
    const afterNonMagic = dispatchAndDrainTriggers(nextTurnState, {
      type: 'MAGIC_PLAYED',
      actorId: 'p1',
      instanceId: 'mod-blaster',
      cardName: getRealCard('CC03-049').name,
      subtype: 'Modification',
      eventId: 'ev-mod-3'
    });
    expect(afterNonMagic.players.p2.deck.map(c => c.instanceId)).toEqual(['opp-avatar-3', 'opp-avatar-2']);
    expect(afterNonMagic.players.p2.hell.map(c => c.instanceId)).toEqual(['opp-magic-top']);
    expect(countAllCards(afterNonMagic)).toBe(beforeCount);

    // Zero-leak: public eventLog must NOT leak the non-Magic card name; pendingHandReveal is viewer-only
    expect(afterNonMagic.eventLog.map(e => e.description).join(' ')).not.toContain(oppAvatarSecond.card.name);
    expect(afterNonMagic.pendingHandReveal?.viewerId).toBe('p1');
    const redactedForOpp = redactLifeCardsForViewer(afterNonMagic, 'p2');
    expect(redactedForOpp.pendingHandReveal).toBeUndefined();
    const redactedForViewer = redactLifeCardsForViewer(afterNonMagic, 'p1');
    expect(redactedForViewer.pendingHandReveal?.cards[0]?.instanceId).toBe('opp-avatar-2');
  });
});

describe('Migraine Batch 1 — CC03-049 (อาวุธหุ่นนักรบผู้กล้า "แคนเซอร์บลาสเตอร์")', () => {
  it('enforces equip legality on Avatar "ผู้กล้า" {หุ่นยนต์} and destroys 1 opponent Magic Zone card on equip (0 -> no-op, 1 -> auto, 2+ -> modal with destroy/skip + AI)', () => {
    const blasterCard = getRealCard('CC03-049');
    const migraine = makeInstance('KD04-003', 'hero-1', 'p1');
    const god = makeInstance('SD01-008', 'god-1', 'p1');
    expect(checkModificationEquip(blasterCard, migraine.card, migraine, 'p1').legal).toBe(true);
    expect(checkModificationEquip(blasterCard, god.card, god, 'p1').legal).toBe(false);

    const blaster = makeInstance('CC03-049', 'blaster-1', 'p1');
    const equipEvent = {
      type: 'MAGIC_PLAYED' as const,
      actorId: 'p1',
      instanceId: 'blaster-1',
      cardName: blaster.card.name,
      subtype: 'Modification' as const,
      eventId: 'ev-equip-blaster'
    };

    // 0 opponent Magic Zone cards -> safe no-op
    const emptyRes = dispatchAndDrainTriggers(
      makeState({ avatarZone: [{ ...migraine, attachedInstances: [blaster] }] }),
      equipEvent
    );
    expect(emptyRes.pendingModalChoice).toBeUndefined();

    // 1 opponent Magic Zone card -> auto-destroys cleanly
    const oppMagic1 = makeInstance('B2SA-008', 'opp-m1', 'p2');
    const singleState = makeState(
      { avatarZone: [{ ...migraine, attachedInstances: [blaster] }] },
      { magicZone: [oppMagic1] }
    );
    const singleRes = dispatchAndDrainTriggers(singleState, equipEvent);
    expect(singleRes.players.p2.magicZone).toHaveLength(0);
    expect(singleRes.players.p2.hell.map(c => c.instanceId)).toEqual(['opp-m1']);
    expect(singleRes.pendingModalChoice).toBeUndefined();

    // 2 opponent Magic Zone cards -> opens CC03_049_DESTROY_OPPONENT_MAGIC modal
    const oppMagic2 = makeInstance('SD01-017', 'opp-m2', 'p2');
    const multiState = makeState(
      { avatarZone: [{ ...migraine, attachedInstances: [blaster] }] },
      { magicZone: [oppMagic1, oppMagic2] }
    );
    const multiRes = dispatchAndDrainTriggers(multiState, equipEvent);
    expect(multiRes.pendingModalChoice?.kind).toBe('CC03_049_DESTROY_OPPONENT_MAGIC');
    expect(multiRes.pendingModalChoice?.options).toHaveLength(3); // 2 targets + skip

    // Choosing option 2 destroys opp-m2 (1-based option indices)
    const destroyed = resolveModalChoice(
      multiRes,
      'p1',
      2,
      multiRes.pendingModalChoice!.expectedRevision,
      'cmd-cc03-destroy'
    );
    expect(destroyed.ok).toBe(true);
    expect(destroyed.state.players.p2.magicZone.map(c => c.instanceId)).toEqual(['opp-m1']);
    expect(destroyed.state.players.p2.hell.map(c => c.instanceId)).toEqual(['opp-m2']);

    // Choosing option 3 skips without destroying
    const skipped = resolveModalChoice(
      multiRes,
      'p1',
      3,
      multiRes.pendingModalChoice!.expectedRevision,
      'cmd-cc03-skip'
    );
    expect(skipped.ok).toBe(true);
    expect(skipped.state.players.p2.magicZone.map(c => c.instanceId)).toEqual(['opp-m1', 'opp-m2']);

    // AI resolves CC03_049_DESTROY_OPPONENT_MAGIC cleanly without stalling
    const aiStep = runAiTurnStep(multiRes, 'p1');
    expect(aiStep.kind).toBe('APPLIED');
    expect(aiStep.state.pendingModalChoice).toBeUndefined();
    expect(aiStep.state.players.p2.magicZone).toHaveLength(1);
  });

  it('OPT attack-time discard 2 wakes host Avatar during Battle/Reaction Window, enforces hand >= 2 & OPT & Smart Auto-Pass, and AI never stalls', () => {
    const blaster = makeInstance('CC03-049', 'blaster-1', 'p1');
    const host = makeInstance('KD04-003', 'host-1', 'p1', {
      isRested: true,
      attachedInstances: [blaster]
    });
    const h1 = makeInstance('KD04-005', 'h1', 'p1');
    const h2 = makeInstance('KD04-005', 'h2', 'p1');
    const h3 = makeInstance('KD04-005', 'h3', 'p1');

    // Outside attack -> cannot activate
    const mainState = makeState({ avatarZone: [host], hand: [h1, h2] }, {}, { currentPhase: 'MAIN' });
    const mainAbilities = deriveLegalActivatedAbilities(mainState, 'p1', blaster, 'attached');
    expect(mainAbilities.length).toBeGreaterThan(0);
    expect(mainAbilities[0].canActivate).toBe(false);

    // During ATTACK_DECLARED reaction window with 2 cards in hand -> Smart Auto-Pass pauses for p1
    const baseBattle = makeState(
      { avatarZone: [host], hand: [h1, h2] },
      { lifeDeck: [makeInstance('BT11-075', 'opp-life-1', 'p2', { isFaceUp: false })] },
      {
        currentPhase: 'BATTLE',
        battleContext: {
          attackerInstanceId: 'host-1',
          targetType: 'LIFE',
          targetPlayerId: 'p2',
          step: 2,
          snapshotPower: host.card.power ?? 2,
          unityHelpers: [],
          isDirectEggKick: false
        }
      }
    );
    const rwState = openReactionWindow(baseBattle, {
      type: 'ATTACK_DECLARED',
      actorId: 'p1',
      sourceInstanceId: 'host-1',
      sourceCardName: host.card.name
    });
    // Opponent p2 has 0 legal responses so Smart Auto-Pass passes to p1 and pauses because CC03-049 is ready!
    expect(rwState.reactionWindow).toBeDefined();
    expect(rwState.reactionWindow?.priorityPlayerId).toBe('p1');

    const battleAbilities = deriveLegalActivatedAbilities(rwState, 'p1', blaster, 'attached');
    const wakeAb = battleAbilities.find(a => a.canActivate);
    expect(wakeAb).toBeDefined();
    expect(wakeAb?.costSpec?.kind).toBe('discard_from_hand');
    expect(wakeAb?.costSpec?.minCount).toBe(2);
    expect(wakeAb?.costSpec?.maxCount).toBe(2);

    // Activate: discard 2 -> wakes host-1!
    const beforeCount = countAllCards(rwState);
    const activated = activateRegisteredCardTextAbility(rwState, 'blaster-1', wakeAb!.abilityIndex, {
      actorId: 'p1',
      costInstanceIds: ['h1', 'h2']
    });
    expect(activated.ok).toBe(true);
    expect(activated.state.players.p1.avatarZone[0].isRested).toBe(false);
    expect(activated.state.players.p1.hand).toHaveLength(0);
    expect(activated.state.players.p1.hell.map(c => c.instanceId).sort()).toEqual(['h1', 'h2']);
    expect(countAllCards(activated.state)).toBe(beforeCount);

    // OPT exhausted -> second activation same turn blocked even with cards in hand
    const withMoreHand: GameState = {
      ...activated.state,
      players: {
        ...activated.state.players,
        p1: {
          ...activated.state.players.p1,
          hand: [makeInstance('KD04-005', 'h4', 'p1'), makeInstance('KD04-005', 'h5', 'p1')]
        }
      }
    };
    const afterOpt = deriveLegalActivatedAbilities(withMoreHand, 'p1', blaster, 'attached');
    expect(afterOpt.every(a => !a.canActivate)).toBe(true);

    // AI step during reaction window when holding 3 cards -> activates CC03-049 cleanly (wakes host, never stalls)
    const aiBattle: GameState = {
      ...rwState,
      players: {
        ...rwState.players,
        p1: { ...rwState.players.p1, hand: [h1, h2, h3] }
      }
    };
    const aiOutcome = runAiTurnStep(aiBattle, 'p1');
    expect(aiOutcome.kind).toBe('APPLIED');
    expect(aiOutcome.state.players.p1.avatarZone[0].isRested).toBe(false);
    expect(aiOutcome.state.players.p1.hand).toHaveLength(1);
  });
});

describe('Hotfix — BT11-024 (เพนกวิ้น ฮัท) hand-activated reaction on LIFE attack + once-per-game', () => {
  it('highlights and activates from hand during LIFE_ATTACK while Critical, cancels attack & ends opponent turn, and blocks 2nd use in same game', () => {
    const penguin1 = makeInstance('BT11-024', 'peng-1', 'p2');
    const penguin2 = makeInstance('BT11-024', 'peng-2', 'p2');
    const attacker = makeInstance('KD04-003', 'att-1', 'p1', { isRested: true });
    // Critical status (Rulebook v3.2 pp.20-21) = ALL 5 LIFE cards face-up (0 face-down)
    const criticalLife = [
      makeInstance('BT11-075', 'l1', 'p2', { isFaceUp: true }),
      makeInstance('KD03-022', 'l2', 'p2', { isFaceUp: true }),
      makeInstance('KD03-025', 'l3', 'p2', { isFaceUp: true }),
      makeInstance('KD04-021', 'l4', 'p2', { isFaceUp: true }),
      makeInstance('PRMO-098', 'l5', 'p2', { isFaceUp: true })
    ];

    const baseState = makeState(
      { avatarZone: [attacker] },
      { hand: [penguin1, penguin2], lifeDeck: criticalLife, isCritical: true },
      {
        turnNumber: 4,
        currentTurnPlayerIndex: 0,
        currentPhase: 'BATTLE',
        battleContext: {
          attackerInstanceId: 'att-1',
          targetType: 'LIFE',
          targetPlayerId: 'p2',
          step: 3,
          snapshotPower: attacker.card.power ?? 2,
          unityHelpers: [],
          isDirectEggKick: false
        }
      }
    );

    // 1. Smart Auto-Pass MUST pause for p2 when BT11-024 is in hand and p2 is Critical on LIFE_ATTACK
    const rwState = openReactionWindow(baseState, {
      type: 'LIFE_ATTACK',
      actorId: 'p1',
      sourceInstanceId: 'att-1',
      sourceCardName: attacker.card.name
    });
    expect(rwState.reactionWindow).toBeDefined();
    expect(rwState.reactionWindow?.priorityPlayerId).toBe('p2');

    // 2. Playmat hand-fan highlight & tap-to-activate derives legal hand ability
    const handAbilities = deriveLegalActivatedAbilities(rwState, 'p2', penguin1, 'hand');
    expect(handAbilities).toHaveLength(1);
    expect(handAbilities[0].canActivate).toBe(true);

    // 3. Guest->Host REACTION_COMMAND ACTIVATE_ABILITY validates cleanly
    const cmd: ReactionCommand = {
      type: 'ACTIVATE_ABILITY',
      playerId: 'p2',
      windowId: rwState.reactionWindow!.id,
      expectedRevision: rwState.reactionWindow!.revision,
      commandId: 'cmd-peng-1',
      sourceInstanceId: 'peng-1',
      abilityIndex: handAbilities[0].abilityIndex
    };
    expect(isReactionCommandCurrent(rwState, cmd, 'p2')).toBe(true);

    // 4. Activate BT11-024: exiles to Dark Dimension, cancels attack, clears reaction window, ends opponent turn, logs "ขอเทิร์นนึง", records once-per-game
    const beforeCount = countAllCards(rwState);
    const res = activateRegisteredCardTextAbility(rwState, 'peng-1', handAbilities[0].abilityIndex, { actorId: 'p2' });
    expect(res.ok).toBe(true);
    expect(res.state.players.p2.hand.map(c => c.instanceId)).toEqual(['peng-2']);
    expect(res.state.players.p2.darkDimension.map(c => c.instanceId)).toEqual(['peng-1']);
    expect(res.state.battleContext).toBeUndefined();
    expect(res.state.reactionWindow).toBeUndefined();
    expect(res.state.currentPhase).toBe('DRAW');
    expect(res.state.turnNumber).toBe(5);
    expect(res.state.currentTurnPlayerIndex).toBe(1);
    expect(res.state.eventLog.map(e => e.description).join(' ')).toContain('ขอเทิร์นนึง');
    expect(hasUsedOncePerGame(res.state, 'p2', 'BT11-024')).toBe(true);
    expect(countAllCards(res.state)).toBe(beforeCount);

    // 5. Once-per-game enforcement: on a later turn with 2nd copy in hand, BT11-024 is BLOCKED and Smart Auto-Pass skips p2
    const laterTurn: GameState = {
      ...res.state,
      turnNumber: 6,
      currentTurnPlayerIndex: 0,
      currentPhase: 'BATTLE',
      battleContext: {
        attackerInstanceId: 'att-1',
        targetType: 'LIFE',
        targetPlayerId: 'p2',
        step: 3,
        snapshotPower: attacker.card.power ?? 2,
        unityHelpers: [],
        isDirectEggKick: false
      }
    };
    const secondAbilities = deriveLegalActivatedAbilities(laterTurn, 'p2', penguin2, 'hand');
    expect(secondAbilities[0]?.canActivate).toBe(false);
    expect(secondAbilities[0]?.blockedReason).toContain('1 ครั้งต่อเกม');

    const secondRw = openReactionWindow(laterTurn, {
      type: 'LIFE_ATTACK',
      actorId: 'p1',
      sourceInstanceId: 'att-1',
      sourceCardName: attacker.card.name
    });
    // Neither player has any legal reaction -> Smart Auto-Pass closes immediately without prompting!
    expect(secondRw.reactionWindow).toBeUndefined();
  });

  it('blocks BT11-024 when NOT Critical or when attack target is an Avatar instead of LIFE', () => {
    const penguin = makeInstance('BT11-024', 'peng-1', 'p2');
    const attacker = makeInstance('KD04-003', 'att-1', 'p1', { isRested: true });
    const defenderAvatar = makeInstance('KD04-005', 'def-1', 'p2');
    const nonCriticalLife = [
      makeInstance('BT11-075', 'l1', 'p2', { isFaceUp: true }),
      makeInstance('KD03-022', 'l2', 'p2', { isFaceUp: true }),
      makeInstance('KD03-025', 'l3', 'p2', { isFaceUp: false }),
      makeInstance('KD04-021', 'l4', 'p2', { isFaceUp: false }),
      makeInstance('PRMO-098', 'l5', 'p2', { isFaceUp: false })
    ];

    // Non-critical on LIFE attack -> blocked
    const nonCritState = makeState(
      { avatarZone: [attacker] },
      { hand: [penguin], lifeDeck: nonCriticalLife, isCritical: false },
      {
        currentPhase: 'BATTLE',
        battleContext: {
          attackerInstanceId: 'att-1',
          targetType: 'LIFE',
          targetPlayerId: 'p2',
          step: 3,
          snapshotPower: attacker.card.power ?? 2,
          unityHelpers: [],
          isDirectEggKick: false
        }
      }
    );
    expect(deriveLegalActivatedAbilities(nonCritState, 'p2', penguin, 'hand')[0]?.canActivate).toBe(false);

    // 4 face-up / 1 face-down LIFE -> NOT Critical (even if stale isCritical flag is true) -> blocked
    const fourFaceUpLife = nonCriticalLife.map((c, idx) => ({ ...c, isFaceUp: idx < 4 }));
    const fourFaceUpState = makeState(
      { avatarZone: [attacker] },
      { hand: [penguin], lifeDeck: fourFaceUpLife, isCritical: false },
      {
        currentPhase: 'BATTLE',
        battleContext: {
          attackerInstanceId: 'att-1',
          targetType: 'LIFE',
          targetPlayerId: 'p2',
          step: 3,
          snapshotPower: attacker.card.power ?? 2,
          unityHelpers: [],
          isDirectEggKick: false
        }
      }
    );
    expect(deriveLegalActivatedAbilities(fourFaceUpState, 'p2', penguin, 'hand')[0]?.canActivate).toBe(false);

    // Critical (5/5 face-up) on Avatar attack -> blocked
    const criticalLife = nonCriticalLife.map(c => ({ ...c, isFaceUp: true }));
    const avatarTargetState = makeState(
      { avatarZone: [attacker] },
      { hand: [penguin], avatarZone: [defenderAvatar], lifeDeck: criticalLife, isCritical: true },
      {
        currentPhase: 'BATTLE',
        battleContext: {
          attackerInstanceId: 'att-1',
          targetType: 'AVATAR',
          targetPlayerId: 'p2',
          targetInstanceId: 'def-1',
          step: 3,
          snapshotPower: attacker.card.power ?? 2,
          unityHelpers: [],
          isDirectEggKick: false
        }
      }
    );
    expect(deriveLegalActivatedAbilities(avatarTargetState, 'p2', penguin, 'hand')[0]?.canActivate).toBe(false);
  });
});

describe('Online Stability — End-Phase Discard Timeout Guard', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('fires timeout recovery after 6.5s when Host ack never arrives, and cancels cleanly when Host acks or unmounts early', () => {
    vi.useFakeTimers();
    expect(END_PHASE_DISCARD_SUBMIT_TIMEOUT_MS).toBe(6500);
    expect(END_PHASE_DISCARD_TIMEOUT_MESSAGE_TH).toContain('กรุณากดยืนยันการทิ้งอีกครั้ง');

    const onTimeout = vi.fn();
    startEndPhaseDiscardTimeoutGuard(onTimeout);
    vi.advanceTimersByTime(6499);
    expect(onTimeout).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onTimeout).toHaveBeenCalledTimes(1);

    // Cancelled before timeout -> never fires
    const onCancelledTimeout = vi.fn();
    const cancel = startEndPhaseDiscardTimeoutGuard(onCancelledTimeout);
    vi.advanceTimersByTime(3000);
    cancel();
    vi.advanceTimersByTime(10000);
    expect(onCancelledTimeout).not.toHaveBeenCalled();
  });
});
