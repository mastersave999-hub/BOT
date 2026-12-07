import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Card, CardInstance, GameState, PlayerState } from '../src/engine/types';
import { activateRegisteredCardTextAbility, parseCardText } from '../src/engine/cardTextAdapter';
import { recomputeContinuousEffects } from '../src/engine/continuousEffects';
import { validateDeck } from '../src/engine/deckValidator';
import { resolveEffectPlan } from '../src/engine/effectResolver';
import { validateAvatarZone, validateMagicPlay } from '../src/engine/gameRules';
import { resolveHellChoice } from '../src/engine/hellChoice';
import { classifyCard } from '../src/engine/hybridMode';
import { calculateNetPower } from '../src/engine/layers';
import { deriveLegalActivatedAbilities } from '../src/engine/legalActions';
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
    id: 'test-phase13-4',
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

const FREELANCE_MAIN_UNIQUE = [
  'BT09-026', 'BT09-032', 'BT12-014', 'BT12-015', 'BT12-016', 'BT12-017', 'BT12-053', 'BT12-056',
  'BT12-065', 'BT12-068', 'CC02-035', 'KD01-013', 'KD02-015', 'KD02-016', 'KD03-017', 'KD03-018',
  'RM01-012', 'RM01-021', 'RM01-045', 'SD01-017', 'SD05-020', 'SD06-014', 'SL02-003'
];

const FREELANCE_LIFE_UNIQUE = [
  'KD02-022', 'KD02-023', 'KD02-024', 'KD03-023', 'SD07-022'
];

const NEWLY_CERTIFIED_PHASE_13_4 = [
  'BT12-016',
  'BT12-017',
  'BT12-056',
  'CC02-035',
  'SL02-003',
  'SD07-022'
];

const EXPECTED_MANUAL_FAIL_CLOSED = new Set([
  'BT09-032',
  'BT12-014',
  'BT12-065',
  'BT12-068',
  'RM01-021'
]);

describe('Phase 13.4 — Lean Real Deck Certification #3 (Freelance Deck)', () => {
  it('validates full 55-card deck readiness with empty EffectCache (0 AI calls) and strict 81-entry 1-to-1 registry parity', () => {
    const emptyCache = new EffectCache(new InMemoryLruEffectCacheStore(16));
    const all28 = [...FREELANCE_MAIN_UNIQUE, ...FREELANCE_LIFE_UNIQUE];
    expect(all28).toHaveLength(28);

    // Construct a legal 50-card Main Deck + 5-card LIFE Deck respecting copy limits from the 23 unique Main cards
    const main50: Card[] = [];
    for (const id of FREELANCE_MAIN_UNIQUE) {
      const card = getRealCard(id);
      const maxCopies = card.isOnlyOne ? 1 : 4;
      for (let i = 0; i < maxCopies && main50.length < 50; i += 1) {
        main50.push(structuredClone(card));
      }
    }
    const life5 = FREELANCE_LIFE_UNIQUE.map(getRealCard);
    expect(main50).toHaveLength(50);
    expect(life5).toHaveLength(5);
    expect(validateDeck(main50, life5).isValid).toBe(true);

    for (const id of NEWLY_CERTIFIED_PHASE_13_4) {
      const card = getRealCard(id);
      expect(classifyCard(card).status, id).toBe('VERIFIED_WORKING');
      expect(parseCardText(card).status, id).toBe('PARSED_READY');
    }

    for (const id of all28) {
      const card = getRealCard(id);
      const ui = resolveCardUiExecutionStatus(card, emptyCache);
      if (EXPECTED_MANUAL_FAIL_CLOSED.has(id)) {
        expect(ui.tier, `${id} expected MANUAL fail-closed`).toBe('MANUAL');
      } else {
        expect(ui.tier, `${id} expected ENGINE_VERIFIED`).toBe('ENGINE_VERIFIED');
      }
    }

    const aiIds = listAutoVerifiedPrintIds().sort();
    const staticIds = listVerifiedStaticAstPrintIds().sort();
    expect(aiIds).toHaveLength(81);
    expect(staticIds).toHaveLength(81);
    expect(Object.keys(VERIFIED_AI_CARD_REGISTRY)).toHaveLength(81);
    expect(Object.keys(VERIFIED_STATIC_AST_REGISTRY)).toHaveLength(81);
    expect(staticIds).toEqual(aiIds);
  });

  it('SD07-022 ไม่นะ โจโฉ: free-summons only Blue Avatar Cost <= 4 in next Main Phase', () => {
    const redCost2 = makeInstance({ ...getRealCard('BT12-017'), color: 'แดง', cost: 2 }, 'red-2', 'p1');
    const blueCost5 = makeInstance({ ...getRealCard('BT12-014'), color: 'ฟ้า', cost: 5 }, 'blue-5', 'p1');
    const blueCost4 = makeInstance(getRealCard('BT12-015'), 'blue-4', 'p1');

    const skipState = makeState({
      players: {
        p1: { ...makeBlankPlayer('p1', 'P1'), hand: [redCost2, blueCost5] },
        p2: makeBlankPlayer('p2', 'P2')
      }
    });
    const noMatch = resolveEffectPlan(skipState, {
      actorId: 'p1',
      effects: [{ kind: 'bt05_074_free_summon_cost4', playerId: 'p1', color: 'ฟ้า' }]
    });
    expect(noMatch.ok).toBe(true);
    expect(noMatch.state.players.p1.avatarZone).toHaveLength(0);

    const summonState = makeState({
      players: {
        p1: { ...makeBlankPlayer('p1', 'P1'), hand: [redCost2, blueCost5, blueCost4] },
        p2: makeBlankPlayer('p2', 'P2')
      }
    });
    const summoned = resolveEffectPlan(summonState, {
      actorId: 'p1',
      effects: [{ kind: 'bt05_074_free_summon_cost4', playerId: 'p1', color: 'ฟ้า' }]
    });
    expect(summoned.ok).toBe(true);
    expect(summoned.state.players.p1.avatarZone.map(c => c.instanceId)).toEqual(['blue-4']);
  });

  it('BT12-056 ไม่สนจั่วอยู่ดี: blocked on Turn 1; on Turn 2+ discards both hands and draws same counts', () => {
    const bt12056 = makeInstance(getRealCard('BT12-056'), 'bt12-056', 'p1');
    const turn1 = makeState({
      turnNumber: 1,
      players: {
        p1: { ...makeBlankPlayer('p1', 'P1'), hand: [bt12056] },
        p2: makeBlankPlayer('p2', 'P2')
      }
    });
    expect(validateMagicPlay(turn1, 'p1', 'Normal', false, bt12056)).toBe('ไม่สามารถใช้การ์ดใบนี้ได้ในเทิร์นแรกสุดของเกม');

    const p1h1 = makeInstance(getRealCard('KD01-013'), 'p1h1', 'p1');
    const p1h2 = makeInstance(getRealCard('KD01-013'), 'p1h2', 'p1');
    const p2h1 = makeInstance(getRealCard('KD01-013'), 'p2h1', 'p2');
    const p1d1 = makeInstance(getRealCard('BT12-053'), 'p1d1', 'p1');
    const p1d2 = makeInstance(getRealCard('BT12-053'), 'p1d2', 'p1');
    const p2d1 = makeInstance(getRealCard('BT12-053'), 'p2d1', 'p2');

    const turn2 = makeState({
      turnNumber: 2,
      players: {
        p1: { ...makeBlankPlayer('p1', 'P1'), hand: [p1h1, p1h2], magicZone: [bt12056], deck: [p1d1, p1d2] },
        p2: { ...makeBlankPlayer('p2', 'P2'), hand: [p2h1], deck: [p2d1] }
      }
    });
    expect(validateMagicPlay(turn2, 'p1', 'Normal', false, bt12056)).toBeNull();
    const res = resolveEffectPlan(turn2, {
      actorId: 'p1',
      sourceCardType: 'Magic',
      sourceInstanceId: 'bt12-056',
      effects: [{ kind: 'bt12_056_discard_all_draw' }]
    });
    expect(res.ok).toBe(true);
    expect(res.state.players.p1.hell.map(c => c.instanceId)).toEqual(['p1h1', 'p1h2']);
    expect(res.state.players.p1.hand.map(c => c.instanceId)).toEqual(['p1d1', 'p1d2']);
    expect(res.state.players.p2.hell.map(c => c.instanceId)).toEqual(['p2h1']);
    expect(res.state.players.p2.hand.map(c => c.instanceId)).toEqual(['p2d1']);
  });

  it('SL02-003 เจค นักฆ่ามือเก๋า: enforces control limit of 1 and randomly discards opponent hand when wife gift is in Hell', () => {
    const jake1 = makeInstance(getRealCard('SL02-003'), 'jake-1', 'p1');
    const jake2 = makeInstance(getRealCard('SL02-003'), 'jake-2', 'p1');
    expect(validateAvatarZone({ avatarZone: [jake1, jake2] })).toContain('1 ใบ');

    const giftCard = makeInstance({ ...getRealCard('KD01-013'), name: 'ของขวัญที่เมียทิ้งไว้ให้' }, 'gift-1', 'p1');
    const oppHand = makeInstance(getRealCard('KD01-013'), 'opp-h1', 'p2');

    const withoutGift = makeState({
      currentPhase: 'BATTLE',
      players: {
        p1: { ...makeBlankPlayer('p1', 'P1'), avatarZone: [jake1] },
        p2: { ...makeBlankPlayer('p2', 'P2'), hand: [oppHand] }
      }
    });
    const noDiscard = resolveEffectPlan(withoutGift, {
      actorId: 'p1',
      sourceInstanceId: 'jake-1',
      effects: [{ kind: 'sl02_003_attack_discard', playerId: 'p1', sourceInstanceId: 'jake-1', targetPlayerId: 'p2' }]
    });
    expect(noDiscard.ok).toBe(true);
    expect(noDiscard.state.players.p2.hand).toHaveLength(1);

    const withGift = makeState({
      currentPhase: 'BATTLE',
      players: {
        p1: { ...makeBlankPlayer('p1', 'P1'), avatarZone: [jake1], hell: [giftCard] },
        p2: { ...makeBlankPlayer('p2', 'P2'), hand: [oppHand] }
      }
    });
    const discarded = resolveEffectPlan(withGift, {
      actorId: 'p1',
      sourceInstanceId: 'jake-1',
      effects: [{ kind: 'sl02_003_attack_discard', playerId: 'p1', sourceInstanceId: 'jake-1', targetPlayerId: 'p2' }]
    });
    expect(discarded.ok).toBe(true);
    expect(discarded.state.players.p2.hand).toHaveLength(0);
    expect(discarded.state.players.p2.hell).toHaveLength(1);
  });

  it('CC02-035 Ecycle: discards 1 hand card, returns chosen Hell card to Deck bottom via HellChoice, and draws 1', () => {
    const ecycle = makeInstance(getRealCard('CC02-035'), 'ecycle-1', 'p1');
    const discardCost = makeInstance(getRealCard('KD01-013'), 'cost-1', 'p1');
    const hellTarget = makeInstance(getRealCard('BT12-053'), 'hell-old', 'p1');
    const topDeck = makeInstance(getRealCard('BT12-015'), 'top-deck', 'p1');

    const state = makeState({
      players: {
        p1: { ...makeBlankPlayer('p1', 'P1'), avatarZone: [ecycle], hand: [discardCost], hell: [hellTarget], deck: [topDeck] },
        p2: makeBlankPlayer('p2', 'P2')
      }
    });
    const abilities = deriveLegalActivatedAbilities(state, 'p1', ecycle, 'avatarZone');
    expect(abilities[0].canActivate).toBe(true);
    expect(abilities[0].costSpec?.kind).toBe('discard_from_hand');

    const step1 = activateRegisteredCardTextAbility(state, ecycle.instanceId, 0, { actorId: 'p1', costInstanceIds: ['cost-1'] });
    expect(step1.ok).toBe(true);
    expect(step1.state.pendingHellChoice?.destination).toBe('deck_bottom');
    expect(step1.state.pendingChoiceContinuation?.kind).toBe('CC02_035_DRAW');

    const step2 = resolveHellChoice(step1.state, 'p1', ['hell-old'], step1.state.pendingHellChoice!.expectedRevision, 'ec-cmd-1');
    expect(step2.ok).toBe(true);
    expect(step2.state.players.p1.hand.map(c => c.instanceId)).toEqual(['top-deck']);
    expect(step2.state.players.p1.deck.map(c => c.instanceId)).toEqual(['hell-old']);
  });

  it('BT12-017 โกลัส นักธนูแห่งปาร์ตี้ผู้กล้า: requires another Hero Party Avatar and resolves both even/odd dice outcomes cleanly', () => {
    const golus = makeInstance(getRealCard('BT12-017'), 'golus-1', 'p1');
    const heroAlly = makeInstance(getRealCard('BT12-015'), 'hero-ally', 'p1');
    const oppAvatar = makeInstance(getRealCard('BT12-053'), 'opp-av', 'p2');
    const oppHand = makeInstance(getRealCard('KD01-013'), 'opp-h', 'p2');
    const ownDraw = makeInstance(getRealCard('KD01-013'), 'own-d', 'p1');

    // Even roll with opponent hand -> opponent discards 1
    const evenDiscardState = makeState({
      players: {
        p1: { ...makeBlankPlayer('p1', 'P1'), avatarZone: [golus, heroAlly], deck: [ownDraw] },
        p2: { ...makeBlankPlayer('p2', 'P2'), hand: [oppHand] }
      }
    });
    const evenRes1 = resolveEffectPlan(evenDiscardState, {
      actorId: 'p1',
      sourceInstanceId: 'golus-1',
      effects: [{ kind: 'bt12_017_juti', playerId: 'p1', sourceInstanceId: 'golus-1', forcedRoll: 4 }]
    });
    expect(evenRes1.ok).toBe(true);
    expect(evenRes1.state.players.p2.hand).toHaveLength(0);
    expect(evenRes1.state.players.p2.hell).toHaveLength(1);

    // Even roll with empty opponent hand -> controller draws 1
    const evenDrawState = makeState({
      players: {
        p1: { ...makeBlankPlayer('p1', 'P1'), avatarZone: [golus, heroAlly], deck: [ownDraw] },
        p2: makeBlankPlayer('p2', 'P2')
      }
    });
    const evenRes2 = resolveEffectPlan(evenDrawState, {
      actorId: 'p1',
      sourceInstanceId: 'golus-1',
      effects: [{ kind: 'bt12_017_juti', playerId: 'p1', sourceInstanceId: 'golus-1', forcedRoll: 2 }]
    });
    expect(evenRes2.ok).toBe(true);
    expect(evenRes2.state.players.p1.hand.map(c => c.instanceId)).toEqual(['own-d']);

    // Odd roll with opponent Avatar -> opponent Avatar POWER -1; without opponent Avatar -> own Hero Party POWER +1
    const oddDebuffState = makeState({
      players: {
        p1: { ...makeBlankPlayer('p1', 'P1'), avatarZone: [golus, heroAlly] },
        p2: { ...makeBlankPlayer('p2', 'P2'), avatarZone: [oppAvatar] }
      }
    });
    const oddRes1 = resolveEffectPlan(oddDebuffState, {
      actorId: 'p1',
      sourceInstanceId: 'golus-1',
      effects: [{ kind: 'bt12_017_juti', playerId: 'p1', sourceInstanceId: 'golus-1', forcedRoll: 3, targetAvatarId: 'opp-av' }]
    });
    expect(oddRes1.ok).toBe(true);
    expect(calculateNetPower(oddRes1.state.players.p2.avatarZone[0])).toBe(oppAvatar.card.power - 1);

    const oddBuffState = makeState({
      players: {
        p1: { ...makeBlankPlayer('p1', 'P1'), avatarZone: [golus, heroAlly] },
        p2: makeBlankPlayer('p2', 'P2')
      }
    });
    const oddRes2 = resolveEffectPlan(oddBuffState, {
      actorId: 'p1',
      sourceInstanceId: 'golus-1',
      effects: [{ kind: 'bt12_017_juti', playerId: 'p1', sourceInstanceId: 'golus-1', forcedRoll: 5, targetAvatarId: 'hero-ally' }]
    });
    expect(oddRes2.ok).toBe(true);
    const buffedAlly = oddRes2.state.players.p1.avatarZone.find(c => c.instanceId === 'hero-ally')!;
    expect(calculateNetPower(buffedAlly)).toBe(heroAlly.card.power + 1);
  });

  it('BT12-016 ฮิตเตอร์ นักบวชแห่งปาร์ตี้ผู้กล้า: banishes self, summons Himlein from Hell, attaches Sacred Treasure from Deck, and shuffles Deck', () => {
    const hitter = makeInstance(getRealCard('BT12-016'), 'hitter-1', 'p1');
    const himlein = makeInstance(getRealCard('BT12-014'), 'himlein-1', 'p1');
    const ascalon = makeInstance(getRealCard('BT12-068'), 'ascalon-1', 'p1');

    // Blocked when another Hitter is already in Dark Dimension
    const blockedDark = makeState({
      players: {
        p1: {
          ...makeBlankPlayer('p1', 'P1'),
          avatarZone: [hitter],
          hell: [himlein],
          darkDimension: [makeInstance(getRealCard('BT12-016'), 'hitter-old', 'p1')]
        },
        p2: makeBlankPlayer('p2', 'P2')
      }
    });
    expect(deriveLegalActivatedAbilities(blockedDark, 'p1', hitter, 'avatarZone')[0].canActivate).toBe(false);

    const ready = makeState({
      players: {
        p1: {
          ...makeBlankPlayer('p1', 'P1'),
          avatarZone: [hitter],
          hell: [himlein],
          deck: [ascalon, makeInstance(getRealCard('KD01-013'), 'd2', 'p1')]
        },
        p2: makeBlankPlayer('p2', 'P2')
      }
    });
    expect(deriveLegalActivatedAbilities(ready, 'p1', hitter, 'avatarZone')[0].canActivate).toBe(true);
    const res = activateRegisteredCardTextAbility(ready, hitter.instanceId, 0, { actorId: 'p1' });
    expect(res.ok).toBe(true);
    expect(res.state.players.p1.darkDimension.some(c => c.instanceId === 'hitter-1')).toBe(true);
    const summonedHimlein = res.state.players.p1.avatarZone.find(c => c.instanceId === 'himlein-1');
    expect(summonedHimlein).toBeTruthy();
    expect(summonedHimlein!.attachedInstances.some(c => c.instanceId === 'ascalon-1')).toBe(true);
    expect(res.state.players.p1.deck).toHaveLength(1);
  });
});
