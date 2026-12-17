import type { CardInstance, GameState } from './types';
import { avatarHasKeyword, executeCardAbility, expireModifiersAt, transferLayerFourModifiers } from './abilityEngine';
import { applyPowerModifierForAvatar, avatarHasColor, calculateEffectiveColor, calculateEffectiveCost, calculateEffectiveSymbol, calculateNetPower, calculateSnapshotPower, cardMatchesDelimitedName, cardMatchesName, getEffectiveColors, hasOneForAllEquipped, isBt12042AttackRestrictedCard } from './layers';
import { getOriginalOwnerId, isAvatarLockedByArthurThisTurn, isHospitalRestrictedThisTurn, moveCardBetweenZones } from './gameRules';
import { appendGameEvents } from './gameEvents';
import { abortCombatIfParticipantsMissing, resolveAvatarCombat, attackLifeZone } from './combatEngine';
import { countDistinctNamedAvatarsInHell, isCardAbilitiesBlanked, recomputeContinuousEffects } from './continuousEffects';
import { registerCombatEngagementTriggerApplier, resolveEffectPlan } from './effectResolver';
import { openReactionWindow } from './reactionEngine';
import { isAdMuaFirstRoundAttackLocked } from './turnEngine';
import { parseCardText } from './cardTextAdapter';
import { isExactMigraineAvatar } from './evolveTransfer';

export { abortCombatIfParticipantsMissing };

export type AttackTarget = { type: 'AVATAR'; playerId: string; instanceId: string } | { type: 'CONSTRUCT'; playerId: string; instanceId: string } | { type: 'LIFE'; playerId: string };

/** "น้ำซุปชาบู" (CC01-048): after attacking, the wearer stays rested until the end of our next End Phase. */
function applyAttackReadySuppress(avatar: CardInstance, turnNumber: number): Partial<CardInstance> {
  const suppressed = avatar.attachedInstances.some(attached =>
    attached.card.type === 'Magic' && attached.card.subtype === 'Modification' &&
    /จะไม่เปลี่ยนเป็นสภาพตื่นทุกกรณี/.test(attached.card.mainEffect ?? ''));
  return suppressed ? { readySuppressTurn: turnNumber } : {};
}

/** BT05-064 / RM01-051 ("ดาบศักดิ์สิทธิ์ อาลอนไดร์ท"): opponent cannot use โล่มนุษย์ when equipped Avatar attacks. */
export function attackerBlocksHumanShield(attacker: CardInstance | undefined, turnNumber: number): boolean {
  if (!attacker) return false;
  return attacker.attachedInstances.some(att =>
    !isCardAbilitiesBlanked(att, turnNumber) &&
    (att.card.printId === 'BT05-064' ||
      att.card.printId.startsWith('BT05-064-') ||
      att.card.printId === 'RM01-051' ||
      att.card.printId.startsWith('RM01-051-') ||
      /เมื่อ\s*Avatar\s*ที่สวมใส่การ์ดใบนี้โจมตี\s*ฝ่ายตรงข้ามจะไม่สามารถสั่งใช้\s*โล่มนุษย์\s*ได้/.test(att.card.mainEffect ?? ''))
  );
}

function findAvatar(state: GameState, id: string): { playerId: string; avatar: CardInstance } | undefined {
  for (const playerId of state.playerOrder) {
    const avatar = state.players[playerId]?.avatarZone.find(
      card => card.instanceId === id && card.card.type !== 'Construct'
    );
    if (avatar) return { playerId, avatar };
  }
}

function isBt04001(card: CardInstance, turnNumber: number): boolean {
  return !isCardAbilitiesBlanked(card, turnNumber) &&
    (card.card.printId === 'BT04-001' || card.card.printId.startsWith('BT04-001-') ||
      /POWER ของ Avatar ที่ต่อสู้ด้วยจะถูกปรับเป็น POWER ตั้งต้น/.test(card.card.mainEffect ?? ''));
}

function isBt06014(card: CardInstance): boolean {
  return card.card.printId === 'BT06-014' || card.card.printId.startsWith('BT06-014-') ||
    /เมื่อการ์ดใบนี้\s*ทำลาย\s*Avatar\s*ฝ่ายตรงข้าม\s*จากการต่อสู้และส่งลงนรก/.test(card.card.mainEffect ?? '');
}

function hasAttackBlockReactMagic(state: GameState, avatar: CardInstance, turnNumber: number): boolean {
  if (isCardAbilitiesBlanked(avatar, turnNumber)) return false;
  if (avatar.attachedInstances.some(att =>
    att.card.type === 'Magic' && att.card.subtype === 'Modification' &&
    !isCardAbilitiesBlanked(att, turnNumber) &&
    /ไม่สามารถใช้งาน\s*React\s*Magic/i.test(att.card.mainEffect ?? ''))) {
    return true;
  }
  const isBt06022 = avatar.card.printId === 'BT06-022' ||
    /10\s*ชื่อ\s*อัตโนมัติ\s*เมื่อ\s*Avatar\s*ใบนี้โจมตี\s*:\s*ฝ่ายตรงข้ามไม่สามารถใช้งาน\s*React\s*Magic\s*ได้/.test(avatar.card.mainEffect ?? '');
  return isBt06022 && countDistinctNamedAvatarsInHell(state, avatar.controllerId, 'แบงค์') >= 10;
}

function hasBt05065WakeOnDestroy(avatar: CardInstance, turnNumber: number): boolean {
  if (isCardAbilitiesBlanked(avatar, turnNumber)) return false;
  return avatar.attachedInstances.some(att =>
    att.card.type === 'Magic' && att.card.subtype === 'Modification' &&
    !isCardAbilitiesBlanked(att, turnNumber) &&
    /โจมตีและทำลาย\s*Avatar\s*ฝ่ายตรงข้ามสำเร็จ/.test(att.card.mainEffect ?? ''));
}

function hasBt11019Attached(avatar: CardInstance, turnNumber: number): boolean {
  if (isCardAbilitiesBlanked(avatar, turnNumber)) return false;
  return avatar.attachedInstances.some(att =>
    att.card.printId === 'BT11-019' ||
    /จะถูกเปลี่ยนเป็น\s*Avatar\s*สีม่วง\s*จนจบการต่อสู้นั้น/.test(att.card.mainEffect ?? '')
  );
}

function isBt08010(avatar: CardInstance, turnNumber: number): boolean {
  if (isCardAbilitiesBlanked(avatar, turnNumber)) return false;
  return avatar.card.printId === 'BT08-010' ||
    /เมื่อ\s*Avatar\s*ใบนี้\s*ต่อสู้กับ\s*Avatar\s*สีม่วง\s*:\s*POWER\s*\+3/.test(avatar.card.mainEffect ?? '');
}

/**
 * Rule Book 3.2 Battle Step 2: applies Avatar-vs-Avatar engagement triggers
 * (BT04-001 จอมหักกระดูก power reset, BT11-019 มีมมิ purple color override, BT08-010 เซอร์นัท +3 vs purple).
 */
export function applyCombatEngagementTriggers(state: GameState): GameState {
  const context = state.battleContext;
  if (!context || context.targetType !== 'AVATAR' || !context.targetInstanceId) return state;
  const attackerMatch = findAvatar(state, context.attackerInstanceId);
  const defenderMatch = findAvatar(state, context.targetInstanceId);
  if (!attackerMatch || !defenderMatch) return state;

  let next = state;
  const applyReset = (source: CardInstance, targetMatch: { playerId: string; avatar: CardInstance }) => {
    const sourceKey = `bt04-001:${source.instanceId}:${context.attackerInstanceId}`;
    if (targetMatch.avatar.layerModifiers.some(mod => mod.sourceCardId === sourceKey)) return;
    const basePower = Math.max(0, (targetMatch.avatar.card.power ?? 0) + (targetMatch.avatar.basePowerMod ?? 0));
    const targetPlayer = next.players[targetMatch.playerId];
    if (!targetPlayer) return;
    next = {
      ...next,
      players: {
        ...next.players,
        [targetMatch.playerId]: {
          ...targetPlayer,
          avatarZone: targetPlayer.avatarZone.map(item =>
            item.instanceId === targetMatch.avatar.instanceId
              ? {
                ...item,
                layerModifiers: [
                  ...item.layerModifiers,
                  {
                    layer: 4 as const,
                    powerMod: 0,
                    powerSet: basePower,
                    sourceCardId: sourceKey,
                    expiresAt: 'END_OF_BATTLE' as const
                  }
                ]
              }
              : item
          )
        }
      }
    };
  };

  if (isBt04001(attackerMatch.avatar, state.turnNumber)) {
    applyReset(attackerMatch.avatar, defenderMatch);
  }
  if (isBt04001(defenderMatch.avatar, state.turnNumber)) {
    const freshAttacker = findAvatar(next, context.attackerInstanceId);
    if (freshAttacker) applyReset(defenderMatch.avatar, freshAttacker);
  }

  // 1) BT11-019 มีมมิ นักเรียนดีเด่น (attached): turns opposing battling Avatar Purple until end of battle.
  const applyMimmiPurple = (source: CardInstance, opponentMatch: { playerId: string; avatar: CardInstance }) => {
    const sourceKey = `bt11-019:${source.instanceId}:${opponentMatch.avatar.instanceId}`;
    if (opponentMatch.avatar.layerModifiers.some(mod => mod.sourceCardId === sourceKey || mod.sourceCardId.startsWith(`${source.instanceId}:color-mod:`))) return;
    const oppPlayer = next.players[opponentMatch.playerId];
    if (!oppPlayer) return;
    next = {
      ...next,
      players: {
        ...next.players,
        [opponentMatch.playerId]: {
          ...oppPlayer,
          avatarZone: oppPlayer.avatarZone.map(item =>
            item.instanceId === opponentMatch.avatar.instanceId
              ? {
                  ...item,
                  layerModifiers: [
                    ...item.layerModifiers,
                    { layer: 4 as const, powerMod: 0, colorMod: 'ม่วง', sourceCardId: sourceKey, expiresAt: 'END_OF_BATTLE' as const }
                  ]
                }
              : item
          )
        }
      }
    };
  };

  const curAttacker1 = findAvatar(next, context.attackerInstanceId);
  const curDefender1 = findAvatar(next, context.targetInstanceId);
  if (curAttacker1 && curDefender1 && hasBt11019Attached(curAttacker1.avatar, next.turnNumber)) {
    applyMimmiPurple(curAttacker1.avatar, curDefender1);
  }
  const curAttacker2 = findAvatar(next, context.attackerInstanceId);
  const curDefender2 = findAvatar(next, context.targetInstanceId);
  if (curAttacker2 && curDefender2 && hasBt11019Attached(curDefender2.avatar, next.turnNumber)) {
    applyMimmiPurple(curDefender2.avatar, curAttacker2);
  }

  // 2) BT08-010 เซอร์นัท ดาบแห่งแสงอรุณ: +3 POWER until end of battle when battling a Purple Avatar.
  const applySirNatVsPurple = (
    sourceMatch: { playerId: string; avatar: CardInstance },
    opponentMatch: { playerId: string; avatar: CardInstance }
  ) => {
    const sourceKey = `bt08-010:${sourceMatch.avatar.instanceId}:${opponentMatch.avatar.instanceId}`;
    if (sourceMatch.avatar.layerModifiers.some(mod => mod.sourceCardId === sourceKey || mod.sourceCardId.startsWith(`${sourceMatch.avatar.instanceId}:battle-color:`))) return;
    if (!avatarHasColor(opponentMatch.avatar, 'ม่วง')) return;
    const srcPlayer = next.players[sourceMatch.playerId];
    if (!srcPlayer) return;
    next = {
      ...next,
      players: {
        ...next.players,
        [sourceMatch.playerId]: {
          ...srcPlayer,
          avatarZone: srcPlayer.avatarZone.map(item =>
            item.instanceId === sourceMatch.avatar.instanceId
              ? {
                  ...item,
                  layerModifiers: [
                    ...item.layerModifiers,
                    { layer: 4 as const, powerMod: 3, sourceCardId: sourceKey, expiresAt: 'END_OF_BATTLE' as const }
                  ]
                }
              : item
          )
        }
      }
    };
  };

  const curAttacker3 = findAvatar(next, context.attackerInstanceId);
  const curDefender3 = findAvatar(next, context.targetInstanceId);
  if (curAttacker3 && curDefender3 && isBt08010(curAttacker3.avatar, next.turnNumber)) {
    applySirNatVsPurple(curAttacker3, curDefender3);
  }
  const curAttacker4 = findAvatar(next, context.attackerInstanceId);
  const curDefender4 = findAvatar(next, context.targetInstanceId);
  if (curAttacker4 && curDefender4 && isBt08010(curDefender4.avatar, next.turnNumber)) {
    applySirNatVsPurple(curDefender4, curAttacker4);
  }

  // 2b) BT12-068 สมบัติศักดิ์สิทธิ์ แอสคาลอน: when equipped to "ฮิมไลน์" battling an Avatar {Symbol นรก}, POWER +2 until end of battle.
  const applyAscalonVsHell = (
    sourceMatch: { playerId: string; avatar: CardInstance },
    opponentMatch: { playerId: string; avatar: CardInstance }
  ) => {
    if (isCardAbilitiesBlanked(sourceMatch.avatar, next.turnNumber)) return;
    if (!cardMatchesName(sourceMatch.avatar, 'ฮิมไลน์', false)) return;
    const oppSymbol = calculateEffectiveSymbol(opponentMatch.avatar);
    if (!oppSymbol || !oppSymbol.includes('นรก')) return;
    const ascalons = sourceMatch.avatar.attachedInstances.filter(att =>
      !isCardAbilitiesBlanked(att, next.turnNumber) &&
      (att.card.printId === 'BT12-068' ||
        /เมื่อ\s*Avatar\s*ใบนี้ต่อสู้กับ\s*Avatar\s*\{\s*[Ss]ymbol\s+นรก\s*\}\s*:\s*Avatar\s*ใบนี้\s*POWER\s*\+2\s*จนจบการต่อสู้/i.test(att.card.mainEffect ?? ''))
    );
    if (ascalons.length === 0) return;
    const newMods: CardInstance['layerModifiers'] = [];
    for (const ascalon of ascalons) {
      const sourceKey = `bt12-068-vs-hell:${ascalon.instanceId}:${opponentMatch.avatar.instanceId}`;
      if (sourceMatch.avatar.layerModifiers.some(mod => mod.sourceCardId === sourceKey)) continue;
      newMods.push({ layer: 4 as const, powerMod: 2, sourceCardId: sourceKey, expiresAt: 'END_OF_BATTLE' as const });
    }
    if (newMods.length === 0) return;
    const srcPlayer = next.players[sourceMatch.playerId];
    if (!srcPlayer) return;
    next = {
      ...next,
      players: {
        ...next.players,
        [sourceMatch.playerId]: {
          ...srcPlayer,
          avatarZone: srcPlayer.avatarZone.map(item =>
            item.instanceId === sourceMatch.avatar.instanceId
              ? { ...item, layerModifiers: [...item.layerModifiers, ...newMods] }
              : item
          )
        }
      }
    };
  };

  const curAttackerAscalon = findAvatar(next, context.attackerInstanceId);
  const curDefenderAscalon = findAvatar(next, context.targetInstanceId);
  if (curAttackerAscalon && curDefenderAscalon) {
    applyAscalonVsHell(curAttackerAscalon, curDefenderAscalon);
    const postAttackerAscalon = findAvatar(next, context.attackerInstanceId);
    const postDefenderAscalon = findAvatar(next, context.targetInstanceId);
    if (postAttackerAscalon && postDefenderAscalon) {
      applyAscalonVsHell(postDefenderAscalon, postAttackerAscalon);
    }
  }

  // 3) BT09-028 แบงค์ ตัวแดง: automatically sends a Red Avatar attack target to Hell.
  const curAttacker5 = findAvatar(next, context.attackerInstanceId);
  const curDefender5 = findAvatar(next, context.targetInstanceId);
  if (curAttacker5 && curDefender5 && !isCardAbilitiesBlanked(curAttacker5.avatar, next.turnNumber)) {
    const isBt09028 = curAttacker5.avatar.card.printId === 'BT09-028' ||
      /เมื่อ\s*Avatar\s*ใบนี้โจมตี\s*Avatar\s*สีแดง\s*:\s*ส่ง\s*Avatar\s*ใบที่เป็นเป้าการโจมตีลงนรก/.test(curAttacker5.avatar.card.mainEffect ?? '');
    if (isBt09028 && avatarHasColor(curDefender5.avatar, 'แดง')) {
      const attackerSymbol = calculateEffectiveSymbol(curAttacker5.avatar) ?? undefined;
      const moved = moveCardBetweenZones(next, {
        instanceId: curDefender5.avatar.instanceId,
        actorId: curAttacker5.playerId,
        destination: 'hell',
        destinationPlayerId: getOriginalOwnerId(curDefender5.avatar),
        effectMove: true,
        cause: 'EFFECT',
        preventionContext: { sourceCardType: 'Avatar', ...(attackerSymbol ? { sourceCardSymbol: attackerSymbol } : {}) }
      });
      if (moved.ok) next = moved.state;
    }
  }

  return next;
}

/** Returns a Thai reason if an active Construct prevents attacking this target, or null if allowed. */
function getConstructAttackBlockReason(
  state: GameState,
  attackerPlayerId: string,
  target: AttackTarget
): string | null {
  const defender = state.players[target.playerId];
  if (!defender) return null;
  if (target.type === 'LIFE') {
    const guardPost = defender.constructZone.find(c =>
      /ตราบเท่าที่\s*Construct\s*ใบนี้\s*อยู่บน\s*Construct Zone\s*ฝ่ายตรงข้ามไม่สามารถโจมตี\s*LIFE Card\s*เราได้/.test(c.card.mainEffect ?? '')
    );
    if (guardPost) {
      return `ฝ่ายตรงข้ามมี Construct "${guardPost.card.name}" — ไม่สามารถโจมตี LIFE Card ได้`;
    }
    return null;
  }
  if (target.type === 'CONSTRUCT') {
    const construct = defender.constructZone.find(c => c.instanceId === target.instanceId);
    if (!construct) return null;
    const text = construct.card.mainEffect ?? '';
    // BT08-068 ยิมทมิฬ: untargetable by attack while controller has วอเตอร์แมน on Avatar Zone
    if (/ถ้าบน\s*Avatar Zone\s*ฝ่ายเรามี\s*วอเตอร์แมน\s*การ์ดใบนี้จะไม่สามารถถูกเลือกเป็นเป้าหมายการโจมตีได้/.test(text) &&
      defender.avatarZone.some(a => (a.nameOverride ?? a.card.name).includes('วอเตอร์แมน'))) {
      return `Construct "${construct.card.name}" ไม่สามารถถูกเลือกเป็นเป้าหมายการโจมตีได้ (มี "วอเตอร์แมน" บนสนาม)`;
    }
    // BT10-072 หอสมุดจอมเวทย์: untargetable by attack while controller has Avatar "จอมเวทย์"
    if (/ถ้ามี\s*Avatar\s*["“]จอมเวทย์["”]\s*บน\s*Avatar Zone\s*เรา\s*ฝ่ายตรงข้ามจะไม่สามารถเลือก\s*Construct/.test(text) &&
      defender.avatarZone.some(a => (a.nameOverride ?? a.card.name).includes('จอมเวทย์'))) {
      return `Construct "${construct.card.name}" ไม่สามารถถูกเลือกเป็นเป้าหมายการโจมตีได้ (มี Avatar "จอมเวทย์" บนสนาม)`;
    }
    // BT11-074 แป้นสกุล อิเล็กทรอนิกส์: untargetable by attack while controller's face-up LIFE > opponent's
    if (/ถ้า\s*LIFE Card\s*เราหงายเยอะกว่าฝ่ายตรงข้าม\s*การ์ดใบนี้จะไม่ตกเป็นเป้าการโจมตี/.test(text)) {
      const defenderFaceUp = defender.lifeDeck.filter(c => c.isFaceUp).length;
      const attackerFaceUp = (state.players[attackerPlayerId]?.lifeDeck ?? []).filter(c => c.isFaceUp).length;
      if (defenderFaceUp > attackerFaceUp) {
        return `Construct "${construct.card.name}" ไม่ตกเป็นเป้าการโจมตี (LIFE Card ฝ่ายป้องกันหงายมากกว่า)`;
      }
    }
  }
  return null;
}

/** True when an opponent's Construct (e.g. ด่านเฮาโลก๋วน SD07-020) forbids this player from using สามัคคี. */
export function isUnityBlockedByConstruct(state: GameState, playerId: string): boolean {
  return state.playerOrder.some(pid =>
    pid !== playerId &&
    (state.players[pid]?.constructZone ?? []).some(c =>
      /ผู้เล่นฝ่ายตรงข้ามไม่สามารถใช้\s*ความสามารถ\s*สามัคคี\s*ได้/.test(c.card.mainEffect ?? '')
    )
  );
}

function isAvatarCannotAttack(state: Pick<GameState, 'turnNumber'>, avatar: CardInstance): boolean {
  if (avatar.cannotAttackContinuous) return true;
  if (avatar.cannotAttackUntilTurnNumber !== undefined && avatar.cannotAttackUntilTurnNumber >= state.turnNumber) return true;
  const abilitiesActive = !isCardAbilitiesBlanked(avatar, state.turnNumber);
  if (abilitiesActive && isBt12042AttackRestrictedCard(avatar) && !hasOneForAllEquipped(avatar)) {
    return true;
  }
  if (
    abilitiesActive &&
    /(?:ต่อเนื่อง|คำสั่งเสีย|อัตโนมัติ).*?(?:การ์ด|Avatar)\s*(?:ใบนี้|ตัวนี้)\s*(?:โจมตีไม่ได้|ไม่สามารถ(?:สั่ง)?โจมตีได้)/.test(avatar.card.mainEffect ?? '') &&
    !/เมื่อการ์ดใบนี้เปลี่ยนการควบคุม/.test(avatar.card.mainEffect ?? '') &&
    !/ไม่มี\s*หนึ่งเดียวเพื่อทุกอย่าง\s*สวมใส่อยู่/.test(avatar.card.mainEffect ?? '')
  ) {
    return true;
  }
  return false;
}

export function canDeclareAttack(state: GameState, attackerId: string, target: AttackTarget): boolean {
  if (isAdMuaFirstRoundAttackLocked(state)) return false;
  const found = findAvatar(state, attackerId);
  if (!found || state.currentPhase !== 'BATTLE' || found.avatar.isRested || found.playerId !== state.playerOrder[state.currentTurnPlayerIndex] || !state.players[target.playerId] || !state.playerOrder.includes(target.playerId)) return false;
  if (isAvatarCannotAttack(state, found.avatar)) return false;
  if (isHospitalRestrictedThisTurn(state, found.playerId, found.avatar.card.name)) return false;
  if (target.playerId === found.playerId) return false;
  if (validateAttackTarget(state, attackerId, target)) return false;
  return true;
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
  if (isAvatarCannotAttack(state, found.avatar)) {
    return `"${found.avatar.card.name}" ไม่สามารถสั่งโจมตีได้`;
  }
  if (isHospitalRestrictedThisTurn(state, found.playerId, found.avatar.card.name)) {
    return `"${found.avatar.card.name}" ขึ้นมือจาก "โรงบาล" — ไม่สามารถโจมตีได้ในเทิร์นนี้`;
  }
  if (!state.players[target.playerId] || !state.playerOrder.includes(target.playerId)) return 'เป้าหมายไม่อยู่ในเกม';
  if (target.playerId === found.playerId) return 'ห้ามโจมตีการ์ดฝ่ายเรา';
  const constructBlock = getConstructAttackBlockReason(state, found.playerId, target);
  if (constructBlock) return constructBlock;

  const defenderAvatars = state.players[target.playerId]?.avatarZone ?? [];
  const canBypassTaunt = avatarHasKeyword(found.avatar, 'แทงหลัง', state.turnNumber) || avatarHasKeyword(found.avatar, 'เตะไข่', state.turnNumber);
  const forcedTaunts = defenderAvatars.filter(c => c.attackTargetPolicy?.mustTargetThisFirst);
  if (forcedTaunts.length > 0 && !canBypassTaunt) {
    if (target.type !== 'AVATAR' || !forcedTaunts.some(c => c.instanceId === target.instanceId)) {
      return `ฝ่ายตรงข้ามมี "${forcedTaunts[0].card.name}" — ต้องเลือก Avatar ใบนั้นเป็นเป้าหมายการโจมตีก่อน`;
    }
  }

  if (target.type === 'AVATAR') {
    const defender = defenderAvatars.find(card => card.instanceId === target.instanceId);
    if (!defender) return 'เป้าหมายไม่อยู่บนสนาม การโจมตีสิ้นสุดลง';
    if (defender.attackTargetPolicy?.cannotBeTargeted) {
      return `Avatar "${defender.card.name}" ไม่สามารถถูกเลือกเป็นเป้าหมายการโจมตีได้`;
    }
    if (!isCardAbilitiesBlanked(defender, state.turnNumber) && defender.attackTargetPolicy?.cannotBeTargetedByColors?.length) {
      const blockedColor = defender.attackTargetPolicy.cannotBeTargetedByColors.find(c => avatarHasColor(found.avatar, c));
      if (blockedColor) {
        return `Avatar สี${blockedColor} ของฝ่ายตรงข้ามไม่สามารถเลือก "${defender.card.name}" เป็นเป้าหมายการโจมตีได้`;
      }
    }
    return null;
  }
  if (target.type === 'CONSTRUCT') {
    const construct = state.players[target.playerId]?.constructZone.find(card => card.instanceId === target.instanceId);
    if (!construct) return 'เป้าหมายไม่อยู่บนสนาม การโจมตีสิ้นสุดลง';
    if (!construct.isFaceUp) return 'ไม่สามารถโจมตี Construct ที่คว่ำหน้าอยู่ได้';
    return null;
  }
  return defenderAvatars.length === 0 || avatarHasKeyword(found.avatar, 'เตะไข่', state.turnNumber)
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
  const canBypassShield =
    avatarHasKeyword(found.avatar, 'แทงหลัง', state.turnNumber) ||
    avatarHasKeyword(found.avatar, 'เตะไข่', state.turnNumber) ||
    attackerBlocksHumanShield(found.avatar, state.turnNumber);
  if (readyShields.length > 0 && !avatarHasKeyword(defender, 'โล่มนุษย์', state.turnNumber) && !canBypassShield) {
    return `⚠️ ฝ่ายตรงข้ามมี "${readyShields[0].card.name}" (โล่มนุษย์) ต้องโจมตีตัวโล่มนุษย์ก่อน!`;
  }
  return null;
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
  if (isAdMuaFirstRoundAttackLocked(state)) return null;
  const found = findAvatar(state, attackerId);
  if (!found || state.currentPhase !== 'BATTLE' || found.avatar.isRested || found.playerId !== state.playerOrder[state.currentTurnPlayerIndex]) return null;
  if (isAvatarCannotAttack(state, found.avatar)) return null;
  if (isAvatarLockedByArthurThisTurn(state, found.playerId, found.avatar)) return null;
  if (isHospitalRestrictedThisTurn(state, found.playerId, found.avatar.card.name)) return null;
  // "มวยทะเลลลลลล" (ODY1-083): each player may declare at most 1 Avatar attack per turn.
  const isSeaBoxingActive = state.landMagicZone &&
    (state.landMagicZone.card.printId === 'ODY1-083' || /ต่างฝ่ายต่างสั่ง\s*Avatar\s*โจมตีได้แค่\s*1\s*ตัวต่อเทิร์น/.test(state.landMagicZone.card.mainEffect ?? ''));
  if (isSeaBoxingActive) {
    const events = state.gameEvents ?? [];
    let lastTurnStartIdx = -1;
    for (let i = events.length - 1; i >= 0; i -= 1) {
      if (events[i].event.type === 'TURN_STARTED') {
        lastTurnStartIdx = i;
        break;
      }
    }
    const alreadyAttackedThisTurn = events.slice(lastTurnStartIdx + 1).some(
      entry => entry.event.type === 'ATTACK_DECLARED' && entry.event.playerId === found.playerId
    );
    if (alreadyAttackedThisTurn) return null;
  }
  if (target && validateAttackTarget(state, attackerId, target)) return null;
  const player = state.players[found.playerId];
  const hasBt06056 = found.avatar.attachedInstances.some(att =>
    att.card.type === 'Magic' && att.card.subtype === 'Modification' &&
    (att.card.printId === 'BT06-056' || /POWER\s*\+\s*5\s*จนจบการต่อสู้\s*หลังจากนั้นทำลาย\s*Avatar\s*ที่สวมใส่/.test(att.card.mainEffect ?? ''))
  );
  // SD02-020 ("สมชาย ห้องเช่าถูกๆ"): POWER +2 for attacking "กุ่ย", "ฮอล", or "นาย" Avatar until end of battle.
  const sd02020Land = state.landMagicZone &&
    !isCardAbilitiesBlanked(state.landMagicZone, state.turnNumber) &&
    !found.avatar.immuneToAllMagic &&
    (state.landMagicZone.card.printId === 'SD02-020' ||
      state.landMagicZone.card.printId.startsWith('SD02-020-') ||
      /POWER\s*\+2\s*ให้\s*Avatar\s*["“]กุ่ย["”]\s*,\s*["“]ฮอล["”]\s*และ\s*["“]นาย["”]\s*ที่สั่งโจมตี\s*จนจบการต่อสู้นั้น/.test(state.landMagicZone.card.mainEffect ?? '')) &&
    ['กุ่ย', 'ฮอล', 'นาย'].some(name => cardMatchesDelimitedName(found.avatar, name))
    ? state.landMagicZone
    : null;
  // BT12-020 ("ฮอล นักบวช"): when attacking and own Avatar Zone has delimited "กุ่ย" or "นาย", POWER +2 until End of Turn.
  const bt12020AttackBuff = !isCardAbilitiesBlanked(found.avatar, state.turnNumber) &&
    (found.avatar.card.printId === 'BT12-020' ||
      found.avatar.card.printId.startsWith('BT12-020-') ||
      /อัตโนมัติ\s+เมื่อ\s+Avatar\s+ใบนี้\s+โจมตี\s+หรือ\s+ใช้ความสามารถ\s+สามัคคี\s+และบน\s+Avatar\s+Zone\s+เรามี\s*["“]กุ่ย["”]\s*หรือ\s*["“]นาย["”]\s*:\s*Avatar\s+ใบนี้\s+POWER\s*\+\s*2\s+จนจบเทิร์น/u.test(found.avatar.card.mainEffect ?? '')) &&
    player.avatarZone.some(av => cardMatchesDelimitedName(av, 'กุ่ย') || cardMatchesDelimitedName(av, 'นาย'));
  const avatarZone = player.avatarZone.map(avatar => avatar.instanceId === attackerId
    // The suppression must block our NEXT wake (our next turn's Draw Phase),
    // so it is stamped with that turn number, not the attack turn.
    ? {
        ...avatar,
        isRested: true,
        ...applyAttackReadySuppress(avatar, state.turnNumber + state.playerOrder.length),
        ...(hasBt06056 || sd02020Land || bt12020AttackBuff
          ? {
              layerModifiers: [
                ...avatar.layerModifiers,
                ...(hasBt06056
                  ? [{ layer: 1 as const, powerMod: 5, sourceCardId: `bt06-056:${avatar.instanceId}`, expiresAt: 'END_OF_BATTLE' as const }]
                  : []),
                ...(sd02020Land
                  ? [{ layer: 4 as const, powerMod: 2, sourceCardId: `sd02-020-attack:${sd02020Land.instanceId}:${avatar.instanceId}`, expiresAt: 'END_OF_BATTLE' as const }]
                  : []),
                ...(bt12020AttackBuff
                  ? [{ layer: 4 as const, powerMod: 2, sourceCardId: `bt12-020-attack:${avatar.instanceId}:${state.turnNumber}:${state.eventLog.length}`, expiresAt: 'END_OF_TURN' as const }]
                  : [])
              ]
            }
          : {})
      }
    : avatar);
  const targetId = target
    ? target.type === 'LIFE' ? `${target.playerId}:LIFE` : target.instanceId
    : `${attackerId}:PENDING`;
  const attackerAfterBuff = avatarZone.find(a => a.instanceId === attackerId) ?? found.avatar;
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
      snapshotPower: calculateSnapshotPower(attackerAfterBuff),
      unityHelpers: [],
      ...(hasAttackBlockReactMagic(state, found.avatar, state.turnNumber) ? { blockOpponentReactMagic: true } : {})
    }
  };
  const engaged = target?.type === 'AVATAR' ? applyCombatEngagementTriggers(next) : next;
  return appendGameEvents(engaged, [{ type: 'ATTACK_DECLARED', attackerId, targetId, playerId: found.playerId, eventId: `${state.id}:${state.gameEvents?.length ?? 0}:ATTACK_DECLARED:${attackerId}:${targetId}` }]);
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
  const engaged = target.type === 'AVATAR' ? applyCombatEngagementTriggers(next) : next;
  return { ok: true, state: engaged };
}

/**
 * @deprecated Use the two-step `declareAttack` + `confirmAttackTarget` pipeline.
 * Kept only for backward compatibility with legacy callers/tests; zero duplicate snapshot/rest logic.
 */
export function declareCombatAttack(state: GameState, attackerId: string, target: AttackTarget): GameState | null {
  return declareAttack(state, attackerId, target);
}

/** Human Shield redirects a declared attack only when the shield Avatar is ready and not blocked by BT05-064 Arondight. */
export function applyHumanShieldRedirect(state: GameState, target: AttackTarget): { state: GameState; target: AttackTarget; redirected: boolean } {
  const attacker = state.battleContext ? findAvatar(state, state.battleContext.attackerInstanceId)?.avatar : undefined;
  if (attackerBlocksHumanShield(attacker, state.turnNumber)) {
    return { state, target, redirected: false };
  }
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
  if (isAvatarLockedByArthurThisTurn(state, helper.playerId, helper.avatar)) return null;
  if (keyword === 'สามัคคี' && isUnityBlockedByConstruct(state, attacker.playerId)) return null;
  if (!avatarHasKeyword(helper.avatar, keyword, state.turnNumber)) return null;
  // BT12-020 ("ฮอล นักบวช"): when using สามัคคี and own Avatar Zone has delimited "กุ่ย" or "นาย",
  // gains POWER +2 until End of Turn BEFORE contributing POWER to the attacking Avatar.
  const bt12020UniteBuff = keyword === 'สามัคคี' &&
    !isCardAbilitiesBlanked(helper.avatar, state.turnNumber) &&
    (helper.avatar.card.printId === 'BT12-020' ||
      helper.avatar.card.printId.startsWith('BT12-020-') ||
      /อัตโนมัติ\s+เมื่อ\s+Avatar\s+ใบนี้\s+โจมตี\s+หรือ\s+ใช้ความสามารถ\s+สามัคคี\s+และบน\s+Avatar\s+Zone\s+เรามี\s*["“]กุ่ย["”]\s*หรือ\s*["“]นาย["”]\s*:\s*Avatar\s+ใบนี้\s+POWER\s*\+\s*2\s+จนจบเทิร์น/u.test(helper.avatar.card.mainEffect ?? '')) &&
    (state.players[helper.playerId]?.avatarZone ?? []).some(av =>
      cardMatchesDelimitedName(av, 'กุ่ย') || cardMatchesDelimitedName(av, 'นาย')
    );
  const boostedHelper: CardInstance = bt12020UniteBuff
    ? {
        ...helper.avatar,
        layerModifiers: [
          ...helper.avatar.layerModifiers,
          {
            layer: 4 as const,
            powerMod: 2,
            sourceCardId: `bt12-020-unite:${helper.avatar.instanceId}:${state.turnNumber}:${state.eventLog.length}`,
            expiresAt: 'END_OF_TURN' as const
          }
        ]
      }
    : helper.avatar;
  const amount = calculateNetPower(boostedHelper) + (keyword === 'แทงหลัง' ? 1 : 0);
  const players = { ...state.players };
  players[helper.playerId] = {
    ...players[helper.playerId],
    avatarZone: players[helper.playerId].avatarZone.map(avatar =>
      avatar.instanceId === helperId ? { ...boostedHelper, isRested: true } : avatar
    )
  };
  players[attacker.playerId] = { ...players[attacker.playerId], avatarZone: players[attacker.playerId].avatarZone.map(avatar => avatar.instanceId === attackerId ? {
    ...avatar, layerModifiers: [...avatar.layerModifiers, { layer: 4, powerMod: amount, sourceCardId: `${keyword}:${helperId}`, expiresAt: 'END_OF_BATTLE' }]
  } : avatar) };
  const battleContext = state.battleContext?.attackerInstanceId === attackerId
    ? { ...state.battleContext, unityHelpers: [...state.battleContext.unityHelpers, helperId] }
    : state.battleContext;
  const next: GameState = { ...state, players, battleContext };
  if (keyword === 'สามัคคี') {
    const supporterCardName = helper.avatar.nameOverride ?? helper.avatar.card.name;
    return appendGameEvents(next, [{
      type: 'UNITE_APPLIED',
      playerId: attacker.playerId,
      attackerInstanceId: attackerId,
      supporterInstanceId: helperId,
      supporterCardName,
      eventId: `${state.id}:${state.gameEvents?.length ?? 0}:UNITE_APPLIED:${attackerId}:${helperId}`
    }]);
  }
  return next;
}

export function parseLinkPartnerNames(avatar: CardInstance): string[] {
  const text = avatar.card.mainEffect ?? '';
  const names: string[] = [];
  for (const match of text.matchAll(/\[\s*Link\s+([^\]\n]+?)\s*\]/giu)) {
    const cleaned = match[1].replace(/^["“]|["”]$/g, '').trim();
    if (cleaned) names.push(cleaned);
  }
  const dashMatch = text.match(/คู่หู\s*[-–:]\s*([^\n(]+)/u);
  if (dashMatch?.[1]) {
    const cleaned = dashMatch[1].replace(/\]/g, '').replace(/\s+/g, ' ').replace(/^["“]|["”]$/g, '').trim();
    if (cleaned) names.push(cleaned);
  }
  return [...new Set(names)];
}

export function canAvatarsPairAsDuo(state: GameState, first: CardInstance, second: CardInstance): boolean {
  if (first.instanceId === second.instanceId) return false;
  if (first.controllerId !== second.controllerId) return false;
  if (first.duoWithInstanceId || second.duoWithInstanceId) return false;
  if (isCardAbilitiesBlanked(first, state.turnNumber) && isCardAbilitiesBlanked(second, state.turnNumber)) return false;
  if (!avatarHasKeyword(first, 'คู่หู', state.turnNumber) && !avatarHasKeyword(second, 'คู่หู', state.turnNumber)) return false;
  const firstNames = isCardAbilitiesBlanked(first, state.turnNumber) ? [] : parseLinkPartnerNames(first);
  const secondNames = isCardAbilitiesBlanked(second, state.turnNumber) ? [] : parseLinkPartnerNames(second);
  if (firstNames.length > 0 && !firstNames.some(name => cardMatchesName(second, name, false))) return false;
  if (secondNames.length > 0 && !secondNames.some(name => cardMatchesName(first, name, false))) return false;
  return true;
}

export function getLegalDuoPartnerIds(state: GameState, playerId: string, sourceAvatarId: string): string[] {
  const player = state.players[playerId];
  if (!player) return [];
  const key = `${state.turnNumber}:${playerId}:DUO`;
  if (state.triggerUsage?.includes(key)) return [];
  const source = player.avatarZone.find(avatar => avatar.instanceId === sourceAvatarId);
  if (!source || !avatarHasKeyword(source, 'คู่หู', state.turnNumber)) return [];
  return player.avatarZone
    .filter(candidate => canAvatarsPairAsDuo(state, source, candidate))
    .map(candidate => candidate.instanceId);
}

/** Rule Book p.20: a player may pair a compatible, not-yet-paired Duo Avatar once each turn. */
export function declareDuo(state: GameState, firstId: string, secondId: string): GameState | null {
  const first = findAvatar(state, firstId);
  const second = findAvatar(state, secondId);
  if (!first || !second || first.playerId !== second.playerId || firstId === secondId) return null;
  if (!canAvatarsPairAsDuo(state, first.avatar, second.avatar)) return null;
  const playerId = first.playerId;
  const key = `${state.turnNumber}:${playerId}:DUO`;
  if (state.triggerUsage?.includes(key)) return null;
  const players = { ...state.players, [playerId]: { ...state.players[playerId], avatarZone: state.players[playerId].avatarZone.map(avatar => avatar.instanceId === firstId
    ? { ...avatar, duoWithInstanceId: secondId, controlChangeImmune: true }
    : avatar.instanceId === secondId ? { ...avatar, duoWithInstanceId: firstId, controlChangeImmune: true } : avatar) } };
  const baseSeq = state.gameEvents?.length ?? 0;
  const next = appendGameEvents({ ...state, players, triggerUsage: [...(state.triggerUsage ?? []), key] }, [
    { type: 'DUO_ENTERED', instanceId: firstId, partnerId: secondId, playerId, eventId: `${state.id}:${baseSeq}:duo:${firstId}:${secondId}` },
    { type: 'DUO_ENTERED', instanceId: secondId, partnerId: firstId, playerId, eventId: `${state.id}:${baseSeq + 1}:duo:${secondId}:${firstId}` }
  ]);
  return recomputeContinuousEffects(next);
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
  const attackerColors = getEffectiveColors(attacker);
  const helperColors = getEffectiveColors(helper);
  return !attackerColors.some(c => helperColors.includes(c));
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

/**
 * Rule Book 3.2 p.22 — Attack Step 1:
 * Turn Player selects attacking Avatar (rests it), declares any สามัคคี / แทงหลัง
 * helpers simultaneously, and chooses target (Avatar, Construct, or LIFE via
 * empty Avatar Zone / เตะไข่).
 */
export function declareAttackStep1(
  state: GameState,
  attackerId: string,
  target?: AttackTarget,
  helpers: Array<{ instanceId: string; keyword: 'สามัคคี' | 'แทงหลัง' }> = []
): { ok: true; state: GameState } | { ok: false; state: GameState; reason: string } {
  if (helpers.some((helper, index) => helpers.findIndex(candidate => candidate.instanceId === helper.instanceId) !== index)) {
    return { ok: false, state, reason: 'ไม่สามารถใช้ Avatar สนับสนุนซ้ำใบเดียวกันได้' };
  }
  let next = declareAttack(state, attackerId, target);
  if (!next) {
    return { ok: false, state, reason: 'ไม่สามารถประกาศโจมตีด้วย Avatar นี้ได้' };
  }
  for (const helper of helpers) {
    const paid = payCombatKeyword(next, attackerId, helper.instanceId, helper.keyword);
    if (!paid) {
      return { ok: false, state, reason: `ไม่สามารถประกาศใช้ ${helper.keyword} จากการ์ดที่เลือกได้` };
    }
    next = paid;
  }
  return {
    ok: true,
    state: {
      ...next,
      battleContext: next.battleContext ? { ...next.battleContext, step: 1 } : undefined
    }
  };
}

/**
 * Rule Book 3.2 p.22 — Attack Step 2:
 * Attack begins → Layer 3 Snapshot → trigger "เมื่อโจมตี" abilities.
 * POWER gained from "เมื่อโจมตี" lands on Layer 4 on top of the Layer 3 Snapshot.
 */
export function executeAttackStep2(
  state: GameState
): { ok: true; state: GameState; logs: string[]; aborted: boolean } | { ok: false; state: GameState; reason: string } {
  const guarded = abortCombatIfParticipantsMissing(state);
  if (!guarded.battleContext) {
    return { ok: true, state: guarded, logs: ['การโจมตีสิ้นสุดลงเนื่องจากผู้เข้าร่วมไม่อยู่บนสนาม'], aborted: true };
  }
  const context = guarded.battleContext;
  const attackerMatch = findAvatar(guarded, context.attackerInstanceId);
  if (!attackerMatch) {
    const aborted = abortCombatIfParticipantsMissing(guarded);
    return { ok: true, state: aborted, logs: ['Avatar ผู้โจมตีไม่อยู่บนสนามแล้ว'], aborted: true };
  }

  // Re-anchor Layer 3 Snapshot at Step 2 (Attack Begins) before เมื่อโจมตี fires.
  const snapshotPower = calculateSnapshotPower(attackerMatch.avatar);
  let next: GameState = {
    ...guarded,
    battleContext: {
      ...context,
      step: 2,
      snapshotPower,
      onAttackTriggered: true
    }
  };

  const logs: string[] = [];
  if (!context.onAttackTriggered) {
    const res = executeCardAbility(next, attackerMatch.playerId, attackerMatch.avatar, 'ON_ATTACK');
    next = res.state;
    logs.push(...res.logs);
  }

  next = abortCombatIfParticipantsMissing(next);
  return { ok: true, state: next, logs, aborted: !next.battleContext };
}

/**
 * Rule Book 3.2 p.22 — Attack Step 3a:
 * Opponent may activate โล่มนุษย์ (Human Shield) by resting a ready shield Avatar
 * to redirect the attack target BEFORE target confirmation.
 */
export function activateHumanShieldInStep3(
  state: GameState,
  defenderPlayerId: string,
  shieldInstanceId?: string
): { ok: true; state: GameState; shieldInstanceId: string } | { ok: false; state: GameState; reason: string } {
  const guarded = abortCombatIfParticipantsMissing(state);
  const context = guarded.battleContext;
  if (!context) return { ok: false, state: guarded, reason: 'ไม่มีการโจมตีที่กำลังดำเนินการอยู่' };
  const player = guarded.players[defenderPlayerId];
  if (!player) return { ok: false, state: guarded, reason: 'ไม่พบผู้เล่นฝ่ายป้องกัน' };
  if (context.targetPlayerId && context.targetPlayerId !== defenderPlayerId) {
    return { ok: false, state: guarded, reason: 'ผู้เล่นนี้ไม่ใช่ฝ่ายที่ถูกโจมตี' };
  }

  const attacker = findAvatar(guarded, context.attackerInstanceId)?.avatar;
  if (attackerBlocksHumanShield(attacker, guarded.turnNumber)) {
    return { ok: false, state: guarded, reason: 'ไม่สามารถสั่งใช้ โล่มนุษย์ ได้ (ผลจาก "ดาบศักดิ์สิทธิ์ อาลอนไดร์ท")' };
  }
  const shield = shieldInstanceId
    ? player.avatarZone.find(card => card.instanceId === shieldInstanceId && !card.isRested && avatarHasKeyword(card, 'โล่มนุษย์', guarded.turnNumber))
    : player.avatarZone.find(card => !card.isRested && (context.targetType !== 'AVATAR' || card.instanceId !== context.targetInstanceId) && avatarHasKeyword(card, 'โล่มนุษย์', guarded.turnNumber));
  if (!shield) {
    return { ok: false, state: guarded, reason: 'ไม่มี Avatar สภาพตื่นที่มีความสามารถ โล่มนุษย์' };
  }

  const avatarZone = player.avatarZone.map(avatar =>
    avatar.instanceId === shield.instanceId ? { ...avatar, isRested: true } : avatar
  );
  const next: GameState = {
    ...guarded,
    players: { ...guarded.players, [defenderPlayerId]: { ...player, avatarZone } },
    battleContext: {
      ...context,
      step: 3,
      targetType: 'AVATAR',
      targetPlayerId: defenderPlayerId,
      targetInstanceId: shield.instanceId,
      isDirectEggKick: false,
      humanShieldResolved: true,
      redirectedByShield: true
    }
  };
  return { ok: true, state: next, shieldInstanceId: shield.instanceId };
}

/**
 * Rule Book 3.2 p.22 — Attack Step 3:
 * Optional โล่มนุษย์ redirect → Confirm Attack Target → trigger
 * "เมื่อถูกโจมตี" / "เป็นเป้าหมายการโจมตี" abilities on the confirmed target.
 */
export function confirmAttackTargetStep3(
  state: GameState,
  options: {
    target?: AttackTarget;
    /** String = Opponent activates that โล่มนุษย์ Avatar; null = Opponent declines โล่มนุษย์; undefined = keep current redirect state. */
    humanShieldInstanceId?: string | null;
  } = {}
): { ok: true; state: GameState; logs: string[]; redirected: boolean; aborted: boolean } | { ok: false; state: GameState; reason: string } {
  let next = abortCombatIfParticipantsMissing(state);
  if (!next.battleContext) {
    return { ok: true, state: next, logs: ['การโจมตีสิ้นสุดลงเนื่องจากผู้เข้าร่วมไม่อยู่บนสนาม'], redirected: false, aborted: true };
  }

  if (options.target && next.battleContext.targetType === 'PENDING') {
    const confirmed = confirmAttackTarget(next, options.target);
    if (!confirmed.ok) return { ok: false, state, reason: 'reason' in confirmed ? confirmed.reason : 'เป้าหมายการโจมตีไม่ถูกต้อง' };
    next = confirmed.state;
  }
  if (!next.battleContext || next.battleContext.targetType === 'PENDING' || !next.battleContext.targetPlayerId) {
    return { ok: false, state, reason: 'ยังไม่ได้ระบุเป้าหมายการโจมตี' };
  }

  let redirected = !!next.battleContext.redirectedByShield;
  if (typeof options.humanShieldInstanceId === 'string') {
    const shieldRes = activateHumanShieldInStep3(next, next.battleContext.targetPlayerId, options.humanShieldInstanceId);
    if (!shieldRes.ok) return { ok: false, state, reason: 'reason' in shieldRes ? shieldRes.reason : 'ไม่สามารถใช้โล่มนุษย์ได้' };
    next = shieldRes.state;
    redirected = true;
  } else if (options.humanShieldInstanceId === null) {
    next = {
      ...next,
      battleContext: { ...next.battleContext, humanShieldResolved: true }
    };
  }

  const confirmedContext = next.battleContext!;
  next = {
    ...next,
    battleContext: {
      ...confirmedContext,
      step: 3,
      targetConfirmed: true,
      humanShieldResolved: confirmedContext.humanShieldResolved ?? (options.humanShieldInstanceId !== undefined)
    }
  };

  if (confirmedContext.targetType === 'AVATAR') {
    next = applyCombatEngagementTriggers(next);
  }

  const attackerMatch = findAvatar(next, confirmedContext.attackerInstanceId);
  const targetId = confirmedContext.targetType === 'LIFE'
    ? `${confirmedContext.targetPlayerId}:LIFE`
    : (confirmedContext.targetInstanceId ?? '');
  if (attackerMatch) {
    next = appendGameEvents(next, [{
      type: 'ATTACK_TARGET_CONFIRMED',
      attackerId: confirmedContext.attackerInstanceId,
      targetType: confirmedContext.targetType as 'AVATAR' | 'CONSTRUCT' | 'LIFE',
      targetId,
      targetPlayerId: confirmedContext.targetPlayerId!,
      playerId: attackerMatch.playerId,
      eventId: `${next.id}:${next.gameEvents?.length ?? 0}:ATTACK_TARGET_CONFIRMED:${confirmedContext.attackerInstanceId}:${targetId}`
    }]);
  }

  const logs: string[] = [];
  if (confirmedContext.targetType === 'AVATAR' && confirmedContext.targetPlayerId && confirmedContext.targetInstanceId) {
    const targetAvatar = next.players[confirmedContext.targetPlayerId]?.avatarZone.find(
      card => card.instanceId === confirmedContext.targetInstanceId
    );
    if (targetAvatar) {
      const targetedRes = executeCardAbility(next, confirmedContext.targetPlayerId, targetAvatar, 'ON_TARGETED');
      next = targetedRes.state;
      logs.push(...targetedRes.logs);
    }
  }

  next = abortCombatIfParticipantsMissing(next);
  return { ok: true, state: next, logs, redirected, aborted: !next.battleContext };
}

/**
 * Rule Book 3.2 p.22 — Attack Step 4:
 * Compute Net POWER (POWER สุทธิ) for the attacking Avatar and confirmed target.
 */
export function computeBattleNetPowerStep4(
  state: GameState
): {
  ok: true;
  state: GameState;
  attackerPower: number;
  defenderPower: number;
  isCombat: boolean;
  aborted: boolean;
} | { ok: false; state: GameState; reason: string } {
  const guarded = abortCombatIfParticipantsMissing(state);
  const context = guarded.battleContext;
  if (!context) {
    return { ok: true, state: guarded, attackerPower: 0, defenderPower: 0, isCombat: false, aborted: true };
  }
  if (context.targetType === 'PENDING' || !context.targetPlayerId) {
    return { ok: false, state: guarded, reason: 'ต้องยืนยันเป้าหมายการโจมตีก่อนคำนวณ POWER สุทธิ' };
  }
  const attackerMatch = findAvatar(guarded, context.attackerInstanceId);
  if (!attackerMatch) {
    const aborted = abortCombatIfParticipantsMissing(guarded);
    return { ok: true, state: aborted, attackerPower: 0, defenderPower: 0, isCombat: false, aborted: true };
  }

  const attackerPower = battlePower(context.snapshotPower, attackerMatch.avatar);
  let defenderPower = 0;
  if (context.targetType === 'AVATAR' && context.targetInstanceId) {
    const defender = guarded.players[context.targetPlayerId]?.avatarZone.find(c => c.instanceId === context.targetInstanceId);
    defenderPower = defender ? calculateNetPower(defender) : 0;
  } else if (context.targetType === 'CONSTRUCT' && context.targetInstanceId) {
    const construct = guarded.players[context.targetPlayerId]?.constructZone.find(c => c.instanceId === context.targetInstanceId);
    defenderPower = construct ? calculateNetPower(construct) : 0;
  }

  const next: GameState = {
    ...guarded,
    battleContext: {
      ...context,
      step: 4,
      computedAttackerPower: attackerPower,
      computedDefenderPower: defenderPower
    }
  };
  return {
    ok: true,
    state: next,
    attackerPower,
    defenderPower,
    isCombat: context.targetType === 'AVATAR',
    aborted: false
  };
}

/**
 * Rule Book 3.2 pp.23 & 25 — Combat Step (ช่วงต่อสู้):
 * Avatar vs. Avatar ONLY (Construct & LIFE attacks are NOT combat).
 * Opens Combat Reaction Window with Opponent priority FIRST, then Turn Player.
 */
export function enterCombatStep5(
  state: GameState,
  options?: { forceOpenWindow?: boolean }
): { ok: true; state: GameState; isCombat: boolean; windowOpened: boolean; aborted: boolean } | { ok: false; state: GameState; reason: string } {
  const guarded = abortCombatIfParticipantsMissing(state);
  const context = guarded.battleContext;
  if (!context) {
    return { ok: true, state: guarded, isCombat: false, windowOpened: false, aborted: true };
  }
  if (context.targetType === 'PENDING' || !context.targetPlayerId) {
    return { ok: false, state: guarded, reason: 'ยังไม่ได้ยืนยันเป้าหมายการโจมตี' };
  }
  // Rule Book 3.2 pp.23 & 25: Construct & LIFE attacks are NOT combat!
  if (context.targetType !== 'AVATAR' || !context.targetInstanceId) {
    return { ok: true, state: guarded, isCombat: false, windowOpened: false, aborted: false };
  }

  const attackerMatch = findAvatar(guarded, context.attackerInstanceId);
  const defender = guarded.players[context.targetPlayerId]?.avatarZone.find(c => c.instanceId === context.targetInstanceId);
  if (!attackerMatch || !defender) {
    const aborted = abortCombatIfParticipantsMissing(guarded);
    return { ok: true, state: aborted, isCombat: false, windowOpened: false, aborted: true };
  }

  const staged: GameState = {
    ...guarded,
    battleContext: {
      ...context,
      step: 5
    }
  };

  const withWindow = openReactionWindow(
    staged,
    {
      type: 'COMBAT_STARTED',
      actorId: attackerMatch.playerId,
      sourceInstanceId: attackerMatch.avatar.instanceId,
      sourceCardName: attackerMatch.avatar.card.name,
      targetInstanceId: defender.instanceId,
      targetCardName: defender.card.name
    },
    {
      type: 'RESOLVE_COMBAT',
      actorId: attackerMatch.playerId,
      sourceCard: attackerMatch.avatar,
      targetPlayerId: context.targetPlayerId,
      targetAvatarId: defender.instanceId
    },
    options?.forceOpenWindow ? { forceOpen: true } : undefined
  );

  return {
    ok: true,
    state: withWindow,
    isCombat: true,
    windowOpened: withWindow !== staged && !!withWindow.reactionWindow,
    aborted: false
  };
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

export function battlePower(snapshotPower: number, attacker: CardInstance): number {
  // Layer 4 combat modifiers evaluate chronologically (matching layers.ts),
  // so a Step 2 base POWER reset followed by a Step 3 modifier stacks cleanly.
  const layerFour = attacker.layerModifiers
    .filter(modifier => modifier.layer === 4)
    .reduce((power, modifier) => applyPowerModifierForAvatar(attacker, power, modifier), snapshotPower);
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
    const closed = transferLayerFourModifiers(expireModifiersAt(recomputeContinuousEffects(state), 'END_OF_BATTLE'));
    const { battleContext: _battleContext, ...closedState } = closed;
    return { ok: true, state: closedState, events: ['The attacking Avatar left the field; the declared attack ended.'] };
  }
  if (context.targetType === 'PENDING') return { ok: false, state, events: [], reason: 'The declared attack still needs a confirmed target' };
  const attackerPlayerId = attacker.controllerId;
  const target: AttackTarget = context.targetType === 'LIFE'
    ? { type: 'LIFE', playerId: context.targetPlayerId! }
    : { type: context.targetType, playerId: context.targetPlayerId!, instanceId: context.targetInstanceId ?? '' };
  const redirected = context.humanShieldResolved
    ? { state, target, redirected: !!context.redirectedByShield }
    : applyHumanShieldRedirect(state, target);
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
  if (redirected.redirected && redirected.target.type === 'AVATAR') {
    next = applyCombatEngagementTriggers(next);
  }
  const redirectedTarget = redirected.target;
  const currentAttacker = findAvatar(next, context.attackerInstanceId)?.avatar ?? attacker;
  const resolvedTarget = redirectedTarget.type === 'AVATAR'
    ? next.players[targetPlayerId]?.avatarZone.find(card => card.instanceId === redirectedTarget.instanceId)
    : redirectedTarget.type === 'CONSTRUCT'
      ? next.players[targetPlayerId]?.constructZone.find(card => card.instanceId === redirectedTarget.instanceId)
      : undefined;
  if (redirectedTarget.type !== 'LIFE' && (!resolvedTarget || resolvedTarget.controllerId !== targetPlayerId)) {
    next = transferLayerFourModifiers(expireModifiersAt(next, 'END_OF_BATTLE'));
    const { battleContext: _battleContext, ...closed } = next;
    return { ok: true, state: closed, events: ['The declared attack ended because its target left the field.'] };
  }

  const attackPower = battlePower(context.snapshotPower, currentAttacker);
  const eventIdBase = `${state.id}:${state.gameEvents?.length ?? 0}:battle:${context.attackerInstanceId}:${context.targetInstanceId ?? 'LIFE'}`;
  const logs: string[] = [];
  let destroyedAttacker = false;
  let destroyedDefender = false;
  const destroyedDefenders: CardInstance[] = [];
  const attackerWasBlanked = isCardAbilitiesBlanked(currentAttacker, next.turnNumber);
  const defenderWasBlanked = resolvedTarget ? isCardAbilitiesBlanked(resolvedTarget, next.turnNumber) : false;
  const battleAllOpponentAvatarsActive = Boolean(
    !attackerWasBlanked &&
    (currentAttacker.grantedBattleAllOpponentAvatarsUntilTurnNumber ?? -1) >= next.turnNumber &&
    (next.players[targetPlayerId]?.avatarZone.length ?? 0) > 0
  );
  const isAvatarCombat = battleAllOpponentAvatarsActive || (redirected.target.type === 'AVATAR' && Boolean(resolvedTarget));

  if (battleAllOpponentAvatarsActive) {
    const allOpponentAvatars = [...(next.players[targetPlayerId]?.avatarZone ?? [])];
    logs.push(`${currentAttacker.card.name}: ต่อสู้กับ Avatar บน Avatar Zone ฝ่ายตรงข้ามทุกใบพร้อมกัน (${allOpponentAvatars.length} ใบ)`);
    let attackerDefeatedBy: CardInstance | undefined;
    const defeatedDefenders: CardInstance[] = [];
    for (const oppAvatar of allOpponentAvatars) {
      const combat = resolveAvatarCombat(currentAttacker, oppAvatar, attackPower, next.turnNumber);
      logs.push(...combat.events);
      if (combat.attackerDestroyed && !attackerDefeatedBy) {
        attackerDefeatedBy = oppAvatar;
      }
      if (combat.defenderDestroyed) {
        defeatedDefenders.push(oppAvatar);
      }
    }
    const defeated: Array<{ avatar: CardInstance; isAttacker: boolean; destroyerCard: CardInstance }> = [
      ...(attackerDefeatedBy ? [{ avatar: currentAttacker, isAttacker: true, destroyerCard: attackerDefeatedBy }] : []),
      ...defeatedDefenders.map(av => ({ avatar: av, isAttacker: false, destroyerCard: currentAttacker }))
    ];
    for (const entry of defeated) {
      const destroyerActorId = entry.isAttacker ? targetPlayerId : attackerPlayerId;
      const moved = moveCardBetweenZones(next, {
        instanceId: entry.avatar.instanceId,
        actorId: destroyerActorId,
        destination: 'hell',
        destinationPlayerId: getOriginalOwnerId(entry.avatar),
        effectMove: true,
        cause: 'COMBAT',
        sourceCardName: entry.destroyerCard.nameOverride ?? entry.destroyerCard.card.name,
        preventionContext: { attackerPower: attackPower }
      });
      if (!moved.ok) return { ok: false, state, events: [], reason: moved.reason };
      next = moved.state;
      const wasDestroyed = moved.state.players[getOriginalOwnerId(entry.avatar)]?.hell.some(
        card => card.instanceId === entry.avatar.instanceId
      ) ?? false;
      if (!wasDestroyed) continue;
      if (entry.isAttacker) {
        destroyedAttacker = true;
      } else {
        destroyedDefender = true;
        destroyedDefenders.push(entry.avatar);
      }
    }
  } else if (redirected.target.type === 'CONSTRUCT' && resolvedTarget) {
    const constructPower = calculateNetPower(resolvedTarget);
    if (attackPower > constructPower) {
      const moved = moveCardBetweenZones(next, {
        instanceId: resolvedTarget.instanceId,
        actorId: attackerPlayerId,
        destination: 'hell',
        destinationPlayerId: getOriginalOwnerId(resolvedTarget),
        effectMove: true,
        cause: 'COMBAT',
        preventionContext: { attackerPower: attackPower }
      });
      if (!moved.ok) return { ok: false, state, events: [], reason: moved.reason };
      next = moved.state;
      const wasDestroyed = moved.state.players[getOriginalOwnerId(resolvedTarget)]?.hell.some(
        card => card.instanceId === resolvedTarget.instanceId
      ) ?? false;
      if (wasDestroyed) destroyedDefender = true;
      logs.push(wasDestroyed
        ? `${resolvedTarget.card.name} (POWER ${constructPower}) was destroyed by ${currentAttacker.card.name} (POWER ${attackPower}).`
        : `${resolvedTarget.card.name} was protected from destruction.`);
    } else {
      logs.push(
        `ต่อยปูนขำๆ: ${currentAttacker.card.name} (POWER ${attackPower}) did not exceed ${resolvedTarget.card.name} (POWER ${constructPower}); neither card was destroyed.`
      );
    }
  } else if (redirected.target.type === 'AVATAR' && resolvedTarget) {
    const combat = resolveAvatarCombat(currentAttacker, resolvedTarget, attackPower, next.turnNumber);
    logs.push(...combat.events);
    const defeated = [
      ...(combat.attackerDestroyed ? [currentAttacker] : []),
      ...(combat.defenderDestroyed ? [resolvedTarget] : [])
    ];
    const orderedDefeats = defeated.sort((a, b) =>
      Number(a.controllerId !== attackerPlayerId) - Number(b.controllerId !== attackerPlayerId)
    );
    for (const avatar of orderedDefeats) {
      const isAttackerDefeated = avatar.instanceId === currentAttacker.instanceId;
      const destroyerActorId = isAttackerDefeated ? targetPlayerId : attackerPlayerId;
      const destroyerCard = isAttackerDefeated ? resolvedTarget : currentAttacker;
      const moved = moveCardBetweenZones(next, {
        instanceId: avatar.instanceId,
        actorId: destroyerActorId,
        destination: 'hell',
        destinationPlayerId: getOriginalOwnerId(avatar),
        effectMove: true,
        cause: 'COMBAT',
        sourceCardName: destroyerCard.nameOverride ?? destroyerCard.card.name,
        // "สว นาโนแมชชีน": printed shields match on the attacking Avatar's POWER.
        preventionContext: { attackerPower: attackPower }
      });
      if (!moved.ok) return { ok: false, state, events: [], reason: moved.reason };
      next = moved.state;
      const wasDestroyed = moved.state.players[getOriginalOwnerId(avatar)]?.hell.some(card => card.instanceId === avatar.instanceId) ?? false;
      if (!wasDestroyed) continue;
      if (avatar.instanceId === currentAttacker.instanceId) destroyedAttacker = true;
      if (avatar.instanceId === resolvedTarget.instanceId) {
        destroyedDefender = true;
        destroyedDefenders.push(resolvedTarget);
      }
    }
  } else {
    const defender = structuredClone(next.players[targetPlayerId]);
    const suppressLifeEffect =
      !attackerWasBlanked &&
      (currentAttacker.suppressLifeEffectOnAttackUntilTurnNumber ?? -1) >= next.turnNumber;
    const lifeHitCount =
      !attackerWasBlanked &&
      (currentAttacker.doubleLifeDamageUntilTurnNumber ?? -1) >= next.turnNumber
        ? 2
        : 1;
    let totalDamageDealt = 0;
    let lethalHit = false;
    for (let hit = 0; hit < lifeHitCount; hit += 1) {
      const lifeResult = attackLifeZone(
        { ...currentAttacker, card: { ...currentAttacker.card, power: attackPower }, layerModifiers: [] },
        defender
      );
      logs.push(lifeResult.event);
      if (!lifeResult.damageDealt) {
        // BT06-002 ("เมื่อ Avatar ใบนี้ โจมตี LIFE Card สำเร็จ จะทำความเสียหายต่อ LIFE Card 2 ใบ"):
        // if the LIFE attack did not succeed (0 POWER or Damage Shield prevented it), do not apply a 2nd hit.
        break;
      }
      totalDamageDealt += 1;
      if (lifeResult.revealedCardId) {
        if (suppressLifeEffect) {
          logs.push(`${currentAttacker.card.name}: ความสามารถของ LIFE Card ที่ถูกหงายจากการโจมตีนี้ไม่ทำงาน`);
        } else {
          defender.pendingLifeEffects = [...(defender.pendingLifeEffects ?? []), lifeResult.revealedCardId];
        }
      }
      if (lifeResult.isGameOver) {
        lethalHit = true;
        break;
      }
    }
    next = {
      ...next,
      players: { ...next.players, [targetPlayerId]: defender },
      ...(lethalHit && !next.winnerId && next.mode === 'DUEL' ? { winnerId: attackerPlayerId } : {})
    };
    if (totalDamageDealt > 0) {
      const damageEvents = Array.from({ length: totalDamageDealt }, (_, idx) => {
        const suffix = idx === 0 ? '' : `:${idx + 1}`;
        return [
          { type: 'DAMAGE_DEALT' as const, amount: 1, sourceId: currentAttacker.instanceId, targetPlayerId, actorId: attackerPlayerId, eventId: `${eventIdBase}:damage-dealt${suffix}` },
          { type: 'DAMAGE_TAKEN' as const, amount: 1, sourceId: currentAttacker.instanceId, targetPlayerId, actorId: attackerPlayerId, eventId: `${eventIdBase}:damage-taken${suffix}` }
        ];
      }).flat();
      next = appendGameEvents(next, damageEvents);
    }
  }

  if (!destroyedAttacker) {
    for (const helperId of context.unityHelpers) {
      const helper = findCardInState(next, helperId);
      const survivingAttacker = findCardInState(next, currentAttacker.instanceId);
      if (!helper || !survivingAttacker || !avatarHasKeyword(helper, 'แทงหลัง', next.turnNumber) || !backstabPenalty(survivingAttacker, helper)) continue;
      const moved = moveCardBetweenZones(next, {
        instanceId: currentAttacker.instanceId, actorId: attackerPlayerId, destination: 'hell',
        destinationPlayerId: getOriginalOwnerId(survivingAttacker), effectMove: true, cause: 'EFFECT',
        sourceCardName: helper.nameOverride ?? helper.card.name
      });
      if (!moved.ok) return { ok: false, state, events: [], reason: moved.reason };
      next = moved.state;
      destroyedAttacker = next.players[getOriginalOwnerId(survivingAttacker)]?.hell.some(card => card.instanceId === currentAttacker.instanceId) ?? false;
      if (destroyedAttacker) logs.push(`${currentAttacker.card.name} was destroyed by Backstab.`);
      break;
    }
  }

  // "กระบองแสง คทาวุธ" (BT05-065): wake attacker when it destroyed an opponent Avatar
  // and the opponent still controls at least 1 Avatar (respecting ready suppression).
  // Rule Book p.23: attacking a Construct does not count as combat.
  if (isAvatarCombat && destroyedDefender && !destroyedAttacker) {
    const survivingAttacker = findAvatar(next, currentAttacker.instanceId)?.avatar;
    const oppStillHasAvatar = (next.players[targetPlayerId]?.avatarZone.length ?? 0) > 0;
    const suppressed = survivingAttacker?.readySuppressTurn !== undefined && survivingAttacker.readySuppressTurn >= next.turnNumber;
    if (survivingAttacker && oppStillHasAvatar && !suppressed && hasBt05065WakeOnDestroy(survivingAttacker, next.turnNumber)) {
      const attackerOwner = next.players[attackerPlayerId];
      if (attackerOwner) {
        next = {
          ...next,
          players: {
            ...next.players,
            [attackerPlayerId]: {
              ...attackerOwner,
              avatarZone: attackerOwner.avatarZone.map(item =>
                item.instanceId === survivingAttacker.instanceId ? { ...item, isRested: false } : item
              )
            }
          }
        };
        logs.push(`${survivingAttacker.card.name}: เปลี่ยนเป็นสภาพตื่นจากผลของ กระบองแสง คทาวุธ`);
      }
    }
  }

  // "เท่ระเบิด !!!!" (BT06-056): after attacking with +5 POWER, destroy the equipped Avatar.
  if (!destroyedAttacker) {
    const survivingAttacker = findAvatar(next, currentAttacker.instanceId)?.avatar;
    const equippedBt06056 = survivingAttacker?.attachedInstances.some(att =>
      att.card.type === 'Magic' && att.card.subtype === 'Modification' &&
      (att.card.printId === 'BT06-056' || /POWER\s*\+\s*5\s*จนจบการต่อสู้\s*หลังจากนั้นทำลาย\s*Avatar\s*ที่สวมใส่/.test(att.card.mainEffect ?? ''))
    );
    if (survivingAttacker && equippedBt06056) {
      const moved = moveCardBetweenZones(next, {
        instanceId: survivingAttacker.instanceId,
        actorId: attackerPlayerId,
        destination: 'hell',
        destinationPlayerId: getOriginalOwnerId(survivingAttacker),
        effectMove: true,
        cause: 'EFFECT',
        sourceCardName: 'เท่ระเบิด !!!!'
      });
      if (moved.ok) {
        next = moved.state;
        destroyedAttacker = true;
        logs.push(`เท่ระเบิด !!!!: ทำลาย "${survivingAttacker.card.name}" หลังจบการต่อสู้`);
      }
    }
  }

  // "สวีนนีย์ มนุษย์ดาว R18" (BT06-014): after destroying an opponent Avatar in combat
  // and sending it to Hell, relocate that Avatar to winner's Magic Zone as
  // "ข้ารับใช้ของ มนุษย์ดาว R18" ({symbol เอเลี่ยน}).
  if (redirected.target.type === 'AVATAR' && resolvedTarget) {
    const capturePairs = [
      { winner: currentAttacker, winnerWasBlanked: attackerWasBlanked, loser: resolvedTarget, loserDestroyed: destroyedDefender },
      { winner: resolvedTarget, winnerWasBlanked: defenderWasBlanked, loser: currentAttacker, loserDestroyed: destroyedAttacker }
    ];
    for (const pair of capturePairs) {
      if (!pair.loserDestroyed || pair.winnerWasBlanked || !isBt06014(pair.winner)) continue;
      const loserOwnerId = getOriginalOwnerId(pair.loser);
      const loserInHell = next.players[loserOwnerId]?.hell.some(card => card.instanceId === pair.loser.instanceId);
      if (!loserInHell) continue;
      const winnerControllerId = pair.winner.controllerId;
      const moved = moveCardBetweenZones(next, {
        instanceId: pair.loser.instanceId,
        actorId: winnerControllerId,
        destination: 'magicZone',
        destinationPlayerId: winnerControllerId,
        effectMove: true
      });
      if (!moved.ok) continue;
      const winnerPlayer = moved.state.players[winnerControllerId];
      if (!winnerPlayer) continue;
      next = {
        ...moved.state,
        players: {
          ...moved.state.players,
          [winnerControllerId]: {
            ...winnerPlayer,
            magicZone: winnerPlayer.magicZone.map(item =>
              item.instanceId === pair.loser.instanceId
                ? {
                  ...item,
                  isFaceUp: true,
                  isRested: false,
                  layerModifiers: [],
                  abilitiesBlankedUntilTurnNumber: undefined,
                  nameOverride: 'ข้ารับใช้ของ มนุษย์ดาว R18',
                  symbolOverride: 'เอเลี่ยน'
                }
                : item
            )
          }
        }
      };
      next = appendGameEvents(next, [{
        type: 'CONTROL_CHANGED',
        instanceId: pair.loser.instanceId,
        ownerId: pair.loser.ownerId,
        originalOwnerId: loserOwnerId,
        previousControllerId: pair.loser.controllerId,
        controllerId: winnerControllerId,
        actorId: winnerControllerId,
        eventId: `${eventIdBase}:bt06-014-capture:${pair.loser.instanceId}`
      }]);
      logs.push(`${pair.winner.card.name}: นำ "${pair.loser.card.name}" มาไว้ที่ Magic Zone เป็น "ข้ารับใช้ของ มนุษย์ดาว R18"`);
    }
  }

  // "ทะลุบ้านทะลุโกศ" (BT09-061): if the watched Avatar destroyed an opponent Avatar in
  // combat, reveal the opponent's top face-down LIFE card.
  if (isAvatarCombat) {
    for (const watcher of context.battleWinLifeFlipWatchers ?? []) {
      const wonCombat =
        (watcher.watchedAvatarId === currentAttacker.instanceId && destroyedDefender) ||
        (watcher.watchedAvatarId === resolvedTarget?.instanceId && destroyedAttacker);
      if (!wonCombat) continue;
      const oppPlayerId = watcher.targetPlayerId ||
        (watcher.watchedAvatarId === currentAttacker.instanceId ? redirected.target.playerId : attackerMatch.playerId);
      const opp = next.players[oppPlayerId];
    if (!opp) continue;
    const topIndex = opp.lifeDeck.findIndex(card => !card.isFaceUp);
    if (topIndex === -1) continue;
    const topLife = opp.lifeDeck[topIndex];
    const updatedLifeDeck = opp.lifeDeck.map((card, index) =>
      index === topIndex ? { ...card, isFaceUp: true } : card
    );
    const allFaceUp = updatedLifeDeck.every(card => card.isFaceUp);
    const triggersNextMain = !/ถูกหงายจากการโจมตี/.test(topLife.card.mainEffect ?? '');
    next = {
      ...next,
      players: {
        ...next.players,
        [watcher.targetPlayerId]: {
          ...opp,
          lifeDeck: updatedLifeDeck,
          isCritical: opp.isCritical || allFaceUp,
          ...(triggersNextMain
            ? { pendingLifeEffects: [...(opp.pendingLifeEffects ?? []), topLife.instanceId] }
            : {})
        }
      }
    };
    next = appendGameEvents(next, [{
      type: 'LIFE_REVEALED',
      instanceId: topLife.instanceId,
      playerId: watcher.targetPlayerId,
      actorId: watcher.controllerId,
      eventId: `${eventIdBase}:bt09-061-life:${topLife.instanceId}`
    }]);
    logs.push(`ทะลุบ้านทะลุโกศ: หงาย LIFE Card ใบบนสุดของ ${opp.name} 1 ใบ`);
    }
  }

  // "แบงค์ผู้พิชิต" (BT06-022): >= 7 distinct-named "แบงค์" Avatars in controller's Hell:
  // when this Avatar destroys an opponent's Avatar in battle, flip 1 opponent LIFE card face-up.
  if (isAvatarCombat && destroyedDefender && !attackerWasBlanked) {
    const isBt06022 = currentAttacker.card.printId === 'BT06-022' ||
      /7\s*ชื่อ\s*อัตโนมัติ\s*เมื่อ\s*Avatar\s*ใบนี้\s*ทำลาย\s*Avatar\s*ของฝ่ายตรงข้ามจากการต่อสู้สำเร็จ\s*:\s*หงาย\s*LIFE Card\s*ฝ่ายตรงข้าม\s*1\s*ใบ/.test(currentAttacker.card.mainEffect ?? '');
    const distinctBankCount = countDistinctNamedAvatarsInHell(state, attackerPlayerId, 'แบงค์');
    if (isBt06022 && distinctBankCount >= 7) {
      const opp = next.players[targetPlayerId];
      const topIndex = opp ? opp.lifeDeck.findIndex(card => !card.isFaceUp) : -1;
      if (opp && topIndex !== -1) {
        const topLife = opp.lifeDeck[topIndex];
        const updatedLifeDeck = opp.lifeDeck.map((card, index) =>
          index === topIndex ? { ...card, isFaceUp: true } : card
        );
        const allFaceUp = updatedLifeDeck.every(card => card.isFaceUp);
        const triggersNextMain = !/ถูกหงายจากการโจมตี/.test(topLife.card.mainEffect ?? '');
        next = {
          ...next,
          players: {
            ...next.players,
            [targetPlayerId]: {
              ...opp,
              lifeDeck: updatedLifeDeck,
              isCritical: opp.isCritical || allFaceUp,
              ...(triggersNextMain
                ? { pendingLifeEffects: [...(opp.pendingLifeEffects ?? []), topLife.instanceId] }
                : {})
            }
          }
        };
        next = appendGameEvents(next, [{
          type: 'LIFE_REVEALED',
          instanceId: topLife.instanceId,
          playerId: targetPlayerId,
          actorId: attackerPlayerId,
          eventId: `${eventIdBase}:bt06-022-life:${topLife.instanceId}`
        }]);
        logs.push(`${currentAttacker.card.name} (7 ชื่อ): ทำลาย Avatar จากการต่อสู้สำเร็จ — หงาย LIFE Card ของ ${opp.name} 1 ใบ`);
      }
    }
  }

  // "อนันต์ ราชาแห่งนาค" (BT06-004, UR/SCR):
  // อัตโนมัติ เมื่อ Avatar ใบนี้ โจมตี และทำลาย Avatar ฝ่ายตรงข้ามสำเร็จจากการต่อสู้ : ฝ่ายตรงข้าม หงาย LIFE Card 1 ใบ
  if (isAvatarCombat && destroyedDefenders.length > 0 && !attackerWasBlanked) {
    const isBt06004 =
      currentAttacker.card.printId === 'BT06-004' ||
      currentAttacker.card.printId.startsWith('BT06-004-') ||
      /เมื่อ\s*Avatar\s*ใบนี้\s*โจมตี\s*และทำลาย\s*Avatar\s*ฝ่ายตรงข้ามสำเร็จจากการต่อสู้\s*:\s*ฝ่ายตรงข้าม\s*หงาย\s*LIFE Card\s*1\s*ใบ/.test(currentAttacker.card.mainEffect ?? '');
    if (isBt06004) {
      for (let killIdx = 0; killIdx < destroyedDefenders.length; killIdx += 1) {
        const opp = next.players[targetPlayerId];
        const topIndex = opp ? opp.lifeDeck.findIndex(card => !card.isFaceUp) : -1;
        if (!opp || topIndex === -1) break;
        const topLife = opp.lifeDeck[topIndex];
        const updatedLifeDeck = opp.lifeDeck.map((card, index) =>
          index === topIndex ? { ...card, isFaceUp: true } : card
        );
        const allFaceUp = updatedLifeDeck.every(card => card.isFaceUp);
        const triggersNextMain = !/ถูกหงายจากการโจมตี/.test(topLife.card.mainEffect ?? '');
        next = {
          ...next,
          players: {
            ...next.players,
            [targetPlayerId]: {
              ...opp,
              lifeDeck: updatedLifeDeck,
              isCritical: opp.isCritical || allFaceUp,
              ...(triggersNextMain
                ? { pendingLifeEffects: [...(opp.pendingLifeEffects ?? []), topLife.instanceId] }
                : {})
            }
          }
        };
        next = appendGameEvents(next, [{
          type: 'LIFE_REVEALED',
          instanceId: topLife.instanceId,
          playerId: targetPlayerId,
          actorId: attackerPlayerId,
          eventId: `${eventIdBase}:bt06-004-life:${killIdx}:${topLife.instanceId}`
        }]);
        logs.push(`${currentAttacker.card.name}: โจมตีและทำลาย Avatar จากการต่อสู้สำเร็จ — ${opp.name} หงาย LIFE Card 1 ใบ`);
      }
    }
  }

  // KD04-001 ("ราชันย์หุ่นนักรบผู้กล้า : คริติคอล ไมเกรน") Option 2:
  // Granted until EOT: "อัตโนมัติ เมื่อ Avatar ใบนี้ทำลาย Avatar ฝ่ายตรงข้ามจากการต่อสู้ : ทำความเสียหายต่อ LIFE Card ฝ่ายตรงข้าม 1 ครั้ง"
  const applyGrantedBattleKillLifeDamage = (
    currentState: GameState,
    killer: CardInstance,
    killerControllerId: string,
    victimPlayerId: string,
    suffix: string
  ): GameState => {
    let updated = currentState;
    const victim = updated.players[victimPlayerId];
    if (!victim) return updated;
    const topIndex = victim.lifeDeck.findIndex(card => !card.isFaceUp);
    if (topIndex === -1) {
      // All LIFE cards were already face-up → 1 LIFE damage is lethal!
      updated = appendGameEvents(updated, [
        { type: 'DAMAGE_DEALT', amount: 1, sourceId: killer.instanceId, targetPlayerId: victimPlayerId, actorId: killerControllerId, eventId: `${eventIdBase}:kd04-001-dmg-dealt:${suffix}` },
        { type: 'DAMAGE_TAKEN', amount: 1, sourceId: killer.instanceId, targetPlayerId: victimPlayerId, actorId: killerControllerId, eventId: `${eventIdBase}:kd04-001-dmg-taken:${suffix}` }
      ]);
      if (!updated.winnerId && updated.mode === 'DUEL') {
        updated = { ...updated, winnerId: killerControllerId };
      }
      logs.push(`${killer.card.name}: ทำลาย Avatar จากการต่อสู้ → ทำความเสียหายต่อ LIFE Card ของ ${victim.name} (LIFE หงายครบแล้ว — ปิดเกม!)`);
      return updated;
    }
    const topLife = victim.lifeDeck[topIndex];
    const updatedLifeDeck = victim.lifeDeck.map((card, idx) => (idx === topIndex ? { ...card, isFaceUp: true } : card));
    const allFaceUp = updatedLifeDeck.every(card => card.isFaceUp);
    const triggersNextMain = !/ถูกหงายจากการโจมตี/.test(topLife.card.mainEffect ?? '');
    updated = {
      ...updated,
      players: {
        ...updated.players,
        [victimPlayerId]: {
          ...victim,
          lifeDeck: updatedLifeDeck,
          isCritical: victim.isCritical || allFaceUp,
          ...(triggersNextMain
            ? { pendingLifeEffects: [...(victim.pendingLifeEffects ?? []), topLife.instanceId] }
            : {})
        }
      }
    };
    updated = appendGameEvents(updated, [
      { type: 'LIFE_REVEALED', instanceId: topLife.instanceId, playerId: victimPlayerId, actorId: killerControllerId, eventId: `${eventIdBase}:kd04-001-life:${suffix}:${topLife.instanceId}` },
      { type: 'DAMAGE_DEALT', amount: 1, sourceId: killer.instanceId, targetPlayerId: victimPlayerId, actorId: killerControllerId, eventId: `${eventIdBase}:kd04-001-dmg-dealt:${suffix}` },
      { type: 'DAMAGE_TAKEN', amount: 1, sourceId: killer.instanceId, targetPlayerId: victimPlayerId, actorId: killerControllerId, eventId: `${eventIdBase}:kd04-001-dmg-taken:${suffix}` }
    ]);
    logs.push(`${killer.card.name}: ทำลาย Avatar จากการต่อสู้ → ทำความเสียหายต่อ LIFE Card ของ ${victim.name} 1 ครั้ง`);
    return updated;
  };

  const recordBattleKillSymbols = (currentState: GameState, killer: CardInstance, killerControllerId: string): GameState => {
    const killerPlayer = currentState.players[killerControllerId];
    if (!killerPlayer) return currentState;
    const rawSym = calculateEffectiveSymbol(killer) ?? killer.card.symbol ?? '';
    const tokens = rawSym
      .split(/[\s,/]+/)
      .map(s => s.trim())
      .filter(Boolean);
    if (tokens.length === 0) return currentState;
    const merged = Array.from(new Set([...(killerPlayer.battleDestroyedOpponentAvatarSymbolsThisTurn ?? []), ...tokens]));
    return {
      ...currentState,
      players: {
        ...currentState.players,
        [killerControllerId]: {
          ...killerPlayer,
          battleDestroyedOpponentAvatarSymbolsThisTurn: merged
        }
      }
    };
  };
  if (isAvatarCombat && destroyedDefenders.length > 0) {
    next = recordBattleKillSymbols(next, currentAttacker, attackerPlayerId);
  }
  if (redirected.target.type === 'AVATAR' && resolvedTarget && destroyedAttacker) {
    next = recordBattleKillSymbols(next, resolvedTarget, targetPlayerId);
  }

  if (
    isAvatarCombat &&
    !attackerWasBlanked &&
    (currentAttacker.grantedBattleKillLifeDamageUntilTurnNumber ?? -1) >= next.turnNumber &&
    destroyedDefenders.length > 0
  ) {
    for (let i = 0; i < destroyedDefenders.length; i += 1) {
      if (next.winnerId) break;
      next = applyGrantedBattleKillLifeDamage(next, currentAttacker, attackerPlayerId, targetPlayerId, `atk-${i}`);
    }
  }
  if (
    redirected.target.type === 'AVATAR' &&
    resolvedTarget &&
    destroyedAttacker &&
    !defenderWasBlanked &&
    (resolvedTarget.grantedBattleKillLifeDamageUntilTurnNumber ?? -1) >= next.turnNumber &&
    !next.winnerId
  ) {
    next = applyGrantedBattleKillLifeDamage(next, resolvedTarget, targetPlayerId, attackerPlayerId, 'def');
  }

  // BT12-042 ("เกดุ ฮีโร่วัยเยาว์"):
  // "อัตโนมัติ เมื่อ Avatar ใบนี้ ทำลาย Avatar ฝ่ายตรงข้ามจากการต่อสู้สำเร็จ เนรเทศ หนึ่งเดียวเพื่อทุกอย่าง ที่การ์ดใบนี้สวมใส่อยู่ : ทำดาเมจใส่ LIFE Card Zone ฝ่ายตรงข้าม 3 ครั้ง"
  const applyBt12042BattleKillTrigger = (
    currentState: GameState,
    killerInstanceId: string,
    killerControllerId: string,
    victimPlayerId: string,
    killerWasBlanked: boolean,
    suffix: string
  ): GameState => {
    if (killerWasBlanked || currentState.winnerId) return currentState;
    const liveKiller = currentState.players[killerControllerId]?.avatarZone.find(av => av.instanceId === killerInstanceId);
    if (!liveKiller || isCardAbilitiesBlanked(liveKiller, currentState.turnNumber)) return currentState;
    const isBt12042 =
      liveKiller.card.printId === 'BT12-042' ||
      /เนรเทศ\s*หนึ่งเดียวเพื่อทุกอย่าง\s*ที่การ์ดใบนี้สวมใส่อยู่\s*:\s*ทำดาเมจใส่\s*LIFE Card Zone\s*ฝ่ายตรงข้าม\s*3\s*ครั้ง/.test(liveKiller.card.mainEffect ?? '');
    if (!isBt12042) return currentState;
    const oneForAll = liveKiller.attachedInstances.find(att =>
      att.card.printId === 'BT11-068' || (att.nameOverride ?? att.card.name).trim() === 'หนึ่งเดียวเพื่อทุกอย่าง'
    );
    if (!oneForAll) return currentState;

    const ownerId = getOriginalOwnerId(oneForAll);
    const killerPlayer = currentState.players[killerControllerId];
    const ownerPlayer = currentState.players[ownerId];
    if (!killerPlayer || !ownerPlayer) return currentState;

    const detachedOneForAll: CardInstance = {
      ...oneForAll,
      controllerId: ownerId,
      isRested: false,
      isFaceUp: true,
      layerModifiers: [],
      attachedInstances: [],
      oneForAllTransfers: undefined
    };
    const updatedKillerZone = killerPlayer.avatarZone.map(av =>
      av.instanceId === liveKiller.instanceId
        ? { ...av, attachedInstances: av.attachedInstances.filter(att => att.instanceId !== oneForAll.instanceId) }
        : av
    );
    const playersAfterExile: GameState['players'] = ownerId === killerControllerId
      ? {
          ...currentState.players,
          [killerControllerId]: {
            ...killerPlayer,
            avatarZone: updatedKillerZone,
            darkDimension: [...killerPlayer.darkDimension, detachedOneForAll]
          }
        }
      : {
          ...currentState.players,
          [killerControllerId]: {
            ...killerPlayer,
            avatarZone: updatedKillerZone
          },
          [ownerId]: {
            ...ownerPlayer,
            darkDimension: [...ownerPlayer.darkDimension, detachedOneForAll]
          }
        };

    let updated: GameState = recomputeContinuousEffects({
      ...currentState,
      players: playersAfterExile
    });
    logs.push(`${liveKiller.card.name}: เนรเทศ "หนึ่งเดียวเพื่อทุกอย่าง" ที่สวมใส่อยู่ → ทำดาเมจใส่ LIFE Card Zone ฝ่ายตรงข้าม 3 ครั้ง`);
    for (let hit = 0; hit < 3; hit += 1) {
      if (updated.winnerId) break;
      updated = applyGrantedBattleKillLifeDamage(updated, liveKiller, killerControllerId, victimPlayerId, `bt12-042-${suffix}-${hit}`);
    }
    return updated;
  };

  if (isAvatarCombat && destroyedDefenders.length > 0 && !destroyedAttacker) {
    next = applyBt12042BattleKillTrigger(next, currentAttacker.instanceId, attackerPlayerId, targetPlayerId, attackerWasBlanked, 'atk');
  }
  if (redirected.target.type === 'AVATAR' && resolvedTarget && destroyedAttacker && !destroyedDefender) {
    next = applyBt12042BattleKillTrigger(next, resolvedTarget.instanceId, targetPlayerId, attackerPlayerId, defenderWasBlanked, 'def');
  }

  next = transferLayerFourModifiers(expireModifiersAt(recomputeContinuousEffects(next), 'END_OF_BATTLE'));
  const { battleContext: _battleContext, ...closedState } = next;
  let finalState = appendGameEvents(closedState, [{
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

  // BT08-059 / RM01-057 ("ดาบศักดิ์สิทธิ์ คาเรนต์"):
  // "เมื่อ Avatar ที่สวมใส่การ์ดใบนี้ทำลาย Avatar จากการต่อสู้ เลือก Magic Card บนสนาม ฝ่ายตรงข้าม 1 ใบ : ทำลายการ์ดใบนั้น"
  const hasClarentAttached = (av: CardInstance | undefined): CardInstance | undefined =>
    av?.attachedInstances.find(att =>
      !isCardAbilitiesBlanked(att, finalState.turnNumber) &&
      (att.card.printId === 'BT08-059' ||
        att.card.printId.startsWith('BT08-059-') ||
        att.card.printId === 'RM01-057' ||
        att.card.printId.startsWith('RM01-057-') ||
        /เมื่อ\s*Avatar\s*ที่สวมใส่การ์ดใบนี้ทำลาย\s*Avatar\s*จากการต่อสู้\s*เลือก\s*Magic Card\s*บนสนาม\s*ฝ่ายตรงข้าม\s*1\s*ใบ\s*:\s*ทำลายการ์ดใบนั้น/.test(att.card.mainEffect ?? ''))
    );
  const clarentWinner =
    isAvatarCombat && destroyedDefenders.length > 0 && hasClarentAttached(currentAttacker)
      ? { controllerId: attackerPlayerId, oppPlayerId: targetPlayerId, sword: hasClarentAttached(currentAttacker)! }
      : redirected.target.type === 'AVATAR' && resolvedTarget && destroyedAttacker && hasClarentAttached(resolvedTarget)
        ? { controllerId: targetPlayerId, oppPlayerId: attackerPlayerId, sword: hasClarentAttached(resolvedTarget)! }
        : null;
  if (
    clarentWinner &&
    !finalState.pendingModalChoice &&
    !finalState.pendingDestructionReplacement &&
    !finalState.pendingExitPrevention &&
    !finalState.pendingDeckChoice &&
    !finalState.pendingHellChoice &&
    !finalState.winnerId
  ) {
    const opp = finalState.players[clarentWinner.oppPlayerId];
    const oppMagics: Array<{ card: CardInstance; label: string }> = [];
    if (opp) {
      for (const mz of opp.magicZone) {
        if (mz.card.type === 'Magic') {
          oppMagics.push({ card: mz, label: `${mz.card.name} (Magic Zone)` });
        }
      }
      for (const av of opp.avatarZone) {
        for (const att of av.attachedInstances) {
          if (att.card.type === 'Magic') {
            oppMagics.push({ card: att, label: `${att.card.name} (สวมใส่บน ${av.card.name})` });
          }
        }
      }
    }
    if (finalState.landMagicZone && finalState.landMagicZone.controllerId === clarentWinner.oppPlayerId) {
      oppMagics.push({ card: finalState.landMagicZone, label: `${finalState.landMagicZone.card.name} (Land Magic Zone)` });
    }
    if (oppMagics.length > 0) {
      const nextRev = (finalState.stateRevision ?? 0) + 1;
      const optionCardIds: Record<number, string> = {};
      const options = oppMagics.map((entry, idx) => {
        const optionIndex = idx + 1;
        optionCardIds[optionIndex] = entry.card.instanceId;
        return { index: optionIndex, label: `ทำลาย "${entry.label}"`, legal: true };
      });
      finalState = {
        ...finalState,
        stateRevision: nextRev,
        pendingModalChoice: {
          kind: 'BT08_059_CLARENT_DESTROY_MAGIC',
          playerId: clarentWinner.controllerId,
          actorId: clarentWinner.controllerId,
          authorizedViewerId: clarentWinner.controllerId,
          sourceCardInstanceId: clarentWinner.sword.instanceId,
          sourceCardName: clarentWinner.sword.card.name,
          promptLabel: `${clarentWinner.sword.card.name}: เลือก Magic Card บนสนามฝ่ายตรงข้าม 1 ใบเพื่อทำลาย`,
          options,
          optionCardIds,
          expectedRevision: nextRev
        }
      };
      logs.push(`${clarentWinner.sword.card.name}: ทำลาย Avatar จากการต่อสู้ — เลือกทำลาย Magic Card บนสนามฝ่ายตรงข้าม 1 ใบ`);
    }
  }
  if (isAvatarCombat && (destroyedAttacker || destroyedDefender)) {
    const destroyedControllerIds: string[] = [];
    const destroyedAvatars: NonNullable<import('./types').ReactionTrigger['destroyedAvatars']> = [];
    if (destroyedAttacker) {
      destroyedControllerIds.push(attackerPlayerId);
      destroyedAvatars.push({
        instanceId: currentAttacker.instanceId,
        name: currentAttacker.nameOverride ?? currentAttacker.card.name,
        controllerId: attackerPlayerId,
        cost: currentAttacker.card.cost,
        isOnlyOne: currentAttacker.card.isOnlyOne
      });
    }
    if (destroyedDefenders.length > 0) {
      if (!destroyedControllerIds.includes(targetPlayerId)) {
        destroyedControllerIds.push(targetPlayerId);
      }
      for (const defeatedAvatar of destroyedDefenders) {
        destroyedAvatars.push({
          instanceId: defeatedAvatar.instanceId,
          name: defeatedAvatar.nameOverride ?? defeatedAvatar.card.name,
          controllerId: targetPlayerId,
          cost: calculateEffectiveCost(defeatedAvatar),
          isOnlyOne: defeatedAvatar.card.isOnlyOne
        });
      }
    }
    const primaryDestroyed = destroyedDefenders[0]
      ? { instanceId: destroyedDefenders[0].instanceId, name: destroyedDefenders[0].card.name }
      : { instanceId: currentAttacker.instanceId, name: currentAttacker.card.name };
    finalState = openReactionWindow(finalState, {
      type: 'AVATAR_DESTROYED_IN_BATTLE',
      actorId: attackerPlayerId,
      sourceInstanceId: currentAttacker.instanceId,
      sourceCardName: currentAttacker.card.name,
      targetInstanceId: primaryDestroyed.instanceId,
      targetCardName: primaryDestroyed.name,
      destroyedControllerIds,
      destroyedAvatars
    });
  }

  // KD04-004 ("โปรโตไมเกรน") & Reprints BT06-009 / PRMO-074:
  // Optional evolution into "หุ่นนักรบผู้กล้า : ไมเกรน" from Deck with full Modification transfer
  // when this Avatar destroys an opponent Avatar in battle and survives.
  if (isAvatarCombat && (resolvedTarget || destroyedDefenders.length > 0)) {
    const protoWinners: Array<{ card: CardInstance; controllerId: string; wasAttacking: boolean; wasBlanked: boolean }> = [];
    if (destroyedDefender && !destroyedAttacker) {
      protoWinners.push({ card: currentAttacker, controllerId: attackerPlayerId, wasAttacking: true, wasBlanked: attackerWasBlanked });
    }
    if (destroyedAttacker && !destroyedDefender && resolvedTarget) {
      protoWinners.push({ card: resolvedTarget, controllerId: targetPlayerId, wasAttacking: false, wasBlanked: defenderWasBlanked });
    }
    for (const winner of protoWinners) {
      if (winner.wasBlanked) continue;
      const liveWinner = finalState.players[winner.controllerId]?.avatarZone.find(av => av.instanceId === winner.card.instanceId);
      if (!liveWinner || isCardAbilitiesBlanked(liveWinner, finalState.turnNumber)) continue;
      const parsedWinner = parseCardText(liveWinner.card);
      const protoEffect = parsedWinner.clauses
        .flatMap(clause => clause.effects)
        .find((eff): eff is { kind: 'kd04_004_proto_migraine_evolve'; attackOnly?: boolean } =>
          eff.kind === 'kd04_004_proto_migraine_evolve'
        );
      if (!protoEffect) continue;
      if (protoEffect.attackOnly && !winner.wasAttacking) continue;
      const hasMigraineInDeck = (finalState.players[winner.controllerId]?.deck ?? []).some(isExactMigraineAvatar);
      if (!hasMigraineInDeck) continue;

      if (finalState.reactionWindow) {
        finalState = {
          ...finalState,
          reactionWindow: {
            ...finalState.reactionWindow,
            chain: [
              ...(finalState.reactionWindow.chain ?? []),
              {
                entryType: 'TRIGGER_ABILITY',
                sourceCardId: liveWinner.instanceId,
                controllerId: winner.controllerId,
                triggerId: `${liveWinner.instanceId}:kd04_004_proto_migraine_evolve`,
                effects: [{
                  kind: 'kd04_004_proto_migraine_evolve',
                  playerId: winner.controllerId,
                  sourceInstanceId: liveWinner.instanceId
                }],
                cancelled: false,
                eventId: `${eventIdBase}:ended`,
                respondedTo: {
                  ...finalState.reactionWindow.trigger,
                  targetInstanceId: liveWinner.instanceId
                }
              }
            ],
            revision: (finalState.reactionWindow.revision ?? 0) + 1
          }
        };
      } else if (!finalState.pendingModalChoice && !finalState.pendingDeckChoice && !finalState.pendingHellChoice) {
        const evolvedPrompt = resolveEffectPlan(finalState, {
          actorId: winner.controllerId,
          sourceInstanceId: liveWinner.instanceId,
          effects: [{
            kind: 'kd04_004_proto_migraine_evolve',
            playerId: winner.controllerId,
            sourceInstanceId: liveWinner.instanceId
          }]
        });
        if (evolvedPrompt.ok) {
          finalState = evolvedPrompt.state;
        }
      }
      break;
    }
  }
  // CC01-007 ("วีรบุรุษสุดซอย"):
  // "หลังจบการต่อสู้ที่ Avatar ใบนี้สั่งโจมตี นำ Avatar ใบนี้ ที่มี "กุ่ย" , "ฮอล" และ "นาย" สวมใส่อยู่ ส่งลงนรก :
  //  อัญเชิญ จุติ วีรบุรุษปากซอย จากบนมือ หรือ Deck 1 ใบ ลง Avatar Zone ฝ่ายเรา หากอัญเชิญจาก Deck ให้สับ Deck"
  if (isAvatarCombat && !destroyedAttacker && !attackerWasBlanked && !finalState.winnerId) {
    const liveEndStreetHero = finalState.players[attackerPlayerId]?.avatarZone.find(
      av => av.instanceId === currentAttacker.instanceId
    );
    const isCc01007 = Boolean(
      liveEndStreetHero &&
      !isCardAbilitiesBlanked(liveEndStreetHero, finalState.turnNumber) &&
      (liveEndStreetHero.card.printId === 'CC01-007' ||
        liveEndStreetHero.card.printId.startsWith('CC01-007-') ||
        /หลังจบการต่อสู้ที่\s*Avatar\s*ใบนี้สั่งโจมตี[\s\S]*อัญเชิญ\s*จุติ\s*วีรบุรุษปากซอย/.test(liveEndStreetHero.card.mainEffect ?? ''))
    );
    if (isCc01007 && liveEndStreetHero) {
      const attached = liveEndStreetHero.attachedInstances;
      const hasDistinctKuiHallNai = (() => {
        const kuiList = attached.filter(c => cardMatchesDelimitedName(c, 'กุ่ย'));
        const hallList = attached.filter(c => cardMatchesDelimitedName(c, 'ฮอล'));
        const naiList = attached.filter(c => cardMatchesDelimitedName(c, 'นาย'));
        for (const k of kuiList) {
          for (const h of hallList) {
            if (h.instanceId === k.instanceId) continue;
            for (const n of naiList) {
              if (n.instanceId === k.instanceId || n.instanceId === h.instanceId) continue;
              return true;
            }
          }
        }
        return false;
      })();
      const atkPlayer = finalState.players[attackerPlayerId];
      const handTargets = (atkPlayer?.hand ?? []).filter(
        c => c.card.type === 'Avatar' && cardMatchesName(c, 'วีรบุรุษปากซอย', true)
      );
      const deckTargets = (atkPlayer?.deck ?? []).filter(
        c => c.card.type === 'Avatar' && cardMatchesName(c, 'วีรบุรุษปากซอย', true)
      );
      if (hasDistinctKuiHallNai && (handTargets.length > 0 || deckTargets.length > 0) &&
        !finalState.pendingModalChoice && !finalState.pendingDeckChoice && !finalState.pendingHellChoice) {
        const nextRev = (finalState.stateRevision ?? 0) + 1;
        const optionCardIds: Record<number, string> = {};
        const optionZones: Record<number, 'hand' | 'deck'> = {};
        const options: import('./types').ModalChoiceOption[] = [
          { index: 0, label: 'ไม่ใช้ความสามารถ (เก็บ วีรบุรุษสุดซอย ไว้บนสนาม)', legal: true }
        ];
        let optIdx = 1;
        for (const card of handTargets) {
          optionCardIds[optIdx] = card.instanceId;
          optionZones[optIdx] = 'hand';
          options.push({ index: optIdx, label: `อัญเชิญจุติ "${card.card.name}" [จากมือ]`, legal: true });
          optIdx += 1;
        }
        for (const card of deckTargets) {
          optionCardIds[optIdx] = card.instanceId;
          optionZones[optIdx] = 'deck';
          options.push({ index: optIdx, label: `อัญเชิญจุติ "${card.card.name}" [จาก Deck]`, legal: true });
          optIdx += 1;
        }
        finalState = {
          ...finalState,
          stateRevision: nextRev,
          pendingModalChoice: {
            kind: 'CC01_007_EVOLVE_HERO',
            playerId: attackerPlayerId,
            actorId: attackerPlayerId,
            authorizedViewerId: attackerPlayerId,
            sourceCardInstanceId: liveEndStreetHero.instanceId,
            sourceCardName: liveEndStreetHero.card.name,
            promptLabel: `${liveEndStreetHero.card.name}: ส่ง Avatar ใบนี้ลงนรก เพื่ออัญเชิญ จุติ "วีรบุรุษปากซอย" จากมือหรือ Deck 1 ใบ`,
            options,
            optionCardIds,
            optionZones,
            expectedRevision: nextRev
          }
        };
        logs.push(`${liveEndStreetHero.card.name}: จบการต่อสู้ — สามารถส่งลงนรกเพื่ออัญเชิญจุติ "วีรบุรุษปากซอย" จากมือหรือ Deck ได้`);
      }
    }
  }
  return { ok: true, state: finalState, events: logs };
}

registerCombatEngagementTriggerApplier(applyCombatEngagementTriggers);
