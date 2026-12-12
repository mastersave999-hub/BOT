import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Card, CardInstance, GameState, PlayerState } from '../src/engine/types';
import { avatarHasKeyword } from '../src/engine/abilityEngine';
import { runAiTurnStep } from '../src/engine/ai/aiDriver';
import { getVerifiedStaticAst } from '../src/engine/ai/verifiedStaticAsts';
import { activateRegisteredCardTextAbility } from '../src/engine/cardTextAdapter';
import { declareAttack, resolveDeclaredBattle } from '../src/engine/combatKeywords';
import { recomputeContinuousEffects } from '../src/engine/continuousEffects';
import { resolveDeckChoice } from '../src/engine/deckOperations';
import { resolveEffectPlan } from '../src/engine/effectResolver';
import {
  applySummonCostHooks,
  moveCardBetweenZones,
  validateGameState
} from '../src/engine/gameRules';
import { canPayCost, getGemPaymentCardUnavailableReason, validateGemPayment } from '../src/engine/gemPayment';
import { resolveHellChoice } from '../src/engine/hellChoice';
import { classifyCard } from '../src/engine/hybridMode';
import {
  ALL_AVATAR_COLORS,
  avatarHasColor,
  calculateLayer0BasePower,
  calculateNetPower,
  getEffectiveColors
} from '../src/engine/layers';
import { deriveLegalActivatedAbilities } from '../src/engine/legalActions';
import { redactLifeCardsForViewer } from '../src/engine/multiplayer';
import { passReactionPriority } from '../src/engine/reactionEngine';
import { resolveDestructionReplacement } from '../src/engine/replacement';
import { finishEndPhaseTurn, transitionGamePhase } from '../src/engine/turnEngine';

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
    id: 'test-naga-deck-batch',
    mode: 'DUEL',
    playerOrder: ['p1', 'p2'],
    currentTurnPlayerIndex: 0,
    currentPhase: 'MAIN',
    turnNumber: 2,
    roundNumber: 1,
    players: {
      p1: { ...makeBlankPlayer('p1', 0), ...p1 },
      p2: { ...makeBlankPlayer('p2', 1), ...p2 }
    },
    eventLog: [],
    gameEvents: [],
    stateRevision: 1,
    processedCommandIds: [],
    ...overrides
  };
  return recomputeContinuousEffects(base);
}

function drainReactionWindow(state: GameState): GameState {
  let cur = state;
  for (let i = 0; i < 6 && cur.reactionWindow; i += 1) {
    const res = passReactionPriority(cur, cur.reactionWindow.priorityPlayerId);
    if (!res.ok) break;
    cur = res.state;
  }
  return cur;
}

function isAutoCard(card: Card): boolean {
  return classifyCard(card).status === 'VERIFIED_WORKING' || getVerifiedStaticAst(card) !== null;
}

describe('Naga Deck ("# เจ้าเชื่อเรื่องพญานาคบ่") 50+5 — Full AUTO Classification Audit', () => {
  const NAGA_DECK_MAIN_IDS = [
    'CC01-002',
    'BT06-004',
    'BT07-001',
    'BT06-001',
    'BT06-002',
    'BT05-016',
    'BT07-006',
    'BT05-008',
    'BT04-046',
    'SD07-019',
    'BT01-042',
    'BT02-008',
    'BT02-054',
    'BT04-001',
    'CC01-048'
  ] as const;

  const NAGA_DECK_LIFE_IDS = [
    'BT05-071',
    'BT05-073',
    'BT07-074',
    'BT07-075',
    'SD01-021'
  ] as const;

  const NEWLY_UPGRADED_IDS = [
    'CC01-002',
    'BT06-004',
    'BT07-001',
    'BT06-001',
    'BT06-002',
    'BT05-016',
    'BT07-006',
    'BT05-008',
    'BT04-001'
  ] as const;

  it('classifies EVERY card and EVERY print variant in the 50+5 Naga Deck as AUTO (0 MANUAL remaining)', () => {
    const allIds = [...NAGA_DECK_MAIN_IDS, ...NAGA_DECK_LIFE_IDS];
    for (const printId of allIds) {
      const variants = REAL_CARD_DB.filter(c => c.printId === printId);
      expect(variants.length, `Expected at least 1 entry for ${printId}`).toBeGreaterThan(0);
      for (const variant of variants) {
        const cls = classifyCard(variant);
        expect(
          isAutoCard(variant),
          `${variant.printId} (${variant.rarity} ${variant.name}) should be AUTO, got ${cls.status}: ${cls.reason ?? ''}`
        ).toBe(true);
        if ((NEWLY_UPGRADED_IDS as readonly string[]).includes(printId)) {
          expect(
            cls.status,
            `${variant.printId} (${variant.rarity}) should be VERIFIED_WORKING`
          ).toBe('VERIFIED_WORKING');
        }
      }
    }
  });

  it('keeps AUTO classification for synthetic variant printId suffixes (-SCR, -UR, -SR, -R, -C)', () => {
    const variantCases: Array<[string, string]> = [
      ['CC01-002', 'CC01-002-SCR'],
      ['BT06-004', 'BT06-004-SCR'],
      ['BT07-001', 'BT07-001-SCR'],
      ['BT04-001', 'BT04-001-SCR'],
      ['BT04-001', 'BT04-001-UR'],
      ['BT01-042', 'BT01-042-UR'],
      ['BT02-008', 'BT02-008-UR'],
      ['BT02-054', 'BT02-054-SR'],
      ['CC01-048', 'CC01-048-SR']
    ];
    for (const [baseId, syntheticId] of variantCases) {
      const card = { ...getRealCard(baseId), printId: syntheticId };
      expect(isAutoCard(card), `${syntheticId} must classify as AUTO`).toBe(true);
    }
  });
});

describe('CC01-002 พระนารายณ์ เทพผู้พิทักษ์ (SR & SCR)', () => {
  it('has โล่มนุษย์ + เตะไข่, halves base POWER 8 -> 4 once per summon instead of destruction (combat & effect), then dies on 2nd destruction', () => {
    const narai = makeInstance('CC01-002', 'cc01-002-scr', 'p1', {
      card: { ...getRealCard('CC01-002', 'SCR'), printId: 'CC01-002-SCR' }
    }, 'SCR');
    expect(avatarHasKeyword(narai, 'โล่มนุษย์')).toBe(true);
    expect(avatarHasKeyword(narai, 'เตะไข่')).toBe(true);
    expect(calculateLayer0BasePower(narai)).toBe(8);
    expect(calculateNetPower(narai)).toBe(8);

    const state = makeState({ avatarZone: [narai] });

    // 1st destruction via effect -> opens pendingDestructionReplacement with HALVE_BASE_POWER_REPLACEMENT
    const destroy1 = resolveEffectPlan(state, {
      actorId: 'p2',
      effects: [{ kind: 'destroy_avatar', targetId: narai.instanceId }]
    });
    expect(destroy1.ok).toBe(true);
    expect(destroy1.state.pendingDestructionReplacement).toBeDefined();
    expect(destroy1.state.pendingDestructionReplacement?.candidates[0].action).toBe('HALVE_BASE_POWER_REPLACEMENT');

    // Accept replacement -> stays on Avatar Zone, base POWER halved 8 -> 4, tracker marked used
    const replaced = resolveDestructionReplacement(destroy1.state, 'p1', {
      accept: true,
      substituteInstanceId: narai.instanceId
    });
    expect(replaced.ok).toBe(true);
    const survived = replaced.state.players.p1.avatarZone.find(c => c.instanceId === narai.instanceId);
    expect(survived).toBeDefined();
    expect(survived?.usedDestructionReplacementOncePerSummon).toBe(true);
    expect(calculateLayer0BasePower(survived!)).toBe(4);
    expect(calculateNetPower(survived!)).toBe(4);
    expect(validateGameState(replaced.state)).toBeNull();

    // 2nd destruction on same summon -> no replacement candidate, sent directly to Hell
    const destroy2 = resolveEffectPlan(replaced.state, {
      actorId: 'p2',
      effects: [{ kind: 'destroy_avatar', targetId: narai.instanceId }]
    });
    expect(destroy2.ok).toBe(true);
    expect(destroy2.state.pendingDestructionReplacement).toBeUndefined();
    expect(destroy2.state.players.p1.avatarZone).toHaveLength(0);
    expect(destroy2.state.players.p1.hell.some(c => c.instanceId === narai.instanceId)).toBe(true);

    // Re-summoning resets usedDestructionReplacementOncePerSummon
    const reSummoned = moveCardBetweenZones(destroy2.state, {
      instanceId: narai.instanceId,
      actorId: 'p1',
      destination: 'avatarZone',
      destinationPlayerId: 'p1',
      effectMove: true
    });
    expect(reSummoned.ok).toBe(true);
    const freshNarai = reSummoned.state.players.p1.avatarZone.find(c => c.instanceId === narai.instanceId)!;
    expect(freshNarai.usedDestructionReplacementOncePerSummon).toBeUndefined();
    expect(calculateLayer0BasePower(freshNarai)).toBe(8);
  });

  it('triggers destruction replacement in combat and AI deterministically accepts HALVE_BASE_POWER_REPLACEMENT', () => {
    const narai = makeInstance('CC01-002', 'ai-narai', 'p2');
    const strongAttacker = makeInstance('BT06-004', 'p1-ananta', 'p1', {
      layerModifiers: [{ layer: 1, powerMod: 3, sourceCardId: 'test-buff', expiresAt: 'END_OF_TURN' }]
    }); // POWER 10 > 8
    const state = makeState(
      { avatarZone: [strongAttacker] },
      { avatarZone: [narai] },
      { currentPhase: 'BATTLE' }
    );
    const declared = declareAttack(state, strongAttacker.instanceId, {
      type: 'AVATAR',
      instanceId: narai.instanceId,
      playerId: 'p2'
    });
    expect(declared).not.toBeNull();
    const afterReact = drainReactionWindow(declared!);
    const resolved = resolveDeclaredBattle(afterReact);
    expect(resolved.ok).toBe(true);
    expect(resolved.state.pendingDestructionReplacement?.decisionPlayerId).toBe('p2');
    expect(resolved.state.pendingDestructionReplacement?.candidates[0].action).toBe('HALVE_BASE_POWER_REPLACEMENT');

    // AI accepts replacement cleanly without softlocking
    const aiStep = runAiTurnStep(resolved.state, 'p2');
    expect(aiStep.kind).toBe('APPLIED');
    expect(aiStep.state.pendingDestructionReplacement).toBeUndefined();
    const aiNarai = aiStep.state.players.p2.avatarZone.find(c => c.instanceId === narai.instanceId);
    expect(aiNarai).toBeDefined();
    expect(calculateNetPower(aiNarai!)).toBe(4);
  });

  it('cannot use destruction replacement when abilities are blanked', () => {
    const narai = makeInstance('CC01-002', 'blanked-narai', 'p1', {
      abilitiesBlankedUntilTurnNumber: 2
    });
    const state = makeState({ avatarZone: [narai] });
    const destroyRes = resolveEffectPlan(state, {
      actorId: 'p2',
      effects: [{ kind: 'destroy_avatar', targetId: narai.instanceId }]
    });
    expect(destroyRes.ok).toBe(true);
    expect(destroyRes.state.pendingDestructionReplacement).toBeUndefined();
    expect(destroyRes.state.players.p1.hell.some(c => c.instanceId === narai.instanceId)).toBe(true);
  });
});

describe('BT06-004 อนันต์ ราชาแห่งนาค (UR & SCR, Only #1)', () => {
  it('matches POWER of all other Avatar "นาค" {สัตว์มหัศจรรย์/สัตว์วิเศษ} to exact current POWER (even under SD07-019 aura) until EOT', () => {
    const ananta = makeInstance('BT06-004', 'ananta-scr', 'p1', {
      card: { ...getRealCard('BT06-004', 'SCR'), printId: 'BT06-004-SCR' }
    }, 'SCR'); // Base 7
    const wirun = makeInstance('BT06-001', 'wirun-1', 'p1'); // นาค สัตว์วิเศษ Base 4
    const chappaya = makeInstance('BT06-002', 'chappaya-1', 'p1'); // นาค สัตว์วิเศษ Base 3
    const columbus = makeInstance('BT05-016', 'columbus-1', 'p1'); // ต่างชาติ (all colors -> satisfies SD07-019 4 colors!)
    const luoyang = makeInstance('SD07-019', 'luoyang-land', 'p1'); // +2 POWER to all own Avatars when >= 4 distinct colors

    let state = makeState(
      { avatarZone: [ananta, wirun, chappaya, columbus] },
      {},
      { landMagicZone: luoyang }
    );
    // With SD07-019 + BT05-016 (all 4 colors): Ananta = 7 + 2 = 9, Wirun = 4 + 2 = 6, Chappaya = 3 + 2 = 5, Columbus = 4 + 2 = 6
    expect(calculateNetPower(state.players.p1.avatarZone[0])).toBe(9);
    expect(calculateNetPower(state.players.p1.avatarZone[1])).toBe(6);
    expect(calculateNetPower(state.players.p1.avatarZone[2])).toBe(5);

    const legal = deriveLegalActivatedAbilities(state, 'p1', state.players.p1.avatarZone[0], 'avatarZone');
    expect(legal).toHaveLength(1);
    expect(legal[0].canActivate).toBe(true);

    const activated = activateRegisteredCardTextAbility(state, ananta.instanceId, 0, { actorId: 'p1' });
    expect(activated.ok).toBe(true);
    state = activated.state;

    // Both Naga allies MUST have POWER = EXACTLY 9 (not 9 + 2 = 11!)
    const nextAnanta = state.players.p1.avatarZone.find(c => c.instanceId === ananta.instanceId)!;
    const nextWirun = state.players.p1.avatarZone.find(c => c.instanceId === wirun.instanceId)!;
    const nextChappaya = state.players.p1.avatarZone.find(c => c.instanceId === chappaya.instanceId)!;
    const nextColumbus = state.players.p1.avatarZone.find(c => c.instanceId === columbus.instanceId)!;
    expect(calculateNetPower(nextAnanta)).toBe(9);
    expect(calculateNetPower(nextWirun)).toBe(9);
    expect(calculateNetPower(nextChappaya)).toBe(9);
    expect(calculateNetPower(nextColumbus)).toBe(6); // Non-Naga untouched

    // Once-per-turn lock prevents second activation this turn
    const legalAfter = deriveLegalActivatedAbilities(state, 'p1', nextAnanta, 'avatarZone');
    expect(legalAfter[0].canActivate).toBe(false);
    expect(legalAfter[0].usedThisTurn).toBe(true);

    // Expires at End Phase
    const ended = finishEndPhaseTurn(transitionGamePhase(state, 'p1', 'END'));
    const wirunAfterEnd = ended.players.p1.avatarZone.find(c => c.instanceId === wirun.instanceId)!;
    expect(calculateNetPower(wirunAfterEnd)).toBe(6); // Back to 4 + 2 (SD07-019)
  });

  it('blocks activation when there are 0 other Avatar "นาค" allies', () => {
    const ananta = makeInstance('BT06-004', 'solo-ananta', 'p1');
    const columbus = makeInstance('BT05-016', 'ally-columbus', 'p1');
    const state = makeState({ avatarZone: [ananta, columbus] });
    const legal = deriveLegalActivatedAbilities(state, 'p1', state.players.p1.avatarZone[0], 'avatarZone');
    expect(legal).toHaveLength(1);
    expect(legal[0].canActivate).toBe(false);
  });

  it('auto-flips 1 opponent LIFE Card when attacking and destroying an opponent Avatar in battle (but NOT when defending)', () => {
    const ananta = makeInstance('BT06-004', 'ananta-atk', 'p1'); // POWER 7
    const weakDef = makeInstance('BT05-016', 'p2-def', 'p2'); // POWER 4
    const p2Life1 = makeInstance('BT07-075', 'p2-life-1', 'p2', { isFaceUp: false });
    const p2Life2 = makeInstance('SD01-021', 'p2-life-2', 'p2', { isFaceUp: false });

    const state = makeState(
      { avatarZone: [ananta] },
      { avatarZone: [weakDef], lifeDeck: [p2Life1, p2Life2] },
      { currentPhase: 'BATTLE' }
    );
    const declared = declareAttack(state, ananta.instanceId, {
      type: 'AVATAR',
      instanceId: weakDef.instanceId,
      playerId: 'p2'
    });
    expect(declared).not.toBeNull();
    const resolved = resolveDeclaredBattle(drainReactionWindow(declared!));
    expect(resolved.ok).toBe(true);
    expect(resolved.state.players.p2.hell.some(c => c.instanceId === weakDef.instanceId)).toBe(true);
    expect(resolved.state.players.p2.lifeDeck[0].isFaceUp).toBe(true);
    expect(resolved.state.players.p2.lifeDeck[1].isFaceUp).toBe(false);
    expect(resolved.state.players.p2.pendingLifeEffects).toContain(p2Life1.instanceId);

    // Defending Ananta destroying a weaker attacker must NOT flip opponent's LIFE Card
    const p1WeakAtk = makeInstance('BT05-016', 'p1-weak', 'p1');
    const p2DefAnanta = makeInstance('BT06-004', 'p2-ananta', 'p2');
    const p1Life = makeInstance('BT07-075', 'p1-life-1', 'p1', { isFaceUp: false });
    const defState = makeState(
      { avatarZone: [p1WeakAtk], lifeDeck: [p1Life] },
      { avatarZone: [p2DefAnanta] },
      { currentPhase: 'BATTLE' }
    );
    const dec2 = declareAttack(defState, p1WeakAtk.instanceId, {
      type: 'AVATAR',
      instanceId: p2DefAnanta.instanceId,
      playerId: 'p2'
    });
    expect(dec2).not.toBeNull();
    const res2 = resolveDeclaredBattle(drainReactionWindow(dec2!));
    expect(res2.ok).toBe(true);
    expect(res2.state.players.p1.hell.some(c => c.instanceId === p1WeakAtk.instanceId)).toBe(true);
    expect(res2.state.players.p1.lifeDeck[0].isFaceUp).toBe(false);
  });
});

describe('BT07-001 วันชัยเปรตรุ่นพ่อ (UR & SCR)', () => {
  it('gains +1 POWER continuously per face-up LIFE Card across BOTH players', () => {
    const wanchai = makeInstance('BT07-001', 'wanchai-scr', 'p1', {
      card: { ...getRealCard('BT07-001', 'SCR'), printId: 'BT07-001-SCR' }
    }, 'SCR'); // Base 1
    const state = makeState(
      {
        avatarZone: [wanchai],
        lifeDeck: [
          makeInstance('BT07-075', 'p1-l1', 'p1', { isFaceUp: true }),
          makeInstance('SD01-021', 'p1-l2', 'p1', { isFaceUp: false })
        ]
      },
      {
        lifeDeck: [
          makeInstance('BT07-075', 'p2-l1', 'p2', { isFaceUp: true }),
          makeInstance('SD01-021', 'p2-l2', 'p2', { isFaceUp: true }),
          makeInstance('BT05-071', 'p2-l3', 'p2', { isFaceUp: false })
        ]
      }
    );
    // 1 base + 3 total face-up LIFE cards (1 own + 2 opp) = 4 POWER
    expect(calculateNetPower(state.players.p1.avatarZone[0])).toBe(4);
  });

  it('once per turn flips own top face-down LIFE Card and immediately activates its "ใน Main Phase ถัดไป" ability in the same turn', () => {
    const wanchai = makeInstance('BT07-001', 'wanchai-1', 'p1');
    const lifeDraw = makeInstance('BT07-075', 'life-draw', 'p1', { isFaceUp: false }); // จั่วการ์ด 1 ใบ
    const lifeScout = makeInstance('BT05-073', 'life-scout', 'p1', { isFaceUp: false }); // สอดแนม 5 ใบ
    const deckCards = [
      makeInstance('BT05-008', 'd1', 'p1'),
      makeInstance('BT05-016', 'd2', 'p1'),
      makeInstance('BT06-001', 'd3', 'p1'),
      makeInstance('BT06-002', 'd4', 'p1'),
      makeInstance('BT07-006', 'd5', 'p1'),
      makeInstance('CC01-048', 'd6', 'p1')
    ];

    const state = makeState({
      avatarZone: [wanchai],
      lifeDeck: [lifeDraw, lifeScout],
      deck: deckCards
    });

    // Multiplayer Zero-Leak: opponent must NOT see face-down LIFE card identity before activation
    const redactedBefore = redactLifeCardsForViewer(state, 'p2');
    expect(redactedBefore.players.p1.lifeDeck[0].card.printId).toBe('hidden-life-card');

    const legal = deriveLegalActivatedAbilities(state, 'p1', state.players.p1.avatarZone[0], 'avatarZone');
    expect(legal).toHaveLength(1);
    expect(legal[0].canActivate).toBe(true);

    // Activate: flips BT07-075 face-up -> immediately draws 1 card -> Wanchai gains +1 POWER (1 -> 2)
    const activated = activateRegisteredCardTextAbility(state, wanchai.instanceId, 0, { actorId: 'p1' });
    expect(activated.ok).toBe(true);
    expect(activated.state.players.p1.lifeDeck[0].isFaceUp).toBe(true);
    expect(activated.state.players.p1.hand).toHaveLength(1);
    expect(activated.state.players.p1.deck).toHaveLength(5);
    expect(calculateNetPower(activated.state.players.p1.avatarZone[0])).toBe(2);

    // Once-per-turn lock blocks second activation
    const legalAfter = deriveLegalActivatedAbilities(activated.state, 'p1', activated.state.players.p1.avatarZone[0], 'avatarZone');
    expect(legalAfter[0].canActivate).toBe(false);

    // Multiplayer Zero-Leak after flip: flipped LIFE card is visible, remaining face-down LIFE card still hidden!
    const redactedAfter = redactLifeCardsForViewer(activated.state, 'p2');
    expect(redactedAfter.players.p1.lifeDeck[0].card.printId).toBe('BT07-075');
    expect(redactedAfter.players.p1.lifeDeck[1].card.printId).toBe('hidden-life-card');
  });

  it('activates BT05-073 (Scout 5), BT05-071 (Hell Normal Magic recovery), and BT07-074 (Static AST Hell Summon) immediately on flip, and blocks when 0 face-down LIFE', () => {
    // 1) BT05-073 (Scout 5) opens pendingDeckChoice immediately
    const wanchai1 = makeInstance('BT07-001', 'w1', 'p1');
    const stateScout = makeState({
      avatarZone: [wanchai1],
      lifeDeck: [makeInstance('BT05-073', 'l-scout', 'p1', { isFaceUp: false })],
      deck: [
        makeInstance('BT05-008', 'sd1', 'p1'),
        makeInstance('BT05-016', 'sd2', 'p1'),
        makeInstance('BT06-001', 'sd3', 'p1'),
        makeInstance('BT06-002', 'sd4', 'p1'),
        makeInstance('BT07-006', 'sd5', 'p1')
      ]
    });
    const resScout = activateRegisteredCardTextAbility(stateScout, wanchai1.instanceId, 0, { actorId: 'p1' });
    expect(resScout.ok).toBe(true);
    expect(resScout.state.players.p1.isCritical).toBe(true); // Last face-down LIFE flipped -> Critical!
    expect(resScout.state.pendingDeckChoice).toBeDefined();
    expect(resScout.state.pendingDeckChoice?.candidateInstanceIds).toHaveLength(5);
    const resolvedDeck = resolveDeckChoice(
      resScout.state,
      'p1',
      ['sd3'],
      resScout.state.pendingDeckChoice!.expectedRevision
    );
    expect(resolvedDeck.ok).toBe(true);
    expect(resolvedDeck.state.players.p1.hand.some(c => c.instanceId === 'sd3')).toBe(true);

    // 2) BT05-071 (Recover Normal Magic from Hell) opens pendingHellChoice for Normal Magic (BT04-046), ignoring Modification Magic (CC01-048)
    const wanchai2 = makeInstance('BT07-001', 'w2', 'p1');
    const normalMagic = makeInstance('BT04-046', 'hell-bt04-046', 'p1'); // Normal Magic
    const modMagic = makeInstance('CC01-048', 'hell-shabu', 'p1'); // Modification Magic (must NOT match)
    const stateRecover = makeState({
      avatarZone: [wanchai2],
      lifeDeck: [makeInstance('BT05-071', 'l-oud', 'p1', { isFaceUp: false })],
      hell: [normalMagic, modMagic]
    });
    const resRecover = activateRegisteredCardTextAbility(stateRecover, wanchai2.instanceId, 0, { actorId: 'p1' });
    expect(resRecover.ok).toBe(true);
    expect(resRecover.state.pendingHellChoice).toBeDefined();
    expect(resRecover.state.pendingHellChoice?.candidateInstanceIds).toEqual([normalMagic.instanceId]);
    const afterHell = resolveHellChoice(
      resRecover.state,
      'p1',
      [normalMagic.instanceId],
      resRecover.state.pendingHellChoice!.expectedRevision
    );
    expect(afterHell.ok).toBe(true);
    expect(afterHell.state.players.p1.hand.some(c => c.instanceId === normalMagic.instanceId)).toBe(true);

    // 3) BT07-074 (Static AST: Summon Cost <= 2 Avatar from Hell) executes immediately / queues interactive trigger
    const wanchai3 = makeInstance('BT07-001', 'w3', 'p1');
    const lowCostAvatar = makeInstance('BT05-016', 'hell-columbus', 'p1'); // Cost 2 Avatar
    const stateMontho = makeState({
      avatarZone: [wanchai3],
      lifeDeck: [makeInstance('BT07-074', 'l-montho', 'p1', { isFaceUp: false })],
      hell: [lowCostAvatar]
    });
    const resMontho = activateRegisteredCardTextAbility(stateMontho, wanchai3.instanceId, 0, { actorId: 'p1' });
    expect(resMontho.ok).toBe(true);
    expect(resMontho.state.players.p1.lifeDeck[0].isFaceUp).toBe(true);
    const summonedOrQueued =
      resMontho.state.players.p1.avatarZone.some(c => c.instanceId === lowCostAvatar.instanceId) ||
      (resMontho.state.pendingInteractiveTriggers?.length ?? 0) > 0;
    expect(summonedOrQueued).toBe(true);

    // 4) Edge case: 0 face-down LIFE cards -> activation blocked
    const wanchai4 = makeInstance('BT07-001', 'w4', 'p1');
    const stateEmpty = makeState({
      avatarZone: [wanchai4],
      lifeDeck: [makeInstance('BT07-075', 'l-up', 'p1', { isFaceUp: true })]
    });
    const legalEmpty = deriveLegalActivatedAbilities(stateEmpty, 'p1', stateEmpty.players.p1.avatarZone[0], 'avatarZone');
    expect(legalEmpty[0].canActivate).toBe(false);
  });
});

describe('BT06-001 วิรูฬ นาคเกล็ดทอง & BT06-002 ฉัพพยา นาคเกล็ดรุ้ง', () => {
  it('BT06-001 suppresses flipped LIFE Card ability when entering Battle Phase with POWER >= 7 (and expires at End Phase)', () => {
    const ananta = makeInstance('BT06-004', 'ananta', 'p1'); // POWER 7
    const wirun = makeInstance('BT06-001', 'wirun', 'p1'); // Base 4
    const p2Life = makeInstance('BT07-075', 'p2-life', 'p2', { isFaceUp: false });

    let state = makeState(
      { avatarZone: [ananta, wirun] },
      { lifeDeck: [p2Life, makeInstance('SD01-021', 'p2-life2', 'p2', { isFaceUp: false })] }
    );
    // Boost Wirun to 7 via Ananta, then transition MAIN -> BATTLE
    state = activateRegisteredCardTextAbility(state, ananta.instanceId, 0, { actorId: 'p1' }).state;
    expect(calculateNetPower(state.players.p1.avatarZone[1])).toBe(7);

    state = transitionGamePhase(state, 'p1', 'BATTLE');
    const battleWirun = state.players.p1.avatarZone.find(c => c.instanceId === wirun.instanceId)!;
    expect(battleWirun.suppressLifeEffectOnAttackUntilTurnNumber).toBe(state.turnNumber);

    // Attack opponent LIFE -> LIFE flips face-up, but pendingLifeEffects MUST NOT include it!
    const dec = declareAttack(state, wirun.instanceId, { type: 'LIFE', playerId: 'p2' });
    expect(dec).not.toBeNull();
    const res = resolveDeclaredBattle(drainReactionWindow(dec!));
    expect(res.ok).toBe(true);
    expect(res.state.players.p2.lifeDeck[0].isFaceUp).toBe(true);
    expect(res.state.players.p2.pendingLifeEffects ?? []).not.toContain(p2Life.instanceId);

    // End phase clears the temporary flag
    const ended = finishEndPhaseTurn(transitionGamePhase(res.state, 'p1', 'END'));
    const wirunNext = ended.players.p1.avatarZone.find(c => c.instanceId === wirun.instanceId)!;
    expect(wirunNext.suppressLifeEffectOnAttackUntilTurnNumber).toBeUndefined();
  });

  it('BT06-001 does NOT suppress LIFE Card ability if POWER < 7 at Battle Phase start', () => {
    const wirun = makeInstance('BT06-001', 'wirun-low', 'p1'); // POWER 4 < 7
    const p2Life = makeInstance('BT07-075', 'p2-life-normal', 'p2', { isFaceUp: false });
    let state = makeState(
      { avatarZone: [wirun] },
      { lifeDeck: [p2Life, makeInstance('SD01-021', 'p2-life2', 'p2', { isFaceUp: false })] }
    );
    state = transitionGamePhase(state, 'p1', 'BATTLE');
    expect(state.players.p1.avatarZone[0].suppressLifeEffectOnAttackUntilTurnNumber).toBeUndefined();
    const dec = declareAttack(state, wirun.instanceId, { type: 'LIFE', playerId: 'p2' });
    expect(dec).not.toBeNull();
    const res = resolveDeclaredBattle(drainReactionWindow(dec!));
    expect(res.ok).toBe(true);
    expect(res.state.players.p2.pendingLifeEffects).toContain(p2Life.instanceId);
  });

  it('BT06-002 deals 2 LIFE Card damage on successful LIFE attack when entering Battle Phase with POWER >= 7 (including lethal on 4 face-up LIFE)', () => {
    const ananta = makeInstance('BT06-004', 'ananta', 'p1'); // POWER 7
    const chappaya = makeInstance('BT06-002', 'chappaya', 'p1'); // Base 3
    const p2Lives = [
      makeInstance('BT07-075', 'l1', 'p2', { isFaceUp: false }),
      makeInstance('SD01-021', 'l2', 'p2', { isFaceUp: false }),
      makeInstance('BT05-071', 'l3', 'p2', { isFaceUp: false })
    ];

    let state = makeState(
      { avatarZone: [ananta, chappaya] },
      { lifeDeck: p2Lives }
    );
    state = activateRegisteredCardTextAbility(state, ananta.instanceId, 0, { actorId: 'p1' }).state;
    state = transitionGamePhase(state, 'p1', 'BATTLE');
    expect(state.players.p1.avatarZone[1].doubleLifeDamageUntilTurnNumber).toBe(state.turnNumber);

    const dec = declareAttack(state, chappaya.instanceId, { type: 'LIFE', playerId: 'p2' });
    expect(dec).not.toBeNull();
    const res = resolveDeclaredBattle(drainReactionWindow(dec!));
    expect(res.ok).toBe(true);
    // 2 LIFE Cards flipped face-up from 1 attack!
    expect(res.state.players.p2.lifeDeck[0].isFaceUp).toBe(true);
    expect(res.state.players.p2.lifeDeck[1].isFaceUp).toBe(true);
    expect(res.state.players.p2.lifeDeck[2].isFaceUp).toBe(false);
    expect(res.state.players.p2.pendingLifeEffects).toEqual(['l1', 'l2']);

    // Lethal test: 4 LIFE face-up + 1 face-down -> 1st damage flips 5th (Critical), 2nd damage wins DUEL!
    const lethalLives = [
      makeInstance('BT07-075', 'll1', 'p2', { isFaceUp: true }),
      makeInstance('SD01-021', 'll2', 'p2', { isFaceUp: true }),
      makeInstance('BT05-071', 'll3', 'p2', { isFaceUp: true }),
      makeInstance('BT05-073', 'll4', 'p2', { isFaceUp: true }),
      makeInstance('BT07-074', 'll5', 'p2', { isFaceUp: false })
    ];
    let lethalState = makeState(
      { avatarZone: [ananta, chappaya] },
      { lifeDeck: lethalLives }
    );
    lethalState = activateRegisteredCardTextAbility(lethalState, ananta.instanceId, 0, { actorId: 'p1' }).state;
    lethalState = transitionGamePhase(lethalState, 'p1', 'BATTLE');
    const decLethal = declareAttack(lethalState, chappaya.instanceId, { type: 'LIFE', playerId: 'p2' });
    expect(decLethal).not.toBeNull();
    const resLethal = resolveDeclaredBattle(drainReactionWindow(decLethal!));
    expect(resLethal.ok).toBe(true);
    expect(resLethal.state.players.p2.lifeDeck.every(c => c.isFaceUp)).toBe(true);
    expect(resLethal.state.winnerId).toBe('p1');
  });

  it('BT06-002 deals only 1 LIFE damage if POWER < 7 at Battle Phase start', () => {
    const chappaya = makeInstance('BT06-002', 'chappaya-low', 'p1'); // POWER 3
    let state = makeState(
      { avatarZone: [chappaya] },
      {
        lifeDeck: [
          makeInstance('BT07-075', 'l1', 'p2', { isFaceUp: false }),
          makeInstance('SD01-021', 'l2', 'p2', { isFaceUp: false })
        ]
      }
    );
    state = transitionGamePhase(state, 'p1', 'BATTLE');
    expect(state.players.p1.avatarZone[0].doubleLifeDamageUntilTurnNumber).toBeUndefined();
    const dec = declareAttack(state, chappaya.instanceId, { type: 'LIFE', playerId: 'p2' });
    expect(dec).not.toBeNull();
    const res = resolveDeclaredBattle(drainReactionWindow(dec!));
    expect(res.ok).toBe(true);
    expect(res.state.players.p2.lifeDeck[0].isFaceUp).toBe(true);
    expect(res.state.players.p2.lifeDeck[1].isFaceUp).toBe(false);
  });
});

describe('BT05-016 โคลัมบัส นักท่องเรือ (#Avatar ใบนี้ถือเป็น Avatar ทุกสี)', () => {
  it('is treated as all 4 Avatar colors (แดง/ฟ้า/เขียว/ม่วง), satisfies SD07-019 solo, and accepts Red/Blue/Green/Purple GEM payment', () => {
    const columbus = makeInstance('BT05-016', 'columbus', 'p1');
    expect(getEffectiveColors(columbus)).toEqual([...ALL_AVATAR_COLORS]);
    for (const color of ALL_AVATAR_COLORS) {
      expect(avatarHasColor(columbus, color)).toBe(true);
    }

    // Solo Columbus on Avatar Zone satisfies SD07-019 (>= 4 distinct colors -> +2 POWER to all own Avatars)
    const luoyang = makeInstance('SD07-019', 'luoyang', 'p1');
    const state = makeState({ avatarZone: [columbus] }, {}, { landMagicZone: luoyang });
    expect(calculateNetPower(state.players.p1.avatarZone[0])).toBe(6); // 4 base + 2 from SD07-019

    // Can be paid with Red GEM (e.g., BT05-008 has 4 Red GEM) despite printed card color ฟ้า!
    const joey = makeInstance('BT05-008', 'joey-pay', 'p1');
    const payRed = validateGemPayment([columbus, joey], columbus, [joey.instanceId], columbus.card.cost);
    expect(payRed.valid).toBe(true);

    // Paying BT05-008 (Red Avatar +1 POWER hook) for Columbus grants +1 POWER EOT because Columbus is also Red!
    const summonState = makeState({ avatarZone: [columbus] });
    const hooked = applySummonCostHooks(summonState, 'p1', [joey], columbus);
    const buffedColumbus = hooked.state.players.p1.avatarZone.find(c => c.instanceId === columbus.instanceId)!;
    expect(calculateNetPower(buffedColumbus)).toBe(5);
  });
});

describe('BT07-006 อนันตวดี ราชินีแห่งนาค & BT05-008 โจอี้ นักบอลขาหัก', () => {
  it('BT07-006 can ONLY pay for {สัตว์วิเศษ/สัตว์มหัศจรรย์} Avatars, counts as 6 Red GEM for อนันต์ ราชาแห่งนาค, and grants +3 POWER EOT to Avatar "นาค" {สัตว์วิเศษ}', () => {
    const anantawadi = makeInstance('BT07-006', 'anantawadi-1', 'p1');
    const anantawadi2 = makeInstance('BT07-006', 'anantawadi-2', 'p1');
    const ananta = makeInstance('BT06-004', 'ananta', 'p1'); // Cost 6, แดง, นาค, สัตว์วิเศษ
    const wirun = makeInstance('BT06-001', 'wirun', 'p1'); // Cost 3, แดง, นาค, สัตว์วิเศษ
    const columbus = makeInstance('BT05-016', 'columbus', 'p1'); // ต่างชาติ (NOT สัตว์วิเศษ)
    const shabu = makeInstance('CC01-048', 'shabu', 'p1'); // Magic

    // Restriction: rejected for non-สัตว์วิเศษ Avatar & Magic
    expect(getGemPaymentCardUnavailableReason(anantawadi, columbus)).not.toBeNull();
    expect(validateGemPayment([columbus, anantawadi], columbus, [anantawadi.instanceId], columbus.card.cost).valid).toBe(false);
    expect(getGemPaymentCardUnavailableReason(anantawadi, shabu)).not.toBeNull();

    // 1 single BT07-006 pays ALL 6 Red GEM for อนันต์ ราชาแห่งนาค!
    const payAnanta = validateGemPayment([ananta, anantawadi], ananta, [anantawadi.instanceId], ananta.card.cost);
    expect(payAnanta.valid).toBe(true);
    expect(payAnanta.total).toBe(6);
    expect(payAnanta.exactGemPaid).toBe(true);
    expect(canPayCost([ananta, anantawadi], ananta, ananta.card.cost)).toBe(true);

    // 1 BT07-006 grants +3 POWER EOT when summoning Ananta (7 + 3 = 10) or Wirun (4 + 3 = 7)
    const anantaState = makeState({ avatarZone: [ananta] });
    const buffedAnantaRes = applySummonCostHooks(anantaState, 'p1', [anantawadi], ananta);
    expect(calculateNetPower(buffedAnantaRes.state.players.p1.avatarZone[0])).toBe(10);

    const wirunState = makeState({ avatarZone: [wirun] });
    const buffedWirunRes = applySummonCostHooks(wirunState, 'p1', [anantawadi], wirun);
    expect(calculateNetPower(buffedWirunRes.state.players.p1.avatarZone[0])).toBe(7);

    // 2 BT07-006 stack to +6 POWER EOT (4 + 6 = 10)
    const doubleBuffedWirunRes = applySummonCostHooks(wirunState, 'p1', [anantawadi, anantawadi2], wirun);
    expect(calculateNetPower(doubleBuffedWirunRes.state.players.p1.avatarZone[0])).toBe(10);
  });

  it('BT05-008 grants +1 POWER EOT (stackable) when paid to summon a Red Avatar, and does NOT buff non-Red Avatars', () => {
    const joey1 = makeInstance('BT05-008', 'joey-1', 'p1');
    const joey2 = makeInstance('BT05-008', 'joey-2', 'p1');
    const wirun = makeInstance('BT06-001', 'wirun', 'p1'); // Red, Base 4
    const brahma = makeInstance('BT02-008', 'brahma', 'p1');

    const wirunState = makeState({ avatarZone: [wirun] });
    const buffedOnce = applySummonCostHooks(wirunState, 'p1', [joey1], wirun);
    expect(calculateNetPower(buffedOnce.state.players.p1.avatarZone[0])).toBe(5);
    const buffedTwice = applySummonCostHooks(wirunState, 'p1', [joey1, joey2], wirun);
    expect(calculateNetPower(buffedTwice.state.players.p1.avatarZone[0])).toBe(6);

    if (!avatarHasColor(brahma, 'แดง')) {
      const brahmaState = makeState({ avatarZone: [brahma] });
      const unbuffed = applySummonCostHooks(brahmaState, 'p1', [joey1], brahma);
      expect(calculateNetPower(unbuffed.state.players.p1.avatarZone[0])).toBe(brahma.card.power);
    }
  });
});

describe('BT04-001 จอมหักกระดูก (SCR variant)', () => {
  it('parses quote-wrapped "โล่มนุษย์" cleanly and resets battling opponent Avatar POWER to base POWER', () => {
    const boneBreakerScr = makeInstance('BT04-001', 'bt04-001-scr', 'p1', {
      card: { ...getRealCard('BT04-001', 'SCR'), printId: 'BT04-001-SCR' }
    }, 'SCR');
    expect(avatarHasKeyword(boneBreakerScr, 'โล่มนุษย์')).toBe(true);

    const oppBuffed = makeInstance('BT06-001', 'opp-wirun', 'p2', {
      layerModifiers: [{ layer: 1, powerMod: 5, sourceCardId: 'big-buff', expiresAt: 'END_OF_TURN' }]
    }); // Base 4, buffed to 9
    const state = makeState(
      { avatarZone: [boneBreakerScr] },
      { avatarZone: [oppBuffed] },
      { currentPhase: 'BATTLE' }
    );
    expect(calculateNetPower(state.players.p2.avatarZone[0])).toBe(9);

    const dec = declareAttack(state, boneBreakerScr.instanceId, {
      type: 'AVATAR',
      instanceId: oppBuffed.instanceId,
      playerId: 'p2'
    });
    expect(dec).not.toBeNull();
    // Engagement resets oppBuffed from 9 back to base 4 -> Bone Breaker (5) beats 4!
    const res = resolveDeclaredBattle(drainReactionWindow(dec!));
    expect(res.ok).toBe(true);
    expect(res.state.players.p2.hell.some(c => c.instanceId === oppBuffed.instanceId)).toBe(true);
    expect(res.state.players.p1.avatarZone.some(c => c.instanceId === boneBreakerScr.instanceId)).toBe(true);
  });
});
