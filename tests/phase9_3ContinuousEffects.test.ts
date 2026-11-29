import { describe, expect, it } from 'vitest';
import {
  executeAstOneShot,
  registerAstContinuousEffects,
  type AstAdapterContext
} from '../src/engine/ai/astEngineAdapter.js';
import type { AiEffectAst, AiEffectClause } from '../src/engine/ai/effectAst.js';
import { recomputeContinuousEffects } from '../src/engine/continuousEffects.js';
import { calculateEffectiveSymbol, calculateNetPower, calculateSnapshotPower } from '../src/engine/layers.js';
import type { Card, CardInstance, ContinuousPowerEffect, GameState } from '../src/engine/types.js';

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
  lifeDeck?: CardInstance[];
  avatarZone?: CardInstance[];
  constructZone?: CardInstance[];
  magicZone?: CardInstance[];
  hell?: CardInstance[];
}

function buildState(
  mode: 'DUEL' | 'AD_MUA',
  fixtures: PlayerFixture[],
  options: { landMagicZone?: CardInstance | null } = {}
): GameState {
  const players = Object.fromEntries(fixtures.map((fixture, index) => [fixture.id, {
    id: fixture.id, name: fixture.id, seat: index,
    deck: fixture.deck ?? [], hand: fixture.hand ?? [], lifeDeck: fixture.lifeDeck ?? [],
    avatarZone: fixture.avatarZone ?? [], constructZone: fixture.constructZone ?? [],
    magicZone: fixture.magicZone ?? [], hell: fixture.hell ?? [], darkDimension: [],
    isCritical: false, reactMagicBudget: { ownTurnRemaining: 1, opponentTurnRemaining: 1 },
    usedMagicTypesThisTurn: new Set()
  }]));
  return {
    id: 'phase-9-3-test', mode, playerOrder: fixtures.map(fixture => fixture.id),
    currentTurnPlayerIndex: 0, currentPhase: 'MAIN', turnNumber: 1, roundNumber: 1,
    players, landMagicZone: options.landMagicZone ?? null, eventLog: []
  };
}

function clause(
  overrides: Partial<AiEffectClause> & { sourceText: string; continuousEffects: ContinuousPowerEffect[] }
): AiEffectClause {
  return { conditions: [], effects: [], continuousEffects: [], unresolved: [], ...overrides } as AiEffectClause;
}

function ast(printId: string, clauses: AiEffectClause[], overrides: Partial<AiEffectAst> = {}): AiEffectAst {
  return { status: 'COMPILE_CANDIDATE', printId, clauses, unsupportedReasons: [], ...overrides };
}

function register(state: GameState, sourceInstanceId: string, effects: ContinuousPowerEffect[]) {
  return registerAstContinuousEffects(state, ast('BT-AURA', [
    clause({ sourceText: 'ต่อเนื่อง', continuousEffects: effects })
  ]), { actorId: state.playerOrder[0], sourceInstanceId });
}

function modifierIds(card: CardInstance, prefix = 'ai-continuous:'): string[] {
  return card.layerModifiers.filter(mod => mod.sourceCardId.startsWith(prefix)).map(mod => mod.sourceCardId);
}

function findCard(state: GameState, instanceId: string): CardInstance | undefined {
  for (const playerId of state.playerOrder) {
    const player = state.players[playerId];
    for (const zone of ['avatarZone', 'constructZone', 'magicZone', 'hell', 'hand', 'deck', 'lifeDeck'] as const) {
      const found = player[zone].find(card => card.instanceId === instanceId);
      if (found) return found;
    }
  }
  return state.landMagicZone?.instanceId === instanceId ? state.landMagicZone : undefined;
}

function duelState(): GameState {
  return buildState('DUEL', [
    { id: 'p1', avatarZone: [instance(makeCard({ name: 'เรา' }), 'p1-avatar', 'p1')] },
    { id: 'p2', avatarZone: [instance(makeCard({ name: 'ศัตรู' }), 'p2-avatar', 'p2')] }
  ]);
}

// ---------------------------------------------------------------------------
// A. Registration & lifecycle
// ---------------------------------------------------------------------------

describe('Phase 9.3 AST continuous registration', () => {
  it('registers a continuous effect onto a source Avatar in the Avatar Zone', () => {
    const state = duelState();
    const result = register(state, 'p1-avatar', [{ layer: 1, powerMod: 200, targetSelf: true }]);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.registeredCount).toBe(1);
      const source = findCard(result.state, 'p1-avatar');
      expect(source?.aiCompiledContinuousEffects).toEqual([{ layer: 1, powerMod: 200, targetSelf: true }]);
    }
  });

  it('registers onto a Construct source and a Land Magic source', () => {
    const constructState = buildState('DUEL', [
      { id: 'p1', constructZone: [instance(makeCard({ type: 'Construct' }), 'p1-construct', 'p1')] },
      { id: 'p2', avatarZone: [instance(makeCard(), 'p2-avatar', 'p2')] }
    ]);
    const constructResult = register(constructState, 'p1-construct', [
      { layer: 2, powerMod: 100, targetController: 'SOURCE_CONTROLLER' }
    ]);
    expect(constructResult.ok).toBe(true);

    const landState = buildState('DUEL', [
      { id: 'p1', avatarZone: [instance(makeCard(), 'p1-avatar', 'p1')] },
      { id: 'p2', avatarZone: [instance(makeCard(), 'p2-avatar', 'p2')] }
    ], { landMagicZone: instance(makeCard({ type: 'Magic', subtype: 'Land' }), 'land-1', 'p1') });
    const landResult = register(landState, 'land-1', [
      { layer: 2, powerMod: 100, targetController: 'ANY' }
    ]);
    expect(landResult.ok).toBe(true);
    if (landResult.ok) {
      expect(landResult.state.landMagicZone?.aiCompiledContinuousEffects).toHaveLength(1);
    }
  });

  it('is idempotent: re-registering replaces the field instead of appending', () => {
    const state = duelState();
    const first = register(state, 'p1-avatar', [{ layer: 1, powerMod: 200, targetSelf: true }]);
    expect(first.ok).toBe(true);
    const second = registerAstContinuousEffects(first.ok ? first.state : state, ast('BT-AURA', [
      clause({ sourceText: 'ต่อเนื่อง', continuousEffects: [{ layer: 1, powerMod: 200, targetSelf: true }] })
    ]), { actorId: 'p1', sourceInstanceId: 'p1-avatar' });
    expect(second.ok).toBe(true);
    if (second.ok) {
      const source = findCard(second.state, 'p1-avatar');
      expect(source?.aiCompiledContinuousEffects).toHaveLength(1);
      const recomputed = recomputeContinuousEffects(second.state);
      expect(modifierIds(recomputed.players.p1.avatarZone[0])).toHaveLength(1);
    }
  });

  it('fails closed on non-candidate ASTs, unsupported reasons, and unresolved clauses', () => {
    const state = duelState();
    const notCandidate = registerAstContinuousEffects(state, ast('BT-AURA', [
      clause({ sourceText: 'ต่อเนื่อง', continuousEffects: [{ layer: 1, powerMod: 1, targetSelf: true }] })
    ], { status: 'NEEDS_MANUAL' as AiEffectAst['status'] }), { actorId: 'p1', sourceInstanceId: 'p1-avatar' });
    expect(notCandidate).toMatchObject({ ok: false, code: 'AST_NOT_COMPILE_CANDIDATE' });

    const unsupported = registerAstContinuousEffects(state, ast('BT-AURA', [
      clause({ sourceText: 'ต่อเนื่อง', continuousEffects: [{ layer: 1, powerMod: 1, targetSelf: true }] })
    ], { unsupportedReasons: ['unknown text'] }), { actorId: 'p1', sourceInstanceId: 'p1-avatar' });
    expect(unsupported).toMatchObject({ ok: false, code: 'AST_HAS_UNSUPPORTED_REASONS' });

    const unresolved = registerAstContinuousEffects(state, ast('BT-AURA', [
      clause({ sourceText: 'ต่อเนื่อง', continuousEffects: [{ layer: 1, powerMod: 1, targetSelf: true }], unresolved: ['fragment'] })
    ]), { actorId: 'p1', sourceInstanceId: 'p1-avatar' });
    expect(unresolved).toMatchObject({ ok: false, code: 'AST_HAS_UNRESOLVED_CLAUSES' });

    const empty = registerAstContinuousEffects(state, ast('BT-AURA', [
      clause({ sourceText: 'จั่วการ์ด 1 ใบ', continuousEffects: [] })
    ]), { actorId: 'p1', sourceInstanceId: 'p1-avatar' });
    expect(empty).toMatchObject({ ok: false, code: 'NO_CONTINUOUS_CLAUSES' });

    const noBinding = registerAstContinuousEffects(state, ast('BT-AURA', [
      clause({ sourceText: 'ต่อเนื่อง', continuousEffects: [{ layer: 1, powerMod: 1, targetSelf: true }] })
    ]), { actorId: 'p1' });
    expect(noBinding).toMatchObject({ ok: false, code: 'MISSING_SOURCE_BINDING' });
  });

  it('fails closed when the source is not on an active field zone', () => {
    const state = buildState('DUEL', [
      { id: 'p1', hand: [instance(makeCard(), 'p1-hand-card', 'p1')], hell: [instance(makeCard(), 'p1-hell-card', 'p1')] },
      { id: 'p2', avatarZone: [instance(makeCard(), 'p2-avatar', 'p2')] }
    ]);
    for (const id of ['p1-hand-card', 'p1-hell-card', 'missing-id']) {
      const result = register(state, id, [{ layer: 1, powerMod: 1, targetSelf: true }]);
      expect(result).toMatchObject({ ok: false, code: 'SOURCE_NOT_ON_FIELD' });
    }
  });

  it('fails closed on ambiguous layer assignments (Rule Book 3.2 pp.15-17)', () => {
    const state = duelState();
    // Self-targeting effect must be Layer 1.
    const selfLayer2 = register(state, 'p1-avatar', [{ layer: 2, powerMod: 100, targetSelf: true }]);
    expect(selfLayer2).toMatchObject({ ok: false, code: 'LAYER_MISMATCH' });
    // Indirect aura must be Layer 2.
    const indirectLayer1 = register(state, 'p1-avatar', [{ layer: 1, powerMod: 100 }]);
    expect(indirectLayer1).toMatchObject({ ok: false, code: 'LAYER_MISMATCH' });
    // Layer 1 is reserved for the source Avatar itself: a Construct or Land
    // Magic can never carry a self-targeting Layer 1 effect.
    const constructState = buildState('DUEL', [
      { id: 'p1', constructZone: [instance(makeCard({ type: 'Construct' }), 'p1-construct', 'p1')] },
      { id: 'p2', avatarZone: [instance(makeCard(), 'p2-avatar', 'p2')] }
    ]);
    const constructLayer1 = register(constructState, 'p1-construct', [{ layer: 1, powerMod: 100, targetSelf: true }]);
    expect(constructLayer1).toMatchObject({ ok: false, code: 'LAYER_ASSIGNMENT_AMBIGUOUS' });

    const landState = buildState('DUEL', [
      { id: 'p1', avatarZone: [instance(makeCard(), 'p1-avatar', 'p1')] },
      { id: 'p2', avatarZone: [instance(makeCard(), 'p2-avatar', 'p2')] }
    ], { landMagicZone: instance(makeCard({ type: 'Magic', subtype: 'Land' }), 'land-1', 'p1') });
    const landLayer1 = register(landState, 'land-1', [{ layer: 1, powerMod: 100, targetSelf: true }]);
    expect(landLayer1).toMatchObject({ ok: false, code: 'LAYER_ASSIGNMENT_AMBIGUOUS' });
    // Failed registration must not mutate the state.
    expect(constructState.players.p1.constructZone[0].aiCompiledContinuousEffects).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// B. Evaluation inside recomputeContinuousEffects()
// ---------------------------------------------------------------------------

describe('Phase 9.3 recompute integration', () => {
  it('applies POWER +200 (Layer 1 self) and POWER -200 (Layer 2 aura) without mutating printed POWER', () => {
    const state = duelState();
    const selfBuffed = register(state, 'p1-avatar', [{ layer: 1, powerMod: 200, targetSelf: true }]);
    expect(selfBuffed.ok).toBe(true);
    const buffedState = selfBuffed.ok ? selfBuffed.state : state;
    const recomputed = recomputeContinuousEffects(buffedState);
    const buffed = recomputed.players.p1.avatarZone[0];
    expect(modifierIds(buffed)).toEqual(['ai-continuous:p1-avatar:0']);
    expect(calculateSnapshotPower(buffed)).toBe(202); // 2 + 200
    expect(buffed.card.power).toBe(2); // base POWER never mutated

    const debuffed = register(state, 'p1-avatar', [
      { layer: 2, powerMod: -200, targetController: 'OPPONENT' }
    ]);
    expect(debuffed.ok).toBe(true);
    const debuffedState = recomputeContinuousEffects(debuffed.ok ? debuffed.state : state);
    expect(modifierIds(debuffedState.players.p2.avatarZone[0])).toEqual(['ai-continuous:p1-avatar:0']);
    expect(calculateNetPower(debuffedState.players.p2.avatarZone[0])).toBe(0); // clamped at 0
    expect(modifierIds(debuffedState.players.p1.avatarZone[0])).toEqual([]);
  });

  it('applies a Symbol override through calculateEffectiveSymbol()', () => {
    const state = duelState();
    const registered = register(state, 'p1-avatar', [
      { layer: 1, powerMod: 0, symbolMod: 'เทพ', targetSelf: true }
    ]);
    expect(registered.ok).toBe(true);
    const recomputed = recomputeContinuousEffects(registered.ok ? registered.state : state);
    expect(calculateEffectiveSymbol(recomputed.players.p1.avatarZone[0])).toBe('เทพ');
  });

  it('grants combat keywords while the source stays active', () => {
    const state = duelState();
    const registered = register(state, 'p1-avatar', [
      { layer: 2, powerMod: 0, grantKeyword: 'ลูกฮึด', targetController: 'SOURCE_CONTROLLER' }
    ]);
    expect(registered.ok).toBe(true);
    const recomputed = recomputeContinuousEffects(registered.ok ? registered.state : state);
    expect(recomputed.players.p1.avatarZone[0].grantedKeywords).toEqual(['ลูกฮึด']);
    expect(recomputed.players.p2.avatarZone[0].grantedKeywords).toBeUndefined();
  });

  it('updates dynamic per-face-up-LIFE POWER automatically as GameState changes, with zero AI calls', () => {
    const state = buildState('DUEL', [
      {
        id: 'p1',
        avatarZone: [instance(makeCard(), 'p1-avatar', 'p1')],
        lifeDeck: [
          instance(makeCard({ type: 'Life' }), 'p1-life-1', 'p1', { isFaceUp: true }),
          instance(makeCard({ type: 'Life' }), 'p1-life-2', 'p1', { isFaceUp: true }),
          instance(makeCard({ type: 'Life' }), 'p1-life-3', 'p1', { isFaceUp: false })
        ]
      },
      { id: 'p2', avatarZone: [instance(makeCard(), 'p2-avatar', 'p2')] }
    ]);
    const registered = register(state, 'p1-avatar', [
      { layer: 2, powerMod: 0, perFaceUpLifePower: 100, targetController: 'SOURCE_CONTROLLER' }
    ]);
    expect(registered.ok).toBe(true);
    let current = registered.ok ? registered.state : state;
    const first = recomputeContinuousEffects(current);
    expect(calculateSnapshotPower(first.players.p1.avatarZone[0])).toBe(202); // 2 face-up LIFE × 100
    // Flip the third LIFE face-up: the next recompute picks it up deterministically.
    current = {
      ...current,
      players: {
        ...current.players,
        p1: {
          ...current.players.p1,
          lifeDeck: current.players.p1.lifeDeck.map(card =>
            card.instanceId === 'p1-life-3' ? { ...card, isFaceUp: true } : card)
        }
      }
    };
    const second = recomputeContinuousEffects(current);
    expect(calculateSnapshotPower(second.players.p1.avatarZone[0])).toBe(302);
  });

  it('updates dynamic per-symbol-count POWER as Avatars enter and leave the field', () => {
    const state = buildState('DUEL', [
      { id: 'p1', avatarZone: [instance(makeCard(), 'p1-avatar', 'p1')] },
      { id: 'p2', avatarZone: [instance(makeCard({ symbol: 'ผี' }), 'p2-avatar', 'p2')] }
    ]);
    const registered = register(state, 'p1-avatar', [
      { layer: 2, powerMod: 0, perSymbolCountPower: { symbol: 'ผี', amount: 100 } }
    ]);
    expect(registered.ok).toBe(true);
    const base = registered.ok ? registered.state : state;
    const first = recomputeContinuousEffects(base);
    // p2-avatar has Symbol ผี; the source itself (Symbol ผี by fixture default) counts too.
    expect(calculateSnapshotPower(first.players.p1.avatarZone[0])).toBe(202);

    // A second ผี Avatar enters p2's field: the count-driven aura rises automatically.
    const grown = {
      ...base,
      players: {
        ...base.players,
        p2: {
          ...base.players.p2,
          avatarZone: [...base.players.p2.avatarZone, instance(makeCard({ symbol: 'ผี' }), 'p2-avatar-2', 'p2')]
        }
      }
    };
    const second = recomputeContinuousEffects(grown);
    expect(calculateSnapshotPower(second.players.p1.avatarZone[0])).toBe(302);
  });

  it('keeps a requiresAllyNamed aura live only while the named ally is present', () => {
    const state = buildState('DUEL', [
      {
        id: 'p1',
        avatarZone: [instance(makeCard(), 'p1-avatar', 'p1'), instance(makeCard({ name: 'พระนารายณ์' }), 'p1-ally', 'p1')]
      },
      { id: 'p2', avatarZone: [instance(makeCard(), 'p2-avatar', 'p2')] }
    ]);
    const registered = register(state, 'p1-avatar', [
      { layer: 2, powerMod: 100, requiresAllyNamed: 'พระนารายณ์', targetController: 'SOURCE_CONTROLLER' }
    ]);
    expect(registered.ok).toBe(true);
    const withAlly = recomputeContinuousEffects(registered.ok ? registered.state : state);
    expect(modifierIds(withAlly.players.p1.avatarZone[0])).toHaveLength(1);

    const allyLeft = {
      ...(registered.ok ? registered.state : state),
      players: {
        ...(registered.ok ? registered.state : state).players,
        p1: {
          ...(registered.ok ? registered.state : state).players.p1,
          avatarZone: [(registered.ok ? registered.state : state).players.p1.avatarZone[0]]
        }
      }
    };
    const withoutAlly = recomputeContinuousEffects(allyLeft);
    expect(modifierIds(withoutAlly.players.p1.avatarZone[0])).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// C. Zone exit / re-entry cleanup
// ---------------------------------------------------------------------------

describe('Phase 9.3 zone exit and re-entry', () => {
  it('vanishes immediately when the source leaves the field and re-registers cleanly on re-entry', () => {
    const state = duelState();
    const registered = register(state, 'p1-avatar', [{ layer: 1, powerMod: 200, targetSelf: true }]);
    expect(registered.ok).toBe(true);
    const withAura = registered.ok ? registered.state : state;

    // Source destroyed → Hell: the aura vanishes on the very next recompute.
    const destroyed = {
      ...withAura,
      players: {
        ...withAura.players,
        p1: {
          ...withAura.players.p1,
          avatarZone: [],
          hell: [...withAura.players.p1.hell, withAura.players.p1.avatarZone[0]]
        }
      }
    };
    const afterExit = recomputeContinuousEffects(destroyed);
    const inHell = afterExit.players.p1.hell.find(card => card.instanceId === 'p1-avatar');
    expect(inHell).toBeDefined();
    expect(modifierIds(inHell!)).toEqual([]);
    // The registration itself survives on the instance (it is re-applied on re-entry).
    expect(inHell?.aiCompiledContinuousEffects).toHaveLength(1);

    // Re-summoned: layerModifiers reset on zone entry, then the aura applies exactly once.
    const source = afterExit.players.p1.hell.find(card => card.instanceId === 'p1-avatar')!;
    const cleanState: GameState = {
      ...afterExit,
      players: {
        ...afterExit.players,
        p1: {
          ...afterExit.players.p1,
          hell: afterExit.players.p1.hell.filter(card => card.instanceId !== 'p1-avatar'),
          avatarZone: [{ ...source, layerModifiers: [] }]
        }
      }
    };
    const afterReentry = recomputeContinuousEffects(cleanState);
    expect(modifierIds(afterReentry.players.p1.avatarZone[0])).toEqual(['ai-continuous:p1-avatar:0']);
    expect(calculateSnapshotPower(afterReentry.players.p1.avatarZone[0])).toBe(202);
  });

  it('stops applying to a target that left the field and applies to a fresh replacement', () => {
    const state = duelState();
    const registered = register(state, 'p1-avatar', [
      { layer: 2, powerMod: 100, targetController: 'OPPONENT' }
    ]);
    expect(registered.ok).toBe(true);
    const withAura = registered.ok ? registered.state : state;
    expect(modifierIds(recomputeContinuousEffects(withAura).players.p2.avatarZone[0])).toHaveLength(1);

    // The target is destroyed and a fresh Avatar is summoned in its place.
    const replaced = {
      ...withAura,
      players: {
        ...withAura.players,
        p2: {
          ...withAura.players.p2,
          avatarZone: [instance(makeCard({ name: 'ศัตรูใหม่' }), 'p2-avatar-2', 'p2')],
          hell: [...withAura.players.p2.hell, withAura.players.p2.avatarZone[0]]
        }
      }
    };
    const after = recomputeContinuousEffects(replaced);
    expect(modifierIds(after.players.p2.avatarZone[0])).toEqual(['ai-continuous:p1-avatar:0']);
    const destroyed = after.players.p2.hell.find(card => card.instanceId === 'p2-avatar');
    expect(destroyed).toBeDefined();
  });

  it('updates aura scoping when the target changes controller (change_avatar_control)', () => {
    const state = duelState();
    // p1 steals control of p2's Avatar through the Phase 9.2 one-shot path.
    const stolen = executeAstOneShot(state, ast('BT-CTRL', [
      clause({
        sourceText: 'เลือก Avatar ฝ่ายศัตรู 1 ใบ : ควบคุมการ์ดใบนี้',
        selector: { controller: 'opponent', cardTypes: ['Avatar'], zones: ['บนสนาม'] },
        effects: [{ kind: 'change_control', target: 'selected_avatar', duration: 'PERMANENT' }]
      })
    ]), { actorId: 'p1', selectedTargetIds: ['p2-avatar'] });
    expect(stolen.ok).toBe(true);
    const stolenState = stolen.ok ? stolen.state : state;

    // A SOURCE_CONTROLLER aura from p1 now covers the stolen Avatar...
    const ownAura = register(stolenState, 'p1-avatar', [
      { layer: 2, powerMod: 100, targetController: 'SOURCE_CONTROLLER' }
    ]);
    expect(ownAura.ok).toBe(true);
    const ownState = recomputeContinuousEffects(ownAura.ok ? ownAura.state : stolenState);
    const stolenAvatar = ownState.players.p1.avatarZone.find(card => card.instanceId === 'p2-avatar');
    expect(stolenAvatar).toBeDefined();
    expect(modifierIds(stolenAvatar!)).toEqual(['ai-continuous:p1-avatar:0']);

    // ...while an OPPONENT-scoped aura from p1 no longer reaches it.
    const enemyAura = register(stolenState, 'p1-avatar', [
      { layer: 2, powerMod: -100, targetController: 'OPPONENT' }
    ]);
    expect(enemyAura.ok).toBe(true);
    const enemyState = recomputeContinuousEffects(enemyAura.ok ? enemyAura.state : stolenState);
    const stillStolen = enemyState.players.p1.avatarZone.find(card => card.instanceId === 'p2-avatar');
    expect(modifierIds(stillStolen!)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// D. Land Magic lifecycle (Rule Book 3.2 p.11)
// ---------------------------------------------------------------------------

describe('Phase 9.3 Land Magic auras', () => {
  function landCard(id: string, ownerId: string, name: string): CardInstance {
    return instance(makeCard({ type: 'Magic', subtype: 'Land', name }), id, ownerId);
  }

  it('applies a Land Magic aura to every surviving player (targetController ANY)', () => {
    const state = buildState('AD_MUA', [
      { id: 'p1', avatarZone: [instance(makeCard(), 'p1-avatar', 'p1')] },
      { id: 'p2', avatarZone: [instance(makeCard(), 'p2-avatar', 'p2')] },
      { id: 'p3', avatarZone: [instance(makeCard(), 'p3-avatar', 'p3')] }
    ], { landMagicZone: landCard('land-1', 'p1', 'เขาไกรลาส') });
    const registered = register(state, 'land-1', [{ layer: 2, powerMod: 100, targetController: 'ANY' }]);
    expect(registered.ok).toBe(true);
    const recomputed = recomputeContinuousEffects(registered.ok ? registered.state : state);
    for (const playerId of ['p1', 'p2', 'p3']) {
      expect(modifierIds(recomputed.players[playerId].avatarZone[0])).toEqual(['ai-continuous:land-1:0']);
    }
  });

  it('respects SOURCE_CONTROLLER scoping for a Land Magic aura', () => {
    const state = buildState('AD_MUA', [
      { id: 'p1', avatarZone: [instance(makeCard(), 'p1-avatar', 'p1')] },
      { id: 'p2', avatarZone: [instance(makeCard(), 'p2-avatar', 'p2')] },
      { id: 'p3', avatarZone: [instance(makeCard(), 'p3-avatar', 'p3')] }
    ], { landMagicZone: landCard('land-1', 'p2', 'เขาไกรลาส') });
    const registered = register(state, 'land-1', [{ layer: 2, powerMod: 100, targetController: 'SOURCE_CONTROLLER' }]);
    expect(registered.ok).toBe(true);
    const recomputed = recomputeContinuousEffects(registered.ok ? registered.state : state);
    expect(modifierIds(recomputed.players.p2.avatarZone[0])).toEqual(['ai-continuous:land-1:0']);
    expect(modifierIds(recomputed.players.p1.avatarZone[0])).toEqual([]);
    expect(modifierIds(recomputed.players.p3.avatarZone[0])).toEqual([]);
  });

  it('removes the old Land Magic aura immediately when it is replaced by a new Land Magic', () => {
    const state = buildState('DUEL', [
      { id: 'p1', avatarZone: [instance(makeCard(), 'p1-avatar', 'p1')], hell: [] },
      { id: 'p2', avatarZone: [instance(makeCard(), 'p2-avatar', 'p2')] }
    ], { landMagicZone: landCard('land-old', 'p1', 'เขาไกรลาส') });
    const registered = register(state, 'land-old', [{ layer: 2, powerMod: 100, targetController: 'ANY' }]);
    expect(registered.ok).toBe(true);
    const withOldLand = registered.ok ? registered.state : state;
    expect(modifierIds(recomputeContinuousEffects(withOldLand).players.p1.avatarZone[0]))
      .toEqual(['ai-continuous:land-old:0']);

    // Playing a new Land Magic sends the old one away immediately (p.11).
    const replaced: GameState = {
      ...withOldLand,
      players: {
        ...withOldLand.players,
        p1: {
          ...withOldLand.players.p1,
          hell: [...withOldLand.players.p1.hell, withOldLand.landMagicZone!]
        }
      },
      landMagicZone: landCard('land-new', 'p1', 'โคกอีสานนูน')
    };
    const newRegistered = register(replaced, 'land-new', [{ layer: 2, powerMod: 200, targetController: 'ANY' }]);
    expect(newRegistered.ok).toBe(true);
    const after = recomputeContinuousEffects(newRegistered.ok ? newRegistered.state : replaced);
    expect(modifierIds(after.players.p1.avatarZone[0])).toEqual(['ai-continuous:land-new:0']);
    expect(calculateSnapshotPower(after.players.p1.avatarZone[0])).toBe(202);
    const oldLand = after.players.p1.hell.find(card => card.instanceId === 'land-old');
    expect(oldLand?.aiCompiledContinuousEffects).toHaveLength(1); // registration persists, effect does not apply
  });
});

// ---------------------------------------------------------------------------
// E. Stacked auras, idempotency, and parser-registration isolation
// ---------------------------------------------------------------------------

describe('Phase 9.3 stacking and idempotency', () => {
  it('stacks multiple AI auras and never accumulates duplicates across repeated recomputes', () => {
    const state = buildState('DUEL', [
      {
        id: 'p1',
        avatarZone: [instance(makeCard(), 'p1-avatar', 'p1')],
        constructZone: [instance(makeCard({ type: 'Construct' }), 'p1-construct', 'p1')]
      },
      { id: 'p2', avatarZone: [instance(makeCard(), 'p2-avatar', 'p2')] }
    ]);
    const avatarAura = register(state, 'p1-avatar', [{ layer: 1, powerMod: 200, targetSelf: true }]);
    expect(avatarAura.ok).toBe(true);
    const step1 = avatarAura.ok ? avatarAura.state : state;
    const constructAura = register(step1, 'p1-construct', [
      { layer: 2, powerMod: 100, targetController: 'SOURCE_CONTROLLER' }
    ]);
    expect(constructAura.ok).toBe(true);
    const stacked = constructAura.ok ? constructAura.state : step1;

    let current = stacked;
    for (let pass = 0; pass < 5; pass += 1) {
      current = recomputeContinuousEffects(current);
    }
    const avatar = current.players.p1.avatarZone[0];
    // Exactly one Layer 1 self modifier and one Layer 2 Construct aura — five
    // recomputes produced zero duplicate accumulation.
    expect(modifierIds(avatar)).toEqual([
      'ai-continuous:p1-avatar:0',
      'ai-continuous:p1-construct:0'
    ]);
    expect(calculateSnapshotPower(avatar)).toBe(302);
    expect(avatar.aiCompiledContinuousEffects).toHaveLength(1);
    expect(current.players.p1.constructZone[0].aiCompiledContinuousEffects).toHaveLength(1);
  });

  it('preserves AI registrations across recompute while the parser re-registers its own effects (PR #53 invariant)', () => {
    const state = buildState('DUEL', [
      {
        id: 'p1',
        avatarZone: [instance(makeCard({
          mainEffect: 'ต่อเนื่อง เพิ่ม POWER ของ Avatar นี้ 100'
        }), 'p1-avatar', 'p1')]
      },
      { id: 'p2', avatarZone: [instance(makeCard(), 'p2-avatar', 'p2')] }
    ]);
    const registered = register(state, 'p1-avatar', [
      { layer: 1, powerMod: 200, targetSelf: true },
      { layer: 2, powerMod: 50, targetController: 'OPPONENT' }
    ]);
    expect(registered.ok).toBe(true);
    const before = registered.ok ? registered.state : state;
    const after = recomputeContinuousEffects(before);
    const source = after.players.p1.avatarZone[0];
    // The AI registration survives the parser's clean-and-re-register pass.
    expect(source.aiCompiledContinuousEffects).toHaveLength(2);
    expect(modifierIds(source).filter(id => id === 'ai-continuous:p1-avatar:0')).toHaveLength(1);
    // Deterministic: recomputing the same state twice yields identical results.
    expect(recomputeContinuousEffects(after).players.p1.avatarZone[0].layerModifiers)
      .toEqual(source.layerModifiers);
  });

  it('never routes continuous evaluation through the one-shot executor or any AI call', () => {
    const state = duelState();
    const registered = register(state, 'p1-avatar', [{ layer: 1, powerMod: 200, targetSelf: true }]);
    expect(registered.ok).toBe(true);
    const withAura = registered.ok ? registered.state : state;
    // The one-shot executor still rejects continuous clauses (Phase 9.2 contract).
    const rejected = executeAstOneShot(withAura, ast('BT-AURA', [
      clause({ sourceText: 'ต่อเนื่อง', continuousEffects: [{ layer: 1, powerMod: 200, targetSelf: true }] })
    ]), { actorId: 'p1' });
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.code).toBe('CONTINUOUS_EFFECTS_ARE_PHASE_9_3');
    // Registration and recompute are synchronous, pure state transforms.
    const once = recomputeContinuousEffects(withAura);
    const twice = recomputeContinuousEffects(once);
    expect(twice.players.p1.avatarZone[0].layerModifiers).toEqual(once.players.p1.avatarZone[0].layerModifiers);
  });
});
