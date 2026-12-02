import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Card, CardInstance, GameState } from '../src/engine/types';
import {
  canPayCost,
  getGemPaymentCardUnavailableReason,
  isCardEligibleForGemPayment,
  resolveEffectiveGemColor,
  validateGemPayment
} from '../src/engine/gemPayment';
import { payGemAndPlayFromHand } from '../src/engine/gameRules';
import { deriveLegalHandActions } from '../src/engine/legalActions';
import { normalizeCanonicalCard } from '../src/engine/reactionEngine';

interface RawCardRecord {
  print: string;
  name: string;
  type: string;
  subtype?: string | null;
  cost?: number | null;
  gem?: number | null;
  color?: string | null;
  gemColor?: string | null;
}

const rawCatalog = JSON.parse(readFileSync(new URL('../cards_raw.json', import.meta.url), 'utf8')) as RawCardRecord[];
const cleanCatalog = JSON.parse(readFileSync(new URL('../cards_clean.json', import.meta.url), 'utf8')) as Card[];
const sampleCatalog = JSON.parse(readFileSync(new URL('../src/engine/sampleCards.json', import.meta.url), 'utf8')) as Card[];
const starterDeck = JSON.parse(readFileSync(new URL('../src/engine/starterDeck.json', import.meta.url), 'utf8')) as {
  mainDeck: Card[];
  lifeDeck: Card[];
};

function catalogCard(printId: string): Card {
  const found = cleanCatalog.find(card => card.printId === printId);
  expect(found, `Missing catalog card ${printId}`).toBeDefined();
  return found!;
}

function inst(instanceId: string, card: Card, playerId = 'p1'): CardInstance {
  return {
    instanceId,
    card,
    ownerId: playerId,
    controllerId: playerId,
    isRested: false,
    isFaceUp: true,
    attachedInstances: [],
    layerModifiers: []
  };
}

function makeMainPhaseState(hand: CardInstance[]): GameState {
  return {
    id: 'magic-gem-payment-test',
    mode: 'DUEL',
    ruleMode: 'HYBRID',
    playerOrder: ['p1', 'p2'],
    currentTurnPlayerIndex: 0,
    currentPhase: 'MAIN',
    turnNumber: 1,
    roundNumber: 1,
    landMagicZone: null,
    eventLog: [],
    players: {
      p1: {
        id: 'p1',
        name: 'P1',
        seat: 0,
        deck: [],
        hand,
        lifeDeck: [],
        avatarZone: [],
        constructZone: [],
        magicZone: [],
        hell: [],
        darkDimension: [],
        isCritical: false,
        reactMagicBudget: { ownTurnRemaining: 1, opponentTurnRemaining: 1 },
        usedMagicTypesThisTurn: new Set()
      },
      p2: {
        id: 'p2',
        name: 'P2',
        seat: 1,
        deck: [],
        hand: [],
        lifeDeck: [],
        avatarZone: [],
        constructZone: [],
        magicZone: [],
        hell: [],
        darkDimension: [],
        isCritical: false,
        reactMagicBudget: { ownTurnRemaining: 1, opponentTurnRemaining: 1 },
        usedMagicTypesThisTurn: new Set()
      }
    }
  } as GameState;
}

describe('Systemic Magic GEM normalization audit (all 558 Magic records)', () => {
  it('normalizes every Magic subtype (Normal, React, Modification, Land) accurately from raw BotTCG records', () => {
    const rawMagics = rawCatalog.filter(card => card.type === 'Magic');
    const cleanMagics = cleanCatalog.filter(card => card.type === 'Magic');
    expect(cleanMagics).toHaveLength(558);
    expect(rawMagics).toHaveLength(558);

    const subtypesSeen = new Set<string>();
    for (let i = 0; i < rawMagics.length; i += 1) {
      const raw = rawMagics[i];
      const clean = cleanMagics[i];
      expect(clean.printId).toBe(raw.print);
      expect(clean.subtype).toBeTruthy();
      subtypesSeen.add(clean.subtype!);

      // Official BotTCG schema stores Magic GEM count in raw.cost; Magic has no casting Cost.
      const authoritativeGem = raw.gem ?? raw.cost ?? 0;
      expect(clean.gem, `${clean.printId} gem`).toBe(authoritativeGem);
      expect(clean.cost, `${clean.printId} cost`).toBe(0);

      // Magic gemColor comes from verified artwork errata (gem_color_errata.json) or raw.gemColor,
      // never inferred from raw.color.
      const gemErrata = JSON.parse(readFileSync('gem_color_errata.json', 'utf8')) as Record<string, { gemColor?: string; gemColors?: string[] }>;
      const errata = gemErrata[clean.printId];
      const expectedGemColor = errata?.gemColor
        ? errata.gemColor
        : raw.gemColor?.trim()
          ? raw.gemColor.trim()
          : (authoritativeGem > 0 ? 'ไร้สี' : null);
      expect(clean.gemColor, `${clean.printId} gemColor`).toBe(expectedGemColor);
      if (errata?.gemColors) {
        expect(clean.gemColors).toEqual(errata.gemColors);
      }
    }

    expect([...subtypesSeen].sort()).toEqual(['Land', 'Modification', 'Normal', 'React']);
  });

  it('populates verified GEM values for SD01-017 across catalog, sampleCards, starterDeck, and legacy saved-deck migration', () => {
    const cleanSd01017 = catalogCard('SD01-017');
    expect(cleanSd01017.name).toBe('อุบัติเหตุ!!!');
    expect(cleanSd01017.subtype).toBe('React');
    expect(cleanSd01017.gem).toBe(1);
    expect(cleanSd01017.gemColor).toBe('ไร้สี');
    expect(cleanSd01017.cost).toBe(0);

    const sampleSd01017 = sampleCatalog.find(card => card.printId === 'SD01-017');
    expect(sampleSd01017?.gem).toBe(1);
    expect(sampleSd01017?.gemColor).toBe('ไร้สี');
    expect(sampleSd01017?.cost).toBe(0);

    const starterSd01017 = starterDeck.mainDeck.find(card => card.printId === 'SD01-017');
    expect(starterSd01017?.gem).toBe(1);
    expect(starterSd01017?.gemColor).toBe('ไร้สี');
    expect(starterSd01017?.cost).toBe(0);

    // Simulates a pre-fix saved deck loaded from localStorage/MongoDB.
    const legacySaved: Card = { ...cleanSd01017, cost: 1, gem: 0, gemColor: null };
    const healed = normalizeCanonicalCard(legacySaved);
    expect(healed.gem).toBe(1);
    expect(healed.gemColor).toBe('ไร้สี');
    expect(healed.cost).toBe(0);
  });

  it('never infers Magic gemColor from card color (SD09-013..020 have color=เขียว but colorless GEMs)', () => {
    const sd09013 = inst('sd09-013', catalogCard('SD09-013'));
    expect(sd09013.card.color).toBe('เขียว');
    expect(sd09013.card.gem).toBe(2);
    expect(sd09013.card.gemColor).toBe('ไร้สี');
    expect(resolveEffectiveGemColor(sd09013)).toBe('ไร้สี');

    // Even if a runtime Magic instance has gemColor omitted and color='เขียว', resolveEffectiveGemColor stays colorless.
    const runtimeMagicWithoutGemColor = inst('sd09-013-null', { ...sd09013.card, gemColor: null });
    expect(resolveEffectiveGemColor(runtimeMagicWithoutGemColor)).toBe('ไร้สี');
  });
});

describe('Magic GEM & Colorless GEM payment rules (real catalog fixtures)', () => {
  const redAvatarCost1 = inst('av-red-1', catalogCard('SD01-004')); // นนทก (แดง, Cost 1)
  const redAvatarCost2 = inst('av-red-2', catalogCard('SD01-003')); // พระอินทร์ (แดง, Cost 2)
  const blueAvatarCost2 = inst('av-blue-2', catalogCard('BT11-019')); // มีมมิ นักเรียนดีเด่น (ฟ้า, Cost 2)
  const greenAvatarCost2 = inst('av-green-2', catalogCard('SD09-006')); // วานรกินซากลากอเวจี (เขียว, Cost 2)
  const purpleAvatarCost2 = inst('av-purple-2', catalogCard('BT09-026')); // แมวดำ (ม่วง, Cost 2)
  const colorlessAvatarCost4 = inst('av-colorless-4', catalogCard('BT08-010')); // เซอร์นัท ดาบแห่งแสงอรุณ (ไร้สี, Cost 4)

  const redConstructCost2 = inst('con-red-2', catalogCard('SD06-019')); // วัดคู่บ้านคู่เมือง (แดง, Cost 2)
  const blueConstructCost2 = inst('con-blue-2', catalogCard('BT12-075')); // โต๊ะกลมของเหล่าอัศวิน (ฟ้า, Cost 2, gemColor แดง)

  it('rejects GEM 0 Magic cards (SD05-020 ชายจากอนาคต, SD02-016 ระเบิดVery Fat Man) for Avatar and Construct payment', () => {
    const futureMan = inst('m-sd05-020', catalogCard('SD05-020')); // React, GEM 0
    const fatMan = inst('m-sd02-016', catalogCard('SD02-016')); // React, GEM 0
    expect(futureMan.card.gem).toBe(0);
    expect(fatMan.card.gem).toBe(0);

    expect(isCardEligibleForGemPayment(futureMan, redAvatarCost1)).toBe(false);
    expect(getGemPaymentCardUnavailableReason(futureMan, redAvatarCost1)).toContain('GEM 0');
    expect(isCardEligibleForGemPayment(fatMan, redConstructCost2)).toBe(false);
    expect(validateGemPayment([redAvatarCost1, futureMan], redAvatarCost1, ['m-sd05-020'], 1).valid).toBe(false);
    expect(canPayCost([redAvatarCost1, futureMan, fatMan], redAvatarCost1, 1)).toBe(false);
  });

  it('accepts GEM 1 colorless Magic (SD01-017, SD01-016, SD01-018) for 1 eligible Cost', () => {
    const accident = inst('m-sd01-017', catalogCard('SD01-017')); // React, GEM 1, ไร้สี
    const redDrink = inst('m-sd01-016', catalogCard('SD01-016')); // Modification, GEM 1, ไร้สี
    const justice = inst('m-sd01-018', catalogCard('SD01-018')); // Normal, GEM 1, ไร้สี

    for (const payment of [accident, redDrink, justice]) {
      expect(payment.card.gem).toBe(1);
      expect(isCardEligibleForGemPayment(payment, redAvatarCost1)).toBe(true);
      expect(validateGemPayment([redAvatarCost1, payment], redAvatarCost1, [payment.instanceId], 1)).toMatchObject({
        valid: true,
        total: 1,
        exactGemPaid: true
      });
    }

    // Two GEM-1 Magics pay Cost 2 for Construct Building as well
    expect(validateGemPayment([redConstructCost2, accident, redDrink], redConstructCost2, ['m-sd01-017', 'm-sd01-016'], 2)).toMatchObject({
      valid: true,
      total: 2,
      exactGemPaid: true
    });
  });

  it('accepts GEM 2 colorless Magic (SD01-019 Normal, SD01-020 Land, SD09-013 Normal) for 2 Cost across ALL target colors', () => {
    const promoted = inst('m-sd01-019', catalogCard('SD01-019')); // Normal, GEM 2, ไร้สี
    const kailash = inst('m-sd01-020', catalogCard('SD01-020')); // Land, GEM 2, ไร้สี
    const hanumanRing = inst('m-sd09-013', catalogCard('SD09-013')); // Normal, GEM 2, ไร้สี (card color เขียว)

    const allTargets = [redAvatarCost2, blueAvatarCost2, greenAvatarCost2, purpleAvatarCost2, redConstructCost2, blueConstructCost2];
    for (const magic of [promoted, kailash, hanumanRing]) {
      expect(magic.card.gem).toBe(2);
      for (const target of allTargets) {
        expect(isCardEligibleForGemPayment(magic, target), `${magic.card.printId} -> ${target.card.printId}`).toBe(true);
        expect(validateGemPayment([target, magic], target, [magic.instanceId], 2).valid).toBe(true);
      }
    }

    // Two GEM-2 colorless Magics pay Cost 4 for colorless Avatar (BT08-010)
    expect(validateGemPayment([colorlessAvatarCost4, promoted, kailash], colorlessAvatarCost4, ['m-sd01-019', 'm-sd01-020'], 4)).toMatchObject({
      valid: true,
      total: 4,
      exactGemPaid: true
    });
  });

  it('enforces colored Magic GEM matching (BT10-064 แดง, BT11-055 เขียว, BT11-059 ฟ้า, BT10-059 เขียว GEM 3, BT12-069 เขียว GEM 4)', () => {
    const redMagic = inst('m-bt10-064', catalogCard('BT10-064')); // React, GEM 2, แดง
    const greenMagic2 = inst('m-bt11-055', catalogCard('BT11-055')); // Normal, GEM 2, เขียว
    const greenMagic3 = inst('m-bt10-059', catalogCard('BT10-059')); // Normal, GEM 3, เขียว
    const greenMagic4 = inst('m-bt12-069', catalogCard('BT12-069')); // Modification, GEM 4, เขียว
    const blueMagic = inst('m-bt11-059', catalogCard('BT11-059')); // Normal, GEM 2, ฟ้า

    expect(redMagic.card.gem).toBe(2);
    expect(redMagic.card.gemColor).toBe('แดง');
    expect(greenMagic3.card.gem).toBe(3);
    expect(greenMagic3.card.gemColor).toBe('เขียว');
    expect(greenMagic4.card.gem).toBe(4);
    expect(greenMagic4.card.gemColor).toBe('เขียว');
    expect(blueMagic.card.gem).toBe(2);
    expect(blueMagic.card.gemColor).toBe('ฟ้า');

    // Matching colors succeed
    expect(isCardEligibleForGemPayment(redMagic, redAvatarCost2)).toBe(true);
    expect(isCardEligibleForGemPayment(redMagic, redConstructCost2)).toBe(true);
    expect(isCardEligibleForGemPayment(greenMagic2, greenAvatarCost2)).toBe(true);
    expect(isCardEligibleForGemPayment(blueMagic, blueAvatarCost2)).toBe(true);
    expect(isCardEligibleForGemPayment(blueMagic, blueConstructCost2)).toBe(true);

    // Mismatched colors fail
    expect(isCardEligibleForGemPayment(redMagic, blueAvatarCost2)).toBe(false);
    expect(isCardEligibleForGemPayment(redMagic, blueConstructCost2)).toBe(false);
    expect(isCardEligibleForGemPayment(greenMagic2, redAvatarCost2)).toBe(false);
    expect(isCardEligibleForGemPayment(greenMagic3, purpleAvatarCost2)).toBe(false);
    expect(isCardEligibleForGemPayment(blueMagic, redAvatarCost2)).toBe(false);
    expect(isCardEligibleForGemPayment(blueMagic, colorlessAvatarCost4)).toBe(false);
    expect(validateGemPayment([blueAvatarCost2, redMagic], blueAvatarCost2, ['m-bt10-064'], 2).valid).toBe(false);
  });

  it('executes full engine Summon and Construct Build consuming Magic GEM sources and keeps Avatar/Construct GEM working', () => {
    const accident = inst('m-sd01-017', catalogCard('SD01-017')); // GEM 1, ไร้สี
    const promoted = inst('m-sd01-019', catalogCard('SD01-019')); // GEM 2, ไร้สี
    const targetAvatar = inst('av-blue', catalogCard('BT11-019')); // ฟ้า, Cost 2
    const targetConstruct = inst('con-red', catalogCard('SD06-019')); // แดง, Cost 2

    const state = makeMainPhaseState([targetAvatar, targetConstruct, accident, promoted]);
    expect(deriveLegalHandActions(state, 'p1', targetAvatar).some(a => a.kind === 'SUMMON')).toBe(true);
    expect(deriveLegalHandActions(state, 'p1', targetConstruct).some(a => a.kind === 'SET')).toBe(true);

    // Summon Blue Avatar Cost 2 using SD01-019 (Colorless Magic GEM 2)
    const summonRes = payGemAndPlayFromHand(state, 'p1', 'av-blue', ['m-sd01-019']);
    expect(summonRes.ok).toBe(true);
    expect(summonRes.state.players.p1.avatarZone.some(c => c.instanceId === 'av-blue')).toBe(true);
    expect(summonRes.state.players.p1.hell.some(c => c.instanceId === 'm-sd01-019')).toBe(true);

    // Build Red Construct Cost 2 using existing Construct/Avatar GEM (BT12-075 has color ฟ้า but gemColor แดง, GEM 3!)
    const constructGemSource = inst('con-gem-red', catalogCard('BT12-075')); // color=ฟ้า, gem=3, gemColor=แดง
    const avatarGemSource = inst('av-gem-red', catalogCard('SD01-001')); // color=แดง, gem=2, gemColor=แดง
    const state2 = makeMainPhaseState([targetConstruct, constructGemSource, avatarGemSource]);
    expect(isCardEligibleForGemPayment(constructGemSource, targetConstruct)).toBe(true);
    expect(isCardEligibleForGemPayment(avatarGemSource, targetConstruct)).toBe(true);

    const buildRes = payGemAndPlayFromHand(state2, 'p1', 'con-red', ['con-gem-red']);
    expect(buildRes.ok).toBe(true);
    expect(buildRes.state.players.p1.constructZone.some(c => c.instanceId === 'con-red')).toBe(true);
    expect(buildRes.state.players.p1.hell.some(c => c.instanceId === 'con-gem-red')).toBe(true);
  });
});
