import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Card, CardInstance, GameState, PlayerState } from '../src/engine/types';
import {
  canDeclareAttack,
  confirmAttackTarget,
  declareAttack,
  resolveDeclaredBattle,
  validateAttackTarget,
} from '../src/engine/combatKeywords';
import { deriveLegalAvatarActions } from '../src/engine/legalActions';
import { declineExitPrevention, useExitPrevention } from '../src/engine/gameRules';
import { eliminatePlayer } from '../src/engine/turnEngine';
import { chooseCombatTarget, runAiTurnStep } from '../src/engine/ai/aiDriver';
import { buildAiContext } from '../src/engine/ai/aiContextBuilder';
import { resetAiBrainQuota, runAiTurnStepWithBrain } from '../src/engine/ai/aiBrain';
import { Playmat } from '../src/components/game/Playmat';

vi.mock('../src/engine/soundEngine', () => ({
  getSoundPreferences: () => ({ muted: true, volume: 0 }),
  playSfx: vi.fn(),
  toggleSoundMuted: vi.fn(),
}));

interface TestCardOptions {
  type?: Card['type'];
  subtype?: Card['subtype'];
  cost?: number;
  power?: number;
  name?: string;
  mainEffect?: string;
  ownerId?: string;
  isFaceUp?: boolean;
  isRested?: boolean;
  printId?: string;
}

function makeCard(instanceId: string, options: TestCardOptions = {}): CardInstance {
  const ownerId =
    options.ownerId ??
    (instanceId.startsWith('p4')
      ? 'p4'
      : instanceId.startsWith('p3')
        ? 'p3'
        : instanceId.startsWith('p2')
          ? 'p2'
          : 'p1');
  const type = options.type ?? 'Avatar';
  return {
    instanceId,
    ownerId,
    originalOwnerId: ownerId,
    controllerId: ownerId,
    isRested: options.isRested ?? false,
    isFaceUp: options.isFaceUp ?? (type !== 'Life'),
    attachedInstances: [],
    layerModifiers: [],
    card: {
      printId: options.printId ?? instanceId,
      name: options.name ?? instanceId,
      type,
      subtype: options.subtype ?? null,
      soi: 1,
      cost: options.cost ?? 0,
      gem: 0,
      gemColor: 'แดง',
      power: options.power ?? 0,
      symbol: null,
      color: 'แดง',
      rarity: 'C',
      isOnlyOne: false,
      isBias: false,
      isCollab: false,
      mainEffect: options.mainEffect ?? '',
      imageUrl: 'https://cdn.bottcg.com/cards/test.png',
    },
  };
}

function makePlayer(id: string, seat: number, partial: Partial<PlayerState> = {}): PlayerState {
  return {
    id,
    name: `Player ${id}`,
    seat,
    deck: [
      makeCard(`${id}-deck-1`, { type: 'Avatar', ownerId: id }),
      makeCard(`${id}-deck-2`, { type: 'Avatar', ownerId: id }),
    ],
    hand: [],
    lifeDeck: [
      makeCard(`${id}-life-1`, { type: 'Life', ownerId: id }),
      makeCard(`${id}-life-2`, { type: 'Life', ownerId: id }),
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

function makeDuelState(p1: PlayerState, p2: PlayerState, overrides: Partial<GameState> = {}): GameState {
  return {
    id: 'construct-combat-duel',
    mode: 'DUEL',
    playerOrder: ['p1', 'p2'],
    currentTurnPlayerIndex: 0,
    currentPhase: 'BATTLE',
    turnNumber: 2,
    roundNumber: 1,
    players: { p1, p2 },
    landMagicZone: null,
    eventLog: [],
    stateRevision: 0,
    ...overrides,
  };
}

afterEach(() => {
  resetAiBrainQuota();
  vi.unstubAllGlobals();
});

describe('Rulebook v3.2 Construct Combat & Targeting', () => {
  it('allows targeting an opponent face-up Construct even when the opponent has Avatars, and allows LIFE when opponent has Constructs but 0 Avatars', () => {
    const attacker = makeCard('p1-attacker', { type: 'Avatar', power: 5 });
    const oppAvatar = makeCard('p2-avatar', { type: 'Avatar', power: 6 });
    const oppConstruct = makeCard('p2-construct', { type: 'Construct', power: 3 });
    const faceDownConstruct = makeCard('p2-construct-hidden', { type: 'Construct', power: 1, isFaceUp: false });

    const withAvatarAndConstruct = makeDuelState(
      makePlayer('p1', 0, { avatarZone: [attacker] }),
      makePlayer('p2', 1, { avatarZone: [oppAvatar], constructZone: [oppConstruct, faceDownConstruct] })
    );

    // Legal to target face-up Construct even though opponent controls an Avatar.
    expect(canDeclareAttack(withAvatarAndConstruct, attacker.instanceId, {
      type: 'CONSTRUCT',
      playerId: 'p2',
      instanceId: oppConstruct.instanceId,
    })).toBe(true);
    expect(validateAttackTarget(withAvatarAndConstruct, attacker.instanceId, {
      type: 'CONSTRUCT',
      playerId: 'p2',
      instanceId: oppConstruct.instanceId,
    })).toBeNull();

    // Face-down Construct and LIFE (while Avatar exists without Egg Kick) are illegal.
    expect(validateAttackTarget(withAvatarAndConstruct, attacker.instanceId, {
      type: 'CONSTRUCT',
      playerId: 'p2',
      instanceId: faceDownConstruct.instanceId,
    })).toBeTruthy();
    expect(validateAttackTarget(withAvatarAndConstruct, attacker.instanceId, {
      type: 'LIFE',
      playerId: 'p2',
    })).toBeTruthy();

    // Opponent has Constructs in constructZone but 0 Avatars in avatarZone -> LIFE is legal!
    const zeroAvatarWithConstruct = makeDuelState(
      makePlayer('p1', 0, { avatarZone: [attacker] }),
      makePlayer('p2', 1, { avatarZone: [], constructZone: [oppConstruct] })
    );
    expect(canDeclareAttack(zeroAvatarWithConstruct, attacker.instanceId, { type: 'LIFE', playerId: 'p2' })).toBe(true);
    expect(validateAttackTarget(zeroAvatarWithConstruct, attacker.instanceId, { type: 'LIFE', playerId: 'p2' })).toBeNull();

    const declared = declareAttack(zeroAvatarWithConstruct, attacker.instanceId)!;
    const confirmedLife = confirmAttackTarget(declared, { type: 'LIFE', playerId: 'p2' });
    expect(confirmedLife.ok).toBe(true);
    if (!confirmedLife.ok) return;
    const lifeBattle = resolveDeclaredBattle(confirmedLife.state);
    expect(lifeBattle.ok).toBe(true);
    expect(lifeBattle.state.players.p2.lifeDeck[0].isFaceUp).toBe(true);
    expect(lifeBattle.state.players.p2.constructZone).toHaveLength(1);
  });

  it('prevents Constructs from declaring attacks', () => {
    const ownConstruct = makeCard('p1-construct', { type: 'Construct', power: 8 });
    const oppAvatar = makeCard('p2-avatar', { type: 'Avatar', power: 2 });
    const oppConstruct = makeCard('p2-construct', { type: 'Construct', power: 2 });

    const state = makeDuelState(
      makePlayer('p1', 0, { constructZone: [ownConstruct] }),
      makePlayer('p2', 1, { avatarZone: [oppAvatar], constructZone: [oppConstruct] })
    );

    expect(deriveLegalAvatarActions(state, 'p1', ownConstruct)).toEqual([]);
    expect(canDeclareAttack(state, ownConstruct.instanceId, {
      type: 'CONSTRUCT',
      playerId: 'p2',
      instanceId: oppConstruct.instanceId,
    })).toBe(false);
    expect(declareAttack(state, ownConstruct.instanceId)).toBeNull();
    expect(validateAttackTarget(state, ownConstruct.instanceId, {
      type: 'AVATAR',
      playerId: 'p2',
      instanceId: oppAvatar.instanceId,
    })).toBeTruthy();

    // Defensive check even if a Construct instance were anomalously placed in avatarZone.
    const anomalousState = makeDuelState(
      makePlayer('p1', 0, { avatarZone: [ownConstruct] }),
      makePlayer('p2', 1, { avatarZone: [oppAvatar] })
    );
    expect(deriveLegalAvatarActions(anomalousState, 'p1', ownConstruct)).toEqual([]);
    expect(declareAttack(anomalousState, ownConstruct.instanceId)).toBeNull();
  });

  it('destroys Construct when Attacker POWER > Construct POWER and keeps Attacker alive (including Layer 0-4 modifiers)', () => {
    const attacker = makeCard('p1-attacker', { type: 'Avatar', power: 4 });
    // Layer 4 combat bonus raises attacker to 6 POWER vs Construct net POWER 5 (base 3 + continuous 2).
    attacker.layerModifiers.push({
      layer: 4,
      powerMod: 2,
      sourceCardId: 'unity-helper',
      expiresAt: 'END_OF_BATTLE',
    });
    const construct = makeCard('p2-construct', { type: 'Construct', power: 3 });
    construct.layerModifiers.push({ layer: 2, powerMod: 2, sourceCardId: 'fortify-aura' });

    const state = makeDuelState(
      makePlayer('p1', 0, { avatarZone: [attacker] }),
      makePlayer('p2', 1, { constructZone: [construct] })
    );

    const declared = declareAttack(state, attacker.instanceId)!;
    const confirmed = confirmAttackTarget(declared, {
      type: 'CONSTRUCT',
      playerId: 'p2',
      instanceId: construct.instanceId,
    });
    expect(confirmed.ok).toBe(true);
    if (!confirmed.ok) return;

    const battle = resolveDeclaredBattle(confirmed.state);
    expect(battle.ok).toBe(true);
    expect(battle.state.battleContext).toBeUndefined();
    expect(battle.state.players.p2.constructZone).toHaveLength(0);
    expect(battle.state.players.p2.hell.map(c => c.instanceId)).toContain(construct.instanceId);
    expect(battle.state.players.p1.avatarZone.map(c => c.instanceId)).toContain(attacker.instanceId);
    expect(battle.state.players.p1.avatarZone[0].isRested).toBe(true);
    expect(battle.state.players.p1.hell).toHaveLength(0);

    const endedEvent = battle.state.gameEvents?.find(item => item.event.type === 'BATTLE_ENDED')?.event;
    expect(endedEvent).toMatchObject({
      type: 'BATTLE_ENDED',
      targetType: 'CONSTRUCT',
      targetId: construct.instanceId,
      destroyedDefender: true,
      destroyedAttacker: false,
    });
  });

  it('resolves "ต่อยปูนขำๆ" on Attacker POWER === Construct POWER with neither card destroyed', () => {
    const attacker = makeCard('p1-attacker', { type: 'Avatar', power: 5 });
    const construct = makeCard('p2-construct', { type: 'Construct', power: 5 });
    const state = makeDuelState(
      makePlayer('p1', 0, { avatarZone: [attacker] }),
      makePlayer('p2', 1, { constructZone: [construct] })
    );

    const declared = declareAttack(state, attacker.instanceId)!;
    const confirmed = confirmAttackTarget(declared, {
      type: 'CONSTRUCT',
      playerId: 'p2',
      instanceId: construct.instanceId,
    });
    expect(confirmed.ok).toBe(true);
    if (!confirmed.ok) return;

    const battle = resolveDeclaredBattle(confirmed.state);
    expect(battle.ok).toBe(true);
    expect(battle.state.players.p2.constructZone.map(c => c.instanceId)).toEqual([construct.instanceId]);
    expect(battle.state.players.p1.avatarZone.map(c => c.instanceId)).toEqual([attacker.instanceId]);
    expect(battle.state.players.p2.hell).toHaveLength(0);
    expect(battle.state.players.p1.hell).toHaveLength(0);
    expect(battle.events.some(line => line.includes('ต่อยปูนขำๆ'))).toBe(true);

    const endedEvent = battle.state.gameEvents?.find(item => item.event.type === 'BATTLE_ENDED')?.event;
    expect(endedEvent).toMatchObject({
      type: 'BATTLE_ENDED',
      targetType: 'CONSTRUCT',
      destroyedDefender: false,
      destroyedAttacker: false,
    });
  });

  it('keeps both Attacker and Construct alive when Attacker POWER < Construct POWER', () => {
    const attacker = makeCard('p1-attacker', { type: 'Avatar', power: 3 });
    const construct = makeCard('p2-construct', { type: 'Construct', power: 7 });
    const state = makeDuelState(
      makePlayer('p1', 0, { avatarZone: [attacker] }),
      makePlayer('p2', 1, { constructZone: [construct] })
    );

    const declared = declareAttack(state, attacker.instanceId)!;
    const confirmed = confirmAttackTarget(declared, {
      type: 'CONSTRUCT',
      playerId: 'p2',
      instanceId: construct.instanceId,
    });
    expect(confirmed.ok).toBe(true);
    if (!confirmed.ok) return;

    const battle = resolveDeclaredBattle(confirmed.state);
    expect(battle.ok).toBe(true);
    expect(battle.state.players.p2.constructZone.map(c => c.instanceId)).toEqual([construct.instanceId]);
    expect(battle.state.players.p1.avatarZone.map(c => c.instanceId)).toEqual([attacker.instanceId]);
    expect(battle.state.players.p1.hell).toHaveLength(0);
    expect(battle.state.players.p2.hell).toHaveLength(0);
  });

  it('interacts cleanly with โล่มนุษย์ redirect and destruction prevention shields on Construct combat', () => {
    // 1. Ready โล่มนุษย์ redirects a Construct attack to the Human Shield Avatar.
    const attacker = makeCard('p1-attacker', { type: 'Avatar', power: 6 });
    const shield = makeCard('p2-shield', { type: 'Avatar', power: 6, mainEffect: 'โล่มนุษย์' });
    const construct = makeCard('p2-construct', { type: 'Construct', power: 2 });
    const shieldState = makeDuelState(
      makePlayer('p1', 0, { avatarZone: [attacker] }),
      makePlayer('p2', 1, { avatarZone: [shield], constructZone: [construct] })
    );
    const declaredShield = declareAttack(shieldState, attacker.instanceId)!;
    const confirmedShield = confirmAttackTarget(declaredShield, {
      type: 'CONSTRUCT',
      playerId: 'p2',
      instanceId: construct.instanceId,
    });
    expect(confirmedShield.ok).toBe(true);
    if (!confirmedShield.ok) return;
    const redirectedBattle = resolveDeclaredBattle(confirmedShield.state);
    expect(redirectedBattle.ok).toBe(true);
    expect(redirectedBattle.state.players.p2.constructZone.map(c => c.instanceId)).toEqual([construct.instanceId]);
    expect(redirectedBattle.state.players.p2.hell.map(c => c.instanceId)).toContain(shield.instanceId);
    expect(redirectedBattle.state.players.p1.hell.map(c => c.instanceId)).toContain(attacker.instanceId);
    const endedShield = redirectedBattle.state.gameEvents?.find(item => item.event.type === 'BATTLE_ENDED')?.event;
    expect(endedShield).toMatchObject({
      type: 'BATTLE_ENDED',
      targetType: 'AVATAR',
      targetId: shield.instanceId,
      redirectedByShield: true,
    });

    // 2. Conditioned automatic destruction shield + activated exit prevention shield on Construct.
    const protectedConstruct = makeCard('p2-guarded', { type: 'Construct', power: 2 });
    protectedConstruct.preventionShields = [
      {
        id: 'nano-ward',
        kind: 'DESTRUCTION',
        mode: 'AUTOMATIC',
        usesRemaining: 1,
        condition: { attackerPowerLessThan: 10 },
      },
      {
        id: 'emergency-brace',
        kind: 'DESTRUCTION',
        mode: 'ACTIVATED',
        usesRemaining: 1,
        sourceControllerId: 'p2',
      },
    ];
    const strongAttacker = makeCard('p1-strong', { type: 'Avatar', power: 8 });
    const secondAttacker = makeCard('p1-second', { type: 'Avatar', power: 11 });
    const prevState = makeDuelState(
      makePlayer('p1', 0, { avatarZone: [strongAttacker, secondAttacker] }),
      makePlayer('p2', 1, { constructZone: [protectedConstruct] })
    );

    // First hit (8 PWR < 10): automatic shield saves Construct.
    const d1 = declareAttack(prevState, strongAttacker.instanceId)!;
    const c1 = confirmAttackTarget(d1, { type: 'CONSTRUCT', playerId: 'p2', instanceId: protectedConstruct.instanceId });
    expect(c1.ok).toBe(true);
    if (!c1.ok) return;
    const b1 = resolveDeclaredBattle(c1.state);
    expect(b1.ok).toBe(true);
    expect(b1.state.players.p2.constructZone).toHaveLength(1);
    expect(b1.state.pendingExitPrevention).toBeUndefined();

    // Second hit (11 PWR >= 10): bypasses <10 automatic shield, opens activated exit prevention for p2.
    const d2 = declareAttack(b1.state, secondAttacker.instanceId)!;
    const c2 = confirmAttackTarget(d2, { type: 'CONSTRUCT', playerId: 'p2', instanceId: protectedConstruct.instanceId });
    expect(c2.ok).toBe(true);
    if (!c2.ok) return;
    const b2 = resolveDeclaredBattle(c2.state);
    expect(b2.ok).toBe(true);
    expect(b2.state.pendingExitPrevention?.targetCardId).toBe(protectedConstruct.instanceId);

    // Declining activated exit prevention sends Construct to Hell; using it opens Reaction Window to save it.
    const declined = declineExitPrevention(b2.state, 'p2');
    expect(declined.ok).toBe(true);
    expect(declined.state.players.p2.constructZone).toHaveLength(0);
    expect(declined.state.players.p2.hell.map(c => c.instanceId)).toContain(protectedConstruct.instanceId);

    const used = useExitPrevention(b2.state, 'p2', 'emergency-brace');
    expect(used.ok).toBe(true);
    expect(used.state.reactionWindow).toBeDefined();
  });

  it('does not trigger Avatar-combat-only wake/LIFE-flip effects when destroying a Construct', () => {
    const weapon = makeCard('p1-weapon', {
      type: 'Magic',
      subtype: 'Modification',
      printId: 'BT05-065',
      mainEffect: 'เมื่อ Avatar ที่สวมใส่ โจมตีและทำลาย Avatar ฝ่ายตรงข้ามสำเร็จ เปลี่ยนเป็นสภาพตื่น',
    });
    const attacker = makeCard('p1-attacker', { type: 'Avatar', power: 6 });
    attacker.attachedInstances.push(weapon);
    const construct = makeCard('p2-construct', { type: 'Construct', power: 2 });
    const oppAvatar = makeCard('p2-avatar', { type: 'Avatar', power: 5 });

    const state = makeDuelState(
      makePlayer('p1', 0, { avatarZone: [attacker] }),
      makePlayer('p2', 1, { avatarZone: [oppAvatar], constructZone: [construct] })
    );
    const declared = declareAttack(state, attacker.instanceId)!;
    const confirmed = confirmAttackTarget(declared, {
      type: 'CONSTRUCT',
      playerId: 'p2',
      instanceId: construct.instanceId,
    });
    expect(confirmed.ok).toBe(true);
    if (!confirmed.ok) return;
    const battle = resolveDeclaredBattle(confirmed.state);
    expect(battle.ok).toBe(true);
    expect(battle.state.players.p2.hell.map(c => c.instanceId)).toContain(construct.instanceId);
    // Attacking a Construct is not Avatar combat -> weapon wake does NOT trigger.
    expect(battle.state.players.p1.avatarZone[0].isRested).toBe(true);
  });

  it('validates Construct targets cleanly across surviving opponents in 4-player AD_MUA and rejects eliminated seats', () => {
    const p1Attacker = makeCard('p1-attacker', { type: 'Avatar', power: 6 });
    const p2Construct = makeCard('p2-construct', { type: 'Construct', power: 3 });
    const p3Construct = makeCard('p3-construct', { type: 'Construct', power: 4 });
    const p4Construct = makeCard('p4-construct', { type: 'Construct', power: 2 });

    let adMuaState: GameState = {
      id: 'ad-mua-construct-combat',
      mode: 'AD_MUA',
      playerOrder: ['p1', 'p2', 'p3', 'p4'],
      currentTurnPlayerIndex: 0,
      currentPhase: 'BATTLE',
      turnNumber: 5, // Round 1 lock lifted (Round 2)
      roundNumber: 2,
      roundStartPlayerId: 'p1',
      players: {
        p1: makePlayer('p1', 0, { avatarZone: [p1Attacker] }),
        p2: makePlayer('p2', 1, { constructZone: [p2Construct] }),
        p3: makePlayer('p3', 2, { constructZone: [p3Construct] }),
        p4: makePlayer('p4', 3, { constructZone: [p4Construct] }),
      },
      landMagicZone: null,
      eventLog: [],
      stateRevision: 0,
    };

    // Eliminate p2; p3 and p4 survive.
    adMuaState = eliminatePlayer(adMuaState, 'p2', 'ถูกกำจัด').state;

    expect(validateAttackTarget(adMuaState, p1Attacker.instanceId, {
      type: 'CONSTRUCT',
      playerId: 'p2',
      instanceId: p2Construct.instanceId,
    })).toBeTruthy();
    expect(validateAttackTarget(adMuaState, p1Attacker.instanceId, {
      type: 'CONSTRUCT',
      playerId: 'p3',
      instanceId: p3Construct.instanceId,
    })).toBeNull();
    expect(validateAttackTarget(adMuaState, p1Attacker.instanceId, {
      type: 'CONSTRUCT',
      playerId: 'p4',
      instanceId: p4Construct.instanceId,
    })).toBeNull();

    const declared = declareAttack(adMuaState, p1Attacker.instanceId)!;
    const confirmed = confirmAttackTarget(declared, {
      type: 'CONSTRUCT',
      playerId: 'p3',
      instanceId: p3Construct.instanceId,
    });
    expect(confirmed.ok).toBe(true);
    if (!confirmed.ok) return;
    const battle = resolveDeclaredBattle(confirmed.state);
    expect(battle.ok).toBe(true);
    expect(battle.state.players.p3.constructZone).toHaveLength(0);
    expect(battle.state.players.p3.hell.map(c => c.instanceId)).toContain(p3Construct.instanceId);
  });

  it('AI evaluates and attacks high-threat Constructs only with strictly higher POWER, and skips unwinnable Constructs', async () => {
    const aiAttacker = makeCard('p2-attacker', { type: 'Avatar', power: 6 });
    const highThreatConstruct = makeCard('p1-threat-construct', {
      type: 'Construct',
      cost: 5,
      power: 4,
      name: 'ค่ายบางระจัน',
      mainEffect: 'ต่อเนื่อง Avatar ฝ่ายเราได้รับ โล่มนุษย์ และ POWER +1',
    });
    const strongBlocker = makeCard('p1-strong-avatar', { type: 'Avatar', power: 8 });
    const state = makeDuelState(
      makePlayer('p1', 0, { avatarZone: [strongBlocker], constructZone: [highThreatConstruct] }),
      makePlayer('p2', 1, { avatarZone: [aiAttacker] }),
      { currentTurnPlayerIndex: 1 }
    );

    // Context includes Construct netPower for Gemini evaluation.
    const ctx = buildAiContext(state, 'p2');
    expect(ctx.opponent.constructZone[0].netPower).toBe(4);

    // Heuristic picks the high-threat Construct (6 > 4) rather than suiciding into the 8-POWER Avatar.
    const target = chooseCombatTarget(state, 'p2', aiAttacker);
    expect(target).toEqual({
      targetPlayerId: 'p1',
      targetType: 'CONSTRUCT',
      targetInstanceId: highThreatConstruct.instanceId,
    });

    const outcome = runAiTurnStep(state, 'p2');
    expect(outcome.kind).toBe('APPLIED');
    expect(outcome.state.players.p1.constructZone).toHaveLength(0);
    expect(outcome.state.players.p1.hell.map(c => c.instanceId)).toContain(highThreatConstruct.instanceId);
    expect(outcome.state.players.p2.avatarZone.map(c => c.instanceId)).toContain(aiAttacker.instanceId);

    // Equal or lower POWER Construct is NOT attacked by AI heuristic ("ต่อยปูนขำๆ" yields no benefit).
    const equalConstruct = makeCard('p1-equal-construct', { type: 'Construct', cost: 4, power: 6 });
    const equalState = makeDuelState(
      makePlayer('p1', 0, { avatarZone: [strongBlocker], constructZone: [equalConstruct] }),
      makePlayer('p2', 1, { avatarZone: [aiAttacker] }),
      { currentTurnPlayerIndex: 1 }
    );
    expect(chooseCombatTarget(equalState, 'p2', aiAttacker)).toBeNull();

    // LLM Brain targetIds hint targeting a beatable Construct executes through the authoritative pipeline.
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      fallback: false,
      decision: {
        reasoning: 'ทำลาย Construct อันตรายด้วย Avatar ที่มี POWER สูงกว่า',
        actionId: `DECLARE_ATTACK:${aiAttacker.instanceId}`,
        targetIds: [highThreatConstruct.instanceId],
      },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })));

    const brainOutcome = await runAiTurnStepWithBrain(state, 'p2');
    expect(brainOutcome.kind).toBe('APPLIED');
    expect(brainOutcome.state.players.p1.hell.map(c => c.instanceId)).toContain(highThreatConstruct.instanceId);
  });

  it('highlights legal opponent Constructs in Playmat UI during Step 3 target selection in DUEL and AD_MUA', () => {
    const p1Attacker = makeCard('p1-attacker', { type: 'Avatar', power: 6, isRested: true });
    const p2Construct = makeCard('p2-construct', { type: 'Construct', power: 4, name: 'ป้อมยามฝั่งเหนือ' });
    const p3Construct = makeCard('p3-construct', { type: 'Construct', power: 3, name: 'เสาธงฝั่งขวา' });

    const pendingDuel: GameState = makeDuelState(
      makePlayer('p1', 0, { avatarZone: [p1Attacker] }),
      makePlayer('p2', 1, {
        avatarZone: [makeCard('p2-avatar', { type: 'Avatar', power: 5 })],
        constructZone: [p2Construct],
      }),
      {
        battleContext: {
          attackerInstanceId: p1Attacker.instanceId,
          targetType: 'PENDING',
          step: 1,
          snapshotPower: 6,
          unityHelpers: [],
          isDirectEggKick: false,
        },
      }
    );

    const duelHtml = renderToStaticMarkup(
      React.createElement(Playmat, { initialState: pendingDuel, currentUserId: 'p1', onExitToMenu: () => {} })
    );
    expect(duelHtml).toContain(`โจมตี Construct ${p2Construct.card.name} (POWER 4)`);
    expect(duelHtml).toContain('PWR 4');

    const pendingAdMua: GameState = {
      id: 'ad-mua-ui',
      mode: 'AD_MUA',
      playerOrder: ['p1', 'p2', 'p3'],
      currentTurnPlayerIndex: 0,
      currentPhase: 'BATTLE',
      turnNumber: 3,
      roundNumber: 1,
      players: {
        p1: makePlayer('p1', 0, { avatarZone: [p1Attacker] }),
        p2: makePlayer('p2', 1, { constructZone: [p2Construct] }),
        p3: makePlayer('p3', 2, { constructZone: [p3Construct] }),
      },
      battleContext: {
        attackerInstanceId: p1Attacker.instanceId,
        targetType: 'PENDING',
        step: 1,
        snapshotPower: 6,
        unityHelpers: [],
        isDirectEggKick: false,
      },
      landMagicZone: null,
      eventLog: [],
    };

    const adMuaHtml = renderToStaticMarkup(
      React.createElement(Playmat, { initialState: pendingAdMua, currentUserId: 'p1', onExitToMenu: () => {} })
    );
    expect(adMuaHtml).toContain(`โจมตี Construct ${p2Construct.card.name} (POWER 4)`);
    expect(adMuaHtml).toContain(`โจมตี Construct ${p3Construct.card.name} (POWER 3)`);
  });
});
