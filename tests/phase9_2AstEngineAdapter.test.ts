import { describe, expect, it } from 'vitest';
import {
  compileAstToEffectPlan,
  executeAstOneShot,
  resolveSelectorCandidates,
  SUPPORTED_ONE_SHOT_AST_KINDS,
  survivingOpponentIds,
  type AstAdapterContext
} from '../src/engine/ai/astEngineAdapter.js';
import type { AiEffectAst, AiEffectClause } from '../src/engine/ai/effectAst.js';
import type { Card, CardInstance, GameState } from '../src/engine/types.js';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

let instanceCounter = 0;

function makeCard(overrides: Partial<Card> = {}): Card {
  instanceCounter += 1;
  return {
    printId: `T-${instanceCounter}`, name: 'ทดสอบ', type: 'Avatar', soi: 1, cost: 1, gem: 1,
    power: 2, symbol: 'ผี', color: 'แดง', rarity: 'C', mainEffect: '', isOnlyOne: false,
    isBias: false, isCollab: false, imageUrl: '',
    ...overrides
  };
}

function instance(card: Card, id: string, ownerId: string, overrides: Partial<CardInstance> = {}): CardInstance {
  return {
    instanceId: id, card, ownerId, controllerId: ownerId, isRested: false, isFaceUp: true,
    attachedInstances: [], layerModifiers: [], ...overrides
  };
}

interface PlayerFixture {
  id: string;
  deck?: CardInstance[];
  hand?: CardInstance[];
  avatarZone?: CardInstance[];
  constructZone?: CardInstance[];
  hell?: CardInstance[];
}

function buildState(
  mode: 'DUEL' | 'AD_MUA',
  fixtures: PlayerFixture[],
  options: { eliminatedPlayerIds?: string[] } = {}
): GameState {
  const players = Object.fromEntries(fixtures.map((fixture, index) => [fixture.id, {
    id: fixture.id, name: fixture.id, seat: index,
    deck: fixture.deck ?? [], hand: fixture.hand ?? [], lifeDeck: [],
    avatarZone: fixture.avatarZone ?? [], constructZone: fixture.constructZone ?? [],
    magicZone: [], hell: fixture.hell ?? [], darkDimension: [],
    isCritical: false, reactMagicBudget: { ownTurnRemaining: 1, opponentTurnRemaining: 1 },
    usedMagicTypesThisTurn: new Set()
  }]));
  return {
    id: 'adapter-test', mode, playerOrder: fixtures.map(fixture => fixture.id),
    currentTurnPlayerIndex: 0, currentPhase: 'MAIN', turnNumber: 1, roundNumber: 1,
    players, landMagicZone: null, eventLog: [],
    ...(options.eliminatedPlayerIds ? { eliminatedPlayerIds: options.eliminatedPlayerIds } : {})
  };
}

function clause(overrides: Partial<AiEffectClause> & { sourceText: string; effects: AiEffectClause['effects'] }): AiEffectClause {
  return { conditions: [], continuousEffects: [], unresolved: [], ...overrides } as AiEffectClause;
}

function ast(printId: string, clauses: AiEffectClause[], overrides: Partial<AiEffectAst> = {}): AiEffectAst {
  return { status: 'COMPILE_CANDIDATE', printId, clauses, unsupportedReasons: [], ...overrides };
}

function duelState(): GameState {
  return buildState('DUEL', [
    {
      id: 'p1',
      deck: [instance(makeCard({ name: 'ปืนใหญ่', type: 'Magic' }), 'p1-d1', 'p1'), instance(makeCard({ name: 'โล่', type: 'Construct' }), 'p1-d2', 'p1')],
      hand: [instance(makeCard({ name: 'ทิ้งได้' }), 'p1-h1', 'p1')],
      avatarZone: [instance(makeCard({ name: 'เรา' }), 'p1-avatar', 'p1')]
    },
    {
      id: 'p2',
      avatarZone: [instance(makeCard({ name: 'ศัตรู' }), 'p2-avatar', 'p2')]
    }
  ]);
}

// ---------------------------------------------------------------------------
// A. One-shot compilation & execution through resolveEffectPlan()
// ---------------------------------------------------------------------------

describe('Phase 9.2 one-shot AST execution', () => {
  it('executes draw_self through the engine resolver', () => {
    const state = duelState();
    const result = executeAstOneShot(state, ast('BT-1', [
      clause({ sourceText: 'จั่วการ์ด 2 ใบ', effects: [{ kind: 'draw_self', count: 2 }] })
    ]), { actorId: 'p1' });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.state.players.p1.hand.map(card => card.instanceId)).toEqual(['p1-h1', 'p1-d1', 'p1-d2']);
      expect(result.state.players.p1.deck).toHaveLength(0);
    }
  });

  it('executes modify_power against an opponent-selected Avatar with END_OF_TURN expiry', () => {
    const state = duelState();
    const result = executeAstOneShot(state, ast('BT-2', [
      clause({
        sourceText: 'เลือก Avatar ฝ่ายศัตรู 1 ใบ : POWER -4 จนจบเทิร์น',
        selector: { controller: 'opponent', cardTypes: ['Avatar'], zones: ['บนสนาม'] },
        effects: [{ kind: 'modify_power', amount: -4, target: 'selected_avatar', duration: 'END_OF_TURN' }]
      })
    ]), { actorId: 'p1', selectedTargetIds: ['p2-avatar'] });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.state.players.p2.avatarZone[0].layerModifiers[0]).toMatchObject({ layer: 1, powerMod: -4, expiresAt: 'END_OF_TURN' });
    }
  });

  it('executes destroy_avatar into Hell and bounce_avatar back to the owner hand', () => {
    const destroyState = duelState();
    const destroyed = executeAstOneShot(destroyState, ast('BT-3', [
      clause({
        sourceText: 'ทำลาย Avatar ฝ่ายศัตรู 1 ใบ',
        selector: { controller: 'opponent', cardTypes: ['Avatar'], zones: ['บนสนาม'] },
        effects: [{ kind: 'destroy_avatar', target: 'selected_avatar' }]
      })
    ]), { actorId: 'p1', selectedTargetIds: ['p2-avatar'] });
    expect(destroyed.ok).toBe(true);
    if (destroyed.ok) {
      expect(destroyed.state.players.p2.avatarZone).toHaveLength(0);
      expect(destroyed.state.players.p2.hell.map(card => card.instanceId)).toEqual(['p2-avatar']);
    }

    const bounceState = duelState();
    const bounced = executeAstOneShot(bounceState, ast('BT-4', [
      clause({
        sourceText: 'ส่ง Avatar ฝ่ายศัตรู 1 ใบกลับบนมือ',
        selector: { controller: 'opponent', cardTypes: ['Avatar'], zones: ['บนสนาม'] },
        effects: [{ kind: 'bounce_avatar', target: 'selected_avatar' }]
      })
    ]), { actorId: 'p1', selectedTargetIds: ['p2-avatar'] });
    expect(bounced.ok).toBe(true);
    if (bounced.ok) {
      expect(bounced.state.players.p2.avatarZone).toHaveLength(0);
      expect(bounced.state.players.p2.hand.map(card => card.instanceId)).toEqual(['p2-avatar']);
      expect(bounced.state.players.p2.hand[0].isRested).toBe(false);
    }
  });

  it('executes search_deck_to_hand and ALWAYS shuffles the Deck (Rule Book 3.2)', () => {
    const state = duelState();
    const result = executeAstOneShot(state, ast('BT-5', [
      clause({
        sourceText: 'ค้น Deck นำ Magic "ปืนใหญ่" 1 ใบขึ้นบนมือ',
        effects: [{
          kind: 'search_deck_to_hand', cardType: 'Magic',
          name: { kind: 'exact-name', value: 'ปืนใหญ่', matching: 'EXACT_CARD_NAME' },
          count: 1, shuffle: false
        }]
      })
    ]), { actorId: 'p1' });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.state.players.p1.hand.map(card => card.instanceId)).toContain('p1-d1');
      // The AST said shuffle: false; the mandatory post-search shuffle runs anyway.
      expect(result.state.gameEvents?.some(event => event.event.type === 'DECK_SHUFFLED')).toBe(true);
    }
  });

  it('fails closed when a Deck search is ambiguous instead of letting the AI pick', () => {
    const state = buildState('DUEL', [
      {
        id: 'p1',
        deck: [instance(makeCard({ name: 'ซ้ำ', type: 'Magic' }), 'p1-m1', 'p1'), instance(makeCard({ name: 'ซ้ำ', type: 'Magic' }), 'p1-m2', 'p1')],
        avatarZone: [instance(makeCard(), 'p1-avatar', 'p1')]
      },
      { id: 'p2', avatarZone: [instance(makeCard(), 'p2-avatar', 'p2')] }
    ]);
    const result = executeAstOneShot(state, ast('BT-6', [
      clause({
        sourceText: 'ค้น Deck นำ Magic "ซ้ำ" 1 ใบขึ้นบนมือ',
        effects: [{
          kind: 'search_deck_to_hand', cardType: 'Magic',
          name: { kind: 'exact-name', value: 'ซ้ำ', matching: 'EXACT_CARD_NAME' },
          count: 1, shuffle: true
        }]
      })
    ]), { actorId: 'p1' });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('AMBIGUOUS_SEARCH_REQUIRES_PLAYER_CHOICE');
    expect(state.players.p1.hand).toHaveLength(0);
    expect(state.players.p1.deck).toHaveLength(2);
  });

  it('executes recover_from_hell deterministically and via pendingHellChoice when ambiguous', () => {
    const single = buildState('DUEL', [
      { id: 'p1', hell: [instance(makeCard({ name: 'ฟื้น' }), 'p1-hell-1', 'p1')], avatarZone: [instance(makeCard(), 'p1-avatar', 'p1')] },
      { id: 'p2', avatarZone: [instance(makeCard(), 'p2-avatar', 'p2')] }
    ]);
    const recovered = executeAstOneShot(single, ast('BT-7', [
      clause({
        sourceText: 'นำ Avatar 1 ใบจากนรกขึ้นบนมือ',
        effects: [{ kind: 'recover_from_hell', cardType: 'Avatar', count: 1, destination: 'hand' }]
      })
    ]), { actorId: 'p1' });
    expect(recovered.ok).toBe(true);
    if (recovered.ok) {
      expect(recovered.state.players.p1.hell).toHaveLength(0);
      expect(recovered.state.players.p1.hand.map(card => card.instanceId)).toEqual(['p1-hell-1']);
      expect(recovered.state.pendingHellChoice).toBeUndefined();
    }

    const ambiguous = buildState('DUEL', [
      {
        id: 'p1',
        hell: [instance(makeCard(), 'p1-hell-1', 'p1'), instance(makeCard(), 'p1-hell-2', 'p1')],
        avatarZone: [instance(makeCard(), 'p1-avatar', 'p1')]
      },
      { id: 'p2', avatarZone: [instance(makeCard(), 'p2-avatar', 'p2')] }
    ]);
    const pending = executeAstOneShot(ambiguous, ast('BT-8', [
      clause({
        sourceText: 'นำ Avatar 1 ใบจากนรกขึ้นบนมือ',
        effects: [{ kind: 'recover_from_hell', cardType: 'Avatar', count: 1, destination: 'hand' }]
      })
    ]), { actorId: 'p1' });
    expect(pending.ok).toBe(true);
    if (pending.ok) {
      expect(pending.state.pendingHellChoice?.effectKind).toBe('recover_from_hell');
      expect(pending.state.pendingHellChoice?.candidateInstanceIds).toEqual(['p1-hell-1', 'p1-hell-2']);
    }
  });

  it('executes change_avatar_control permanently and temporarily', () => {
    const permanent = duelState();
    const taken = executeAstOneShot(permanent, ast('BT-9', [
      clause({
        sourceText: 'เลือก Avatar ฝ่ายศัตรู 1 ใบ : ควบคุมการ์ดใบนี้',
        selector: { controller: 'opponent', cardTypes: ['Avatar'], zones: ['บนสนาม'] },
        effects: [{ kind: 'change_control', target: 'selected_avatar', duration: 'PERMANENT' }]
      })
    ]), { actorId: 'p1', selectedTargetIds: ['p2-avatar'] });
    expect(taken.ok).toBe(true);
    if (taken.ok) {
      expect(taken.state.players.p1.avatarZone.map(card => card.instanceId)).toContain('p2-avatar');
      const controlled = taken.state.players.p1.avatarZone.find(card => card.instanceId === 'p2-avatar');
      expect(controlled?.controllerId).toBe('p1');
      expect(controlled?.ownerId).toBe('p2');
      expect(taken.state.temporaryControlChanges ?? []).toHaveLength(0);
    }

    const temporary = duelState();
    const borrowed = executeAstOneShot(temporary, ast('BT-10', [
      clause({
        sourceText: 'เลือก Avatar ฝ่ายศัตรู 1 ใบ : ควบคุมการ์ดใบนี้จนจบเทิร์น',
        selector: { controller: 'opponent', cardTypes: ['Avatar'], zones: ['บนสนาม'] },
        effects: [{ kind: 'change_control', target: 'selected_avatar', duration: 'END_OF_TURN' }]
      })
    ]), { actorId: 'p1', selectedTargetIds: ['p2-avatar'] });
    expect(borrowed.ok).toBe(true);
    if (borrowed.ok) {
      expect(borrowed.state.temporaryControlChanges).toEqual([{
        instanceId: 'p2-avatar', previousControllerId: 'p2', temporaryControllerId: 'p1', turnNumber: 1
      }]);
    }
  });
});

// ---------------------------------------------------------------------------
// B. Multi-clause sequential execution and cost/effect ordering
// ---------------------------------------------------------------------------

describe('Phase 9.2 multi-clause plans', () => {
  it('preserves clause order in plan.sequence and executes effects in order', () => {
    const state = duelState();
    const compiled = compileAstToEffectPlan(state, ast('BT-11', [
      clause({ sourceText: 'จั่วการ์ด 1 ใบ', effects: [{ kind: 'draw_self', count: 1 }] }),
      clause({
        sourceText: 'ทำลาย Avatar ฝ่ายศัตรู 1 ใบ',
        selector: { controller: 'opponent', cardTypes: ['Avatar'], zones: ['บนสนาม'] },
        effects: [{ kind: 'destroy_avatar', target: 'selected_avatar' }]
      })
    ]), { actorId: 'p1', selectedTargetIds: ['p2-avatar'] });
    expect(compiled.ok).toBe(true);
    if (compiled.ok) {
      expect(compiled.plan.sequence?.map(step => step.kind)).toEqual(['effect', 'effect']);
      expect(compiled.plan.effects.map(effect => effect.kind)).toEqual(['draw', 'destroy_avatar']);
    }
    const result = executeAstOneShot(state, ast('BT-11', [
      clause({ sourceText: 'จั่วการ์ด 1 ใบ', effects: [{ kind: 'draw_self', count: 1 }] }),
      clause({
        sourceText: 'ทำลาย Avatar ฝ่ายศัตรู 1 ใบ',
        selector: { controller: 'opponent', cardTypes: ['Avatar'], zones: ['บนสนาม'] },
        effects: [{ kind: 'destroy_avatar', target: 'selected_avatar' }]
      })
    ]), { actorId: 'p1', selectedTargetIds: ['p2-avatar'] });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.state.players.p1.hand.map(card => card.instanceId)).toEqual(['p1-h1', 'p1-d1']);
      expect(result.state.players.p2.hell.map(card => card.instanceId)).toEqual(['p2-avatar']);
    }
  });

  it('separates pre-colon Cost steps from post-colon Effect steps', () => {
    const state = duelState();
    const compiled = compileAstToEffectPlan(state, ast('BT-12', [
      clause({
        sourceText: 'ทิ้งการ์ดบนมือ 1 ใบ : จั่วการ์ด 1 ใบ',
        cost: { kind: 'discard_from_hand', count: 1 },
        effects: [{ kind: 'draw_self', count: 1 }]
      })
    ]), { actorId: 'p1', costInstanceIds: ['p1-h1'] });
    expect(compiled.ok).toBe(true);
    if (compiled.ok) {
      expect(compiled.plan.sequence?.map(step => step.kind)).toEqual(['cost', 'effect']);
      expect(compiled.plan.costs).toEqual([{ kind: 'discard_from_hand', playerId: 'p1', instanceIds: ['p1-h1'] }]);
    }
    const result = executeAstOneShot(state, ast('BT-12', [
      clause({
        sourceText: 'ทิ้งการ์ดบนมือ 1 ใบ : จั่วการ์ด 1 ใบ',
        cost: { kind: 'discard_from_hand', count: 1 },
        effects: [{ kind: 'draw_self', count: 1 }]
      })
    ]), { actorId: 'p1', costInstanceIds: ['p1-h1'] });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.state.players.p1.hand.map(card => card.instanceId)).toEqual(['p1-d1']);
      expect(result.state.players.p1.hell.map(card => card.instanceId)).toEqual(['p1-h1']);
    }
  });

  it('compiles a sacrifice cost into one engine cost step per Avatar', () => {
    const state = buildState('DUEL', [
      {
        id: 'p1',
        avatarZone: [instance(makeCard({ name: 'เครื่องสังเวย' }), 'p1-avatar', 'p1'), instance(makeCard({ name: 'เครื่องสังเวยสอง' }), 'p1-avatar-2', 'p1')]
      },
      { id: 'p2', avatarZone: [instance(makeCard(), 'p2-avatar', 'p2')] }
    ]);
    const compiled = compileAstToEffectPlan(state, ast('BT-13', [
      clause({
        sourceText: 'เซ่นไหว้ Avatar 2 ใบ : ทำลาย Avatar ฝ่ายศัตรู 1 ใบ',
        cost: { kind: 'sacrifice_avatar', count: 2 },
        selector: { controller: 'opponent', cardTypes: ['Avatar'], zones: ['บนสนาม'] },
        effects: [{ kind: 'destroy_avatar', target: 'selected_avatar' }]
      })
    ]), { actorId: 'p1', costInstanceIds: ['p1-avatar', 'p1-avatar-2'], selectedTargetIds: ['p2-avatar'] });
    expect(compiled.ok).toBe(true);
    if (compiled.ok) {
      expect(compiled.plan.sequence?.map(step => step.kind)).toEqual(['cost', 'cost', 'effect']);
    }
  });
});

// ---------------------------------------------------------------------------
// C. All-or-Nothing: zero Cost paid, zero partial mutations
// ---------------------------------------------------------------------------

describe('Phase 9.2 all-or-nothing enforcement', () => {
  it('aborts before paying any Cost when a later effect has zero legal targets', () => {
    const state = duelState();
    const result = executeAstOneShot(state, ast('BT-14', [
      clause({
        sourceText: 'ทิ้งการ์ดบนมือ 1 ใบ : จั่วการ์ด 5 ใบ',
        cost: { kind: 'discard_from_hand', count: 1 },
        effects: [{ kind: 'draw_self', count: 5 }]
      })
    ]), { actorId: 'p1', costInstanceIds: ['p1-h1'] });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('NO_LEGAL_TARGET');
    expect(state.players.p1.hand).toHaveLength(1);
    expect(state.players.p1.hell).toHaveLength(0);
  });

  it('rolls back a mid-plan failure with zero partial mutations', () => {
    const state = buildState('DUEL', [
      {
        id: 'p1',
        deck: [instance(makeCard(), 'p1-d1', 'p1'), instance(makeCard(), 'p1-d2', 'p1')],
        avatarZone: [instance(makeCard(), 'p1-avatar', 'p1')]
      },
      { id: 'p2', avatarZone: [instance(makeCard(), 'p2-avatar', 'p2')] }
    ]);
    // Preflight passes both draws against the initial Deck, but after drawing 2
    // the second draw cannot complete: the transaction must roll everything back.
    const result = executeAstOneShot(state, ast('BT-15', [
      clause({ sourceText: 'จั่วการ์ด 2 ใบ', effects: [{ kind: 'draw_self', count: 2 }] }),
      clause({ sourceText: 'จั่วการ์ด 3 ใบ', effects: [{ kind: 'draw_self', count: 3 }] })
    ]), { actorId: 'p1' });
    expect(result.ok).toBe(false);
    expect(state.players.p1.hand).toHaveLength(0);
    expect(state.players.p1.deck).toHaveLength(2);
  });

  it('aborts on a failed condition without mutating state', () => {
    const state = duelState();
    const result = executeAstOneShot(state, ast('BT-16', [
      clause({
        sourceText: 'ถ้าเรามี Avatar "ไม่มีอยู่จริง" : จั่วการ์ด 1 ใบ',
        conditions: [{ kind: 'avatar_name', controller: 'self', name: { kind: 'exact-name', value: 'ไม่มีอยู่จริง', matching: 'EXACT_CARD_NAME' } }],
        effects: [{ kind: 'draw_self', count: 1 }]
      })
    ]), { actorId: 'p1' });
    expect(result.ok).toBe(false);
    expect(state.players.p1.hand).toHaveLength(1);
    expect(state.players.p1.deck).toHaveLength(2);
  });

  it('aborts on insufficient or illegal cost bindings without mutating state', () => {
    const state = duelState();
    const insufficient = executeAstOneShot(state, ast('BT-17', [
      clause({
        sourceText: 'ทิ้งการ์ดบนมือ 2 ใบ : จั่วการ์ด 1 ใบ',
        cost: { kind: 'discard_from_hand', count: 2 },
        effects: [{ kind: 'draw_self', count: 1 }]
      })
    ]), { actorId: 'p1', costInstanceIds: ['p1-h1'] });
    expect(insufficient.ok).toBe(false);
    if (!insufficient.ok) expect(insufficient.code).toBe('MISSING_COST_BINDING');

    const foreign = executeAstOneShot(state, ast('BT-18', [
      clause({
        sourceText: 'ทิ้งการ์ดบนมือ 1 ใบ : จั่วการ์ด 1 ใบ',
        cost: { kind: 'discard_from_hand', count: 1 },
        effects: [{ kind: 'draw_self', count: 1 }]
      })
    ]), { actorId: 'p1', costInstanceIds: ['p2-avatar'] });
    expect(foreign.ok).toBe(false);
    if (!foreign.ok) expect(foreign.code).toBe('ILLEGAL_COST');
    expect(state.players.p1.hand).toHaveLength(1);
    expect(state.players.p1.hell).toHaveLength(0);
  });

  it('aborts on invalid or out-of-selector targets without mutating state', () => {
    const state = duelState();
    const missing = executeAstOneShot(state, ast('BT-19', [
      clause({
        sourceText: 'ทำลาย Avatar ฝ่ายศัตรู 1 ใบ',
        selector: { controller: 'opponent', cardTypes: ['Avatar'], zones: ['บนสนาม'] },
        effects: [{ kind: 'destroy_avatar', target: 'selected_avatar' }]
      })
    ]), { actorId: 'p1', selectedTargetIds: ['missing-id'] });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.code).toBe('ILLEGAL_TARGET');

    const ownSide = executeAstOneShot(state, ast('BT-20', [
      clause({
        sourceText: 'ทำลาย Avatar ฝ่ายศัตรู 1 ใบ',
        selector: { controller: 'opponent', cardTypes: ['Avatar'], zones: ['บนสนาม'] },
        effects: [{ kind: 'destroy_avatar', target: 'selected_avatar' }]
      })
    ]), { actorId: 'p1', selectedTargetIds: ['p1-avatar'] });
    expect(ownSide.ok).toBe(false);
    if (!ownSide.ok) expect(ownSide.code).toBe('ILLEGAL_TARGET');

    const noBinding = executeAstOneShot(state, ast('BT-21', [
      clause({ sourceText: 'ทำลาย Avatar 1 ใบ', effects: [{ kind: 'destroy_avatar', target: 'selected_avatar' }] })
    ]), { actorId: 'p1' });
    expect(noBinding.ok).toBe(false);
    if (!noBinding.ok) expect(noBinding.code).toBe('MISSING_TARGET_BINDING');
    expect(state.players.p2.avatarZone).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// D. Fail-closed preflight: unsupported ASTs never touch the engine
// ---------------------------------------------------------------------------

describe('Phase 9.2 fail-closed preflight', () => {
  it('rejects an AST that is not a COMPILE_CANDIDATE', () => {
    const state = duelState();
    const result = executeAstOneShot(state, ast('BT-22', [
      clause({ sourceText: 'จั่วการ์ด 1 ใบ', effects: [{ kind: 'draw_self', count: 1 }] })
    ], { status: 'NEEDS_MANUAL' }), { actorId: 'p1' });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('AST_NOT_COMPILE_CANDIDATE');
  });

  it('rejects an AST with unresolved clauses or unsupported reasons', () => {
    const state = duelState();
    const unresolved = executeAstOneShot(state, ast('BT-23', [
      clause({ sourceText: 'จั่วการ์ด 1 ใบ', effects: [{ kind: 'draw_self', count: 1 }], unresolved: ['ambiguous wording'] })
    ]), { actorId: 'p1' });
    expect(unresolved.ok).toBe(false);
    if (!unresolved.ok) expect(unresolved.code).toBe('AST_HAS_UNRESOLVED_CLAUSES');

    const unsupported = executeAstOneShot(state, ast('BT-24', [
      clause({ sourceText: 'จั่วการ์ด 1 ใบ', effects: [{ kind: 'draw_self', count: 1 }] })
    ], { unsupportedReasons: ['trigger lifecycle not modeled'] }), { actorId: 'p1' });
    expect(unsupported.ok).toBe(false);
    if (!unsupported.ok) expect(unsupported.code).toBe('AST_HAS_UNSUPPORTED_REASONS');
  });

  it('rejects continuous effects (Phase 9.3 scope) and once-per-turn timing', () => {
    const state = duelState();
    const continuous = executeAstOneShot(state, ast('BT-25', [
      clause({
        sourceText: 'ต่อเนื่อง: Avatar เผ่าผีฝ่ายเรา POWER +200',
        timing: { mode: 'CONTINUOUS' },
        effects: [{ kind: 'draw_self', count: 1 }],
        continuousEffects: [{ layer: 2, powerMod: 200, targetCardType: 'Avatar', targetController: 'SOURCE_CONTROLLER' }]
      })
    ]), { actorId: 'p1' });
    expect(continuous.ok).toBe(false);
    if (!continuous.ok) expect(continuous.code).toBe('CONTINUOUS_EFFECTS_ARE_PHASE_9_3');

    const missingSource = executeAstOneShot(state, ast('BT-26', [
      clause({
        sourceText: 'เทิร์นละครั้ง: จั่วการ์ด 1 ใบ',
        timing: { frequency: 'ONCE_PER_TURN', mode: 'ACTIVATED' },
        effects: [{ kind: 'draw_self', count: 1 }]
      })
    ]), { actorId: 'p1' });
    expect(missingSource.ok).toBe(false);
    if (!missingSource.ok) expect(missingSource.code).toBe('ONCE_PER_TURN_NOT_TRACKED');

    const firstUse = executeAstOneShot(state, ast('BT-26', [
      clause({
        sourceText: 'เทิร์นละครั้ง: จั่วการ์ด 1 ใบ',
        timing: { frequency: 'ONCE_PER_TURN', mode: 'ACTIVATED' },
        effects: [{ kind: 'draw_self', count: 1 }]
      })
    ]), { actorId: 'p1', sourceInstanceId: 'p1-cons-1' });
    expect(firstUse.ok).toBe(true);
    expect(firstUse.state.players.p1.hand).toHaveLength(2);

    const secondUse = executeAstOneShot(firstUse.state, ast('BT-26', [
      clause({
        sourceText: 'เทิร์นละครั้ง: จั่วการ์ด 1 ใบ',
        timing: { frequency: 'ONCE_PER_TURN', mode: 'ACTIVATED' },
        effects: [{ kind: 'draw_self', count: 1 }]
      })
    ]), { actorId: 'p1', sourceInstanceId: 'p1-cons-1' });
    expect(secondUse.ok).toBe(false);
    if (!secondUse.ok) expect(secondUse.code).toBe('ONCE_PER_TURN_ALREADY_USED');
  });

  it('supports mill cost atomically and rejects effect kinds without a verified adapter mapping', () => {
    const state = duelState();
    const unsupportedKind = executeAstOneShot(state, ast('BT-27', [
      clause({ sourceText: 'ป้องกันการเปลี่ยนการควบคุม', effects: [{ kind: 'grant_control_change_immunity' }] })
    ]), { actorId: 'p1' });
    expect(unsupportedKind.ok).toBe(false);
    if (!unsupportedKind.ok) expect(unsupportedKind.code).toBe('UNSUPPORTED_EFFECT_KIND');

    const millCost = executeAstOneShot(state, ast('BT-28', [
      clause({
        sourceText: 'ธรณีสูบ 1 ใบ : จั่วการ์ด 1 ใบ',
        cost: { kind: 'mill', count: 1 },
        effects: [{ kind: 'draw_self', count: 1 }]
      })
    ]), { actorId: 'p1' });
    expect(millCost.ok).toBe(true);
    expect(millCost.state.players.p1.hell).toHaveLength(1);
    expect(millCost.state.players.p1.hand).toHaveLength(2);
  });

  it('never mutates GameState when compilation fails closed', () => {
    const state = duelState();
    const before = structuredClone(state);
    executeAstOneShot(state, ast('BT-29', [
      clause({ sourceText: 'จั่วการ์ด 1 ใบ', effects: [{ kind: 'draw_self', count: 1 }], unresolved: ['x'] })
    ]), { actorId: 'p1' });
    expect(state).toEqual(before);
  });
});

// ---------------------------------------------------------------------------
// E. AD_MUA: opponent selectors across surviving opponents
// ---------------------------------------------------------------------------

describe('Phase 9.2 AD_MUA opponent resolution', () => {
  const opponentSelector = { controller: 'opponent' as const, cardTypes: ['Avatar'], zones: ['บนสนาม'] };

  function adMuaState(eliminatedPlayerIds?: string[]): GameState {
    return buildState('AD_MUA', [
      { id: 'p1', deck: [instance(makeCard(), 'p1-d1', 'p1')], avatarZone: [instance(makeCard(), 'p1-avatar', 'p1')] },
      { id: 'p2', avatarZone: [instance(makeCard(), 'p2-avatar', 'p2')] },
      { id: 'p3', avatarZone: [instance(makeCard(), 'p3-avatar', 'p3')] },
      { id: 'p4', avatarZone: [instance(makeCard(), 'p4-avatar', 'p4')] }
    ], eliminatedPlayerIds ? { eliminatedPlayerIds } : {});
  }

  it('resolves opponent selectors across every surviving opponent', () => {
    const state = adMuaState();
    expect(survivingOpponentIds(state, 'p1')).toEqual(['p2', 'p3', 'p4']);
    const candidates = resolveSelectorCandidates(state, opponentSelector, 'p1');
    expect(candidates).toEqual(['p2-avatar', 'p3-avatar', 'p4-avatar']);
  });

  it('excludes eliminated players and their cards from candidate sets', () => {
    const state = adMuaState(['p3']);
    expect(survivingOpponentIds(state, 'p1')).toEqual(['p2', 'p4']);
    const candidates = resolveSelectorCandidates(state, opponentSelector, 'p1');
    expect(candidates).toEqual(['p2-avatar', 'p4-avatar']);
  });

  it('destroys a target belonging to a non-adjacent surviving opponent', () => {
    const state = adMuaState();
    const result = executeAstOneShot(state, ast('BT-30', [
      clause({
        sourceText: 'ทำลาย Avatar ฝ่ายศัตรู 1 ใบ',
        selector: opponentSelector,
        effects: [{ kind: 'destroy_avatar', target: 'selected_avatar' }]
      })
    ]), { actorId: 'p1', selectedTargetIds: ['p4-avatar'] });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.state.players.p4.avatarZone).toHaveLength(0);
      expect(result.state.players.p4.hell.map(card => card.instanceId)).toEqual(['p4-avatar']);
    }
  });

  it('fails closed when an opponent-scoped condition is ambiguous in multi-player', () => {
    const state = adMuaState();
    const ambiguous = executeAstOneShot(state, ast('BT-31', [
      clause({
        sourceText: 'ถ้าฝ่ายศัตรูมีการ์ดบนมือ : จั่วการ์ด 1 ใบ',
        conditions: [{ kind: 'zone_count', controller: 'opponent', zone: 'hand', comparison: 'at_least', value: 0 }],
        effects: [{ kind: 'draw_self', count: 1 }]
      })
    ]), { actorId: 'p1' });
    expect(ambiguous.ok).toBe(false);
    if (!ambiguous.ok) expect(ambiguous.code).toBe('AMBIGUOUS_OPPONENT_CONDITION');

    // With a single surviving opponent the same condition is deterministic.
    const single = adMuaState(['p3', 'p4']);
    const resolved = executeAstOneShot(single, ast('BT-32', [
      clause({
        sourceText: 'ถ้าฝ่ายศัตรูมีการ์ดบนมือ : จั่วการ์ด 1 ใบ',
        conditions: [{ kind: 'zone_count', controller: 'opponent', zone: 'hand', comparison: 'at_least', value: 0 }],
        effects: [{ kind: 'draw_self', count: 1 }]
      })
    ]), { actorId: 'p1' });
    expect(resolved.ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// F. VERIFIED_WORKING regression guard
// ---------------------------------------------------------------------------

describe('Phase 9.2 regression guard', () => {
  it('exposes exactly the verified one-shot primitive set', () => {
    // Guard against silent registry drift; the full VERIFIED_WORKING card
    // suite (effectResolver, cardTextAdapter, phase4CardVerification, ...)
    // runs in the same `npm test` pass to prove zero engine regressions.
    expect(SUPPORTED_ONE_SHOT_AST_KINDS).toEqual([
      'draw_self', 'modify_power', 'schedule_avatar_destruction', 'set_power', 'change_symbol',
      'flip_life', 'destroy_avatar', 'bounce_avatar', 'banish_avatar',
      'destroy_construct', 'bounce_construct', 'banish_construct',
      'return_to_deck', 'sacrifice_avatar', 'scout_cards', 'mill_self',
      'cancel_pending_magic', 'search_deck_to_hand', 'search_deck_or_hell_to_hand',
      'recover_from_hell', 'summon_from_hell', 'grant_keyword',
      'relocate_to_magic_zone', 'schedule_delayed_self_summon', 'swap_cost_power',
      'destroy_magic_or_land_card', 'bounce_from_magic_zone', 'suppress_ready_after_attack',
      'change_control'
    ]);
  });
});
