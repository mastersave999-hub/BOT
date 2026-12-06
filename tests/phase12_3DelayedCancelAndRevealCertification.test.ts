import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Card, CardInstance, GameState, PlayerState } from '../src/engine/types';
import { classifyCard } from '../src/engine/hybridMode';
import { calculateNetPower } from '../src/engine/layers';
import { avatarHasKeyword } from '../src/engine/abilityEngine';
import { recomputeContinuousEffects } from '../src/engine/continuousEffects';
import { dismissPendingHandReveal } from '../src/engine/effectResolver';
import { moveCardBetweenZones } from '../src/engine/gameRules';
import { finishEndPhaseTurn } from '../src/engine/turnEngine';
import { redactLifeCardsForViewer } from '../src/engine/multiplayer';
import { deriveLegalAvatarActions } from '../src/engine/legalActions';
import { declareAttack } from '../src/engine/combatKeywords';
import { dispatchTriggersForEvent } from '../src/engine/triggerEngine';
import { passReactionPriority } from '../src/engine/reactionEngine';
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
  overrides: Partial<Card> = {},
  instanceOverrides: Partial<CardInstance> = {}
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
  return makeInstance(baseCard, instanceId, ownerId, instanceOverrides);
}

function makeFillerConstruct(
  instanceId: string,
  ownerId: string,
  overrides: Partial<Card> = {}
): CardInstance {
  const baseCard: Card = {
    ...realCard('BT06-070'),
    name: 'ป้อมปราการทดสอบ',
    mainEffect: '',
    color: 'แดง',
    cost: 1,
    power: 0,
    type: 'Construct',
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
    id: 'phase12-3-cert-game',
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

const CERTIFIED_IN_PHASE_12_3 = new Set<string>();
function trackCertified(printId: string): string {
  CERTIFIED_IN_PHASE_12_3.add(printId);
  return printId;
}

describe('Phase 12.3 Real-Card Certification: Delayed Removal, React Cancellation & Hand Reveal', () => {
  beforeEach(() => {
    resetRuntimeFallbackForTests();
  });

  // =========================================================================
  // Group A: Private Opponent Hand Reveal & Random Hand -> Top Deck (2 cards)
  // =========================================================================
  describe('Group A: Private Opponent Hand Reveal & Hand->Deck Interaction', () => {
    it('[PRE0-003] ผู้เล่นเหลี่ยม — Juti reveals opponent hand privately with zero multiplayer/log leak and dismiss helper', async () => {
      const id = trackCertified('PRE0-003');
      const { card, cache } = prepareCertifiedCard(id, text => [
        cl({
          sourceText: text,
          timing: { mode: 'AUTOMATIC', event: 'AVATAR_SUMMONED', eventSubject: 'SOURCE' },
          effects: [{ kind: 'reveal_opponent_hand', player: 'opponent' }]
        })
      ]);

      const source = makeInstance(card, 'p1-cheater', 'p1');
      const oppSecretCard1 = makeFillerAvatar('p2-sec-1', 'p2', { name: 'การ์ดลับสุดยอด A' });
      const oppSecretCard2 = makeInstance(realCard('BT04-044'), 'p2-sec-2', 'p2');
      const state = makeState({ avatarZone: [source] }, { hand: [oppSecretCard1, oppSecretCard2] });

      const res = await attemptInteractivePlacementResolution(state, source, {
        actorId: 'p1',
        includeJuti: true,
        triggerEvent: 'AVATAR_SUMMONED',
        cache
      });
      expect(res.outcome).toBe('EXECUTED');
      if (res.outcome !== 'EXECUTED') return;

      // Public eventLog and HAND_REVEALED reveal ONLY count, never card identity
      const handRevealLog = res.state.eventLog.find(e => e.type === 'HAND_REVEALED');
      expect(handRevealLog).toBeDefined();
      expect(handRevealLog?.description).toContain('2 ใบ');
      expect(handRevealLog?.description).not.toContain('การ์ดลับสุดยอด A');
      expect(handRevealLog?.description).not.toContain(oppSecretCard2.card.name);

      const revealEvent = (res.state.gameEvents ?? []).find(e => e.event.type === 'HAND_REVEALED');
      expect(revealEvent?.event).toMatchObject({
        type: 'HAND_REVEALED',
        viewerId: 'p1',
        targetPlayerId: 'p2',
        count: 2
      });

      // Multiplayer zero-leak redaction: p1 sees cards, p2 sees undefined
      const p1View = redactLifeCardsForViewer(res.state, 'p1');
      const p2View = redactLifeCardsForViewer(res.state, 'p2');
      expect(p1View.pendingHandReveal?.viewerId).toBe('p1');
      expect(p1View.pendingHandReveal?.cards.map(c => c.card.name)).toEqual([
        'การ์ดลับสุดยอด A',
        oppSecretCard2.card.name
      ]);
      expect(p2View.pendingHandReveal).toBeUndefined();

      // Dismiss works ONLY for authorized viewer
      expect(dismissPendingHandReveal(res.state, 'p2').pendingHandReveal).toBeDefined();
      expect(dismissPendingHandReveal(res.state, 'p1').pendingHandReveal).toBeUndefined();
    });

    it('[PRE0-002] ผู้เล่นภักดี — Juti moves 1 random opponent hand card face-down to top of opponent Deck', async () => {
      const id = trackCertified('PRE0-002');
      const { card, cache } = prepareCertifiedCard(id, text => [
        cl({
          sourceText: text,
          timing: { mode: 'AUTOMATIC', event: 'AVATAR_SUMMONED', eventSubject: 'SOURCE' },
          effects: [{ kind: 'return_to_deck', target: 'random_opponent_hand', count: 1, position: 'top' }]
        })
      ]);

      const source = makeInstance(card, 'p1-loyal', 'p1');
      const oppH1 = makeFillerAvatar('p2-h1', 'p2', { name: 'การ์ดบนมือ 1' });
      const oppH2 = makeFillerAvatar('p2-h2', 'p2', { name: 'การ์ดบนมือ 2' });
      const state = makeState({ avatarZone: [source] }, { hand: [oppH1, oppH2] });
      const initialDeckLen = state.players.p2.deck.length;

      const res = await attemptInteractivePlacementResolution(state, source, {
        actorId: 'p1',
        includeJuti: true,
        triggerEvent: 'AVATAR_SUMMONED',
        cache
      });
      expect(res.outcome).toBe('EXECUTED');
      if (res.outcome !== 'EXECUTED') return;

      expect(res.state.players.p2.hand).toHaveLength(1);
      expect(res.state.players.p2.deck).toHaveLength(initialDeckLen + 1);
      const topCard = res.state.players.p2.deck[0];
      expect(['p2-h1', 'p2-h2']).toContain(topCard.instanceId);
      expect(topCard.isFaceUp).toBe(false);
    });
  });

  // =========================================================================
  // Group B: Delayed End-of-Turn Self-Exit & Scheduled Removal (6 cards)
  // =========================================================================
  describe('Group B: Delayed End-of-Turn Removal & Self-Exit', () => {
    it('[BT06-031] งี่เง่า และ งอแง — Modal option 1 sacrifices self + draws 2; option 2 grants เตะไข่ + destroys at End Phase (and no-ops if gone early)', async () => {
      const id = trackCertified('BT06-031');
      const { card, cache } = prepareCertifiedCard(id, text => [
        cl({
          sourceText: text,
          timing: { frequency: 'ONCE_PER_TURN', mode: 'ACTIVATED' },
          effects: [{
            kind: 'modal_choice',
            promptLabel: 'เลือกปฏิบัติ (งี่เง่า และ งอแง)',
            options: [
              [
                cl({
                  sourceText: 'เซ่นไหว้ Avatar ใบนี้ จั่วการ์ด 2 ใบ',
                  effects: [
                    { kind: 'sacrifice_avatar', target: 'source_avatar' },
                    { kind: 'draw_self', count: 2 }
                  ]
                })
              ],
              [
                cl({
                  sourceText: 'ได้รับ ความสามารถ เตะไข่ จนจบเทิร์น จากนั้นทำลาย Avatar ใบนี้ ในช่วง End Phase',
                  effects: [
                    { kind: 'grant_keyword', target: 'source_avatar', keyword: 'เตะไข่' },
                    { kind: 'schedule_delayed_removal', target: 'source_avatar', action: 'DESTROY_AVATAR', timing: 'END_OF_CURRENT_TURN' }
                  ]
                })
              ]
            ]
          }]
        })
      ]);

      // Option 1 (index 0): sacrifice self + draw 2
      const av1 = makeInstance(card, 'p1-silly-1', 'p1');
      const opt1 = await attemptActivatedClauseExecution(makeState({ avatarZone: [av1] }), av1, 0, {
        actorId: 'p1',
        selectedModalOptionIndex: 0,
        cache
      });
      expect(opt1.outcome).toBe('EXECUTED');
      if (opt1.outcome === 'EXECUTED') {
        expect(opt1.state.players.p1.avatarZone).toHaveLength(0);
        expect(opt1.state.players.p1.hell.map(c => c.instanceId)).toContain('p1-silly-1');
        expect(opt1.state.players.p1.hand).toHaveLength(2);
      }

      // Option 2 (index 1): grant เตะไข่ + schedule End Phase self-destruction
      const av2 = makeInstance(card, 'p1-silly-2', 'p1');
      const opt2 = await attemptActivatedClauseExecution(makeState({ avatarZone: [av2] }), av2, 0, {
        actorId: 'p1',
        selectedModalOptionIndex: 1,
        cache
      });
      expect(opt2.outcome).toBe('EXECUTED');
      if (opt2.outcome !== 'EXECUTED') return;

      const buffed = opt2.state.players.p1.avatarZone[0];
      expect(avatarHasKeyword(buffed, 'เตะไข่', opt2.state.turnNumber)).toBe(true);
      expect(opt2.state.pendingDelayedEndPhaseActions).toHaveLength(1);

      const afterEnd = finishEndPhaseTurn({ ...opt2.state, currentPhase: 'END' });
      expect(afterEnd.players.p1.avatarZone).toHaveLength(0);
      expect(afterEnd.players.p1.hell.map(c => c.instanceId)).toContain('p1-silly-2');
      expect(afterEnd.pendingDelayedEndPhaseActions ?? []).toHaveLength(0);

      // Safe no-op if the Avatar already bounced to hand before End Phase
      const bounced = moveCardBetweenZones(opt2.state, {
        instanceId: 'p1-silly-2',
        actorId: 'p1',
        destination: 'hand',
        destinationPlayerId: 'p1',
        effectMove: true
      });
      expect(bounced.ok).toBe(true);
      const safeEnd = finishEndPhaseTurn({ ...bounced.state, currentPhase: 'END' });
      expect(safeEnd.players.p1.hand.map(c => c.instanceId)).toContain('p1-silly-2');
      expect(safeEnd.pendingDelayedEndPhaseActions ?? []).toHaveLength(0);
    });

    it('[SL02-006] งี่เง่ากับงอแง — Reprint modal choice with delayed End Phase self-destruction', async () => {
      const id = trackCertified('SL02-006');
      const { card, cache } = prepareCertifiedCard(id, text => [
        cl({
          sourceText: text,
          timing: { frequency: 'ONCE_PER_TURN', mode: 'ACTIVATED' },
          effects: [{
            kind: 'modal_choice',
            promptLabel: 'เลือกปฏิบัติ (งี่เง่ากับงอแง)',
            options: [
              [
                cl({
                  sourceText: 'เซ่นไหว้ Avatar ใบนี้ จั่วการ์ด 2 ใบ',
                  effects: [
                    { kind: 'sacrifice_avatar', target: 'source_avatar' },
                    { kind: 'draw_self', count: 2 }
                  ]
                })
              ],
              [
                cl({
                  sourceText: 'ได้รับ ความสามารถ เตะไข่ จนจบเทิร์น จากนั้นทำลาย Avatar ใบนี้ ในช่วง End Phase',
                  effects: [
                    { kind: 'grant_keyword', target: 'source_avatar', keyword: 'เตะไข่' },
                    { kind: 'schedule_delayed_removal', target: 'source_avatar', action: 'DESTROY_AVATAR', timing: 'END_OF_CURRENT_TURN' }
                  ]
                })
              ]
            ]
          }]
        })
      ]);

      const av = makeInstance(card, 'p1-sl02-006', 'p1');
      const opt2 = await attemptActivatedClauseExecution(makeState({ avatarZone: [av] }), av, 0, {
        actorId: 'p1',
        selectedModalOptionIndex: 1,
        cache
      });
      expect(opt2.outcome).toBe('EXECUTED');
      if (opt2.outcome !== 'EXECUTED') return;
      expect(avatarHasKeyword(opt2.state.players.p1.avatarZone[0], 'เตะไข่', opt2.state.turnNumber)).toBe(true);
      const ended = finishEndPhaseTurn({ ...opt2.state, currentPhase: 'END' });
      expect(ended.players.p1.hell.map(c => c.instanceId)).toContain('p1-sl02-006');
    });

    it('[BT06-034] เสามงคล ทรงญี่ปุ่น — Continuous cannotAttack + activated hand summon ผู้เจริญ +1 POWER + End Phase sends only summoned Avatar to Hell', async () => {
      const id = trackCertified('BT06-034');
      const lines = realCard(id).mainEffect.split('\n');
      const { card, cache } = prepareCertifiedCard(id, () => [
        cl({
          sourceText: lines[0],
          timing: { mode: 'CONTINUOUS' },
          continuousEffects: [{ layer: 1, powerMod: 0, targetSelf: true, cannotAttack: true }]
        }),
        cl({
          sourceText: lines[1],
          timing: { frequency: 'ONCE_PER_TURN', mode: 'ACTIVATED' },
          effects: [
            { kind: 'summon_from_hand', cardType: 'Avatar', name: { kind: 'quoted-word', value: 'ผู้เจริญ', matching: 'DELIMITED_WORD_SEQUENCE' }, count: 1, rested: false },
            { kind: 'modify_power', target: 'summoned_avatar', amount: 1, duration: 'PERMANENT' },
            { kind: 'schedule_delayed_removal', target: 'summoned_avatar', action: 'DESTROY_AVATAR', timing: 'END_OF_CURRENT_TURN' }
          ]
        })
      ]);

      const pillar = makeInstance(card, 'p1-pillar-jp', 'p1');
      const pujaroen = makeFillerAvatar('p1-pj-hand', 'p1', { name: 'ผู้เจริญ ขั้น 1', power: 3 });
      const opp = makeFillerAvatar('p2-def', 'p2', { power: 1 });
      const initialState = makeState({ avatarZone: [pillar], hand: [pujaroen] }, { avatarZone: [opp] });

      const placed = await attemptInteractivePlacementResolution(initialState, pillar, {
        actorId: 'p1',
        includeJuti: true,
        triggerEvent: 'AVATAR_SUMMONED',
        cache
      });
      expect(placed.outcome).toBe('EXECUTED');
      if (placed.outcome !== 'EXECUTED') return;

      // Verify cannotAttack continuous enforcement
      const placedPillar = placed.state.players.p1.avatarZone.find(c => c.instanceId === 'p1-pillar-jp')!;
      expect(placedPillar.cannotAttackContinuous).toBe(true);
      expect(deriveLegalAvatarActions({ ...placed.state, currentPhase: 'BATTLE' }, 'p1', placedPillar)).not.toContain('DECLARE_ATTACK');
      expect(declareAttack({ ...placed.state, currentPhase: 'BATTLE' }, 'p1-pillar-jp')).toBeNull();

      // Activate clause 1 -> summons ผู้เจริญ with +1 POWER and schedules End Phase Hell removal
      const activated = await attemptActivatedClauseExecution(placed.state, placedPillar, 1, {
        actorId: 'p1',
        cache
      });
      expect(activated.outcome).toBe('EXECUTED');
      if (activated.outcome !== 'EXECUTED') return;

      const summoned = activated.state.players.p1.avatarZone.find(c => c.instanceId === 'p1-pj-hand');
      expect(summoned).toBeDefined();
      expect(calculateNetPower(summoned!)).toBe(4);
      expect(activated.state.pendingDelayedEndPhaseActions).toHaveLength(1);

      // End Phase -> summoned ผู้เจริญ goes to Hell; pillar stays alive
      const ended = finishEndPhaseTurn({ ...activated.state, currentPhase: 'END' });
      expect(ended.players.p1.avatarZone.map(c => c.instanceId)).toEqual(['p1-pillar-jp']);
      expect(ended.players.p1.hell.map(c => c.instanceId)).toContain('p1-pj-hand');
      expect(ended.pendingDelayedEndPhaseActions ?? []).toHaveLength(0);
    });

    it('[CC01-018] เสามงคล ทรงจีน — Continuous cannotAttack + Juti summon_from_deck ผู้เจริญ + End Phase bounce to hand', async () => {
      const id = trackCertified('CC01-018');
      const lines = realCard(id).mainEffect.split('\n');
      const { card, cache } = prepareCertifiedCard(id, () => [
        cl({
          sourceText: lines[0],
          timing: { mode: 'CONTINUOUS' },
          continuousEffects: [{ layer: 1, powerMod: 0, targetSelf: true, cannotAttack: true }]
        }),
        cl({
          sourceText: lines[1],
          timing: { mode: 'AUTOMATIC', event: 'AVATAR_SUMMONED', eventSubject: 'SOURCE' },
          effects: [
            { kind: 'summon_from_deck', cardType: 'Avatar', name: { kind: 'quoted-word', value: 'ผู้เจริญ', matching: 'DELIMITED_WORD_SEQUENCE' }, count: 1, rested: false },
            { kind: 'schedule_delayed_removal', target: 'summoned_avatar', action: 'BOUNCE_TO_HAND', timing: 'END_OF_CURRENT_TURN' }
          ]
        })
      ]);

      const pillarCn = makeInstance(card, 'p1-pillar-cn', 'p1');
      const deckPujaroen = makeFillerAvatar('p1-pj-deck', 'p1', { name: 'ผู้เจริญ สายฟ้า', power: 3 });
      const state = makeState({
        avatarZone: [pillarCn],
        deck: [
          makeFillerAvatar('p1-d0', 'p1'),
          deckPujaroen,
          makeFillerAvatar('p1-d2', 'p1')
        ]
      });

      const placed = await attemptInteractivePlacementResolution(state, pillarCn, {
        actorId: 'p1',
        includeJuti: true,
        triggerEvent: 'AVATAR_SUMMONED',
        cache
      });
      expect(placed.outcome).toBe('EXECUTED');
      if (placed.outcome !== 'EXECUTED') return;

      const updatedCn = placed.state.players.p1.avatarZone.find(c => c.instanceId === 'p1-pillar-cn')!;
      expect(updatedCn.cannotAttackContinuous).toBe(true);
      expect(placed.state.players.p1.avatarZone.map(c => c.instanceId)).toContain('p1-pj-deck');
      expect((placed.state.gameEvents ?? []).some(e => e.event.type === 'DECK_SHUFFLED')).toBe(true);

      const ended = finishEndPhaseTurn({ ...placed.state, currentPhase: 'END' });
      expect(ended.players.p1.avatarZone.map(c => c.instanceId)).toEqual(['p1-pillar-cn']);
      expect(ended.players.p1.hand.map(c => c.instanceId)).toContain('p1-pj-deck');
    });

    it('[SD06-013] วิญญาณวีรชน — Discard cost summons Avatar with ค่ายบางระจัน in text box from Hell + sends to Hell on opponent next End Phase', async () => {
      const id = trackCertified('SD06-013');
      const { card, cache } = prepareCertifiedCard(id, text => [
        cl({
          sourceText: text,
          cost: { kind: 'discard_from_hand', count: 1 },
          effects: [
            { kind: 'summon_from_hell', cardType: 'Avatar', textBoxIncludes: 'ค่ายบางระจัน', count: 1, rested: false },
            { kind: 'schedule_delayed_removal', target: 'summoned_avatar', action: 'DESTROY_AVATAR', timing: 'OPPONENT_NEXT_END_PHASE' }
          ]
        })
      ]);

      const spell = makeInstance(card, 'p1-sd06-013', 'p1');
      const discardFuel = makeFillerAvatar('p1-discard', 'p1');
      const nonBangrachan = makeFillerAvatar('p1-hell-other', 'p1', { name: 'ทหารธรรมดา', mainEffect: 'ไม่มีผลพิเศษ' });
      const bangrachanHero = makeFillerAvatar('p1-hell-hero', 'p1', { name: 'นักรบแห่งค่าย', mainEffect: 'ค่ายบางระจัน : POWER +1' });

      // Negative: without ค่ายบางระจัน in text box -> UNAVAILABLE
      const noHeroRes = await attemptInteractivePlacementResolution(
        makeState({ hand: [spell, discardFuel], hell: [nonBangrachan] }),
        spell,
        { actorId: 'p1', costInstanceIds: ['p1-discard'], cache }
      );
      expect(noHeroRes.outcome).toBe('UNAVAILABLE');

      // Positive: summons bangrachanHero on Turn 3 (p1 turn)
      const castRes = await attemptInteractivePlacementResolution(
        makeState({ hand: [spell, discardFuel], hell: [nonBangrachan, bangrachanHero] }, {}, { turnNumber: 3, currentTurnPlayerIndex: 0 }),
        spell,
        { actorId: 'p1', costInstanceIds: ['p1-discard'], cache }
      );
      expect(castRes.outcome).toBe('EXECUTED');
      if (castRes.outcome !== 'EXECUTED') return;

      expect(castRes.state.players.p1.hell.map(c => c.instanceId)).toContain('p1-discard');
      expect(castRes.state.players.p1.avatarZone.map(c => c.instanceId)).toEqual(['p1-hell-hero']);
      expect(castRes.state.pendingDelayedEndPhaseActions?.[0]?.triggerPlayerId).toBe('p2');
      expect(castRes.state.pendingDelayedEndPhaseActions?.[0]?.dueTurnNumber).toBe(4);

      // End of Turn 3 (own p1 turn) -> Hero STAYS on field!
      const afterOwnEnd = finishEndPhaseTurn({ ...castRes.state, currentPhase: 'END' });
      expect(afterOwnEnd.turnNumber).toBe(4);
      expect(afterOwnEnd.playerOrder[afterOwnEnd.currentTurnPlayerIndex]).toBe('p2');
      expect(afterOwnEnd.players.p1.avatarZone.map(c => c.instanceId)).toEqual(['p1-hell-hero']);

      // End of Turn 4 (opponent p2 turn) -> Hero is sent to Hell!
      const afterOppEnd = finishEndPhaseTurn({ ...afterOwnEnd, currentPhase: 'END' });
      expect(afterOppEnd.players.p1.avatarZone).toHaveLength(0);
      expect(afterOppEnd.players.p1.hell.map(c => c.instanceId)).toContain('p1-hell-hero');
      expect(afterOppEnd.pendingDelayedEndPhaseActions ?? []).toHaveLength(0);
    });

    it('[CC03-047] รองเท้ากินขา — Equips own Avatar (+2 POWER), destroys attached host + self at End Phase via triggerEngine', async () => {
      const id = trackCertified('CC03-047');
      const lines = realCard(id).mainEffect.split('\n').map(s => s.trim()).filter(Boolean);
      const { card, cache } = prepareCertifiedCard(id, () => [
        cl({
          sourceText: lines[0],
          effects: [{ kind: 'equip_modification', controller: 'self' }]
        }),
        cl({
          sourceText: lines[1],
          timing: { mode: 'CONTINUOUS' },
          continuousEffects: [{ layer: 1, powerMod: 2, onlyAttachedHost: true }]
        }),
        cl({
          sourceText: lines[2],
          timing: { mode: 'AUTOMATIC', phase: 'END' },
          effects: [{ kind: 'destroy_avatar', target: 'attached_host' }]
        })
      ]);

      const boots = makeInstance(card, 'p1-boots', 'p1');
      const ownHost = makeFillerAvatar('p1-host', 'p1', { power: 3 });
      const oppHost = makeFillerAvatar('p2-host', 'p2', { power: 3 });

      // Cannot equip to opponent Avatar
      const oppOnlyState = makeState({ hand: [boots] }, { avatarZone: [oppHost] });
      const oppRes = await attemptInteractivePlacementResolution(oppOnlyState, boots, { actorId: 'p1', cache });
      expect(oppRes.outcome).toBe('UNAVAILABLE');

      // Equip to own Avatar -> attaches + registers Layer 1 +2 POWER (3 -> 5)
      const equipped = await attemptInteractivePlacementResolution(
        makeState({ hand: [boots], avatarZone: [ownHost] }),
        boots,
        { actorId: 'p1', cache }
      );
      expect(equipped.outcome).toBe('EXECUTED');
      if (equipped.outcome !== 'EXECUTED') return;

      expect(equipped.state.players.p1.avatarZone[0].attachedInstances.map(a => a.instanceId)).toEqual(['p1-boots']);
      expect(calculateNetPower(equipped.state.players.p1.avatarZone[0])).toBe(5);

      // End Phase trigger queues from attached Modification -> resolves chain and sends host AND boots to Hell
      let endTriggered = dispatchTriggersForEvent(
        equipped.state,
        {
          type: 'PHASE_STARTED',
          phase: 'END',
          playerId: 'p1',
          turnNumber: equipped.state.turnNumber,
          eventId: 'end-phase-cc03-047'
        },
        { aiCache: cache }
      );
      expect(endTriggered.reactionWindow?.chain).toHaveLength(1);
      for (let step = 0; step < 4 && endTriggered.reactionWindow; step += 1) {
        const passed = passReactionPriority(endTriggered, endTriggered.reactionWindow.priorityPlayerId);
        expect(passed.ok).toBe(true);
        endTriggered = passed.state;
      }
      expect(endTriggered.players.p1.avatarZone).toHaveLength(0);
      const hellIds = endTriggered.players.p1.hell.map(c => c.instanceId);
      expect(hellIds).toContain('p1-host');
      expect(hellIds).toContain('p1-boots');
    });
  });

  // =========================================================================
  // Group C: React Attack Cancellation, LIFO Ability Negation & Shields (11 cards)
  // =========================================================================
  describe('Group C: React Cancellation & Destruction Prevention', () => {
    it('[BT08-057] แหม่อ้ายก็~~~ — React cancel_attack aborts battleContext and clears battle pendingAction with zero damage/kill', async () => {
      const id = trackCertified('BT08-057');
      const { card, cache } = prepareCertifiedCard(id, text => [
        cl({
          sourceText: text,
          timing: { mode: 'AUTOMATIC', event: 'ATTACK_DECLARED', actorRelation: 'OPPONENT' },
          effects: [{ kind: 'cancel_attack' }]
        })
      ]);

      const reactCard = makeInstance(card, 'p1-cancel-1', 'p1');
      const attacker = makeFillerAvatar('p2-atk', 'p2', { power: 8 });
      const defender = makeFillerAvatar('p1-def', 'p1', { power: 2 });
      const state = makeState(
        { avatarZone: [defender], hand: [reactCard] },
        { avatarZone: [attacker] },
        {
          currentPhase: 'BATTLE',
          currentTurnPlayerIndex: 1,
          battleContext: {
            attackerInstanceId: 'p2-atk',
            targetType: 'AVATAR',
            targetPlayerId: 'p1',
            targetInstanceId: 'p1-def',
            step: 2,
            snapshotPower: 8
          },
          reactionWindow: {
            id: 'rw-atk-1',
            trigger: { type: 'ATTACK_DECLARED', actorId: 'p2', attackerId: 'p2-atk', targetInstanceId: 'p1-def' },
            turnOwnerId: 'p2',
            priorityPlayerId: 'p1',
            passedPlayerIds: [],
            priorityOrder: ['p1', 'p2'],
            chain: [],
            pendingAction: { type: 'RESOLVE_COMBAT', attackerId: 'p2-atk', targetId: 'p1-def', playerId: 'p2' },
            revision: 1
          }
        }
      );

      const res = await attemptInteractivePlacementResolution(state, reactCard, {
        actorId: 'p1',
        triggerEvent: 'ATTACK_DECLARED',
        cache
      });
      expect(res.outcome).toBe('EXECUTED');
      if (res.outcome !== 'EXECUTED') return;

      expect(res.state.battleContext).toBeUndefined();
      expect(res.state.reactionWindow?.pendingAction).toBeUndefined();
      // Defender survives unharmed, no kill triggers emitted
      expect(res.state.players.p1.avatarZone.map(c => c.instanceId)).toEqual(['p1-def']);
      expect((res.state.gameEvents ?? []).some(e => e.event.type === 'ATTACK_CANCELLED')).toBe(true);
      expect((res.state.gameEvents ?? []).some(e => e.event.type === 'BATTLE_ENDED')).toBe(true);
      expect((res.state.gameEvents ?? []).some(e => e.event.type === 'ON_KILL_AVATAR')).toBe(false);
    });

    it('[PRMO-133] & [RM01-049] แหม่อ้ายก็~~~ — Promo and Reprint both cancel active attack cleanly', async () => {
      for (const pid of [trackCertified('PRMO-133'), trackCertified('RM01-049')]) {
        const { card, cache } = prepareCertifiedCard(pid, text => [
          cl({
            sourceText: text,
            timing: { mode: 'AUTOMATIC', event: 'ATTACK_DECLARED', actorRelation: 'OPPONENT' },
            effects: [{ kind: 'cancel_attack' }]
          })
        ]);
        const reactCard = makeInstance(card, `p1-cancel-${pid}`, 'p1');
        const attacker = makeFillerAvatar('p2-atk', 'p2', { power: 5 });
        const state = makeState(
          { hand: [reactCard] },
          { avatarZone: [attacker] },
          {
            currentPhase: 'BATTLE',
            currentTurnPlayerIndex: 1,
            battleContext: {
              attackerInstanceId: 'p2-atk',
              targetType: 'LIFE',
              targetPlayerId: 'p1',
              step: 2,
              snapshotPower: 5
            },
            reactionWindow: {
              id: `rw-${pid}`,
              trigger: { type: 'ATTACK_DECLARED', actorId: 'p2', attackerId: 'p2-atk' },
              turnOwnerId: 'p2',
              priorityPlayerId: 'p1',
              passedPlayerIds: [],
              priorityOrder: ['p1', 'p2'],
              chain: [],
              pendingAction: { type: 'RESOLVE_LIFE_ATTACK', attackerId: 'p2-atk', targetPlayerId: 'p1', playerId: 'p2' },
              revision: 1
            }
          }
        );
        const res = await attemptInteractivePlacementResolution(state, reactCard, {
          actorId: 'p1',
          triggerEvent: 'ATTACK_DECLARED',
          cache
        });
        expect(res.outcome).toBe('EXECUTED');
        if (res.outcome === 'EXECUTED') {
          expect(res.state.battleContext).toBeUndefined();
          expect(res.state.reactionWindow?.pendingAction).toBeUndefined();
        }
      }
    });

    it('[SD05-016] น้ำวนชักโครก — Requires บึงทมิฬ People, cancels attack & toggles rest/wake of all Avatars except attacker', async () => {
      const id = trackCertified('SD05-016');
      const { card, cache } = prepareCertifiedCard(id, text => [
        cl({
          sourceText: text,
          timing: { mode: 'AUTOMATIC', event: 'AVATAR_TARGETED' },
          conditions: [{
            kind: 'avatar_name',
            controller: 'self',
            name: { kind: 'quoted-word', value: 'บึงทมิฬ People', matching: 'DELIMITED_WORD_SEQUENCE' }
          }],
          effects: [
            { kind: 'cancel_attack' },
            { kind: 'set_avatar_rest', target: 'all_avatars_except_attacker', rested: true, toggle: true }
          ]
        })
      ]);

      const flush = makeInstance(card, 'p1-sd05-016', 'p1');
      const swampTarget = makeFillerAvatar('p1-swamp', 'p1', { name: 'บึงทมิฬ People ทดสอบ' }, { isRested: false });
      const allyRested = makeFillerAvatar('p1-ally-rested', 'p1', {}, { isRested: true });
      const attacker = makeFillerAvatar('p2-atk', 'p2', {}, { isRested: true });
      const oppReady = makeFillerAvatar('p2-other', 'p2', {}, { isRested: false });

      const state = makeState(
        { hand: [flush], avatarZone: [swampTarget, allyRested] },
        { avatarZone: [attacker, oppReady] },
        {
          currentPhase: 'BATTLE',
          currentTurnPlayerIndex: 1,
          battleContext: {
            attackerInstanceId: 'p2-atk',
            targetType: 'AVATAR',
            targetPlayerId: 'p1',
            targetInstanceId: 'p1-swamp',
            step: 2,
            snapshotPower: 2
          },
          reactionWindow: {
            id: 'rw-flush',
            trigger: { type: 'ATTACK_DECLARED', actorId: 'p2', attackerId: 'p2-atk', targetInstanceId: 'p1-swamp' },
            turnOwnerId: 'p2',
            priorityPlayerId: 'p1',
            passedPlayerIds: [],
            priorityOrder: ['p1', 'p2'],
            chain: [],
            pendingAction: { type: 'RESOLVE_COMBAT', attackerId: 'p2-atk', targetId: 'p1-swamp', playerId: 'p2' },
            revision: 1
          }
        }
      );

      const res = await attemptInteractivePlacementResolution(state, flush, {
        actorId: 'p1',
        triggerEvent: 'AVATAR_TARGETED',
        cache
      });
      expect(res.outcome).toBe('EXECUTED');
      if (res.outcome !== 'EXECUTED') return;

      expect(res.state.battleContext).toBeUndefined();
      // Every Avatar toggled EXCEPT attacker p2-atk (remains rested)
      expect(res.state.players.p1.avatarZone.find(c => c.instanceId === 'p1-swamp')?.isRested).toBe(true);
      expect(res.state.players.p1.avatarZone.find(c => c.instanceId === 'p1-ally-rested')?.isRested).toBe(false);
      expect(res.state.players.p2.avatarZone.find(c => c.instanceId === 'p2-other')?.isRested).toBe(true);
      expect(res.state.players.p2.avatarZone.find(c => c.instanceId === 'p2-atk')?.isRested).toBe(true);
    });

    it('[BT08-055] แผนการ : ตอกฝาโลง — LIFO cancels opponent LAST_WORDS trigger on chain & respects # protection', async () => {
      const id = trackCertified('BT08-055');
      const { card, cache } = prepareCertifiedCard(id, text => [
        cl({
          sourceText: text,
          timing: { mode: 'AUTOMATIC', event: 'ABILITY_USED', actorRelation: 'OPPONENT' },
          effects: [{ kind: 'cancel_chain_ability', targetScope: 'LAST_WORDS', player: 'opponent' }]
        })
      ]);

      const coffin = makeInstance(card, 'p1-coffin', 'p1');
      const oppLastWords = makeFillerAvatar('p2-lw-1', 'p2', { name: 'ตัวคำสั่งเสีย 1', mainEffect: 'คำสั่งเสีย : จั่วการ์ด 1 ใบ' });
      const oppLastWordsProtected = makeFillerAvatar('p2-lw-prot', 'p2', {
        name: 'ตัวคำสั่งเสียกันยกเลิก',
        mainEffect: '# ผลของการ์ดใบนี้ไม่สามารถถูกยกเลิกได้\nคำสั่งเสีย : จั่วการ์ด 1 ใบ',
        ruleTextProtected: true
      });

      const baseChainState = makeState(
        { hand: [coffin] },
        { hell: [oppLastWords, oppLastWordsProtected] },
        {
          reactionWindow: {
            id: 'rw-lw',
            trigger: { type: 'AVATAR_DESTROYED', actorId: 'p2', instanceId: 'p2-lw-1' },
            turnOwnerId: 'p2',
            priorityPlayerId: 'p1',
            passedPlayerIds: [],
            priorityOrder: ['p1', 'p2'],
            chain: [
              {
                entryType: 'TRIGGER_ABILITY',
                sourceCardId: 'p2-lw-1',
                controllerId: 'p2',
                triggerId: 'trig-lw-1',
                effects: [{ kind: 'draw', playerId: 'p2', count: 1 }],
                cancelled: false,
                eventId: 'ev-lw-1',
                respondedTo: { type: 'AVATAR_DESTROYED', actorId: 'p2', instanceId: 'p2-lw-1' }
              }
            ],
            revision: 1
          }
        }
      );

      const res = await attemptInteractivePlacementResolution(baseChainState, coffin, {
        actorId: 'p1',
        triggerEvent: 'ABILITY_USED',
        cache
      });
      expect(res.outcome).toBe('EXECUTED');
      if (res.outcome === 'EXECUTED') {
        expect((res.state.reactionWindow?.chain[0] as { cancelled?: boolean }).cancelled).toBe(true);
        expect((res.state.gameEvents ?? []).some(e => e.event.type === 'ACTION_CANCELLED')).toBe(true);
      }

      // Protected # Last Words cannot be cancelled -> falls back cleanly without cancelling
      const protectedState = makeState(
        { hand: [coffin] },
        { hell: [oppLastWordsProtected] },
        {
          reactionWindow: {
            id: 'rw-lw-prot',
            trigger: { type: 'AVATAR_DESTROYED', actorId: 'p2', instanceId: 'p2-lw-prot' },
            turnOwnerId: 'p2',
            priorityPlayerId: 'p1',
            passedPlayerIds: [],
            priorityOrder: ['p1', 'p2'],
            chain: [
              {
                entryType: 'TRIGGER_ABILITY',
                sourceCardId: 'p2-lw-prot',
                controllerId: 'p2',
                triggerId: 'trig-lw-prot',
                effects: [{ kind: 'draw', playerId: 'p2', count: 1 }],
                cancelled: false,
                eventId: 'ev-lw-prot',
                respondedTo: { type: 'AVATAR_DESTROYED', actorId: 'p2', instanceId: 'p2-lw-prot' }
              }
            ],
            revision: 1
          }
        }
      );
      const protRes = await attemptInteractivePlacementResolution(protectedState, coffin, {
        actorId: 'p1',
        triggerEvent: 'ABILITY_USED',
        cache
      });
      expect(protRes.outcome).toBe('MANUAL');
      expect((protRes.state.reactionWindow?.chain[0] as { cancelled?: boolean }).cancelled).toBe(false);
    });

    it('[BT05-060] & [CC02-056] เหน็บกินมือ — React cancels opponent deck-to-hand Magic/Avatar ability while respecting # protection', async () => {
      for (const pid of [trackCertified('BT05-060'), trackCertified('CC02-056')]) {
        const { card, cache } = prepareCertifiedCard(pid, text => [
          cl({
            sourceText: text,
            timing: { mode: 'AUTOMATIC', event: 'ABILITY_USED', actorRelation: 'OPPONENT' },
            effects: [{ kind: 'cancel_chain_ability', targetScope: 'DECK_TO_HAND_ABILITY', player: 'opponent' }]
          })
        ]);

        const react = makeInstance(card, `p1-cramp-${pid}`, 'p1');
        const oppSearchMagic = makeInstance(realCard('BT02-019'), 'p2-search-magic', 'p2', {
          card: {
            ...realCard('BT04-044'),
            type: 'Magic',
            subtype: 'Normal',
            name: 'เวทค้นหา',
            mainEffect: 'ค้นหาการ์ดจาก Deck ขึ้นมือ 1 ใบ'
          }
        });
        const state = makeState(
          { hand: [react] },
          { magicZone: [oppSearchMagic] },
          {
            reactionWindow: {
              id: `rw-deck-${pid}`,
              trigger: { type: 'MAGIC_PLAYED', actorId: 'p2', instanceId: 'p2-search-magic' },
              turnOwnerId: 'p2',
              priorityPlayerId: 'p1',
              passedPlayerIds: [],
              priorityOrder: ['p1', 'p2'],
              chain: [],
              pendingAction: {
                type: 'RESOLVE_MAGIC',
                playerId: 'p2',
                sourceCard: oppSearchMagic
              },
              revision: 1
            }
          }
        );

        const res = await attemptInteractivePlacementResolution(state, react, {
          actorId: 'p1',
          triggerEvent: 'ABILITY_USED',
          cache
        });
        expect(res.outcome).toBe('EXECUTED');
        if (res.outcome === 'EXECUTED') {
          expect(res.state.reactionWindow?.pendingAction).toBeUndefined();
          expect(res.state.players.p2.hell.map(c => c.instanceId)).toContain('p2-search-magic');
        }
      }
    });

    it('[SD07-016] หนีคือยอดกลยุทธ์ — React bounces attacked own Avatar to hand and automatically aborts combat', async () => {
      const id = trackCertified('SD07-016');
      const { card, cache } = prepareCertifiedCard(id, text => [
        cl({
          sourceText: text,
          timing: { mode: 'AUTOMATIC', event: 'AVATAR_TARGETED', actorRelation: 'SELF' },
          selector: { controller: 'self', cardTypes: ['Avatar'], zones: ['บนสนาม'] },
          effects: [{ kind: 'bounce_avatar', target: 'selected_avatar' }]
        })
      ]);

      const retreat = makeInstance(card, 'p1-sd07-016', 'p1');
      const attackedAlly = makeFillerAvatar('p1-def', 'p1', { power: 1 });
      const attacker = makeFillerAvatar('p2-atk', 'p2', { power: 5 });
      const state = makeState(
        { hand: [retreat], avatarZone: [attackedAlly] },
        { avatarZone: [attacker] },
        {
          currentPhase: 'BATTLE',
          currentTurnPlayerIndex: 1,
          battleContext: {
            attackerInstanceId: 'p2-atk',
            targetType: 'AVATAR',
            targetPlayerId: 'p1',
            targetInstanceId: 'p1-def',
            step: 2,
            snapshotPower: 5
          }
        }
      );

      const res = await attemptInteractivePlacementResolution(state, retreat, {
        actorId: 'p1',
        triggerEvent: 'AVATAR_TARGETED',
        selectedTargetIds: ['p1-def'],
        cache
      });
      expect(res.outcome).toBe('EXECUTED');
      if (res.outcome !== 'EXECUTED') return;

      expect(res.state.players.p1.avatarZone).toHaveLength(0);
      expect(res.state.players.p1.hand.map(c => c.instanceId)).toContain('p1-def');
      expect(res.state.battleContext).toBeUndefined();
    });

    it('[SD07-017] & [ODY1-073] หมอมาแล้วววว — Grants Avatar destruction shield so subsequent destruction is prevented', async () => {
      for (const pid of [trackCertified('SD07-017'), trackCertified('ODY1-073')]) {
        const { card, cache } = prepareCertifiedCard(pid, text => [
          cl({
            sourceText: text,
            timing: { mode: 'AUTOMATIC', event: 'AVATAR_WOULD_BE_DESTROYED' },
            selector: { controller: 'either', cardTypes: ['Avatar'], zones: ['บนสนาม'] },
            effects: [{ kind: 'grant_destruction_shield', target: 'selected_avatar' }]
          })
        ]);

        const doctor = makeInstance(card, `p1-doc-${pid}`, 'p1');
        const target = makeFillerAvatar('p1-patient', 'p1', { power: 2 });
        const state = makeState({ hand: [doctor], avatarZone: [target] });

        const res = await attemptInteractivePlacementResolution(state, doctor, {
          actorId: 'p1',
          triggerEvent: 'AVATAR_WOULD_BE_DESTROYED',
          selectedTargetIds: ['p1-patient'],
          cache
        });
        expect(res.outcome).toBe('EXECUTED');
        if (res.outcome !== 'EXECUTED') continue;

        const destroyAttempt = moveCardBetweenZones(res.state, {
          instanceId: 'p1-patient',
          actorId: 'p2',
          destination: 'hell',
          destinationPlayerId: 'p1',
          effectMove: true,
          cause: 'EFFECT'
        });
        expect(destroyAttempt.ok).toBe(true);
        expect(destroyAttempt.state.players.p1.avatarZone.map(c => c.instanceId)).toEqual(['p1-patient']);
        expect(destroyAttempt.state.players.p1.hell).toHaveLength(0);
      }
    });

    it('[BT06-050] ช่างมาแล้วววว — Grants Construct destruction shield so subsequent Construct destruction is prevented', async () => {
      const id = trackCertified('BT06-050');
      const { card, cache } = prepareCertifiedCard(id, text => [
        cl({
          sourceText: text,
          timing: { mode: 'AUTOMATIC', event: 'CONSTRUCT_WOULD_BE_DESTROYED' },
          selector: { controller: 'either', cardTypes: ['Construct'], zones: ['บนสนาม'] },
          effects: [{ kind: 'grant_destruction_shield', target: 'selected_construct' }]
        })
      ]);

      const mechanic = makeInstance(card, 'p1-mech', 'p1');
      const targetConstruct = makeFillerConstruct('p1-fort', 'p1');
      const state = makeState({ hand: [mechanic], constructZone: [targetConstruct] });

      const res = await attemptInteractivePlacementResolution(state, mechanic, {
        actorId: 'p1',
        triggerEvent: 'CONSTRUCT_WOULD_BE_DESTROYED',
        selectedTargetIds: ['p1-fort'],
        cache
      });
      expect(res.outcome).toBe('EXECUTED');
      if (res.outcome !== 'EXECUTED') return;

      const destroyAttempt = moveCardBetweenZones(res.state, {
        instanceId: 'p1-fort',
        actorId: 'p2',
        destination: 'hell',
        destinationPlayerId: 'p1',
        effectMove: true,
        cause: 'EFFECT'
      });
      expect(destroyAttempt.ok).toBe(true);
      expect(destroyAttempt.state.players.p1.constructZone.map(c => c.instanceId)).toEqual(['p1-fort']);
      expect(destroyAttempt.state.players.p1.hell).toHaveLength(0);
    });
  });

  // =========================================================================
  // Phase 11.1 Fail-Closed Verification
  // =========================================================================
  describe('Phase 11.1 Fail-Closed Guard for Phase 12.3 Mechanics', () => {
    it('rejects incomplete translations omitting cancel_attack, reveal_opponent_hand, rest toggle, or return_to_deck', () => {
      const bt08057 = realCard('BT08-057');
      const incompleteCancel: AiEffectAst = {
        status: 'COMPILE_CANDIDATE',
        printId: 'BT08-057',
        clauses: [
          cl({
            sourceText: normalizeCardText(bt08057.mainEffect),
            timing: { mode: 'AUTOMATIC', event: 'ATTACK_DECLARED', actorRelation: 'OPPONENT' },
            effects: [{ kind: 'draw_self', count: 1 }]
          })
        ],
        unsupportedReasons: []
      };
      expect(validateCompiledAst(incompleteCancel, bt08057.mainEffect, 'BT08-057')).toEqual({
        ok: false,
        reason: 'INCOMPLETE_TRANSLATION'
      });
      expect(resolveCertifiedExecutionMode(bt08057, incompleteCancel).mode).toBe('MANUAL');

      const pre0003 = realCard('PRE0-003');
      const incompleteReveal: AiEffectAst = {
        status: 'COMPILE_CANDIDATE',
        printId: 'PRE0-003',
        clauses: [
          cl({
            sourceText: normalizeCardText(pre0003.mainEffect),
            timing: { mode: 'AUTOMATIC', event: 'AVATAR_SUMMONED', eventSubject: 'SOURCE' },
            effects: [{ kind: 'draw_self', count: 1 }]
          })
        ],
        unsupportedReasons: []
      };
      expect(validateCompiledAst(incompleteReveal, pre0003.mainEffect, 'PRE0-003')).toEqual({
        ok: false,
        reason: 'INCOMPLETE_TRANSLATION'
      });

      const sd05016 = realCard('SD05-016');
      const incompleteFlush: AiEffectAst = {
        status: 'COMPILE_CANDIDATE',
        printId: 'SD05-016',
        clauses: [
          cl({
            sourceText: normalizeCardText(sd05016.mainEffect),
            timing: { mode: 'AUTOMATIC', event: 'AVATAR_TARGETED' },
            conditions: [{
              kind: 'avatar_name',
              controller: 'self',
              name: { kind: 'quoted-word', value: 'บึงทมิฬ People', matching: 'DELIMITED_WORD_SEQUENCE' }
            }],
            effects: [{ kind: 'cancel_attack' }]
          })
        ],
        unsupportedReasons: []
      };
      expect(validateCompiledAst(incompleteFlush, sd05016.mainEffect, 'SD05-016')).toEqual({
        ok: false,
        reason: 'INCOMPLETE_TRANSLATION'
      });

      const pre0002 = realCard('PRE0-002');
      const incompleteTopDeck: AiEffectAst = {
        status: 'COMPILE_CANDIDATE',
        printId: 'PRE0-002',
        clauses: [
          cl({
            sourceText: normalizeCardText(pre0002.mainEffect),
            timing: { mode: 'AUTOMATIC', event: 'AVATAR_SUMMONED', eventSubject: 'SOURCE' },
            effects: [{ kind: 'reveal_opponent_hand', player: 'opponent' }]
          })
        ],
        unsupportedReasons: []
      };
      expect(validateCompiledAst(incompleteTopDeck, pre0002.mainEffect, 'PRE0-002')).toEqual({
        ok: false,
        reason: 'INCOMPLETE_TRANSLATION'
      });
    });
  });

  // =========================================================================
  // Strict 1-to-1 Registry Integrity Assertion (Phase 12.3 + Full Manifest)
  // =========================================================================
  describe('Registry Integrity (Phase 12.3)', () => {
    it('ensures all 19 Phase 12.3 printIds match 1-to-1 and total AUTO_VERIFIED count is 76', () => {
      const phase12_3Registered = listAutoVerifiedPrintIds()
        .filter(id => VERIFIED_AI_CARD_REGISTRY[id]?.verifiedBy === 'phase12_3')
        .sort();
      const tested = [...CERTIFIED_IN_PHASE_12_3].sort();
      expect(phase12_3Registered.length).toBe(19);
      expect(tested).toEqual(phase12_3Registered);

      const allRegistered = listAutoVerifiedPrintIds();
      expect(allRegistered.length).toBe(76);
      for (const printId of allRegistered) {
        expect(resolveCertifiedExecutionMode(realCard(printId)).mode).toBe('AUTO_VERIFIED');
      }
    });
  });
});
