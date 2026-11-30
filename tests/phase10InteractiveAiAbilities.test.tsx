import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it } from 'vitest';
import { CardDetailModal } from '../src/components/game/CardDetailModal';
import { AiInteractivePromptModal } from '../src/components/game/AiInteractivePromptModal';
import {
  analyzeAstClauseRequirements,
  executeAstClause,
  type AstAdapterContext
} from '../src/engine/ai/astEngineAdapter';
import type { AiEffectAst, AiEffectClause } from '../src/engine/ai/effectAst';
import { EffectCache, InMemoryLruEffectCacheStore, currentCacheVersionContext } from '../src/engine/ai/effectCache';
import {
  RUNTIME_CACHE_MODEL_ID,
  attemptActivatedClauseExecution,
  attemptInteractivePlacementResolution,
  inspectCompiledActivatedClauses,
  resetRuntimeFallbackForTests
} from '../src/engine/ai/runtimeFallback';
import { recomputeContinuousEffects } from '../src/engine/continuousEffects';
import { moveCardBetweenZones } from '../src/engine/gameRules';
import { canPayGenericGemCost, validateGenericGemPayment } from '../src/engine/gemPayment';
import { calculateNetPower } from '../src/engine/layers';
import { isGameStateValidForSync, isLegalGameStateSync } from '../src/engine/multiplayer';
import { executeDrawPhase, finishEndPhaseTurn } from '../src/engine/turnEngine';
import type { Card, CardInstance, GameState, PlayerState } from '../src/engine/types';

const CTX = currentCacheVersionContext(RUNTIME_CACHE_MODEL_ID);

function makeCard(id: string, overrides: Partial<Card> = {}): CardInstance {
  const ownerId = id.startsWith('p3') ? 'p3' : id.startsWith('p2') ? 'p2' : 'p1';
  return {
    instanceId: id,
    ownerId,
    originalOwnerId: ownerId,
    controllerId: ownerId,
    isRested: false,
    isFaceUp: true,
    attachedInstances: [],
    layerModifiers: [],
    card: {
      printId: overrides.printId ?? `PR-${id}`,
      name: overrides.name ?? `Card ${id}`,
      type: overrides.type ?? 'Avatar',
      subtype: overrides.subtype ?? null,
      soi: 1,
      cost: overrides.cost ?? 1,
      gem: overrides.gem ?? 1,
      gemColor: overrides.gemColor ?? 'แดง',
      power: overrides.power ?? 4,
      symbol: overrides.symbol ?? 'ผี',
      color: overrides.color ?? 'แดง',
      rarity: overrides.rarity ?? 'R',
      isOnlyOne: false,
      isBias: false,
      isCollab: false,
      mainEffect: overrides.mainEffect ?? 'ทำสิ่งวิเศษในมิติเร้นลับที่ระบบยังไม่รองรับ',
      imageUrl: 'https://cdn.bottcg.com/cards/test.png'
    }
  };
}

function makePlayer(id: string, name: string, seat: number, partial: Partial<PlayerState> = {}): PlayerState {
  return {
    id,
    name,
    seat,
    deck: [
      makeCard(`${id}-d1`, { type: 'Magic', mainEffect: '' }),
      makeCard(`${id}-d2`, { type: 'Avatar', mainEffect: '' }),
      makeCard(`${id}-d3`, { type: 'Avatar', mainEffect: '' }),
      makeCard(`${id}-d4`, { type: 'Avatar', mainEffect: '' }),
      makeCard(`${id}-d5`, { type: 'Magic', mainEffect: '' })
    ],
    hand: [],
    lifeDeck: [{ ...makeCard(`${id}-l1`, { type: 'Life', mainEffect: '' }), isFaceUp: false }],
    avatarZone: [],
    constructZone: [],
    magicZone: [],
    hell: [],
    darkDimension: [],
    isCritical: false,
    reactMagicBudget: { ownTurnRemaining: 1, opponentTurnRemaining: 1 },
    usedMagicTypesThisTurn: new Set(),
    ...partial
  };
}

function makeDuelState(overrides: Partial<GameState> = {}): GameState {
  return {
    id: 'phase10-duel',
    mode: 'DUEL',
    ruleMode: 'HYBRID',
    playerOrder: ['p1', 'p2'],
    currentTurnPlayerIndex: 0,
    currentPhase: 'MAIN',
    turnNumber: 3,
    roundNumber: 2,
    landMagicZone: null,
    players: {
      p1: makePlayer('p1', 'Player 1', 0),
      p2: makePlayer('p2', 'Player 2', 1)
    },
    eventLog: [],
    ...overrides
  };
}

function makeAdMuaState(overrides: Partial<GameState> = {}): GameState {
  return {
    id: 'phase10-admua',
    mode: 'AD_MUA',
    ruleMode: 'HYBRID',
    playerOrder: ['p1', 'p2', 'p3'],
    currentTurnPlayerIndex: 0,
    currentPhase: 'MAIN',
    turnNumber: 4,
    roundNumber: 2,
    landMagicZone: null,
    players: {
      p1: makePlayer('p1', 'Player 1', 0),
      p2: makePlayer('p2', 'Player 2', 1),
      p3: makePlayer('p3', 'Player 3', 2)
    },
    eventLog: [],
    ...overrides
  };
}

function makeAst(printId: string, clauses: AiEffectClause[], overrides: Partial<AiEffectAst> = {}): AiEffectAst {
  return {
    status: 'COMPILE_CANDIDATE',
    printId,
    clauses,
    unsupportedReasons: [],
    ...overrides
  };
}

function cacheAst(card: Card, ast: AiEffectAst): EffectCache {
  const cache = new EffectCache(new InMemoryLruEffectCacheStore());
  cache.putCompile({
    printId: card.printId,
    mainEffect: card.mainEffect ?? '',
    context: CTX,
    ast,
    fullySupported: true
  });
  return cache;
}

beforeEach(() => {
  resetRuntimeFallbackForTests();
});

describe('Phase 10 — Activated Abilities (สั่งใช้ & เทิร์นละครั้ง)', () => {
  it('executes ONCE_PER_TURN on Avatar, blocks second activation with ALREADY_USED_THIS_TURN, and resets on turn change', async () => {
    const source = makeCard('p1-av1', {
      printId: 'AI-OPT-AV',
      name: 'จอมเวทสั่งใช้',
      mainEffect: 'เทิร์นละครั้ง : จั่วการ์ด 1 ใบ'
    });
    const ast = makeAst(source.card.printId, [{
      sourceText: source.card.mainEffect,
      timing: { mode: 'ACTIVATED', frequency: 'ONCE_PER_TURN', phase: 'MAIN' },
      conditions: [],
      effects: [{ kind: 'draw_self', count: 1 }],
      continuousEffects: [],
      unresolved: []
    }]);
    const cache = cacheAst(source.card, ast);
    const state = makeDuelState({
      players: {
        p1: makePlayer('p1', 'Player 1', 0, { avatarZone: [source] }),
        p2: makePlayer('p2', 'Player 2', 1)
      }
    });

    // First inspection shows enabled
    const beforeEntries = inspectCompiledActivatedClauses(state, source, 'p1', ast);
    expect(beforeEntries).toHaveLength(1);
    expect(beforeEntries[0].canActivate).toBe(true);
    expect(beforeEntries[0].isOncePerTurn).toBe(true);
    expect(beforeEntries[0].usedThisTurn).toBe(false);

    // First activation succeeds and marks clause 0
    const first = await attemptActivatedClauseExecution(state, source, 0, { actorId: 'p1', cache });
    expect(first.outcome).toBe('EXECUTED');
    if (first.outcome !== 'EXECUTED') return;
    expect(first.state.players.p1.hand).toHaveLength(1);
    const liveAfterFirst = first.state.players.p1.avatarZone[0];
    expect(liveAfterFirst.aiActivatedClausesThisTurn).toEqual([0]);

    // Inspector & second activation block with ใช้แล้วเทิร์นนี้ / ALREADY_USED_THIS_TURN
    const afterEntries = inspectCompiledActivatedClauses(first.state, liveAfterFirst, 'p1', ast);
    expect(afterEntries[0].canActivate).toBe(false);
    expect(afterEntries[0].usedThisTurn).toBe(true);
    expect(afterEntries[0].disabledReason).toBe('ใช้แล้วเทิร์นนี้');

    const second = await attemptActivatedClauseExecution(first.state, liveAfterFirst, 0, { actorId: 'p1', cache });
    expect(second.outcome).toBe('UNAVAILABLE');
    if (second.outcome === 'UNAVAILABLE') {
      expect(second.code).toBe('ALREADY_USED_THIS_TURN');
    }

    // Turn advance resets aiActivatedClausesThisTurn
    const nextTurn = executeDrawPhase(finishEndPhaseTurn({ ...first.state, currentPhase: 'END' }));
    expect(nextTurn.players.p1.avatarZone[0].aiActivatedClausesThisTurn).toBeUndefined();
  });

  it('resets ONCE_PER_TURN tracking across all surviving AD_MUA players on turn change and when leaving field to Hell', () => {
    const p1Cons = makeCard('p1-c1', {
      type: 'Construct',
      printId: 'AI-OPT-CONS',
      name: 'แท่นบูชา',
      mainEffect: 'เทิร์นละครั้ง : จั่วการ์ด 1 ใบ'
    });
    const landCard = makeCard('p2-land1', {
      type: 'Magic',
      subtype: 'Land',
      printId: 'AI-OPT-LAND',
      name: 'ทุ่งวิญญาณ',
      mainEffect: 'เทิร์นละครั้ง : จั่วการ์ด 1 ใบ'
    });
    const consAst = makeAst(p1Cons.card.printId, [{
      sourceText: p1Cons.card.mainEffect,
      timing: { mode: 'ACTIVATED', frequency: 'ONCE_PER_TURN', phase: 'MAIN' },
      conditions: [],
      effects: [{ kind: 'draw_self', count: 1 }],
      continuousEffects: [],
      unresolved: []
    }]);
    const landAst = makeAst(landCard.card.printId, [{
      sourceText: landCard.card.mainEffect,
      timing: { mode: 'ACTIVATED', frequency: 'ONCE_PER_TURN', phase: 'MAIN' },
      conditions: [],
      effects: [{ kind: 'draw_self', count: 1 }],
      continuousEffects: [],
      unresolved: []
    }]);

    let state = makeAdMuaState({
      landMagicZone: { ...landCard, controllerId: 'p2' },
      players: {
        p1: makePlayer('p1', 'Player 1', 0, { constructZone: [p1Cons] }),
        p2: makePlayer('p2', 'Player 2', 1),
        p3: makePlayer('p3', 'Player 3', 2)
      }
    });

    const execCons = executeAstClause(state, consAst, 0, {
      actorId: 'p1',
      sourceInstanceId: p1Cons.instanceId,
      sourceCardType: 'Construct'
    });
    expect(execCons.ok).toBe(true);
    state = execCons.state;
    expect(state.players.p1.constructZone[0].aiActivatedClausesThisTurn).toEqual([0]);

    // Leaving field to Hell clears aiActivatedClausesThisTurn
    const movedOut = moveCardBetweenZones(state, {
      instanceId: p1Cons.instanceId,
      actorId: 'p1',
      destination: 'hell',
      destinationPlayerId: 'p1'
    });
    expect(movedOut.ok).toBe(true);
    expect(movedOut.state.players.p1.hell[0].aiActivatedClausesThisTurn).toBeUndefined();

    // Advance to p2 Main phase, activate Land Magic, then advance turn to p3 -> cleared
    let p2Turn = executeDrawPhase(finishEndPhaseTurn({ ...state, currentPhase: 'END' }));
    p2Turn = { ...p2Turn, currentPhase: 'MAIN' };
    const execLand = executeAstClause(p2Turn, landAst, 0, {
      actorId: 'p2',
      sourceInstanceId: landCard.instanceId,
      sourceCardType: 'Magic'
    });
    expect(execLand.ok).toBe(true);
    expect(execLand.state.landMagicZone?.aiActivatedClausesThisTurn).toEqual([0]);

    const p3Turn = finishEndPhaseTurn({ ...execLand.state, currentPhase: 'END' });
    expect(p3Turn.landMagicZone?.aiActivatedClausesThisTurn).toBeUndefined();
    expect(p3Turn.players.p1.constructZone[0].aiActivatedClausesThisTurn).toBeUndefined();
  });
});

describe('Phase 10 — Land Magic & Construct Full Integration (Mixed CONTINUOUS + ACTIVATED)', () => {
  it('registers Layer 2 CONTINUOUS aura on Construct & Land placement while leaving ACTIVATED clause ready on field', async () => {
    const p1Avatar = makeCard('p1-av', { power: 4, symbol: 'ผี', mainEffect: '' });
    const p2Avatar = makeCard('p2-av', { power: 4, symbol: 'คน', mainEffect: '' });
    const mixedLand = makeCard('p1-land', {
      type: 'Magic',
      subtype: 'Land',
      printId: 'AI-LAND-MIX',
      name: 'นครมนตรา',
      mainEffect: 'Avatar ฝ่ายเรา POWER +2 / เทิร์นละครั้ง ทิ้งการ์ดบนมือ 1 ใบ : ทำลาย Avatar 1 ใบ'
    });
    const mixedAst = makeAst(mixedLand.card.printId, [
      {
        sourceText: 'Avatar ฝ่ายเรา POWER +2',
        timing: { mode: 'CONTINUOUS' },
        conditions: [],
        effects: [],
        continuousEffects: [{
          layer: 2,
          powerMod: 2,
          targetController: 'SOURCE_CONTROLLER',
          targetType: 'AVATAR'
        }],
        unresolved: []
      },
      {
        sourceText: 'เทิร์นละครั้ง ทิ้งการ์ดบนมือ 1 ใบ : ทำลาย Avatar 1 ใบ',
        timing: { mode: 'ACTIVATED', frequency: 'ONCE_PER_TURN', phase: 'MAIN' },
        cost: { kind: 'discard_from_hand', count: 1 },
        conditions: [],
        effects: [{ kind: 'destroy_avatar', target: 'selected_avatar' }],
        continuousEffects: [],
        unresolved: []
      }
    ]);
    const handCost = makeCard('p1-h1', { mainEffect: '' });
    const cache = cacheAst(mixedLand.card, mixedAst);
    const placedState = makeDuelState({
      landMagicZone: { ...mixedLand, controllerId: 'p1' },
      players: {
        p1: makePlayer('p1', 'Player 1', 0, { avatarZone: [p1Avatar], hand: [handCost] }),
        p2: makePlayer('p2', 'Player 2', 1, { avatarZone: [p2Avatar] })
      }
    });

    const placement = await attemptInteractivePlacementResolution(placedState, placedState.landMagicZone!, {
      actorId: 'p1',
      cache
    });
    expect(placement.outcome).toBe('EXECUTED');
    if (placement.outcome !== 'EXECUTED') return;
    expect(placement.registeredContinuous).toBe(1);
    expect(calculateNetPower(placement.state.players.p1.avatarZone[0])).toBe(6);
    expect(calculateNetPower(placement.state.players.p2.avatarZone[0])).toBe(4);

    // Now the ACTIVATED clause prompts for Cost & Target (NEEDS_INPUT) rather than falling back to MANUAL
    const promptStep = await attemptActivatedClauseExecution(placement.state, placement.state.landMagicZone!, 1, {
      actorId: 'p1',
      cache
    });
    expect(promptStep.outcome).toBe('NEEDS_INPUT');
    if (promptStep.outcome !== 'NEEDS_INPUT') return;
    expect(promptStep.requirements.costPrompt?.candidateIds).toEqual(['p1-h1']);
    expect(promptStep.requirements.targetPrompt?.candidateIds).toEqual(['p1-av', 'p2-av']);

    // Supply player selections -> atomic Cost discard + destroy_avatar + once-per-turn lock
    const resolved = await attemptActivatedClauseExecution(placement.state, placement.state.landMagicZone!, 1, {
      actorId: 'p1',
      cache,
      costInstanceIds: ['p1-h1'],
      selectedTargetIds: ['p2-av']
    });
    expect(resolved.outcome).toBe('EXECUTED');
    if (resolved.outcome !== 'EXECUTED') return;
    expect(resolved.state.players.p1.hand).toHaveLength(0);
    expect(resolved.state.players.p1.hell.map(c => c.instanceId)).toContain('p1-h1');
    expect(resolved.state.players.p2.avatarZone).toHaveLength(0);
    expect(resolved.state.players.p2.hell.map(c => c.instanceId)).toContain('p2-av');
    expect(resolved.state.landMagicZone?.aiActivatedClausesThisTurn).toEqual([1]);

    // Replacing Land Magic with a new Land clears old aura & AI registrations
    const newLand = makeCard('p2-land2', { type: 'Magic', subtype: 'Land', mainEffect: '' });
    const replaced = recomputeContinuousEffects({
      ...resolved.state,
      landMagicZone: { ...newLand, controllerId: 'p2' },
      players: {
        ...resolved.state.players,
        p1: {
          ...resolved.state.players.p1,
          hell: [
            ...resolved.state.players.p1.hell,
            {
              ...resolved.state.landMagicZone!,
              aiCompiledContinuousEffects: undefined,
              aiActivatedClausesThisTurn: undefined
            }
          ]
        }
      }
    });
    expect(calculateNetPower(replaced.players.p1.avatarZone[0])).toBe(4);
  });
});

describe('Phase 10 — Interactive Cost & Target Bridging + All-or-Nothing Negative Tests', () => {
  it('supports pay_gem across multiple hand cards and rejects minimal-payment overpayment', async () => {
    const gem1 = makeCard('p1-g1', { gem: 1, mainEffect: '' });
    const gem2 = makeCard('p1-g2', { gem: 2, mainEffect: '' });
    const gem3 = makeCard('p1-g3', { gem: 3, mainEffect: '' });
    const cons = makeCard('p1-c1', {
      type: 'Construct',
      printId: 'AI-GEM-CONS',
      name: 'เตาหลอมเจม',
      mainEffect: 'สั่งใช้ จ่าย GEM 3 : จั่วการ์ด 1 ใบ'
    });
    const ast = makeAst(cons.card.printId, [{
      sourceText: cons.card.mainEffect,
      timing: { mode: 'ACTIVATED', phase: 'MAIN' },
      cost: { kind: 'pay_gem', amount: 3 },
      conditions: [],
      effects: [{ kind: 'draw_self', count: 1 }],
      continuousEffects: [],
      unresolved: []
    }]);
    const cache = cacheAst(cons.card, ast);
    const state = makeDuelState({
      players: {
        p1: makePlayer('p1', 'Player 1', 0, { constructZone: [cons], hand: [gem1, gem2, gem3] }),
        p2: makePlayer('p2', 'Player 2', 1)
      }
    });

    expect(canPayGenericGemCost([gem1, gem2], 3)).toBe(true);
    expect(validateGenericGemPayment([gem1, gem2, gem3], ['p1-g3', 'p1-g2'], 3).effectiveSelectedIds).toEqual(['p1-g3']);

    // Prompt asks for GEM >= 3
    const needInput = await attemptActivatedClauseExecution(state, cons, 0, { actorId: 'p1', cache });
    expect(needInput.outcome).toBe('NEEDS_INPUT');
    if (needInput.outcome === 'NEEDS_INPUT') {
      expect(needInput.requirements.costPrompt?.kind).toBe('pay_gem');
      expect(needInput.requirements.costPrompt?.requiredCount).toBe(3);
    }

    // Overpayment ['p1-g3', 'p1-g2'] (5 GEM when p1-g3 alone covers 3) fails preflight/execution
    const overpaidReq = analyzeAstClauseRequirements(state, ast, 0, {
      actorId: 'p1',
      sourceInstanceId: cons.instanceId,
      sourceCardType: 'Construct',
      costInstanceIds: ['p1-g3', 'p1-g2']
    });
    expect(overpaidReq.status).toBe('NEEDS_INPUT');
    const overpaid = executeAstClause(state, ast, 0, {
      actorId: 'p1',
      sourceInstanceId: cons.instanceId,
      sourceCardType: 'Construct',
      costInstanceIds: ['p1-g3', 'p1-g2']
    });
    expect(overpaid.ok).toBe(false);
    expect(overpaid.state).toBe(state);

    // Exact multi-card coverage ['p1-g1', 'p1-g2'] succeeds atomically
    const paid = await attemptActivatedClauseExecution(state, cons, 0, {
      actorId: 'p1',
      cache,
      costInstanceIds: ['p1-g1', 'p1-g2']
    });
    expect(paid.outcome).toBe('EXECUTED');
    if (paid.outcome === 'EXECUTED') {
      expect(paid.state.players.p1.hell.map(c => c.instanceId)).toEqual(['p1-g1', 'p1-g2']);
      // 1 remaining hand card (gem3) + 1 drawn card
      expect(paid.state.players.p1.hand).toHaveLength(2);
    }
  });

  it('supports sacrifice_avatar Cost and enforces All-or-Nothing (0 Cost paid) when 0 legal targets exist', async () => {
    const sacAvatar = makeCard('p1-sac', { mainEffect: '' });
    const source = makeCard('p1-src', {
      printId: 'AI-SAC-DESTROY',
      name: 'ผู้พิพากษา',
      mainEffect: 'เทิร์นละครั้ง สังเวย Avatar ฝ่ายเรา 1 ใบ : ทำลาย Avatar ฝ่ายตรงข้าม 1 ใบ'
    });
    const ast = makeAst(source.card.printId, [{
      sourceText: source.card.mainEffect,
      timing: { mode: 'ACTIVATED', frequency: 'ONCE_PER_TURN', phase: 'MAIN' },
      cost: { kind: 'sacrifice_avatar', count: 1 },
      selector: { controller: 'opponent', cardTypes: ['Avatar'], zones: ['บนสนาม'] },
      conditions: [],
      effects: [{ kind: 'destroy_avatar', target: 'selected_avatar' }],
      continuousEffects: [],
      unresolved: []
    }]);
    const cache = cacheAst(source.card, ast);

    // 0 opponent avatars -> UNAVAILABLE (All-or-Nothing), sacAvatar untouched
    const noTargetState = makeDuelState({
      players: {
        p1: makePlayer('p1', 'Player 1', 0, { avatarZone: [source, sacAvatar] }),
        p2: makePlayer('p2', 'Player 2', 1, { avatarZone: [] })
      }
    });
    const noTarget = await attemptActivatedClauseExecution(noTargetState, source, 0, { actorId: 'p1', cache });
    expect(noTarget.outcome).toBe('UNAVAILABLE');
    if (noTarget.outcome === 'UNAVAILABLE') {
      expect(noTarget.code).toBe('NO_LEGAL_TARGET');
      expect(noTarget.state.players.p1.avatarZone).toHaveLength(2);
    }

    // With opponent avatar present -> sacrifice + destroy both execute cleanly
    const p2Av = makeCard('p2-av', { mainEffect: '' });
    const validState = makeDuelState({
      players: {
        p1: makePlayer('p1', 'Player 1', 0, { avatarZone: [source, sacAvatar] }),
        p2: makePlayer('p2', 'Player 2', 1, { avatarZone: [p2Av] })
      }
    });
    const ok = await attemptActivatedClauseExecution(validState, source, 0, {
      actorId: 'p1',
      cache,
      costInstanceIds: ['p1-sac'],
      selectedTargetIds: ['p2-av']
    });
    expect(ok.outcome).toBe('EXECUTED');
    if (ok.outcome === 'EXECUTED') {
      expect(ok.state.players.p1.hell.map(c => c.instanceId)).toContain('p1-sac');
      expect(ok.state.players.p2.hell.map(c => c.instanceId)).toContain('p2-av');
    }
  });

  it('excludes eliminated AD_MUA players from target candidates and rejects forged targets', () => {
    const source = makeCard('p1-src', { printId: 'AI-ADMUA-TGT', mainEffect: 'ทำลาย Avatar ฝ่ายตรงข้าม 1 ใบ' });
    const p2Av = makeCard('p2-av', { mainEffect: '' });
    const p3ElimAv = makeCard('p3-av', { mainEffect: '' });
    const ast = makeAst(source.card.printId, [{
      sourceText: source.card.mainEffect,
      timing: { mode: 'ACTIVATED', phase: 'MAIN' },
      selector: { controller: 'opponent', cardTypes: ['Avatar'], zones: ['บนสนาม'] },
      conditions: [],
      effects: [{ kind: 'destroy_avatar', target: 'selected_avatar' }],
      continuousEffects: [],
      unresolved: []
    }]);

    const state = makeAdMuaState({
      eliminatedPlayerIds: ['p3'],
      players: {
        p1: makePlayer('p1', 'Player 1', 0, { avatarZone: [source] }),
        p2: makePlayer('p2', 'Player 2', 1, { avatarZone: [p2Av] }),
        p3: makePlayer('p3', 'Player 3', 2, { avatarZone: [p3ElimAv] })
      }
    });

    const req = analyzeAstClauseRequirements(state, ast, 0, {
      actorId: 'p1',
      sourceInstanceId: source.instanceId,
      sourceCardType: 'Avatar'
    });
    expect(req.status).toBe('NEEDS_INPUT');
    expect(req.targetPrompt?.candidateIds).toEqual(['p2-av']);

    // Forged target belonging to eliminated p3 fails closed
    const forged = executeAstClause(state, ast, 0, {
      actorId: 'p1',
      sourceInstanceId: source.instanceId,
      sourceCardType: 'Avatar',
      selectedTargetIds: ['p3-av']
    });
    expect(forged.ok).toBe(false);
    expect(forged.state).toBe(state);
  });

  it('blocks activation when blanked, hospital-restricted, wrong phase, or non-controller, and fails closed to MANUAL on unsupported AST', async () => {
    const source = makeCard('p1-src', { printId: 'AI-LOCK', name: 'นักสู้ต้องห้าม', mainEffect: 'สั่งใช้ : จั่วการ์ด 1 ใบ' });
    const ast = makeAst(source.card.printId, [{
      sourceText: source.card.mainEffect,
      timing: { mode: 'ACTIVATED', phase: 'MAIN' },
      conditions: [],
      effects: [{ kind: 'draw_self', count: 1 }],
      continuousEffects: [],
      unresolved: []
    }]);
    const cache = cacheAst(source.card, ast);

    const blankedState = makeDuelState({
      players: {
        p1: makePlayer('p1', 'Player 1', 0, { avatarZone: [{ ...source, abilitiesBlankedUntilTurnNumber: 3 }] }),
        p2: makePlayer('p2', 'Player 2', 1)
      }
    });
    const blankedRes = await attemptActivatedClauseExecution(blankedState, blankedState.players.p1.avatarZone[0], 0, { actorId: 'p1', cache });
    expect(blankedRes.outcome).toBe('UNAVAILABLE');
    if (blankedRes.outcome === 'UNAVAILABLE') expect(blankedRes.code).toBe('ABILITIES_BLANKED');

    const hospitalState = makeDuelState({
      players: {
        p1: makePlayer('p1', 'Player 1', 0, {
          avatarZone: [source],
          hospitalRestrictedCardNamesThisTurn: { นักสู้ต้องห้าม: 3 }
        }),
        p2: makePlayer('p2', 'Player 2', 1)
      }
    });
    const hospitalRes = await attemptActivatedClauseExecution(hospitalState, source, 0, { actorId: 'p1', cache });
    expect(hospitalRes.outcome).toBe('UNAVAILABLE');
    if (hospitalRes.outcome === 'UNAVAILABLE') expect(hospitalRes.code).toBe('HOSPITAL_RESTRICTED');

    const battleState = makeDuelState({
      currentPhase: 'BATTLE',
      players: {
        p1: makePlayer('p1', 'Player 1', 0, { avatarZone: [source] }),
        p2: makePlayer('p2', 'Player 2', 1)
      }
    });
    const wrongPhase = await attemptActivatedClauseExecution(battleState, source, 0, { actorId: 'p1', cache });
    expect(wrongPhase.outcome).toBe('UNAVAILABLE');
    if (wrongPhase.outcome === 'UNAVAILABLE') expect(wrongPhase.code).toBe('WRONG_PHASE');

    const nonController = await attemptActivatedClauseExecution(
      makeDuelState({ players: { p1: makePlayer('p1', 'Player 1', 0, { avatarZone: [source] }), p2: makePlayer('p2', 'Player 2', 1) } }),
      source,
      0,
      { actorId: 'p2', cache }
    );
    expect(nonController.outcome).toBe('UNAVAILABLE');
    if (nonController.outcome === 'UNAVAILABLE') expect(nonController.code).toBe('NOT_CONTROLLER');

    const unsupportedAst = makeAst('AI-UNSUP', [{
      sourceText: 'สลับค่า POWER กับ Cost',
      timing: { mode: 'ACTIVATED', phase: 'MAIN' },
      conditions: [],
      effects: [{ kind: 'swap_cost_power', target: 'self', duration: 'END_OF_TURN' }],
      continuousEffects: [],
      unresolved: []
    }]);
    const unsupportedCard = makeCard('p1-unsup', { printId: 'AI-UNSUP', mainEffect: 'สลับค่า POWER กับ Cost' });
    const unsupCache = cacheAst(unsupportedCard.card, unsupportedAst);
    const unsupState = makeDuelState({
      players: {
        p1: makePlayer('p1', 'Player 1', 0, { avatarZone: [unsupportedCard] }),
        p2: makePlayer('p2', 'Player 2', 1)
      }
    });
    const manualRes = await attemptActivatedClauseExecution(unsupState, unsupportedCard, 0, { actorId: 'p1', cache: unsupCache });
    expect(manualRes.outcome).toBe('MANUAL');
  });
});

describe('Phase 10 — Multiplayer Sync Guards & UI Rendering', () => {
  it('validates aiActivatedClausesThisTurn on active zones and rejects private zones or malformed arrays', () => {
    const activeCard = { ...makeCard('p1-av', { mainEffect: '' }), aiActivatedClausesThisTurn: [0] };
    const validState = makeDuelState({
      players: {
        p1: makePlayer('p1', 'Player 1', 0, { avatarZone: [activeCard] }),
        p2: makePlayer('p2', 'Player 2', 1)
      }
    });
    expect(isGameStateValidForSync(validState)).toBe(true);
    expect(isLegalGameStateSync(validState, validState, 'p1')).toBe(true);

    const leakedToHand = makeDuelState({
      players: {
        p1: makePlayer('p1', 'Player 1', 0, { hand: [activeCard] }),
        p2: makePlayer('p2', 'Player 2', 1)
      }
    });
    expect(isLegalGameStateSync(leakedToHand, leakedToHand, 'p1')).toBe(false);

    const badIndices = makeDuelState({
      players: {
        p1: makePlayer('p1', 'Player 1', 0, { avatarZone: [{ ...activeCard, aiActivatedClausesThisTurn: [-1] }] }),
        p2: makePlayer('p2', 'Player 2', 1)
      }
    });
    expect(isGameStateValidForSync(badIndices)).toBe(false);
  });

  it('renders CardDetailModal "สั่งใช้ความสามารถ" & "ใช้แล้วเทิร์นนี้" badges and AiInteractivePromptModal candidates cleanly', () => {
    const source = makeCard('p1-av1', { name: 'มังกรสั่งใช้', mainEffect: 'เทิร์นละครั้ง ทิ้งการ์ดบนมือ 1 ใบ : ทำลาย Avatar 1 ใบ' });
    const handCard = makeCard('p1-h1', { name: 'การ์ดจ่ายคอสต์', gem: 2, mainEffect: '' });
    const targetCard = makeCard('p2-av1', { name: 'เป้าหมายฝั่งตรงข้าม', power: 5, mainEffect: '' });
    const ast = makeAst(source.card.printId, [{
      sourceText: source.card.mainEffect,
      timing: { mode: 'ACTIVATED', frequency: 'ONCE_PER_TURN', phase: 'MAIN' },
      cost: { kind: 'discard_from_hand', count: 1 },
      conditions: [],
      effects: [{ kind: 'destroy_avatar', target: 'selected_avatar' }],
      continuousEffects: [],
      unresolved: []
    }]);

    const state = makeDuelState({
      players: {
        p1: makePlayer('p1', 'Player 1', 0, { avatarZone: [source], hand: [handCard] }),
        p2: makePlayer('p2', 'Player 2', 1, { avatarZone: [targetCard] })
      }
    });
    const clauses = inspectCompiledActivatedClauses(state, source, 'p1', ast);
    const activeHtml = renderToStaticMarkup(
      <CardDetailModal
        cardInstance={source}
        onClose={() => {}}
        activatedClauses={clauses}
        onActivateAiClause={() => {}}
      />
    );
    expect(activeHtml).toContain('สั่งใช้ความสามารถ');
    expect(activeHtml).toContain('เทิร์นละครั้ง');
    expect(activeHtml).not.toContain('ใช้แล้วเทิร์นนี้');

    const usedSource = { ...source, aiActivatedClausesThisTurn: [0] };
    const usedClauses = inspectCompiledActivatedClauses(
      makeDuelState({ players: { p1: makePlayer('p1', 'Player 1', 0, { avatarZone: [usedSource], hand: [handCard] }), p2: makePlayer('p2', 'Player 2', 1, { avatarZone: [targetCard] }) } }),
      usedSource,
      'p1',
      ast
    );
    const usedHtml = renderToStaticMarkup(
      <CardDetailModal
        cardInstance={usedSource}
        onClose={() => {}}
        activatedClauses={usedClauses}
        onActivateAiClause={() => {}}
      />
    );
    expect(usedHtml).toContain('ใช้แล้วเทิร์นนี้');

    const promptHtml = renderToStaticMarkup(
      <AiInteractivePromptModal
        prompt={{
          sourceCard: source,
          ast,
          requirements: clauses[0].requirements,
          mode: 'ACTIVATE',
          logType: 'ABILITY',
          baseState: state
        }}
        actorId="p1"
        onConfirm={() => {}}
        onCancel={() => {}}
      />
    );
    expect(promptHtml).toContain('เลือกเงื่อนไขความสามารถ');
    expect(promptHtml).toContain('การ์ดจ่ายคอสต์');
    expect(promptHtml).toContain('เป้าหมายฝั่งตรงข้าม');
    expect(promptHtml).toContain('ยืนยันสั่งใช้ความสามารถ');
  });
});
