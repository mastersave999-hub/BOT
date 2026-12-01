import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, beforeEach } from 'vitest';
import {
  attemptInteractivePlacementResolution,
  attemptRuntimeCardResolution,
  modeAllowsAutoExecution,
  resetRuntimeFallbackForTests,
  setRuntimeExecutionMode,
  thaiFallbackReason
} from '../src/engine/ai/runtimeFallback.js';
import { isAutoExecutable, modeAfterAiCompile } from '../src/engine/ai/executionMode.js';
import { executeAstOneShot } from '../src/engine/ai/astEngineAdapter.js';
import { EFFECT_COMPILER_PROMPT_VERSION, COMPILE_SYSTEM_PROMPT } from '../src/engine/ai/effectCompilerCore.js';
import { EffectCache, InMemoryLruEffectCacheStore, currentCacheVersionContext } from '../src/engine/ai/effectCache.js';
import { detectAvatarTriggerHints } from '../src/engine/abilityEngine.js';
import type { AiEffectAst, AiEffectClause } from '../src/engine/ai/effectAst.js';
import type { Card, CardInstance, GameState } from '../src/engine/types.js';
import { ManualOverrideBanner, ManualOverrideControls } from '../src/components/game/Phase5Modals.js';

let counter = 0;

function makeCard(overrides: Partial<Card> = {}): Card {
  counter += 1;
  return {
    printId: `UNLOCK-${counter}`,
    name: `การ์ดทดสอบ ${counter}`,
    type: 'Avatar',
    soi: 1,
    cost: 1,
    gem: 1,
    power: 3,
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

function buildState(p1: Partial<{
  deck: CardInstance[];
  hand: CardInstance[];
  avatarZone: CardInstance[];
  constructZone: CardInstance[];
  magicZone: CardInstance[];
  hell: CardInstance[];
  darkDimension: CardInstance[];
  lifeDeck: CardInstance[];
}> = {}, p2: Partial<{
  deck: CardInstance[];
  hand: CardInstance[];
  avatarZone: CardInstance[];
  constructZone: CardInstance[];
  magicZone: CardInstance[];
  hell: CardInstance[];
  darkDimension: CardInstance[];
  lifeDeck: CardInstance[];
}> = {}): GameState {
  return {
    id: 'unlock-ai-test',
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
        id: 'p1', name: 'Player 1', seat: 0,
        deck: p1.deck ?? [],
        hand: p1.hand ?? [],
        lifeDeck: p1.lifeDeck ?? [makeInstance(makeCard({ type: 'Life' }), 'p1-life-1', 'p1')],
        avatarZone: p1.avatarZone ?? [],
        constructZone: p1.constructZone ?? [],
        magicZone: p1.magicZone ?? [],
        hell: p1.hell ?? [],
        darkDimension: p1.darkDimension ?? [],
        isCritical: false,
        reactMagicBudget: { ownTurnRemaining: 1, opponentTurnRemaining: 1 },
        usedMagicTypesThisTurn: new Set()
      },
      p2: {
        id: 'p2', name: 'Player 2', seat: 1,
        deck: p2.deck ?? [],
        hand: p2.hand ?? [],
        lifeDeck: p2.lifeDeck ?? [makeInstance(makeCard({ type: 'Life' }), 'p2-life-1', 'p2')],
        avatarZone: p2.avatarZone ?? [],
        constructZone: p2.constructZone ?? [],
        magicZone: p2.magicZone ?? [],
        hell: p2.hell ?? [],
        darkDimension: p2.darkDimension ?? [],
        isCritical: false,
        reactMagicBudget: { ownTurnRemaining: 1, opponentTurnRemaining: 1 },
        usedMagicTypesThisTurn: new Set()
      }
    }
  };
}

function clause(overrides: Partial<AiEffectClause> & { sourceText: string }): AiEffectClause {
  return { conditions: [], effects: [], continuousEffects: [], unresolved: [], ...overrides } as AiEffectClause;
}

function ast(printId: string, clauses: AiEffectClause[]): AiEffectAst {
  return { status: 'COMPILE_CANDIDATE', printId, clauses, unsupportedReasons: [] };
}

describe('Unlock Full AI Effect Execution across BOT primitives, triggers, AUTO_CANDIDATE, and visible fallback reasons', () => {
  beforeEach(() => {
    resetRuntimeFallbackForTests();
  });

  it('allows validated AUTO_CANDIDATE cards to execute live while blocking AUTO_DISABLED and MANUAL', () => {
    expect(modeAfterAiCompile({ fullySupported: true })).toBe('AUTO_CANDIDATE');
    expect(isAutoExecutable({
      printId: 'P1', effectHash: 'abc', rulebookVersion: '3.2', astSchemaVersion: '1', mode: 'AUTO_CANDIDATE'
    })).toBe(true);
    expect(isAutoExecutable({
      printId: 'P2', effectHash: 'abc', rulebookVersion: '3.2', astSchemaVersion: '1', mode: 'AUTO_VERIFIED'
    })).toBe(true);
    expect(isAutoExecutable({
      printId: 'P3', effectHash: 'abc', rulebookVersion: '3.2', astSchemaVersion: '1', mode: 'MANUAL'
    })).toBe(false);
    expect(isAutoExecutable({
      printId: 'P4', effectHash: 'abc', rulebookVersion: '3.2', astSchemaVersion: '1', mode: 'AUTO_DISABLED'
    })).toBe(false);
    expect(modeAllowsAutoExecution('AUTO_CANDIDATE')).toBe(true);
    expect(modeAllowsAutoExecution('AUTO_DISABLED')).toBe(false);
    expect(modeAllowsAutoExecution('MANUAL')).toBe(false);
  });

  it('bumps compiler prompt version to v4 and teaches all new Thai-to-AST primitives including modal_choice', () => {
    expect(EFFECT_COMPILER_PROMPT_VERSION).toBe('4');
    expect(COMPILE_SYSTEM_PROMPT).toContain('banish_from_hell');
    expect(COMPILE_SYSTEM_PROMPT).toContain('search_deck');
    expect(COMPILE_SYSTEM_PROMPT).toContain('return_to_hand');
    expect(COMPILE_SYSTEM_PROMPT).toContain('send_to_dark_dimension');
    expect(COMPILE_SYSTEM_PROMPT).toContain('create_token');
    expect(COMPILE_SYSTEM_PROMPT).toContain('if_condition');
    expect(COMPILE_SYSTEM_PROMPT).toContain('modal_choice');
    expect(COMPILE_SYSTEM_PROMPT).toContain('face_up_life');
  });

  it('executes banish_from_hell, search_deck (with mandatory shuffle), return_to_hand, send_to_dark_dimension, create_token, and if_condition', () => {
    const redHellCard = makeInstance(makeCard({ color: 'แดง', name: 'วิญญาณแดง' }), 'h1', 'p1');
    const blueDeckCard = makeInstance(makeCard({ color: 'ฟ้า', symbol: 'เอเลี่ยน', cost: 2, name: 'สายฟ้า' }), 'd1', 'p1');
    const decoyDeckCard = makeInstance(makeCard({ color: 'แดง', symbol: 'เทพ', cost: 4, name: 'เทวดา' }), 'd2', 'p1');
    const p1RedAvatar = makeInstance(makeCard({ color: 'แดง', symbol: 'เทพ', name: 'อวาตาร์แดง' }), 'a1', 'p1');
    const p2Avatar = makeInstance(makeCard({ color: 'ม่วง', name: 'เป้าหมายคู่แข่ง' }), 'o1', 'p2');
    const p2Construct = makeInstance(makeCard({ type: 'Construct', name: 'ป้อมคู่แข่ง' }), 'c1', 'p2');

    const base = buildState(
      { avatarZone: [p1RedAvatar], hell: [redHellCard], deck: [decoyDeckCard, blueDeckCard] },
      { avatarZone: [p2Avatar], constructZone: [p2Construct] }
    );

    // 1. search_deck with unique match moves card to hand AND shuffles Deck
    const searchRes = executeAstOneShot(base, ast('S1', [
      clause({
        sourceText: 'ค้นหาการ์ดสีฟ้าจาก Deck 1 ใบขึ้นมือ แล้วสับ Deck',
        effects: [{
          kind: 'search_deck',
          cardType: 'Avatar',
          color: 'ฟ้า',
          costAtMost: 3,
          count: 1
        }]
      })
    ]), { actorId: 'p1', sourceInstanceId: 'a1' });
    expect(searchRes.ok).toBe(true);
    if (searchRes.ok) {
      expect(searchRes.state.players.p1.hand.map(c => c.instanceId)).toEqual(['d1']);
      expect(searchRes.state.players.p1.deck.map(c => c.instanceId)).toEqual(['d2']);
    }

    // 2. banish_from_hell
    const banishRes = executeAstOneShot(base, ast('B1', [
      clause({
        sourceText: 'ส่งการ์ดในนรก 1 ใบไปมิติมืด',
        effects: [{
          kind: 'banish_from_hell',
          cardType: 'ANY',
          count: 1
        }]
      })
    ]), { actorId: 'p1', sourceInstanceId: 'a1' });
    expect(banishRes.ok).toBe(true);
    if (banishRes.ok) {
      expect(banishRes.state.players.p1.hell).toHaveLength(0);
      expect(banishRes.state.players.p1.darkDimension.map(c => c.instanceId)).toEqual(['h1']);
    }

    // 3. return_to_hand + send_to_dark_dimension
    const moveRes = executeAstOneShot(base, ast('M1', [
      clause({
        sourceText: 'ดีด Avatar คู่แข่งขึ้นมือ และส่ง Construct คู่แข่งไปมิติมืด',
        effects: [
          { kind: 'return_to_hand', target: 'selected_avatar' },
          { kind: 'send_to_dark_dimension', target: 'selected_construct' }
        ]
      })
    ]), { actorId: 'p1', sourceInstanceId: 'a1', selectedTargetIds: ['o1', 'c1'] });
    expect(moveRes.ok).toBe(true);
    if (moveRes.ok) {
      expect(moveRes.state.players.p2.avatarZone).toHaveLength(0);
      expect(moveRes.state.players.p2.hand.map(c => c.instanceId)).toEqual(['o1']);
      expect(moveRes.state.players.p2.constructZone).toHaveLength(0);
      expect(moveRes.state.players.p2.darkDimension.map(c => c.instanceId)).toEqual(['c1']);
    }

    // 4. create_token + change_symbol on source_avatar + grant_keyword + if_condition(avatar_color)
    const complexRes = executeAstOneShot(base, ast('C1', [
      clause({
        sourceText: 'ถ้ามี Avatar สีแดงบนสนาม สร้าง Token ทหาร 1 ตัว เปลี่ยน Symbol เป็น ยักษ์ และรับ ลูกฮึด',
        effects: [{
          kind: 'if_condition',
          conditions: [{ kind: 'avatar_color', controller: 'self', color: 'แดง', minCount: 1 }],
          thenEffects: [
            { kind: 'create_token', name: 'ทหาร Token', power: 2, color: 'แดง', symbol: 'ทหาร', count: 1 },
            { kind: 'change_symbol', target: 'source_avatar', symbol: 'ยักษ์', duration: 'END_OF_TURN' },
            { kind: 'grant_keyword', target: 'source_avatar', keyword: 'ลูกฮึด', expiresAtTurnNumberOffset: 1 }
          ],
          elseEffects: [
            { kind: 'draw_self', count: 1 }
          ]
        }]
      })
    ]), { actorId: 'p1', sourceInstanceId: 'a1' });
    expect(complexRes.ok).toBe(true);
    if (complexRes.ok) {
      expect(complexRes.state.players.p1.avatarZone).toHaveLength(2);
      expect(complexRes.state.players.p1.avatarZone[1].card.type).toBe('Token');
      expect(complexRes.state.players.p1.avatarZone[1].card.name).toBe('ทหาร Token');
      expect(complexRes.state.players.p1.avatarZone[0].layerModifiers.some(m => m.symbolMod === 'ยักษ์')).toBe(true);
      expect(complexRes.state.players.p1.avatarZone[0].keywordGrants?.some(g => g.keyword === 'ลูกฮึด')).toBe(true);
    }
  });

  it('dispatches Avatar ON_SUMMON, ON_ATTACK, and ON_DESTROY triggers selectively via runtimeFallback without false positives on keyword reminder text', async () => {
    const multiTriggerText = 'จุติ: สร้าง Token นกไฟ 1 ตัว (POWER 1)\nเมื่อ Avatar ใบนี้โจมตี: POWER +2 จนจบเทิร์น\nคำสั่งเสีย: ส่งการ์ดในนรก 1 ใบไปมิติมืด และจั่วการ์ด 1 ใบ';
    const card = makeCard({ printId: 'MULTI-1', name: 'เทพอเนกประสงค์', type: 'Avatar', mainEffect: multiTriggerText });
    const hints = detectAvatarTriggerHints(card);
    expect(hints).toEqual({ hasOnSummon: true, hasOnAttack: true, hasOnDestroy: true });

    // Reminder text on สามัคคี must NOT trigger false ON_ATTACK or ON_DESTROY hints
    const uniteCard = makeCard({
      printId: 'UNITE-1',
      name: 'พลทหาร',
      mainEffect: 'สามัคคี (เปลี่ยนการ์ดนี้ที่อยู่บน Avatar Zone ในสภาพตื่นเป็นสภาพนอนบน และนำ POWER การ์ดนี้ไปเพิ่มให้กับ Avatar ที่สั่งโจมตี) เมื่อ Avatar ใบนี้ไม่ถูกทำลายจากการต่อสู้'
    });
    expect(detectAvatarTriggerHints(uniteCard)).toEqual({ hasOnSummon: false, hasOnAttack: false, hasOnDestroy: false });

    const avatar = makeInstance(card, 'hero-1', 'p1');
    const state = buildState({
      avatarZone: [avatar],
      hell: [makeInstance(makeCard({ name: 'เศษวิญญาณ' }), 'hell-1', 'p1')],
      deck: [
        makeInstance(makeCard(), 'd1', 'p1'),
        makeInstance(makeCard(), 'd2', 'p1')
      ]
    });

    const cache = new EffectCache(new InMemoryLruEffectCacheStore());
    cache.putCompile({
      printId: card.printId,
      mainEffect: multiTriggerText,
      context: currentCacheVersionContext('gemini-3.5-flash-lite'),
      ast: ast(card.printId, [
        clause({ sourceText: 'จุติ: สร้าง Token นกไฟ 1 ตัว (POWER 1)', timing: { mode: 'AUTOMATIC', event: 'AVATAR_SUMMONED' }, effects: [{ kind: 'create_token', name: 'นกไฟ', power: 1, count: 1 }] }),
        clause({ sourceText: 'เมื่อ Avatar ใบนี้โจมตี: POWER +2 จนจบเทิร์น', timing: { mode: 'AUTOMATIC', event: 'ATTACK_DECLARED' }, effects: [{ kind: 'modify_power', target: 'source_avatar', amount: 2, duration: 'END_OF_TURN' }] }),
        clause({ sourceText: 'คำสั่งเสีย: ส่งการ์ดในนรก 1 ใบไปมิติมืด และจั่วการ์ด 1 ใบ', timing: { mode: 'AUTOMATIC', event: 'AVATAR_DESTROYED' }, effects: [{ kind: 'banish_from_hell', cardType: 'ANY', count: 1 }, { kind: 'draw_self', count: 1 }] })
      ]),
      fullySupported: true
    });

    // 1. ON_ATTACK fires only ATTACK_DECLARED clause (not token creation or draw)
    const atkOutcome = await attemptInteractivePlacementResolution(state, avatar, {
      actorId: 'p1',
      triggerEvent: 'ATTACK_DECLARED',
      cache
    });
    expect(atkOutcome.outcome).toBe('EXECUTED');
    if (atkOutcome.outcome === 'EXECUTED') {
      expect(atkOutcome.state.players.p1.hand).toHaveLength(0);
      expect(atkOutcome.state.players.p1.avatarZone).toHaveLength(1);
      expect(atkOutcome.state.players.p1.avatarZone[0].layerModifiers.some(m => m.powerMod === 2)).toBe(true);
    }

    // 2. ON_DESTROY fires only AVATAR_DESTROYED clause (banishes 1 from hell + draws 1)
    const destOutcome = await attemptInteractivePlacementResolution(state, avatar, {
      actorId: 'p1',
      triggerEvent: 'AVATAR_DESTROYED',
      cache
    });
    expect(destOutcome.outcome).toBe('EXECUTED');
    if (destOutcome.outcome === 'EXECUTED') {
      expect(destOutcome.state.players.p1.hell).toHaveLength(0);
      expect(destOutcome.state.players.p1.darkDimension).toHaveLength(1);
      expect(destOutcome.state.players.p1.hand).toHaveLength(1);
    }

    // 3. ON_SUMMON with includeJuti=false skips จุติ clause
    const freeSummonOutcome = await attemptInteractivePlacementResolution(state, avatar, {
      actorId: 'p1',
      triggerEvent: 'AVATAR_SUMMONED',
      includeJuti: false,
      cache
    });
    expect(freeSummonOutcome.outcome).toBe('EXECUTED');
    if (freeSummonOutcome.outcome === 'EXECUTED') {
      expect(freeSummonOutcome.state.players.p1.avatarZone).toHaveLength(1);
      expect(freeSummonOutcome.state.players.p1.hand).toHaveLength(0);
    }
  });

  it('surfaces exact fallback reasons (Missing GEMINI_API_KEY, API Timeout, unsupported Thai phrase) and displays them in Manual UI', async () => {
    expect(thaiFallbackReason('AI_COMPILE_NEEDS_MANUAL', 'MISSING_API_KEY')).toContain('Missing GEMINI_API_KEY');
    expect(thaiFallbackReason('AI_COMPILE_TRANSIENT', 'TIMEOUT')).toContain('API Timeout');
    expect(thaiFallbackReason('AI_COMPILE_NEEDS_MANUAL', 'ความสามารถสลับมิติซับซ้อน')).toContain('ความสามารถสลับมิติซับซ้อน');

    const unverified = makeCard({ printId: 'ERR-1', type: 'Magic', subtype: 'Normal', mainEffect: 'ความสามารถพิเศษจากต่างโลก 99' });
    const inst = makeInstance(unverified, 'm-err', 'p1');
    const state = buildState();

    const missingKeyOutcome = await attemptRuntimeCardResolution(state, inst, {
      actorId: 'p1',
      fetchCompile: async () => ({ fallback: true, reason: 'MISSING_API_KEY' })
    });
    expect(missingKeyOutcome.outcome).toBe('MANUAL');
    if (missingKeyOutcome.outcome === 'MANUAL') {
      expect(missingKeyOutcome.reason).toContain('Missing GEMINI_API_KEY');
    }

    setRuntimeExecutionMode(unverified.printId, 'AUTO_DISABLED');
    const blockedOutcome = await attemptInteractivePlacementResolution(state, inst, {
      actorId: 'p1',
      fetchCompile: async () => ({ fallback: true, reason: 'TIMEOUT' })
    });
    expect(blockedOutcome.outcome).toBe('MANUAL');
    if (blockedOutcome.outcome === 'MANUAL') {
      expect(blockedOutcome.reason).toContain('Missing GEMINI_API_KEY'); // cached NEEDS_MANUAL detail preserved!
    }

    const controlsHtml = renderToStaticMarkup(
      React.createElement(ManualOverrideControls, {
        state,
        actorId: 'p1',
        manualCard: {
          instanceId: inst.instanceId,
          card: unverified,
          status: 'UNSUPPORTED',
          fallbackReason: missingKeyOutcome.outcome === 'MANUAL' ? missingKeyOutcome.reason : ''
        },
        onSubmit: () => {},
        onClose: () => {}
      })
    );
    expect(controlsHtml).toContain('data-testid="manual-fallback-reason"');
    expect(controlsHtml).toContain('Missing GEMINI_API_KEY');

    const bannerHtml = renderToStaticMarkup(
      React.createElement(ManualOverrideBanner, {
        pending: {
          commandId: 'cmd-1',
          actorId: 'p1',
          action: { kind: 'DRAW', playerId: 'p1', count: 1 },
          approvals: [],
          requiredApproverIds: ['p2'],
          context: {
            cardName: unverified.name,
            cardStatus: 'UNSUPPORTED',
            fallbackReason: 'API Timeout (คำขอหมดเวลา 5 วินาที)'
          }
        },
        state,
        meId: 'p2',
        onApprove: () => {},
        onReject: () => {}
      })
    );
    expect(bannerHtml).toContain('API Timeout');
  });
});
