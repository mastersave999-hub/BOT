import { describe, expect, it } from 'vitest';
import {
  confirmAttackTarget,
  declareAttack,
  declareCombatAttack,
  describeShieldRedirect,
  resolveDeclaredBattle,
  validateAttackTarget
} from '../src/engine/combatKeywords';
import { deriveLegalAvatarActions } from '../src/engine/legalActions';
import { openReactionWindow, passReactionPriority, queueReactionCard } from '../src/engine/reactionEngine';
import type { Card, CardInstance, GameState, PlayerState } from '../src/engine/types';

function makeCard(id: string, type: Card['type'], power: number, effect = ''): CardInstance {
  return {
    instanceId: id,
    card: {
      printId: id, name: id, type, subtype: null, cost: 0, gem: 0, power,
      color: 'แดง', rarity: 'C', mainEffect: effect,
      isOnlyOne: false, isBias: false, isCollab: false, imageUrl: ''
    },
    ownerId: id.startsWith('p2') ? 'p2' : 'p1',
    controllerId: id.startsWith('p2') ? 'p2' : 'p1',
    isRested: false, isFaceUp: true, attachedInstances: [], layerModifiers: []
  };
}

function makePlayer(id: string, partial: Partial<PlayerState> = {}): PlayerState {
  return {
    id, name: id, seat: id === 'p1' ? 0 : 1, deck: [], hand: [], lifeDeck: [],
    avatarZone: [], constructZone: [], magicZone: [], hell: [], darkDimension: [],
    isCritical: false, reactMagicBudget: { ownTurnRemaining: 1, opponentTurnRemaining: 1 },
    usedMagicTypesThisTurn: new Set(), ...partial
  };
}

function makeGame(p1: PlayerState, p2: PlayerState): GameState {
  return {
    id: 'attack-declaration-flow', mode: 'DUEL', playerOrder: ['p1', 'p2'], currentTurnPlayerIndex: 0,
    currentPhase: 'BATTLE', turnNumber: 2, roundNumber: 1, players: { p1, p2 },
    landMagicZone: null, eventLog: []
  };
}

describe('Standardized attack declaration flow — Rule Book 3.2 p.22', () => {
  it('selecting an Avatar never mutates GameState: every selection-path engine call is pure', () => {
    const attacker = makeCard('p1-attacker', 'Avatar', 5);
    const defender = makeCard('p2-defender', 'Avatar', 3);
    const state = makeGame(makePlayer('p1', { avatarZone: [attacker] }), makePlayer('p2', { avatarZone: [defender] }));
    const before = structuredClone(state);

    // The exact calls the Playmat selection path makes: legality, target preview.
    deriveLegalAvatarActions(state, 'p1', attacker);
    validateAttackTarget(state, attacker.instanceId, { type: 'AVATAR', playerId: 'p2', instanceId: defender.instanceId });
    describeShieldRedirect(state, attacker.instanceId, { type: 'AVATAR', playerId: 'p2', instanceId: defender.instanceId });

    expect(state).toEqual(before);
    expect(state.players.p1.avatarZone[0].isRested).toBe(false);
    expect(state.battleContext).toBeUndefined();
  });

  it('declareAttack is the single engine gate: it rejects illegal declarations without UI flags', () => {
    const attacker = makeCard('p1-attacker', 'Avatar', 5);
    const state = makeGame(makePlayer('p1', { avatarZone: [attacker] }), makePlayer('p2', {}));

    // Wrong phase.
    expect(declareAttack({ ...state, currentPhase: 'MAIN' }, attacker.instanceId)).toBeNull();
    // Not the active player.
    expect(declareAttack(state, 'p2-nonexistent')).toBeNull();
    expect(declareAttack({ ...state, currentTurnPlayerIndex: 1 }, attacker.instanceId)).toBeNull();
    // Already declared (battleContext exists).
    const declared = declareAttack(state, attacker.instanceId)!;
    expect(declared).not.toBeNull();
    expect(declareAttack(declared, attacker.instanceId)).toBeNull();
  });

  it('declaration rests the Avatar and takes the Layer 3 Snapshot BEFORE the Reaction Window opens', () => {
    const attacker = makeCard('p1-attacker', 'Avatar', 5);
    const defender = makeCard('p2-defender', 'Avatar', 3);
    const react = makeCard('p2-react', 'Magic', 0);
    react.card.subtype = 'React';
    react.card.mainEffect = 'เมื่อ Avatar ประกาศโจมตี : จั่วการ์ด 1 ใบ';
    const drawn = makeCard('p2-drawn', 'Avatar', 2);
    const state = makeGame(
      makePlayer('p1', { avatarZone: [attacker] }),
      makePlayer('p2', { avatarZone: [defender], hand: [react], deck: [drawn] })
    );

    const declared = declareAttack(state, attacker.instanceId)!;
    // Rested + snapshot at declaration time, before any window exists.
    expect(declared.players.p1.avatarZone[0].isRested).toBe(true);
    expect(declared.battleContext?.targetType).toBe('PENDING');
    expect(declared.battleContext?.snapshotPower).toBe(5);
    expect(declared.reactionWindow).toBeUndefined();

    const window = openReactionWindow(declared, {
      type: 'ATTACK_DECLARED', actorId: 'p1', targetInstanceId: attacker.instanceId,
      targetCardName: attacker.card.name, sourceCardName: attacker.card.name
    }, { type: 'START_ATTACK', actorId: 'p1', sourceCard: attacker });
    expect(window.reactionWindow).toBeDefined();
    // The attacker stays rested throughout the Reaction Window.
    expect(window.players.p1.avatarZone[0].isRested).toBe(true);

    const queued = queueReactionCard(window, 'p2', react.instanceId);
    expect(queued.ok).toBe(true);
    if (!queued.ok) return;
    const passToAttacker = passReactionPriority(queued.state, 'p1');
    expect(passToAttacker.ok).toBe(true);
    if (!passToAttacker.ok) return;
    const resolved = passReactionPriority(passToAttacker.state, 'p2');
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.state.reactionWindow).toBeUndefined();
    expect(resolved.state.players.p2.hand.map(card => card.instanceId)).toContain(drawn.instanceId);

    // Target selection happens strictly after the declaration window resolved.
    const confirmed = confirmAttackTarget(resolved.state, { type: 'AVATAR', playerId: 'p2', instanceId: defender.instanceId });
    expect(confirmed.ok).toBe(true);
    if (!confirmed.ok) return;
    expect(confirmed.state.battleContext?.targetType).toBe('AVATAR');
    expect(confirmed.state.battleContext?.targetInstanceId).toBe(defender.instanceId);
    const battle = resolveDeclaredBattle(confirmed.state);
    expect(battle.ok).toBe(true);
    expect(battle.state.players.p2.hell.map(card => card.instanceId)).toContain(defender.instanceId);
    expect(battle.state.battleContext).toBeUndefined();
  });

  it('the Layer 3 Snapshot is taken at declaration, so "เมื่อโจมตี" POWER gains land on top of it', () => {
    const attacker = makeCard('p1-attacker', 'Avatar', 4);
    const defender = makeCard('p2-defender', 'Avatar', 5);
    const state = makeGame(makePlayer('p1', { avatarZone: [attacker] }), makePlayer('p2', { avatarZone: [defender] }));

    const declared = declareAttack(state, attacker.instanceId)!;
    expect(declared.battleContext?.snapshotPower).toBe(4);

    // Simulates a "เมื่อโจมตี: POWER +2" ability firing after the snapshot
    // (Rule Book p.22 example: พระนารายณ์ snapshots first, then gains POWER).
    const boosted = {
      ...declared,
      players: {
        ...declared.players,
        p1: {
          ...declared.players.p1,
          avatarZone: declared.players.p1.avatarZone.map(card => card.instanceId === attacker.instanceId
            ? { ...card, layerModifiers: [...card.layerModifiers, { layer: 4, powerMod: 2, sourceCardId: 'on-attack', expiresAt: 'END_OF_BATTLE' as const }] }
            : card)
        }
      }
    };
    const confirmed = confirmAttackTarget(boosted, { type: 'AVATAR', playerId: 'p2', instanceId: defender.instanceId });
    expect(confirmed.ok).toBe(true);
    if (!confirmed.ok) return;
    const battle = resolveDeclaredBattle(confirmed.state);
    expect(battle.ok).toBe(true);
    // 4 (snapshot) + 2 (post-snapshot ability) beats the 5-POWER defender.
    expect(battle.state.players.p2.hell.map(card => card.instanceId)).toContain(defender.instanceId);
    expect(battle.state.players.p1.avatarZone.map(card => card.instanceId)).toContain(attacker.instanceId);
  });

  it('confirmAttackTarget enforces target legality through the engine', () => {
    const attacker = makeCard('p1-attacker', 'Avatar', 5);
    const defender = makeCard('p2-defender', 'Avatar', 3);
    const ownAvatar = makeCard('p1-own', 'Avatar', 2);
    const state = makeGame(
      makePlayer('p1', { avatarZone: [attacker, ownAvatar] }),
      makePlayer('p2', { avatarZone: [defender], lifeDeck: [makeCard('p2-life', 'Life', 0)] })
    );
    const declared = declareAttack(state, attacker.instanceId)!;

    // Own Avatar is never a legal target.
    expect(confirmAttackTarget(declared, { type: 'AVATAR', playerId: 'p1', instanceId: ownAvatar.instanceId })).toEqual(
      expect.objectContaining({ ok: false })
    );
    // A target that left the field is rejected with a reason.
    expect(confirmAttackTarget(declared, { type: 'AVATAR', playerId: 'p2', instanceId: 'gone' })).toEqual(
      expect.objectContaining({ ok: false })
    );
    // Direct LIFE is illegal while defenders stand (no เตะไข่).
    expect(confirmAttackTarget(declared, { type: 'LIFE', playerId: 'p2' })).toEqual(
      expect.objectContaining({ ok: false })
    );
    // The legal Avatar target confirms and keeps the declaration snapshot.
    const confirmed = confirmAttackTarget(declared, { type: 'AVATAR', playerId: 'p2', instanceId: defender.instanceId });
    expect(confirmed.ok).toBe(true);
    if (!confirmed.ok) return;
    expect(confirmed.state.battleContext?.snapshotPower).toBe(5);
    // A confirmed declaration cannot be re-targeted.
    expect(confirmAttackTarget(confirmed.state, { type: 'AVATAR', playerId: 'p2', instanceId: defender.instanceId })).toEqual(
      expect.objectContaining({ ok: false })
    );
  });

  it('an Egg Kick attacker may confirm a direct LIFE target through the same pipeline', () => {
    const attacker = makeCard('p1-attacker', 'Avatar', 3, 'เตะไข่');
    const life = makeCard('p2-life', 'Life', 0);
    life.isFaceUp = false;
    const state = makeGame(
      makePlayer('p1', { avatarZone: [attacker] }),
      makePlayer('p2', { avatarZone: [makeCard('p2-blocker', 'Avatar', 2)], lifeDeck: [life] })
    );
    const declared = declareAttack(state, attacker.instanceId)!;
    const confirmed = confirmAttackTarget(declared, { type: 'LIFE', playerId: 'p2' });
    expect(confirmed.ok).toBe(true);
    if (!confirmed.ok) return;
    expect(confirmed.state.battleContext?.isDirectEggKick).toBe(true);
    const battle = resolveDeclaredBattle(confirmed.state);
    expect(battle.ok).toBe(true);
    expect(battle.state.players.p2.lifeDeck[0].isFaceUp).toBe(true);
  });

  it('resolveDeclaredBattle refuses to resolve a declaration whose target is still PENDING', () => {
    const attacker = makeCard('p1-attacker', 'Avatar', 5);
    const state = makeGame(makePlayer('p1', { avatarZone: [attacker] }), makePlayer('p2', {}));
    const declared = declareAttack(state, attacker.instanceId)!;
    const result = resolveDeclaredBattle(declared);
    expect(result.ok).toBe(false);
    expect(result.state.battleContext?.targetType).toBe('PENDING');
  });

  it('the composed declareCombatAttack keeps its legacy contract: rest, snapshot, real target id', () => {
    const attacker = makeCard('p1-attacker', 'Avatar', 5);
    const defender = makeCard('p2-defender', 'Avatar', 3);
    const state = makeGame(makePlayer('p1', { avatarZone: [attacker] }), makePlayer('p2', { avatarZone: [defender] }));
    const declared = declareCombatAttack(state, attacker.instanceId, { type: 'AVATAR', playerId: 'p2', instanceId: defender.instanceId });
    expect(declared?.players.p1.avatarZone[0].isRested).toBe(true);
    expect(declared?.battleContext?.targetType).toBe('AVATAR');
    expect(declared?.battleContext?.snapshotPower).toBe(5);
    expect(declared?.gameEvents?.at(-1)?.event).toEqual(expect.objectContaining({
      type: 'ATTACK_DECLARED',
      targetId: defender.instanceId
    }));
  });

  it('a ready Human Shield still redirects at resolution after the declaration window (timing preserved)', () => {
    const attacker = makeCard('p1-attacker', 'Avatar', 4);
    const target = makeCard('p2-target', 'Avatar', 4);
    const shield = makeCard('p2-shield', 'Avatar', 4, 'โล่มนุษย์');
    const state = makeGame(makePlayer('p1', { avatarZone: [attacker] }), makePlayer('p2', { avatarZone: [target, shield] }));

    // Targeting a non-shield Avatar stays legal; the engine warns and redirects later.
    expect(validateAttackTarget(state, attacker.instanceId, { type: 'AVATAR', playerId: 'p2', instanceId: target.instanceId })).toBeNull();
    expect(describeShieldRedirect(state, attacker.instanceId, { type: 'AVATAR', playerId: 'p2', instanceId: target.instanceId })).toMatch(/โล่มนุษย์/);

    const declared = declareAttack(state, attacker.instanceId)!;
    const confirmed = confirmAttackTarget(declared, { type: 'AVATAR', playerId: 'p2', instanceId: target.instanceId });
    expect(confirmed.ok).toBe(true);
    if (!confirmed.ok) return;
    const battle = resolveDeclaredBattle(confirmed.state);
    expect(battle.ok).toBe(true);
    // The ready shield took the hit: it is rested and destroyed by the equal-power Grit-less tie.
    expect(battle.state.players.p2.avatarZone.map(card => card.instanceId)).toEqual([target.instanceId]);
    expect(battle.state.players.p2.hell.map(card => card.instanceId)).toContain(shield.instanceId);
    expect(battle.state.players.p1.hell.map(card => card.instanceId)).toContain(attacker.instanceId);
  });

  it('an attacker destroyed during its own declaration window ends the battle cleanly', () => {
    const attacker = makeCard('p1-attacker', 'Avatar', 5);
    attacker.layerModifiers.push({ layer: 4, powerMod: 2, sourceCardId: 'battle-react', expiresAt: 'END_OF_BATTLE' });
    const state = makeGame(makePlayer('p1', { avatarZone: [attacker] }), makePlayer('p2', {}));
    const declared = declareAttack(state, attacker.instanceId)!;

    // Simulate a React Magic sending the attacker to Hell during the window.
    const withoutAttacker = {
      ...declared,
      players: {
        ...declared.players,
        p1: {
          ...declared.players.p1,
          avatarZone: declared.players.p1.avatarZone.filter(card => card.instanceId !== attacker.instanceId),
          hell: [...declared.players.p1.hell, { ...attacker, isRested: true }]
        }
      }
    };
    const result = resolveDeclaredBattle(withoutAttacker);
    expect(result.ok).toBe(true);
    expect(result.state.battleContext).toBeUndefined();
    // The END_OF_BATTLE modifier expired the same way it does after a resolved
    // battle: transferred off Layer 4 onto the card's declared Layer 1 slot.
    expect(result.state.players.p1.hell.find(card => card.instanceId === attacker.instanceId)?.layerModifiers)
      .toEqual([expect.objectContaining({ layer: 1, powerMod: 2, sourceCardId: 'battle-react' })]);
  });
});
