import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Card, CardInstance, GameState, PlayerState } from '../src/engine/types';
import { avatarHasKeyword, executeCardAbility } from '../src/engine/abilityEngine';
import { runAiTurnStep } from '../src/engine/ai/aiDriver';
import { activateRegisteredCardTextAbility } from '../src/engine/cardTextAdapter';
import { declareAttack, resolveDeclaredBattle } from '../src/engine/combatKeywords';
import { isCardAbilitiesBlanked, recomputeContinuousEffects } from '../src/engine/continuousEffects';
import { resolveDeckChoice } from '../src/engine/deckOperations';
import { checkModificationEquip } from '../src/engine/equipLegality';
import {
  moveCardBetweenZones,
  validateGameState,
  validateMagicPlay
} from '../src/engine/gameRules';
import { classifyCard } from '../src/engine/hybridMode';
import { avatarHasSymbol, calculateNetPower, cardMatchesDelimitedName } from '../src/engine/layers';
import { resolveModalChoice } from '../src/engine/modalChoice';
import { redactLifeCardsForViewer } from '../src/engine/multiplayer';
import {
  openReactionWindow,
  passReactionPriority,
  queueReactionCard
} from '../src/engine/reactionEngine';
import { resolveDestructionReplacement } from '../src/engine/replacement';

const REAL_CARD_DB = JSON.parse(
  readFileSync(new URL('../cards_clean.json', import.meta.url), 'utf8')
) as Card[];

function getRealCard(printId: string, rarity?: string): Card {
  const card = REAL_CARD_DB.find(
    item => item.printId === printId && (!rarity || item.rarity === rarity)
  );
  if (!card) throw new Error(`Missing card in cards_clean.json: ${printId} (${rarity ?? 'any'})`);
  return structuredClone(card);
}

function makeInstance(
  printId: string,
  instanceId: string,
  ownerId = 'p1',
  overrides: Partial<CardInstance> = {},
  rarity?: string
): CardInstance {
  return {
    instanceId,
    card: getRealCard(printId, rarity),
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
    name: id === 'p1' ? 'Player 1' : 'Player 2',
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
  const base: GameState = {
    id: 'kui-nai-hall-batch-test',
    mode: 'DUEL',
    playerOrder: ['p1', 'p2'],
    players: {
      p1: { ...makeBlankPlayer('p1', 0), ...p1 },
      p2: { ...makeBlankPlayer('p2', 1), ...p2 }
    },
    currentTurnPlayerIndex: 0,
    currentPhase: 'MAIN',
    turnNumber: 3,
    landMagicZone: null,
    effectChain: [],
    eventLog: [],
    gameEvents: [],
    triggerUsage: [],
    stateRevision: 1,
    processedCommandIds: [],
    ruleMode: 'AUTO_STRICT',
    ...overrides
  };
  return recomputeContinuousEffects(base);
}

describe('# กุ่ย นาย ฮอล {FULL DECK} — Real-Card Batch Upgrade (0 MANUAL)', () => {
  it('classifies ALL 27 unique Main Deck cards (50 cards) and all reprints/variants as VERIFIED_WORKING (0 MANUAL)', () => {
    const decklistEntries: Array<{ printId: string; rarity: string; qty: number }> = [
      { printId: 'BT01-020', rarity: 'SCR', qty: 2 },
      { printId: 'BT01-038', rarity: 'SR', qty: 2 },
      { printId: 'BT01-039', rarity: 'R', qty: 1 },
      { printId: 'BT01-041', rarity: 'SCR', qty: 1 },
      { printId: 'BT02-046', rarity: 'C', qty: 2 },
      { printId: 'BT02-054', rarity: 'SCR', qty: 2 },
      { printId: 'BT02-056', rarity: 'C', qty: 2 },
      { printId: 'BT03-044', rarity: 'SCR', qty: 1 },
      { printId: 'BT04-041', rarity: 'C', qty: 1 },
      { printId: 'BT04-046', rarity: 'R', qty: 2 },
      { printId: 'BT05-001', rarity: 'SCR', qty: 1 },
      { printId: 'BT05-016', rarity: 'R', qty: 1 },
      { printId: 'BT05-017', rarity: 'SCR', qty: 1 },
      { printId: 'BT06-018', rarity: 'SCR', qty: 1 },
      { printId: 'CC01-007', rarity: 'SCR', qty: 2 },
      { printId: 'CC01-014', rarity: 'SCR', qty: 2 },
      { printId: 'CC02-031', rarity: 'SCR', qty: 1 },
      { printId: 'PRMO-042', rarity: 'C', qty: 2 },
      { printId: 'PRMO-059', rarity: 'C', qty: 1 },
      { printId: 'PRMO-065', rarity: 'SR', qty: 4 },
      { printId: 'PRMO-066', rarity: 'SR', qty: 4 },
      { printId: 'PRMO-067', rarity: 'SR', qty: 4 },
      { printId: 'PRMO-075', rarity: 'C', qty: 2 },
      { printId: 'SD02-005', rarity: 'PR', qty: 2 },
      { printId: 'SD02-016', rarity: 'SR', qty: 2 },
      { printId: 'SD02-020', rarity: 'C', qty: 2 },
      { printId: 'SD07-019', rarity: 'C', qty: 2 }
    ];

    expect(decklistEntries).toHaveLength(27);
    expect(decklistEntries.reduce((sum, e) => sum + e.qty, 0)).toBe(50);

    for (const entry of decklistEntries) {
      const card = getRealCard(entry.printId, entry.rarity);
      const cls = classifyCard(card);
      expect(cls.status, `${entry.printId}-${entry.rarity} (${card.name}) -> ${cls.reason}`).toBe('VERIFIED_WORKING');
    }

    const reprintsAndVariants: Array<{ printId: string; rarity?: string }> = [
      { printId: 'BT01-020', rarity: 'SR' },
      { printId: 'CC02-032' },
      { printId: 'ODY1-029' },
      { printId: 'PRMO-079' },
      { printId: 'PRMO-041' },
      { printId: 'BT03-044', rarity: 'UR' },
      { printId: 'KD03-013' },
      { printId: 'BT05-001', rarity: 'SR' },
      { printId: 'RM01-001' },
      { printId: 'CC01-007', rarity: 'UR' },
      { printId: 'CC01-014', rarity: 'UR' },
      { printId: 'BT04-044' },
      { printId: 'SD02-001' },
      { printId: 'SD02-002' },
      { printId: 'SD02-003' }
    ];
    for (const rep of reprintsAndVariants) {
      const card = getRealCard(rep.printId, rep.rarity);
      const cls = classifyCard(card);
      expect(cls.status, `reprint ${rep.printId} (${card.name}) -> ${cls.reason}`).toBe('VERIFIED_WORKING');
    }
  });

  it('BT01-020 (ศาลพระภูมิ) & ODY1-029: จุติ summons Ghost from Deck (non-Juti) + untargetable while another Ghost exists (incl. วูตาตู-converted Ghost)', () => {
    const shrine = makeInstance('BT01-020', 'shrine-1', 'p1', {}, 'SCR');
    const deckGhost = makeInstance('SD03-014', 'ghost-deck', 'p1');
    const deckHuman = makeInstance('PRMO-065', 'human-deck', 'p1');
    const filler = makeInstance('SD02-020', 'filler-1', 'p1');
    const state = makeState({
      avatarZone: [shrine],
      deck: [deckHuman, deckGhost, filler]
    });

    const jutiRes = executeCardAbility(state, 'p1', shrine, 'SUMMON_JUTI');
    expect(jutiRes.state.pendingDeckChoice?.kind).toBe('SEARCH');
    expect(jutiRes.state.pendingDeckChoice?.destination).toBe('avatarZone');
    expect(jutiRes.state.pendingDeckChoice?.summonWithJuti).toBe(false);
    expect(jutiRes.state.pendingDeckChoice?.candidateInstanceIds).toEqual(['ghost-deck']);

    // Zero-Leak: opponent cannot see deck candidates
    const oppView = redactLifeCardsForViewer(jutiRes.state, 'p2');
    expect(oppView.pendingDeckChoice?.candidateInstanceIds).toEqual([]);

    const resolved = resolveDeckChoice(
      jutiRes.state,
      'p1',
      ['ghost-deck'],
      jutiRes.state.pendingDeckChoice!.expectedRevision
    );
    expect(resolved.ok).toBe(true);
    const afterSummon = recomputeContinuousEffects(resolved.state);
    expect(afterSummon.players.p1.avatarZone.map(a => a.instanceId)).toContain('ghost-deck');
    expect(validateGameState(afterSummon)).toBeNull();

    // Continuous protection: ศาลพระภูมิ cannot be attacked while another {symbol ผี} exists
    const enemyAttacker = makeInstance('SD01-001', 'enemy-1', 'p2');
    const battleState = makeState(
      { avatarZone: afterSummon.players.p1.avatarZone },
      { avatarZone: [enemyAttacker] },
      { currentTurnPlayerIndex: 1, currentPhase: 'BATTLE' }
    );
    const liveShrine = battleState.players.p1.avatarZone.find(a => a.instanceId === 'shrine-1')!;
    expect(liveShrine.attackTargetPolicy?.cannotBeTargeted).toBe(true);
    const blockedAtk = declareAttack(battleState, 'enemy-1', { type: 'AVATAR', playerId: 'p1', instanceId: 'shrine-1' });
    expect(blockedAtk).toBeNull();

    // Alone on field: ศาลพระภูมิ CAN be attacked
    const aloneState = makeState(
      { avatarZone: [makeInstance('ODY1-029', 'shrine-reprint', 'p1')] },
      { avatarZone: [enemyAttacker] },
      { currentTurnPlayerIndex: 1, currentPhase: 'BATTLE' }
    );
    expect(aloneState.players.p1.avatarZone[0].attackTargetPolicy?.cannotBeTargeted).toBeFalsy();
    const legalAtk = declareAttack(aloneState, 'enemy-1', { type: 'AVATAR', playerId: 'p1', instanceId: 'shrine-reprint' });
    expect(legalAtk).not.toBeNull();

    // 0 eligible Ghosts in deck -> shuffles deck without hanging modal
    const emptyRes = executeCardAbility(
      makeState({ avatarZone: [shrine], deck: [deckHuman, filler] }),
      'p1',
      shrine,
      'SUMMON_JUTI'
    );
    expect(emptyRes.state.pendingDeckChoice).toBeUndefined();
    expect(emptyRes.state.gameEvents?.some(e => e.event.type === 'DECK_SHUFFLED')).toBe(true);
  });

  it('BT02-056 (ขวานเงิน) & PRMO-041: grants POWER +2 and blanks host abilities; detaching restores abilities', () => {
    const axe = makeInstance('BT02-056', 'axe-1', 'p1');
    const shrine = makeInstance('BT01-020', 'shrine-1', 'p1', {}, 'SCR');
    const otherGhost = makeInstance('SD03-014', 'ghost-1', 'p1');
    const kui = makeInstance('PRMO-065', 'kui-1', 'p1');

    expect(checkModificationEquip(axe.card, shrine.card, shrine).legal).toBe(true);
    expect(checkModificationEquip(makeInstance('PRMO-041', 'axe-rep', 'p1').card, kui.card, kui).legal).toBe(true);

    // Equip ขวานเงิน onto ศาลพระภูมิ -> POWER 2 + 2 = 4, and untargetability is blanked!
    const equippedShrine = makeInstance('BT01-020', 'shrine-1', 'p1', { attachedInstances: [axe] }, 'SCR');
    const withAxe = makeState({ avatarZone: [equippedShrine, otherGhost] });
    const liveShrine = withAxe.players.p1.avatarZone.find(a => a.instanceId === 'shrine-1')!;
    expect(calculateNetPower(liveShrine)).toBe(4);
    expect(isCardAbilitiesBlanked(liveShrine, withAxe.turnNumber)).toBe(true);
    expect(liveShrine.attackTargetPolicy?.cannotBeTargeted).toBeFalsy();

    // Also blanks สามัคคี keyword on กุ่ย
    const blankedKui = makeInstance('PRMO-065', 'kui-1', 'p1', {
      attachedInstances: [makeInstance('PRMO-041', 'axe-rep', 'p1')]
    });
    const kuiState = makeState({ avatarZone: [blankedKui] });
    const liveKui = kuiState.players.p1.avatarZone[0];
    expect(calculateNetPower(liveKui)).toBe(4);
    expect(avatarHasKeyword(liveKui, 'สามัคคี')).toBe(false);

    // Detaching ขวานเงิน restores POWER and abilities
    const detached = moveCardBetweenZones(withAxe, {
      instanceId: 'axe-1',
      actorId: 'p1',
      destination: 'hell',
      destinationPlayerId: 'p1',
      effectMove: true
    });
    expect(detached.ok).toBe(true);
    const restored = recomputeContinuousEffects(detached.state);
    const restoredShrine = restored.players.p1.avatarZone.find(a => a.instanceId === 'shrine-1')!;
    expect(calculateNetPower(restoredShrine)).toBe(2);
    expect(isCardAbilitiesBlanked(restoredShrine, restored.turnNumber)).toBe(false);
    expect(restoredShrine.attackTargetPolicy?.cannotBeTargeted).toBe(true);
  });

  it('BT03-044 (เยี่ยวรดศาล) & KD03-013: requires Cost >= 3 Human, summons Cost <= 4 Ghost WITH จุติ (AI fires ศาลพระภูมิ จุติ), excludes Cost 5+ Ghost', () => {
    const peeShrine = makeInstance('BT03-044', 'pee-1', 'p1', {}, 'SCR');
    const lowCostHuman = makeInstance('PRMO-065', 'kui-2', 'p1'); // Cost 2 คน -> too low
    const highCostHuman = makeInstance('BT06-018', 'lemon-4', 'p1'); // Cost 4 คน -> valid
    const cost4Ghost = makeInstance('BT01-020', 'shrine-deck', 'p1', {}, 'SCR'); // Cost 4 ผี -> eligible
    const cost7Ghost = makeInstance('BT06-026', 'ghost-7', 'p1'); // Cost 7 ผี -> excluded
    const subGhost = makeInstance('SD03-014', 'sub-ghost', 'p1'); // Cost 2 ผี -> summoned by ศาลพระภูมิ จุติ!

    // Blocked when only Cost 2 Human is on board (validateMagicPlay returns non-null violation)
    const badState = makeState({
      hand: [peeShrine],
      avatarZone: [lowCostHuman],
      deck: [cost4Ghost, cost7Ghost]
    });
    expect(validateMagicPlay(badState, 'p1', 'Normal', false, peeShrine)).not.toBeNull();
    expect(validateMagicPlay(badState, 'p1', 'Normal', false, makeInstance('KD03-013', 'kd-pee', 'p1'))).not.toBeNull();

    // Legal with Cost 4 Human
    const goodState = makeState({
      magicZone: [peeShrine],
      avatarZone: [highCostHuman],
      deck: [cost4Ghost, cost7Ghost, subGhost]
    });
    expect(validateMagicPlay(makeState({ hand: [peeShrine], avatarZone: [highCostHuman] }), 'p1', 'Normal', false, peeShrine)).toBeNull();

    const cast = executeCardAbility(goodState, 'p1', peeShrine, 'MAGIC_CAST');
    expect(cast.state.pendingDeckChoice?.kind).toBe('SEARCH');
    expect(cast.state.pendingDeckChoice?.summonWithJuti).toBe(true);
    expect(cast.state.pendingDeckChoice?.candidateInstanceIds).toContain('shrine-deck');
    expect(cast.state.pendingDeckChoice?.candidateInstanceIds).toContain('sub-ghost');
    expect(cast.state.pendingDeckChoice?.candidateInstanceIds).not.toContain('ghost-7');
    expect(cast.state.pendingChoiceContinuation?.kind).toBe('MAGIC_CLEANUP_TO_HELL');

    // AI Bot resolves Deck Choice -> picks Cost 4 ศาลพระภูมิ, cleans เยี่ยวรดศาล to Hell, AND fires ศาลพระภูมิ จุติ!
    const aiStep = runAiTurnStep(cast.state, 'p1');
    expect(aiStep.kind).toBe('APPLIED');
    expect(aiStep.state.players.p1.hell.some(c => c.instanceId === 'pee-1')).toBe(true);
    expect(aiStep.state.players.p1.avatarZone.some(a => a.instanceId === 'shrine-deck')).toBe(true);
    expect(aiStep.state.pendingDeckChoice?.kind).toBe('SEARCH');
    expect(aiStep.state.pendingDeckChoice?.summonWithJuti).toBe(false);
    expect(aiStep.state.pendingDeckChoice?.candidateInstanceIds).toEqual(
      expect.arrayContaining(['sub-ghost', 'ghost-7'])
    );
  });

  it('BT05-001 (กุ่ย นักเอาตัวรอด) & RM01-001: exact-GEM summon grants discard-1-hand destruction replacement with Zero-Leak + AI resolution; non-exact-GEM does NOT', () => {
    const cheapHand = makeInstance('SD02-020', 'hand-cheap', 'p1');
    const strongHand = makeInstance('SD02-005', 'hand-strong', 'p1', {}, 'PR');
    const kuiSurvivor = makeInstance('BT05-001', 'kui-surv', 'p1', { summonedWithExactGem: true }, 'SCR');

    // 1. Exact-GEM summoned + cards in hand -> triggers DISCARD_HAND_REPLACEMENT
    const exactState = makeState({
      avatarZone: [kuiSurvivor],
      hand: [cheapHand, strongHand]
    });
    const destroyRes = moveCardBetweenZones(exactState, {
      instanceId: 'kui-surv',
      actorId: 'p2',
      destination: 'hell',
      destinationPlayerId: 'p1',
      effectMove: true,
      cause: 'EFFECT'
    });
    expect(destroyRes.ok).toBe(true);
    expect(destroyRes.state.pendingDestructionReplacement?.targetCardId).toBe('kui-surv');
    expect(destroyRes.state.pendingDestructionReplacement?.candidates).toHaveLength(2);
    expect(destroyRes.state.pendingDestructionReplacement?.candidates.every(c => c.action === 'DISCARD_HAND_REPLACEMENT')).toBe(true);

    // Zero-Leak: opponent view MUST hide hand candidates
    const oppProjected = redactLifeCardsForViewer(destroyRes.state, 'p2');
    expect(oppProjected.pendingDestructionReplacement?.candidates).toEqual([]);

    // Player discards cheapHand -> กุ่ย นักเอาตัวรอด stays alive on avatarZone!
    const saved = resolveDestructionReplacement(
      destroyRes.state,
      'p1',
      { choice: 'SUBSTITUTE', substituteInstanceId: 'hand-cheap' },
      destroyRes.state.pendingDestructionReplacement!.expectedRevision
    );
    expect(saved.ok).toBe(true);
    expect(saved.state.players.p1.avatarZone.some(a => a.instanceId === 'kui-surv')).toBe(true);
    expect(saved.state.players.p1.hell.some(c => c.instanceId === 'hand-cheap')).toBe(true);
    expect(saved.state.players.p1.hand.map(c => c.instanceId)).toEqual(['hand-strong']);

    // AI Bot also saves กุ่ย นักเอาตัวรอด by discarding a hand card
    const aiSaved = runAiTurnStep(destroyRes.state, 'p1');
    expect(aiSaved.kind).toBe('APPLIED');
    expect(aiSaved.state.players.p1.avatarZone.some(a => a.instanceId === 'kui-surv')).toBe(true);
    expect(aiSaved.state.players.p1.hand).toHaveLength(1);

    // 2. Non-exact-GEM summon (RM01-001 reprint) -> destroyed immediately (no replacement)
    const nonExactState = makeState({
      avatarZone: [makeInstance('RM01-001', 'kui-no-exact', 'p1', { summonedWithExactGem: false })],
      hand: [cheapHand]
    });
    const nonExactDestroyed = moveCardBetweenZones(nonExactState, {
      instanceId: 'kui-no-exact',
      actorId: 'p2',
      destination: 'hell',
      destinationPlayerId: 'p1',
      effectMove: true,
      cause: 'EFFECT'
    });
    expect(nonExactDestroyed.ok).toBe(true);
    expect(nonExactDestroyed.state.pendingDestructionReplacement).toBeUndefined();
    expect(nonExactDestroyed.state.players.p1.hell.some(c => c.instanceId === 'kui-no-exact')).toBe(true);

    // 3. Exact-GEM summon with 0 cards in Hand -> destroyed immediately
    const emptyHandState = makeState({
      avatarZone: [kuiSurvivor],
      hand: []
    });
    const emptyHandDestroyed = moveCardBetweenZones(emptyHandState, {
      instanceId: 'kui-surv',
      actorId: 'p2',
      destination: 'hell',
      destinationPlayerId: 'p1',
      effectMove: true,
      cause: 'EFFECT'
    });
    expect(emptyHandDestroyed.ok).toBe(true);
    expect(emptyHandDestroyed.state.pendingDestructionReplacement).toBeUndefined();
    expect(emptyHandDestroyed.state.players.p1.hell.some(c => c.instanceId === 'kui-surv')).toBe(true);
  });

  it('CC01-007 (วีรบุรุษสุดซอย): จุติ equips กุ่ย/ฮอล/นาย from Hell (ignoring นายนิรยบาล!), post-attack evolves into วีรบุรุษปากซอย (Zero-Leak) and fires its จุติ', () => {
    const endHero = makeInstance('CC01-007', 'end-hero', 'p1', {}, 'SCR');
    const kuiHell = makeInstance('PRMO-065', 'kui-hell', 'p1');
    const hallHell = makeInstance('PRMO-066', 'hall-hell', 'p1');
    const naiHell = makeInstance('PRMO-067', 'nai-hell', 'p1');
    const fakeNai = makeInstance('SD03-002', 'fake-nai', 'p1'); // นายนิรยบาล พ่อจีจ้า -> MUST NOT match "นาย"!
    const mouthHeroDeck = makeInstance('SD02-005', 'mouth-deck', 'p1', {}, 'PR');
    const deckFiller = makeInstance('SD02-020', 'deck-filler', 'p1');
    const weakEnemy = makeInstance('PRMO-042', 'weak-enemy', 'p2'); // POWER 0

    expect(cardMatchesDelimitedName(fakeNai, 'นาย')).toBe(false);
    expect(cardMatchesDelimitedName(naiHell, 'นาย')).toBe(true);

    // Step 1: จุติ equips 1 each of กุ่ย, ฮอล, นาย from Hell (leaving นายนิรยบาล in Hell)
    const state = makeState(
      {
        avatarZone: [endHero],
        hell: [fakeNai, kuiHell, hallHell, naiHell],
        deck: [mouthHeroDeck, deckFiller]
      },
      { avatarZone: [weakEnemy] },
      { currentPhase: 'BATTLE' }
    );
    const jutiRes = executeCardAbility(state, 'p1', endHero, 'SUMMON_JUTI');
    const equippedHero = jutiRes.state.players.p1.avatarZone.find(a => a.instanceId === 'end-hero')!;
    expect(equippedHero.attachedInstances.map(c => c.instanceId).sort()).toEqual(['hall-hell', 'kui-hell', 'nai-hell']);
    expect(jutiRes.state.players.p1.hell.map(c => c.instanceId)).toEqual(['fake-nai']);

    // Step 2: Attack and survive battle -> opens CC01_007_EVOLVE_HERO modal!
    const atkState = declareAttack(jutiRes.state, 'end-hero', {
      type: 'AVATAR',
      playerId: 'p2',
      instanceId: 'weak-enemy'
    });
    expect(atkState).not.toBeNull();
    const postBattle = resolveDeclaredBattle(atkState!);
    expect(postBattle.state.pendingModalChoice?.kind).toBe('CC01_007_EVOLVE_HERO');
    expect(postBattle.state.pendingModalChoice?.options.some(o => o.index === 0)).toBe(true);
    expect(postBattle.state.pendingModalChoice?.options.some(o => o.index === 1)).toBe(true);

    // Zero-Leak: opponent cannot see optionCardIds, optionZones, or card labels
    const oppView = redactLifeCardsForViewer(postBattle.state, 'p2');
    expect(oppView.pendingModalChoice?.optionCardIds).toBeUndefined();
    expect(oppView.pendingModalChoice?.optionZones).toBeUndefined();
    expect(oppView.pendingModalChoice?.options.find(o => o.index === 1)?.label).toBe('ตัวเลือกจากมือ/Deck (ซ่อน)');

    // Step 3: Decline (Option 0) keeps วีรบุรุษสุดซอย on field
    const declined = resolveModalChoice(
      postBattle.state,
      'p1',
      0,
      postBattle.state.pendingModalChoice!.expectedRevision
    );
    expect(declined.ok).toBe(true);
    expect(declined.state.players.p1.avatarZone.some(a => a.instanceId === 'end-hero')).toBe(true);

    // Step 4: Accept Option 1 (from Deck) -> sends วีรบุรุษสุดซอย + 3 attachments to Hell, summons วีรบุรุษปากซอย, shuffles deck, AND fires วีรบุรุษปากซอย จุติ (pendingHellChoice)!
    const evolved = resolveModalChoice(
      postBattle.state,
      'p1',
      1,
      postBattle.state.pendingModalChoice!.expectedRevision
    );
    expect(evolved.ok).toBe(true);
    expect(evolved.state.players.p1.avatarZone.some(a => a.instanceId === 'mouth-deck')).toBe(true);
    expect(evolved.state.players.p1.hell.map(c => c.instanceId)).toEqual(
      expect.arrayContaining(['end-hero', 'kui-hell', 'hall-hell', 'nai-hell'])
    );
    expect(evolved.state.pendingHellChoice?.playerId).toBe('p1');
    expect(evolved.state.pendingHellChoice?.candidateInstanceIds).toEqual(
      expect.arrayContaining(['kui-hell', 'hall-hell', 'nai-hell'])
    );
    expect(validateGameState(evolved.state)).toBeNull();
  });

  it('CC01-014 (วูตาตู): equips to ally for Symbol ผี + POWER +3, enables ศาลพระภูมิ protection, and transfers on host destruction (not bounce)', () => {
    const wutatu = makeInstance('CC01-014', 'wutatu-1', 'p1', {}, 'SCR');
    const kui = makeInstance('PRMO-065', 'kui-1', 'p1'); // base POWER 2, Symbol คน
    const shrine = makeInstance('BT01-020', 'shrine-1', 'p1', {}, 'SCR');
    const hall = makeInstance('PRMO-066', 'hall-1', 'p1');

    // 1. With 2 allies -> opens CC01_014_EQUIP_TARGET modal; equip onto กุ่ย
    const state = makeState({ avatarZone: [wutatu, kui, shrine] });
    const act = activateRegisteredCardTextAbility(state, 'wutatu-1', 0, { actorId: 'p1' });
    expect(act.ok).toBe(true);
    expect(act.state.pendingModalChoice?.kind).toBe('CC01_014_EQUIP_TARGET');
    const kuiOpt = act.state.pendingModalChoice!.options.find(
      o => act.state.pendingModalChoice!.optionCardIds?.[o.index] === 'kui-1'
    )!;
    const equipped = resolveModalChoice(
      act.state,
      'p1',
      kuiOpt.index,
      act.state.pendingModalChoice!.expectedRevision
    );
    expect(equipped.ok).toBe(true);
    const liveKui = equipped.state.players.p1.avatarZone.find(a => a.instanceId === 'kui-1')!;
    const liveShrine = equipped.state.players.p1.avatarZone.find(a => a.instanceId === 'shrine-1')!;
    expect(liveKui.attachedInstances.map(c => c.instanceId)).toEqual(['wutatu-1']);
    expect(avatarHasSymbol(liveKui, 'ผี')).toBe(true);
    expect(calculateNetPower(liveKui)).toBe(5); // 2 + 3
    // Synergy: ศาลพระภูมิ sees กุ่ย as {symbol ผี} and becomes untargetable!
    expect(liveShrine.attackTargetPolicy?.cannotBeTargeted).toBe(true);

    // 2. When host กุ่ย is destroyed with 1 other ally (ศาลพระภูมิ) -> วูตาตู auto-transfers to ศาลพระภูมิ!
    const hostDestroyed = moveCardBetweenZones(equipped.state, {
      instanceId: 'kui-1',
      actorId: 'p2',
      destination: 'hell',
      destinationPlayerId: 'p1',
      effectMove: true,
      cause: 'EFFECT'
    });
    expect(hostDestroyed.ok).toBe(true);
    const afterTransfer = recomputeContinuousEffects(hostDestroyed.state);
    expect(afterTransfer.players.p1.hell.some(c => c.instanceId === 'kui-1')).toBe(true);
    const newHost = afterTransfer.players.p1.avatarZone.find(a => a.instanceId === 'shrine-1')!;
    expect(newHost.attachedInstances.map(c => c.instanceId)).toEqual(['wutatu-1']);
    expect(calculateNetPower(newHost)).toBe(5); // 2 + 3

    // 3. When host is destroyed with 2+ other allies -> opens CC01_014_TRANSFER_TARGET modal & AI resolves it
    const withThird = makeState({
      avatarZone: [
        makeInstance('PRMO-065', 'kui-2', 'p1', { attachedInstances: [makeInstance('CC01-014', 'wutatu-2', 'p1', {}, 'SCR')] }),
        shrine,
        hall
      ]
    });
    const twoAllyDestroy = moveCardBetweenZones(withThird, {
      instanceId: 'kui-2',
      actorId: 'p2',
      destination: 'hell',
      destinationPlayerId: 'p1',
      effectMove: true,
      cause: 'EFFECT'
    });
    expect(twoAllyDestroy.ok).toBe(true);
    expect(twoAllyDestroy.state.pendingModalChoice?.kind).toBe('CC01_014_TRANSFER_TARGET');
    const aiTransfer = runAiTurnStep(twoAllyDestroy.state, 'p1');
    expect(aiTransfer.kind).toBe('APPLIED');
    expect(aiTransfer.state.players.p1.magicZone).toHaveLength(0);
    expect(aiTransfer.state.players.p1.avatarZone.some(av => av.attachedInstances.some(att => att.instanceId === 'wutatu-2'))).toBe(true);

    // 4. When host is BOUNCED (not destroyed) -> วูตาตู goes to Hell (does NOT transfer!)
    const bounced = moveCardBetweenZones(equipped.state, {
      instanceId: 'kui-1',
      actorId: 'p2',
      destination: 'hand',
      destinationPlayerId: 'p1',
      effectMove: true,
      cause: 'EFFECT'
    });
    expect(bounced.ok).toBe(true);
    expect(bounced.state.players.p1.hell.some(c => c.instanceId === 'wutatu-1')).toBe(true);
    expect(bounced.state.pendingModalChoice).toBeUndefined();
  });

  it('PRMO-059 (บีมมมมมมมมมม) & BT04-044: preconditions + Zero-Leak discard modal -> destroy target modal + AI resolution', () => {
    const beam = makeInstance('PRMO-059', 'beam-1', 'p1');
    const fodder = makeInstance('SD02-020', 'hand-fodder', 'p1');
    const keepCard = makeInstance('SD02-005', 'hand-keep', 'p1', {}, 'PR');
    const oppWeak = makeInstance('PRMO-065', 'opp-weak', 'p2');
    const oppStrong = makeInstance('SD01-001', 'opp-strong', 'p2'); // POWER 5

    // Blocked if no other hand card OR no opponent Avatar
    expect(validateMagicPlay(makeState({ hand: [beam] }, { avatarZone: [oppStrong] }), 'p1', 'Normal', false, beam)).not.toBeNull();
    expect(validateMagicPlay(makeState({ hand: [beam, fodder] }, { avatarZone: [] }), 'p1', 'Normal', false, beam)).not.toBeNull();
    const beamRep = makeInstance('BT04-044', 'beam-rep', 'p1');
    expect(validateMagicPlay(makeState({ hand: [beamRep, fodder] }, { avatarZone: [oppStrong] }), 'p1', 'Normal', false, beamRep)).toBeNull();

    // Interactive cast -> opens PRMO_059_DISCARD_HAND
    const castState = makeState(
      { magicZone: [beam], hand: [fodder, keepCard] },
      { avatarZone: [oppWeak, oppStrong] }
    );
    const cast = executeCardAbility(castState, 'p1', beam, 'MAGIC_CAST');
    expect(cast.state.pendingModalChoice?.kind).toBe('PRMO_059_DISCARD_HAND');

    // Zero-Leak: opponent cannot see hand discard labels
    const oppView = redactLifeCardsForViewer(cast.state, 'p2');
    expect(oppView.pendingModalChoice?.optionCardIds).toBeUndefined();
    expect(oppView.pendingModalChoice?.options.every(o => o.label === 'การ์ดบนมือ (ซ่อน)')).toBe(true);

    // AI resolves Step 1 (discard) -> opens PRMO_059_DESTROY_TARGET -> AI resolves Step 2 (destroys oppStrong & cleans beam to Hell)
    const step1 = runAiTurnStep(cast.state, 'p1');
    expect(step1.kind).toBe('APPLIED');
    expect(step1.state.pendingModalChoice?.kind).toBe('PRMO_059_DESTROY_TARGET');
    const step2 = runAiTurnStep(step1.state, 'p1');
    expect(step2.kind).toBe('APPLIED');
    expect(step2.state.pendingModalChoice).toBeUndefined();
    expect(step2.state.players.p2.hell.some(c => c.instanceId === 'opp-strong')).toBe(true);
    expect(step2.state.players.p1.hell.some(c => c.instanceId === 'beam-1')).toBe(true);
    expect(validateGameState(step2.state)).toBeNull();
  });

  it('PRMO-065 (กุ่ย), PRMO-066 (ฮอล), PRMO-067 (นาย) & SD02-001/002/003: สามัคคี + delimited Deck->Hand จุติ (never matches นายนิรยบาล!) + respects BT10-057 lock', () => {
    const kui = makeInstance('PRMO-065', 'kui-1', 'p1');
    const hall = makeInstance('PRMO-066', 'hall-1', 'p1');
    const nai = makeInstance('PRMO-067', 'nai-1', 'p1');
    const fakeNai = makeInstance('SD03-002', 'fake-nai', 'p1');
    const deckKui = makeInstance('SD02-001', 'deck-kui', 'p1');
    const deckHall = makeInstance('SD02-002', 'deck-hall', 'p1');
    const deckNai = makeInstance('SD02-003', 'deck-nai', 'p1');

    const base = makeState({ avatarZone: [kui, hall, nai] });
    expect(avatarHasKeyword(base.players.p1.avatarZone[0], 'สามัคคี')).toBe(true);
    expect(avatarHasKeyword(base.players.p1.avatarZone[1], 'สามัคคี')).toBe(true);
    expect(avatarHasKeyword(base.players.p1.avatarZone[2], 'สามัคคี')).toBe(true);

    // ฮอล จุติ -> searches "นาย", MUST include SD02-003 and EXCLUDE SD03-002 (นายนิรยบาล พ่อจีจ้า)!
    const hallState = makeState({ avatarZone: [hall], deck: [fakeNai, deckNai, deckKui] });
    const hallJuti = executeCardAbility(hallState, 'p1', hall, 'SUMMON_JUTI');
    expect(hallJuti.state.pendingDeckChoice?.kind).toBe('SEARCH');
    expect(hallJuti.state.pendingDeckChoice?.destination).toBe('hand');
    expect(hallJuti.state.pendingDeckChoice?.candidateInstanceIds).toEqual(['deck-nai']);
    const hallDone = resolveDeckChoice(hallJuti.state, 'p1', ['deck-nai'], hallJuti.state.pendingDeckChoice!.expectedRevision);
    expect(hallDone.ok).toBe(true);
    expect(hallDone.state.players.p1.hand.map(c => c.instanceId)).toEqual(['deck-nai']);

    // กุ่ย จุติ -> searches "ฮอล"; นาย จุติ -> searches "กุ่ย"
    const kuiJuti = executeCardAbility(makeState({ avatarZone: [kui], deck: [deckHall, deckNai] }), 'p1', kui, 'SUMMON_JUTI');
    expect(kuiJuti.state.pendingDeckChoice?.candidateInstanceIds).toEqual(['deck-hall']);
    const naiJuti = executeCardAbility(makeState({ avatarZone: [nai], deck: [deckKui, deckHall] }), 'p1', nai, 'SUMMON_JUTI');
    expect(naiJuti.state.pendingDeckChoice?.candidateInstanceIds).toEqual(['deck-kui']);

    // 0 targets in Deck -> shuffles Deck cleanly
    const missJuti = executeCardAbility(makeState({ avatarZone: [hall], deck: [fakeNai, deckKui] }), 'p1', hall, 'SUMMON_JUTI');
    expect(missJuti.state.pendingDeckChoice).toBeUndefined();
    expect(missJuti.state.gameEvents?.some(e => e.event.type === 'DECK_SHUFFLED')).toBe(true);

    // Respects BT10-057 Deck->Hand lock
    const lockedState = makeState({
      avatarZone: [kui],
      deck: [deckHall],
      noDeckToHandLockOwnTurnsRemaining: 1
    });
    const lockedJuti = executeCardAbility(lockedState, 'p1', kui, 'SUMMON_JUTI');
    expect(lockedJuti.state.pendingDeckChoice).toBeUndefined();
    expect(lockedJuti.state.players.p1.hand).toHaveLength(0);
  });

  it('SD02-016 (ระเบิดVery Fat Man): rejects missing/fake triple, pays 3-card cost on Reaction queue (no double-pay), wipes ALL opponent Avatars', () => {
    const bomb = makeInstance('SD02-016', 'bomb-1', 'p1');
    const kuiHand = makeInstance('PRMO-065', 'kui-hand', 'p1');
    const hallBoard = makeInstance('PRMO-066', 'hall-board', 'p1');
    const naiHand = makeInstance('PRMO-067', 'nai-hand', 'p1');
    const fakeNai = makeInstance('SD03-002', 'fake-nai', 'p1');
    const oppA = makeInstance('SD01-001', 'opp-a', 'p2');
    const oppB = makeInstance('SD04-001', 'opp-b', 'p2');

    // Negative: fake นายนิรยบาล does NOT satisfy triple cost
    const badRwState = openReactionWindow(
      makeState(
        { hand: [bomb, kuiHand, fakeNai], avatarZone: [hallBoard] },
        { avatarZone: [oppA] },
        { currentTurnPlayerIndex: 1 }
      ),
      { type: 'AVATAR_SUMMONED', actorId: 'p2', targetInstanceId: 'opp-a' },
      undefined,
      { forceOpen: true }
    );
    expect(badRwState.reactionWindow?.priorityPlayerId).toBe('p1');
    const badQueue = queueReactionCard(badRwState, 'p1', 'bomb-1');
    expect(badQueue.ok).toBe(false);

    // Positive: valid mixed Hand + Field triple -> pays cost immediately on queue, resolves without double-pay, destroys ALL opp Avatars!
    const goodRwState = openReactionWindow(
      makeState(
        { hand: [bomb, kuiHand, naiHand], avatarZone: [hallBoard] },
        { avatarZone: [oppA, oppB] },
        { currentTurnPlayerIndex: 1 }
      ),
      { type: 'AVATAR_SUMMONED', actorId: 'p2', targetInstanceId: 'opp-a' },
      undefined,
      { forceOpen: true }
    );
    expect(goodRwState.reactionWindow?.priorityPlayerId).toBe('p1');
    const queued = queueReactionCard(goodRwState, 'p1', 'bomb-1');
    expect(queued.ok).toBe(true);
    expect(queued.state.players.p1.hell.map(c => c.instanceId)).toEqual(
      expect.arrayContaining(['kui-hand', 'hall-board', 'nai-hand'])
    );
    expect(queued.state.players.p1.avatarZone).toHaveLength(0);
    expect(queued.state.players.p1.hand).toHaveLength(0);

    // Opponent passes priority -> Smart Auto-Pass finishes the window (p1 has 0 remaining legal reactions) and resolves SD02-016!
    const p2Pass = passReactionPriority(queued.state, 'p2');
    expect(p2Pass.ok).toBe(true);
    const finalState = p2Pass.state.reactionWindow
      ? passReactionPriority(p2Pass.state, 'p1').state
      : p2Pass.state;
    expect(finalState.players.p2.avatarZone).toHaveLength(0);
    expect(finalState.players.p2.hell.map(c => c.instanceId)).toEqual(
      expect.arrayContaining(['opp-a', 'opp-b'])
    );
    expect(validateGameState(finalState)).toBeNull();
  });

  it('SD02-020 (สมชาย ห้องเช่าถูกๆ): grants +2 POWER ONLY to attacking กุ่ย/ฮอล/นาย until END_OF_BATTLE (not idle, not defending, not นายนิรยบาล)', () => {
    const land = makeInstance('SD02-020', 'somchai-land', 'p1');
    const kui = makeInstance('PRMO-065', 'kui-atk', 'p1'); // base POWER 2
    const fakeNai = makeInstance('SD03-002', 'fake-nai-atk', 'p1'); // base POWER 2
    const oppGuard = makeInstance('SD03-014', 'opp-guard', 'p2'); // base POWER 3

    const state = makeState(
      { avatarZone: [kui, fakeNai] },
      { avatarZone: [oppGuard] },
      { currentPhase: 'BATTLE', landMagicZone: land }
    );
    // Idle: +0 POWER
    expect(calculateNetPower(state.players.p1.avatarZone.find(a => a.instanceId === 'kui-atk')!)).toBe(2);

    // Declaring attack with กุ่ย -> +2 POWER (2 -> 4), beats oppGuard (POWER 3), then expires at END_OF_BATTLE!
    const atkState = declareAttack(state, 'kui-atk', {
      type: 'AVATAR',
      playerId: 'p2',
      instanceId: 'opp-guard'
    });
    expect(atkState).not.toBeNull();
    expect(calculateNetPower(atkState!.players.p1.avatarZone.find(a => a.instanceId === 'kui-atk')!)).toBe(4);
    const resolved = resolveDeclaredBattle(atkState!);
    expect(resolved.state.players.p2.hell.some(c => c.instanceId === 'opp-guard')).toBe(true);
    expect(calculateNetPower(resolved.state.players.p1.avatarZone.find(a => a.instanceId === 'kui-atk')!)).toBe(2);

    // Negative: นายนิรยบาล พ่อจีจ้า does NOT get +2 POWER when attacking
    const fakeBasePower = calculateNetPower(state.players.p1.avatarZone.find(a => a.instanceId === 'fake-nai-atk')!);
    const fakeAtk = declareAttack(state, 'fake-nai-atk', {
      type: 'AVATAR',
      playerId: 'p2',
      instanceId: 'opp-guard'
    });
    expect(fakeAtk).not.toBeNull();
    expect(calculateNetPower(fakeAtk!.players.p1.avatarZone.find(a => a.instanceId === 'fake-nai-atk')!)).toBe(fakeBasePower);
  });

  it('SD07-019 (เมืองลกเอี๋ยง): +2 POWER to own Avatars with 4+ distinct colors (ignoring ไร้สี, synergizing with โคลัมบัส นักท่องเรือ)', () => {
    const luoyang = makeInstance('SD07-019', 'luoyang-land', 'p1');
    const red = makeInstance('SD01-001', 'av-red', 'p1'); // แดง, pwr 5
    const blue = makeInstance('SD02-001', 'av-blue', 'p1'); // ฟ้า, pwr 2
    const purple = makeInstance('SD03-001', 'av-purple', 'p1'); // ม่วง, pwr 5
    const green = makeInstance('SD04-001', 'av-green', 'p1'); // เขียว, pwr 4
    const colorless = makeInstance('SD08-006', 'av-colorless', 'p1'); // ไร้สี, pwr 2
    const oppAv = makeInstance('SD02-001', 'opp-av', 'p2'); // ฟ้า, pwr 2

    // 3 colors + ไร้สี -> NOT 4 colors -> +0 POWER
    const threePlusColorless = makeState(
      { avatarZone: [red, blue, purple, colorless] },
      { avatarZone: [oppAv] },
      { landMagicZone: luoyang }
    );
    expect(calculateNetPower(threePlusColorless.players.p1.avatarZone.find(a => a.instanceId === 'av-blue')!)).toBe(2);

    // 4 distinct colors -> +2 POWER to ALL own Avatars, +0 to opponent Avatars!
    const fourColors = makeState(
      { avatarZone: [red, blue, purple, green] },
      { avatarZone: [oppAv] },
      { landMagicZone: luoyang }
    );
    expect(calculateNetPower(fourColors.players.p1.avatarZone.find(a => a.instanceId === 'av-red')!)).toBe(7);
    expect(calculateNetPower(fourColors.players.p1.avatarZone.find(a => a.instanceId === 'av-blue')!)).toBe(4);
    expect(calculateNetPower(fourColors.players.p1.avatarZone.find(a => a.instanceId === 'av-purple')!)).toBe(7);
    expect(calculateNetPower(fourColors.players.p1.avatarZone.find(a => a.instanceId === 'av-green')!)).toBe(6);
    expect(calculateNetPower(fourColors.players.p2.avatarZone.find(a => a.instanceId === 'opp-av')!)).toBe(2);

    // Deck synergy: BT05-016 (โคลัมบัส นักท่องเรือ — counts as all 4 colors!) alone triggers เมืองลกเอี๋ยง!
    const columbus = makeInstance('BT05-016', 'columbus-1', 'p1'); // base POWER 4
    const columbusState = makeState(
      { avatarZone: [columbus] },
      { avatarZone: [oppAv] },
      { landMagicZone: luoyang }
    );
    expect(calculateNetPower(columbusState.players.p1.avatarZone[0])).toBe(6); // 4 + 2
    expect(calculateNetPower(columbusState.players.p2.avatarZone[0])).toBe(2);
  });
});
