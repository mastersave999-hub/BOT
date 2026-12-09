import { describe, expect, it } from 'vitest';
import type { Card, CardInstance, GameState, PlayerState } from '../src/engine/types.js';
import { getCardCopyLimit, validateDeck } from '../src/engine/deckValidator.js';
import { resolveEffectPlan, resolveTopDeckGuess } from '../src/engine/effectResolver.js';
import { parseCardText, toTriggerAbility } from '../src/engine/cardTextAdapter.js';
import { avatarHasKeyword } from '../src/engine/abilityEngine.js';
import { declareDuo } from '../src/engine/combatKeywords.js';
import { moveCardBetweenZones } from '../src/engine/gameRules.js';
import { recomputeContinuousEffects } from '../src/engine/continuousEffects.js';
import { calculateNetPower } from '../src/engine/layers.js';
import {
  deriveLegalActivatedAbilities,
  deriveLegalAvatarActions,
  deriveLegalHandActions,
  deriveLegalSummonSlots,
  describeBlockedHandReason
} from '../src/engine/legalActions.js';
import { runAiTurnStep, shouldAiAct } from '../src/engine/ai/aiDriver.js';
import { resolveDeckChoice, scoutCards } from '../src/engine/deckOperations.js';
import {
  decodeNetMessage,
  encodeNetMessage,
  isLegalGameStateSync,
  isTopDeckGuessCommandCurrent,
  redactLifeCardsForViewer
} from '../src/engine/multiplayer.js';
import { executeAstOneShot } from '../src/engine/ai/astEngineAdapter.js';
import { passReactionPriority } from '../src/engine/reactionEngine.js';
import type { AiEffectAst } from '../src/engine/ai/effectAst.js';
import { EFFECT_COMPILER_PROMPT_VERSION } from '../src/engine/ai/effectCompilerCore.js';
import { EFFECT_CACHE_PROMPT_VERSION } from '../src/engine/ai/effectCache.js';

function makeCard(overrides: Partial<Card> & { name: string }): Card {
  return {
    printId: overrides.printId ?? 'P2-TEST',
    name: overrides.name,
    type: overrides.type ?? 'Avatar',
    subtype: overrides.subtype ?? null,
    soi: overrides.soi ?? 1,
    color: overrides.color ?? 'แดง',
    cost: overrides.cost ?? 1,
    gem: overrides.gem ?? 1,
    power: overrides.power ?? 3,
    symbol: overrides.symbol ?? 'เทพ',
    rarity: overrides.rarity ?? 'C',
    mainEffect: overrides.mainEffect ?? '',
    isOnlyOne: overrides.isOnlyOne ?? false,
    isBias: overrides.isBias ?? false,
    isCollab: overrides.isCollab ?? false,
    imageUrl: overrides.imageUrl ?? 'https://example.com/card.png'
  };
}

function makeInstance(card: Card, instanceId: string, ownerId: string, controllerId = ownerId): CardInstance {
  return {
    instanceId,
    card,
    ownerId,
    originalOwnerId: ownerId,
    controllerId,
    isRested: false,
    isFaceUp: true,
    attachedInstances: [],
    layerModifiers: []
  };
}

function makePlayer(id: string, name: string, seat: number, partial: Partial<PlayerState> = {}): PlayerState {
  return {
    id,
    name,
    seat,
    deck: partial.deck ?? Array.from({ length: 10 }, (_, idx) =>
      makeInstance(makeCard({ name: `DeckCard-${id}-${idx}`, printId: `D-${id}-${idx}` }), `${id}-deck-${idx}`, id)),
    hand: partial.hand ?? [],
    lifeDeck: partial.lifeDeck ?? Array.from({ length: 5 }, (_, idx) => ({
      ...makeInstance(makeCard({ name: `Life-${id}-${idx}`, type: 'Life', printId: `L-${id}-${idx}` }), `${id}-life-${idx}`, id),
      isFaceUp: false
    })),
    avatarZone: partial.avatarZone ?? [],
    constructZone: partial.constructZone ?? [],
    magicZone: partial.magicZone ?? [],
    hell: partial.hell ?? [],
    darkDimension: partial.darkDimension ?? [],
    isCritical: partial.isCritical ?? false,
    reactMagicBudget: partial.reactMagicBudget ?? { ownTurnRemaining: 1, opponentTurnRemaining: 1 },
    usedMagicTypesThisTurn: partial.usedMagicTypesThisTurn ?? new Set(),
    ...partial
  };
}

function makeBaseState(p1Partial: Partial<PlayerState> = {}, p2Partial: Partial<PlayerState> = {}): GameState {
  return {
    id: 'p2-mechanics-test',
    mode: 'DUEL',
    ruleMode: 'HYBRID',
    playerOrder: ['p1', 'p2'],
    currentTurnPlayerIndex: 0,
    currentPhase: 'MAIN',
    turnNumber: 2,
    roundNumber: 2,
    stateRevision: 1,
    landMagicZone: null,
    eventLog: [],
    players: {
      p1: makePlayer('p1', 'Player 1', 0, p1Partial),
      p2: makePlayer('p2', 'Player 2', 1, p2Partial)
    }
  };
}

describe('P2 Engine Mechanics (P2.1 -> P2.4)', () => {
  describe('P2.1: Copy-Limit Override (รัททาทุย / เอเจ้นท์สมูท 50 copies)', () => {
    it('extracts copy limit 50 for printed 50-copy cards, 1 for Only #1, and 4 for normal cards', () => {
      const rat = makeCard({
        printId: 'CC01-024',
        name: 'รัททาทุย',
        mainEffect: 'สามัคคี\n#การ์ดใบนี้ สามารถใส่ใน Deck จำนวนได้มากสุด 50 ใบ'
      });
      const promoRat = makeCard({
        printId: 'PRMO-001',
        name: 'รัททาทุย',
        mainEffect: 'สามัคคี\n#การ์ดใบนี้ สามารถใส่ในเด็คจำนวนได้มากสุด 50 ใบ'
      });
      const smooth = makeCard({
        printId: 'BT08-009',
        name: 'เอเจ้นท์สมูท',
        mainEffect: '#การ์ดใบนี้ สามารถใส่ใน Deck จำนวนได้มากสุด 50 ใบ'
      });
      const onlyOne = makeCard({ printId: 'ONLY-1', name: 'แชมป์หนึ่งเดียว', isOnlyOne: true });
      const normal = makeCard({ printId: 'NORM-1', name: 'ตัวประกอบทั่วไป' });

      expect(getCardCopyLimit(rat)).toBe(50);
      expect(getCardCopyLimit(promoRat)).toBe(50);
      expect(getCardCopyLimit(smooth)).toBe(50);
      expect(getCardCopyLimit(onlyOne)).toBe(1);
      expect(getCardCopyLimit(normal)).toBe(4);
    });

    it('validates a 50-card Main Deck with 49 copies of รัททาทุย + 1 Only #1 and rejects 5 copies of a normal card', () => {
      const rat = makeCard({
        printId: 'ODY1-019',
        name: 'รัททาทุย',
        mainEffect: 'สามัคคี การ์ดใบนี้ สามารถใส่ใน Deck จำนวนได้มากสุด 50 ใบ'
      });
      const onlyOne = makeCard({ printId: 'ONLY-1', name: 'หัวหน้าหนู', isOnlyOne: true });
      const mainDeck = [...Array.from({ length: 49 }, () => rat), onlyOne];
      const lifeDeck = Array.from({ length: 5 }, (_, idx) =>
        makeCard({ printId: `LIFE-${idx}`, name: `ไลฟ์-${idx}`, type: 'Life' }));

      const valid = validateDeck(mainDeck, lifeDeck);
      expect(valid.isValid).toBe(true);
      expect(valid.errors).toEqual([]);

      const normal = makeCard({ printId: 'NORM-1', name: 'ตัวประกอบทั่วไป' });
      const badDeck = [
        ...Array.from({ length: 5 }, () => normal),
        ...Array.from({ length: 44 }, () => rat),
        onlyOne
      ];
      const invalid = validateDeck(badDeck, lifeDeck);
      expect(invalid.isValid).toBe(false);
      expect(invalid.errors.some(e => e.includes('ตัวประกอบทั่วไป') && e.includes('4'))).toBe(true);
    });
  });

  describe('P2.2: Alternative Win & Post-Win Guards', () => {
    it('BT05-059 รหัสดำ sacrifices 4 uniquely named Super Air Avatars and wins immediately when opponent has <= 2 facedown LIFE', () => {
      const cherdchai = makeInstance(makeCard({ name: 'คุณเชิดชัย Super Air', power: 3 }), 'sa-1', 'p1');
      const plane = makeInstance(makeCard({ name: 'เครื่องบิน Super Air', power: 2 }), 'sa-2', 'p1');
      const pilotA = makeInstance(makeCard({ name: 'กัปตัน Super Air', power: 2 }), 'sa-3', 'p1');
      const pilotB = makeInstance(makeCard({ name: 'แอร์โฮสเตส Super Air', power: 1 }), 'sa-4', 'p1');
      const p2Life = Array.from({ length: 5 }, (_, i) => ({
        ...makeInstance(makeCard({ name: `Life-${i}`, type: 'Life' }), `p2-l-${i}`, 'p2'),
        isFaceUp: i < 3 // 2 facedown remaining
      }));

      const state = makeBaseState(
        { avatarZone: [cherdchai, plane, pilotA, pilotB] },
        { lifeDeck: p2Life }
      );

      const res = resolveEffectPlan(state, {
        actorId: 'p1',
        effects: [
          { kind: 'bt05_059_black_code', playerId: 'p1', targetPlayerId: 'p2' },
          // Subsequent step must stop immediately once winnerId is set:
          { kind: 'draw', playerId: 'p2', count: 1 }
        ]
      });

      expect(res.ok).toBe(true);
      expect(res.state.players.p1.avatarZone).toHaveLength(0);
      expect(res.state.players.p1.hell).toHaveLength(4);
      expect(res.state.winnerId).toBe('p1');
      expect(res.state.winReason).toContain('รหัสดำ');
      // Subsequent effect did NOT draw for p2 after alternative win triggered:
      expect(res.state.players.p2.hand).toHaveLength(0);
    });

    it('BT05-059 รหัสดำ flips 3 opponent LIFE cards face-up without winning when opponent has >= 3 facedown LIFE', () => {
      const cherdchai = makeInstance(makeCard({ name: 'คุณเชิดชัย Super Air' }), 'sa-1', 'p1');
      const plane = makeInstance(makeCard({ name: 'เครื่องบิน Super Air' }), 'sa-2', 'p1');
      const pilotA = makeInstance(makeCard({ name: 'กัปตัน Super Air' }), 'sa-3', 'p1');
      const pilotB = makeInstance(makeCard({ name: 'แอร์โฮสเตส Super Air' }), 'sa-4', 'p1');

      const state = makeBaseState({ avatarZone: [cherdchai, plane, pilotA, pilotB] });
      const res = resolveEffectPlan(state, {
        actorId: 'p1',
        effects: [{ kind: 'bt05_059_black_code', playerId: 'p1', targetPlayerId: 'p2' }]
      });

      expect(res.ok).toBe(true);
      expect(res.state.winnerId).toBeUndefined();
      expect(res.state.players.p2.lifeDeck.filter(l => l.isFaceUp)).toHaveLength(3);
    });

    it('supports declare_alternative_win conditions for บลัดดี้แมรี่ & พระไตรปิฎก and AI AST declare_alternative_win', () => {
      const evilSpirits = [0, 1, 2].map(i =>
        makeInstance(makeCard({ name: `วิญญาณร้าย ${i + 1}` }), `spirit-${i}`, 'p1'));
      const bloodyState = makeBaseState({ darkDimension: evilSpirits });
      const bloodyRes = resolveEffectPlan(bloodyState, {
        actorId: 'p1',
        effects: [{
          kind: 'declare_alternative_win',
          winnerId: 'p1',
          reason: 'วิญญาณร้าย 3 ใบในมิติมืด',
          condition: { kind: 'DARK_DIMENSION_NAMED_COUNT_AT_LEAST', playerId: 'p1', nameIncludes: 'วิญญาณร้าย', minCount: 3 }
        }]
      });
      expect(bloodyRes.ok).toBe(true);
      expect(bloodyRes.state.winnerId).toBe('p1');

      const pilgrims = ['พระถังซัมจั๋ง', 'ซุนหงอคง', 'ตือโป๊ยก่าย', 'ซัวเจ๋ง'].map((name, i) =>
        makeInstance(makeCard({ name }), `pilgrim-${i}`, 'p1'));
      const books = [0, 1, 2].map(i =>
        makeInstance(makeCard({ name: 'พระไตรปิฎก', type: 'Magic', subtype: 'Normal' }), `book-${i}`, 'p1'));
      const triptikaState = makeBaseState({ avatarZone: pilgrims, magicZone: books });
      const triptikaRes = resolveEffectPlan(triptikaState, {
        actorId: 'p1',
        effects: [{
          kind: 'declare_alternative_win',
          winnerId: 'p1',
          reason: 'พระไตรปิฎกครบ 3 ใบ',
          condition: { kind: 'SHINING_JOURNEY_TRIPTIKA', playerId: 'p1' }
        }]
      });
      expect(triptikaRes.ok).toBe(true);
      expect(triptikaRes.state.winnerId).toBe('p1');

      const ast: AiEffectAst = {
        status: 'COMPILE_CANDIDATE',
        printId: 'WIN-AST',
        clauses: [{
          sourceText: 'ชนะเกมทันที',
          conditions: [],
          effects: [{ kind: 'declare_alternative_win', winner: 'self', reason: 'AI Win Condition' }],
          continuousEffects: [],
          unresolved: []
        }],
        unsupportedReasons: []
      };
      const astRes = executeAstOneShot(makeBaseState(), ast, { actorId: 'p1' });
      expect(astRes.ok).toBe(true);
      expect(astRes.state.winnerId).toBe('p1');
    });

    it('Edge-case 2: immediately halts legalActions, aiDriver, and multiplayer sync once state.winnerId is set', () => {
      const handAvatar = makeInstance(makeCard({
        name: 'นักสู้',
        cost: 0,
        gem: 0,
        mainEffect: 'สั่งใช้ จากบนมือ : จั่วการ์ด 1 ใบ'
      }), 'h-1', 'p1');
      const fieldAvatar = makeInstance(makeCard({
        name: 'ยอดนักรบ',
        mainEffect: 'สั่งใช้ : จั่วการ์ด 1 ใบ'
      }), 'f-1', 'p1');

      const finishedState: GameState = {
        ...makeBaseState({ hand: [handAvatar], avatarZone: [fieldAvatar] }),
        currentPhase: 'BATTLE',
        winnerId: 'p1',
        winReason: 'ชนะด้วยรหัสดำ'
      };

      expect(deriveLegalHandActions(finishedState, 'p1', handAvatar)).toEqual([]);
      expect(deriveLegalSummonSlots(finishedState, 'p1', handAvatar)).toEqual([]);
      expect(describeBlockedHandReason(finishedState, 'p1', handAvatar)).toBe('เกมจบแล้ว');
      expect(deriveLegalAvatarActions(finishedState, 'p1', fieldAvatar)).toEqual([]);
      expect(deriveLegalActivatedAbilities(finishedState, 'p1', fieldAvatar, 'avatarZone')).toEqual([]);

      expect(shouldAiAct(finishedState, 'p1')).toBe(false);
      expect(shouldAiAct(finishedState, 'p2')).toBe(false);
      const aiOutcome = runAiTurnStep(finishedState, 'p1');
      expect(aiOutcome.kind).toBe('DONE');
      expect(aiOutcome.winnerId).toBe('p1');
      expect(aiOutcome.state).toBe(finishedState);

      const forgedNext = { ...finishedState, currentPhase: 'END' as const, stateRevision: 2 };
      expect(isLegalGameStateSync(finishedState, forgedNext, 'p1')).toBe(false);
    });
  });

  describe('P2.3: คู่หู ([Link ...]) & Summon-with-Granted-Ability (แห่หัว)', () => {
    it('recognizes [Link ...] as คู่หู, enforces partner name, emits DUO_ENTERED triggers, and breaks pair on exit', () => {
      const hanuman = makeInstance(makeCard({
        printId: 'SD09-001',
        name: 'หนุมาน วานรวายุ',
        mainEffect: '[Link นิลพัท วานรสีกาฬ]'
      }), 'hanuman-1', 'p1');
      const nilaphat = makeInstance(makeCard({
        printId: 'SD09-002',
        name: 'นิลพัท วานรสีกาฬ',
        mainEffect: '[Link หนุมาน วานรวายุ]'
      }), 'nilaphat-1', 'p1');
      // Attach explicit DUO_ENTERED trigger matching SD09-002's "[Link] entered -> spawn Token"
      nilaphat.triggerAbilities = [{
        id: 'sd09-002-duo',
        eventType: 'DUO_ENTERED',
        eventSubject: 'SOURCE',
        effects: [{ kind: 'create_token', playerId: 'p1', count: 1, name: 'Token วานร', power: 2, color: 'แดง' }]
      }];
      const wrongAlly = makeInstance(makeCard({ name: 'ลิงตัวอื่น' }), 'other-1', 'p1');

      expect(avatarHasKeyword(hanuman, 'คู่หู', 2)).toBe(true);
      expect(avatarHasKeyword(nilaphat, 'คู่หู', 2)).toBe(true);

      const base = makeBaseState({ avatarZone: [hanuman, wrongAlly, nilaphat] });
      // Wrong partner must fail:
      expect(declareDuo(base, hanuman.instanceId, wrongAlly.instanceId)).toBeNull();
      // Derive DECLARE_DUO in MAIN phase:
      expect(deriveLegalAvatarActions(base, 'p1', hanuman).map(a => a.kind)).toContain('DECLARE_DUO');

      // Right partner succeeds & queues DUO_ENTERED trigger onto reactionWindow -> resolve chain -> spawns Token วานร!
      const paired = declareDuo(base, hanuman.instanceId, nilaphat.instanceId);
      expect(paired).not.toBeNull();
      const updatedHanuman = paired!.players.p1.avatarZone.find(c => c.instanceId === hanuman.instanceId)!;
      const updatedNilaphat = paired!.players.p1.avatarZone.find(c => c.instanceId === nilaphat.instanceId)!;
      expect(updatedHanuman.duoWithInstanceId).toBe(nilaphat.instanceId);
      expect(updatedHanuman.controlChangeImmune).toBe(true);
      expect(updatedNilaphat.duoWithInstanceId).toBe(hanuman.instanceId);
      expect(updatedNilaphat.controlChangeImmune).toBe(true);
      let afterDuoTrigger = paired!;
      if (afterDuoTrigger.reactionWindow) {
        const p1 = passReactionPriority(afterDuoTrigger, afterDuoTrigger.reactionWindow.priorityPlayerId);
        expect(p1.ok).toBe(true);
        const p2 = p1.state.reactionWindow ? passReactionPriority(p1.state, p1.state.reactionWindow.priorityPlayerId) : p1;
        expect(p2.ok).toBe(true);
        afterDuoTrigger = p2.state;
      }
      expect(afterDuoTrigger.players.p1.avatarZone.some(c => c.card.name === 'Token วานร' && c.card.type === 'Token')).toBe(true);

      // Leaving Avatar Zone breaks the partner's link & control immunity:
      const exited = moveCardBetweenZones(paired!, {
        instanceId: hanuman.instanceId,
        actorId: 'p1',
        destination: 'hell',
        destinationPlayerId: 'p1',
        effectMove: true
      });
      expect(exited.ok).toBe(true);
      const partnerAfterExit = exited.state.players.p1.avatarZone.find(c => c.instanceId === nilaphat.instanceId)!;
      expect(partnerAfterExit.duoWithInstanceId).toBeUndefined();
      expect(partnerAfterExit.controlChangeImmune).toBe(false);
    });

    it('AI Bot automatically declares eligible Duo links during Main Phase', () => {
      const hanuman = makeInstance(makeCard({ name: 'หนุมาน วานรวายุ', mainEffect: '[Link นิลพัท วานรสีกาฬ]' }), 'h-1', 'p1');
      const nilaphat = makeInstance(makeCard({ name: 'นิลพัท วานรสีกาฬ', mainEffect: '[Link หนุมาน วานรวายุ]' }), 'n-1', 'p1');
      const state = makeBaseState({ avatarZone: [hanuman, nilaphat], hand: [] });
      const outcome = runAiTurnStep(state, 'p1');
      expect(outcome.kind).toBe('APPLIED');
      expect(outcome.state.players.p1.avatarZone[0].duoWithInstanceId).toBe('n-1');
      expect(outcome.state.players.p1.avatarZone[1].duoWithInstanceId).toBe('h-1');
    });

    it('summon_from_deck (พี่โปจิ) stamps summonedByCardName and upgrades BT09-002 เนอร์เกิ้ล เนียร์ aura from +1 to +2', () => {
      const pochi = makeInstance(makeCard({
        printId: 'BT09-017',
        name: 'พี่โปจิ เจ้าลัทธิแห่หัว'
      }), 'pochi-1', 'p1');
      const nergalDeck = makeInstance(makeCard({
        printId: 'BT09-002',
        name: 'เนอร์เกิ้ล เนียร์ สมาชิกลัทธิแห่หัว',
        power: 2,
        mainEffect: 'ต่อเนื่อง Avatar "แห่หัว" ใบอื่นบน Avatar Zone ฝ่ายเรา POWER +1 อัตโนมัติ ถ้า Avatar ใบนี้ถูก อัญเชิญมาด้วยความสามารถของ พี่โปจิ เจ้าลัทธิ แห่หัว การ์ดใบนี้จะถูกเปลี่ยนความสามารถเป็น \n"ต่อเนื่อง {red Avatar "แห่หัว" ใบอื่นบน Avatar Zone ฝ่ายเรา POWER +2"}'
      }), 'nergal-1', 'p1');
      const allyCultist = makeInstance(makeCard({
        printId: 'BT09-034',
        name: 'ปอนด์ สมาชิกลัทธิแห่หัว',
        power: 3
      }), 'ally-1', 'p1');

      // Normal field presence without Pochi summon -> +1 POWER to ally:
      const normalState = recomputeContinuousEffects(makeBaseState({ avatarZone: [nergalDeck, allyCultist] }));
      expect(calculateNetPower(normalState.players.p1.avatarZone.find(c => c.instanceId === 'ally-1')!)).toBe(4);

      // Summoned from deck by พี่โปจิ -> upgrades to +2 POWER to other แห่หัว Avatars:
      const stateBeforeSummon = makeBaseState({
        avatarZone: [pochi, allyCultist],
        deck: [nergalDeck]
      });
      const res = resolveEffectPlan(stateBeforeSummon, {
        actorId: 'p1',
        sourceInstanceId: pochi.instanceId,
        effects: [{
          kind: 'summon_from_deck',
          playerId: 'p1',
          nameIncludes: 'เนอร์เกิ้ลเนียร์',
          summonedByCardName: 'พี่โปจิ เจ้าลัทธิแห่หัว'
        }]
      });
      expect(res.ok).toBe(true);
      const summonedNergal = res.state.players.p1.avatarZone.find(c => c.instanceId === 'nergal-1')!;
      expect(summonedNergal.summonedByCardName).toBe('พี่โปจิ เจ้าลัทธิแห่หัว');
      const buffedAlly = res.state.players.p1.avatarZone.find(c => c.instanceId === 'ally-1')!;
      // Base 3 + 2 = 5 (no double-counting +1 and +2):
      expect(calculateNetPower(buffedAlly)).toBe(5);
    });
  });

  describe('P2.4: Top-Deck Guess, Scry Top Reorder, AI Bot & Zero-Leak Multiplayer', () => {
    it('supports topOrderAllowed in Scry Reorder and resolves topOrderIds via both engine and AI Bot', () => {
      const top0 = makeInstance(makeCard({ name: 'Magic Weak', type: 'Magic', cost: 1, power: 0 }), 'top-0', 'p1');
      const top1 = makeInstance(makeCard({ name: 'Avatar Boss', type: 'Avatar', cost: 2, power: 6 }), 'top-1', 'p1');
      const top2 = makeInstance(makeCard({ name: 'Construct Support', type: 'Construct', cost: 2, power: 0 }), 'top-2', 'p1');
      const rest = makeInstance(makeCard({ name: 'Bottom Card', type: 'Avatar', cost: 1, power: 1 }), 'rest-3', 'p1');

      const state = makeBaseState({ deck: [top0, top1, top2, rest] });
      const scouted = scoutCards(state, 'p1', 3, {
        destination: 'deck',
        selectedDeckPosition: 'top',
        unselectedDeckPosition: 'bottom',
        topOrderAllowed: true,
        minSelect: 3,
        maxSelect: 3
      });
      expect(scouted.ok).toBe(true);
      expect(scouted.state.pendingDeckChoice?.topOrderAllowed).toBe(true);

      // Human chooses explicit top order [top2, top0, top1]:
      const humanResolved = resolveDeckChoice(scouted.state, 'p1', ['top-0', 'top-1', 'top-2'], scouted.state.stateRevision!, {
        topOrderIds: ['top-2', 'top-0', 'top-1']
      });
      expect(humanResolved.ok).toBe(true);
      expect(humanResolved.state.players.p1.deck.slice(0, 3).map(c => c.instanceId)).toEqual(['top-2', 'top-0', 'top-1']);

      // AI Bot resolves pending topOrderAllowed without stalling:
      expect(shouldAiAct(scouted.state, 'p1')).toBe(true);
      const aiOutcome = runAiTurnStep(scouted.state, 'p1');
      expect(aiOutcome.kind).toBe('APPLIED');
      expect(aiOutcome.state.pendingDeckChoice).toBeUndefined();
      // AI prioritizes high-power Avatar on top:
      expect(aiOutcome.state.players.p1.deck[0].instanceId).toBe('top-1');
    });

    it('Edge-case 1: guess_top_deck fizzles cleanly when opponent deck has 0 cards (never opens hanging prompt)', () => {
      const saihei = makeInstance(makeCard({ printId: 'BT07-034', name: 'ตำรวจนอกเครื่องแบบ ไซเฮย์' }), 'saihei-1', 'p1');
      const state = makeBaseState({ hand: [saihei] }, { deck: [] });
      const parsed = parseCardText({
        ...saihei.card,
        mainEffect: 'เทิร์นละครั้ง สั่งใช้ จากบนมือ : ประกาศประเภทของการ์ดใบบนสุดของ Deck ฝ่ายตรงข้าม จากนั้น สอดแนม Deck ฝ่ายตรงข้าม 1 ใบ'
      });
      expect(parsed.status).toBe('PARSED_READY');

      const res = resolveEffectPlan(state, {
        actorId: 'p1',
        sourceInstanceId: saihei.instanceId,
        effects: [{
          kind: 'guess_top_deck',
          casterPlayerId: 'p1',
          targetPlayerId: 'p2',
          sourceInstanceId: saihei.instanceId,
          onMatchEffects: [{ kind: 'summon_from_hand', playerId: 'p1', instanceId: saihei.instanceId }],
          onMissEffects: [{ kind: 'discard_cards', playerId: 'p1', count: 1, instanceIds: [saihei.instanceId] }]
        }]
      });

      expect(res.ok).toBe(true);
      expect(res.state.pendingTopDeckGuess).toBeUndefined();
      expect(res.state.eventLog.some(e => e.type === 'TOP_DECK_GUESS_FIZZLED')).toBe(true);
      // Card remains in hand cleanly:
      expect(res.state.players.p1.hand).toHaveLength(1);
    });

    it('BT07-034 ไซเฮย์: handles guess match (summons self & sends scouted to Hell) and guess miss (leaves top card & discards self)', () => {
      const saihei = makeInstance(makeCard({ printId: 'BT07-034', name: 'ตำรวจนอกเครื่องแบบ ไซเฮย์' }), 'saihei-1', 'p1');
      const p2TopAvatar = makeInstance(makeCard({ name: 'ผู้ต้องสงสัย', type: 'Avatar' }), 'p2-top', 'p2');
      const state = makeBaseState({ hand: [saihei] }, { deck: [p2TopAvatar] });

      const opened = resolveEffectPlan(state, {
        actorId: 'p1',
        sourceInstanceId: saihei.instanceId,
        effects: [{
          kind: 'guess_top_deck',
          casterPlayerId: 'p1',
          targetPlayerId: 'p2',
          sourceInstanceId: saihei.instanceId,
          sourceCardName: saihei.card.name,
          onMatchEffects: [
            { kind: 'summon_from_hand', playerId: 'p1', instanceId: saihei.instanceId },
            { kind: 'send_to_hell', targetId: '__SCOUTED_TOP_CARD__' }
          ],
          onMissEffects: [
            { kind: 'discard_cards', playerId: 'p1', count: 1, instanceIds: [saihei.instanceId] }
          ]
        }]
      });
      expect(opened.ok).toBe(true);
      expect(opened.state.pendingTopDeckGuess?.casterPlayerId).toBe('p1');

      // Match path ('Avatar'):
      const matchRes = resolveTopDeckGuess(opened.state, 'p1', 'Avatar', opened.state.pendingTopDeckGuess!.expectedRevision, 'cmd-match');
      expect(matchRes.ok).toBe(true);
      expect(matchRes.state.pendingTopDeckGuess).toBeUndefined();
      expect(matchRes.state.players.p1.avatarZone.some(c => c.instanceId === saihei.instanceId)).toBe(true);
      expect(matchRes.state.players.p2.hell.some(c => c.instanceId === p2TopAvatar.instanceId)).toBe(true);

      // Miss path ('Magic'):
      const missRes = resolveTopDeckGuess(opened.state, 'p1', 'Magic', opened.state.pendingTopDeckGuess!.expectedRevision, 'cmd-miss');
      expect(missRes.ok).toBe(true);
      expect(missRes.state.pendingTopDeckGuess).toBeUndefined();
      expect(missRes.state.players.p1.hell.some(c => c.instanceId === saihei.instanceId)).toBe(true);
      expect(missRes.state.players.p2.deck[0].instanceId).toBe(p2TopAvatar.instanceId);
    });

    it('Multiplayer Zero Info Leak & Authoritative Resolution + AI Bot resolution', () => {
      const secretOppCard = makeInstance(makeCard({ name: 'ไพ่ลับฝั่งโฮสต์', type: 'Construct' }), 'secret-opp-top', 'p1');
      const hostState = makeBaseState({ deck: [secretOppCard] }, {});
      const opened = resolveEffectPlan(hostState, {
        actorId: 'p2',
        effects: [{
          kind: 'guess_top_deck',
          casterPlayerId: 'p2',
          targetPlayerId: 'p1',
          sourceCardName: 'ตำรวจไฟแรง เอนโว่',
          onMatchEffects: [{ kind: 'send_to_hell', targetId: '__SCOUTED_TOP_CARD__' }],
          onMissEffects: []
        }]
      });
      expect(opened.ok).toBe(true);

      // Guest (p2) view redacted by Host must NEVER reveal secretOppCard's name, printId, or type:
      const guestView = redactLifeCardsForViewer(opened.state, 'p2');
      const serialized = JSON.stringify(guestView);
      expect(serialized).not.toContain('ไพ่ลับฝั่งโฮสต์');
      expect(guestView.players.p1.deck[0].card.printId).toBe('hidden-private-card');
      expect(guestView.pendingTopDeckGuess?.casterPlayerId).toBe('p2');
      expect(guestView.pendingTopDeckGuess?.allowedGuesses).toEqual(['Avatar', 'Magic', 'Construct']);

      // Validate TOP_DECK_GUESS_COMMAND codec & Host authority check:
      const cmd = {
        type: 'TOP_DECK_GUESS_COMMAND' as const,
        command: {
          playerId: 'p2',
          commandId: 'guest-guess-1',
          expectedRevision: guestView.pendingTopDeckGuess!.expectedRevision,
          declaredGuess: 'Construct' as const
        }
      };
      const decoded = decodeNetMessage(encodeNetMessage(cmd));
      expect(decoded).toEqual(cmd);
      expect(isTopDeckGuessCommandCurrent(opened.state, cmd.command, 'p2')).toBe(true);
      // Wrong sender spoofing fails closed:
      expect(isTopDeckGuessCommandCurrent(opened.state, cmd.command, 'p1')).toBe(false);

      const hostResolved = resolveTopDeckGuess(opened.state, 'p2', cmd.command.declaredGuess, cmd.command.expectedRevision, cmd.command.commandId);
      expect(hostResolved.ok).toBe(true);
      expect(hostResolved.state.players.p1.hell.some(c => c.instanceId === 'secret-opp-top')).toBe(true);

      // AI Bot resolves pendingTopDeckGuess automatically without soft-lock:
      expect(shouldAiAct(opened.state, 'p2')).toBe(true);
      const aiGuessOutcome = runAiTurnStep(opened.state, 'p2');
      expect(aiGuessOutcome.kind).toBe('APPLIED');
      expect(aiGuessOutcome.state.pendingTopDeckGuess).toBeUndefined();
    });

    it('bumps EFFECT_COMPILER_PROMPT_VERSION and EFFECT_CACHE_PROMPT_VERSION to v9', () => {
      expect(EFFECT_COMPILER_PROMPT_VERSION).toBe('9');
      expect(EFFECT_CACHE_PROMPT_VERSION).toBe('9');
    });
  });
});
