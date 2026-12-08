import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Card, CardInstance, GameState, PlayerState } from '../src/engine/types';
import { activateRegisteredCardTextAbility, parseCardText } from '../src/engine/cardTextAdapter';
import { executeCardAbility } from '../src/engine/abilityEngine';
import { confirmAttackTarget, declareAttack, resolveDeclaredBattle } from '../src/engine/combatKeywords';
import { recomputeContinuousEffects } from '../src/engine/continuousEffects';
import { resolveDeckChoice } from '../src/engine/deckOperations';
import { validateDeck } from '../src/engine/deckValidator';
import { resolveEffectPlan } from '../src/engine/effectResolver';
import { moveCardBetweenZones } from '../src/engine/gameRules';
import { resolveHellChoice } from '../src/engine/hellChoice';
import { classifyCard } from '../src/engine/hybridMode';
import { calculateEffectiveSymbol, calculateNetPower } from '../src/engine/layers';
import { deriveLegalActivatedAbilities } from '../src/engine/legalActions';
import { resolveModalChoice } from '../src/engine/modalChoice';
import { decodeNetMessage, encodeNetMessage, redactLifeCardsForViewer } from '../src/engine/multiplayer';
import { preventTargeting } from '../src/engine/prevention';
import {
  findBt10063CostCandidates,
  findBt10063TargetCandidates,
  getReactionEligibility,
  openReactionWindow,
  passReactionPriority,
  queueReactionCard
} from '../src/engine/reactionEngine';
import { dispatchTriggersForEvent, resolveTriggeredEvent } from '../src/engine/triggerEngine';
import { executeDrawPhase, finishEndPhaseTurn } from '../src/engine/turnEngine';
import { runAiTurnStep } from '../src/engine/ai/aiDriver';
import { AI_EFFECT_AST_SCHEMA_VERSION } from '../src/engine/ai/effectAst';
import { EffectCache, InMemoryLruEffectCacheStore } from '../src/engine/ai/effectCache';
import { EFFECT_COMPILER_PROMPT_VERSION } from '../src/engine/ai/effectCompilerCore';
import { listAutoVerifiedPrintIds, VERIFIED_AI_CARD_REGISTRY } from '../src/engine/ai/executionMode';
import {
  listVerifiedStaticAstPrintIds,
  resolveCardUiExecutionStatus,
  VERIFIED_STATIC_AST_REGISTRY
} from '../src/engine/ai/verifiedStaticAsts';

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
    id: 'test-phase13-5',
    mode: 'DUEL',
    turnNumber: 2,
    roundNumber: 1,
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

function drainReactionWindow(state: GameState): GameState {
  let cur = state;
  for (let i = 0; i < 8 && cur.reactionWindow; i += 1) {
    const res = passReactionPriority(cur, cur.reactionWindow.priorityPlayerId);
    expect(res.ok).toBe(true);
    if (!res.ok) break;
    cur = res.state;
  }
  return cur;
}

function collectAllInstanceIds(state: GameState): string[] {
  const ids: string[] = [];
  for (const player of Object.values(state.players)) {
    for (const zone of [
      player.hand,
      player.deck,
      player.lifeDeck,
      player.hell,
      player.darkDimension,
      player.avatarZone,
      player.constructZone,
      player.magicZone
    ]) {
      for (const card of zone) {
        ids.push(card.instanceId);
        for (const att of card.attachedInstances) ids.push(att.instanceId);
      }
    }
  }
  if (state.landMagicZone) ids.push(state.landMagicZone.instanceId);
  return ids;
}

function assertZoneInvariants(state: GameState, expectedTotal: number): void {
  const ids = collectAllInstanceIds(state);
  expect(ids).toHaveLength(expectedTotal);
  expect(new Set(ids).size).toBe(expectedTotal);
}

const DECK4_MAIN_SPEC: Array<[string, number]> = [
  ['B2SA-008', 2],
  ['BT02-054', 1],
  ['BT04-050', 1],
  ['BT09-057', 1],
  ['BT10-040', 4],
  ['BT10-041', 2],
  ['BT10-042', 3],
  ['BT10-063', 4],
  ['BT11-070', 4],
  ['BT12-046', 2],
  ['BT12-047', 1],
  ['CC01-050', 1],
  ['CC02-035', 1],
  ['CC02-040', 2],
  ['CC02-061', 2],
  ['CC03-021', 2],
  ['CC03-051', 2],
  ['ODY1-086', 2],
  ['PRMO-003', 1],
  ['PRMO-018', 1],
  ['PRMO-035', 1],
  ['PRMO-075', 2],
  ['PRMO-121', 4],
  ['PRMO-129', 1],
  ['PRMO-140', 1],
  ['PRMO-153-A', 2]
];

const DECK4_LIFE_SPEC: Array<[string, number]> = [
  ['BT05-073', 1],
  ['BT05-075', 1],
  ['KD01-021', 1],
  ['KD01-024', 1],
  ['KD02-024', 1]
];

describe('Phase 13.5 — Real Deck #4 Certification (ภาคีมะม่วง / Mango Order: 31/31 Auto 0ms)', () => {
  it('validates the full 55-card decklist, certifies all 31 unique printIds (+PRMO-153-B) at 0ms Tier 1 ENGINE_VERIFIED, and preserves all safety guardrails', () => {
    const mainDeck = DECK4_MAIN_SPEC.flatMap(([id, count]) =>
      Array.from({ length: count }, () => getRealCard(id))
    );
    const lifeDeck = DECK4_LIFE_SPEC.flatMap(([id, count]) =>
      Array.from({ length: count }, () => getRealCard(id))
    );
    expect(mainDeck).toHaveLength(50);
    expect(lifeDeck).toHaveLength(5);
    expect(validateDeck(mainDeck, lifeDeck).isValid).toBe(true);

    const emptyCache = new EffectCache(new InMemoryLruEffectCacheStore(16));
    const allPrintIds = [
      ...DECK4_MAIN_SPEC.map(([id]) => id),
      'PRMO-153-B',
      ...DECK4_LIFE_SPEC.map(([id]) => id)
    ];
    for (const printId of allPrintIds) {
      const card = getRealCard(printId);
      expect(classifyCard(card).status, `${printId} (${card.name}) classify status`).toBe('VERIFIED_WORKING');
      expect(resolveCardUiExecutionStatus(card, emptyCache).tier, `${printId} UI tier`).toBe('ENGINE_VERIFIED');
      if ((card.mainEffect ?? '').trim().length > 0) {
        expect(parseCardText(card).status, `${printId} parse status`).toBe('PARSED_READY');
      }
    }

    // Strict safety guardrails
    expect(EFFECT_COMPILER_PROMPT_VERSION).toBe('9');
    expect(AI_EFFECT_AST_SCHEMA_VERSION).toBe('1');
    const aiIds = listAutoVerifiedPrintIds().sort();
    const staticIds = listVerifiedStaticAstPrintIds().sort();
    expect(aiIds).toHaveLength(81);
    expect(staticIds).toHaveLength(81);
    expect(Object.keys(VERIFIED_AI_CARD_REGISTRY)).toHaveLength(81);
    expect(Object.keys(VERIFIED_STATIC_AST_REGISTRY)).toHaveLength(81);
    expect(staticIds).toEqual(aiIds);
  });

  it('Mango Last Words matrix: moves destroyed Mango Avatar to Magic Zone on opponent destroy or own Mango card destroy, NOT on own non-Mango destroy or when blanked', () => {
    const mango1 = makeInstance(getRealCard('BT10-042'), 'mango-1', 'p1');
    const mango2 = makeInstance(getRealCard('BT10-041'), 'mango-2', 'p1');
    const mango3 = makeInstance(getRealCard('BT12-047'), 'mango-3', 'p1');
    const mangoBlanked = makeInstance(getRealCard('BT10-042'), 'mango-blanked', 'p1', 'p1', {
      abilitiesBlankedUntilTurnNumber: 2
    });
    const nonMangoSource = makeInstance(getRealCard('ODY1-086'), 'non-mango-magic', 'p1');
    const mangoSource = makeInstance(getRealCard('PRMO-153-A'), 'mango-source', 'p1');

    let state = makeState({
      players: {
        p1: makeBlankPlayer('p1', 'P1', {
          avatarZone: [mango1, mango2, mango3, mangoBlanked],
          magicZone: [nonMangoSource, mangoSource]
        }),
        p2: makeBlankPlayer('p2', 'P2')
      }
    });
    const totalCards = 6;

    // 1. Destroyed by opponent -> Mango Last Words queues onto reaction chain and moves card to p1 Magic Zone
    const d1 = moveCardBetweenZones(state, {
      instanceId: 'mango-1',
      actorId: 'p2',
      destination: 'hell',
      destinationPlayerId: 'p1',
      effectMove: true,
      cause: 'EFFECT'
    });
    expect(d1.ok).toBe(true);
    const ev1 = d1.state.gameEvents!.at(-1)!.event;
    expect(ev1.type).toBe('AVATAR_DESTROYED');
    state = d1.state.reactionWindow ? drainReactionWindow(d1.state) : resolveTriggeredEvent(d1.state, ev1).state;
    expect(state.players.p1.magicZone.some(c => c.instanceId === 'mango-1')).toBe(true);
    expect(state.players.p1.hell.some(c => c.instanceId === 'mango-1')).toBe(false);
    assertZoneInvariants(state, totalCards);

    // 2. Destroyed by own Mango card -> moves to p1 Magic Zone
    const d2 = moveCardBetweenZones(state, {
      instanceId: 'mango-2',
      actorId: 'p1',
      destination: 'hell',
      destinationPlayerId: 'p1',
      effectMove: true,
      cause: 'EFFECT',
      sourceCardName: mangoSource.card.name
    });
    expect(d2.ok).toBe(true);
    const ev2 = d2.state.gameEvents!.at(-1)!.event;
    state = d2.state.reactionWindow ? drainReactionWindow(d2.state) : resolveTriggeredEvent(d2.state, ev2).state;
    expect(state.players.p1.magicZone.some(c => c.instanceId === 'mango-2')).toBe(true);
    assertZoneInvariants(state, totalCards);

    // 3. Destroyed by own NON-Mango card -> stays in Hell
    const d3 = moveCardBetweenZones(state, {
      instanceId: 'mango-3',
      actorId: 'p1',
      destination: 'hell',
      destinationPlayerId: 'p1',
      effectMove: true,
      cause: 'EFFECT',
      sourceCardName: nonMangoSource.card.name
    });
    expect(d3.ok).toBe(true);
    const ev3 = d3.state.gameEvents!.at(-1)!.event;
    state = d3.state.reactionWindow ? drainReactionWindow(d3.state) : resolveTriggeredEvent(d3.state, ev3).state;
    expect(state.players.p1.hell.some(c => c.instanceId === 'mango-3')).toBe(true);
    expect(state.players.p1.magicZone.some(c => c.instanceId === 'mango-3')).toBe(false);

    // 4. Blanked Mango Avatar destroyed by opponent -> stays in Hell
    const d4 = moveCardBetweenZones(state, {
      instanceId: 'mango-blanked',
      actorId: 'p2',
      destination: 'hell',
      destinationPlayerId: 'p1',
      effectMove: true,
      cause: 'EFFECT'
    });
    expect(d4.ok).toBe(true);
    const ev4 = d4.state.gameEvents!.at(-1)!.event;
    state = d4.state.reactionWindow ? drainReactionWindow(d4.state) : resolveTriggeredEvent(d4.state, ev4).state;
    expect(state.players.p1.hell.some(c => c.instanceId === 'mango-blanked')).toBe(true);
    assertZoneInvariants(state, totalCards);
  });

  it('BT10-040 ผู้คุมกฎแห่งภาคีมะม่วง: Juti searches non-Only-One Mango Plant to Magic Zone and chains BT10_040_FOLLOWUP when ต้นมะม่วง is placed', () => {
    const enforcer = makeInstance(getRealCard('BT10-040'), 'enforcer-1', 'p1');
    const tree = makeInstance(getRealCard('PRMO-121'), 'tree-deck', 'p1');
    const makoOnlyOne = makeInstance(getRealCard('PRMO-140'), 'mako-only-one', 'p1');
    const guardDeck = makeInstance(getRealCard('BT10-042'), 'guard-deck', 'p1');
    const guardHell = makeInstance(getRealCard('BT10-041'), 'guard-hell', 'p1');

    const base = makeState({
      players: {
        p1: makeBlankPlayer('p1', 'P1', {
          avatarZone: [enforcer],
          deck: [tree, makoOnlyOne, guardDeck],
          hell: [guardHell]
        }),
        p2: makeBlankPlayer('p2', 'P2')
      }
    });

    // Trigger Juti via SUMMON_JUTI
    const juti = executeCardAbility(base, 'p1', enforcer, 'SUMMON_JUTI');
    expect(juti.state.pendingDeckChoice?.kind).toBe('SEARCH');
    expect(juti.state.pendingDeckChoice?.destination).toBe('magicZone');
    // Only One (PRMO-140) must NOT be in candidateInstanceIds!
    expect(juti.state.pendingDeckChoice?.candidateInstanceIds).toContain('tree-deck');
    expect(juti.state.pendingDeckChoice?.candidateInstanceIds).toContain('guard-deck');
    expect(juti.state.pendingDeckChoice?.candidateInstanceIds).not.toContain('mako-only-one');

    // Pick "ต้นมะม่วง" -> should open BT10_040_SOURCE_CHOICE because both Deck and Hell have Mango Plant cards
    const pickedTree = resolveDeckChoice(
      juti.state,
      'p1',
      ['tree-deck'],
      juti.state.pendingDeckChoice!.expectedRevision
    );
    expect(pickedTree.ok).toBe(true);
    expect(pickedTree.state.players.p1.magicZone.some(c => c.instanceId === 'tree-deck')).toBe(true);
    expect(pickedTree.state.pendingModalChoice?.kind).toBe('BT10_040_SOURCE_CHOICE');

    // Choose option 2 (Hell) -> opens pendingHellChoice to Magic Zone
    const pickHellSource = resolveModalChoice(
      pickedTree.state,
      'p1',
      2,
      pickedTree.state.pendingModalChoice!.expectedRevision
    );
    expect(pickHellSource.ok).toBe(true);
    expect(pickHellSource.state.pendingHellChoice?.destination).toBe('magicZone');
    expect(pickHellSource.state.pendingHellChoice?.candidateInstanceIds).toContain('guard-hell');

    const resolvedHell = resolveHellChoice(
      pickHellSource.state,
      'p1',
      ['guard-hell'],
      pickHellSource.state.pendingHellChoice!.expectedRevision
    );
    expect(resolvedHell.ok).toBe(true);
    expect(resolvedHell.state.players.p1.magicZone.map(c => c.instanceId)).toEqual(['tree-deck', 'guard-hell']);
    assertZoneInvariants(resolvedHell.state, 5);
  });

  it('BT10-041 นักรบทองแห่งภาคีมะม่วง: wakes and gains +2 POWER until next Draw Phase only when ต้นมะม่วง is in Magic Zone', () => {
    const warrior = makeInstance(getRealCard('BT10-041'), 'warrior-1', 'p1', 'p1', { isRested: true });
    const tree = makeInstance(getRealCard('PRMO-121'), 'tree-mz', 'p1');
    const deckCard = makeInstance(getRealCard('PRMO-121'), 'deck-draw', 'p1');

    // Without ต้นมะม่วง -> stays rested and POWER stays 3
    const noTree = makeState({
      currentPhase: 'END',
      players: {
        p1: makeBlankPlayer('p1', 'P1', { avatarZone: [warrior], deck: [deckCard] }),
        p2: makeBlankPlayer('p2', 'P2')
      }
    });
    const endNoTree = finishEndPhaseTurn(noTree);
    expect(endNoTree.players.p1.avatarZone[0].isRested).toBe(true);
    expect(calculateNetPower(endNoTree.players.p1.avatarZone[0])).toBe(3);

    // With ต้นมะม่วง -> wakes and gets +2 POWER (3 -> 5), expiring at p1's next Draw Phase
    const withTree = makeState({
      currentPhase: 'END',
      players: {
        p1: makeBlankPlayer('p1', 'P1', { avatarZone: [warrior], magicZone: [tree], deck: [deckCard] }),
        p2: makeBlankPlayer('p2', 'P2')
      }
    });
    const endWithTree = finishEndPhaseTurn(withTree);
    expect(endWithTree.players.p1.avatarZone[0].isRested).toBe(false);
    expect(calculateNetPower(endWithTree.players.p1.avatarZone[0])).toBe(5);

    const afterNextDraw = executeDrawPhase({
      ...endWithTree,
      currentTurnPlayerIndex: 0,
      currentPhase: 'DRAW',
      turnNumber: 4
    });
    expect(calculateNetPower(afterNextDraw.players.p1.avatarZone[0])).toBe(3);
  });

  it('BT10-042 ผู้พิทักษ์แห่งภาคีมะม่วง: protects own ต้นมะม่วง in Magic Zone from opponent effect destruction only', () => {
    const guard = makeInstance(getRealCard('BT10-042'), 'guard-mz', 'p1');
    const tree = makeInstance(getRealCard('PRMO-121'), 'tree-mz', 'p1');
    const state = recomputeContinuousEffects(makeState({
      players: {
        p1: makeBlankPlayer('p1', 'P1', { magicZone: [guard, tree] }),
        p2: makeBlankPlayer('p2', 'P2')
      }
    }));

    // Opponent attempts to destroy tree-mz by effect -> prevented!
    const oppDestroy = moveCardBetweenZones(state, {
      instanceId: 'tree-mz',
      actorId: 'p2',
      destination: 'hell',
      destinationPlayerId: 'p1',
      effectMove: true,
      cause: 'EFFECT',
      preventionContext: { sourceCardType: 'Magic' }
    });
    expect(oppDestroy.ok).toBe(true);
    expect(oppDestroy.state.players.p1.magicZone.some(c => c.instanceId === 'tree-mz')).toBe(true);

    // Own effect destruction is NOT blocked by opponentOnly shield
    const selfDestroy = moveCardBetweenZones(state, {
      instanceId: 'tree-mz',
      actorId: 'p1',
      destination: 'hell',
      destinationPlayerId: 'p1',
      effectMove: true,
      cause: 'EFFECT',
      preventionContext: { sourceCardType: 'Magic' }
    });
    expect(selfDestroy.ok).toBe(true);
    expect(selfDestroy.state.players.p1.hell.some(c => c.instanceId === 'tree-mz')).toBe(true);
  });

  it('BT10-063 ไปคุยกับรากมะม่วง: destroys own Mango Plant Avatar as cost (firing Mango Last Words onto chain) to destroy any opponent field card, and encodes costAvatarId cleanly', () => {
    const reactCard = makeInstance(getRealCard('BT10-063'), 'roots-1', 'p1');
    const ownMango = makeInstance(getRealCard('BT10-042'), 'own-mango', 'p1');
    const oppLand = makeInstance(getRealCard('BT11-070'), 'opp-land', 'p2');
    const oppAvatar = makeInstance(getRealCard('PRMO-075'), 'opp-av', 'p2');

    let state = makeState({
      currentTurnPlayerIndex: 1,
      currentPhase: 'BATTLE',
      players: {
        p1: makeBlankPlayer('p1', 'P1', { hand: [reactCard], avatarZone: [ownMango] }),
        p2: makeBlankPlayer('p2', 'P2', { avatarZone: [oppAvatar] })
      },
      landMagicZone: oppLand
    });

    // Open reaction window (p2 declares attack -> p1 gets priority)
    state = openReactionWindow(state, {
      type: 'ATTACK_DECLARED',
      actorId: 'p2',
      sourceInstanceId: 'opp-av',
      targetInstanceId: 'opp-av'
    });
    expect(state.reactionWindow?.priorityPlayerId).toBe('p1');
    expect(getReactionEligibility(state, 'p1', reactCard.card).eligible).toBe(true);
    expect(findBt10063CostCandidates(state, 'p1').map(c => c.instanceId)).toEqual(['own-mango']);
    expect(findBt10063TargetCandidates(state, 'p1').map(c => c.instanceId)).toContain('opp-land');
    expect(findBt10063TargetCandidates(state, 'p1').map(c => c.instanceId)).toContain('opp-av');

    // Queue BT10-063 targeting opponent's Land Magic, paying own-mango as cost
    const queued = queueReactionCard(state, 'p1', 'roots-1', 'opp-land', { costAvatarId: 'own-mango' });
    expect(queued.ok).toBe(true);
    if (!queued.ok) return;
    // own-mango was destroyed as cost (now in Hell) and its Mango Last Words trigger was added to the chain
    expect(queued.state.players.p1.avatarZone).toHaveLength(0);
    expect(queued.state.reactionWindow?.chain?.some(e => e.entryType === 'TRIGGER_ABILITY')).toBe(true);

    // Pass priority until LIFO chain fully resolves
    let cur = queued.state;
    for (let i = 0; i < 6 && cur.reactionWindow; i += 1) {
      const passed = passReactionPriority(cur, cur.reactionWindow.priorityPlayerId);
      expect(passed.ok).toBe(true);
      if (passed.ok) cur = passed.state;
    }
    expect(cur.reactionWindow).toBeUndefined();
    // own-mango moved to p1 Magic Zone via Mango Last Words (destroyed by Mango card "ไปคุยกับรากมะม่วง")
    expect(cur.players.p1.magicZone.some(c => c.instanceId === 'own-mango')).toBe(true);
    // opp-land destroyed to p2 Hell
    expect(cur.landMagicZone).toBeNull();
    expect(cur.players.p2.hell.some(c => c.instanceId === 'opp-land')).toBe(true);
    assertZoneInvariants(cur, 4);

    // Negative: ineligible when p1 has no Mango Plant Avatar on field
    const noCostState = openReactionWindow(
      makeState({
        currentTurnPlayerIndex: 1,
        currentPhase: 'BATTLE',
        players: {
          p1: makeBlankPlayer('p1', 'P1', { hand: [reactCard] }),
          p2: makeBlankPlayer('p2', 'P2', { avatarZone: [oppAvatar] })
        }
      }),
      { type: 'ATTACK_DECLARED', actorId: 'p2', sourceInstanceId: 'opp-av', targetInstanceId: 'opp-av' }
    );
    expect(getReactionEligibility(noCostState, 'p1', reactCard.card).eligible).toBe(false);

    // Multiplayer wire codec preserves costAvatarId
    const encoded = encodeNetMessage({
      type: 'REACTION_COMMAND',
      command: {
        kind: 'PLAY',
        playerId: 'p1',
        windowId: 'w-1',
        expectedRevision: 0,
        cardInstanceId: 'roots-1',
        targetInstanceId: 'opp-land',
        costAvatarId: 'own-mango'
      }
    });
    const decoded = decodeNetMessage(encoded);
    expect(decoded?.type).toBe('REACTION_COMMAND');
    if (decoded?.type === 'REACTION_COMMAND') {
      expect(decoded.command.costAvatarId).toBe('own-mango');
    }
  });

  it('BT11-070 มะม่วงดราชิลด์: enforces all 4 ต้นมะม่วง tiers (1: Land effect-destroy immunity, 2: +1 POWER, 3: opponent target immunity, 4: OPT Hell->Magic Zone)', () => {
    const land = makeInstance(getRealCard('BT11-070'), 'land-1', 'p1');
    const mangoAv = makeInstance(getRealCard('BT10-041'), 'mango-av', 'p1'); // base POWER 3
    const tree1 = makeInstance(getRealCard('PRMO-121'), 't1', 'p1');
    const tree2 = makeInstance(getRealCard('PRMO-121'), 't2', 'p1');
    const tree3 = makeInstance(getRealCard('PRMO-121'), 't3', 'p1');
    const tree4 = makeInstance(getRealCard('PRMO-121'), 't4', 'p1');
    const hellMango = makeInstance(getRealCard('BT10-042'), 'hell-mango', 'p1');

    // Tier 1 (1 tree): Land cannot be destroyed by effects; no +1 POWER yet
    const s1 = recomputeContinuousEffects(makeState({
      landMagicZone: land,
      players: {
        p1: makeBlankPlayer('p1', 'P1', { avatarZone: [mangoAv], magicZone: [tree1], hell: [hellMango] }),
        p2: makeBlankPlayer('p2', 'P2')
      }
    }));
    const destroyLand = moveCardBetweenZones(s1, {
      instanceId: 'land-1',
      actorId: 'p2',
      destination: 'hell',
      destinationPlayerId: 'p1',
      effectMove: true,
      cause: 'EFFECT'
    });
    expect(destroyLand.state.landMagicZone?.instanceId).toBe('land-1');
    expect(calculateNetPower(s1.players.p1.avatarZone[0])).toBe(3);

    // Tier 2 (2 trees): +1 POWER (3 -> 4), still targetable by opponent
    const s2 = recomputeContinuousEffects(makeState({
      landMagicZone: land,
      players: {
        p1: makeBlankPlayer('p1', 'P1', { avatarZone: [mangoAv], magicZone: [tree1, tree2], hell: [hellMango] }),
        p2: makeBlankPlayer('p2', 'P2')
      }
    }));
    expect(calculateNetPower(s2.players.p1.avatarZone[0])).toBe(4);
    expect(preventTargeting(s2, 'p2', 'mango-av', 'Magic').prevented).toBe(false);

    // Tier 3 (3 trees): opponent cannot target own Mango Plant Avatars on Avatar Zone or Magic Zone; Tier 4 still blocked
    const s3 = recomputeContinuousEffects(makeState({
      landMagicZone: land,
      players: {
        p1: makeBlankPlayer('p1', 'P1', { avatarZone: [mangoAv], magicZone: [tree1, tree2, tree3], hell: [hellMango] }),
        p2: makeBlankPlayer('p2', 'P2')
      }
    }));
    expect(preventTargeting(s3, 'p2', 'mango-av', 'Magic').prevented).toBe(true);
    expect(preventTargeting(s3, 'p2', 't1', 'Magic').prevented).toBe(true);
    expect(preventTargeting(s3, 'p1', 'mango-av', 'Magic').prevented).toBe(false);
    expect(deriveLegalActivatedAbilities(s3, 'p1', land, 'landMagicZone')[0]?.canActivate).toBe(false);

    // Tier 4 (4 trees): OPT activated ability recovers 1 Mango Plant Avatar from Hell to Magic Zone
    const s4 = recomputeContinuousEffects(makeState({
      landMagicZone: land,
      players: {
        p1: makeBlankPlayer('p1', 'P1', { avatarZone: [mangoAv], magicZone: [tree1, tree2, tree3, tree4], hell: [hellMango] }),
        p2: makeBlankPlayer('p2', 'P2')
      }
    }));
    const ab = deriveLegalActivatedAbilities(s4, 'p1', land, 'landMagicZone')[0];
    expect(ab?.canActivate).toBe(true);
    const act = activateRegisteredCardTextAbility(s4, 'land-1', ab.abilityIndex, { actorId: 'p1' });
    expect(act.ok).toBe(true);
    expect(act.state.pendingHellChoice?.destination).toBe('magicZone');
    const resolved = resolveHellChoice(act.state, 'p1', ['hell-mango'], act.state.pendingHellChoice!.expectedRevision);
    expect(resolved.ok).toBe(true);
    expect(resolved.state.players.p1.magicZone.some(c => c.instanceId === 'hell-mango')).toBe(true);
    // 2nd activation same turn blocked (OPT)
    expect(deriveLegalActivatedAbilities(resolved.state, 'p1', resolved.state.landMagicZone!, 'landMagicZone')[0]?.canActivate).toBe(false);
  });

  it('BT12-046 นักยุทธศาสตร์แห่งภาคีมะม่วง: Juti summons ต้นมะม่วง from Hell with +2 POWER and granted Mango Last Words', () => {
    const strategist = makeInstance(getRealCard('BT12-046'), 'strat-1', 'p1');
    const tree = makeInstance(getRealCard('PRMO-121'), 'tree-hell', 'p1'); // Vanilla base POWER 2

    const base = makeState({
      players: {
        p1: makeBlankPlayer('p1', 'P1', { avatarZone: [strategist], hell: [tree] }),
        p2: makeBlankPlayer('p2', 'P2')
      }
    });

    const juti = executeCardAbility(base, 'p1', strategist, 'SUMMON_JUTI');
    expect(juti.state.pendingHellChoice?.destination).toBe('avatarZone');
    expect(juti.state.pendingHellChoice?.grantPowerBonus).toBe(2);
    expect(juti.state.pendingHellChoice?.grantMangoLastWords).toBe(true);

    const summoned = resolveHellChoice(juti.state, 'p1', ['tree-hell'], juti.state.pendingHellChoice!.expectedRevision);
    expect(summoned.ok).toBe(true);
    const treeOnField = summoned.state.players.p1.avatarZone.find(av => av.instanceId === 'tree-hell');
    expect(treeOnField).toBeDefined();
    expect(calculateNetPower(treeOnField!)).toBe(4); // 2 base + 2 Layer 3 bonus
    expect(treeOnField!.grantedMangoLastWords).toBe(true);

    // Opponent destroys Vanilla ต้นมะม่วง -> granted Mango Last Words moves it to Magic Zone and clears flag
    const destroyed = moveCardBetweenZones(summoned.state, {
      instanceId: 'tree-hell',
      actorId: 'p2',
      destination: 'hell',
      destinationPlayerId: 'p1',
      effectMove: true,
      cause: 'EFFECT'
    });
    const ev = destroyed.state.gameEvents!.at(-1)!.event;
    const afterGranted = destroyed.state.reactionWindow
      ? drainReactionWindow(destroyed.state)
      : resolveTriggeredEvent(destroyed.state, ev).state;
    const inMz = afterGranted.players.p1.magicZone.find(c => c.instanceId === 'tree-hell');
    expect(inMz).toBeDefined();
    expect(inMz?.grantedMangoLastWords).toBeUndefined();
    assertZoneInvariants(afterGranted, 2);
  });

  it('BT12-047 เจ้าความเร็วแห่งภาคีมะม่วง: wakes once per turn on attack when ต้นมะม่วง is in Magic Zone', () => {
    const speedster = makeInstance(getRealCard('BT12-047'), 'speed-1', 'p1');
    const tree = makeInstance(getRealCard('PRMO-121'), 'tree-mz', 'p1');
    const oppAv = makeInstance(getRealCard('PRMO-075'), 'opp-av', 'p2');

    const base = makeState({
      currentPhase: 'BATTLE',
      players: {
        p1: makeBlankPlayer('p1', 'P1', { avatarZone: [speedster], magicZone: [tree] }),
        p2: makeBlankPlayer('p2', 'P2', { avatarZone: [oppAv] })
      }
    });

    const attacked = declareAttack(base, 'speed-1');
    expect(attacked).not.toBeNull();
    expect(attacked!.players.p1.avatarZone[0].isRested).toBe(true);
    const attackEvent = attacked!.gameEvents!.find(({ event }) => event.type === 'ATTACK_DECLARED')!.event;
    const wokeState = attacked!.reactionWindow
      ? drainReactionWindow(attacked!)
      : resolveTriggeredEvent(attacked!, attackEvent).state;
    expect(wokeState.players.p1.avatarZone[0].isRested).toBe(false);

    // 2nd attack trigger same turn does NOT wake again (once per turn)
    const restedAgain: GameState = {
      ...wokeState,
      battleContext: undefined,
      players: {
        ...wokeState.players,
        p1: {
          ...wokeState.players.p1,
          avatarZone: wokeState.players.p1.avatarZone.map(av => ({ ...av, isRested: true }))
        }
      }
    };
    const secondTrigger = resolveTriggeredEvent(restedAgain, {
      type: 'ATTACK_DECLARED',
      attackerId: 'speed-1',
      playerId: 'p1',
      eventId: 'second-attack-same-turn'
    });
    expect(secondTrigger.state.players.p1.avatarZone[0].isRested).toBe(true);
  });

  it('CC01-050 SD Plaza สายเหนือเก่า: Option 1 discards hand (Zero-Leak redacted) & scouts 3 to Magic Zone; Option 2 summons awake WITHOUT firing Juti', () => {
    const plaza = makeInstance(getRealCard('CC01-050'), 'plaza-1', 'p1');
    const handCard = makeInstance(getRealCard('ODY1-086'), 'hand-1', 'p1');
    const deckAv = makeInstance(getRealCard('BT10-042'), 'deck-av', 'p1');
    const deckMag = makeInstance(getRealCard('B2SA-008'), 'deck-mag', 'p1');
    const deckMag2 = makeInstance(getRealCard('PRMO-018'), 'deck-mag2', 'p1');
    const mzJutiAv = makeInstance(getRealCard('BT10-040'), 'mz-bt10-040', 'p1');

    const base = makeState({
      landMagicZone: plaza,
      players: {
        p1: makeBlankPlayer('p1', 'P1', {
          hand: [handCard],
          deck: [deckAv, deckMag, deckMag2],
          magicZone: [mzJutiAv]
        }),
        p2: makeBlankPlayer('p2', 'P2')
      }
    });

    const ab = deriveLegalActivatedAbilities(base, 'p1', plaza, 'landMagicZone')[0];
    expect(ab?.canActivate).toBe(true);
    const act = activateRegisteredCardTextAbility(base, 'plaza-1', ab.abilityIndex, { actorId: 'p1' });
    expect(act.ok).toBe(true);
    expect(act.state.pendingModalChoice?.kind).toBe('CC01_050_CHOICE');

    // Branch A: Option 1 -> CC01_050_DISCARD_HAND (Zero-Leak check) -> Scout 3 -> Avatar to Magic Zone
    const opt1 = resolveModalChoice(act.state, 'p1', 1, act.state.pendingModalChoice!.expectedRevision);
    expect(opt1.ok).toBe(true);
    expect(opt1.state.pendingModalChoice?.kind).toBe('CC01_050_DISCARD_HAND');
    const redactedForP2 = redactLifeCardsForViewer(opt1.state, 'p2');
    expect(redactedForP2.pendingModalChoice?.optionCardIds).toBeUndefined();
    expect(redactedForP2.pendingModalChoice?.options[0].label).toBe('การ์ดบนมือ (ซ่อน)');
    expect(redactedForP2.pendingModalChoice?.options[0].label).not.toContain(handCard.card.name);

    const discarded = resolveModalChoice(opt1.state, 'p1', 1, opt1.state.pendingModalChoice!.expectedRevision);
    expect(discarded.ok).toBe(true);
    expect(discarded.state.players.p1.hell.some(c => c.instanceId === 'hand-1')).toBe(true);
    expect(discarded.state.pendingDeckChoice?.kind).toBe('SCOUT');
    expect(discarded.state.pendingDeckChoice?.destination).toBe('magicZone');
    expect(discarded.state.pendingDeckChoice?.selectableInstanceIds).toEqual(['deck-av']);
    const scouted = resolveDeckChoice(
      discarded.state,
      'p1',
      ['deck-av'],
      discarded.state.pendingDeckChoice!.expectedRevision
    );
    expect(scouted.ok).toBe(true);
    expect(scouted.state.players.p1.magicZone.some(c => c.instanceId === 'deck-av')).toBe(true);
    assertZoneInvariants(scouted.state, 6);

    // Branch B: Option 2 -> CC01_050_SUMMON_MAGIC_ZONE -> summons BT10-040 awake WITHOUT paidCost (so Juti does NOT fire!)
    const opt2 = resolveModalChoice(act.state, 'p1', 2, act.state.pendingModalChoice!.expectedRevision);
    expect(opt2.ok).toBe(true);
    expect(opt2.state.pendingModalChoice?.kind).toBe('CC01_050_SUMMON_MAGIC_ZONE');
    const prevEvents = opt2.state.gameEvents?.length ?? 0;
    const summoned = resolveModalChoice(opt2.state, 'p1', 1, opt2.state.pendingModalChoice!.expectedRevision);
    expect(summoned.ok).toBe(true);
    expect(summoned.state.players.p1.avatarZone.some(c => c.instanceId === 'mz-bt10-040' && !c.isRested)).toBe(true);
    const summonEvent = (summoned.state.gameEvents ?? []).slice(prevEvents).find(({ event }) => event.type === 'AVATAR_SUMMONED')?.event;
    expect(summonEvent?.type).toBe('AVATAR_SUMMONED');
    if (summonEvent?.type === 'AVATAR_SUMMONED') {
      expect(summonEvent.paidCost).not.toBe(true);
      const afterTrigger = resolveTriggeredEvent(summoned.state, summonEvent);
      expect(afterTrigger.resolved).toHaveLength(0);
      expect(afterTrigger.state.pendingDeckChoice).toBeUndefined();
    }
  });

  it('CC03-021 จักรพรรดิมังกรแห่งภาคีมะม่วง: counts as Dragon across zones, summons from hand by sending 2 Magic Zone Mango Plants, and sends self to Hell if 0 remain', () => {
    const dragon = makeInstance(getRealCard('CC03-021'), 'dragon-1', 'p1');
    expect(calculateEffectiveSymbol(dragon)).toContain('มังกร');
    expect(calculateEffectiveSymbol(dragon)).toContain('ต้นไม้');

    const mz1 = makeInstance(getRealCard('PRMO-121'), 'mz-1', 'p1');
    const mz2 = makeInstance(getRealCard('BT10-042'), 'mz-2', 'p1');
    const mz3 = makeInstance(getRealCard('BT10-041'), 'mz-3', 'p1');

    // With 3 in Magic Zone -> sending 2 leaves 1 -> Dragon stays on Avatar Zone
    const stateWith3 = makeState({
      players: {
        p1: makeBlankPlayer('p1', 'P1', { hand: [dragon], magicZone: [mz1, mz2, mz3] }),
        p2: makeBlankPlayer('p2', 'P2')
      }
    });
    const ab3 = deriveLegalActivatedAbilities(stateWith3, 'p1', dragon, 'hand')[0];
    expect(ab3?.canActivate).toBe(true);
    expect(ab3?.costSpec?.kind).toBe('send_magic_zone_to_hell');
    expect(ab3?.costSpec?.minCount).toBe(2);
    const res3 = activateRegisteredCardTextAbility(stateWith3, 'dragon-1', ab3.abilityIndex, {
      actorId: 'p1',
      costInstanceIds: ['mz-1', 'mz-2']
    });
    expect(res3.ok).toBe(true);
    expect(res3.state.players.p1.avatarZone.some(c => c.instanceId === 'dragon-1')).toBe(true);
    expect(res3.state.players.p1.magicZone.map(c => c.instanceId)).toEqual(['mz-3']);

    // Removing the last Mango Plant from Magic Zone immediately sends CC03-021 to Hell!
    const removeLast = moveCardBetweenZones(res3.state, {
      instanceId: 'mz-3',
      actorId: 'p2',
      destination: 'hell',
      destinationPlayerId: 'p1',
      effectMove: true
    });
    const afterRecompute = recomputeContinuousEffects(removeLast.state);
    expect(afterRecompute.players.p1.avatarZone.some(c => c.instanceId === 'dragon-1')).toBe(false);
    expect(afterRecompute.players.p1.hell.some(c => c.instanceId === 'dragon-1')).toBe(true);
    assertZoneInvariants(afterRecompute, 4);
  });

  it('PRMO-140 มาโกะ มารดาแห่งภาคีมะม่วง: Magic Zone 5-card summon fires Juti, unique-name Hell choice rejects duplicates, +N POWER per ต้นมะม่วง, and OPT Magic Zone Juti summon', () => {
    const mako = makeInstance(getRealCard('PRMO-140'), 'mako-1', 'p1');
    const mzCards = [
      makeInstance(getRealCard('PRMO-121'), 'm1', 'p1'),
      makeInstance(getRealCard('PRMO-121'), 'm2', 'p1'),
      makeInstance(getRealCard('BT10-042'), 'm3', 'p1'),
      makeInstance(getRealCard('BT10-041'), 'm4', 'p1'),
      makeInstance(getRealCard('BT12-047'), 'm5', 'p1'),
      makeInstance(getRealCard('PRMO-153-A'), 'duke-mz', 'p1')
    ];
    const oppCost3 = makeInstance(getRealCard('PRMO-075'), 'opp-c3', 'p2');

    const base = makeState({
      players: {
        p1: makeBlankPlayer('p1', 'P1', { magicZone: [mako, ...mzCards] }),
        p2: makeBlankPlayer('p2', 'P2', { avatarZone: [oppCost3] })
      }
    });

    // Activate PRMO-140 from Magic Zone sending 5 others to Hell
    const mzAb = deriveLegalActivatedAbilities(base, 'p1', mako, 'magicZone')[0];
    expect(mzAb?.canActivate).toBe(true);
    expect(mzAb?.costSpec?.minCount).toBe(5);
    const prevEventCount = base.gameEvents?.length ?? 0;
    const summoned = activateRegisteredCardTextAbility(base, 'mako-1', mzAb.abilityIndex, {
      actorId: 'p1',
      costInstanceIds: ['m1', 'm2', 'm3', 'm4', 'm5']
    });
    expect(summoned.ok).toBe(true);
    expect(summoned.state.players.p1.avatarZone.some(c => c.instanceId === 'mako-1')).toBe(true);

    // Confirm paidCost: true emitted AVATAR_SUMMONED and fires PRMO-140 Juti
    const summonEv = (summoned.state.gameEvents ?? []).slice(prevEventCount).find(({ event }) => event.type === 'AVATAR_SUMMONED')?.event;
    expect(summonEv?.type).toBe('AVATAR_SUMMONED');
    if (summonEv?.type === 'AVATAR_SUMMONED') {
      expect(summonEv.paidCost).toBe(true);
    }
    const jutiState = summoned.state.reactionWindow
      ? drainReactionWindow(summoned.state)
      : resolveTriggeredEvent(summoned.state, summonEv!).state;
    expect(jutiState.pendingHellChoice?.uniqueNamesOnly).toBe(true);
    expect(jutiState.pendingHellChoice?.destination).toBe('magicZone');

    // Negative: selecting 2 copies of "ต้นมะม่วง" (m1 & m2) MUST be rejected!
    const dupReject = resolveHellChoice(
      jutiState,
      'p1',
      ['m1', 'm2'],
      jutiState.pendingHellChoice!.expectedRevision
    );
    expect(dupReject.ok).toBe(false);

    // Positive: selecting 3 distinct names (m1 ต้นมะม่วง, m3 ผู้พิทักษ์, m4 นักรบทอง) succeeds
    const uniqueOk = resolveHellChoice(
      jutiState,
      'p1',
      ['m1', 'm3', 'm4'],
      jutiState.pendingHellChoice!.expectedRevision
    );
    expect(uniqueOk.ok).toBe(true);
    // PRMO-140 base POWER 6 + 1 ต้นมะม่วง in Magic Zone = 7
    const makoOnField = uniqueOk.state.players.p1.avatarZone.find(c => c.instanceId === 'mako-1')!;
    expect(calculateNetPower(makoOnField)).toBe(7);

    // OPT Avatar Zone ability: summon PRMO-153-A ("ดยุกแห่งภาคีมะม่วง") from Magic Zone with paidCost: true -> fires PRMO-153 Juti!
    const fieldAb = deriveLegalActivatedAbilities(uniqueOk.state, 'p1', makoOnField, 'avatarZone')[0];
    expect(fieldAb?.canActivate).toBe(true);
    expect(fieldAb?.targetSpec?.kind).toBe('magic_zone_mango');
    const preDukeEvents = uniqueOk.state.gameEvents?.length ?? 0;
    const dukeSummoned = activateRegisteredCardTextAbility(uniqueOk.state, 'mako-1', fieldAb.abilityIndex, {
      actorId: 'p1',
      targetInstanceIds: ['duke-mz']
    });
    expect(dukeSummoned.ok).toBe(true);
    expect(dukeSummoned.state.players.p1.avatarZone.some(c => c.instanceId === 'duke-mz')).toBe(true);
    const dukeEv = (dukeSummoned.state.gameEvents ?? []).slice(preDukeEvents).find(({ event }) => event.type === 'AVATAR_SUMMONED')?.event;
    expect(dukeEv?.type).toBe('AVATAR_SUMMONED');
    if (dukeEv?.type === 'AVATAR_SUMMONED') {
      expect(dukeEv.paidCost).toBe(true);
    }
    const dukeJutiState = dukeSummoned.state.reactionWindow
      ? drainReactionWindow(dukeSummoned.state)
      : resolveTriggeredEvent(dukeSummoned.state, dukeEv!).state;
    expect(dukeJutiState.pendingModalChoice?.kind).toBe('PRMO_153_TARGET');
    // 1 ต้นมะม่วง -> maxCost = 2 + 1 = 3 -> opp-c3 (Cost 3) is eligible!
    const dukeResolved = resolveModalChoice(
      dukeJutiState,
      'p1',
      1,
      dukeJutiState.pendingModalChoice!.expectedRevision
    );
    expect(dukeResolved.ok).toBe(true);
    expect(dukeResolved.state.players.p2.hell.some(c => c.instanceId === 'opp-c3')).toBe(true);
    assertZoneInvariants(dukeResolved.state, 8);
  });

  it('PRMO-153-A / PRMO-153-B ดยุกแห่งภาคีมะม่วง: enforces dynamic Cost <= 2 + ต้นมะม่วง threshold', () => {
    const dukeB = makeInstance(getRealCard('PRMO-153-B'), 'duke-b', 'p1');
    const t1 = makeInstance(getRealCard('PRMO-121'), 't1', 'p1');
    const t2 = makeInstance(getRealCard('PRMO-121'), 't2', 'p1');
    const oppCost4 = makeInstance(getRealCard('PRMO-121'), 'opp-c4', 'p2'); // Cost 4
    const oppCost5 = makeInstance(getRealCard('BT10-040'), 'opp-c5', 'p2'); // Cost 5

    const base = makeState({
      players: {
        p1: makeBlankPlayer('p1', 'P1', { avatarZone: [dukeB], magicZone: [t1, t2] }),
        p2: makeBlankPlayer('p2', 'P2', { avatarZone: [oppCost4, oppCost5] })
      }
    });

    const juti = executeCardAbility(base, 'p1', dukeB, 'SUMMON_JUTI');
    expect(juti.state.pendingModalChoice?.kind).toBe('PRMO_153_TARGET');
    expect(Object.values(juti.state.pendingModalChoice?.optionCardIds ?? {})).toEqual(['opp-c4']);
    expect(Object.values(juti.state.pendingModalChoice?.optionCardIds ?? {})).not.toContain('opp-c5');

    const resolved = resolveModalChoice(juti.state, 'p1', 1, juti.state.pendingModalChoice!.expectedRevision);
    expect(resolved.ok).toBe(true);
    expect(resolved.state.players.p2.hell.some(c => c.instanceId === 'opp-c4')).toBe(true);
    expect(resolved.state.players.p2.avatarZone.some(c => c.instanceId === 'opp-c5')).toBe(true);
  });

  it('AI Opponent never stalls on uniqueNamesOnly Hell choices or any of the 5 new Phase 13.5 modal choices', () => {
    const t1 = makeInstance(getRealCard('PRMO-121'), 'ai-t1', 'p2');
    const t2 = makeInstance(getRealCard('PRMO-121'), 'ai-t2', 'p2');
    const g1 = makeInstance(getRealCard('BT10-042'), 'ai-g1', 'p2');
    const handCard = makeInstance(getRealCard('ODY1-086'), 'ai-h1', 'p2');
    const deckCard = makeInstance(getRealCard('BT10-041'), 'ai-d1', 'p2');
    const oppAv = makeInstance(getRealCard('PRMO-075'), 'p1-av', 'p1');

    // 1. AI resolves uniqueNamesOnly Hell choice (two duplicate ต้นมะม่วง + one distinct ผู้พิทักษ์) without rejecting
    const aiHellState = makeState({
      currentTurnPlayerIndex: 1,
      players: {
        p1: makeBlankPlayer('p1', 'P1', { avatarZone: [oppAv] }),
        p2: makeBlankPlayer('p2', 'AI', { isAi: true, hell: [t1, t2, g1], hand: [handCard], deck: [deckCard] })
      },
      pendingHellChoice: {
        effectKind: 'recover_from_hell',
        playerId: 'p2',
        actorId: 'p2',
        authorizedViewerId: 'p2',
        candidateInstanceIds: ['ai-t1', 'ai-t2', 'ai-g1'],
        minSelect: 0,
        maxSelect: 2,
        uniqueNamesOnly: true,
        cardType: 'Avatar',
        names: [{ value: 'มะม่วง', matching: 'DELIMITED_WORD_SEQUENCE' }],
        symbol: 'ต้นไม้',
        destination: 'magicZone',
        destinationPlayerId: 'p2',
        expectedRevision: 1
      }
    });
    const afterAiHell = runAiTurnStep(aiHellState, 'p2');
    expect(afterAiHell.kind).toBe('APPLIED');
    expect(afterAiHell.state.pendingHellChoice).toBeUndefined();
    expect(afterAiHell.state.players.p2.magicZone.length).toBe(2);

    // 2. AI resolves PRMO_153_TARGET modal cleanly
    const aiPrmo153State = makeState({
      currentTurnPlayerIndex: 1,
      players: {
        p1: makeBlankPlayer('p1', 'P1', { avatarZone: [oppAv] }),
        p2: makeBlankPlayer('p2', 'AI', { isAi: true })
      },
      pendingModalChoice: {
        kind: 'PRMO_153_TARGET',
        playerId: 'p2',
        actorId: 'p2',
        authorizedViewerId: 'p2',
        sourceCardName: 'ดยุกแห่งภาคีมะม่วง',
        promptLabel: 'เลือกทำลาย Avatar ฝ่ายตรงข้าม',
        options: [{ index: 1, label: 'แมลงปอแจ๊ค', legal: true }],
        optionCardIds: { 1: 'p1-av' },
        expectedRevision: 1
      }
    });
    const afterAiPrmo = runAiTurnStep(aiPrmo153State, 'p2');
    expect(afterAiPrmo.kind).toBe('APPLIED');
    expect(afterAiPrmo.state.pendingModalChoice).toBeUndefined();
    expect(afterAiPrmo.state.players.p1.hell.some(c => c.instanceId === 'p1-av')).toBe(true);

    // 3. AI resolves CC01_050_CHOICE -> CC01_050_DISCARD_HAND -> Scout cleanly
    const aiCc01State = makeState({
      currentTurnPlayerIndex: 1,
      players: {
        p1: makeBlankPlayer('p1', 'P1'),
        p2: makeBlankPlayer('p2', 'AI', { isAi: true, hand: [handCard], deck: [deckCard] })
      },
      pendingModalChoice: {
        kind: 'CC01_050_CHOICE',
        playerId: 'p2',
        actorId: 'p2',
        authorizedViewerId: 'p2',
        sourceCardName: 'SD Plaza สายเหนือเก่า',
        promptLabel: 'เลือกความสามารถ',
        options: [
          { index: 1, label: 'ทิ้งการ์ด 1 ใบ สอดแนม 3', legal: true },
          { index: 2, label: 'อัญเชิญจาก Magic Zone', legal: false }
        ],
        expectedRevision: 1
      }
    });
    const step1 = runAiTurnStep(aiCc01State, 'p2');
    expect(step1.kind).toBe('APPLIED');
    expect(step1.state.pendingModalChoice?.kind).toBe('CC01_050_DISCARD_HAND');
    const step2 = runAiTurnStep(step1.state, 'p2');
    expect(step2.kind).toBe('APPLIED');
    expect(step2.state.pendingDeckChoice?.kind).toBe('SCOUT');
    const step3 = runAiTurnStep(step2.state, 'p2');
    expect(step3.kind).toBe('APPLIED');
    expect(step3.state.pendingDeckChoice).toBeUndefined();
    expect(step3.state.players.p2.magicZone.some(c => c.instanceId === 'ai-d1')).toBe(true);
  });

  it('Combat destruction attributes opposing combatant so Mango Last Words fires on combat death', () => {
    const mango = makeInstance(getRealCard('BT10-042'), 'mango-def', 'p1'); // POWER 1
    const bigAttacker = makeInstance(getRealCard('PRMO-075'), 'big-att', 'p2'); // POWER 2

    let state = makeState({
      currentTurnPlayerIndex: 1,
      currentPhase: 'BATTLE',
      players: {
        p1: makeBlankPlayer('p1', 'P1', { avatarZone: [mango] }),
        p2: makeBlankPlayer('p2', 'P2', { avatarZone: [bigAttacker] })
      }
    });

    const declared = declareAttack(state, 'big-att')!;
    const confirmed = confirmAttackTarget(declared, { type: 'AVATAR', playerId: 'p1', instanceId: 'mango-def' });
    expect(confirmed.ok).toBe(true);
    if (!confirmed.ok) return;
    const prevEvents = confirmed.state.gameEvents?.length ?? 0;
    const resolved = resolveDeclaredBattle(confirmed.state);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    const destroyedEv = (resolved.state.gameEvents ?? [])
      .slice(prevEvents)
      .find(({ event }) => event.type === 'AVATAR_DESTROYED' && event.instanceId === 'mango-def')?.event;
    expect(destroyedEv?.type).toBe('AVATAR_DESTROYED');
    if (destroyedEv?.type === 'AVATAR_DESTROYED') {
      expect(destroyedEv.actorId).toBe('p2');
      const trig = dispatchTriggersForEvent(resolved.state, destroyedEv);
      let cur = trig;
      for (let i = 0; i < 4 && cur.reactionWindow; i += 1) {
        const p = passReactionPriority(cur, cur.reactionWindow.priorityPlayerId);
        if (p.ok) cur = p.state;
      }
      expect(cur.players.p1.magicZone.some(c => c.instanceId === 'mango-def')).toBe(true);
    }
  });
});
