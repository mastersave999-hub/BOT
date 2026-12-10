import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Card, CardInstance, GameState, PlayerState } from '../src/engine/types';
import { parseCardText } from '../src/engine/cardTextAdapter';
import { recomputeContinuousEffects } from '../src/engine/continuousEffects';
import { validateDeck } from '../src/engine/deckValidator';
import { resolveEffectPlan } from '../src/engine/effectResolver';
import { checkModificationEquip } from '../src/engine/equipLegality';
import { getGemPaymentCardUnavailableReason } from '../src/engine/gemPayment';
import { payGemAndPlayFromHand } from '../src/engine/gameRules';
import { classifyCard } from '../src/engine/hybridMode';
import { calculateEffectiveSymbol, calculateNetPower } from '../src/engine/layers';
import { EffectCache, InMemoryLruEffectCacheStore } from '../src/engine/ai/effectCache';
import { listAutoVerifiedPrintIds, VERIFIED_AI_CARD_REGISTRY } from '../src/engine/ai/executionMode';
import { listVerifiedStaticAstPrintIds, resolveCardUiExecutionStatus, VERIFIED_STATIC_AST_REGISTRY } from '../src/engine/ai/verifiedStaticAsts';

const REAL_CARD_DB = JSON.parse(
  readFileSync(new URL('../cards_clean.json', import.meta.url), 'utf8')
) as Card[];

function getRealCard(printId: string): Card {
  const card = REAL_CARD_DB.find(item => item.printId === printId);
  if (!card) throw new Error(`Missing card in cards_clean.json: ${printId}`);
  return structuredClone(card);
}

function makeInstance(printId: string, instanceId: string, ownerId = 'p1', overrides: Partial<CardInstance> = {}): CardInstance {
  return {
    instanceId,
    card: getRealCard(printId),
    ownerId,
    controllerId: ownerId,
    isFaceUp: true,
    isRested: false,
    attachedInstances: [],
    layerModifiers: [],
    ...overrides
  };
}

function makeBlankPlayer(id: string): PlayerState {
  return {
    id, name: id, isAi: false, hand: [], deck: [], lifeDeck: [], hell: [], darkDimension: [],
    avatarZone: [], constructZone: [], magicZone: [],
    usedMagicTypesThisTurn: new Set(), summonCountThisTurn: 0
  };
}

function makeState(p1: Partial<PlayerState> = {}, p2: Partial<PlayerState> = {}): GameState {
  return {
    id: 'test-phase13-8',
    mode: 'DUEL',
    turnNumber: 2,
    currentTurnPlayerIndex: 0,
    playerOrder: ['p1', 'p2'],
    currentPhase: 'MAIN',
    players: { p1: { ...makeBlankPlayer('p1'), ...p1 }, p2: { ...makeBlankPlayer('p2'), ...p2 } },
    eventLog: [],
    stateRevision: 1,
    processedCommandIds: [],
    triggerUsage: []
  };
}

const MAIN_COUNTS: Record<string, number> = {
  'B2SA-008': 2, 'B2SA-009': 1, 'BT06-031': 1, 'BT09-057': 1, 'BT11-024': 1, 'BT12-005': 3,
  'CC01-045': 1, 'CC03-004': 2, 'CC03-049': 1, 'KD04-001': 3, 'KD04-003': 4, 'KD04-004': 2,
  'KD04-005': 4, 'KD04-012': 1, 'KD04-013': 4, 'KD04-014': 3, 'KD04-015': 1, 'KD04-017': 1,
  'ODY1-084': 1, 'RM01-011': 2, 'RM01-045': 3, 'SD01-017': 2, 'SD05-020': 2, 'SD06-014': 1,
  'SD07-017': 1, 'SD08-013': 2
};
const LIFE_IDS = ['BT11-075', 'KD03-022', 'KD03-025', 'KD04-021', 'PRMO-098'];

const NEWLY_CERTIFIED_PHASE_13_8 = [
  'BT11-075', 'KD04-005', 'KD04-013', 'KD04-015', 'ODY1-084',
  // Migraine Batch 1 (3 bespoke cards promoted from MANUAL to Tier 1)
  'KD04-014', 'RM01-011', 'CC03-049',
  // Migraine Batch 2 (3 bespoke core-engine cards promoted from MANUAL to Tier 1)
  'KD04-017', 'KD04-004', 'CC03-004',
  // Migraine Batch 3 (final 3 boss/modal cards promoted from MANUAL to Tier 1 -> 100% Tier 1!)
  'CC01-045', 'KD04-001', 'KD04-012'
];

/** 0 MANUAL cards remaining across the entire 55-card Migraine Deck! */
const EXPECTED_MANUAL_FAIL_CLOSED: string[] = [];

describe('Phase 13.8 — Real Deck Certification (Migraine / Ebola / Bipolar / Cancer deck)', () => {
  it('validates the full 55-card deck, every printId exists, newly certified cards are VERIFIED_WORKING with 0 AI calls, and registry parity stays 81/81', () => {
    const emptyCache = new EffectCache(new InMemoryLruEffectCacheStore(16));
    expect(Object.keys(MAIN_COUNTS)).toHaveLength(26);
    expect(Object.values(MAIN_COUNTS).reduce((a, b) => a + b, 0)).toBe(50);

    const main50: Card[] = Object.entries(MAIN_COUNTS).flatMap(([id, n]) =>
      Array.from({ length: n }, () => getRealCard(id)));
    const life5 = LIFE_IDS.map(getRealCard);
    expect(main50).toHaveLength(50);
    expect(validateDeck(main50, life5).isValid).toBe(true);

    for (const id of NEWLY_CERTIFIED_PHASE_13_8) {
      const card = getRealCard(id);
      expect(classifyCard(card).status, id).toBe('VERIFIED_WORKING');
      expect(parseCardText(card).status, id).toBe('PARSED_READY');
      expect(resolveCardUiExecutionStatus(card, emptyCache).tier, id).toBe('ENGINE_VERIFIED');
    }
    for (const id of EXPECTED_MANUAL_FAIL_CLOSED) {
      expect(resolveCardUiExecutionStatus(getRealCard(id), emptyCache).tier, `${id} must stay MANUAL`).toBe('MANUAL');
    }
    // Assert 0 MANUAL cards across ALL 26 unique main + 5 unique life cards (100% automated).
    const allDeckUniqueIds = [...Object.keys(MAIN_COUNTS), ...LIFE_IDS];
    const manualCardsRemaining = allDeckUniqueIds.filter(
      id => resolveCardUiExecutionStatus(getRealCard(id), emptyCache).tier === 'MANUAL'
    );
    expect(manualCardsRemaining, 'Migraine deck must have 0 MANUAL cards remaining').toEqual([]);
    // Reprints of Batch 1 & Batch 2 cards share exact rules and are certified as Tier 1.
    for (const reprintId of ['BT03-051', 'BT04-053', 'CC01-049', 'BT06-009', 'PRMO-074']) {
      const card = getRealCard(reprintId);
      expect(classifyCard(card).status, reprintId).toBe('VERIFIED_WORKING');
      expect(parseCardText(card).status, reprintId).toBe('PARSED_READY');
      expect(resolveCardUiExecutionStatus(card, emptyCache).tier, reprintId).toBe('ENGINE_VERIFIED');
    }

    const aiIds = listAutoVerifiedPrintIds().sort();
    const staticIds = listVerifiedStaticAstPrintIds().sort();
    expect(aiIds).toHaveLength(81);
    expect(staticIds).toEqual(aiIds);
    expect(Object.keys(VERIFIED_AI_CARD_REGISTRY)).toHaveLength(81);
    expect(Object.keys(VERIFIED_STATIC_AST_REGISTRY)).toHaveLength(81);
  });

  it('BT11-075 อ่อ เปอร์ลา: next Main Phase returns a Modification Magic (only) from Hell to hand', () => {
    const clause = parseCardText(getRealCard('BT11-075')).clauses[0];
    expect(clause.timing).toMatchObject({ event: 'PHASE_STARTED', phase: 'MAIN' });
    expect(clause.effects[0]).toMatchObject({
      kind: 'recover_from_hell', cardType: 'Magic', magicSubtype: 'Modification', count: 1, destination: 'hand'
    });

    const mod = makeInstance('KD04-013', 'mod-1');
    const normal = makeInstance('B2SA-008', 'normal-1');
    const state = makeState({ hell: [normal, mod] });
    const ok = resolveEffectPlan(state, {
      actorId: 'p1',
      effects: [{ kind: 'recover_from_hell', playerId: 'p1', instanceIds: ['mod-1'], count: 1, destination: 'hand', cardType: 'Magic', magicSubtype: 'Modification' }]
    });
    expect(ok.ok).toBe(true);
    expect(ok.state.players.p1.hand.map(c => c.instanceId)).toEqual(['mod-1']);
    expect(ok.state.players.p1.hell.map(c => c.instanceId)).toEqual(['normal-1']);

    const bad = resolveEffectPlan(state, {
      actorId: 'p1',
      effects: [{ kind: 'recover_from_hell', playerId: 'p1', instanceIds: ['normal-1'], count: 1, destination: 'hand', cardType: 'Magic', magicSubtype: 'Modification' }]
    });
    expect(bad.ok).toBe(false);
  });

  it('KD04-013 อีโบล่า ซอร์ด (+ reprint BT03-051): หุ่นยนต์-only equip, POWER +1 or +3 on "หุ่นนักรบผู้กล้า"', () => {
    const sword = getRealCard('KD04-013');
    const migraine = makeInstance('KD04-003', 'migraine'); // name contains "หุ่นนักรบผู้กล้า"
    const daibaria = makeInstance('KD04-005', 'daibaria'); // หุ่นยนต์ but another name
    const god = makeInstance('SD01-008', 'god'); // symbol เทพ
    expect(checkModificationEquip(sword, migraine.card, migraine, 'p1').legal).toBe(true);
    expect(checkModificationEquip(sword, daibaria.card, daibaria, 'p1').legal).toBe(true);
    expect(checkModificationEquip(sword, god.card, god, 'p1').legal).toBe(false);

    for (const id of ['KD04-013', 'BT03-051']) {
      const equipped = recomputeContinuousEffects(makeState({
        avatarZone: [
          { ...migraine, attachedInstances: [makeInstance(id, `sword-a-${id}`)] },
          { ...daibaria, attachedInstances: [makeInstance(id, `sword-b-${id}`)] }
        ]
      }));
      const [m, d] = equipped.players.p1.avatarZone;
      expect(calculateNetPower(m), `${id} on หุ่นนักรบผู้กล้า`).toBe(migraine.card.power + 3);
      expect(calculateNetPower(d), `${id} on other หุ่นยนต์`).toBe(daibaria.card.power + 1);
    }
  });

  it('KD04-015 GHD โคลค: เครื่องจักร equip restriction maps to หุ่นยนต์ and the host Symbol cannot be changed', () => {
    const cloak = getRealCard('KD04-015');
    const robot = makeInstance('KD04-003', 'robot');
    const god = makeInstance('SD01-008', 'god');
    expect(checkModificationEquip(cloak, robot.card, robot, 'p1').legal).toBe(true);
    expect(checkModificationEquip(cloak, god.card, god, 'p1').legal).toBe(false);

    const symbolChange = { layer: 1 as const, powerMod: 0, symbolMod: 'เทพ', sourceCardId: 'test-symbol-change' };
    const unprotected = { ...robot, layerModifiers: [symbolChange] };
    expect(calculateEffectiveSymbol(unprotected)).toBe('เทพ');
    const protectedHost = { ...robot, layerModifiers: [symbolChange], attachedInstances: [makeInstance('KD04-015', 'cloak-1')] };
    expect(calculateEffectiveSymbol(protectedHost)).toBe('หุ่นยนต์');
  });

  it('ODY1-084 เจ้ากล้าดียังไง: React on opponent attack declaration sends the attacker to Hell (same plan as BT01-039)', () => {
    const ody = parseCardText(getRealCard('ODY1-084')).clauses[0];
    const reference = parseCardText(getRealCard('BT01-039')).clauses[0];
    expect(ody.timing).toEqual(reference.timing);
    expect(ody.timing.event).toBe('ATTACK_DECLARED');
    expect(ody.effects).toEqual(reference.effects);
    expect(ody.effects).toEqual([{ kind: 'destroy_avatar', target: 'event_subject' }]);
  });

  it('KD04-005 ยานเกราะผู้กล้า : ไดบาเรีย: draws 1 when paid as summon Cost, and only pays for red หุ่นยนต์ Avatars', () => {
    const daibaria = makeInstance('KD04-005', 'dai-1');
    const target = makeInstance('KD04-001', 'target-1'); // red หุ่นยนต์, cost 5
    const filler = makeInstance('KD04-003', 'filler-1'); // gem 2 colorless
    const drawn = makeInstance('B2SA-008', 'deck-1');
    const state = makeState({ hand: [target, daibaria, filler], deck: [drawn, makeInstance('B2SA-008', 'deck-2')] });

    const played = payGemAndPlayFromHand(state, 'p1', 'target-1', ['dai-1', 'filler-1']);
    expect(played.ok).toBe(true);
    expect(played.state.players.p1.avatarZone.map(c => c.instanceId)).toEqual(['target-1']);
    expect(played.state.players.p1.hell.map(c => c.instanceId).sort()).toEqual(['dai-1', 'filler-1']);
    expect(played.state.players.p1.hand.map(c => c.instanceId)).toEqual(['deck-1']);
    expect(played.state.players.p1.deck.map(c => c.instanceId)).toEqual(['deck-2']);

    // Illegal: red but not หุ่นยนต์, and หุ่นยนต์ but not red.
    const redNonRobot = makeInstance('SD01-008', 'red-god');
    const reason = getGemPaymentCardUnavailableReason(daibaria, redNonRobot);
    expect(reason).toContain('ใช้เป็น Cost ได้เฉพาะ');
    expect(getGemPaymentCardUnavailableReason(daibaria, target)).toBeNull();
    const rejected = payGemAndPlayFromHand(
      makeState({ hand: [redNonRobot, daibaria], deck: [drawn] }), 'p1', 'red-god', ['dai-1']);
    expect(rejected.ok).toBe(false);
  });
});
