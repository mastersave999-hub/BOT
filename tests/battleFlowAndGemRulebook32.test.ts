import { describe, expect, it } from 'vitest';
import {
  abortCombatIfParticipantsMissing,
  attackLifeZone,
  resolveAvatarCombat
} from '../src/engine/combatEngine';
import {
  computeBattleNetPowerStep4,
  confirmAttackTargetStep3,
  declareAttackStep1,
  enterCombatStep5,
  executeAttackStep2,
  resolveConstructAttack,
  resolveDeclaredBattle
} from '../src/engine/combatKeywords';
import {
  getEligibleReactionCards,
  getReactionEligibility,
  passReactionPriority,
  queueReactionCard
} from '../src/engine/reactionEngine';
import {
  approveManualOverride,
  beginManualOverride
} from '../src/engine/hybridMode';
import {
  canPayCost,
  getGemPaymentCardUnavailableReason,
  validateGemPayment
} from '../src/engine/gemPayment';
import { payGemAndPlayFromHand } from '../src/engine/gameRules';
import type { Card, CardInstance, GameState, PlayerState } from '../src/engine/types';

function makeCard(
  instanceId: string,
  ownerId: string,
  overrides: Partial<Card> = {},
  instanceOverrides: Partial<CardInstance> = {}
): CardInstance {
  return {
    instanceId,
    ownerId,
    originalOwnerId: ownerId,
    controllerId: ownerId,
    isRested: false,
    isFaceUp: true,
    attachedInstances: [],
    layerModifiers: [],
    card: {
      printId: instanceId,
      name: instanceId,
      type: 'Avatar',
      subtype: null,
      soi: 1,
      cost: 0,
      gem: 0,
      gemColor: null,
      power: 0,
      color: 'แดง',
      rarity: 'C',
      mainEffect: '',
      isOnlyOne: false,
      isBias: false,
      isCollab: false,
      imageUrl: 'https://cdn.bottcg.com/cards/test.png',
      ...overrides
    },
    ...instanceOverrides
  };
}

function makePlayer(id: string, seat: number, partial: Partial<PlayerState> = {}): PlayerState {
  return {
    id,
    name: id,
    seat,
    deck: [],
    hand: [],
    lifeDeck: [makeCard(`${id}-life-1`, id, { type: 'Life', color: 'ไร้สี' }, { isFaceUp: false })],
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

function makeBattleState(p1: PlayerState, p2: PlayerState, phase: GameState['currentPhase'] = 'BATTLE'): GameState {
  return {
    id: 'rulebook32-test',
    mode: 'DUEL',
    playerOrder: ['p1', 'p2'],
    currentTurnPlayerIndex: 0,
    currentPhase: phase,
    turnNumber: 2,
    roundNumber: 1,
    players: { p1, p2 },
    landMagicZone: null,
    stateRevision: 0,
    eventLog: []
  };
}

describe('Rulebook v3.2: 1) Exact Battle Phase Flow & Chained Reaction Windows (pp. 18–19, 22–25)', () => {
  it('executes exact Attack Steps 1 -> 2 (Snapshot + เมื่อโจมตี) -> 3 (โล่มนุษย์ -> Target Confirm -> เมื่อถูกโจมตี) -> 4 (Net POWER) -> 5 (Combat Step)', () => {
    const attacker = makeCard('p1-atk', 'p1', {
      name: 'นักรบสายฟ้า',
      power: 4,
      mainEffect: 'เมื่อโจมตี : Avatar ใบนี้ POWER +2 จนจบเทิร์น'
    });
    const helper = makeCard('p1-helper', 'p1', {
      name: 'เพื่อนสามัคคี',
      power: 2,
      mainEffect: 'สามัคคี'
    });
    const originalTarget = makeCard('p2-target', 'p2', {
      name: 'เป้าหมายเดิม',
      power: 3
    });
    const shieldDefender = makeCard('p2-shield', 'p2', {
      name: 'ผู้พิทักษ์โล่',
      power: 4,
      mainEffect: 'โล่มนุษย์ เมื่อถูกโจมตี : Avatar ใบนี้ POWER +3 จนจบเทิร์น'
    });
    const p1PowerSurge = makeCard('p1-surge', 'p1', {
      printId: 'BT06-053',
      name: 'พลังแฝง',
      type: 'Magic',
      subtype: 'React',
      color: 'ไร้สี',
      mainEffect: 'เมื่อ Avatar ฝ่ายเราต่อสู้ : Avatar ใบนั้น POWER +2 จนจบเทิร์น'
    });

    const initial = makeBattleState(
      makePlayer('p1', 0, { avatarZone: [attacker, helper], hand: [p1PowerSurge] }),
      makePlayer('p2', 1, { avatarZone: [originalTarget, shieldDefender] })
    );

    // Step 1: Rest attacker + declare สามัคคี simultaneously + choose initial target.
    const s1 = declareAttackStep1(
      initial,
      attacker.instanceId,
      { type: 'AVATAR', playerId: 'p2', instanceId: originalTarget.instanceId },
      [{ instanceId: helper.instanceId, keyword: 'สามัคคี' }]
    );
    expect(s1.ok).toBe(true);
    if (!s1.ok) return;
    expect(s1.state.battleContext?.step).toBe(1);
    expect(s1.state.players.p1.avatarZone.find(c => c.instanceId === attacker.instanceId)?.isRested).toBe(true);
    expect(s1.state.players.p1.avatarZone.find(c => c.instanceId === helper.instanceId)?.isRested).toBe(true);
    expect(s1.state.battleContext?.unityHelpers).toEqual([helper.instanceId]);

    // Step 2: Attack begins -> Layer 3 Snapshot (base 4) -> เมื่อโจมตี (+2 on Layer 4, on top of Snapshot + สามัคคี +2).
    const s2 = executeAttackStep2(s1.state);
    expect(s2.ok).toBe(true);
    if (!s2.ok) return;
    expect(s2.aborted).toBe(false);
    expect(s2.state.battleContext?.step).toBe(2);
    expect(s2.state.battleContext?.snapshotPower).toBe(4);
    expect(s2.state.battleContext?.onAttackTriggered).toBe(true);

    // Step 3: Opponent activates โล่มนุษย์ -> Target Confirm -> เมื่อถูกโจมตี (+3 on confirmed shield target).
    const s3 = confirmAttackTargetStep3(s2.state, {
      humanShieldInstanceId: shieldDefender.instanceId
    });
    expect(s3.ok).toBe(true);
    if (!s3.ok) return;
    expect(s3.aborted).toBe(false);
    expect(s3.redirected).toBe(true);
    expect(s3.state.battleContext?.step).toBe(3);
    expect(s3.state.battleContext?.targetConfirmed).toBe(true);
    expect(s3.state.battleContext?.targetInstanceId).toBe(shieldDefender.instanceId);
    expect(s3.state.players.p2.avatarZone.find(c => c.instanceId === shieldDefender.instanceId)?.isRested).toBe(true);

    // Step 4: Compute Net POWER (Attacker: 4 snapshot + 2 สามัคคี + 2 เมื่อโจมตี = 8; Defender: 4 base + 3 เมื่อถูกโจมตี = 7).
    const s4 = computeBattleNetPowerStep4(s3.state);
    expect(s4.ok).toBe(true);
    if (!s4.ok) return;
    expect(s4.isCombat).toBe(true);
    expect(s4.state.battleContext?.step).toBe(4);
    expect(s4.attackerPower).toBe(8);
    expect(s4.defenderPower).toBe(7);

    // Step 5 (Combat Step — Avatar vs. Avatar ONLY): Open Reaction Window with Opponent priority FIRST, then Turn Player.
    const s5 = enterCombatStep5({ ...s4.state, holdPriorityPlayerIds: ['p2'] });
    expect(s5.ok).toBe(true);
    if (!s5.ok) return;
    expect(s5.isCombat).toBe(true);
    expect(s5.windowOpened).toBe(true);
    expect(s5.state.battleContext?.step).toBe(5);
    expect(s5.state.reactionWindow?.trigger.type).toBe('COMBAT_STARTED');
    expect(s5.state.reactionWindow?.priorityPlayerId).toBe('p2');
    expect(s5.state.reactionWindow?.priorityOrder).toEqual(['p2', 'p1']);
  });

  it('supports Chained Combat Reactions (pp. 18–19): Opponent passes combat timing -> Turn Player plays พลังแฝง -> Opponent chains ชายจากอนาคต while locked out of combat-timing React', () => {
    const attacker = makeCard('p1-atk', 'p1', { name: 'Attacker', power: 5 });
    const defender = makeCard('p2-def', 'p2', { name: 'Defender', power: 6 });

    const p1PowerSurge = makeCard('p1-surge', 'p1', {
      printId: 'BT06-053',
      name: 'พลังแฝง',
      type: 'Magic',
      subtype: 'React',
      color: 'ไร้สี',
      mainEffect: 'เมื่อ Avatar ฝ่ายเราต่อสู้ : Avatar ใบนั้น POWER +2 จนจบเทิร์น'
    });
    const p2PowerSurge = makeCard('p2-surge', 'p2', {
      printId: 'BT06-053',
      name: 'พลังแฝง',
      type: 'Magic',
      subtype: 'React',
      color: 'ไร้สี',
      mainEffect: 'เมื่อ Avatar ฝ่ายเราต่อสู้ : Avatar ใบนั้น POWER +2 จนจบเทิร์น'
    });
    const p2FutureMan = makeCard('p2-future', 'p2', {
      printId: 'SD05-020',
      name: 'ชายจากอนาคต',
      type: 'Magic',
      subtype: 'React',
      color: 'ไร้สี',
      mainEffect: 'เมื่อมีการใช้ Magic Card : ยกเลิกการใช้ Magic Card ใบนั้น'
    });

    const state = makeBattleState(
      makePlayer('p1', 0, { avatarZone: [attacker], hand: [p1PowerSurge] }),
      makePlayer('p2', 1, { avatarZone: [defender], hand: [p2PowerSurge, p2FutureMan] })
    );

    const s1 = declareAttackStep1(state, attacker.instanceId, { type: 'AVATAR', playerId: 'p2', instanceId: defender.instanceId });
    expect(s1.ok).toBe(true);
    if (!s1.ok) return;
    const s2 = executeAttackStep2(s1.state);
    expect(s2.ok).toBe(true);
    if (!s2.ok) return;
    const s3 = confirmAttackTargetStep3(s2.state, { humanShieldInstanceId: null });
    expect(s3.ok).toBe(true);
    if (!s3.ok) return;
    const s4 = computeBattleNetPowerStep4(s3.state);
    expect(s4.ok).toBe(true);
    if (!s4.ok) return;
    const s5 = enterCombatStep5(s4.state);
    expect(s5.ok).toBe(true);
    if (!s5.ok) return;

    // 1) Opponent has priority first on COMBAT_STARTED; พลังแฝง is eligible, ชายจากอนาคต is not yet eligible.
    expect(s5.state.reactionWindow?.priorityPlayerId).toBe('p2');
    expect(getReactionEligibility(s5.state, 'p2', p2PowerSurge.card).eligible).toBe(true);
    expect(getReactionEligibility(s5.state, 'p2', p2FutureMan.card).eligible).toBe(false);

    // 2) Opponent PASSES combat-timing React -> window stays OPEN, priority moves to Turn Player (p1).
    const oppPass = passReactionPriority(s5.state, 'p2');
    expect(oppPass.ok).toBe(true);
    if (!oppPass.ok) return;
    expect(oppPass.state.reactionWindow).toBeDefined();
    expect(oppPass.state.reactionWindow?.priorityPlayerId).toBe('p1');
    expect(oppPass.state.reactionWindow?.rootTimingPassedPlayerIds).toContain('p2');

    // 3) Turn Player (p1) plays พลังแฝง (+2 POWER to attacker: 5 -> 7) -> Opponent STILL gets priority on MAGIC_PLAYED!
    const p1Cast = queueReactionCard(oppPass.state, 'p1', p1PowerSurge.instanceId);
    expect(p1Cast.ok).toBe(true);
    if (!p1Cast.ok) return;
    expect(p1Cast.state.reactionWindow?.trigger.type).toBe('MAGIC_PLAYED');
    expect(p1Cast.state.reactionWindow?.priorityPlayerId).toBe('p2');

    // 4) Opponent is LOCKED OUT of retroactively playing their own combat-timing พลังแฝง,
    //    but CAN chain ชายจากอนาคต targeting p1's พลังแฝง!
    expect(getReactionEligibility(p1Cast.state, 'p2', p2PowerSurge.card).eligible).toBe(false);
    expect(getReactionEligibility(p1Cast.state, 'p2', p2FutureMan.card).eligible).toBe(true);
    expect(getEligibleReactionCards(p1Cast.state, 'p2').map(c => c.instanceId)).toEqual([p2FutureMan.instanceId]);
    expect(queueReactionCard(p1Cast.state, 'p2', p2PowerSurge.instanceId).ok).toBe(false);

    const p2Counter = queueReactionCard(p1Cast.state, 'p2', p2FutureMan.instanceId);
    expect(p2Counter.ok).toBe(true);
    if (!p2Counter.ok) return;
    expect(p2Counter.state.reactionWindow?.chain).toHaveLength(2);
    expect(p2Counter.state.reactionWindow?.priorityPlayerId).toBe('p1');

    // 5) Pass -> Smart Auto-Pass resolves ชายจากอนาคต canceling พลังแฝง -> attacker stays at 5 POWER and loses to 6 POWER defender!
    const pass1 = passReactionPriority(p2Counter.state, 'p1');
    expect(pass1.ok).toBe(true);
    if (!pass1.ok) return;
    const pass2 = pass1.state.reactionWindow ? passReactionPriority(pass1.state, 'p2') : pass1;
    expect(pass2.ok).toBe(true);
    if (!pass2.ok) return;
    expect(pass2.state.reactionWindow).toBeUndefined();
    expect(pass2.state.players.p1.hell.map(c => c.instanceId)).toContain(p1PowerSurge.instanceId);
    expect(pass2.state.players.p2.hell.map(c => c.instanceId)).toContain(p2FutureMan.instanceId);

    const battle = resolveDeclaredBattle(pass2.state);
    expect(battle.ok).toBe(true);
    expect(battle.state.players.p1.hell.map(c => c.instanceId)).toContain(attacker.instanceId);
    expect(battle.state.players.p2.avatarZone.map(c => c.instanceId)).toContain(defender.instanceId);
  });

  it('treats Construct and LIFE attacks as NOT combat (does not enter Combat Step or allow combat-only React Magic)', () => {
    const attacker = makeCard('p1-atk', 'p1', { name: 'Attacker', power: 5 });
    const construct = makeCard('p2-con', 'p2', { type: 'Construct', name: 'Wall', power: 5 });
    const p1PowerSurge = makeCard('p1-surge', 'p1', {
      printId: 'BT06-053',
      name: 'พลังแฝง',
      type: 'Magic',
      subtype: 'React',
      color: 'ไร้สี',
      mainEffect: 'เมื่อ Avatar ฝ่ายเราต่อสู้ : Avatar ใบนั้น POWER +2 จนจบเทิร์น'
    });

    const constructState = makeBattleState(
      makePlayer('p1', 0, { avatarZone: [attacker], hand: [p1PowerSurge] }),
      makePlayer('p2', 1, { constructZone: [construct] })
    );
    const s1 = declareAttackStep1(constructState, attacker.instanceId, { type: 'CONSTRUCT', playerId: 'p2', instanceId: construct.instanceId });
    expect(s1.ok).toBe(true);
    if (!s1.ok) return;
    const s5Construct = enterCombatStep5(s1.state);
    expect(s5Construct.ok).toBe(true);
    if (!s5Construct.ok) return;
    expect(s5Construct.isCombat).toBe(false);
    expect(s5Construct.windowOpened).toBe(false);
    expect(s5Construct.state.reactionWindow).toBeUndefined();

    const lifeState = makeBattleState(
      makePlayer('p1', 0, { avatarZone: [attacker], hand: [p1PowerSurge] }),
      makePlayer('p2', 1, { avatarZone: [] })
    );
    const l1 = declareAttackStep1(lifeState, attacker.instanceId, { type: 'LIFE', playerId: 'p2' });
    expect(l1.ok).toBe(true);
    if (!l1.ok) return;
    const l5 = enterCombatStep5(l1.state);
    expect(l5.ok).toBe(true);
    if (!l5.ok) return;
    expect(l5.isCombat).toBe(false);
    expect(l5.windowOpened).toBe(false);
    expect(l5.state.reactionWindow).toBeUndefined();
  });
});

describe('Rulebook v3.2: 2) Immediate Combat Abortion Guard & Battle Sanity Checks (pp. 22–23, 25)', () => {
  it('immediately aborts active attack/combat with zero soft-lock when Universal Manual Resolver sends attacking Avatar to Hell', () => {
    const attacker = makeCard('p1-atk', 'p1', { name: 'Attacker', power: 5 });
    const backup = makeCard('p1-backup', 'p1', { name: 'Backup', power: 4 });
    const defender = makeCard('p2-def', 'p2', { name: 'Defender', power: 3 });
    const p1Surge = makeCard('p1-surge', 'p1', {
      printId: 'BT06-053',
      name: 'พลังแฝง',
      type: 'Magic',
      subtype: 'React',
      color: 'ไร้สี',
      mainEffect: 'เมื่อ Avatar ฝ่ายเราต่อสู้ : Avatar ใบนั้น POWER +2 จนจบเทิร์น'
    });

    const initial = makeBattleState(
      makePlayer('p1', 0, { avatarZone: [attacker, backup], hand: [p1Surge] }),
      makePlayer('p2', 1, { avatarZone: [defender] })
    );

    const s1 = declareAttackStep1(initial, attacker.instanceId, { type: 'AVATAR', playerId: 'p2', instanceId: defender.instanceId });
    expect(s1.ok).toBe(true);
    if (!s1.ok) return;
    const s5 = enterCombatStep5(s1.state);
    expect(s5.ok).toBe(true);
    if (!s5.ok) return;
    expect(s5.state.battleContext).toBeDefined();
    expect(s5.state.reactionWindow).toBeDefined();

    // Manually move attacking Avatar to Hell via Universal Manual Resolver while Combat Reaction Window is open.
    const staged = beginManualOverride(
      s5.state,
      'p1',
      { kind: 'MOVE_CARD', instanceId: attacker.instanceId, destination: 'hell', destinationPlayerId: 'p1' },
      undefined,
      'manual-abort-attacker'
    );
    expect(staged.ok).toBe(true);
    const applied = approveManualOverride(staged.state, 'p2', 'approve-abort-attacker');
    expect(applied.ok).toBe(true);
    expect(applied.applied).toBe(true);

    // Combat & reaction window immediately aborted -> clean BATTLE idle state (no soft-lock).
    expect(applied.state.currentPhase).toBe('BATTLE');
    expect(applied.state.battleContext).toBeUndefined();
    expect(applied.state.reactionWindow).toBeUndefined();
    expect(applied.state.players.p1.hell.map(c => c.instanceId)).toContain(attacker.instanceId);

    // Another ready Avatar can immediately declare a fresh attack (proving zero soft-lock).
    const freshAttack = declareAttackStep1(applied.state, backup.instanceId, { type: 'AVATAR', playerId: 'p2', instanceId: defender.instanceId });
    expect(freshAttack.ok).toBe(true);
  });

  it('immediately aborts combat when Universal Manual Resolver sends target Avatar to Hell mid-combat', () => {
    const attacker = makeCard('p1-atk', 'p1', { name: 'Attacker', power: 5 });
    const defender = makeCard('p2-def', 'p2', { name: 'Defender', power: 3 });

    const initial = makeBattleState(
      makePlayer('p1', 0, { avatarZone: [attacker] }),
      makePlayer('p2', 1, { avatarZone: [defender] })
    );
    const s1 = declareAttackStep1(initial, attacker.instanceId, { type: 'AVATAR', playerId: 'p2', instanceId: defender.instanceId });
    expect(s1.ok).toBe(true);
    if (!s1.ok) return;

    const staged = beginManualOverride(
      s1.state,
      'p2',
      { kind: 'MOVE_CARD', instanceId: defender.instanceId, destination: 'hell', destinationPlayerId: 'p2' },
      undefined,
      'manual-abort-target'
    );
    expect(staged.ok).toBe(true);
    const applied = approveManualOverride(staged.state, 'p1', 'approve-abort-target');
    expect(applied.ok).toBe(true);
    expect(applied.state.currentPhase).toBe('BATTLE');
    expect(applied.state.battleContext).toBeUndefined();
    expect(applied.state.reactionWindow).toBeUndefined();

    // Direct call to shared guard is also idempotent on clean state.
    expect(abortCombatIfParticipantsMissing(applied.state)).toBe(applied.state);
  });

  it('Battle Sanity Checks: POWER 0 vs 0, POWER 0 vs LIFE (even when สาหัส), and Avatar vs Construct (> destroys, <= no destruction)', () => {
    // 1) POWER 0 vs POWER 0 Avatar combat -> neither is destroyed (p. 23).
    const zeroA = makeCard('p1-zero', 'p1', { name: 'ZeroA', power: 0, mainEffect: 'ลูกฮึด' });
    const zeroB = makeCard('p2-zero', 'p2', { name: 'ZeroB', power: 0 });
    const zeroCombat = resolveAvatarCombat(zeroA, zeroB);
    expect(zeroCombat.winner).toBe('NO_OP');
    expect(zeroCombat.attackerDestroyed).toBe(false);
    expect(zeroCombat.defenderDestroyed).toBe(false);

    // 2) POWER 0 attacking LIFE Card Zone -> allowed, 0 damage, no LIFE flip, does not win even if opponent is สาหัส (p. 25).
    const faceDownLife = makeCard('p2-life-fd', 'p2', { type: 'Life', color: 'ไร้สี' }, { isFaceUp: false });
    const normalDefender = makePlayer('p2', 1, { avatarZone: [], lifeDeck: [faceDownLife], isCritical: false });
    const lifeResNormal = attackLifeZone(zeroA, normalDefender);
    expect(lifeResNormal.damageDealt).toBe(false);
    expect(lifeResNormal.isGameOver).toBe(false);
    expect(normalDefender.lifeDeck[0].isFaceUp).toBe(false);

    const criticalDefender = makePlayer('p2', 1, {
      avatarZone: [],
      lifeDeck: [makeCard('p2-life-fu', 'p2', { type: 'Life', color: 'ไร้สี' }, { isFaceUp: true })],
      isCritical: true
    });
    const lifeResCritical = attackLifeZone(zeroA, criticalDefender);
    expect(lifeResCritical.damageDealt).toBe(false);
    expect(lifeResCritical.isGameOver).toBe(false);

    // Also verify end-to-end via declareAttackStep1 + resolveDeclaredBattle.
    const zeroLifeState = makeBattleState(
      makePlayer('p1', 0, { avatarZone: [zeroA] }),
      makePlayer('p2', 1, { avatarZone: [], lifeDeck: [makeCard('p2-l', 'p2', { type: 'Life', color: 'ไร้สี' }, { isFaceUp: true })], isCritical: true })
    );
    const z1 = declareAttackStep1(zeroLifeState, zeroA.instanceId, { type: 'LIFE', playerId: 'p2' });
    expect(z1.ok).toBe(true);
    if (!z1.ok) return;
    const zBattle = resolveDeclaredBattle(z1.state);
    expect(zBattle.ok).toBe(true);
    expect(zBattle.events.some(e => e.includes('lost the game'))).toBe(false);

    // 3) Avatar attacking Construct -> destroyed ONLY if Attacker POWER > Construct POWER; equal or lower = neither destroyed (p. 23).
    const wall5 = makeCard('p2-wall', 'p2', { type: 'Construct', name: 'Wall', power: 5 });
    const atk4 = makeCard('p1-atk4', 'p1', { name: 'Atk4', power: 4 });
    const atk5 = makeCard('p1-atk5', 'p1', { name: 'Atk5', power: 5 });
    const atk6 = makeCard('p1-atk6', 'p1', { name: 'Atk6', power: 6 });

    const lowerRes = resolveConstructAttack(
      makeBattleState(makePlayer('p1', 0, { avatarZone: [atk4] }), makePlayer('p2', 1, { constructZone: [wall5] })),
      atk4.instanceId,
      wall5.instanceId
    );
    expect(lowerRes.ok).toBe(true);
    expect(lowerRes.constructDestroyed).toBe(false);
    expect(lowerRes.state.players.p2.constructZone).toHaveLength(1);
    expect(lowerRes.state.players.p1.avatarZone).toHaveLength(1);

    const equalRes = resolveConstructAttack(
      makeBattleState(makePlayer('p1', 0, { avatarZone: [atk5] }), makePlayer('p2', 1, { constructZone: [wall5] })),
      atk5.instanceId,
      wall5.instanceId
    );
    expect(equalRes.ok).toBe(true);
    expect(equalRes.constructDestroyed).toBe(false);
    expect(equalRes.state.players.p2.constructZone).toHaveLength(1);
    expect(equalRes.state.players.p1.avatarZone).toHaveLength(1);

    const greaterRes = resolveConstructAttack(
      makeBattleState(makePlayer('p1', 0, { avatarZone: [atk6] }), makePlayer('p2', 1, { constructZone: [wall5] })),
      atk6.instanceId,
      wall5.instanceId
    );
    expect(greaterRes.ok).toBe(true);
    expect(greaterRes.constructDestroyed).toBe(true);
    expect(greaterRes.state.players.p2.constructZone).toHaveLength(0);
    expect(greaterRes.state.players.p2.hell.map(c => c.instanceId)).toContain(wall5.instanceId);
  });
});

describe('Rulebook v3.2: 3) Full GEM Payment Engine (Avatar / Magic / Construct + Colorless GEM, pp. 3–4, 7, 17)', () => {
  it('pays Cost 3 for a Red Avatar and Red Construct using Avatar + Colorless Magic, Red Magic, or Colorless Magic GEMs', () => {
    const redAvatar = makeCard('target-red-avatar', 'p1', { type: 'Avatar', color: 'แดง', cost: 3, gem: 0 });
    const redConstruct = makeCard('target-red-construct', 'p1', { type: 'Construct', color: 'แดง', cost: 3, gem: 0 });

    const redAvatarGem2 = makeCard('red-avatar-gem2', 'p1', { type: 'Avatar', color: 'แดง', gem: 2, gemColor: 'แดง' });
    const colorlessMagicGem1 = makeCard('white-magic-gem1', 'p1', { type: 'Magic', subtype: 'Normal', color: 'ไร้สี', gem: 1, gemColor: 'สีขาว' });
    const redMagicGem3 = makeCard('red-magic-gem3', 'p1', { type: 'Magic', subtype: 'Normal', color: 'แดง', gem: 3, gemColor: 'แดง' });
    const colorlessMagicGem3 = makeCard('colorless-magic-gem3', 'p1', { type: 'Magic', subtype: 'React', color: 'ไร้สี', gem: 3, gemColor: 'ไร้สี' });
    const redConstructGem3 = makeCard('red-construct-gem3', 'p1', { type: 'Construct', color: 'แดง', gem: 3, gemColor: 'แดง' });

    const hand = [redAvatar, redConstruct, redAvatarGem2, colorlessMagicGem1, redMagicGem3, colorlessMagicGem3, redConstructGem3];

    for (const target of [redAvatar, redConstruct]) {
      // (a) Avatar GEM 2 + Colorless Magic GEM 1 (สีขาว)
      const payA = validateGemPayment(hand, target, [redAvatarGem2.instanceId, colorlessMagicGem1.instanceId], 3);
      expect(payA.valid).toBe(true);
      expect(payA.total).toBe(3);
      expect(payA.exactGemPaid).toBe(true);

      // (b) Red Magic GEM 3
      const payB = validateGemPayment(hand, target, [redMagicGem3.instanceId], 3);
      expect(payB.valid).toBe(true);
      expect(payB.total).toBe(3);
      expect(payB.exactGemPaid).toBe(true);

      // (c) Colorless Magic GEM 3 (ไร้สี)
      const payC = validateGemPayment(hand, target, [colorlessMagicGem3.instanceId], 3);
      expect(payC.valid).toBe(true);
      expect(payC.total).toBe(3);
      expect(payC.exactGemPaid).toBe(true);

      // Also Construct GEM 3 is allowed
      const payD = validateGemPayment(hand, target, [redConstructGem3.instanceId], 3);
      expect(payD.valid).toBe(true);

      expect(canPayCost(hand, target, 3)).toBe(true);
    }

    // End-to-end summon through payGemAndPlayFromHand using (a) Avatar GEM 2 + Colorless Magic GEM 1
    const mainState = makeBattleState(
      makePlayer('p1', 0, { hand: [redAvatar, redAvatarGem2, colorlessMagicGem1] }),
      makePlayer('p2', 1)
    , 'MAIN');
    const summoned = payGemAndPlayFromHand(
      mainState,
      'p1',
      redAvatar.instanceId,
      [redAvatarGem2.instanceId, colorlessMagicGem1.instanceId]
    );
    expect(summoned.ok).toBe(true);
    expect(summoned.exactGemPaid).toBe(true);
    expect(summoned.state.players.p1.avatarZone.map(c => c.instanceId)).toContain(redAvatar.instanceId);
    expect(summoned.state.players.p1.hell.map(c => c.instanceId)).toEqual(
      expect.arrayContaining([redAvatarGem2.instanceId, colorlessMagicGem1.instanceId])
    );
  });

  it('rejects GEM 0 cards, mismatched colored GEMs, and unnecessary overpayment (minimal-payment rule)', () => {
    const redAvatar = makeCard('target-red-avatar', 'p1', { type: 'Avatar', color: 'แดง', cost: 4, gem: 0 });
    const zeroMagic = makeCard('zero-magic', 'p1', { type: 'Magic', subtype: 'Normal', color: 'ไร้สี', gem: 0, gemColor: 'ไร้สี' });
    const zeroAvatar = makeCard('zero-avatar', 'p1', { type: 'Avatar', color: 'แดง', gem: 0, gemColor: 'แดง' });
    const blueMagicGem3 = makeCard('blue-magic-gem3', 'p1', { type: 'Magic', subtype: 'Normal', color: 'ฟ้า', gem: 3, gemColor: 'ฟ้า' });
    const redGem1 = makeCard('red-gem1', 'p1', { type: 'Magic', subtype: 'Normal', color: 'แดง', gem: 1, gemColor: 'แดง' });
    const redGem2 = makeCard('red-gem2', 'p1', { type: 'Avatar', color: 'แดง', gem: 2, gemColor: 'แดง' });
    const redGem3 = makeCard('red-gem3', 'p1', { type: 'Magic', subtype: 'Normal', color: 'แดง', gem: 3, gemColor: 'แดง' });
    const redGem4 = makeCard('red-gem4', 'p1', { type: 'Avatar', color: 'แดง', gem: 4, gemColor: 'แดง' });

    const hand = [redAvatar, zeroMagic, zeroAvatar, blueMagicGem3, redGem1, redGem2, redGem3, redGem4];

    // GEM === 0 can NEVER be discarded to pay Cost
    expect(getGemPaymentCardUnavailableReason(zeroMagic, redAvatar)).not.toBeNull();
    expect(getGemPaymentCardUnavailableReason(zeroAvatar, redAvatar)).not.toBeNull();
    expect(validateGemPayment(hand, redAvatar, [redGem4.instanceId, zeroMagic.instanceId], 4).valid).toBe(false);
    expect(validateGemPayment(hand, redAvatar, [redGem4.instanceId, zeroAvatar.instanceId], 4).valid).toBe(false);

    // Colored GEM of wrong color rejected
    expect(getGemPaymentCardUnavailableReason(blueMagicGem3, redAvatar)).not.toBeNull();
    expect(validateGemPayment(hand, redAvatar, [blueMagicGem3.instanceId], 3).valid).toBe(false);

    // Minimal-payment rule: Cost 4 allows GEM 3 + GEM 2 (total 5, both needed), but REJECTS GEM 4 + GEM 1 (GEM 1 is unnecessary)
    const minimalOverpay = validateGemPayment(hand, redAvatar, [redGem3.instanceId, redGem2.instanceId], 4);
    expect(minimalOverpay.valid).toBe(true);
    expect(minimalOverpay.total).toBe(5);
    expect(minimalOverpay.exactGemPaid).toBe(false);

    const unnecessaryOverpay4 = validateGemPayment(hand, redAvatar, [redGem4.instanceId, redGem1.instanceId], 4);
    expect(unnecessaryOverpay4.valid).toBe(false);

    const unnecessaryOverpay3 = validateGemPayment(hand, redAvatar, [redGem3.instanceId, redGem1.instanceId], 3);
    expect(unnecessaryOverpay3.valid).toBe(false);

    // Also rejected end-to-end by payGemAndPlayFromHand
    const mainState = makeBattleState(
      makePlayer('p1', 0, { hand: [redAvatar, redGem4, redGem1] }),
      makePlayer('p2', 1),
      'MAIN'
    );
    const rejectedSummon = payGemAndPlayFromHand(
      mainState,
      'p1',
      redAvatar.instanceId,
      [redGem4.instanceId, redGem1.instanceId],
      4
    );
    expect(rejectedSummon.ok).toBe(false);
  });
});
