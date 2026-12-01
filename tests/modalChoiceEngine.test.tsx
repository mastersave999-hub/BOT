import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, beforeEach } from 'vitest';
import { executeCardAbility } from '../src/engine/abilityEngine.js';
import { resolveModalChoice } from '../src/engine/modalChoice.js';
import { resolveHellChoice } from '../src/engine/hellChoice.js';
import { resolveDeckChoice } from '../src/engine/deckOperations.js';
import { shouldAiAct, runAiTurnStep } from '../src/engine/ai/aiDriver.js';
import {
  decodeNetMessage,
  encodeNetMessage,
  isModalChoiceCommandCurrent
} from '../src/engine/multiplayer.js';
import {
  validateCompiledAst,
  type AiEffectAst,
  type AiEffectClause
} from '../src/engine/ai/effectAst.js';
import {
  analyzeAstClauseRequirements,
  executeAstClause,
  executeAstOneShot
} from '../src/engine/ai/astEngineAdapter.js';
import {
  attemptInteractivePlacementResolution,
  resetRuntimeFallbackForTests
} from '../src/engine/ai/runtimeFallback.js';
import { EffectCache, InMemoryLruEffectCacheStore, currentCacheVersionContext } from '../src/engine/ai/effectCache.js';
import { AiInteractivePromptModal } from '../src/components/game/AiInteractivePromptModal.js';
import { ModalChoiceModal } from '../src/components/game/Phase5Modals.js';
import type { Card, CardInstance, GameState } from '../src/engine/types.js';

let seq = 0;

function makeCard(overrides: Partial<Card> = {}): Card {
  seq += 1;
  return {
    printId: `MC-${seq}`,
    name: `การ์ดทดสอบ ${seq}`,
    type: 'Avatar',
    soi: 1,
    cost: 3,
    gem: 1,
    power: 4,
    symbol: 'เทพ',
    color: 'แดง',
    rarity: 'R',
    mainEffect: '',
    isOnlyOne: false,
    isBias: false,
    isCollab: false,
    imageUrl: 'https://example.com/card.png',
    ...overrides
  };
}

function makeKd01015Card(): Card {
  return makeCard({
    printId: 'KD01-015',
    name: 'เลือกมันสำหรับพวก จน !!!',
    type: 'Magic',
    subtype: 'Normal',
    cost: 2,
    gem: 1,
    power: 0,
    symbol: '-',
    color: 'ไร้สี',
    mainEffect: [
      'เลือกปฏิบัติ :',
      '1) นำ Avatar Cost 5 หรือต่ำกว่า จาก นรก ฝ่ายเรา ขึ้นมือ 1 ใบ ยกเว้นการ์ด {only}',
      '2) นำ Avatar ที่มี Cost 5 หรือต่ำกว่า จาก Deck ฝ่ายเรา ขึ้นมือ 1 ใบ ยกเว้นการ์ด {only} 1 แล้วสับ Deck',
      'ถ้า Life Card ของเราถูกหงายตั้งแต่ 4 ใบขึ้นไปและหงายมากกว่าฝ่ายตรงข้าม ทำความสามารถ 1) และ 2)'
    ].join('\n')
  });
}

function makeInstance(card: Card, id: string, ownerId: string, overrides: Partial<CardInstance> = {}): CardInstance {
  return {
    instanceId: id,
    card,
    ownerId,
    originalOwnerId: ownerId,
    controllerId: ownerId,
    isRested: false,
    isFaceUp: true,
    attachedInstances: [],
    layerModifiers: [],
    ...overrides
  };
}

function makeLifeCards(ownerId: string, faceUpCount: number, totalCount = 5): CardInstance[] {
  return Array.from({ length: totalCount }, (_, i) =>
    makeInstance(makeCard({ type: 'Life', name: `Life ${ownerId} #${i + 1}` }), `${ownerId}-life-${i + 1}`, ownerId, {
      isFaceUp: i < faceUpCount
    })
  );
}

function totalCards(state: GameState): number {
  return Object.values(state.players).reduce(
    (sum, p) =>
      sum +
      p.deck.length +
      p.hand.length +
      p.lifeDeck.length +
      p.avatarZone.length +
      p.constructZone.length +
      p.magicZone.length +
      p.hell.length +
      p.darkDimension.length,
    state.landMagicZone ? 1 : 0
  );
}

function buildDuelState(
  p1Overrides: Partial<{
    deck: CardInstance[];
    hand: CardInstance[];
    magicZone: CardInstance[];
    hell: CardInstance[];
    avatarZone: CardInstance[];
    lifeFaceUp: number;
  }> = {},
  p2Overrides: Partial<{
    deck: CardInstance[];
    hand: CardInstance[];
    hell: CardInstance[];
    avatarZone: CardInstance[];
    lifeFaceUp: number;
  }> = {}
): GameState {
  return {
    id: 'modal-choice-test',
    mode: 'DUEL',
    ruleMode: 'HYBRID',
    playerOrder: ['p1', 'p2'],
    currentTurnPlayerIndex: 0,
    currentPhase: 'MAIN',
    turnNumber: 2,
    roundNumber: 2,
    stateRevision: 10,
    landMagicZone: null,
    eventLog: [],
    gameEvents: [],
    players: {
      p1: {
        id: 'p1',
        name: 'ผู้เล่น 1',
        seat: 0,
        deck: p1Overrides.deck ?? [],
        hand: p1Overrides.hand ?? [],
        lifeDeck: makeLifeCards('p1', p1Overrides.lifeFaceUp ?? 1),
        avatarZone: p1Overrides.avatarZone ?? [],
        constructZone: [],
        magicZone: p1Overrides.magicZone ?? [],
        hell: p1Overrides.hell ?? [],
        darkDimension: [],
        isCritical: false,
        reactMagicBudget: { ownTurnRemaining: 1, opponentTurnRemaining: 1 },
        usedMagicTypesThisTurn: new Set()
      },
      p2: {
        id: 'p2',
        name: 'ผู้เล่น 2',
        seat: 1,
        deck: p2Overrides.deck ?? [],
        hand: p2Overrides.hand ?? [],
        lifeDeck: makeLifeCards('p2', p2Overrides.lifeFaceUp ?? 1),
        avatarZone: p2Overrides.avatarZone ?? [],
        constructZone: [],
        magicZone: [],
        hell: p2Overrides.hell ?? [],
        darkDimension: [],
        isCritical: false,
        reactMagicBudget: { ownTurnRemaining: 1, opponentTurnRemaining: 1 },
        usedMagicTypesThisTurn: new Set()
      }
    }
  };
}

function astClause(overrides: Partial<AiEffectClause> & { sourceText: string }): AiEffectClause {
  return { conditions: [], effects: [], continuousEffects: [], unresolved: [], ...overrides } as AiEffectClause;
}

describe('Modal Choice ("เลือกปฏิบัติ") Engine & "เลือกมันสำหรับพวก จน !!!"', () => {
  beforeEach(() => {
    resetRuntimeFallbackForTests();
  });

  it('prompts player to choose Option 1 or Option 2 when face-up LIFE < 4, keeps Magic in Limbo until resolved, and resolves ONLY Option 1', () => {
    const magic = makeInstance(makeKd01015Card(), 'kd-magic', 'p1');
    const hellOnly = makeInstance(makeCard({ name: 'การ์ดโอนลี่นรก', cost: 2, isOnlyOne: true }), 'h-only', 'p1');
    const hellHigh = makeInstance(makeCard({ name: 'การ์ดแพงนรก', cost: 6 }), 'h-high', 'p1');
    const hellValid = makeInstance(makeCard({ name: 'ผู้ช่วยนรก', cost: 4 }), 'h-valid', 'p1');
    const deckOnly = makeInstance(makeCard({ name: 'การ์ดโอนลี่เด็ค', cost: 3, isOnlyOne: true }), 'd-only', 'p1');
    const deckValid = makeInstance(makeCard({ name: 'ผู้ช่วยเด็ค', cost: 5 }), 'd-valid', 'p1');

    const state = buildDuelState(
      {
        magicZone: [magic],
        hell: [hellOnly, hellHigh, hellValid],
        deck: [deckOnly, deckValid],
        lifeFaceUp: 3 // < 4: no escalation!
      },
      { lifeFaceUp: 1 }
    );
    const initialCount = totalCards(state);

    const cast = executeCardAbility(state, 'p1', magic, 'MAGIC_CAST');
    expect(cast.state.pendingModalChoice).toBeDefined();
    expect(cast.state.pendingModalChoice?.options).toHaveLength(2);
    expect(cast.state.pendingModalChoice?.options[0].legal).toBe(true);
    expect(cast.state.pendingModalChoice?.options[1].legal).toBe(true);
    // Limbo invariant: Magic card remains in magicZone while modal choice is open
    expect(cast.state.players.p1.magicZone.map(c => c.instanceId)).toEqual(['kd-magic']);

    // Render check for ModalChoiceModal UI
    const modalHtml = renderToStaticMarkup(
      React.createElement(ModalChoiceModal, {
        pending: cast.state.pendingModalChoice!,
        submitted: false,
        onConfirm: () => {}
      })
    );
    expect(modalHtml).toContain('เลือกปฏิบัติ');
    expect(modalHtml).toContain('1)');
    expect(modalHtml).toContain('2)');

    // Choose Option 1 (Hell recovery, Cost <= 5, non-{only})
    const resolved = resolveModalChoice(
      cast.state,
      'p1',
      1,
      cast.state.pendingModalChoice!.expectedRevision,
      'modal-opt1'
    );
    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      expect(resolved.state.pendingModalChoice).toBeUndefined();
      expect(resolved.state.players.p1.hand.map(c => c.instanceId)).toEqual(['h-valid']);
      // Deck must remain untouched when only Option 1 was selected
      expect(resolved.state.players.p1.deck.map(c => c.instanceId)).toEqual(['d-only', 'd-valid']);
      // Magic moves to Hell after resolution
      expect(resolved.state.players.p1.magicZone).toHaveLength(0);
      expect(resolved.state.players.p1.hell.map(c => c.instanceId)).toContain('kd-magic');
      expect(resolved.state.players.p1.hell.map(c => c.instanceId)).not.toContain('h-valid');
      expect(totalCards(resolved.state)).toBe(initialCount);
    }
  });

  it('resolves ONLY Option 2 (Deck search Cost <= 5 non-{only} + shuffle) when chosen and face-up LIFE is tied (>= 4 but not strictly greater)', () => {
    const magic = makeInstance(makeKd01015Card(), 'kd-magic-2', 'p1');
    const hellValid = makeInstance(makeCard({ name: 'ผู้ช่วยนรก', cost: 2 }), 'h-ok', 'p1');
    const deckOnly = makeInstance(makeCard({ name: 'โอนลี่ในเด็ค', cost: 2, isOnlyOne: true }), 'd-only', 'p1');
    const deckHigh = makeInstance(makeCard({ name: 'ค่าร่ายหก', cost: 6 }), 'd-6', 'p1');
    const deckValid = makeInstance(makeCard({ name: 'นักรบคอสต์ห้า', cost: 5 }), 'd-ok', 'p1');
    const deckExtra = makeInstance(makeCard({ type: 'Magic', name: 'เวทเสริม', cost: 1 }), 'd-m', 'p1');

    const state = buildDuelState(
      {
        magicZone: [magic],
        hell: [hellValid],
        deck: [deckOnly, deckHigh, deckValid, deckExtra],
        lifeFaceUp: 4
      },
      { lifeFaceUp: 4 } // tied! NOT strictly greater than opponent -> must prompt!
    );

    const cast = executeCardAbility(state, 'p1', magic, 'MAGIC_CAST');
    expect(cast.state.pendingModalChoice).toBeDefined();

    const resolved = resolveModalChoice(
      cast.state,
      'p1',
      2,
      cast.state.pendingModalChoice!.expectedRevision,
      'modal-opt2'
    );
    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      expect(resolved.state.pendingModalChoice).toBeUndefined();
      // Option 2 picks d-ok (ignores d-only and d-6)
      expect(resolved.state.players.p1.hand.map(c => c.instanceId)).toEqual(['d-ok']);
      // Hell card h-ok was NOT recovered
      expect(resolved.state.players.p1.hell.map(c => c.instanceId)).toContain('h-ok');
      expect(resolved.state.players.p1.hell.map(c => c.instanceId)).toContain('kd-magic-2');
      expect(resolved.state.players.p1.magicZone).toHaveLength(0);
      expect(resolved.state.gameEvents?.some(e => e.event.type === 'DECK_SHUFFLED')).toBe(true);
    }
  });

  it('opens modal with unavailableReason when only 1 option is legal and aborts cleanly under All-or-Nothing when 0 options are legal', () => {
    const magic = makeInstance(makeKd01015Card(), 'kd-magic-edge', 'p1');
    const hellOnly = makeInstance(makeCard({ cost: 1, isOnlyOne: true }), 'h-only', 'p1');
    const deckValid = makeInstance(makeCard({ cost: 3 }), 'd-valid', 'p1');

    // Only Option 2 legal
    const oneLegalState = buildDuelState({
      magicZone: [magic],
      hell: [hellOnly],
      deck: [deckValid],
      lifeFaceUp: 2
    });
    const oneCast = executeCardAbility(oneLegalState, 'p1', magic, 'MAGIC_CAST');
    expect(oneCast.state.pendingModalChoice).toBeDefined();
    expect(oneCast.state.pendingModalChoice?.options[0].legal).toBe(false);
    expect(oneCast.state.pendingModalChoice?.options[0].unavailableReason).toBeTruthy();
    expect(oneCast.state.pendingModalChoice?.options[1].legal).toBe(true);

    // Clicking disabled Option 1 fails closed without mutation
    const badPick = resolveModalChoice(
      oneCast.state,
      'p1',
      1,
      oneCast.state.pendingModalChoice!.expectedRevision,
      'bad-opt1'
    );
    expect(badPick.ok).toBe(false);
    expect(badPick.state).toBe(oneCast.state);

    // 0 options legal -> All-or-Nothing abort (no modal opened, no zones touched)
    const zeroLegalState = buildDuelState({
      magicZone: [magic],
      hell: [hellOnly],
      deck: [makeInstance(makeCard({ cost: 6 }), 'd-6', 'p1')],
      lifeFaceUp: 2
    });
    const zeroCast = executeCardAbility(zeroLegalState, 'p1', magic, 'MAGIC_CAST');
    expect(zeroCast.state.pendingModalChoice).toBeUndefined();
    expect(zeroCast.state.players.p1.hand).toHaveLength(0);
    expect(zeroCast.logs.some(l => l.includes('จึงไม่ทำผลใด ๆ'))).toBe(true);
  });

  it('executes BOTH Option 1 and Option 2 in order when face-up LIFE >= 4 and strictly > surviving opponent (including AD_MUA with eliminated seat & multi-choice chaining)', () => {
    const magic = makeInstance(makeKd01015Card(), 'kd-both', 'p1');
    const hellA = makeInstance(makeCard({ name: 'ฮีโร่นรก A', cost: 2 }), 'h-a', 'p1');
    const hellB = makeInstance(makeCard({ name: 'ฮีโร่นรก B', cost: 4 }), 'h-b', 'p1');
    const hellOnly = makeInstance(makeCard({ name: 'โอนลี่นรก', cost: 1, isOnlyOne: true }), 'h-only', 'p1');
    const deckA = makeInstance(makeCard({ name: 'ฮีโร่เด็ค A', cost: 3 }), 'd-a', 'p1');
    const deckB = makeInstance(makeCard({ name: 'ฮีโร่เด็ค B', cost: 5 }), 'd-b', 'p1');
    const deckOnly = makeInstance(makeCard({ name: 'โอนลี่เด็ค', cost: 1, isOnlyOne: true }), 'd-only', 'p1');

    // AD_MUA 3-player state where eliminated p3 has 5 face-up LIFE, surviving p2 has 3 face-up LIFE, and p1 has 4 face-up LIFE
    const state: GameState = {
      ...buildDuelState(
        {
          magicZone: [magic],
          hell: [hellA, hellB, hellOnly],
          deck: [deckA, deckB, deckOnly],
          lifeFaceUp: 4
        },
        { lifeFaceUp: 3 }
      ),
      mode: 'AD_MUA',
      playerOrder: ['p1', 'p2', 'p3'],
      eliminatedPlayerIds: ['p3'],
      players: {
        ...buildDuelState(
          {
            magicZone: [magic],
            hell: [hellA, hellB, hellOnly],
            deck: [deckA, deckB, deckOnly],
            lifeFaceUp: 4
          },
          { lifeFaceUp: 3 }
        ).players,
        p3: {
          id: 'p3',
          name: 'ผู้เล่นตกรอบ',
          seat: 2,
          deck: [],
          hand: [],
          lifeDeck: makeLifeCards('p3', 5),
          avatarZone: [],
          constructZone: [],
          magicZone: [],
          hell: [],
          darkDimension: [],
          isCritical: false,
          reactMagicBudget: { ownTurnRemaining: 0, opponentTurnRemaining: 0 },
          usedMagicTypesThisTurn: new Set()
        }
      }
    };
    const countBefore = totalCards(state);

    const cast = executeCardAbility(state, 'p1', magic, 'MAGIC_CAST');
    // Since >1 Hell candidates match, Option 1 opens pendingHellChoice first with KD01_015_STEP2 queued, holding Magic in Limbo!
    expect(cast.state.pendingModalChoice).toBeUndefined();
    expect(cast.state.pendingHellChoice).toBeDefined();
    expect(cast.state.pendingHellChoice?.candidateInstanceIds).toEqual(['h-a', 'h-b']);
    expect(cast.state.pendingChoiceContinuation?.kind).toBe('KD01_015_STEP2');
    expect(cast.state.players.p1.magicZone.map(c => c.instanceId)).toEqual(['kd-both']);

    // Resolve Step 1 (Hell choice picks h-b) -> chains automatically into Step 2 (Deck choice over d-a, d-b)!
    const step1 = resolveHellChoice(
      cast.state,
      'p1',
      ['h-b'],
      cast.state.pendingHellChoice!.expectedRevision,
      'hell-step1'
    );
    expect(step1.ok).toBe(true);
    if (!step1.ok) return;
    expect(step1.state.players.p1.hand.map(c => c.instanceId)).toEqual(['h-b']);
    expect(step1.state.pendingHellChoice).toBeUndefined();
    expect(step1.state.pendingDeckChoice).toBeDefined();
    expect(step1.state.pendingDeckChoice?.candidateInstanceIds).toEqual(['d-a', 'd-b']);
    expect(step1.state.pendingChoiceContinuation?.kind).toBe('MAGIC_CLEANUP_TO_HELL');
    expect(step1.state.players.p1.magicZone.map(c => c.instanceId)).toEqual(['kd-both']);

    // Resolve Step 2 (Deck choice picks d-a) -> shuffles Deck and moves Magic from Limbo to Hell
    const step2 = resolveDeckChoice(
      step1.state,
      'p1',
      ['d-a'],
      step1.state.pendingDeckChoice!.expectedRevision,
      { commandId: 'deck-step2' }
    );
    expect(step2.ok).toBe(true);
    if (!step2.ok) return;
    expect(step2.state.pendingDeckChoice).toBeUndefined();
    expect(step2.state.pendingChoiceContinuation).toBeUndefined();
    expect(step2.state.players.p1.hand.map(c => c.instanceId)).toEqual(['h-b', 'd-a']);
    expect(step2.state.players.p1.magicZone).toHaveLength(0);
    expect(step2.state.players.p1.hell.map(c => c.instanceId)).toContain('kd-both');
    expect(step2.state.gameEvents?.some(e => e.event.type === 'DECK_SHUFFLED')).toBe(true);
    expect(totalCards(step2.state)).toBe(countBefore);
  });

  it('supports partial resolution ("ทำเท่าที่ทำได้") when doBoth triggers and only Deck (or only Hell) has valid targets', () => {
    // Case A: 0 valid Hell matches, 1 valid Deck match
    const magicA = makeInstance(makeKd01015Card(), 'kd-partial-a', 'p1');
    const stateA = buildDuelState(
      {
        magicZone: [magicA],
        hell: [makeInstance(makeCard({ cost: 2, isOnlyOne: true }), 'h-only', 'p1')],
        deck: [makeInstance(makeCard({ cost: 4 }), 'd-valid', 'p1')],
        lifeFaceUp: 4
      },
      { lifeFaceUp: 2 }
    );
    const resA = executeCardAbility(stateA, 'p1', magicA, 'MAGIC_CAST');
    expect(resA.state.pendingModalChoice).toBeUndefined();
    expect(resA.state.pendingHellChoice).toBeUndefined();
    expect(resA.state.pendingDeckChoice).toBeUndefined();
    expect(resA.state.players.p1.hand.map(c => c.instanceId)).toEqual(['d-valid']);
    expect(resA.state.gameEvents?.some(e => e.event.type === 'DECK_SHUFFLED')).toBe(true);

    // Case B: 1 valid Hell match, 0 valid Deck matches
    const magicB = makeInstance(makeKd01015Card(), 'kd-partial-b', 'p1');
    const stateB = buildDuelState(
      {
        magicZone: [magicB],
        hell: [makeInstance(makeCard({ cost: 3 }), 'h-valid', 'p1')],
        deck: [makeInstance(makeCard({ cost: 6 }), 'd-too-expensive', 'p1')],
        lifeFaceUp: 5
      },
      { lifeFaceUp: 1 }
    );
    const resB = executeCardAbility(stateB, 'p1', magicB, 'MAGIC_CAST');
    expect(resB.state.pendingModalChoice).toBeUndefined();
    expect(resB.state.players.p1.hand.map(c => c.instanceId)).toEqual(['h-valid']);
    expect(resB.state.players.p1.deck.map(c => c.instanceId)).toEqual(['d-too-expensive']);
  });

  it('supports AI AST modal_choice: validates AST, opens AiInteractivePromptModal, executes selected branch, and escalates with executeAllIf', async () => {
    const modalAst: AiEffectAst = {
      status: 'COMPILE_CANDIDATE',
      printId: 'AI-MODAL-1',
      unsupportedReasons: [],
      clauses: [
        astClause({
          sourceText: 'เลือกปฏิบัติ : 1) จั่วการ์ด 1 ใบ 2) Avatar ฝ่ายเรา 1 ใบ POWER +3 จนจบเทิร์น ถ้า Life Card ของเราถูกหงายตั้งแต่ 4 ใบขึ้นไปและหงายมากกว่าฝ่ายตรงข้าม ทำความสามารถ 1) และ 2)',
          effects: [
            {
              kind: 'modal_choice',
              promptLabel: 'เลือกปฏิบัติ : เลือกทำ 1 ข้อ',
              executeAllIf: {
                kind: 'face_up_life',
                controller: 'self',
                comparison: 'at_least',
                value: 4,
                moreThanOpponent: true
              },
              options: [
                [
                  astClause({
                    sourceText: '1) จั่วการ์ด 1 ใบ',
                    effects: [{ kind: 'draw_self', count: 1 }]
                  })
                ],
                [
                  astClause({
                    sourceText: '2) Avatar ฝ่ายเรา 1 ใบ POWER +3 จนจบเทิร์น',
                    selector: {
                      controller: 'self',
                      cardTypes: ['Avatar'],
                      zones: ['Avatar Zone']
                    },
                    effects: [{ kind: 'modify_power', target: 'selected_avatar', amount: 3, duration: 'END_OF_TURN' }]
                  })
                ]
              ]
            }
          ]
        })
      ]
    };

    const validation = validateCompiledAst(modalAst, modalAst.clauses[0].sourceText, modalAst.printId);
    expect(validation.ok).toBe(true);

    const avatar = makeInstance(makeCard({ name: 'นักรบสายฟ้า', power: 4 }), 'a1', 'p1');
    const sourceMagic = makeInstance(
      makeCard({
        printId: 'AI-MODAL-1',
        type: 'Magic',
        subtype: 'Normal',
        name: 'เวทเลือกปฏิบัติ AI',
        mainEffect: modalAst.clauses[0].sourceText
      }),
      'm1',
      'p1'
    );
    const deckCard = makeInstance(makeCard({ name: 'การ์ดบนสุด' }), 'd1', 'p1');

    // Empty deck -> Option 1 illegal, Option 2 legal
    const emptyDeckState = buildDuelState({
      avatarZone: [avatar],
      deck: [],
      magicZone: [sourceMagic],
      lifeFaceUp: 2
    });
    const reqPartial = analyzeAstClauseRequirements(emptyDeckState, modalAst, 0, {
      actorId: 'p1',
      sourceInstanceId: 'm1'
    });
    expect(reqPartial.status).toBe('NEEDS_INPUT');
    expect(reqPartial.modalPrompt).toBeDefined();
    expect(reqPartial.modalPrompt?.options[0].legal).toBe(false);
    expect(reqPartial.modalPrompt?.options[0].unavailableReason).toBeTruthy();
    expect(reqPartial.modalPrompt?.options[1].legal).toBe(true);

    // Render AiInteractivePromptModal with modalPrompt -> disabled Option 1 shows reason, Option 2 enabled
    const uiHtml = renderToStaticMarkup(
      React.createElement(AiInteractivePromptModal, {
        prompt: {
          sourceCard: sourceMagic,
          ast: modalAst,
          requirements: reqPartial,
          mode: 'PLACEMENT',
          logType: 'MAGIC',
          baseState: emptyDeckState
        },
        actorId: 'p1',
        onConfirm: () => {},
        onCancel: () => {}
      })
    );
    expect(uiHtml).toContain('เลือกปฏิบัติ');
    expect(uiHtml).toContain('ใช้ไม่ได้:');

    // With deck populated -> choose Option 1 via runtimeFallback interactive resolution
    const fullState = buildDuelState({
      avatarZone: [avatar],
      deck: [deckCard],
      magicZone: [sourceMagic],
      lifeFaceUp: 2
    });
    const cache = new EffectCache(new InMemoryLruEffectCacheStore());
    cache.putCompile({
      printId: sourceMagic.card.printId,
      mainEffect: sourceMagic.card.mainEffect,
      context: currentCacheVersionContext('gemini-3.5-flash-lite'),
      ast: modalAst,
      fullySupported: true
    });

    const firstStep = await attemptInteractivePlacementResolution(fullState, sourceMagic, {
      actorId: 'p1',
      cache
    });
    expect(firstStep.outcome).toBe('NEEDS_INPUT');
    if (firstStep.outcome === 'NEEDS_INPUT') {
      expect(firstStep.requirements.modalPrompt?.options.every(o => o.legal)).toBe(true);
    }

    const chosenOpt1 = await attemptInteractivePlacementResolution(fullState, sourceMagic, {
      actorId: 'p1',
      selectedModalOptionIndex: 0,
      cache
    });
    expect(chosenOpt1.outcome).toBe('EXECUTED');
    if (chosenOpt1.outcome === 'EXECUTED') {
      expect(chosenOpt1.state.players.p1.hand.map(c => c.instanceId)).toEqual(['d1']);
      // Option 2 (+3 power) was NOT applied
      expect(chosenOpt1.state.players.p1.avatarZone[0].layerModifiers).toHaveLength(0);
    }

    // Escalation satisfied (faceUp >= 4 and > opponent): executes BOTH branches automatically without modal prompt
    const escalatedState = buildDuelState(
      {
        avatarZone: [avatar],
        deck: [deckCard],
        magicZone: [sourceMagic],
        lifeFaceUp: 4
      },
      { lifeFaceUp: 2 }
    );
    const escalated = executeAstOneShot(escalatedState, modalAst, {
      actorId: 'p1',
      sourceInstanceId: 'm1',
      selectedTargetIds: ['a1']
    });
    expect(escalated.ok).toBe(true);
    if (escalated.ok) {
      expect(escalated.state.players.p1.hand.map(c => c.instanceId)).toEqual(['d1']);
      expect(escalated.state.players.p1.avatarZone[0].layerModifiers.some(m => m.powerMod === 3)).toBe(true);
    }

    // Clean check: executeAstClause selecting Option 2 with target binds target properly
    const opt2Res = executeAstClause(fullState, modalAst, 0, {
      actorId: 'p1',
      sourceInstanceId: 'm1',
      selectedModalOptionIndex: 1,
      selectedTargetIds: ['a1']
    });
    expect(opt2Res.ok).toBe(true);
    if (opt2Res.ok) {
      expect(opt2Res.state.players.p1.hand).toHaveLength(0);
      expect(opt2Res.state.players.p1.avatarZone[0].layerModifiers.some(m => m.powerMod === 3)).toBe(true);
    }
  });

  it('enforces negative security/idempotency checks across modalChoice, multiplayer codec, and AI driver', () => {
    const magic = makeInstance(makeKd01015Card(), 'kd-sec', 'p1');
    const state = buildDuelState({
      magicZone: [magic],
      hell: [makeInstance(makeCard({ cost: 2 }), 'h1', 'p1')],
      deck: [makeInstance(makeCard({ cost: 2 }), 'd1', 'p1')],
      lifeFaceUp: 1
    });

    const cast = executeCardAbility(state, 'p1', magic, 'MAGIC_CAST');
    const modalState = cast.state;
    const rev = modalState.pendingModalChoice!.expectedRevision;

    // 1. Unauthorized viewer rejected
    expect(resolveModalChoice(modalState, 'p2', 1, rev, 'cmd-unauth').ok).toBe(false);
    // 2. Stale revision rejected
    expect(resolveModalChoice(modalState, 'p1', 1, rev - 1, 'cmd-stale').ok).toBe(false);
    // 3. Invalid option index rejected
    expect(resolveModalChoice(modalState, 'p1', 99, rev, 'cmd-bad-opt').ok).toBe(false);
    // 4. Multiplayer command codec & validation
    const encoded = encodeNetMessage({
      type: 'MODAL_CHOICE_COMMAND',
      command: { playerId: 'p1', commandId: 'net-1', expectedRevision: rev, selectedOptionIndex: 1 }
    });
    const decoded = decodeNetMessage(encoded);
    expect(decoded?.type).toBe('MODAL_CHOICE_COMMAND');
    if (decoded?.type === 'MODAL_CHOICE_COMMAND') {
      expect(isModalChoiceCommandCurrent(modalState, decoded.command, 'p1')).toBe(true);
      expect(isModalChoiceCommandCurrent(modalState, decoded.command, 'p2')).toBe(false);
    }
    expect(decodeNetMessage(JSON.stringify({
      type: 'MODAL_CHOICE_COMMAND',
      command: { playerId: 'p1', commandId: 'bad', expectedRevision: -1, selectedOptionIndex: 1 }
    }))).toBeNull();

    // 5. Duplicate commandId rejected after first execution
    const first = resolveModalChoice(modalState, 'p1', 1, rev, 'dup-cmd');
    expect(first.ok).toBe(true);
    if (first.ok) {
      const replayState = { ...modalState, processedCommandIds: first.state.processedCommandIds };
      expect(resolveModalChoice(replayState, 'p1', 1, rev, 'dup-cmd').ok).toBe(false);
    }

    // 6. AI driver resolves pendingModalChoice cleanly
    expect(shouldAiAct(modalState, 'p1')).toBe(true);
    expect(shouldAiAct(modalState, 'p2')).toBe(false);
    const aiStep = runAiTurnStep(modalState, 'p1');
    expect(aiStep.kind).toBe('APPLIED');
    expect(aiStep.state.pendingModalChoice).toBeUndefined();
    expect(aiStep.state.players.p1.hand).toHaveLength(1);
    expect(aiStep.state.players.p1.magicZone).toHaveLength(0);
  });
});
