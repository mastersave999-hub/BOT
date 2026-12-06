import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Card, CardInstance, GameState, PlayerState } from '../src/engine/types';
import type { GameEvent } from '../src/engine/gameEvents';
import { classifyCard } from '../src/engine/hybridMode';
import { calculateEffectiveCost, calculateNetPower } from '../src/engine/layers';
import { avatarHasKeyword } from '../src/engine/abilityEngine';
import { checkModificationEquip } from '../src/engine/equipLegality';
import { recomputeContinuousEffects } from '../src/engine/continuousEffects';
import { resolveEffectPlan } from '../src/engine/effectResolver';
import {
  dispatchTriggersForEvent,
  resolvePendingInteractiveTrigger
} from '../src/engine/triggerEngine';
import {
  normalizeCardText,
  validateCompiledAst,
  type AiEffectAst,
  type AiEffectClause
} from '../src/engine/ai/effectAst';
import {
  EffectCache,
  InMemoryLruEffectCacheStore,
  currentCacheVersionContext
} from '../src/engine/ai/effectCache';
import {
  RUNTIME_CACHE_MODEL_ID,
  attemptInteractivePlacementResolution,
  resetRuntimeFallbackForTests
} from '../src/engine/ai/runtimeFallback';
import {
  VERIFIED_AI_CARD_REGISTRY,
  isCardAutoVerified,
  listAutoVerifiedPrintIds,
  resolveCertifiedExecutionMode
} from '../src/engine/ai/executionMode';

const REAL_CARD_DB = JSON.parse(
  readFileSync(new URL('../cards_clean.json', import.meta.url), 'utf8')
) as Card[];

const CARD_BY_PRINT_ID = new Map<string, Card>();
for (const card of REAL_CARD_DB) {
  if (!CARD_BY_PRINT_ID.has(card.printId)) {
    CARD_BY_PRINT_ID.set(card.printId, card);
  }
}

function realCard(printId: string): Card {
  const found = CARD_BY_PRINT_ID.get(printId);
  if (!found) throw new Error(`Real card not found in cards_clean.json: ${printId}`);
  return found;
}

function makeInstance(
  card: Card,
  instanceId: string,
  ownerId: string,
  overrides: Partial<CardInstance> = {}
): CardInstance {
  return {
    instanceId,
    card,
    ownerId,
    originalOwnerId: ownerId,
    controllerId: ownerId,
    isRested: false,
    isFaceUp: true,
    layerModifiers: [],
    attachedInstances: [],
    ...overrides
  };
}

function makeFillerAvatar(
  instanceId: string,
  ownerId: string,
  overrides: Partial<Card> = {}
): CardInstance {
  const baseCard: Card = {
    ...realCard('BT01-007'),
    name: 'นักรบทดสอบ',
    mainEffect: '',
    symbol: 'คน',
    color: 'แดง',
    cost: 2,
    power: 2,
    type: 'Avatar',
    subtype: null,
    ...overrides
  };
  return makeInstance(baseCard, instanceId, ownerId);
}

function makeLifeCards(ownerId: string, faceUpCount: number): CardInstance[] {
  const lifeBase = realCard('BT01-007');
  return Array.from({ length: 5 }, (_, idx) =>
    makeInstance(lifeBase, `${ownerId}-life-${idx}`, ownerId, {
      isFaceUp: idx < faceUpCount
    })
  );
}

function makePlayer(id: string, overrides: Partial<PlayerState> = {}): PlayerState {
  return {
    id,
    name: id.toUpperCase(),
    seat: id === 'p1' ? 0 : 1,
    deck: Array.from({ length: 12 }, (_, idx) => makeFillerAvatar(`${id}-deck-${idx}`, id)),
    hand: [],
    lifeDeck: makeLifeCards(id, 0),
    avatarZone: [],
    constructZone: [],
    magicZone: [],
    hell: [],
    darkDimension: [],
    isCritical: false,
    reactMagicBudget: { ownTurnRemaining: 1, opponentTurnRemaining: 1 },
    usedMagicTypesThisTurn: new Set(),
    hasPerformedNormalSummon: false,
    isDefeated: false,
    ...overrides
  };
}

function makeState(
  p1Overrides: Partial<PlayerState> = {},
  p2Overrides: Partial<PlayerState> = {},
  stateOverrides: Partial<GameState> = {}
): GameState {
  return {
    id: 'phase12-2-cert-game',
    mode: 'DUEL',
    turnNumber: 3,
    roundNumber: 2,
    currentTurnPlayerIndex: 0,
    playerOrder: ['p1', 'p2'],
    currentPhase: 'MAIN',
    players: {
      p1: makePlayer('p1', p1Overrides),
      p2: makePlayer('p2', p2Overrides)
    },
    landMagicZone: null,
    limbo: [],
    eventLog: [],
    gameEvents: [],
    activeContinuousEffects: [],
    delayedTriggers: [],
    stateRevision: 1,
    ...stateOverrides
  };
}

function cl(
  partial: Partial<AiEffectClause> & Pick<AiEffectClause, 'sourceText'>
): AiEffectClause {
  return {
    conditions: [],
    effects: [],
    continuousEffects: [],
    unresolved: [],
    ...partial
  };
}

function prepareCertifiedCard(
  printId: string,
  buildClauses: (normalizedText: string) => AiEffectClause[]
): { card: Card; ast: AiEffectAst; cache: EffectCache } {
  const card = realCard(printId);
  expect(classifyCard(card).status).toBe('UNSUPPORTED');
  const normalized = normalizeCardText(card.mainEffect ?? '');
  const candidate: AiEffectAst = {
    status: 'COMPILE_CANDIDATE',
    printId,
    clauses: buildClauses(normalized),
    unsupportedReasons: []
  };
  const validation = validateCompiledAst(candidate, normalized, printId);
  expect(validation.ok, `Phase 11.1 rejected ${printId}: ${validation.reason ?? ''}`).toBe(true);
  expect(validation.ast?.fullySupported).toBe(true);

  const cache = new EffectCache(new InMemoryLruEffectCacheStore(32));
  cache.putCompile({
    printId,
    mainEffect: card.mainEffect ?? '',
    context: currentCacheVersionContext(RUNTIME_CACHE_MODEL_ID),
    ast: candidate,
    fullySupported: true
  });

  const cert = resolveCertifiedExecutionMode(card, candidate);
  expect(cert.mode, `Expected ${printId} to resolve as AUTO_VERIFIED`).toBe('AUTO_VERIFIED');
  expect(isCardAutoVerified(card, candidate)).toBe(true);
  return { card, ast: candidate, cache };
}

const CERTIFIED_IN_PHASE_12_2 = new Set<string>();
function trackCertified(printId: string): string {
  CERTIFIED_IN_PHASE_12_2.add(printId);
  return printId;
}

describe('Phase 12.2 — Continuous Auras & Modification Magic Equip Restrictions Certification (18 Real Cards)', () => {
  beforeEach(() => {
    resetRuntimeFallbackForTests();
  });

  // =========================================================================
  // Group A: Conditional Avatar Continuous Auras (6 real cards)
  // =========================================================================
  describe('Group A: Conditional Avatar Continuous Auras (6 real cards)', () => {
    it('[BT05-015] กาเวน อัศวินโต๊ะกลมแห่งแสงอาทิตย์ — POWER +2 ONLY during opponent turn + printed โล่มนุษย์', async () => {
      const id = trackCertified('BT05-015');
      const { card, cache } = prepareCertifiedCard(id, text => [
        cl({
          sourceText: text,
          timing: { mode: 'CONTINUOUS' },
          continuousEffects: [{
            layer: 1,
            powerMod: 2,
            targetSelf: true,
            onlyDuringTurn: 'opponent'
          }]
        })
      ]);

      const gawain = makeInstance(card, 'p1-gawain', 'p1');
      const ownTurnState = makeState({ avatarZone: [gawain] }, {}, { currentTurnPlayerIndex: 0 });
      const placed = await attemptInteractivePlacementResolution(ownTurnState, gawain, {
        actorId: 'p1',
        triggerEvent: 'AVATAR_SUMMONED',
        cache
      });
      expect(placed.outcome).toBe('EXECUTED');
      if (placed.outcome === 'EXECUTED') {
        const ownRecomputed = recomputeContinuousEffects(placed.state);
        const ownGawain = ownRecomputed.players.p1.avatarZone[0];
        expect(calculateNetPower(ownGawain)).toBe(4);
        expect(avatarHasKeyword(ownGawain, 'โล่มนุษย์', ownRecomputed.turnNumber)).toBe(true);

        // Opponent turn -> POWER +2 (4 -> 6)
        const oppRecomputed = recomputeContinuousEffects({
          ...ownRecomputed,
          currentTurnPlayerIndex: 1
        });
        expect(calculateNetPower(oppRecomputed.players.p1.avatarZone[0])).toBe(6);

        // Back to own turn -> POWER reverts to 4
        const backOwn = recomputeContinuousEffects({
          ...oppRecomputed,
          currentTurnPlayerIndex: 0
        });
        expect(calculateNetPower(backOwn.players.p1.avatarZone[0])).toBe(4);
      }
    });

    it('[RM01-014] กาเวน อัศวินโต๊ะกลมแห่งแสงอาทิตย์ (reprint) — turn-conditional POWER +2 on opponent turn', async () => {
      const id = trackCertified('RM01-014');
      const { card, cache } = prepareCertifiedCard(id, text => [
        cl({
          sourceText: text,
          timing: { mode: 'CONTINUOUS' },
          continuousEffects: [{
            layer: 1,
            powerMod: 2,
            targetSelf: true,
            onlyDuringTurn: 'opponent'
          }]
        })
      ]);

      const gawain = makeInstance(card, 'p1-rm-gawain', 'p1');
      const placed = await attemptInteractivePlacementResolution(
        makeState({ avatarZone: [gawain] }, {}, { currentTurnPlayerIndex: 1 }),
        gawain,
        { actorId: 'p1', triggerEvent: 'AVATAR_SUMMONED', cache }
      );
      expect(placed.outcome).toBe('EXECUTED');
      if (placed.outcome === 'EXECUTED') {
        expect(calculateNetPower(placed.state.players.p1.avatarZone[0])).toBe(6);
        const ownTurn = recomputeContinuousEffects({ ...placed.state, currentTurnPlayerIndex: 0 });
        expect(calculateNetPower(ownTurn.players.p1.avatarZone[0])).toBe(4);
      }
    });

    it('[SD03-005] สุวาน — POWER +1 per UNIQUE-named Avatar "นายนิรยบาล" in own Hell (deduplicates copies)', async () => {
      const id = trackCertified('SD03-005');
      const { card, cache } = prepareCertifiedCard(id, text => [
        cl({
          sourceText: text,
          timing: { mode: 'CONTINUOUS' },
          continuousEffects: [{
            layer: 1,
            powerMod: 0,
            targetSelf: true,
            perHellNamedUniquePower: {
              nameIncludes: 'นายนิรยบาล',
              cardType: 'Avatar',
              amount: 1,
              uniqueNames: true
            }
          }]
        })
      ]);

      const suwan = makeInstance(card, 'p1-suwan', 'p1');
      const hell1a = makeFillerAvatar('h-1a', 'p1', { name: 'นายนิรยบาล สุนัขแดง' });
      const hell1b = makeFillerAvatar('h-1b', 'p1', { name: 'นายนิรยบาล สุนัขแดง' }); // duplicate name!
      const hell2 = makeFillerAvatar('h-2', 'p1', { name: 'นายนิรยบาล หอกเหล็ก' });
      const hellNonMatch = makeFillerAvatar('h-3', 'p1', { name: 'นักรบทั่วไป' });

      const state = makeState({
        avatarZone: [suwan],
        hell: [hell1a, hell1b, hell2, hellNonMatch]
      });
      const placed = await attemptInteractivePlacementResolution(state, suwan, {
        actorId: 'p1',
        triggerEvent: 'AVATAR_SUMMONED',
        cache
      });
      expect(placed.outcome).toBe('EXECUTED');
      if (placed.outcome === 'EXECUTED') {
        // 2 unique names matching "นายนิรยบาล" -> base 0 + 2 = 2
        expect(calculateNetPower(placed.state.players.p1.avatarZone[0])).toBe(2);

        // Removing one unique name drops POWER to 1
        const reduced = recomputeContinuousEffects({
          ...placed.state,
          players: {
            ...placed.state.players,
            p1: { ...placed.state.players.p1, hell: [hell1a, hell1b] }
          }
        });
        expect(calculateNetPower(reduced.players.p1.avatarZone[0])).toBe(1);
      }
    });

    it('[BT09-036] ภูติผลไม้ มะม่วง — grants โล่มนุษย์ ONLY while Land "ป่าพงไพร เผ่าพงศ์พันธุ์" is on Land Magic Zone', async () => {
      const id = trackCertified('BT09-036');
      const { card, cache } = prepareCertifiedCard(id, text => [
        cl({
          sourceText: text,
          timing: { mode: 'CONTINUOUS' },
          continuousEffects: [{
            layer: 1,
            powerMod: 0,
            targetSelf: true,
            grantKeyword: 'โล่มนุษย์',
            requiresLandNamed: 'ป่าพงไพร เผ่าพงศ์พันธุ์'
          }]
        })
      ]);

      const mango = makeInstance(card, 'p1-mango', 'p1');
      const forestLand = makeInstance(
        { ...realCard('SD03-019'), name: 'ป่าพงไพร เผ่าพงศ์พันธุ์', mainEffect: '' },
        'p1-forest-land',
        'p1'
      );

      const withLand = makeState({ avatarZone: [mango] }, {}, { landMagicZone: forestLand });
      const placed = await attemptInteractivePlacementResolution(withLand, mango, {
        actorId: 'p1',
        triggerEvent: 'AVATAR_SUMMONED',
        cache
      });
      expect(placed.outcome).toBe('EXECUTED');
      if (placed.outcome === 'EXECUTED') {
        const avWith = placed.state.players.p1.avatarZone[0];
        expect(avWith.grantedKeywords).toContain('โล่มนุษย์');
        expect(avatarHasKeyword(avWith, 'โล่มนุษย์', placed.state.turnNumber)).toBe(true);

        // Land leaves -> keyword immediately revoked
        const withoutLand = recomputeContinuousEffects({
          ...placed.state,
          landMagicZone: null
        });
        expect(avatarHasKeyword(withoutLand.players.p1.avatarZone[0], 'โล่มนุษย์', withoutLand.turnNumber)).toBe(false);
      }
    });

    it('[BT09-038] ภูติผลไม้ มะเฟือง — grants เตะไข่ ONLY when Land "ป่าพงไพร เผ่าพงศ์พันธุ์" AND opponent has face-down Life', async () => {
      const id = trackCertified('BT09-038');
      const { card, cache } = prepareCertifiedCard(id, text => [
        cl({
          sourceText: text,
          timing: { mode: 'CONTINUOUS' },
          continuousEffects: [{
            layer: 1,
            powerMod: 0,
            targetSelf: true,
            grantKeyword: 'เตะไข่',
            requiresLandNamed: 'ป่าพงไพร เผ่าพงศ์พันธุ์',
            requiresOpponentFaceDownLife: true
          }]
        })
      ]);

      const starfruit = makeInstance(card, 'p1-starfruit', 'p1');
      const forestLand = makeInstance(
        { ...realCard('SD03-019'), name: 'ป่าพงไพร เผ่าพงศ์พันธุ์', mainEffect: '' },
        'p1-forest-land-2',
        'p1'
      );

      const state = makeState({ avatarZone: [starfruit] }, {}, { landMagicZone: forestLand });
      const placed = await attemptInteractivePlacementResolution(state, starfruit, {
        actorId: 'p1',
        triggerEvent: 'AVATAR_SUMMONED',
        cache
      });
      expect(placed.outcome).toBe('EXECUTED');
      if (placed.outcome === 'EXECUTED') {
        expect(avatarHasKeyword(placed.state.players.p1.avatarZone[0], 'เตะไข่', placed.state.turnNumber)).toBe(true);

        // Flip all opponent Life face-up -> condition becomes false -> เตะไข่ revoked
        const allFaceUp = recomputeContinuousEffects({
          ...placed.state,
          players: {
            ...placed.state.players,
            p2: {
              ...placed.state.players.p2,
              lifeDeck: placed.state.players.p2.lifeDeck.map(life => ({ ...life, isFaceUp: true }))
            }
          }
        });
        expect(avatarHasKeyword(allFaceUp.players.p1.avatarZone[0], 'เตะไข่', allFaceUp.turnNumber)).toBe(false);
      }
    });

    it('[BT12-038] กุ่ย พาลาดิน — dual partner-presence auras ("ฮอล" -> โล่มนุษย์, "นาย" -> POWER +2)', async () => {
      const id = trackCertified('BT12-038');
      const { card, cache } = prepareCertifiedCard(id, text => [
        cl({
          sourceText: text,
          timing: { mode: 'CONTINUOUS' },
          continuousEffects: [
            {
              layer: 1,
              powerMod: 0,
              targetSelf: true,
              grantKeyword: 'โล่มนุษย์',
              requiresAllyNamed: 'ฮอล'
            },
            {
              layer: 1,
              powerMod: 2,
              targetSelf: true,
              requiresAllyNamed: 'นาย'
            }
          ]
        })
      ]);

      const kui = makeInstance(card, 'p1-kui', 'p1');
      const hall = makeFillerAvatar('p1-hall', 'p1', { name: 'ฮอล' });
      const nai = makeFillerAvatar('p1-nai', 'p1', { name: 'นาย' });

      const bothState = makeState({ avatarZone: [kui, hall, nai] });
      const placed = await attemptInteractivePlacementResolution(bothState, kui, {
        actorId: 'p1',
        triggerEvent: 'AVATAR_SUMMONED',
        cache
      });
      expect(placed.outcome).toBe('EXECUTED');
      if (placed.outcome === 'EXECUTED') {
        const av = placed.state.players.p1.avatarZone[0];
        expect(avatarHasKeyword(av, 'โล่มนุษย์', placed.state.turnNumber)).toBe(true);
        expect(calculateNetPower(av)).toBe(4); // base 2 + 2

        // Remove "ฮอล" -> loses โล่มนุษย์, keeps POWER +2 from "นาย"
        const onlyNai = recomputeContinuousEffects({
          ...placed.state,
          players: {
            ...placed.state.players,
            p1: { ...placed.state.players.p1, avatarZone: [av, nai] }
          }
        });
        expect(avatarHasKeyword(onlyNai.players.p1.avatarZone[0], 'โล่มนุษย์', onlyNai.turnNumber)).toBe(false);
        expect(calculateNetPower(onlyNai.players.p1.avatarZone[0])).toBe(4);
      }
    });
  });

  // =========================================================================
  // Group B: Construct & Land Magic Continuous Auras (5 real cards)
  // =========================================================================
  describe('Group B: Construct & Land Magic Continuous Auras (5 real cards)', () => {
    it('[BT09-075] ห้างโรงเกลือ — Construct Layer 2 continuous Cost -1 to all opponent Avatars (revoked when Construct leaves)', async () => {
      const id = trackCertified('BT09-075');
      const { card, cache } = prepareCertifiedCard(id, text => [
        cl({
          sourceText: text,
          timing: { mode: 'CONTINUOUS' },
          continuousEffects: [{
            layer: 2,
            powerMod: 0,
            costMod: -1,
            targetController: 'OPPONENT'
          }]
        })
      ]);

      const mall = makeInstance(card, 'p1-mall', 'p1');
      const ownAv = makeFillerAvatar('p1-av', 'p1', { cost: 3 });
      const oppAv1 = makeFillerAvatar('p2-av-1', 'p2', { cost: 4 });
      const oppAv2 = makeFillerAvatar('p2-av-2', 'p2', { cost: 0 }); // floor at 0

      const state = makeState({ avatarZone: [ownAv], constructZone: [mall] }, { avatarZone: [oppAv1, oppAv2] });
      const placed = await attemptInteractivePlacementResolution(state, mall, { actorId: 'p1', cache });
      expect(placed.outcome).toBe('EXECUTED');
      if (placed.outcome === 'EXECUTED') {
        expect(calculateEffectiveCost(placed.state.players.p1.avatarZone[0])).toBe(3);
        expect(calculateEffectiveCost(placed.state.players.p2.avatarZone[0])).toBe(3);
        expect(calculateEffectiveCost(placed.state.players.p2.avatarZone[1])).toBe(0);

        // Construct leaves play -> Cost reverts to 4
        const removed = recomputeContinuousEffects({
          ...placed.state,
          players: {
            ...placed.state.players,
            p1: { ...placed.state.players.p1, constructZone: [] }
          }
        });
        expect(calculateEffectiveCost(removed.players.p2.avatarZone[0])).toBe(4);
      }
    });

    it('[SD03-019] สิมพลีนรก — Land Magic Layer 2 POWER +1 for ALL {symbol นรก} Avatars on field (both sides)', async () => {
      const id = trackCertified('SD03-019');
      const { card, cache } = prepareCertifiedCard(id, text => [
        cl({
          sourceText: text,
          timing: { mode: 'CONTINUOUS' },
          continuousEffects: [{
            layer: 2,
            powerMod: 1,
            targetSymbol: 'นรก',
            targetController: 'ANY'
          }]
        })
      ]);

      const land = makeInstance(card, 'p1-simpli', 'p1');
      const p1Hell = makeFillerAvatar('p1-hell-av', 'p1', { symbol: 'นรก', power: 2 });
      const p1Human = makeFillerAvatar('p1-human-av', 'p1', { symbol: 'คน', power: 2 });
      const p2Hell = makeFillerAvatar('p2-hell-av', 'p2', { symbol: 'นรก', power: 3 });

      const state = makeState({ avatarZone: [p1Hell, p1Human] }, { avatarZone: [p2Hell] }, { landMagicZone: land });
      const placed = await attemptInteractivePlacementResolution(state, land, { actorId: 'p1', cache });
      expect(placed.outcome).toBe('EXECUTED');
      if (placed.outcome === 'EXECUTED') {
        expect(calculateNetPower(placed.state.players.p1.avatarZone[0])).toBe(3);
        expect(calculateNetPower(placed.state.players.p1.avatarZone[1])).toBe(2);
        expect(calculateNetPower(placed.state.players.p2.avatarZone[0])).toBe(4);
      }
    });

    it('[KD01-019] เขาไกรลาส — Land Magic Layer 2 POWER +1 for ALL {symbol เทพ} Avatars on field (both sides)', async () => {
      const id = trackCertified('KD01-019');
      const { card, cache } = prepareCertifiedCard(id, text => [
        cl({
          sourceText: text,
          timing: { mode: 'CONTINUOUS' },
          continuousEffects: [{
            layer: 2,
            powerMod: 1,
            targetSymbol: 'เทพ',
            targetController: 'ANY'
          }]
        })
      ]);

      const land = makeInstance(card, 'p1-kailas', 'p1');
      const p1God = makeFillerAvatar('p1-god', 'p1', { symbol: 'เทพ', power: 3 });
      const p2God = makeFillerAvatar('p2-god', 'p2', { symbol: 'เทพ', power: 2 });
      const p2Beast = makeFillerAvatar('p2-beast', 'p2', { symbol: 'สัตว์', power: 2 });

      const state = makeState({ avatarZone: [p1God] }, { avatarZone: [p2God, p2Beast] }, { landMagicZone: land });
      const placed = await attemptInteractivePlacementResolution(state, land, { actorId: 'p1', cache });
      expect(placed.outcome).toBe('EXECUTED');
      if (placed.outcome === 'EXECUTED') {
        expect(calculateNetPower(placed.state.players.p1.avatarZone[0])).toBe(4);
        expect(calculateNetPower(placed.state.players.p2.avatarZone[0])).toBe(3);
        expect(calculateNetPower(placed.state.players.p2.avatarZone[1])).toBe(2);
      }
    });

    it('[SD07-019] เมืองลกเอี๋ยง — Land Magic Layer 2 POWER +2 to own Avatars ONLY when >= 4 distinct colors on own Avatar Zone', async () => {
      const id = trackCertified('SD07-019');
      const { card, cache } = prepareCertifiedCard(id, text => [
        cl({
          sourceText: text,
          timing: { mode: 'CONTINUOUS' },
          continuousEffects: [{
            layer: 2,
            powerMod: 2,
            targetController: 'SOURCE_CONTROLLER',
            requiresDistinctColorsOnField: 4
          }]
        })
      ]);

      const land = makeInstance(card, 'p1-luoyang', 'p1');
      const red = makeFillerAvatar('p1-red', 'p1', { color: 'แดง', power: 2 });
      const blue = makeFillerAvatar('p1-blue', 'p1', { color: 'น้ำเงิน', power: 2 });
      const green = makeFillerAvatar('p1-green', 'p1', { color: 'เขียว', power: 2 });
      const yellow = makeFillerAvatar('p1-yellow', 'p1', { color: 'เหลือง', power: 2 });
      const opp = makeFillerAvatar('p2-av', 'p2', { color: 'แดง', power: 2 });

      const state4 = makeState({ avatarZone: [red, blue, green, yellow] }, { avatarZone: [opp] }, { landMagicZone: land });
      const placed = await attemptInteractivePlacementResolution(state4, land, { actorId: 'p1', cache });
      expect(placed.outcome).toBe('EXECUTED');
      if (placed.outcome === 'EXECUTED') {
        expect(placed.state.players.p1.avatarZone.map(calculateNetPower)).toEqual([4, 4, 4, 4]);
        expect(calculateNetPower(placed.state.players.p2.avatarZone[0])).toBe(2);

        // Drop to 3 distinct colors -> aura turns off
        const state3 = recomputeContinuousEffects({
          ...placed.state,
          players: {
            ...placed.state.players,
            p1: { ...placed.state.players.p1, avatarZone: placed.state.players.p1.avatarZone.slice(0, 3) }
          }
        });
        expect(state3.players.p1.avatarZone.map(calculateNetPower)).toEqual([2, 2, 2]);
      }
    });

    it('[CC02-049] ดินแดนแห่งความหลากหลาย — Land Magic Layer 2 POWER +1 to all field Avatars ONLY when >= 2 own Avatars with NO duplicate Symbols', async () => {
      const id = trackCertified('CC02-049');
      const { card, cache } = prepareCertifiedCard(id, text => [
        cl({
          sourceText: text,
          timing: { mode: 'CONTINUOUS' },
          continuousEffects: [{
            layer: 2,
            powerMod: 1,
            targetController: 'ANY',
            requiresUniqueSymbolsMinAvatars: 2
          }]
        })
      ]);

      const land = makeInstance(card, 'p1-diversity', 'p1');
      const god = makeFillerAvatar('p1-god', 'p1', { symbol: 'เทพ', power: 2 });
      const beast = makeFillerAvatar('p1-beast', 'p1', { symbol: 'สัตว์', power: 2 });
      const dupGod = makeFillerAvatar('p1-god-2', 'p1', { symbol: 'เทพ', power: 2 });
      const opp = makeFillerAvatar('p2-av', 'p2', { symbol: 'คน', power: 3 });

      const uniqueState = makeState({ avatarZone: [god, beast] }, { avatarZone: [opp] }, { landMagicZone: land });
      const placed = await attemptInteractivePlacementResolution(uniqueState, land, { actorId: 'p1', cache });
      expect(placed.outcome).toBe('EXECUTED');
      if (placed.outcome === 'EXECUTED') {
        expect(calculateNetPower(placed.state.players.p1.avatarZone[0])).toBe(3);
        expect(calculateNetPower(placed.state.players.p1.avatarZone[1])).toBe(3);
        expect(calculateNetPower(placed.state.players.p2.avatarZone[0])).toBe(4);

        // Adding a duplicate Symbol ("เทพ") disables the aura immediately
        const dupState = recomputeContinuousEffects({
          ...placed.state,
          players: {
            ...placed.state.players,
            p1: { ...placed.state.players.p1, avatarZone: [...placed.state.players.p1.avatarZone, dupGod] }
          }
        });
        expect(calculateNetPower(dupState.players.p1.avatarZone[0])).toBe(2);
        expect(calculateNetPower(dupState.players.p2.avatarZone[0])).toBe(3);
      }
    });
  });

  // =========================================================================
  // Group C: Modification Magic Equip Restrictions & Layer 1 Buffs (4 real cards)
  // =========================================================================
  describe('Group C: Modification Magic Equip Restrictions & Layer 1 Buffs (4 real cards)', () => {
    it('[SD09-019] ดาบพระขรรค์ — equips ONLY Avatar "วานร", grants Layer 1 POWER +2, detaches cleanly to Hell when host leaves', async () => {
      const id = trackCertified('SD09-019');
      const { card, cache } = prepareCertifiedCard(id, () => [
        cl({
          sourceText: 'สวมใส่ได้เฉพาะ Avatar "วานร"',
          effects: [{
            kind: 'equip_modification',
            name: { kind: 'quoted-word', value: 'วานร', matching: 'DELIMITED_WORD_SEQUENCE' }
          }]
        }),
        cl({
          sourceText: 'Avatar ที่สวมใส่การ์ดใบนี้ POWER +2',
          timing: { mode: 'CONTINUOUS' },
          continuousEffects: [{
            layer: 1,
            powerMod: 2,
            onlyAttachedHost: true
          }]
        })
      ]);

      const sword = makeInstance(card, 'p1-sword', 'p1');
      const nonMonkey = makeFillerAvatar('p1-human', 'p1', { name: 'ทหารธรรมดา', power: 2 });
      const monkey = makeFillerAvatar('p1-monkey', 'p1', { name: 'วานร หนุมาน', power: 3 });

      // Illegal host only -> UNAVAILABLE (All-or-Nothing, card stays unattached)
      const illegalRes = await attemptInteractivePlacementResolution(
        makeState({ hand: [sword], avatarZone: [nonMonkey] }),
        sword,
        { actorId: 'p1', cache }
      );
      expect(illegalRes.outcome).toBe('UNAVAILABLE');
      expect(illegalRes.state.players.p1.hand).toHaveLength(1);

      // Legal host present -> attaches to วานร, Layer 1 POWER +2 applies immediately (3 -> 5)
      const legalRes = await attemptInteractivePlacementResolution(
        makeState({ hand: [sword], avatarZone: [nonMonkey, monkey] }),
        sword,
        { actorId: 'p1', cache }
      );
      expect(legalRes.outcome).toBe('EXECUTED');
      if (legalRes.outcome === 'EXECUTED') {
        const equippedMonkey = legalRes.state.players.p1.avatarZone.find(a => a.instanceId === 'p1-monkey')!;
        const untouchedHuman = legalRes.state.players.p1.avatarZone.find(a => a.instanceId === 'p1-human')!;
        expect(equippedMonkey.attachedInstances.map(a => a.instanceId)).toEqual(['p1-sword']);
        expect(calculateNetPower(equippedMonkey)).toBe(5);
        expect(calculateNetPower(untouchedHuman)).toBe(2);

        // Rulebook v3.2: when host Avatar is destroyed, attached Modification Magic detaches cleanly to Hell
        const destroyed = resolveEffectPlan(legalRes.state, {
          actorId: 'p2',
          effects: [{ kind: 'destroy_avatar', targetId: 'p1-monkey' }]
        });
        expect(destroyed.ok).toBe(true);
        expect(destroyed.state.players.p1.avatarZone.map(a => a.instanceId)).toEqual(['p1-human']);
        expect(destroyed.state.players.p1.hell.map(c => c.instanceId)).toEqual(
          expect.arrayContaining(['p1-monkey', 'p1-sword'])
        );
      }
    });

    it('[SD06-016] ยันต์ผ้าประเจียด — equips ONLY Avatar with "ค่ายบางระจัน" in Text Box and grants keyword ลูกฮึด', async () => {
      const id = trackCertified('SD06-016');
      const { card, cache } = prepareCertifiedCard(id, () => [
        cl({
          sourceText: 'สวมใส่ได้เฉพาะ Avatar ที่มี "ค่ายบางระจัน" อยู่ใน Text Box เท่านั้น',
          effects: [{
            kind: 'equip_modification',
            textBoxIncludes: 'ค่ายบางระจัน'
          }]
        }),
        cl({
          sourceText: 'Avatar ที่สวมใส่การ์ดใบนี้ได้รับความสามารถ ลูกฮึด',
          timing: { mode: 'CONTINUOUS' },
          continuousEffects: [{
            layer: 1,
            powerMod: 0,
            onlyAttachedHost: true,
            grantKeyword: 'ลูกฮึด'
          }]
        })
      ]);

      const talisman = makeInstance(card, 'p1-talisman', 'p1');
      const regularAv = makeFillerAvatar('p1-reg', 'p1', { mainEffect: 'จั่วการ์ด 1 ใบ' });
      const bangRachanAv = makeFillerAvatar('p1-brj', 'p1', { mainEffect: 'ต่อเนื่อง ถ้ามี ค่ายบางระจัน POWER +1' });

      expect(checkModificationEquip(card, regularAv.card, regularAv, 'p1').legal).toBe(false);
      expect(checkModificationEquip(card, bangRachanAv.card, bangRachanAv, 'p1').legal).toBe(true);

      const res = await attemptInteractivePlacementResolution(
        makeState({ hand: [talisman], avatarZone: [regularAv, bangRachanAv] }),
        talisman,
        { actorId: 'p1', cache }
      );
      expect(res.outcome).toBe('EXECUTED');
      if (res.outcome === 'EXECUTED') {
        const host = res.state.players.p1.avatarZone.find(a => a.instanceId === 'p1-brj')!;
        expect(host.attachedInstances.map(a => a.instanceId)).toEqual(['p1-talisman']);
        expect(host.grantedKeywords).toContain('ลูกฮึด');
        expect(avatarHasKeyword(host, 'ลูกฮึด', res.state.turnNumber)).toBe(true);
        expect(avatarHasKeyword(res.state.players.p1.avatarZone[0], 'ลูกฮึด', res.state.turnNumber)).toBe(false);
      }
    });

    it('[BT03-051] อาวุธหุ่นนักรบผู้กล้า "อีโบล่า ซอร์ด" — {Symbol หุ่นยนต์} restriction + POWER +1 (or +3 if host named หุ่นนักรบผู้กล้า)', async () => {
      const id = trackCertified('BT03-051');
      const { card, cache } = prepareCertifiedCard(id, () => [
        cl({
          sourceText: 'สวมใส่ได้เฉพาะ Avatar {Symbol หุ่นยนต์} เท่านั้น',
          effects: [{
            kind: 'equip_modification',
            symbol: 'หุ่นยนต์'
          }]
        }),
        cl({
          sourceText: 'Avatar ที่สวมใส่การ์ดใบนี้ POWER + 1 แต่ถ้า Avatar ที่สวมใส่การ์ดใบนี้ชื่อ "หุ่นนักรบผู้กล้า" POWER + 3 แทน',
          timing: { mode: 'CONTINUOUS' },
          continuousEffects: [{
            layer: 1,
            powerMod: 1,
            onlyAttachedHost: true,
            overridePowerIfHostNamed: { name: 'หุ่นนักรบผู้กล้า', powerMod: 3 }
          }]
        })
      ]);

      const ebolaSword = makeInstance(card, 'p1-ebola', 'p1');
      const genericBot = makeFillerAvatar('p1-bot-1', 'p1', { name: 'หุ่นยนต์ลาดตระเวน', symbol: 'หุ่นยนต์', power: 2 });
      const heroBot = makeFillerAvatar('p1-bot-2', 'p1', { name: 'หุ่นนักรบผู้กล้า', symbol: 'หุ่นยนต์', power: 3 });

      // 2 legal hosts -> NEEDS_INPUT selection
      const promptRes = await attemptInteractivePlacementResolution(
        makeState({ hand: [ebolaSword], avatarZone: [genericBot, heroBot] }),
        ebolaSword,
        { actorId: 'p1', cache }
      );
      expect(promptRes.outcome).toBe('NEEDS_INPUT');

      // Equip to generic robot -> POWER +1 (2 -> 3)
      const onGeneric = await attemptInteractivePlacementResolution(
        makeState({ hand: [ebolaSword], avatarZone: [genericBot, heroBot] }),
        ebolaSword,
        { actorId: 'p1', selectedTargetIds: ['p1-bot-1'], cache }
      );
      expect(onGeneric.outcome).toBe('EXECUTED');
      if (onGeneric.outcome === 'EXECUTED') {
        expect(calculateNetPower(onGeneric.state.players.p1.avatarZone[0])).toBe(3);
      }

      // Equip to "หุ่นนักรบผู้กล้า" -> POWER +3 override (3 -> 6)
      const onHero = await attemptInteractivePlacementResolution(
        makeState({ hand: [ebolaSword], avatarZone: [genericBot, heroBot] }),
        ebolaSword,
        { actorId: 'p1', selectedTargetIds: ['p1-bot-2'], cache }
      );
      expect(onHero.outcome).toBe('EXECUTED');
      if (onHero.outcome === 'EXECUTED') {
        expect(calculateNetPower(onHero.state.players.p1.avatarZone[1])).toBe(6);
      }
    });

    it('[SD08-016] นวมรัททาทุย — {symbol รัททาทุย} restriction + Layer 1 dynamic POWER +1 per own {symbol รัททาทุย} Avatar', async () => {
      const id = trackCertified('SD08-016');
      const { card, cache } = prepareCertifiedCard(id, () => [
        cl({
          sourceText: 'สวมใส่ได้แค่ Avatar {symbol รัททาทุย}',
          effects: [{
            kind: 'equip_modification',
            symbol: 'รัททาทุย'
          }]
        }),
        cl({
          sourceText: 'Avatar ที่สวมใส่ POWER+1 ตาม Avatar {symbol รัททาทุย} บนสนามฝ่ายเรา',
          timing: { mode: 'CONTINUOUS' },
          continuousEffects: [{
            layer: 1,
            powerMod: 0,
            onlyAttachedHost: true,
            perSymbolCountPower: { symbol: 'รัททาทุย', amount: 1, controller: 'self' }
          }]
        })
      ]);

      const glove = makeInstance(card, 'p1-glove', 'p1');
      const rat1 = makeFillerAvatar('p1-rat-1', 'p1', { name: 'รัททาทุย นักชก', symbol: 'รัททาทุย', power: 2 });
      const rat2 = makeFillerAvatar('p1-rat-2', 'p1', { name: 'รัททาทุย ผู้ช่วย', symbol: 'รัททาทุย', power: 1 });
      const oppRat = makeFillerAvatar('p2-rat', 'p2', { name: 'รัททาทุย ฝ่ายตรงข้าม', symbol: 'รัททาทุย', power: 2 });

      const res = await attemptInteractivePlacementResolution(
        makeState({ hand: [glove], avatarZone: [rat1, rat2] }, { avatarZone: [oppRat] }),
        glove,
        { actorId: 'p1', selectedTargetIds: ['p1-rat-1'], cache }
      );
      expect(res.outcome).toBe('EXECUTED');
      if (res.outcome === 'EXECUTED') {
        // Counts ONLY self-controlled รัททาทุย (2, not opponent's 1) -> base 2 + 2 = 4
        expect(calculateNetPower(res.state.players.p1.avatarZone[0])).toBe(4);
        // Other own rat does NOT get the attached-only buff
        expect(calculateNetPower(res.state.players.p1.avatarZone[1])).toBe(1);
      }
    });
  });

  // =========================================================================
  // Group D: Hell-Equip / Triggered Equip Modification Magic (3 real cards)
  // =========================================================================
  describe('Group D: Hell-Equip / Triggered Equip Modification Magic (3 real cards)', () => {
    it('[BT09-066] หอกศักดิ์สิทธิ์ เอ็ดดา — DECK_MILLED Hell-equip to "เทพธิดาแห่งวัลฮัลลา" via triggerEngine + immediate Layer 1 POWER +1', () => {
      const id = trackCertified('BT09-066');
      const { card, cache } = prepareCertifiedCard(id, () => [
        cl({
          sourceText: 'สวมใส่ได้เฉพาะ "เทพธิดาแห่งวัลฮัลลา " เท่านั้น',
          effects: [{
            kind: 'equip_modification',
            name: { kind: 'quoted-word', value: 'เทพธิดาแห่งวัลฮัลลา', matching: 'DELIMITED_WORD_SEQUENCE' }
          }]
        }),
        cl({
          sourceText: 'Avatar ที่สวมใส่การ์ดใบนี้ POWER+1',
          timing: { mode: 'CONTINUOUS' },
          continuousEffects: [{
            layer: 1,
            powerMod: 1,
            onlyAttachedHost: true
          }]
        }),
        cl({
          sourceText: 'ถ้าการ์ดใบนี้ถูกส่งลงนรกด้วยผลของ ธรณีสูบ : สามารถนำการ์ดใบนี้ไปสวมใส่ให้ "เทพธิดาแห่งวัลฮัลลา" บน Avatar Zone ฝ่ายเราได้',
          timing: { mode: 'AUTOMATIC', event: 'DECK_MILLED', subject: 'SOURCE' },
          effects: [{
            kind: 'equip_modification',
            controller: 'self',
            name: { kind: 'quoted-word', value: 'เทพธิดาแห่งวัลฮัลลา', matching: 'DELIMITED_WORD_SEQUENCE' },
            fromZones: ['hell']
          }]
        })
      ]);

      const edda = makeInstance(card, 'p1-edda', 'p1');
      const valkyrie1 = makeFillerAvatar('p1-valk-1', 'p1', { name: 'เทพธิดาแห่งวัลฮัลลา บรุนฮิลด์', power: 3 });
      const valkyrie2 = makeFillerAvatar('p1-valk-2', 'p1', { name: 'เทพธิดาแห่งวัลฮัลลา เฟรยา', power: 2 });
      const nonValk = makeFillerAvatar('p1-other', 'p1', { name: 'นักรบมนุษย์', power: 2 });

      const milledState = makeState({
        avatarZone: [valkyrie1, valkyrie2, nonValk],
        hell: [edda]
      });
      const millEvent: GameEvent = {
        eventId: 'ev-mill-edda',
        type: 'DECK_MILLED',
        playerId: 'p1',
        count: 1,
        cardInstanceIds: ['p1-edda']
      };

      const dispatched = dispatchTriggersForEvent(milledState, millEvent, { aiCache: cache });
      expect(dispatched.pendingInteractiveTriggers).toHaveLength(1);
      const triggerId = dispatched.pendingInteractiveTriggers![0].id;

      // Selecting non-Valkyrie host is rejected (illegal equip restriction)
      const badPick = resolvePendingInteractiveTrigger(dispatched, triggerId, {
        actorId: 'p1',
        selectedTargetIds: ['p1-other']
      });
      expect(badPick.ok).toBe(false);

      // Selecting legal Valkyrie equips Edda from Hell and immediately grants Layer 1 POWER +1 (3 -> 4)
      const goodPick = resolvePendingInteractiveTrigger(dispatched, triggerId, {
        actorId: 'p1',
        selectedTargetIds: ['p1-valk-1']
      });
      expect(goodPick.ok).toBe(true);
      expect(goodPick.status).toBe('RESOLVED');
      expect(goodPick.state.players.p1.hell).toHaveLength(0);
      const equippedValk = goodPick.state.players.p1.avatarZone.find(a => a.instanceId === 'p1-valk-1')!;
      expect(equippedValk.attachedInstances.map(a => a.instanceId)).toEqual(['p1-edda']);
      expect(calculateNetPower(equippedValk)).toBe(4);
    });

    it('[SD03-018] หอกแหลมแทงทุกวัน — DECK_MILLED Hell-equip gated by usedMagicTypesThisTurn Modification budget + Layer 1 {symbol นรก} POWER +1', () => {
      const id = trackCertified('SD03-018');
      const { card, cache } = prepareCertifiedCard(id, () => [
        cl({
          sourceText: 'POWER +1 ให้ Avatar {symbol นรก} ที่สวมใส่',
          timing: { mode: 'CONTINUOUS' },
          continuousEffects: [{
            layer: 1,
            powerMod: 1,
            onlyAttachedHost: true,
            targetSymbol: 'นรก'
          }]
        }),
        cl({
          sourceText: 'ถ้าการ์ดใบนี้ถูกส่งลงนรกด้วยผลของ ธรณีสูบ (ส่งการ์ดใบบนสุดจาก Deck ตกนรก) และในเทิร์นนี้ยังไม่ได้ใช้ Modification Magic : สามารถใช้งานการ์ดใบนี้จากนรกได้',
          timing: { mode: 'AUTOMATIC', event: 'DECK_MILLED', subject: 'SOURCE' },
          effects: [{
            kind: 'equip_modification',
            controller: 'self',
            symbol: 'นรก',
            fromZones: ['hell'],
            countsAsModificationMagic: true
          }]
        })
      ]);

      const spear = makeInstance(card, 'p1-spear', 'p1');
      const hellAv1 = makeFillerAvatar('p1-hell-1', 'p1', { symbol: 'นรก', power: 2 });
      const hellAv2 = makeFillerAvatar('p1-hell-2', 'p1', { symbol: 'นรก', power: 3 });

      const millEvent: GameEvent = {
        eventId: 'ev-mill-spear',
        type: 'DECK_MILLED',
        playerId: 'p1',
        count: 1,
        cardInstanceIds: ['p1-spear']
      };

      // If Modification Magic was ALREADY used this turn -> trigger does NOT queue (All-or-Nothing)
      const alreadyUsedState = makeState({
        avatarZone: [hellAv1, hellAv2],
        hell: [spear],
        usedMagicTypesThisTurn: new Set(['Modification'])
      });
      const blocked = dispatchTriggersForEvent(alreadyUsedState, millEvent, { aiCache: cache });
      expect(blocked.pendingInteractiveTriggers ?? []).toHaveLength(0);

      // Fresh turn -> queues interactive trigger, equips from Hell, marks Modification used, grants POWER +1
      const freshState = makeState({ avatarZone: [hellAv1, hellAv2], hell: [spear] });
      const queued = dispatchTriggersForEvent(freshState, millEvent, { aiCache: cache });
      expect(queued.pendingInteractiveTriggers).toHaveLength(1);
      const resolved = resolvePendingInteractiveTrigger(queued, queued.pendingInteractiveTriggers![0].id, {
        actorId: 'p1',
        selectedTargetIds: ['p1-hell-2']
      });
      expect(resolved.ok).toBe(true);
      expect(resolved.state.players.p1.hell).toHaveLength(0);
      expect(resolved.state.players.p1.usedMagicTypesThisTurn.has('Modification')).toBe(true);
      expect(calculateNetPower(resolved.state.players.p1.avatarZone[1])).toBe(4);
    });

    it('[ODY1-077] หอกแหลมแทงทุกวัน ทุกวัน (reprint) — DECK_MILLED Hell-equip to {symbol นรก} Avatar + immediate Layer 1 POWER +1', () => {
      const id = trackCertified('ODY1-077');
      const { card, cache } = prepareCertifiedCard(id, () => [
        cl({
          sourceText: 'POWER +1 ให้ Avatar {symbol นรก} ที่สวมใส่',
          timing: { mode: 'CONTINUOUS' },
          continuousEffects: [{
            layer: 1,
            powerMod: 1,
            onlyAttachedHost: true,
            targetSymbol: 'นรก'
          }]
        }),
        cl({
          sourceText: 'ถ้าการ์ดใบนี้ถูกส่งลงนรกด้วยผลของ ธรณีสูบ : สามารถใช้งานการ์ดใบนี้จากนรกได้',
          timing: { mode: 'AUTOMATIC', event: 'DECK_MILLED', subject: 'SOURCE' },
          effects: [{
            kind: 'equip_modification',
            controller: 'self',
            symbol: 'นรก',
            fromZones: ['hell']
          }]
        })
      ]);

      const spear = makeInstance(card, 'p1-ody-spear', 'p1');
      const hellAv1 = makeFillerAvatar('p1-hell-ody-1', 'p1', { symbol: 'นรก', power: 1 });
      const hellAv2 = makeFillerAvatar('p1-hell-ody-2', 'p1', { symbol: 'นรก', power: 2 });

      const millEvent: GameEvent = {
        eventId: 'ev-mill-ody-spear',
        type: 'DECK_MILLED',
        playerId: 'p1',
        count: 1,
        cardInstanceIds: ['p1-ody-spear']
      };
      const queued = dispatchTriggersForEvent(
        makeState({ avatarZone: [hellAv1, hellAv2], hell: [spear] }),
        millEvent,
        { aiCache: cache }
      );
      expect(queued.pendingInteractiveTriggers).toHaveLength(1);
      const resolved = resolvePendingInteractiveTrigger(queued, queued.pendingInteractiveTriggers![0].id, {
        actorId: 'p1',
        selectedTargetIds: ['p1-hell-ody-1']
      });
      expect(resolved.ok).toBe(true);
      expect(resolved.state.players.p1.hell).toHaveLength(0);
      expect(calculateNetPower(resolved.state.players.p1.avatarZone[0])).toBe(2);
    });
  });

  // =========================================================================
  // Cross-Cutting Engine Guarantees: Keyword Layer Consistency & Equip Legality
  // =========================================================================
  describe('Cross-Cutting Guarantees: avatarHasKeyword & Modification Equip Legality', () => {
    it('avatarHasKeyword respects printed + grantedKeywords, honors blanking, and never falsely matches prohibited attached text', () => {
      const prohibitionMod = makeInstance(
        {
          ...realCard('SD09-019'),
          name: 'โซ่ต้องห้าม',
          mainEffect: 'Avatar ที่สวมใส่การ์ดใบนี้ ไม่สามารถใช้ เตะไข่ ได้'
        },
        'mod-prohibit',
        'p1'
      );
      const host = makeFillerAvatar('p1-host', 'p1', { mainEffect: 'โล่มนุษย์' });
      host.attachedInstances = [prohibitionMod];

      // Printed keyword works, prohibited keyword in attached card text does NOT falsely match
      expect(avatarHasKeyword(host, 'โล่มนุษย์', 3)).toBe(true);
      expect(avatarHasKeyword(host, 'เตะไข่', 3)).toBe(false);

      // Continuous grantedKeywords works on unblanked Avatar
      host.grantedKeywords = ['เตะไข่'];
      expect(avatarHasKeyword(host, 'เตะไข่', 3)).toBe(true);

      // Blanking suppresses printed & granted keywords while active, and expires on next turn
      host.abilitiesBlankedUntilTurnNumber = 3;
      expect(avatarHasKeyword(host, 'โล่มนุษย์', 3)).toBe(false);
      expect(avatarHasKeyword(host, 'เตะไข่', 3)).toBe(false);
      expect(avatarHasKeyword(host, 'โล่มนุษย์', 4)).toBe(true);
    });

    it('checkModificationEquip enforces Cost cap/floor, Color, Symbol, and controller restrictions on effective stats + detaches illegal hosts', () => {
      const restrictedModCard: Card = {
        ...realCard('SD09-019'),
        name: 'เกราะทดสอบ',
        mainEffect: 'สวมใส่ได้เฉพาะ Avatar สีแดง {symbol เทพ} Cost 3 หรือน้อยกว่า ฝ่ายเรา เท่านั้น'
      };
      const legalHost = makeFillerAvatar('p1-ok', 'p1', { color: 'แดง', symbol: 'เทพ', cost: 3 });
      const tooExpensive = makeFillerAvatar('p1-hi', 'p1', { color: 'แดง', symbol: 'เทพ', cost: 4 });
      const wrongColor = makeFillerAvatar('p1-blue', 'p1', { color: 'น้ำเงิน', symbol: 'เทพ', cost: 2 });
      const oppHost = makeFillerAvatar('p2-ok', 'p2', { color: 'แดง', symbol: 'เทพ', cost: 2 });

      expect(checkModificationEquip(restrictedModCard, legalHost.card, legalHost, 'p1').legal).toBe(true);
      expect(checkModificationEquip(restrictedModCard, tooExpensive.card, tooExpensive, 'p1').legal).toBe(false);
      expect(checkModificationEquip(restrictedModCard, wrongColor.card, wrongColor, 'p1').legal).toBe(false);
      expect(checkModificationEquip(restrictedModCard, oppHost.card, oppHost, 'p1').legal).toBe(false);

      // If host's effective Cost becomes 4 via continuous aura (exceeds Cost <= 3), recomputeContinuousEffects detaches it to Hell
      const modInst = makeInstance(restrictedModCard, 'p1-armor', 'p1');
      const costInflator = makeInstance(
        { ...realCard('BT09-075'), name: 'สิ่งก่อสร้างเพิ่ม Cost', mainEffect: '' },
        'p2-inflator',
        'p2',
        {
          aiCompiledContinuousEffects: [{
            layer: 2,
            powerMod: 0,
            costMod: 1,
            targetController: 'OPPONENT'
          }]
        }
      );
      const mutatedHost: CardInstance = {
        ...legalHost,
        attachedInstances: [modInst]
      };
      const enforced = recomputeContinuousEffects(
        makeState({ avatarZone: [mutatedHost] }, { constructZone: [costInflator] })
      );
      expect(enforced.players.p1.avatarZone[0].attachedInstances).toHaveLength(0);
      expect(enforced.players.p1.hell.map(c => c.instanceId)).toContain('p1-armor');
    });
  });

  // =========================================================================
  // Strict 1-to-1 Registry Integrity Assertion (Phase 12.2 + Full Manifest)
  // =========================================================================
  describe('Registry Integrity (Phase 12.2)', () => {
    it('ensures all 18 Phase 12.2 printIds match 1-to-1 and total AUTO_VERIFIED count is 57', () => {
      const phase12_2Registered = listAutoVerifiedPrintIds()
        .filter(id => VERIFIED_AI_CARD_REGISTRY[id]?.verifiedBy === 'phase12_2')
        .sort();
      const tested = [...CERTIFIED_IN_PHASE_12_2].sort();
      expect(phase12_2Registered.length).toBe(18);
      expect(tested).toEqual(phase12_2Registered);

      const allRegistered = listAutoVerifiedPrintIds();
      expect(allRegistered.length).toBeGreaterThanOrEqual(57);
      for (const printId of allRegistered) {
        expect(resolveCertifiedExecutionMode(realCard(printId)).mode).toBe('AUTO_VERIFIED');
      }
    });
  });
});
