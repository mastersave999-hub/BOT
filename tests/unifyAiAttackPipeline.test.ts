import { describe, expect, it } from 'vitest';
import {
  applyAiAttackDeclaration,
  applyAiDeferredAction,
  runAiTurnStep,
  shouldAiAct,
} from '../src/engine/ai/aiDriver';
import { confirmAttackTarget, declareAttack } from '../src/engine/combatKeywords';
import { passReactionPriority, queueReactionCard } from '../src/engine/reactionEngine';
import { eliminatePlayer } from '../src/engine/turnEngine';
import type { Card, CardInstance, GameState, PlayerState } from '../src/engine/types';

function makeCard(
  id: string,
  overrides: Partial<Card> & { isRested?: boolean; ownerId?: string } = {},
): CardInstance {
  const ownerId = overrides.ownerId ?? (id.startsWith('p1') ? 'p1' : id.startsWith('p3') ? 'p3' : id.startsWith('p4') ? 'p4' : 'p2');
  return {
    instanceId: id,
    ownerId,
    originalOwnerId: ownerId,
    controllerId: ownerId,
    isRested: overrides.isRested ?? false,
    isFaceUp: true,
    attachedInstances: [],
    layerModifiers: [],
    card: {
      printId: id,
      name: overrides.name ?? id,
      type: overrides.type ?? 'Avatar',
      subtype: overrides.subtype ?? null,
      soi: 1,
      cost: overrides.cost ?? 0,
      gem: overrides.gem ?? 0,
      gemColor: overrides.gemColor ?? 'แดง',
      power: overrides.power ?? 0,
      symbol: overrides.symbol ?? null,
      color: overrides.color ?? 'แดง',
      rarity: overrides.rarity ?? 'C',
      isOnlyOne: false,
      isBias: false,
      isCollab: false,
      mainEffect: overrides.mainEffect ?? '',
      imageUrl: 'https://cdn.bottcg.com/cards/test.png',
    },
  };
}

function makePlayer(id: string, name: string, seat: number, partial: Partial<PlayerState> = {}): PlayerState {
  return {
    id,
    name,
    seat,
    deck: [makeCard(`${id}-d1`, { type: 'Magic', ownerId: id }), makeCard(`${id}-d2`, { type: 'Magic', ownerId: id })],
    hand: [],
    lifeDeck: [
      { ...makeCard(`${id}-l1`, { type: 'Life', ownerId: id }), isFaceUp: false },
      { ...makeCard(`${id}-l2`, { type: 'Life', ownerId: id }), isFaceUp: false },
    ],
    avatarZone: [],
    constructZone: [],
    magicZone: [],
    hell: [],
    darkDimension: [],
    isCritical: false,
    reactMagicBudget: { ownTurnRemaining: 1, opponentTurnRemaining: 1 },
    usedMagicTypesThisTurn: new Set(),
    ...partial,
  };
}

function makeDuelState(overrides: Partial<GameState> = {}): GameState {
  const p1 = overrides.players?.p1 ?? makePlayer('p1', 'Human', 0);
  const p2 = overrides.players?.p2 ?? makePlayer('p2', 'Bot', 1);
  return {
    id: 'unify-ai-attack',
    mode: 'DUEL',
    playerOrder: ['p1', 'p2'],
    currentTurnPlayerIndex: 1,
    currentPhase: 'BATTLE',
    turnNumber: 2,
    roundNumber: 1,
    landMagicZone: null,
    players: { p1, p2 },
    eventLog: [],
    ruleMode: 'HYBRID',
    ...overrides,
  };
}

describe('Unify AI Attack Pipeline with Standardized Two-Step Flow', () => {
  it('rests attacker and captures Layer 3 Snapshot BEFORE ON_ATTACK triggers fire (with Reaction Window)', () => {
    const aiAttacker = makeCard('p2-on-attack', {
      type: 'Avatar',
      power: 4,
      mainEffect: 'เมื่อ Avatar ใบนี้โจมตี : Avatar นี้ POWER +2',
    });
    // Base power 4 is a legal even-trade candidate before ON_ATTACK fires; after +2 (6 > 4) attacker survives cleanly.
    const defender = makeCard('p1-defender', { type: 'Avatar', power: 4 });
    const reactDraw = makeCard('p1-react', {
      type: 'Magic',
      subtype: 'React',
      mainEffect: 'จั่วการ์ด 1 ใบ',
    });
    const state = makeDuelState({
      players: {
        p1: makePlayer('p1', 'Human', 0, { avatarZone: [defender], hand: [reactDraw] }),
        p2: makePlayer('p2', 'Bot', 1, { avatarZone: [aiAttacker] }),
      },
    });

    // Step 1: AI declares attack -> rests attacker, takes Layer 3 Snapshot (4), opens ATTACK_DECLARED Reaction Window.
    const declaredStep = runAiTurnStep(state, 'p2');
    expect(declaredStep.kind).toBe('APPLIED');
    const postDeclare = declaredStep.state;

    expect(postDeclare.players.p2.avatarZone[0].isRested).toBe(true);
    expect(postDeclare.battleContext?.attackerInstanceId).toBe(aiAttacker.instanceId);
    expect(postDeclare.battleContext?.targetType).toBe('PENDING');
    expect(postDeclare.battleContext?.snapshotPower).toBe(4);
    // ON_ATTACK has NOT fired yet while ATTACK_DECLARED Reaction Window is open.
    expect(postDeclare.players.p2.avatarZone[0].layerModifiers).toHaveLength(0);
    expect(postDeclare.reactionWindow?.trigger.type).toBe('ATTACK_DECLARED');
    expect(postDeclare.reactionWindow?.priorityPlayerId).toBe('p1');
    expect(postDeclare.gameEvents?.at(-1)?.event).toEqual(
      expect.objectContaining({
        type: 'ATTACK_DECLARED',
        attackerId: aiAttacker.instanceId,
        targetId: `${aiAttacker.instanceId}:PENDING`,
      }),
    );

    // Step 2: Human passes priority -> AI passes priority -> START_ATTACK fires ON_ATTACK (+2 on top of snapshot 4) -> confirms target -> opens AVATAR_WOULD_BE_DESTROYED -> resolves battle.
    const afterHumanPass = passReactionPriority(postDeclare, 'p1');
    expect(afterHumanPass.ok).toBe(true);
    if (!afterHumanPass.ok) return;

    let current = runAiTurnStep(afterHumanPass.state, 'p2').state;
    // Defender is about to be destroyed and p1 still holds a React card -> AVATAR_WOULD_BE_DESTROYED window opens.
    if (current.reactionWindow) {
      expect(current.reactionWindow.trigger.type).toBe('AVATAR_WOULD_BE_DESTROYED');
      const p1Pass = passReactionPriority(current, 'p1');
      expect(p1Pass.ok).toBe(true);
      if (p1Pass.ok) {
        current = p1Pass.pendingAction
          ? applyAiDeferredAction(p1Pass.state, p1Pass.pendingAction, 'p2').state
          : runAiTurnStep(p1Pass.state, 'p2').state;
      }
    }
    expect(current.reactionWindow).toBeUndefined();
    expect(current.battleContext).toBeUndefined();
    // 4 (Layer 3 Snapshot) + 2 (post-snapshot ON_ATTACK) = 6 > 4 -> defender destroyed, attacker survives rested!
    expect(current.players.p1.hell.map(c => c.instanceId)).toContain(defender.instanceId);
    expect(current.players.p2.avatarZone.map(c => c.instanceId)).toContain(aiAttacker.instanceId);
    expect(current.players.p2.avatarZone[0].isRested).toBe(true);
  });

  it('captures Layer 3 Snapshot BEFORE ON_ATTACK even when no Reaction Window opens', () => {
    const aiAttacker = makeCard('p2-on-attack', {
      type: 'Avatar',
      power: 4,
      mainEffect: 'เมื่อ Avatar ใบนี้โจมตี : Avatar นี้ POWER +2',
    });
    const defender = makeCard('p1-defender', { type: 'Avatar', power: 5 });
    const state = makeDuelState({
      players: {
        p1: makePlayer('p1', 'Human', 0, { avatarZone: [defender], hand: [] }),
        p2: makePlayer('p2', 'Bot', 1, { avatarZone: [aiAttacker] }),
      },
    });

    // Direct declaration path (e.g. LLM brain choosing an attack whose ON_ATTACK pushes 4 -> 6 > 5)
    const outcome = applyAiAttackDeclaration(state, 'p2', aiAttacker.instanceId);
    expect(outcome.kind).toBe('APPLIED');
    expect(outcome.state.battleContext).toBeUndefined();
    // 4 (snapshot) + 2 (ON_ATTACK) = 6 > 5 -> defender destroyed, attacker survives rested.
    expect(outcome.state.players.p1.hell.map(c => c.instanceId)).toContain(defender.instanceId);
    expect(outcome.state.players.p2.avatarZone.map(c => c.instanceId)).toContain(aiAttacker.instanceId);
    expect(outcome.state.players.p2.avatarZone[0].isRested).toBe(true);
    expect(outcome.state.gameEvents?.some(e => e.event.type === 'ATTACK_DECLARED')).toBe(true);
    expect(outcome.state.gameEvents?.some(e => e.event.type === 'BATTLE_ENDED')).toBe(true);
  });

  it('closes battleContext cleanly if a React card destroys the AI attacker during ATTACK_DECLARED', () => {
    const aiAttacker = makeCard('p2-attacker', { type: 'Avatar', power: 5 });
    const defender = makeCard('p1-defender', { type: 'Avatar', power: 3 });
    const reactKill = makeCard('p1-react-kill', {
      type: 'Magic',
      subtype: 'React',
      mainEffect: 'ทำลาย Avatar 1 ใบ',
    });
    const state = makeDuelState({
      players: {
        p1: makePlayer('p1', 'Human', 0, { avatarZone: [defender], hand: [reactKill] }),
        p2: makePlayer('p2', 'Bot', 1, { avatarZone: [aiAttacker] }),
      },
    });

    const declared = applyAiAttackDeclaration(state, 'p2', aiAttacker.instanceId);
    expect(declared.state.reactionWindow?.priorityPlayerId).toBe('p1');

    // Human plays React to destroy the declared attacker on the chain.
    const queued = queueReactionCard(declared.state, 'p1', reactKill.instanceId, aiAttacker.instanceId);
    expect(queued.ok).toBe(true);
    if (!queued.ok) return;

    // AI passes (no counter-reaction), then Human passes -> React destroys attacker, START_ATTACK cleans up battleContext.
    const aiPass = runAiTurnStep(queued.state, 'p2');
    const humanPass = passReactionPriority(aiPass.state, 'p1');
    expect(humanPass.ok).toBe(true);
    if (!humanPass.ok) return;

    expect(humanPass.pendingAction?.type).toBe('START_ATTACK');
    const finished = applyAiDeferredAction(humanPass.state, humanPass.pendingAction!, 'p2');
    expect(finished.state.battleContext).toBeUndefined();
    expect(finished.state.players.p2.hell.map(c => c.instanceId)).toContain(aiAttacker.instanceId);
    expect(finished.state.players.p1.avatarZone.map(c => c.instanceId)).toContain(defender.instanceId);
  });

  it('opens Reaction Window on AI attack and redirects to defender โล่มนุษย์ (Human Shield) at resolution', () => {
    const aiAttacker = makeCard('p2-attacker', { type: 'Avatar', power: 4 });
    const weakTarget = makeCard('p1-target', { type: 'Avatar', power: 2 });
    const shieldAvatar = makeCard('p1-shield', {
      type: 'Avatar',
      power: 4,
      mainEffect: 'โล่มนุษย์',
    });
    const reactBuff = makeCard('p1-react-draw', {
      type: 'Magic',
      subtype: 'React',
      mainEffect: 'จั่วการ์ด 1 ใบ',
    });
    const state = makeDuelState({
      players: {
        p1: makePlayer('p1', 'Human', 0, {
          avatarZone: [weakTarget, shieldAvatar],
          hand: [reactBuff],
        }),
        p2: makePlayer('p2', 'Bot', 1, { avatarZone: [aiAttacker] }),
      },
    });

    // 1. Full Reaction Window -> START_ATTACK honors ready โล่มนุษย์.
    const step1 = runAiTurnStep(state, 'p2');
    expect(step1.state.reactionWindow?.trigger.type).toBe('ATTACK_DECLARED');
    expect(step1.state.battleContext?.targetType).toBe('PENDING');

    const afterPass = passReactionPriority(step1.state, 'p1');
    expect(afterPass.ok).toBe(true);
    if (!afterPass.ok) return;

    // Step 2: AI finishes passing ATTACK_DECLARED -> confirms p1-shield -> opens AVATAR_WOULD_BE_DESTROYED because both 4-PWR Avatars leave.
    let current = runAiTurnStep(afterPass.state, 'p2').state;
    let guard = 0;
    while (current.reactionWindow && guard < 6) {
      guard += 1;
      if (current.reactionWindow.priorityPlayerId === 'p1') {
        const p1Pass = passReactionPriority(current, 'p1');
        expect(p1Pass.ok).toBe(true);
        if (!p1Pass.ok) break;
        current = p1Pass.pendingAction
          ? applyAiDeferredAction(p1Pass.state, p1Pass.pendingAction, 'p2').state
          : p1Pass.state;
      } else {
        current = runAiTurnStep(current, 'p2').state;
      }
    }
    expect(current.battleContext).toBeUndefined();
    // Shield absorbed the 4 vs 4 equal-power battle (both sent to Hell); weakTarget survived.
    expect(current.players.p1.avatarZone.map(c => c.instanceId)).toEqual([weakTarget.instanceId]);
    expect(current.players.p1.hell.map(c => c.instanceId)).toContain(shieldAvatar.instanceId);
    expect(current.players.p2.hell.map(c => c.instanceId)).toContain(aiAttacker.instanceId);

    // 2. Also verify deferred RESOLVE_COMBAT targeting weakTarget redirects to ready โล่มนุษย์ at resolution.
    const noHandState = makeDuelState({
      players: {
        p1: makePlayer('p1', 'Human', 0, { avatarZone: [weakTarget, shieldAvatar], hand: [] }),
        p2: makePlayer('p2', 'Bot', 1, { avatarZone: [aiAttacker] }),
      },
    });
    const pendingDeclared = declareAttack(noHandState, aiAttacker.instanceId)!;
    const confirmedOnWeak = confirmAttackTarget(pendingDeclared, {
      type: 'AVATAR',
      playerId: 'p1',
      instanceId: weakTarget.instanceId,
    });
    expect(confirmedOnWeak.ok).toBe(true);
    if (!confirmedOnWeak.ok) return;
    const deferredOutcome = applyAiDeferredAction(
      confirmedOnWeak.state,
      {
        type: 'RESOLVE_COMBAT',
        actorId: 'p2',
        sourceCard: aiAttacker,
        targetPlayerId: 'p1',
        targetAvatarId: weakTarget.instanceId,
        checkedAvatarIds: [aiAttacker.instanceId, weakTarget.instanceId],
      },
      'p2',
    );
    expect(deferredOutcome.state.battleContext).toBeUndefined();
    expect(deferredOutcome.state.players.p1.avatarZone.map(c => c.instanceId)).toEqual([weakTarget.instanceId]);
    expect(deferredOutcome.state.players.p1.hell.map(c => c.instanceId)).toContain(shieldAvatar.instanceId);
  });

  it('never leaves battleContext stuck in PENDING if opponent buffs during ATTACK_DECLARED', () => {
    const aiAttacker = makeCard('p2-attacker', { type: 'Avatar', power: 4 });
    const defender = makeCard('p1-defender', { type: 'Avatar', power: 3 });
    const reactBuff = makeCard('p1-react-buff', {
      type: 'Magic',
      subtype: 'React',
      mainEffect: 'Avatar 1 ใบ POWER +3 จนจบเทิร์น',
    });
    const state = makeDuelState({
      players: {
        p1: makePlayer('p1', 'Human', 0, { avatarZone: [defender], hand: [reactBuff] }),
        p2: makePlayer('p2', 'Bot', 1, { avatarZone: [aiAttacker] }),
      },
    });

    const declared = runAiTurnStep(state, 'p2');
    expect(declared.state.battleContext?.targetType).toBe('PENDING');

    // Defender buffs p1-defender to 6 POWER during ATTACK_DECLARED so no favorable trade remains.
    const queued = queueReactionCard(declared.state, 'p1', reactBuff.instanceId, defender.instanceId);
    expect(queued.ok).toBe(true);
    if (!queued.ok) return;

    const aiPass = runAiTurnStep(queued.state, 'p2');
    const humanPass = passReactionPriority(aiPass.state, 'p1');
    expect(humanPass.ok).toBe(true);
    if (!humanPass.ok) return;

    const finished = applyAiDeferredAction(humanPass.state, humanPass.pendingAction!, 'p2');
    // Fallback legal target confirms and resolves combat cleanly: battleContext must be cleared.
    expect(finished.state.battleContext).toBeUndefined();
    expect(finished.state.players.p2.hell.map(c => c.instanceId)).toContain(aiAttacker.instanceId);
  });

  it('executes AI attacks cleanly in 3-4 player AD_MUA, skipping eliminated players and respecting Round 1 lock', () => {
    const p1Avatar = makeCard('p1-avatar', { type: 'Avatar', power: 2 });
    const p2Avatar = makeCard('p2-avatar', { type: 'Avatar', power: 2 });
    const p3Attacker = makeCard('p3-attacker', { type: 'Avatar', power: 5 });
    const p4Defender = makeCard('p4-defender', { type: 'Avatar', power: 3 });

    // Round 1 lock (turnNumber < 4 for 4 players) rejects AI attack declaration.
    let state: GameState = {
      id: 'ad-mua-unify',
      mode: 'AD_MUA',
      playerOrder: ['p1', 'p2', 'p3', 'p4'],
      currentTurnPlayerIndex: 2, // p3 AI active
      currentPhase: 'BATTLE',
      turnNumber: 3,
      roundNumber: 1,
      roundStartPlayerId: 'p1',
      landMagicZone: null,
      players: {
        p1: makePlayer('p1', 'Human 1', 0, { avatarZone: [p1Avatar] }),
        p2: makePlayer('p2', 'Bot 2', 1, { avatarZone: [p2Avatar] }),
        p3: makePlayer('p3', 'Bot 3', 2, { avatarZone: [p3Attacker] }),
        p4: makePlayer('p4', 'Bot 4', 3, { avatarZone: [p4Defender] }),
      },
      eventLog: [],
      ruleMode: 'HYBRID',
    };

    const lockedOutcome = applyAiAttackDeclaration(state, 'p3', p3Attacker.instanceId);
    expect(lockedOutcome.kind).toBe('WAITING');

    // Eliminate p2, advance to turn 4 (Round 1 attack lock lifted): p3 should attack surviving p4/p1 cleanly with no reactions.
    state = eliminatePlayer({ ...state, turnNumber: 4 }, 'p2', 'ถูกกำจัด').state;
    expect(state.playerOrder).toEqual(['p1', 'p3', 'p4']);
    expect(state.playerOrder[state.currentTurnPlayerIndex]).toBe('p3');

    const step1 = runAiTurnStep(state, 'p3');
    expect(step1.kind).toBe('APPLIED');
    expect(step1.state.battleContext).toBeUndefined();
    expect(step1.state.players.p3.avatarZone[0].isRested).toBe(true);
    // p4-defender (PWR 3) is highest-scoring favorable target (score 23 vs p1-avatar score 22) and was destroyed; eliminated p2 stayed excluded.
    expect(step1.state.players.p4.hell.map(c => c.instanceId)).toContain(p4Defender.instanceId);
    expect(step1.state.playerOrder).toEqual(['p1', 'p3', 'p4']);
    expect(step1.state.eliminatedPlayerIds).toEqual(['p2']);

    // Next AI step finds no ready attackers left and cleanly advances to END -> passes turn to p4.
    let current = step1.state;
    let guard = 0;
    while (guard < 10 && shouldAiAct(current, 'p3')) {
      const next = runAiTurnStep(current, 'p3');
      current = next.state;
      guard += 1;
      if (next.kind === 'DONE') break;
    }
    expect(guard).toBeLessThan(10);
    expect(current.playerOrder[current.currentTurnPlayerIndex]).toBe('p4');
    expect(current.currentPhase).toBe('DRAW');
  });

  it('detects Critical State LIFE damage win when AI executes a direct LIFE attack', () => {
    const aiAttacker = makeCard('p2-finisher', { type: 'Avatar', power: 5 });
    const criticalHuman = makePlayer('p1', 'Human', 0, {
      avatarZone: [],
      isCritical: true,
      lifeDeck: [makeCard('p1-l1', { type: 'Life', ownerId: 'p1' })],
    });
    const state = makeDuelState({
      players: {
        p1: criticalHuman,
        p2: makePlayer('p2', 'Bot', 1, { avatarZone: [aiAttacker] }),
      },
    });

    const outcome = runAiTurnStep(state, 'p2');
    expect(outcome.kind).toBe('DONE');
    expect(outcome.winnerId).toBe('p2');
    expect(outcome.state.battleContext).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Ported from the unify-AI-attack-pipeline PR: the declaration gate is the
// same engine gate the human UI goes through, and a refused declaration
// must not mutate the state.
// ---------------------------------------------------------------------------

describe('AI declaration gate parity with the human UI', () => {
  it('refuses an illegal declaration through the same engine gate as the human UI', () => {
    const attacker = makeCard('p2-attacker', { type: 'Avatar', cost: 2, power: 5 });
    const rested = makeCard('p2-rested', { type: 'Avatar', cost: 2, power: 5, isRested: true });
    const state = makeDuelState({
      players: {
        p1: makePlayer('p1', 'Human', 0),
        p2: makePlayer('p2', 'Bot', 1, { avatarZone: [attacker, rested] }),
      },
    });

    expect(applyAiAttackDeclaration(state, 'p2', rested.instanceId).reason).toBe('Attack declaration is not legal');
    expect(applyAiAttackDeclaration({ ...state, currentPhase: 'MAIN' }, 'p2', attacker.instanceId).reason).toBe(
      'Attack declaration is not legal',
    );
    // Nothing was mutated by the refused declarations.
    expect(state.battleContext).toBeUndefined();
    expect(state.players.p2.avatarZone.find(card => card.instanceId === attacker.instanceId)?.isRested).toBe(false);
  });
});
