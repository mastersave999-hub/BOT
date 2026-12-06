import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Card, CardInstance, GameState, PlayerState } from '../src/engine/types';
import type { GameEvent } from '../src/engine/gameEvents';
import { classifyCard } from '../src/engine/hybridMode';
import { calculateNetPower } from '../src/engine/layers';
import { recomputeContinuousEffects } from '../src/engine/continuousEffects';
import { resolveHellChoice } from '../src/engine/hellChoice';
import {
  dispatchTriggersForEvent,
  resolvePendingInteractiveTrigger,
  resolveTriggeredEvent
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
  analyzeAstClauseRequirements,
  executeAstClause,
  executeAstOneShot
} from '../src/engine/ai/astEngineAdapter';
import {
  RUNTIME_CACHE_MODEL_ID,
  attemptActivatedClauseExecution,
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

function makeInstance(card: Card, instanceId: string, ownerId: string, overrides: Partial<CardInstance> = {}): CardInstance {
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

function makeFillerCards(count: number, prefix: string, ownerId: string, overrides: Partial<Card> = {}): CardInstance[] {
  const baseCard: Card = {
    ...realCard('BT01-007'),
    name: 'การ์ดทดสอบ',
    mainEffect: '',
    symbol: 'คน',
    color: 'สีแดง',
    cost: 1,
    power: 2,
    gem: 1,
    ...overrides
  };
  return Array.from({ length: count }, (_, idx) =>
    makeInstance(
      { ...baseCard, id: `${prefix}-${idx + 1}`, printId: `${prefix}-${idx + 1}` },
      `${prefix}-${idx + 1}`,
      ownerId
    )
  );
}

function makeLifeCards(ownerId: string, faceUpCount = 0): CardInstance[] {
  const lifeCard: Card = {
    id: `${ownerId}-life`,
    printId: `${ownerId}-life`,
    name: 'LIFE Card',
    type: 'Life',
    cost: 0,
    power: 0,
    gem: 0,
    color: 'ไร้สี',
    symbol: '',
    rarity: 'C',
    mainEffect: '',
    image: '',
    set: 'TEST'
  };
  return Array.from({ length: 5 }, (_, idx) =>
    makeInstance(lifeCard, `${ownerId}-life-${idx + 1}`, ownerId, { isFaceUp: idx < faceUpCount })
  );
}

function makePlayer(id: string, overrides: Partial<PlayerState> = {}): PlayerState {
  return {
    id,
    name: id.toUpperCase(),
    seat: id === 'p1' ? 0 : 1,
    deck: makeFillerCards(12, `${id}-deck`, id),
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
  p1: Partial<PlayerState> = {},
  p2: Partial<PlayerState> = {},
  overrides: Partial<GameState> = {}
): GameState {
  return {
    id: 'phase12-1-cert-game',
    mode: 'DUEL',
    turnNumber: 2,
    roundNumber: 1,
    currentTurnPlayerIndex: 0,
    playerOrder: ['p1', 'p2'],
    currentPhase: 'MAIN',
    players: {
      p1: makePlayer('p1', p1),
      p2: makePlayer('p2', p2)
    },
    landMagicZone: null,
    limbo: [],
    eventLog: [],
    gameEvents: [],
    activeContinuousEffects: [],
    delayedTriggers: [],
    stateRevision: 1,
    ...overrides
  };
}

function cl(partial: Partial<AiEffectClause> & Pick<AiEffectClause, 'sourceText'>): AiEffectClause {
  return {
    conditions: [],
    effects: [],
    continuousEffects: [],
    unresolved: [],
    ...partial
  };
}

function buildValidatedAst(card: Card, clauses: AiEffectClause[]): AiEffectAst {
  const normalized = normalizeCardText(card.mainEffect);
  const candidate: AiEffectAst = {
    printId: card.printId,
    status: 'COMPILE_CANDIDATE',
    clauses,
    unsupportedReasons: []
  };
  const checked = validateCompiledAst(candidate, normalized, card.printId);
  if (!checked.ok || !checked.ast) {
    throw new Error(`validateCompiledAst failed for ${card.printId}: ${checked.reason}`);
  }
  expect(checked.ast.status).toBe('COMPILE_CANDIDATE');
  expect(checked.ast.fullySupported).toBe(true);
  return candidate;
}

function seedCache(card: Card, ast: AiEffectAst): EffectCache {
  const cache = new EffectCache(new InMemoryLruEffectCacheStore(64));
  cache.putCompile({
    printId: card.printId,
    mainEffect: card.mainEffect ?? '',
    context: currentCacheVersionContext(RUNTIME_CACHE_MODEL_ID),
    ast,
    fullySupported: true
  });
  return cache;
}

function prepareCertifiedCard(
  printId: string,
  buildClauses: (normalizedText: string, card: Card) => AiEffectClause[]
): { card: Card; ast: AiEffectAst; cache: EffectCache } {
  const card = realCard(printId);
  expect(classifyCard(card).status).not.toBe('VERIFIED_WORKING');
  const normalizedText = normalizeCardText(card.mainEffect);
  const ast = buildValidatedAst(card, buildClauses(normalizedText, card));
  const cache = seedCache(card, ast);
  expect(isCardAutoVerified(card, ast)).toBe(true);
  return { card, ast, cache };
}

function makeEvent(event: Omit<GameEvent, 'eventId'> & { eventId?: string }): GameEvent {
  return {
    eventId: event.eventId ?? `evt-${Math.random().toString(36).slice(2, 10)}`,
    ...event
  } as GameEvent;
}

const CERTIFIED_IN_PHASE_12_1 = new Set<string>();
function trackCertified(printId: string): string {
  CERTIFIED_IN_PHASE_12_1.add(printId);
  return printId;
}

describe('Phase 12.1 — Mill Trigger Headers & Hell Recovery / Summon / Banish End-to-End Certification', () => {
  beforeEach(() => {
    resetRuntimeFallbackForTests();
  });

  // =========================================================================
  // Group A — Trigger-Header DECK_MILLED (5 real cards)
  // =========================================================================
  describe('Group A — Trigger-Header DECK_MILLED (5 real cards)', () => {
    it('[BT01-015] นายนิรยบาล "เต๋า" — non-placement safety + DECK_MILLED trigger mills both players 2', async () => {
      const id = trackCertified('BT01-015');
      const { card, cache } = prepareCertifiedCard(id, text => [
        cl({
          sourceText: text,
          timing: { mode: 'AUTOMATIC', event: 'DECK_MILLED', eventSubject: 'SOURCE' },
          effects: [
            { kind: 'mill_cards', player: 'self', count: 2 },
            { kind: 'mill_cards', player: 'opponent', count: 2 }
          ]
        })
      ]);

      // Negative: summoning BT01-015 onto Avatar Zone must NOT fire its DECK_MILLED clause
      const onField = makeInstance(card, 'p1-tao-field', 'p1');
      const summonState = makeState({ avatarZone: [onField] });
      const summonRes = await attemptInteractivePlacementResolution(summonState, onField, {
        actorId: 'p1',
        triggerEvent: 'AVATAR_SUMMONED',
        cache
      });
      expect(summonRes.outcome).toBe('EXECUTED');
      expect(summonRes.state.players.p1.deck).toHaveLength(12);
      expect(summonRes.state.players.p2.deck).toHaveLength(12);

      // Positive: when BT01-015 is milled from Deck to Hell, DECK_MILLED fires and both players mill 2
      const milledTao = makeInstance(card, 'p1-tao-milled', 'p1');
      const milledState = makeState({ hell: [milledTao] });
      const afterMill = resolveTriggeredEvent(
        milledState,
        makeEvent({ type: 'DECK_MILLED', playerId: 'p1', count: 1, cardInstanceIds: ['p1-tao-milled'] }),
        undefined,
        undefined,
        { aiCache: cache }
      ).state;
      expect(afterMill.players.p1.deck).toHaveLength(10);
      expect(afterMill.players.p1.hell).toHaveLength(3); // tao + 2 milled
      expect(afterMill.players.p2.deck).toHaveLength(10);
      expect(afterMill.players.p2.hell).toHaveLength(2);
    });

    it('[BT01-018] นีโม่ — non-placement safety + DECK_MILLED returns itself to Deck and shuffles', async () => {
      const id = trackCertified('BT01-018');
      const { card, cache } = prepareCertifiedCard(id, text => [
        cl({
          sourceText: text,
          timing: { mode: 'AUTOMATIC', event: 'DECK_MILLED', eventSubject: 'SOURCE' },
          effects: [{ kind: 'return_to_deck', target: 'source_card', count: 1, position: 'shuffle' }]
        })
      ]);

      // Negative: summoning onto Avatar Zone must NOT return itself to Deck
      const onField = makeInstance(card, 'p1-nemo-field', 'p1');
      const summonRes = await attemptInteractivePlacementResolution(makeState({ avatarZone: [onField] }), onField, {
        actorId: 'p1',
        triggerEvent: 'AVATAR_SUMMONED',
        cache
      });
      expect(summonRes.outcome).toBe('EXECUTED');
      expect(summonRes.state.players.p1.avatarZone.map(c => c.instanceId)).toEqual(['p1-nemo-field']);

      // Positive: when milled into Hell, returns to Deck + emits DECK_SHUFFLED
      const milledNemo = makeInstance(card, 'p1-nemo-milled', 'p1');
      const milledState = makeState({ hell: [milledNemo] });
      const afterMill = resolveTriggeredEvent(
        milledState,
        makeEvent({ type: 'DECK_MILLED', playerId: 'p1', count: 1, cardInstanceIds: ['p1-nemo-milled'] }),
        undefined,
        undefined,
        { aiCache: cache }
      ).state;
      expect(afterMill.players.p1.hell).toHaveLength(0);
      expect(afterMill.players.p1.deck).toHaveLength(13);
      expect(afterMill.players.p1.deck.some(c => c.instanceId === 'p1-nemo-milled')).toBe(true);
      expect((afterMill.gameEvents ?? []).some(e => e.event.type === 'DECK_SHUFFLED' && e.event.playerId === 'p1')).toBe(true);
    });

    it('[CC02-014] แร้งทึ้งศพ — ONCE_PER_TURN DECK_MILLED (any) draws 1 card once per turn on field', async () => {
      const id = trackCertified('CC02-014');
      const { card, cache } = prepareCertifiedCard(id, text => [
        cl({
          sourceText: text,
          timing: { mode: 'AUTOMATIC', frequency: 'ONCE_PER_TURN', event: 'DECK_MILLED' },
          effects: [{ kind: 'draw_self', count: 1 }]
        })
      ]);

      const vulture = makeInstance(card, 'p1-vulture', 'p1');
      const state = makeState({ avatarZone: [vulture] });

      // Negative: placement does not fire DECK_MILLED
      const onSummon = await attemptInteractivePlacementResolution(state, vulture, {
        actorId: 'p1',
        triggerEvent: 'AVATAR_SUMMONED',
        cache
      });
      expect(onSummon.outcome).toBe('EXECUTED');
      expect(onSummon.state.players.p1.hand).toHaveLength(0);

      // Positive: first DECK_MILLED draws 1 card
      const afterFirstMill = resolveTriggeredEvent(
        state,
        makeEvent({ type: 'DECK_MILLED', playerId: 'p2', count: 1, cardInstanceIds: ['p2-milled-1'] }),
        undefined,
        undefined,
        { aiCache: cache }
      ).state;
      expect(afterFirstMill.players.p1.hand).toHaveLength(1);
      expect(afterFirstMill.players.p1.deck).toHaveLength(11);

      // Negative (ONCE_PER_TURN): second DECK_MILLED in same turn does NOT draw again
      const afterSecondMill = resolveTriggeredEvent(
        afterFirstMill,
        makeEvent({ type: 'DECK_MILLED', playerId: 'p2', count: 1, cardInstanceIds: ['p2-milled-2'] }),
        undefined,
        undefined,
        { aiCache: cache }
      ).state;
      expect(afterSecondMill.players.p1.hand).toHaveLength(1);
    });

    it('[ODY1-030] นายนิรยบาล "เต๋า" (ODY1 reprint) — DECK_MILLED trigger mills both players 2', () => {
      const id = trackCertified('ODY1-030');
      const { card, cache } = prepareCertifiedCard(id, text => [
        cl({
          sourceText: text,
          timing: { mode: 'AUTOMATIC', event: 'DECK_MILLED', eventSubject: 'SOURCE' },
          effects: [
            { kind: 'mill_cards', player: 'self', count: 2 },
            { kind: 'mill_cards', player: 'opponent', count: 2 }
          ]
        })
      ]);

      const milled = makeInstance(card, 'p1-ody-tao', 'p1');
      const afterMill = resolveTriggeredEvent(
        makeState({ hell: [milled] }),
        makeEvent({ type: 'DECK_MILLED', playerId: 'p1', count: 1, cardInstanceIds: ['p1-ody-tao'] }),
        undefined,
        undefined,
        { aiCache: cache }
      ).state;
      expect(afterMill.players.p1.deck).toHaveLength(10);
      expect(afterMill.players.p2.deck).toHaveLength(10);
      expect(afterMill.players.p2.hell).toHaveLength(2);
    });

    it('[ODY1-031] นีโม่ (ODY1 reprint) — DECK_MILLED trigger returns itself to Deck and shuffles', () => {
      const id = trackCertified('ODY1-031');
      const { card, cache } = prepareCertifiedCard(id, text => [
        cl({
          sourceText: text,
          timing: { mode: 'AUTOMATIC', event: 'DECK_MILLED', eventSubject: 'SOURCE' },
          effects: [{ kind: 'return_to_deck', target: 'source_card', count: 1, position: 'shuffle' }]
        })
      ]);

      const milled = makeInstance(card, 'p1-ody-nemo', 'p1');
      const afterMill = resolveTriggeredEvent(
        makeState({ hell: [milled] }),
        makeEvent({ type: 'DECK_MILLED', playerId: 'p1', count: 1, cardInstanceIds: ['p1-ody-nemo'] }),
        undefined,
        undefined,
        { aiCache: cache }
      ).state;
      expect(afterMill.players.p1.hell).toHaveLength(0);
      expect(afterMill.players.p1.deck).toHaveLength(13);
      expect(afterMill.players.p1.deck.some(c => c.instanceId === 'p1-ody-nemo')).toBe(true);
    });
  });

  // =========================================================================
  // Group B — Hell Recovery (Hell -> Hand) (6 real cards)
  // =========================================================================
  describe('Group B — Hell Recovery (Hell -> Hand) (6 real cards)', () => {
    it('[BT01-013] พ่อบุญใหญ่ — Last Words recovers {symbol สัตว์} Cost <= 4 from Hell with interactive NEEDS_INPUT selection', () => {
      const id = trackCertified('BT01-013');
      const { card, cache } = prepareCertifiedCard(id, text => [
        cl({
          sourceText: text,
          timing: { mode: 'AUTOMATIC', event: 'AVATAR_DESTROYED', eventSubject: 'SOURCE' },
          effects: [
            {
              kind: 'recover_from_hell',
              cardType: 'Avatar',
              symbol: 'สัตว์',
              costAtMost: 4,
              count: 1,
              destination: 'hand'
            }
          ]
        })
      ]);

      const father = makeInstance(card, 'p1-bt01-013', 'p1');
      const validAnimal1 = makeInstance({ ...realCard('BT01-007'), name: 'สัตว์ Cost 2', symbol: 'สัตว์', cost: 2, mainEffect: '' }, 'p1-animal-1', 'p1');
      const validAnimal2 = makeInstance({ ...realCard('BT01-007'), name: 'สัตว์ Cost 4', symbol: 'สัตว์', cost: 4, mainEffect: '' }, 'p1-animal-2', 'p1');
      const tooExpensive = makeInstance({ ...realCard('BT01-007'), name: 'สัตว์ Cost 5', symbol: 'สัตว์', cost: 5, mainEffect: '' }, 'p1-animal-5', 'p1');
      const wrongSymbol = makeInstance({ ...realCard('BT01-007'), name: 'คน Cost 2', symbol: 'คน', cost: 2, mainEffect: '' }, 'p1-human-2', 'p1');

      // 2 legal matches -> Phase 11.2b interactive trigger queue asks player to choose between validAnimal1 & validAnimal2 only
      const state = makeState({ hell: [father, validAnimal1, validAnimal2, tooExpensive, wrongSymbol] });
      const dispatched = dispatchTriggersForEvent(
        state,
        makeEvent({ type: 'AVATAR_DESTROYED', instanceId: 'p1-bt01-013', ownerId: 'p1', controllerId: 'p1', cardName: card.name }),
        { aiCache: cache }
      );
      expect(dispatched.pendingInteractiveTriggers).toHaveLength(1);
      const pending = dispatched.pendingInteractiveTriggers![0];
      const pendingReq = analyzeAstClauseRequirements(dispatched, pending.ast, pending.clauseIndex, {
        actorId: pending.controllerId,
        sourceInstanceId: pending.sourceInstanceId,
        sourceCardType: pending.card.type
      });
      // พ่อบุญใหญ่ (Cost 3, {symbol สัตว์}) is itself in Hell on Last Words and has no self-exclusion clause,
      // so all 3 {symbol สัตว์} Cost <= 4 Avatars are legal candidates while Cost 5 & {symbol คน} are excluded.
      expect(pendingReq.targetPrompt?.candidateIds).toEqual(['p1-bt01-013', 'p1-animal-1', 'p1-animal-2']);

      // Player selects p1-animal-2 -> moves to Hand, other Hell cards stay untouched
      const resolved = resolvePendingInteractiveTrigger(
        dispatched,
        pending.id,
        { actorId: 'p1', selectedTargetIds: ['p1-animal-2'] }
      );
      expect(resolved.ok).toBe(true);
      expect(resolved.state.players.p1.hand.map(c => c.instanceId)).toEqual(['p1-animal-2']);
      expect(resolved.state.players.p1.hell.map(c => c.instanceId)).not.toContain('p1-animal-2');
      expect(resolved.state.players.p1.hell.map(c => c.instanceId)).toContain('p1-animal-1');
    });

    it('[BT06-063] ประตูวัลฮัลลา — Land Magic ONCE_PER_TURN ACTIVATED with genuine Mill Cost (2) recovers Avatar "เทพธิดาแห่งวัลฮัลลา"', async () => {
      const id = trackCertified('BT06-063');
      const { card, ast } = prepareCertifiedCard(id, text => [
        cl({
          sourceText: text,
          timing: { mode: 'ACTIVATED', frequency: 'ONCE_PER_TURN' },
          cost: { kind: 'mill', count: 2 },
          effects: [
            {
              kind: 'recover_from_hell',
              cardType: 'Avatar',
              name: { kind: 'quoted-word', value: 'เทพธิดาแห่งวัลฮัลลา', matching: 'DELIMITED_WORD_SEQUENCE' },
              count: 1,
              destination: 'hand'
            }
          ]
        })
      ]);

      const gate = makeInstance(card, 'p1-valhalla-gate', 'p1');
      const valkyrie = makeInstance({ ...realCard('BT01-007'), name: 'บรุนฮิลด์ เทพธิดาแห่งวัลฮัลลา', mainEffect: '' }, 'p1-valkyrie', 'p1');

      // Negative (All-or-Nothing): empty Hell -> UNAVAILABLE, Deck is NOT milled
      const emptyHellState = makeState({ hell: [] }, {}, { landMagicZone: gate });
      const blockedEmpty = await attemptActivatedClauseExecution(emptyHellState, gate, 0, { actorId: 'p1', ast });
      expect(blockedEmpty.outcome).toBe('UNAVAILABLE');
      expect(blockedEmpty.state.players.p1.deck).toHaveLength(12);

      // Negative (Insufficient Mill Cost): Deck has only 1 card -> UNAVAILABLE
      const lowDeckState = makeState({ deck: makeFillerCards(1, 'p1-low', 'p1'), hell: [valkyrie] }, {}, { landMagicZone: gate });
      const blockedLowDeck = await attemptActivatedClauseExecution(lowDeckState, gate, 0, { actorId: 'p1', ast });
      expect(blockedLowDeck.outcome).toBe('UNAVAILABLE');
      expect(blockedLowDeck.state.players.p1.deck).toHaveLength(1);

      // Positive: mills 2 as Cost, recovers valkyrie to Hand, and enforces ONCE_PER_TURN lock
      const readyState = makeState({ hell: [valkyrie] }, {}, { landMagicZone: gate });
      const exec = await attemptActivatedClauseExecution(readyState, gate, 0, { actorId: 'p1', ast });
      expect(exec.outcome).toBe('EXECUTED');
      if (exec.outcome === 'EXECUTED') {
        expect(exec.state.players.p1.deck).toHaveLength(10);
        expect(exec.state.players.p1.hand.map(c => c.instanceId)).toEqual(['p1-valkyrie']);
        expect(exec.state.players.p1.hell).toHaveLength(2); // the 2 milled cards

        // Second activation same turn -> blocked by ONCE_PER_TURN
        const again = await attemptActivatedClauseExecution(
          { ...exec.state, players: { ...exec.state.players, p1: { ...exec.state.players.p1, hell: [...exec.state.players.p1.hell, valkyrie] } } },
          exec.state.landMagicZone!,
          0,
          { actorId: 'p1', ast }
        );
        expect(again.outcome).toBe('UNAVAILABLE');
      }
    });

    it('[BT07-038] วาฬทมิฬ ก้า — Juti dual condition (Avatar "ตั๊กแตน" + face-up LIFE >= 2) recovers "ตั๊กแตน" from Hell', async () => {
      const id = trackCertified('BT07-038');
      const { card, cache } = prepareCertifiedCard(id, text => [
        cl({
          sourceText: text,
          timing: { mode: 'AUTOMATIC', event: 'AVATAR_SUMMONED', eventSubject: 'SOURCE' },
          conditions: [
            { kind: 'avatar_name', controller: 'self', name: { kind: 'quoted-word', value: 'ตั๊กแตน', matching: 'DELIMITED_WORD_SEQUENCE' } },
            { kind: 'face_up_life', controller: 'self', comparison: 'at_least', value: 2 }
          ],
          effects: [
            {
              kind: 'recover_from_hell',
              name: { kind: 'quoted-word', value: 'ตั๊กแตน', matching: 'DELIMITED_WORD_SEQUENCE' },
              count: 1,
              destination: 'hand'
            }
          ]
        })
      ]);

      const whale = makeInstance(card, 'p1-whale', 'p1');
      const allyLocust = makeInstance({ ...realCard('BT01-007'), name: 'ตั๊กแตนหยิน', mainEffect: '' }, 'p1-ally-locust', 'p1');
      const hellLocust = makeInstance({ ...realCard('BT01-007'), name: 'ตั๊กแตนหยาง', mainEffect: '' }, 'p1-hell-locust', 'p1');

      // Negative: only 1 face-up LIFE -> UNAVAILABLE
      const failState = makeState({ avatarZone: [whale, allyLocust], hell: [hellLocust], lifeDeck: makeLifeCards('p1', 1) });
      const failRes = await attemptInteractivePlacementResolution(failState, whale, {
        actorId: 'p1',
        triggerEvent: 'AVATAR_SUMMONED',
        includeJuti: true,
        cache
      });
      expect(failRes.outcome).toBe('UNAVAILABLE');
      expect(failRes.state.players.p1.hand).toHaveLength(0);

      // Positive: controls "ตั๊กแตน" AND 2 face-up LIFE -> recovers hellLocust to Hand
      const passState = makeState({ avatarZone: [whale, allyLocust], hell: [hellLocust], lifeDeck: makeLifeCards('p1', 2) });
      const passRes = await attemptInteractivePlacementResolution(passState, whale, {
        actorId: 'p1',
        triggerEvent: 'AVATAR_SUMMONED',
        includeJuti: true,
        cache
      });
      expect(passRes.outcome).toBe('EXECUTED');
      if (passRes.outcome === 'EXECUTED') {
        expect(passRes.state.players.p1.hand.map(c => c.instanceId)).toEqual(['p1-hell-locust']);
        expect(passRes.state.players.p1.hell).toHaveLength(0);
      }
    });

    it('[BT05-005] เทพารักษ์งมขวาน — ONCE_PER_TURN ACTIVATED recovers Modification Magic "ขวาน" from Hell', async () => {
      const id = trackCertified('BT05-005');
      const { card, ast } = prepareCertifiedCard(id, text => [
        cl({
          sourceText: text,
          timing: { mode: 'ACTIVATED', frequency: 'ONCE_PER_TURN' },
          effects: [
            {
              kind: 'recover_from_hell',
              cardType: 'Magic',
              magicSubtype: 'Modification',
              name: { kind: 'quoted-word', value: 'ขวาน', matching: 'DELIMITED_WORD_SEQUENCE' },
              count: 1,
              destination: 'hand'
            }
          ]
        })
      ]);

      const spirit = makeInstance(card, 'p1-axe-spirit', 'p1');
      const normalAxe: Card = { ...realCard('BT01-036'), type: 'Magic', subtype: 'Normal', name: 'ขวาน ปลอม', mainEffect: '' };
      const modAxe: Card = { ...realCard('BT01-036'), type: 'Magic', subtype: 'Modification', name: 'ขวาน ทอง', mainEffect: '' };
      const state = makeState({
        avatarZone: [spirit],
        hell: [
          makeInstance(normalAxe, 'p1-normal-axe', 'p1'),
          makeInstance(modAxe, 'p1-mod-axe', 'p1')
        ]
      });

      const exec = await attemptActivatedClauseExecution(state, spirit, 0, { actorId: 'p1', ast });
      expect(exec.outcome).toBe('EXECUTED');
      if (exec.outcome === 'EXECUTED') {
        // Only the Modification Magic "ขวาน" is recovered; Normal Magic stays in Hell
        expect(exec.state.players.p1.hand.map(c => c.instanceId)).toEqual(['p1-mod-axe']);
        expect(exec.state.players.p1.hell.map(c => c.instanceId)).toEqual(['p1-normal-axe']);
      }
    });

    it('[BT04-026] ลูกเขยบิ๊ก — Juti recovers Magic "แผนการ" from Deck or Hell to Hand', async () => {
      const id = trackCertified('BT04-026');
      const { card, cache } = prepareCertifiedCard(id, text => [
        cl({
          sourceText: text,
          timing: { mode: 'AUTOMATIC', event: 'AVATAR_SUMMONED', eventSubject: 'SOURCE' },
          effects: [
            {
              kind: 'search_deck_or_hell_to_hand',
              cardType: 'Magic',
              name: { kind: 'quoted-word', value: 'แผนการ', matching: 'DELIMITED_WORD_SEQUENCE' },
              count: 1
            }
          ]
        })
      ]);

      const sonInLaw = makeInstance(card, 'p1-big', 'p1');
      const planMagic = makeInstance({ ...realCard('BT01-036'), type: 'Magic', subtype: 'Normal', name: 'แผนการลับ', mainEffect: '' }, 'p1-plan-hell', 'p1');

      // Recover from Hell when absent from Deck
      const hellState = makeState({ avatarZone: [sonInLaw], hell: [planMagic] });
      const resHell = await attemptInteractivePlacementResolution(hellState, sonInLaw, {
        actorId: 'p1',
        triggerEvent: 'AVATAR_SUMMONED',
        includeJuti: true,
        cache
      });
      expect(resHell.outcome).toBe('EXECUTED');
      if (resHell.outcome === 'EXECUTED') {
        expect(resHell.state.players.p1.hand.map(c => c.instanceId)).toEqual(['p1-plan-hell']);
        expect(resHell.state.players.p1.hell).toHaveLength(0);
      }

      // Negative: neither Deck nor Hell holds Magic "แผนการ" -> UNAVAILABLE
      const emptyRes = await attemptInteractivePlacementResolution(makeState({ avatarZone: [sonInLaw] }), sonInLaw, {
        actorId: 'p1',
        triggerEvent: 'AVATAR_SUMMONED',
        includeJuti: true,
        cache
      });
      expect(emptyRes.outcome).toBe('UNAVAILABLE');
    });

    it('[BT11-015] ฮินะ หน่วยรบ XVI — Juti recovers Magic {symbol ทหาร} from Hell + Continuous Aura gives "หน่วยรบ XVI" POWER +1', async () => {
      const id = trackCertified('BT11-015');
      const { card, cache } = prepareCertifiedCard(id, () => [
        cl({
          sourceText: 'จุติ : นำการ์ด Magic {symbol ทหาร} จากในนรกเรา 1 ใบ กลับขึ้นมือ',
          timing: { mode: 'AUTOMATIC', event: 'AVATAR_SUMMONED', eventSubject: 'SOURCE' },
          effects: [
            {
              kind: 'recover_from_hell',
              cardType: 'Magic',
              symbol: 'ทหาร',
              count: 1,
              destination: 'hand'
            }
          ]
        }),
        cl({
          sourceText: 'ต่อเนื่อง Avatar "หน่วยรบ XVI" บน Avatar Zone ฝ่ายเรา POWER+1',
          timing: { mode: 'CONTINUOUS' },
          continuousEffects: [
            {
              layer: 2,
              powerMod: 1,
              targetCardType: 'Avatar',
              targetController: 'SOURCE_CONTROLLER',
              targetNameIncludes: 'หน่วยรบ XVI'
            }
          ]
        })
      ]);

      const hina = makeInstance(card, 'p1-hina', 'p1');
      const allyUnit = makeInstance({ ...realCard('BT01-007'), name: 'นักรบ หน่วยรบ XVI', power: 4, mainEffect: '' }, 'p1-unit16', 'p1');
      const milMagic = makeInstance({ ...realCard('BT01-036'), type: 'Magic', symbol: 'ทหาร', name: 'คำสั่งทหาร', mainEffect: '' }, 'p1-mil-magic', 'p1');
      const state = makeState({ avatarZone: [hina, allyUnit], hell: [milMagic] });

      const placed = await attemptInteractivePlacementResolution(state, hina, {
        actorId: 'p1',
        triggerEvent: 'AVATAR_SUMMONED',
        includeJuti: true,
        cache
      });
      expect(placed.outcome).toBe('EXECUTED');
      if (placed.outcome === 'EXECUTED') {
        const recomputed = recomputeContinuousEffects(placed.state);
        expect(recomputed.players.p1.hand.map(c => c.instanceId)).toEqual(['p1-mil-magic']);
        expect(calculateNetPower(recomputed.players.p1.avatarZone[1])).toBe(5); // 4 + 1 aura
      }
    });
  });

  // =========================================================================
  // Group C — Hell Summon (Hell -> Avatar Zone) (5 real cards)
  // =========================================================================
  describe('Group C — Hell Summon (Hell -> Avatar Zone) (5 real cards)', () => {
    it('[SD03-001] พญายม — Juti summons Avatar "นายนิรยบาล" from Hell, enforces board-full All-or-Nothing, and supports interactive selection', async () => {
      const id = trackCertified('SD03-001');
      const { card, cache } = prepareCertifiedCard(id, text => [
        cl({
          sourceText: text,
          timing: { mode: 'AUTOMATIC', event: 'AVATAR_SUMMONED', eventSubject: 'SOURCE' },
          effects: [
            {
              kind: 'summon_from_hell',
              cardType: 'Avatar',
              name: { kind: 'quoted-word', value: 'นายนิรยบาล', matching: 'DELIMITED_WORD_SEQUENCE' },
              count: 1,
              rested: false
            }
          ]
        })
      ]);

      const yama = makeInstance(card, 'p1-yama', 'p1');
      const guard1 = makeInstance({ ...realCard('BT01-015'), name: 'นายนิรยบาล 1', mainEffect: '' }, 'p1-guard-1', 'p1');
      const guard2 = makeInstance({ ...realCard('BT01-015'), name: 'นายนิรยบาล 2', mainEffect: '' }, 'p1-guard-2', 'p1');

      // Negative 1: full Avatar Zone (4 Avatars) -> UNAVAILABLE (All-or-Nothing)
      const fullState = makeState({
        avatarZone: [yama, ...makeFillerCards(3, 'p1-fill', 'p1')],
        hell: [guard1]
      });
      const fullRes = await attemptInteractivePlacementResolution(fullState, yama, {
        actorId: 'p1',
        triggerEvent: 'AVATAR_SUMMONED',
        includeJuti: true,
        cache
      });
      expect(fullRes.outcome).toBe('UNAVAILABLE');
      expect(fullRes.state.players.p1.hell.map(c => c.instanceId)).toEqual(['p1-guard-1']);

      // Negative 2: not paidCost (effect summon) -> Juti does NOT fire (state untouched)
      const freeSummon = await attemptInteractivePlacementResolution(makeState({ avatarZone: [yama], hell: [guard1] }), yama, {
        actorId: 'p1',
        triggerEvent: 'AVATAR_SUMMONED',
        includeJuti: false,
        cache
      });
      expect(freeSummon.outcome).toBe('EXECUTED');
      expect(freeSummon.state.players.p1.avatarZone.map(c => c.instanceId)).toEqual(['p1-yama']);
      expect(freeSummon.state.players.p1.hell.map(c => c.instanceId)).toEqual(['p1-guard-1']);

      // Positive (interactive): 2 matching Avatars in Hell -> NEEDS_INPUT -> player picks guard2 -> summoned onto Avatar Zone
      const multiState = makeState({ avatarZone: [yama], hell: [guard1, guard2] });
      const promptRes = await attemptInteractivePlacementResolution(multiState, yama, {
        actorId: 'p1',
        triggerEvent: 'AVATAR_SUMMONED',
        includeJuti: true,
        cache
      });
      expect(promptRes.outcome).toBe('NEEDS_INPUT');
      if (promptRes.outcome === 'NEEDS_INPUT') {
        expect(promptRes.requirements.targetPrompt?.candidateIds).toEqual(['p1-guard-1', 'p1-guard-2']);
      }

      const execRes = await attemptInteractivePlacementResolution(multiState, yama, {
        actorId: 'p1',
        triggerEvent: 'AVATAR_SUMMONED',
        includeJuti: true,
        selectedTargetIds: ['p1-guard-2'],
        cache
      });
      expect(execRes.outcome).toBe('EXECUTED');
      if (execRes.outcome === 'EXECUTED') {
        expect(execRes.state.players.p1.avatarZone.map(c => c.instanceId)).toEqual(['p1-yama', 'p1-guard-2']);
        expect(execRes.state.players.p1.hell.map(c => c.instanceId)).toEqual(['p1-guard-1']);
      }
    });

    it('[BT04-024] นายนิรยบาล หมอ — Juti discards 1 from hand as Cost, mills 3, then summons {Symbol นรก} Cost <= 4 from Hell', async () => {
      const id = trackCertified('BT04-024');
      const { card, cache } = prepareCertifiedCard(id, text => [
        cl({
          sourceText: text,
          timing: { mode: 'AUTOMATIC', event: 'AVATAR_SUMMONED', eventSubject: 'SOURCE' },
          cost: { kind: 'discard_from_hand', count: 1 },
          effects: [
            { kind: 'mill_self', count: 3 },
            {
              kind: 'summon_from_hell',
              cardType: 'Avatar',
              symbol: 'นรก',
              costAtMost: 4,
              count: 1,
              rested: false
            }
          ]
        })
      ]);

      const doctor = makeInstance(card, 'p1-doctor', 'p1');
      const handCost = makeFillerCards(1, 'p1-hand', 'p1')[0];
      const hellImp = makeInstance({ ...realCard('BT01-015'), name: 'ปีศาจ Cost 3', symbol: 'นรก', cost: 3, mainEffect: '' }, 'p1-imp', 'p1');
      const hellTooBig = makeInstance({ ...realCard('BT01-015'), name: 'ปีศาจ Cost 6', symbol: 'นรก', cost: 6, mainEffect: '' }, 'p1-big-imp', 'p1');

      // Negative (All-or-Nothing): only Cost 6 Avatar in Hell -> UNAVAILABLE, hand card NOT discarded & Deck NOT milled
      const failState = makeState({ avatarZone: [doctor], hand: [handCost], hell: [hellTooBig] });
      const failRes = await attemptInteractivePlacementResolution(failState, doctor, {
        actorId: 'p1',
        triggerEvent: 'AVATAR_SUMMONED',
        includeJuti: true,
        costInstanceIds: [handCost.instanceId],
        cache
      });
      expect(failRes.outcome).toBe('UNAVAILABLE');
      expect(failRes.state.players.p1.hand).toHaveLength(1);
      expect(failRes.state.players.p1.deck).toHaveLength(12);

      // Positive: pays hand discard, mills 3, summons hellImp onto Avatar Zone
      const passState = makeState({ avatarZone: [doctor], hand: [handCost], hell: [hellImp, hellTooBig] });
      const passRes = await attemptInteractivePlacementResolution(passState, doctor, {
        actorId: 'p1',
        triggerEvent: 'AVATAR_SUMMONED',
        includeJuti: true,
        costInstanceIds: [handCost.instanceId],
        cache
      });
      expect(passRes.outcome).toBe('EXECUTED');
      if (passRes.outcome === 'EXECUTED') {
        expect(passRes.state.players.p1.hand).toHaveLength(0);
        expect(passRes.state.players.p1.deck).toHaveLength(9);
        expect(passRes.state.players.p1.avatarZone.map(c => c.instanceId)).toEqual(['p1-doctor', 'p1-imp']);
      }
    });

    it('[BT04-034] อนงค์ พนักงานอาบน้ำสัตว์ — Last Words summons "หมา" or "แมว" {Symbol สัตว์} Cost <= 3 from Hell', () => {
      const id = trackCertified('BT04-034');
      const { card, cache } = prepareCertifiedCard(id, text => [
        cl({
          sourceText: text,
          timing: { mode: 'AUTOMATIC', event: 'AVATAR_DESTROYED', eventSubject: 'SOURCE' },
          effects: [
            {
              kind: 'summon_from_hell',
              cardType: 'Avatar',
              name: { kind: 'quoted-word', value: 'หมา', matching: 'DELIMITED_WORD_SEQUENCE' },
              alternateNames: [{ kind: 'quoted-word', value: 'แมว', matching: 'DELIMITED_WORD_SEQUENCE' }],
              symbol: 'สัตว์',
              costAtMost: 3,
              count: 1,
              rested: false
            }
          ]
        })
      ]);

      const groomer = makeInstance(card, 'p1-anong', 'p1');
      const cat = makeInstance({ ...realCard('BT01-007'), name: 'แมว ส้ม', symbol: 'สัตว์', cost: 2, mainEffect: '' }, 'p1-cat', 'p1');
      const bigDog = makeInstance({ ...realCard('BT01-007'), name: 'หมา ใหญ่', symbol: 'สัตว์', cost: 5, mainEffect: '' }, 'p1-big-dog', 'p1');

      const state = makeState({ hell: [groomer, cat, bigDog] });
      const after = resolveTriggeredEvent(
        state,
        makeEvent({ type: 'AVATAR_DESTROYED', instanceId: 'p1-anong', ownerId: 'p1', controllerId: 'p1', cardName: card.name }),
        undefined,
        undefined,
        { aiCache: cache }
      ).state;
      expect(after.players.p1.avatarZone.map(c => c.instanceId)).toEqual(['p1-cat']);
      expect(after.players.p1.hell.map(c => c.instanceId)).toContain('p1-big-dog');
    });

    it('[BT07-053] ชะตาไม่มีวันจบลง — Normal Magic requires Critical (สาหัส) and summons "ตั๊กแตนหยิน" or "ตั๊กแตนหยาง" from Hell', async () => {
      const id = trackCertified('BT07-053');
      const { card, cache } = prepareCertifiedCard(id, text => [
        cl({
          sourceText: text,
          conditions: [{ kind: 'critical', controller: 'self' }],
          effects: [
            {
              kind: 'summon_from_hell',
              cardType: 'Avatar',
              name: { kind: 'quoted-word', value: 'ตั๊กแตนหยิน', matching: 'DELIMITED_WORD_SEQUENCE' },
              alternateNames: [{ kind: 'quoted-word', value: 'ตั๊กแตนหยาง', matching: 'DELIMITED_WORD_SEQUENCE' }],
              count: 1,
              rested: false
            }
          ]
        })
      ]);

      const magic = makeInstance(card, 'p1-fate-magic', 'p1');
      const yangLocust = makeInstance({ ...realCard('BT01-007'), name: 'ตั๊กแตนหยาง', mainEffect: '' }, 'p1-yang', 'p1');

      // Negative: NOT Critical -> UNAVAILABLE
      const notCrit = await attemptInteractivePlacementResolution(
        makeState({ magicZone: [magic], hell: [yangLocust], isCritical: false }),
        magic,
        { actorId: 'p1', cache }
      );
      expect(notCrit.outcome).toBe('UNAVAILABLE');
      expect(notCrit.state.players.p1.avatarZone).toHaveLength(0);

      // Positive: Critical (สาหัส) -> summons yangLocust from Hell onto Avatar Zone
      const crit = await attemptInteractivePlacementResolution(
        makeState({ magicZone: [magic], hell: [yangLocust], isCritical: true }),
        magic,
        { actorId: 'p1', cache }
      );
      expect(crit.outcome).toBe('EXECUTED');
      if (crit.outcome === 'EXECUTED') {
        expect(crit.state.players.p1.avatarZone.map(c => c.instanceId)).toEqual(['p1-yang']);
        expect(crit.state.players.p1.hell).toHaveLength(0);
      }
    });

    it('[SD09-009] ดารา นางชั่ว — ONCE_PER_TURN ACTIVATED sacrifices 2 {Symbol สัตว์} Avatars to summon "พาลี" from Hell (even from full board)', async () => {
      const id = trackCertified('SD09-009');
      const { card, ast } = prepareCertifiedCard(id, text => [
        cl({
          sourceText: text,
          timing: { mode: 'ACTIVATED', frequency: 'ONCE_PER_TURN' },
          cost: {
            kind: 'sacrifice_avatar',
            count: 2,
            selector: { controller: 'self', cardTypes: ['Avatar'], zones: ['Avatar Zone'], symbol: 'สัตว์' }
          },
          effects: [
            {
              kind: 'summon_from_hell',
              cardType: 'Avatar',
              name: { kind: 'quoted-word', value: 'พาลี', matching: 'DELIMITED_WORD_SEQUENCE' },
              count: 1,
              rested: false
            }
          ]
        })
      ]);

      const dara = makeInstance(card, 'p1-dara', 'p1');
      const pet1 = makeInstance({ ...realCard('BT01-007'), name: 'สัตว์ 1', symbol: 'สัตว์', mainEffect: '' }, 'p1-pet-1', 'p1');
      const pet2 = makeInstance({ ...realCard('BT01-007'), name: 'สัตว์ 2', symbol: 'สัตว์', mainEffect: '' }, 'p1-pet-2', 'p1');
      const extra = makeInstance({ ...realCard('BT01-007'), name: 'คน 1', symbol: 'คน', mainEffect: '' }, 'p1-extra', 'p1');
      const pali = makeInstance({ ...realCard('BT01-007'), name: 'พาลี', symbol: 'สัตว์', mainEffect: '' }, 'p1-pali', 'p1');

      // Negative (All-or-Nothing): no "พาลี" in Hell -> UNAVAILABLE, sacrificed Avatars remain on field
      const noPali = await attemptActivatedClauseExecution(
        makeState({ avatarZone: [dara, pet1, pet2, extra], hell: [] }),
        dara,
        0,
        { actorId: 'p1', ast, costInstanceIds: ['p1-pet-1', 'p1-pet-2'] }
      );
      expect(noPali.outcome).toBe('UNAVAILABLE');
      expect(noPali.state.players.p1.avatarZone).toHaveLength(4);

      // Positive: full 4-Avatar board sacrifices 2 {Symbol สัตว์} (freeing 2 slots) and summons "พาลี" from Hell
      const exec = await attemptActivatedClauseExecution(
        makeState({ avatarZone: [dara, pet1, pet2, extra], hell: [pali] }),
        dara,
        0,
        { actorId: 'p1', ast, costInstanceIds: ['p1-pet-1', 'p1-pet-2'] }
      );
      expect(exec.outcome).toBe('EXECUTED');
      if (exec.outcome === 'EXECUTED') {
        expect(exec.state.players.p1.avatarZone.map(c => c.instanceId)).toEqual(['p1-dara', 'p1-extra', 'p1-pali']);
        expect(exec.state.players.p1.hell.map(c => c.instanceId)).toEqual(['p1-pet-1', 'p1-pet-2']);
      }
    });
  });

  // =========================================================================
  // Group D — Hell Banish / Exile (Hell -> Dark Dimension) (3 real cards + adapter E2E)
  // =========================================================================
  describe('Group D — Hell Banish / Exile (3 real cards + banish_from_hell / opponent Hell deck_shuffle)', () => {
    it('[BT09-003] นางฟ้าลูกซอง — ACTIVATED from Hell banishes itself to Dark Dimension as Cost and buffs own Avatar POWER +2 EOT', async () => {
      const id = trackCertified('BT09-003');
      const { card, ast } = prepareCertifiedCard(id, text => [
        cl({
          sourceText: text,
          timing: { mode: 'ACTIVATED' },
          cost: { kind: 'banish', count: 1 },
          selector: { controller: 'self', cardTypes: ['Avatar'], zones: ['Avatar Zone'] },
          effects: [{ kind: 'modify_power', amount: 2, target: 'selected_avatar', duration: 'END_OF_TURN' }]
        })
      ]);

      const shotgunAngel = makeInstance(card, 'p1-angel', 'p1');
      const ally = makeInstance({ ...realCard('BT01-007'), power: 4, mainEffect: '' }, 'p1-ally', 'p1');

      // Negative 1: if NOT in Hell (on field instead) -> UNAVAILABLE
      const onFieldState = makeState({ avatarZone: [shotgunAngel, ally] });
      const wrongZone = await attemptActivatedClauseExecution(onFieldState, shotgunAngel, 0, {
        actorId: 'p1',
        ast,
        selectedTargetIds: ['p1-ally']
      });
      expect(wrongZone.outcome).toBe('UNAVAILABLE');
      expect(wrongZone.state.players.p1.darkDimension).toHaveLength(0);

      // Negative 2 (All-or-Nothing): in Hell but NO Avatar on own Avatar Zone -> UNAVAILABLE, self NOT banished
      const noTarget = await attemptActivatedClauseExecution(makeState({ hell: [shotgunAngel] }), shotgunAngel, 0, {
        actorId: 'p1',
        ast
      });
      expect(noTarget.outcome).toBe('UNAVAILABLE');
      expect(noTarget.state.players.p1.hell.map(c => c.instanceId)).toEqual(['p1-angel']);
      expect(noTarget.state.players.p1.darkDimension).toHaveLength(0);

      // Positive: in Hell -> self moves Hell -> Dark Dimension, ally gains +2 POWER EOT
      const readyState = makeState({ avatarZone: [ally], hell: [shotgunAngel] });
      const exec = await attemptActivatedClauseExecution(readyState, shotgunAngel, 0, {
        actorId: 'p1',
        ast,
        selectedTargetIds: ['p1-ally']
      });
      expect(exec.outcome).toBe('EXECUTED');
      if (exec.outcome === 'EXECUTED') {
        expect(exec.state.players.p1.hell).toHaveLength(0);
        expect(exec.state.players.p1.darkDimension.map(c => c.instanceId)).toEqual(['p1-angel']);
        expect(calculateNetPower(exec.state.players.p1.avatarZone[0])).toBe(6); // 4 + 2
      }
    });

    it('[BT12-021] รัททาทุยต่างโลก — ACTIVATED from Hell banishes itself to Dark Dimension and buffs own {Symbol รัททาทุย} Avatar POWER +1 EOT', async () => {
      const id = trackCertified('BT12-021');
      const { card, ast } = prepareCertifiedCard(id, text => [
        cl({
          sourceText: text,
          timing: { mode: 'ACTIVATED' },
          cost: { kind: 'banish', count: 1 },
          selector: { controller: 'self', cardTypes: ['Avatar'], zones: ['Avatar Zone'], symbol: 'รัททาทุย' },
          effects: [{ kind: 'modify_power', amount: 1, target: 'selected_avatar', duration: 'END_OF_TURN' }]
        })
      ]);

      const isekaiRat = makeInstance(card, 'p1-rat-hell', 'p1');
      const ratAlly = makeInstance({ ...realCard('BT01-007'), symbol: 'รัททาทุย', power: 3, mainEffect: '' }, 'p1-rat-ally', 'p1');
      const humanAlly = makeInstance({ ...realCard('BT01-007'), symbol: 'คน', power: 3, mainEffect: '' }, 'p1-human-ally', 'p1');

      // Negative (All-or-Nothing): only non-รัททาทุย Avatar on field -> UNAVAILABLE, self stays in Hell
      const wrongSymbol = await attemptActivatedClauseExecution(makeState({ avatarZone: [humanAlly], hell: [isekaiRat] }), isekaiRat, 0, {
        actorId: 'p1',
        ast,
        selectedTargetIds: ['p1-human-ally']
      });
      expect(wrongSymbol.outcome).toBe('UNAVAILABLE');
      expect(wrongSymbol.state.players.p1.hell.map(c => c.instanceId)).toEqual(['p1-rat-hell']);
      expect(wrongSymbol.state.players.p1.darkDimension).toHaveLength(0);

      // Positive: targets ratAlly -> self moves Hell -> Dark Dimension, ratAlly POWER 3 -> 4
      const exec = await attemptActivatedClauseExecution(makeState({ avatarZone: [ratAlly, humanAlly], hell: [isekaiRat] }), isekaiRat, 0, {
        actorId: 'p1',
        ast,
        selectedTargetIds: ['p1-rat-ally']
      });
      expect(exec.outcome).toBe('EXECUTED');
      if (exec.outcome === 'EXECUTED') {
        expect(exec.state.players.p1.hell).toHaveLength(0);
        expect(exec.state.players.p1.darkDimension.map(c => c.instanceId)).toEqual(['p1-rat-hell']);
        expect(calculateNetPower(exec.state.players.p1.avatarZone[0])).toBe(4);
        expect(calculateNetPower(exec.state.players.p1.avatarZone[1])).toBe(3);
      }
    });

    it('[PRMO-122] นางฟ้าลูกซอง (Promo) — ACTIVATED from Hell banishes itself to Dark Dimension and buffs own Avatar POWER +2 EOT', async () => {
      const id = trackCertified('PRMO-122');
      const { card, ast } = prepareCertifiedCard(id, text => [
        cl({
          sourceText: text,
          timing: { mode: 'ACTIVATED' },
          cost: { kind: 'banish', count: 1 },
          selector: { controller: 'self', cardTypes: ['Avatar'], zones: ['Avatar Zone'] },
          effects: [{ kind: 'modify_power', amount: 2, target: 'selected_avatar', duration: 'END_OF_TURN' }]
        })
      ]);

      const promoAngel = makeInstance(card, 'p1-promo-angel', 'p1');
      const ally = makeInstance({ ...realCard('BT01-007'), power: 5, mainEffect: '' }, 'p1-ally-promo', 'p1');
      const exec = await attemptActivatedClauseExecution(makeState({ avatarZone: [ally], hell: [promoAngel] }), promoAngel, 0, {
        actorId: 'p1',
        ast,
        selectedTargetIds: ['p1-ally-promo']
      });
      expect(exec.outcome).toBe('EXECUTED');
      if (exec.outcome === 'EXECUTED') {
        expect(exec.state.players.p1.darkDimension.map(c => c.instanceId)).toEqual(['p1-promo-angel']);
        expect(calculateNetPower(exec.state.players.p1.avatarZone[0])).toBe(7);
      }
    });

    it('supports banish_from_hell (self & opponent Hell, color/symbol filter, NEEDS_INPUT, pendingHellChoice) and opponent Hell deck_shuffle', () => {
      const oppBlue1 = makeInstance({ ...realCard('BT01-007'), color: 'สีฟ้า', symbol: 'เทพ', mainEffect: '' }, 'p2-hell-blue-1', 'p2');
      const oppBlue2 = makeInstance({ ...realCard('BT01-007'), color: 'สีฟ้า', symbol: 'เทพ', mainEffect: '' }, 'p2-hell-blue-2', 'p2');
      const oppRed = makeInstance({ ...realCard('BT01-007'), color: 'สีแดง', symbol: 'คน', mainEffect: '' }, 'p2-hell-red', 'p2');

      const banishOppAst: AiEffectAst = {
        printId: 'SYNTH-BANISH-OPP',
        status: 'COMPILE_CANDIDATE',
        clauses: [
          cl({
            sourceText: 'เนรเทศ การ์ด สีฟ้า {symbol เทพ} จากนรกฝ่ายตรงข้าม 1 ใบ',
            effects: [{ kind: 'banish_from_hell', player: 'opponent', color: 'สีฟ้า', symbol: 'เทพ', count: 1 }]
          })
        ],
        unsupportedReasons: []
      };

      const state = makeState({}, { hell: [oppBlue1, oppBlue2, oppRed] });

      // 1. Interactive requirement check: 2 matching opponent Hell cards -> NEEDS_INPUT with exact filtered candidates
      const req = analyzeAstClauseRequirements(state, banishOppAst, 0, { actorId: 'p1' });
      expect(req.status).toBe('NEEDS_INPUT');
      expect(req.targetPrompt?.candidateIds).toEqual(['p2-hell-blue-1', 'p2-hell-blue-2']);

      // 2. Interactive execution with selectedTargetIds -> banishes chosen card to p2.darkDimension
      const execInteractive = executeAstClause(state, banishOppAst, 0, {
        actorId: 'p1',
        selectedTargetIds: ['p2-hell-blue-2']
      });
      expect(execInteractive.ok).toBe(true);
      expect(execInteractive.state.players.p2.darkDimension.map(c => c.instanceId)).toEqual(['p2-hell-blue-2']);
      expect(execInteractive.state.players.p2.hell.map(c => c.instanceId)).toEqual(['p2-hell-blue-1', 'p2-hell-red']);

      // 3. Direct executeAstOneShot without selectedTargetIds -> opens pendingHellChoice with color & symbol forwarded
      const pending = executeAstOneShot(state, banishOppAst, { actorId: 'p1' });
      expect(pending.ok).toBe(true);
      expect(pending.state.pendingHellChoice?.effectKind).toBe('banish_from_hell');
      expect(pending.state.pendingHellChoice?.color).toBe('สีฟ้า');
      expect(pending.state.pendingHellChoice?.symbol).toBe('เทพ');
      expect(pending.state.pendingHellChoice?.candidateInstanceIds).toEqual(['p2-hell-blue-1', 'p2-hell-blue-2']);
      const afterChoice = resolveHellChoice(
        pending.state,
        'p1',
        ['p2-hell-blue-1'],
        pending.state.pendingHellChoice!.expectedRevision
      );
      expect(afterChoice.ok).toBe(true);
      if (afterChoice.ok) {
        expect(afterChoice.state.players.p2.darkDimension.map(c => c.instanceId)).toEqual(['p2-hell-blue-1']);
      }

      // 4. Negative (All-or-Nothing): opponent Hell has no matching สีฟ้า {symbol เทพ} -> UNAVAILABLE
      const noMatch = executeAstClause(makeState({}, { hell: [oppRed] }), banishOppAst, 0, { actorId: 'p1' });
      expect(noMatch.ok).toBe(false);
      expect(noMatch.code).toBe('NO_LEGAL_TARGET');

      // 5. Opponent Hell recover_from_hell -> deck_shuffle moves card to p2.deck face-down and emits DECK_SHUFFLED
      const deckShuffleAst: AiEffectAst = {
        printId: 'SYNTH-OPP-DECK-SHUFFLE',
        status: 'COMPILE_CANDIDATE',
        clauses: [
          cl({
            sourceText: 'นำการ์ดในนรกฝ่ายตรงข้าม 1 ใบ กลับเข้า Deck แล้วสับ',
            effects: [{ kind: 'recover_from_hell', player: 'opponent', count: 1, destination: 'deck_shuffle' }]
          })
        ],
        unsupportedReasons: []
      };
      const shuffleExec = executeAstClause(makeState({}, { hell: [oppRed] }), deckShuffleAst, 0, { actorId: 'p1' });
      expect(shuffleExec.ok).toBe(true);
      expect(shuffleExec.state.players.p2.hell).toHaveLength(0);
      expect(shuffleExec.state.players.p2.deck).toHaveLength(13);
      const returnedCard = shuffleExec.state.players.p2.deck.find(c => c.instanceId === 'p2-hell-red');
      expect(returnedCard?.isFaceUp).toBe(false);
      expect((shuffleExec.state.gameEvents ?? []).some(e => e.event.type === 'DECK_SHUFFLED' && e.event.playerId === 'p2')).toBe(true);
    });
  });

  // =========================================================================
  // Registry Integrity Assertion (Phase 12.1 + Full Manifest Accounting)
  // =========================================================================
  describe('Registry Integrity (Phase 12.1)', () => {
    it('ensures all 19 Phase 12.1 printIds match 1-to-1 and every registry entry resolves cleanly to AUTO_VERIFIED', () => {
      const phase12Registered = listAutoVerifiedPrintIds()
        .filter(id => VERIFIED_AI_CARD_REGISTRY[id]?.verifiedBy === 'tests/phase12_1HellAndMillCertification.test.ts')
        .sort();
      const tested = [...CERTIFIED_IN_PHASE_12_1].sort();
      expect(phase12Registered.length).toBe(19);
      expect(tested).toEqual(phase12Registered);

      const allRegistered = listAutoVerifiedPrintIds();
      expect(allRegistered.length).toBeGreaterThanOrEqual(39);
      const knownSuites = new Set([
        'tests/phase11_4CardCertification.test.ts',
        'tests/phase12_1HellAndMillCertification.test.ts',
        'phase12_2',
        'phase12_3'
      ]);
      for (const printId of allRegistered) {
        const cert = VERIFIED_AI_CARD_REGISTRY[printId];
        expect(knownSuites.has(cert.verifiedBy)).toBe(true);
        expect(resolveCertifiedExecutionMode(realCard(printId)).mode).toBe('AUTO_VERIFIED');
      }
    });
  });
});
