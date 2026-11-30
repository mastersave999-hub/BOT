import type { CardInstance, GameState } from './types';
import { avatarHasKeyword } from './abilityEngine';
import { getEffectiveName, calculateNetPower, calculateSnapshotPower } from './layers';
import { getOriginalOwnerId, moveCardBetweenZones } from './gameRules';
import { appendGameEvents } from './gameEvents';
import { resolveAvatarCombat, attackLifeZone } from './combatEngine';
import { expireModifiersAt, transferLayerFourModifiers } from './abilityEngine';
import { recomputeContinuousEffects } from './continuousEffects';

export type AttackTarget = { type: 'AVATAR'; playerId: string; instanceId: string } | { type: 'CONSTRUCT'; playerId: string; instanceId: string } | { type: 'LIFE'; playerId: string };

/** "น้ำซุปชาบู" (CC01-048): after attacking, the wearer stays rested until the end of our next End Phase. */
function applyAttackReadySuppress(avatar: CardInstance, turnNumber: number): Partial<CardInstance> {
  const suppressed = avatar.attachedInstances.some(attached =>
    attached.card.type === 'Magic' && attached.card.subtype === 'Modification' &&
    /จะไม่เปลี่ยนเป็นสภาพตื่นทุกกรณี/.test(attached.card.mainEffect ?? ''));
  return suppressed ? { readySuppressTurn: turnNumber } : {};
}

function findAvatar(state: GameState, id: string): { playerId: string; avatar: CardInstance } | undefined {
  for (const playerId of state.playerOrder) {
    const avatar = state.players[playerId]?.avatarZone.find(card => card.instanceId === id);
    if (avatar) return { playerId, avatar };
  }
}

export function canDeclareAttack(state: GameState, attackerId: string, target: AttackTarget): boolean {
  const found = findAvatar(state, attackerId);
  if (!found || state.currentPhase !== 'BATTLE' || found.avatar.isRested || found.playerId !== state.playerOrder[state.currentTurnPlayerIndex] || !state.players[target.playerId]) return false;
  const attackerPlayer = state.players[found.playerId];
  if (attackerPlayer?.blockedCardNamesThisTurn?.includes(getEffectiveName(found.avatar))) return false;
  if (target.playerId === found.playerId) return false;
  if (target.type === 'AVATAR') return !!state.players[target.playerId]?.avatarZone.some(card => card.instanceId === target.instanceId);
  if (target.type === 'CONSTRUCT') return !!state.players[target.playerId]?.constructZone.some(card => card.instanceId === target.instanceId);
  const defenders = state.players[target.playerId]?.avatarZone ?? [];
  return defenders.length === 0 || avatarHasKeyword(found.avatar, 'เตะไข่', state.turnNumber);
}

/**
 * Pure target-legality check for an already-declared (PENDING) attack. Returns a
 * Thai player-facing reason when the target is illegal, or null when the engine
 * accepts it. The UI renders/uses only this verdict — never its own flags.
 * Deliberately does NOT restrict โล่มนุษย์ targeting: the Human Shield is a
 * resolution-time redirect (applyHumanShieldRedirect inside resolveDeclaredBattle),
 * so any enemy Avatar is a legal target and the shield then takes the hit.
 */
export function validateAttackTarget(state: GameState, attackerId: string, target: AttackTarget): string | null {
  const found = findAvatar(state, attackerId);
  if (!found) return 'Avatar ผู้โจมตีไม่อยู่บนสนาม';
  if (found.playerId !== state.playerOrder[state.currentTurnPlayerIndex]) return 'ไม่ใช่เทิร์นของคุณ';
  if (state.players[found.playerId]?.blockedCardNamesThisTurn?.includes(getEffectiveName(found.avatar))) {
    return `"${getEffectiveName(found.avatar)}" ไม่สามารถโจมตีในเทิร์นนี้ได้ (ผลของ โรงบาล)`;
  }
  if (!state.players[target.playerId]) return 'เป้าหมายไม่อยู่ในเกม';
  if (target.playerId === found.playerId) return 'ห้ามโจมตี Avatar ฝ่ายเรา';
  if (target.type === 'AVATAR') {
    return state.players[target.playerId]?.avatarZone.some(card => card.instanceId === target.instanceId)
      ? null
      : 'เป้าหมายไม่อยู่บนสนาม การโจมตีสิ้นสุดลง';
  }
  if (target.type === 'CONSTRUCT') {
    return state.players[target.playerId]?.constructZone.some(card => card.instanceId === target.instanceId)
      ? null
      : 'เป้าหมายไม่อยู่บนสนาม การโจมตีสิ้นสุดลง';
  }
  const defenders = state.players[target.playerId]?.avatarZone ?? [];
  return defenders.length === 0 || avatarHasKeyword(found.avatar, 'เตะไข่', state.turnNumber)
    ? null
    : 'ไม่สามารถโจมตี LIFE ได้โดยตรงหากฝ่ายตรงข้ามยังมี Avatar (เว้นแต่มี "เตะไข่")';
}

/**
 * UX mirror of the resolution-time โล่มนุษย์ (Human Shield) redirect: returns the
 * warning to show when the chosen Avatar target would be redirected to a ready
 * shield, or null when no redirect would occur. Purely informational — the engine
 * itself enforces the redirect inside resolveDeclaredBattle.
 */
export function describeShieldRedirect(state: GameState, attackerId: string, target: AttackTarget): string | null {
  if (target.type !== 'AVATAR') return null;
  const found = findAvatar(state, attackerId);
  const defender = state.players[target.playerId]?.avatarZone.find(card => card.instanceId === target.instanceId);
  if (!found || !defender) return null;
  const readyShields = (state.players[target.playerId]?.avatarZone ?? [])
    .filter(avatar => !avatar.isRested && avatar.instanceId !== target.instanceId && avatarHasKeyword(avatar, 'โล่มนุษย์', state.turnNumber));
  const canBypassShield = avatarHasKeyword(found.avatar, 'แทงหลัง', state.turnNumber) || avatarHasKeyword(found.avatar, 'เตะไข่', state.turnNumber);
  if (readyShields.length > 0 && !avatarHasKeyword(defender, 'โล่มนุษย์', state.turnNumber) && !canBypassShield) {
    return `⚠️ ฝ่ายตรงข้ามมี "${readyShields[0].card.name}" (โล่มนุษย์) ต้องโจมตีตัวโล่มนุษย์ก่อน!`;
  }
  return null;
}

/**
 * Applies combat-start triggers (Rule Book 3.2 p.23 ช่วงต่อสู้และคำนวนพลัง ขั้นที่ 2)
 * such as "จอมหักกระดูก" (BT04-001): resets the opposing fighting Avatar's POWER
 * to its base printed POWER (+ basePowerAdd) until the end of the battle.
 */
export function applyCombatStartTriggers(state: GameState): GameState {
  const context = state.battleContext;
  if (!context || context.targetType !== 'AVATAR' || !context.targetPlayerId || !context.targetInstanceId) return state;
  const attackerFound = findAvatar(state, context.attackerInstanceId);
  const defender = state.players[context.targetPlayerId]?.avatarZone.find(card => card.instanceId === context.targetInstanceId);
  if (!attackerFound || !defender) return state;

  let next = state;
  const applyReset = (source: CardInstance, targetPlayerId: string, targetInstanceId: string) => {
    const markerId = `00-combat-reset:${source.instanceId}`;
    const player = next.players[targetPlayerId];
    const target = player?.avatarZone.find(card => card.instanceId === targetInstanceId);
    if (!player || !target || target.layerModifiers.some(mod => mod.sourceCardId === markerId)) return;
    const basePower = Math.max(0, target.card.power + (target.basePowerAdd ?? 0));
    const retainedModifiers = target.layerModifiers.filter(mod => !(mod.layer === 4 && mod.expiresAt === 'END_OF_BATTLE'));
    next = {
      ...next,
      players: {
        ...next.players,
        [targetPlayerId]: {
          ...player,
          avatarZone: player.avatarZone.map(avatar => avatar.instanceId !== targetInstanceId ? avatar : {
            ...avatar,
            layerModifiers: [
              ...retainedModifiers,
              { layer: 4 as const, powerMod: 0, powerSet: basePower, sourceCardId: markerId, expiresAt: 'END_OF_BATTLE' as const }
            ]
          })
        }
      },
      eventLog: [
        ...next.eventLog,
        {
          timestamp: Date.now(),
          type: 'COMBAT_POWER_RESET',
          description: `"${source.card.name}": ปรับ POWER ของ "${target.card.name}" เป็น POWER ตั้งต้น (${basePower}) จนจบการต่อสู้นั้น`,
          actorId: source.controllerId
        }
      ]
    };
  };

  if (attackerFound.avatar.card.printId === 'BT04-001' && attackerFound.avatar.abilitiesBlankedUntilTurn !== next.turnNumber) {
    applyReset(attackerFound.avatar, context.targetPlayerId, defender.instanceId);
  }
  if (defender.card.printId === 'BT04-001' && defender.abilitiesBlankedUntilTurn !== next.turnNumber) {
    applyReset(defender, attackerFound.playerId, attackerFound.avatar.instanceId);
  }
  return next === state ? state : { ...next, battleContext: { ...context, combatStepTriggersApplied: true } };
}

/**
 * Rule Book 3.2 p.22 ขั้นที่ 1–2: rest the attacker, snapshot its Layer 0–2 POWER,
 * and emit the typed declaration event. Without a target the declaration stays
 * 'PENDING' and the target is confirmed separately through `confirmAttackTarget`,
 * so the UI can keep card selection, attack declaration and target selection
 * strictly apart. Passing a target composes declaration + confirmation in one
 * atomic action (the legacy `declareCombatAttack` behavior).
 */
export function declareAttack(state: GameState, attackerId: string, target?: AttackTarget): GameState | null {
  if (state.battleContext) return null;
  const found = findAvatar(state, attackerId);
  if (!found || state.currentPhase !== 'BATTLE' || found.avatar.isRested || found.playerId !== state.playerOrder[state.currentTurnPlayerIndex]) return null;
  if (state.players[found.playerId]?.blockedCardNamesThisTurn?.includes(getEffectiveName(found.avatar))) return null;
  if (target && validateAttackTarget(state, attackerId, target)) return null;
  const player = state.players[found.playerId];
  const avatarZone = player.avatarZone.map(avatar => avatar.instanceId === attackerId
    // The suppression must block our NEXT wake (our next turn's Draw Phase),
    // so it is stamped with that turn number, not the attack turn.
    ? { ...avatar, isRested: true, ...applyAttackReadySuppress(avatar, state.turnNumber + state.playerOrder.length) } : avatar);
  const targetId = target
    ? target.type === 'LIFE' ? `${target.playerId}:LIFE` : target.instanceId
    : `${attackerId}:PENDING`;
  const next: GameState = {
    ...state,
    players: { ...state.players, [player.id]: { ...player, avatarZone } },
    battleContext: {
      attackerInstanceId: attackerId,
      ...(target
        ? {
            targetType: target.type,
            targetPlayerId: target.playerId,
            ...(target.type !== 'LIFE' ? { targetInstanceId: target.instanceId } : {}),
            isDirectEggKick: target.type === 'LIFE' && (state.players[target.playerId].avatarZone.length > 0)
          }
        : { targetType: 'PENDING' as const, isDirectEggKick: false }),
      step: 1,
      snapshotPower: calculateSnapshotPower(found.avatar),
      unityHelpers: []
    }
  };
  const withEvent = appendGameEvents(next, [{ type: 'ATTACK_DECLARED', attackerId, targetId, playerId: found.playerId, eventId: `${state.id}:${state.gameEvents?.length ?? 0}:ATTACK_DECLARED:${attackerId}:${targetId}` }]);
  return target?.type === 'AVATAR' ? applyCombatStartTriggers(withEvent) : withEvent;
}

/** Fills the confirmed target into a PENDING declaration after `validateAttackTarget` passes. */
export function confirmAttackTarget(state: GameState, target: AttackTarget): { ok: true; state: GameState } | { ok: false; reason: string } {
  const context = state.battleContext;
  if (!context || context.targetType !== 'PENDING') return { ok: false, reason: 'ยังไม่มีการประกาศโจมตีที่รอเป้าหมาย' };
  const reason = validateAttackTarget(state, context.attackerInstanceId, target);
  if (reason) return { ok: false, reason };
  const next: GameState = {
    ...state,
    battleContext: {
      ...context,
      targetType: target.type,
      targetPlayerId: target.playerId,
      ...(target.type !== 'LIFE' ? { targetInstanceId: target.instanceId } : { targetInstanceId: undefined }),
      isDirectEggKick: target.type === 'LIFE' && (state.players[target.playerId].avatarZone.length > 0)
    }
  };
  return { ok: true, state: target.type === 'AVATAR' ? applyCombatStartTriggers(next) : next };
}

/**
 * @deprecated Use the two-step `declareAttack` + `confirmAttackTarget` pipeline.
 * Kept only for backward compatibility with legacy callers/tests; zero duplicate snapshot/rest logic.
 */
export function declareCombatAttack(state: GameState, attackerId: string, target: AttackTarget): GameState | null {
  return declareAttack(state, attackerId, target);
}

/**
 * Closes a declared-but-unconfirmed (PENDING) attack, e.g. when the AI finds no
 * legal target after its "เมื่อโจมตี" triggers resolved. The attacker stays
 * rested (the declaration already happened) and any END_OF_BATTLE modifiers
 * granted during the declaration window are cleaned up exactly the way
 * `resolveDeclaredBattle` closes a battle, so nothing dangles into the next turn.
 */
export function cancelPendingAttack(state: GameState): GameState {
  const context = state.battleContext;
  if (!context || context.targetType !== 'PENDING') return state;
  const cleaned = expireModifiersAt(transferLayerFourModifiers(recomputeContinuousEffects(state)), 'END_OF_BATTLE');
  const { battleContext: _battleContext, ...closed } = cleaned;
  return closed;
}

/** Human Shield redirects a declared attack only when the shield Avatar is ready. */
export function applyHumanShieldRedirect(state: GameState, target: AttackTarget): { state: GameState; target: AttackTarget; redirected: boolean } {
  const player = state.players[target.playerId];
  const shield = player?.avatarZone.find(avatar => !avatar.isRested && (target.type !== 'AVATAR' || avatar.instanceId !== target.instanceId) && avatarHasKeyword(avatar, 'โล่มนุษย์', state.turnNumber));
  if (!player || !shield) return { state, target, redirected: false };
  const avatarZone = player.avatarZone.map(avatar => avatar.instanceId === shield.instanceId ? { ...avatar, isRested: true } : avatar);
  return { state: { ...state, players: { ...state.players, [player.id]: { ...player, avatarZone } } }, target: { type: 'AVATAR', playerId: player.id, instanceId: shield.instanceId }, redirected: true };
}

/** Unity and Backstab pay by resting their helper and add its POWER (Backstab +1) through the attack. */
export function payCombatKeyword(state: GameState, attackerId: string, helperId: string, keyword: 'สามัคคี' | 'แทงหลัง'): GameState | null {
  const attacker = findAvatar(state, attackerId);
  const helper = findAvatar(state, helperId);
  if (!attacker || !helper || attacker.playerId !== helper.playerId || attackerId === helperId || helper.avatar.isRested) return null;
  if (!avatarHasKeyword(helper.avatar, keyword, state.turnNumber)) return null;
  const amount = calculateNetPower(helper.avatar) + (keyword === 'แทงหลัง' ? 1 : 0);
  const players = { ...state.players };
  players[helper.playerId] = { ...players[helper.playerId], avatarZone: players[helper.playerId].avatarZone.map(avatar => avatar.instanceId === helperId ? { ...avatar, isRested: true } : avatar) };
  players[attacker.playerId] = { ...players[attacker.playerId], avatarZone: players[attacker.playerId].avatarZone.map(avatar => avatar.instanceId === attackerId ? {
    ...avatar, layerModifiers: [...avatar.layerModifiers, { layer: 4, powerMod: amount, sourceCardId: `${keyword}:${helperId}`, expiresAt: 'END_OF_BATTLE' }]
  } : avatar) };
  const battleContext = state.battleContext?.attackerInstanceId === attackerId
    ? { ...state.battleContext, unityHelpers: [...state.battleContext.unityHelpers, helperId] }
    : state.battleContext;
  return { ...state, players, battleContext };
}

/** Rule Book p.20: a player may pair a compatible, not-yet-paired Duo Avatar once each turn. */
export function declareDuo(state: GameState, firstId: string, secondId: string): GameState | null {
  const first = findAvatar(state, firstId);
  const second = findAvatar(state, secondId);
  if (!first || !second || first.playerId !== second.playerId || firstId === secondId) return null;
  if (first.avatar.duoWithInstanceId || second.avatar.duoWithInstanceId) return null;
  if (!avatarHasKeyword(first.avatar, 'คู่หู', state.turnNumber) && !avatarHasKeyword(second.avatar, 'คู่หู', state.turnNumber)) return null;
  const playerId = first.playerId;
  const key = `${state.turnNumber}:${playerId}:DUO`;
  if (state.triggerUsage?.includes(key)) return null;
  // Pair eligibility is a typed caller decision because the Rule Book delegates the named partner to each card's text.
  const players = { ...state.players, [playerId]: { ...state.players[playerId], avatarZone: state.players[playerId].avatarZone.map(avatar => avatar.instanceId === firstId
    ? { ...avatar, duoWithInstanceId: secondId, controlChangeImmune: true }
    : avatar.instanceId === secondId ? { ...avatar, duoWithInstanceId: firstId, controlChangeImmune: true } : avatar) } };
  return { ...state, players, triggerUsage: [...(state.triggerUsage ?? []), key] };
}

/** Clears both members when a member leaves its controller's Avatar Zone. */
export function breakDuoPair(state: GameState, leavingId: string): GameState {
  const leaving = [...Object.values(state.players).flatMap(player => [...player.avatarZone, ...player.hand, ...player.hell, ...player.magicZone, ...player.constructZone]), state.landMagicZone].find(card => card?.instanceId === leavingId);
  const partnerId = leaving?.duoWithInstanceId;
  if (!partnerId) return state;
  const players = Object.fromEntries(Object.entries(state.players).map(([id, player]) => [id, {
    ...player,
    avatarZone: player.avatarZone.map(avatar => avatar.instanceId === partnerId ? { ...avatar, duoWithInstanceId: undefined, controlChangeImmune: false } : avatar)
  }]));
  return { ...state, players };
}

export interface ConstructAttackResult {
  ok: boolean;
  state: GameState;
  constructDestroyed: boolean;
  reason?: string;
}

/** Rule Book p.23: Construct attack is not combat and only strictly greater POWER destroys it. */
export function resolveConstructAttack(state: GameState, attackerId: string, constructId: string): ConstructAttackResult {
  const foundAttacker = findAvatar(state, attackerId);
  const target = state.playerOrder.flatMap(playerId => (state.players[playerId]?.constructZone ?? []).map(construct => ({ playerId, construct })))
    .find(({ construct }) => construct.instanceId === constructId);
  if (!foundAttacker || !target || foundAttacker.playerId === target.playerId || foundAttacker.avatar.isRested) {
    return { ok: false, state, constructDestroyed: false, reason: 'Illegal Construct attack' };
  }
  if (calculateNetPower(foundAttacker.avatar) <= calculateNetPower(target.construct)) {
    return { ok: true, state, constructDestroyed: false };
  }
  const moved = moveCardBetweenZones(state, { instanceId: constructId, actorId: foundAttacker.playerId, destination: 'hell', destinationPlayerId: target.construct.originalOwnerId ?? target.construct.ownerId, effectMove: true, cause: 'COMBAT' });
  return moved.ok
    ? { ok: true, state: moved.state, constructDestroyed: !moved.reason }
    : { ok: false, state, constructDestroyed: false, reason: moved.reason };
}

/** Backstab's delayed penalty: after the attack, destroy the attacker if its color differs. */
export function backstabPenalty(attacker: CardInstance, helper: CardInstance): boolean {
  return attacker.card.color !== helper.card.color;
}

export function declareCombatAttackWithHelpers(
  state: GameState,
  attackerId: string,
  target: AttackTarget,
  helpers: Array<{ instanceId: string; keyword: 'สามัคคี' | 'แทงหลัง' }>
): GameState | null {
  if (helpers.some((helper, index) => helpers.findIndex(candidate => candidate.instanceId === helper.instanceId) !== index)) return null;
  let next = declareAttack(state, attackerId, target);
  if (!next) return null;
  for (const helper of helpers) {
    const paid = payCombatKeyword(next, attackerId, helper.instanceId, helper.keyword);
    if (!paid) return null;
    next = paid;
  }
  return next;
}

export interface BattleLifecycleResult {
  ok: boolean;
  state: GameState;
  events: string[];
  reason?: string;
}

function findCardInState(state: GameState, instanceId: string): CardInstance | undefined {
  for (const player of Object.values(state.players)) {
    for (const zone of ['avatarZone', 'constructZone', 'magicZone', 'hell', 'hand', 'deck', 'lifeDeck'] as const) {
      const found = player[zone].find(card => card.instanceId === instanceId);
      if (found) return found;
    }
  }
  return state.landMagicZone?.instanceId === instanceId ? state.landMagicZone : undefined;
}

function battlePower(snapshotPower: number, attacker: CardInstance): number {
  const layerFour = attacker.layerModifiers
    .filter(modifier => modifier.layer === 4)
    .sort((left, right) => left.sourceCardId.localeCompare(right.sourceCardId))
    .reduce((power, modifier) => modifier.powerSet ?? power + modifier.powerMod, snapshotPower);
  return Math.max(0, layerFour);
}

/** Completes a previously declared Battle after its Reaction Window has resolved. */
export function resolveDeclaredBattle(state: GameState): BattleLifecycleResult {
  const context = state.battleContext;
  if (!context || state.reactionWindow) return { ok: false, state, events: [], reason: 'A declared battle without an open Reaction Window is required' };
  const attackerMatch = findAvatar(state, context.attackerInstanceId);
  const attacker = attackerMatch?.avatar;
  if (!attacker || attacker.card.type !== 'Avatar') {
    // The attacker left the field during its own declaration window (e.g. a React
    // Magic destroyed it): the declared battle ends immediately and its cleanup
    // still runs, so no battleContext or END_OF_BATTLE modifier dangles.
    const closed = expireModifiersAt(transferLayerFourModifiers(recomputeContinuousEffects(state)), 'END_OF_BATTLE');
    const { battleContext: _battleContext, ...closedState } = closed;
    return { ok: true, state: closedState, events: ['The attacking Avatar left the field; the declared attack ended.'] };
  }
  if (context.targetType === 'PENDING') return { ok: false, state, events: [], reason: 'The declared attack still needs a confirmed target' };
  const attackerPlayerId = attacker.controllerId;
  const target: AttackTarget = context.targetType === 'LIFE'
    ? { type: 'LIFE', playerId: context.targetPlayerId! }
    : { type: context.targetType, playerId: context.targetPlayerId!, instanceId: context.targetInstanceId ?? '' };
  const redirected = applyHumanShieldRedirect(state, target);
  const targetPlayerId = redirected.target.playerId;
  let next: GameState = {
    ...redirected.state,
    battleContext: {
      ...context,
      targetType: redirected.target.type,
      targetPlayerId,
      ...(redirected.target.type === 'LIFE' ? { targetInstanceId: undefined } : { targetInstanceId: redirected.target.instanceId })
    }
  };
  if (redirected.target.type === 'AVATAR') {
    next = applyCombatStartTriggers(next);
  }
  const redirectedTarget = redirected.target;
  const currentAttacker = findAvatar(next, context.attackerInstanceId)?.avatar ?? attacker;
  const resolvedTarget = redirectedTarget.type === 'AVATAR'
    ? next.players[targetPlayerId]?.avatarZone.find(card => card.instanceId === redirectedTarget.instanceId)
    : redirectedTarget.type === 'CONSTRUCT'
      ? next.players[targetPlayerId]?.constructZone.find(card => card.instanceId === redirectedTarget.instanceId)
      : undefined;
  if (redirectedTarget.type !== 'LIFE' && (!resolvedTarget || resolvedTarget.controllerId !== targetPlayerId)) {
    next = expireModifiersAt(transferLayerFourModifiers(next), 'END_OF_BATTLE');
    const { battleContext: _battleContext, ...closed } = next;
    return { ok: true, state: closed, events: ['The declared attack ended because its target left the field.'] };
  }

  const attackPower = battlePower(context.snapshotPower, currentAttacker);
  const eventIdBase = `${state.id}:${state.gameEvents?.length ?? 0}:battle:${context.attackerInstanceId}:${context.targetInstanceId ?? 'LIFE'}`;
  const logs: string[] = [];
  let destroyedAttacker = false;
  let destroyedDefender = false;

  if (redirected.target.type === 'CONSTRUCT' && resolvedTarget) {
    if (attackPower > calculateNetPower(resolvedTarget)) {
      const moved = moveCardBetweenZones(next, {
        instanceId: resolvedTarget.instanceId,
        actorId: attackerPlayerId,
        destination: 'hell',
        destinationPlayerId: getOriginalOwnerId(resolvedTarget),
        effectMove: true,
        cause: 'COMBAT'
      });
      if (!moved.ok) return { ok: false, state, events: [], reason: moved.reason };
      next = moved.state;
      logs.push(moved.state.players[getOriginalOwnerId(resolvedTarget)].hell.some(card => card.instanceId === resolvedTarget.instanceId)
        ? `${resolvedTarget.card.name} was destroyed by the Construct attack.`
        : `${resolvedTarget.card.name} was protected from destruction.`);
    } else {
      logs.push('Construct attack did not exceed the Construct POWER; no card was destroyed.');
    }
  } else if (redirected.target.type === 'AVATAR' && resolvedTarget) {
    const combat = resolveAvatarCombat(currentAttacker, resolvedTarget, attackPower);
    logs.push(...combat.events);
    const defeated = [
      ...(combat.attackerDestroyed ? [currentAttacker] : []),
      ...(combat.defenderDestroyed ? [resolvedTarget] : [])
    ];
    const orderedDefeats = defeated.sort((a, b) =>
      Number(a.controllerId !== attackerPlayerId) - Number(b.controllerId !== attackerPlayerId)
    );
    for (const avatar of orderedDefeats) {
      const moved = moveCardBetweenZones(next, {
        instanceId: avatar.instanceId,
        actorId: attackerPlayerId,
        destination: 'hell',
        destinationPlayerId: getOriginalOwnerId(avatar),
        effectMove: true,
        cause: 'COMBAT',
        // "สว นาโนแมชชีน": printed shields match on the attacking Avatar's POWER.
        preventionContext: { attackerPower: attackPower }
      });
      if (!moved.ok) return { ok: false, state, events: [], reason: moved.reason };
      next = moved.state;
      const wasDestroyed = moved.state.players[getOriginalOwnerId(avatar)]?.hell.some(card => card.instanceId === avatar.instanceId) ?? false;
      if (!wasDestroyed) continue;
      if (avatar.instanceId === currentAttacker.instanceId) destroyedAttacker = true;
      if (avatar.instanceId === resolvedTarget.instanceId) destroyedDefender = true;
    }

    // Rule Book 3.2 p.23 (3. ช่วงหลังจบการต่อสู้ ขั้นที่ 2): post-battle destruction triggers
    // activate only if the Avatar holding the ability survived Step 1.
    const survivingAttacker = !destroyedAttacker
      ? next.players[attackerPlayerId]?.avatarZone.find(card => card.instanceId === currentAttacker.instanceId)
      : undefined;
    const survivingDefender = !destroyedDefender
      ? next.players[targetPlayerId]?.avatarZone.find(card => card.instanceId === resolvedTarget.instanceId)
      : undefined;

    // 1) "กระบองแสง คทาวุธ" (BT05-065): if equipped attacker destroyed an opposing Avatar and opposing Avatar Zone is non-empty, wake attacker.
    if (survivingAttacker && destroyedDefender &&
      survivingAttacker.attachedInstances.some(att => att.card.printId === 'BT05-065') &&
      survivingAttacker.blankGrantedAbilitiesUntilTurn !== next.turnNumber &&
      survivingAttacker.readySuppressTurn !== next.turnNumber &&
      (next.players[targetPlayerId]?.avatarZone.length ?? 0) > 0) {
      const attPlayer = next.players[attackerPlayerId];
      if (attPlayer) {
        next = {
          ...next,
          players: {
            ...next.players,
            [attackerPlayerId]: {
              ...attPlayer,
              avatarZone: attPlayer.avatarZone.map(av =>
                av.instanceId === survivingAttacker.instanceId ? { ...av, isRested: false } : av
              )
            }
          }
        };
        logs.push(`กระบองแสง คทาวุธ: ${survivingAttacker.card.name} ทำลาย Avatar ฝ่ายตรงข้ามสำเร็จและกลับมาเป็นสภาพตื่น`);
      }
    }

    // 2) "ทะลุบ้านทะลุโกศ" (BT09-061): armed Avatar that destroyed an opposing Avatar reveals top opponent LIFE card (effect reveal, not attack damage).
    const armedIds = next.battleContext?.bt09061ArmedAvatars ?? [];
    const revealOpponentTopLife = (armedPlayerId: string, oppPlayerId: string, killerName: string) => {
      const opp = next.players[oppPlayerId];
      if (!opp) return;
      const topHiddenIndex = opp.lifeDeck.findIndex(c => !c.isFaceUp);
      if (topHiddenIndex < 0) return;
      const targetLife = opp.lifeDeck[topHiddenIndex];
      const nextLifeDeck = opp.lifeDeck.map((c, idx) => idx === topHiddenIndex ? { ...c, isFaceUp: true } : c);
      const isCritical = nextLifeDeck.every(c => c.isFaceUp);
      next = {
        ...next,
        players: { ...next.players, [oppPlayerId]: { ...opp, lifeDeck: nextLifeDeck, isCritical } }
      };
      next = appendGameEvents(next, [{
        type: 'LIFE_REVEALED',
        instanceId: targetLife.instanceId,
        playerId: oppPlayerId,
        actorId: armedPlayerId,
        eventId: `${eventIdBase}:bt09061-life-revealed:${targetLife.instanceId}`
      }]);
      logs.push(`ทะลุบ้านทะลุโกศ: ${killerName} ทำลาย Avatar ฝ่ายตรงข้ามสำเร็จ — หงาย LIFE Card ใบบนสุดของ ${opp.name} 1 ใบ`);
    };
    if (destroyedDefender && armedIds.includes(currentAttacker.instanceId)) {
      revealOpponentTopLife(attackerPlayerId, targetPlayerId, currentAttacker.card.name);
    }
    if (destroyedAttacker && armedIds.includes(resolvedTarget.instanceId)) {
      revealOpponentTopLife(targetPlayerId, attackerPlayerId, resolvedTarget.card.name);
    }

    // 3) "สวีนนีย์ มนุษย์ดาว R18" (BT06-014): surviving controller moves destroyed opposing Avatar from Hell to own Magic Zone as "ข้ารับใช้ของ มนุษย์ดาว R18" ({symbol เอเลี่ยน}).
    const captureAsServant = (capturer: CardInstance, capturerControllerId: string, defeatedAvatar: CardInstance) => {
      if (capturer.card.printId !== 'BT06-014' || capturer.abilitiesBlankedUntilTurn === next.turnNumber) return;
      if (defeatedAvatar.card.type !== 'Avatar') return;
      const ownerId = getOriginalOwnerId(defeatedAvatar);
      if (!next.players[ownerId]?.hell.some(c => c.instanceId === defeatedAvatar.instanceId)) return;
      const moved = moveCardBetweenZones(next, {
        instanceId: defeatedAvatar.instanceId,
        actorId: capturerControllerId,
        destination: 'magicZone',
        destinationPlayerId: capturerControllerId,
        effectMove: true
      });
      if (!moved.ok) return;
      const ctrlPlayer = moved.state.players[capturerControllerId];
      if (!ctrlPlayer) return;
      next = recomputeContinuousEffects({
        ...moved.state,
        players: {
          ...moved.state.players,
          [capturerControllerId]: {
            ...ctrlPlayer,
            magicZone: ctrlPlayer.magicZone.map(item => item.instanceId === defeatedAvatar.instanceId
              ? {
                  ...item,
                  controllerId: capturerControllerId,
                  isFaceUp: true,
                  isRested: false,
                  nameOverride: 'ข้ารับใช้ของ มนุษย์ดาว R18',
                  symbolOverride: 'เอเลี่ยน'
                }
              : item)
          }
        }
      });
      logs.push(`${capturer.card.name}: นำ "${defeatedAvatar.card.name}" จากนรกมาไว้ที่ Magic Zone เป็น "ข้ารับใช้ของ มนุษย์ดาว R18" (Symbol เอเลี่ยน)`);
    };
    if (survivingAttacker && destroyedDefender) {
      captureAsServant(survivingAttacker, attackerPlayerId, resolvedTarget);
    }
    if (survivingDefender && destroyedAttacker) {
      captureAsServant(survivingDefender, targetPlayerId, currentAttacker);
    }
  } else {
    const defender = structuredClone(next.players[targetPlayerId]);
    const lifeResult = attackLifeZone({ ...currentAttacker, card: { ...currentAttacker.card, power: attackPower }, layerModifiers: [] }, defender);
    if (lifeResult.revealedCardId) {
      defender.pendingLifeEffects = [...(defender.pendingLifeEffects ?? []), lifeResult.revealedCardId];
    }
    next = { ...next, players: { ...next.players, [targetPlayerId]: defender } };
    logs.push(lifeResult.event);
    if (lifeResult.damageDealt) next = appendGameEvents(next, [
      { type: 'DAMAGE_DEALT', amount: 1, sourceId: currentAttacker.instanceId, targetPlayerId, actorId: attackerPlayerId, eventId: `${eventIdBase}:damage-dealt` },
      { type: 'DAMAGE_TAKEN', amount: 1, sourceId: currentAttacker.instanceId, targetPlayerId, actorId: attackerPlayerId, eventId: `${eventIdBase}:damage-taken` }
    ]);
  }

  if (!destroyedAttacker) {
    for (const helperId of context.unityHelpers) {
      const helper = findCardInState(next, helperId);
      const survivingAttacker = findCardInState(next, currentAttacker.instanceId);
      if (!helper || !survivingAttacker || !avatarHasKeyword(helper, 'แทงหลัง', next.turnNumber) || !backstabPenalty(survivingAttacker, helper)) continue;
      const moved = moveCardBetweenZones(next, {
        instanceId: currentAttacker.instanceId, actorId: attackerPlayerId, destination: 'hell',
        destinationPlayerId: getOriginalOwnerId(survivingAttacker), effectMove: true, cause: 'EFFECT'
      });
      if (!moved.ok) return { ok: false, state, events: [], reason: moved.reason };
      next = moved.state;
      destroyedAttacker = next.players[getOriginalOwnerId(survivingAttacker)]?.hell.some(card => card.instanceId === currentAttacker.instanceId) ?? false;
      if (destroyedAttacker) logs.push(`${currentAttacker.card.name} was destroyed by Backstab.`);
      break;
    }
  }

  next = expireModifiersAt(transferLayerFourModifiers(recomputeContinuousEffects(next)), 'END_OF_BATTLE');
  const { battleContext: _battleContext, ...closedState } = next;
  const finalState = appendGameEvents(closedState, [{
    type: 'BATTLE_ENDED',
    attackerId: currentAttacker.instanceId,
    targetId: redirected.target.type === 'LIFE' ? `${targetPlayerId}:LIFE` : redirected.target.instanceId,
    playerId: attackerPlayerId,
    targetType: redirected.target.type,
    targetPlayerId,
    attackPower,
    attackerName: currentAttacker.card.name,
    targetName: redirected.target.type === 'LIFE' ? 'LIFE' : resolvedTarget?.card.name,
    redirectedByShield: redirected.redirected,
    destroyedDefender,
    destroyedAttacker,
    eventId: `${eventIdBase}:ended`
  }]);
  return { ok: true, state: finalState, events: logs };
}
