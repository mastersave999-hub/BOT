import type {
  CardInstance,
  DestructionReplacementCandidate,
  GameState
} from './types';
import { isCardAbilitiesBlanked, recomputeContinuousEffects } from './continuousEffects';
import { appendGameEvents, type GameEvent } from './gameEvents';
import { countControlledSacredTreasures, getOriginalOwnerId, moveCardBetweenZones, type ZoneMoveResult } from './gameRules';
import { calculateLayer0BasePower, cardMatchesName } from './layers';
import { checkModificationEquip } from './equipLegality';

export interface MandatoryDestructionRedirect {
  destination: 'magicZone' | 'darkDimension' | 'hand';
  destinationPlayerId: string;
}

/**
 * Checks whether a card about to be destroyed has an active mandatory redirect
 * (e.g. มะม่วง Avatars that enter Magic Zone instead of Hell when destroyed).
 */
export function findMandatoryDestructionRedirect(
  state: GameState,
  card: CardInstance
): MandatoryDestructionRedirect | null {
  if (card.destructionRedirect) {
    const destPlayer =
      card.destructionRedirect.destinationController === 'owner'
        ? getOriginalOwnerId(card)
        : card.controllerId;
    return {
      destination: card.destructionRedirect.destination,
      destinationPlayerId: destPlayer
    };
  }
  if (isCardAbilitiesBlanked(card, state.turnNumber)) return null;
  const text = card.card.mainEffect ?? '';
  if (
    card.card.type === 'Avatar' &&
    /(?:เมื่อ|ถ้า)\s*(?:Avatar|การ์ด)\s*ใบนี้\s*ถูกทำลาย[\s\S]{0,80}?(?:นำ|ย้าย|วาง)[\s\S]{0,40}?ไว้ที่\s*Magic Zone(?:\s*ฝ่ายเรา)?\s*(?:แทน|แทนการส่งลงนรก)/.test(text)
  ) {
    return {
      destination: 'magicZone',
      destinationPlayerId: card.controllerId
    };
  }
  return null;
}

function isExcaliburExitReplacement(card: CardInstance): boolean {
  return (
    card.card.printId === 'BT08-060' ||
    card.card.printId.startsWith('BT08-060-') ||
    /เมื่อ\s*Avatar\s*ที่สวมใส่การ์ดใบนี้จะออกจาก\s*Avatar Zone\s*ฝ่ายเรา\s*สามารถทำลายการ์ดใบนี้แทนได้/.test(card.card.mainEffect ?? '')
  );
}

/**
 * Discovers optional "ตายแทน" / exit-replacement candidates for an Avatar
 * about to leave Avatar Zone (e.g. sent to Hell by COMBAT/EFFECT, or Excalibur
 * replacing ANY exit from Avatar Zone).
 */
export function findDestructionReplacementCandidates(
  state: GameState,
  targetCard: CardInstance,
  targetPlayerId: string,
  destination: import('./types').PendingExitPrevention['destination'] = 'hell'
): DestructionReplacementCandidate[] {
  if (targetCard.card.type !== 'Avatar') return [];
  const controller = state.players[targetPlayerId];
  if (!controller) return [];

  const candidates: DestructionReplacementCandidate[] = [];

  // 1. Attached substitutes (e.g. Excalibur, Tank Ranger).
  // Exclude self-return-to-deck replacements like BT12-068 Ascalon ("นำการ์ดใบนี้กลับเข้า Deck แทนการถูกทำลาย"),
  // which only protect the Modification itself when the host is destroyed rather than saving the host.
  for (const attached of targetCard.attachedInstances) {
    if (isCardAbilitiesBlanked(attached, state.turnNumber)) continue;
    const text = attached.card.mainEffect ?? '';
    if (/นำการ์ดใบนี้กลับเข้า\s*Deck\s*แทนการถูกทำลาย/.test(text)) continue;
    if (isExcaliburExitReplacement(attached)) {
      candidates.push({
        substituteInstanceId: attached.instanceId,
        sourceZone: 'attached',
        hostInstanceId: targetCard.instanceId,
        label: `${attached.card.name} (สวมใส่ — ทำลายแทนการออกจาก Avatar Zone)`,
        action: 'SEND_SUBSTITUTE_TO_HELL'
      });
      continue;
    }
    if (destination === 'hell' && /(?:ลงนรกแทน|ถูกทำลายแทน|แทนการถูกทำลาย)/.test(text)) {
      candidates.push({
        substituteInstanceId: attached.instanceId,
        sourceZone: 'attached',
        hostInstanceId: targetCard.instanceId,
        label: `${attached.card.name} (สวมใส่ — ลงนรกแทน)`,
        action: 'SEND_SUBSTITUTE_TO_HELL'
      });
    }
  }

  // Only Excalibur-style exit replacements apply when leaving Avatar Zone to a non-Hell destination.
  if (destination !== 'hell') {
    return candidates;
  }

  // 1b. BT12-014 ฮิมไลน์ ผู้กล้าแห่งปาร์ตี้ผู้กล้า: once per summon, if destroyed while having NO {mod} attached,
  // may equip 1 {mod} "สมบัติศักดิ์สิทธิ์" from Hell instead of being destroyed (and may wake up).
  if (
    !isCardAbilitiesBlanked(targetCard, state.turnNumber) &&
    !targetCard.usedDestructionReplacementOncePerSummon &&
    (targetCard.card.printId === 'BT12-014' ||
      /นำ\s*\{mod\}\s*"สมบัติศักดิ์สิทธิ์"\s*จากนรก\s*1\s*ใบ\s*มาสวมใส่ให้กับ\s*Avatar\s*ใบนี้\s*แทนการถูกทำลาย/.test(targetCard.card.mainEffect ?? '')) &&
    !targetCard.attachedInstances.some(att => att.card.type === 'Magic' && att.card.subtype === 'Modification') &&
    countControlledSacredTreasures(controller) < 2
  ) {
    for (const hellCard of controller.hell) {
      if (hellCard.card.type !== 'Magic' || hellCard.card.subtype !== 'Modification') continue;
      if (!cardMatchesName(hellCard, 'สมบัติศักดิ์สิทธิ์', false)) continue;
      if (!checkModificationEquip(hellCard.card, targetCard.card, targetCard, targetPlayerId).legal) continue;
      candidates.push({
        substituteInstanceId: hellCard.instanceId,
        sourceZone: 'hell',
        hostInstanceId: targetCard.instanceId,
        label: `สวมใส่ "${hellCard.card.name}" จากนรกแทนการถูกทำลาย`,
        action: 'EQUIP_FROM_HELL_REPLACEMENT'
      });
    }
  }

  // 1c. CC01-002 ("พระนารายณ์ เทพผู้พิทักษ์", SR/SCR): once per summon, when this Avatar would be destroyed,
  // may halve its base POWER (round down) instead of being destroyed.
  if (
    !isCardAbilitiesBlanked(targetCard, state.turnNumber) &&
    !targetCard.usedDestructionReplacementOncePerSummon &&
    (targetCard.card.printId === 'CC01-002' ||
      targetCard.card.printId.startsWith('CC01-002-') ||
      /สามารถปรับ\s*POWER\s*ตั้งต้นของ\s*Avatar\s*ใบนี้ลดลงครึ่งหนึ่งแทนการถูกทำลาย/.test(targetCard.card.mainEffect ?? ''))
  ) {
    const currentBase = calculateLayer0BasePower(targetCard);
    const halfBase = Math.floor(currentBase / 2);
    candidates.push({
      substituteInstanceId: targetCard.instanceId,
      sourceZone: 'avatarZone',
      hostInstanceId: targetCard.instanceId,
      label: `${targetCard.card.name}: ปรับ POWER ตั้งต้นลงครึ่งหนึ่ง (${currentBase} → ${halfBase}) แทนการถูกทำลาย`,
      action: 'HALVE_BASE_POWER_REPLACEMENT'
    });
  }

  // 1d. BT05-001 / RM01-001 ("กุ่ย นักเอาตัวรอด"):
  // "พอดี (จะได้รับความสามารถดังต่อไปนี้เมื่อ Avatar ใบนี้ถูกอัญเชิญมาด้วยการทิ้ง Gem พอดีกับ Cost เท่านั้น)
  //  สั่งใช้ เมื่อ Avatar ใบนี้จะถูกทำลาย ทิ้งการ์ดบนมือ 1 ใบ : การ์ดใบนี้จะไม่ถูกทำลาย"
  if (
    !isCardAbilitiesBlanked(targetCard, state.turnNumber) &&
    targetCard.summonedWithExactGem === true &&
    (targetCard.card.printId === 'BT05-001' ||
      targetCard.card.printId.startsWith('BT05-001-') ||
      targetCard.card.printId === 'RM01-001' ||
      targetCard.card.printId.startsWith('RM01-001-') ||
      /พอดี[\s\S]*เมื่อ\s*Avatar\s*ใบนี้จะถูกทำลาย\s*ทิ้งการ์ดบนมือ\s*1\s*ใบ\s*:\s*การ์ดใบนี้จะไม่ถูกทำลาย/.test(targetCard.card.mainEffect ?? ''))
  ) {
    for (const handCard of controller.hand) {
      candidates.push({
        substituteInstanceId: handCard.instanceId,
        sourceZone: 'hand',
        hostInstanceId: targetCard.instanceId,
        label: `ทิ้ง "${handCard.card.name}" จากมือ เพื่อให้ "${targetCard.card.name}" ไม่ถูกทำลาย (พอดี)`,
        action: 'DISCARD_HAND_REPLACEMENT'
      });
    }
  }

  // 2. Field Avatar substitutes (e.g. โอตะ for ไอดอล, BT05-038 ผู้โดยสาร Super Air for เครื่องบิน Super Air)
  for (const ally of controller.avatarZone) {
    if (ally.instanceId === targetCard.instanceId) continue;
    if (isCardAbilitiesBlanked(ally, state.turnNumber)) continue;

    const aiReplacementTargets = (ally.aiCompiledContinuousEffects ?? [])
      .map(ce => ce.replaceDestructionForAllyNamed)
      .filter((name): name is string => Boolean(name && name.trim()));
    if (aiReplacementTargets.length > 0) {
      if (aiReplacementTargets.some(name => cardMatchesName(targetCard, name, false))) {
        candidates.push({
          substituteInstanceId: ally.instanceId,
          sourceZone: 'avatarZone',
          label: `${ally.card.name} (Avatar Zone — ลงนรกแทน)`,
          action: 'SEND_SUBSTITUTE_TO_HELL'
        });
      }
      continue;
    }

    const text = ally.card.mainEffect ?? '';
    if (!/(?:ลงนรกแทน|ถูกทำลายแทน|ตายแทน|ทำลาย(?:การ์ด|Avatar)ใบนี้[^.\n]*แทน)/.test(text)) continue;

    // Check if the substitute restricts which Avatar name/symbol it protects
    const quotedTarget = text.match(/เมื่อ\s+(?:Avatar\s+)?["“]([^"”]+)["”]\s+(?:ฝ่ายเรา\s+)?(?:จะ)?ถูกทำลาย/u)?.[1];
    const unquotedTarget = !quotedTarget
      ? text.match(/เมื่อ\s+(?:Avatar\s+)?([^\n:,"“”]+?)\s+(?:ฝ่ายเรา\s+)?จะถูกทำลาย/u)?.[1]?.trim()
      : undefined;
    const requiredTargetName = quotedTarget ?? unquotedTarget;
    if (requiredTargetName && !cardMatchesName(targetCard, requiredTargetName, false)) continue;

    candidates.push({
      substituteInstanceId: ally.instanceId,
      sourceZone: 'avatarZone',
      label: `${ally.card.name} (Avatar Zone — ลงนรกแทน)`,
      action: 'SEND_SUBSTITUTE_TO_HELL'
    });
  }

  // 3. Field Construct substitutes (e.g. ยานรายการ เถียงทันหน่วง)
  for (const construct of controller.constructZone) {
    if (isCardAbilitiesBlanked(construct, state.turnNumber)) continue;
    const text = construct.card.mainEffect ?? '';
    const match = text.match(/เมื่อ\s+Avatar\s+["“]([^"”]+)["”]\s+จะถูกทำลาย[\s\S]{0,100}?ลงนรก/u);
    if (!match) continue;
    if (match[1] && !cardMatchesName(targetCard, match[1], false)) continue;

    candidates.push({
      substituteInstanceId: construct.instanceId,
      sourceZone: 'constructZone',
      label: `${construct.card.name} (Construct — ลงนรกแทน)`,
      action: 'SEND_SUBSTITUTE_TO_HELL'
    });
  }

  return candidates;
}

export type DestructionReplacementDecision =
  | { choice: 'DECLINE' }
  | { choice: 'SUBSTITUTE'; substituteInstanceId: string; wakeTarget?: boolean };

/**
 * Resolves a pending "ตายแทน" choice in `state.pendingDestructionReplacement`.
 */
export function resolveDestructionReplacement(
  state: GameState,
  playerId: string,
  decision: DestructionReplacementDecision,
  expectedRevision = state.stateRevision
): ZoneMoveResult {
  const pending = state.pendingDestructionReplacement;
  if (
    !pending ||
    pending.decisionPlayerId !== playerId ||
    expectedRevision !== state.stateRevision ||
    pending.expectedRevision !== expectedRevision
  ) {
    return { ok: false, state, reason: 'No current destruction replacement choice for this player' };
  }

  const { pendingDestructionReplacement: _cleared, ...baseState } = state;

  if (decision.choice === 'DECLINE') {
    const moved = moveCardBetweenZones(
      { ...baseState, stateRevision: pending.expectedRevision },
      {
        instanceId: pending.targetCardId,
        actorId: pending.actorId,
        destination: pending.destination,
        destinationPlayerId: pending.destinationPlayerId ?? pending.targetOwnerId,
        ...(pending.deckPosition ? { deckPosition: pending.deckPosition } : {}),
        effectMove: pending.effectMove,
        cause: pending.cause,
        skipExitPrevention: true,
        skipReplacement: true
      }
    );
    return moved.ok
      ? { ...moved, state: { ...moved.state, stateRevision: pending.expectedRevision + 1 } }
      : moved;
  }

  const candidate = pending.candidates.find(
    item => item.substituteInstanceId === decision.substituteInstanceId
  );
  if (!candidate) {
    return { ok: false, state, reason: 'Selected substitute is not eligible for destruction replacement' };
  }

  if (candidate.action === 'HALVE_BASE_POWER_REPLACEMENT') {
    const controller = baseState.players[playerId];
    if (!controller) {
      return { ok: false, state, reason: 'Controller does not exist' };
    }
    const targetAvatar = controller.avatarZone.find(a => a.instanceId === pending.targetCardId);
    if (!targetAvatar) {
      return { ok: false, state, reason: 'Target Avatar is no longer on the Avatar Zone' };
    }
    if (targetAvatar.usedDestructionReplacementOncePerSummon) {
      return { ok: false, state, reason: 'ความสามารถปรับ POWER ตั้งต้นลดลงครึ่งหนึ่งแทนการถูกทำลายใช้ไปแล้วสำหรับการอัญเชิญครั้งนี้' };
    }
    const currentBase = calculateLayer0BasePower(targetAvatar);
    const halfBase = Math.floor(currentBase / 2);
    const nextPlayers: GameState['players'] = {
      ...baseState.players,
      [playerId]: {
        ...controller,
        avatarZone: controller.avatarZone.map(av =>
          av.instanceId !== targetAvatar.instanceId
            ? av
            : {
                ...av,
                usedDestructionReplacementOncePerSummon: true,
                layerModifiers: [
                  ...av.layerModifiers,
                  {
                    layer: 1 as const,
                    powerMod: 0,
                    basePowerSet: halfBase,
                    sourceCardId: `cc01-002-half-base:${av.instanceId}:${pending.expectedRevision}`
                  }
                ]
              }
        )
      }
    };
    const nextState: GameState = {
      ...baseState,
      players: nextPlayers,
      stateRevision: pending.expectedRevision + 1,
      eventLog: [
        ...baseState.eventLog,
        {
          timestamp: Date.now(),
          type: 'DESTRUCTION_REPLACED',
          description: `${targetAvatar.card.name}: ปรับ POWER ตั้งต้นลดลงครึ่งหนึ่ง (${currentBase} → ${halfBase}) แทนการถูกทำลาย (ใช้ได้ 1 ครั้งต่อการอัญเชิญ)`,
          actorId: playerId
        }
      ]
    };
    return {
      ok: true,
      state: recomputeContinuousEffects(nextState),
      reason: `${targetAvatar.card.name}: ปรับ POWER ตั้งต้นลงครึ่งหนึ่ง (${currentBase} → ${halfBase}) แทนการถูกทำลาย`
    };
  }

  if (candidate.action === 'DISCARD_HAND_REPLACEMENT' && candidate.sourceZone === 'hand') {
    const controller = baseState.players[playerId];
    if (!controller) {
      return { ok: false, state, reason: 'Controller does not exist' };
    }
    const targetAvatar = controller.avatarZone.find(a => a.instanceId === pending.targetCardId);
    const handCard = controller.hand.find(c => c.instanceId === candidate.substituteInstanceId);
    if (!targetAvatar || !handCard) {
      return { ok: false, state, reason: 'Target Avatar or selected hand card is no longer available' };
    }
    const movedDiscard = moveCardBetweenZones(
      { ...baseState, stateRevision: pending.expectedRevision },
      {
        instanceId: handCard.instanceId,
        actorId: playerId,
        destination: 'hell',
        destinationPlayerId: getOriginalOwnerId(handCard),
        effectMove: true,
        cause: 'PLAYER_ACTION',
        skipExitPrevention: true,
        skipReplacement: true
      }
    );
    if (!movedDiscard.ok) return movedDiscard;
    const discardedState = appendGameEvents(
      {
        ...movedDiscard.state,
        stateRevision: pending.expectedRevision + 1,
        eventLog: [
          ...movedDiscard.state.eventLog,
          {
            timestamp: Date.now(),
            type: 'DESTRUCTION_REPLACED',
            description: `${targetAvatar.card.name} (พอดี): ทิ้ง "${handCard.card.name}" จากมือ 1 ใบ → ไม่ถูกทำลาย`,
            actorId: playerId
          }
        ]
      },
      [
        {
          type: 'CARD_DISCARDED',
          instanceId: handCard.instanceId,
          playerId,
          actorId: playerId,
          eventId: `${baseState.id}:${movedDiscard.state.gameEvents?.length ?? 0}:bt05-001-discard-replace:${handCard.instanceId}`
        }
      ]
    );
    return {
      ok: true,
      state: recomputeContinuousEffects(discardedState),
      reason: `${targetAvatar.card.name} (พอดี): ทิ้ง "${handCard.card.name}" จากมือ → ไม่ถูกทำลาย`
    };
  }

  if (candidate.action === 'EQUIP_FROM_HELL_REPLACEMENT' && candidate.sourceZone === 'hell') {
    const controller = baseState.players[playerId];
    if (!controller) {
      return { ok: false, state, reason: 'Controller does not exist' };
    }
    const targetAvatar = controller.avatarZone.find(a => a.instanceId === pending.targetCardId);
    const hellMod = controller.hell.find(c => c.instanceId === candidate.substituteInstanceId);
    if (!targetAvatar || !hellMod) {
      return { ok: false, state, reason: 'Target Avatar or Hell Modification is no longer available' };
    }
    if (targetAvatar.usedDestructionReplacementOncePerSummon) {
      return { ok: false, state, reason: 'ความสามารถแทนการถูกทำลายนี้ใช้ไปแล้วสำหรับการอัญเชิญครั้งนี้' };
    }
    if (targetAvatar.attachedInstances.some(att => att.card.type === 'Magic' && att.card.subtype === 'Modification')) {
      return { ok: false, state, reason: 'Avatar ใบนี้มี Modification Magic สวมใส่อยู่แล้ว' };
    }
    if (countControlledSacredTreasures(controller) >= 2) {
      return { ok: false, state, reason: 'สามารถควบคุม "สมบัติศักดิ์สิทธิ์" ได้สูงสุด 2 ใบใน Magic Zone เท่านั้น' };
    }
    if (!checkModificationEquip(hellMod.card, targetAvatar.card, targetAvatar, playerId).legal) {
      return { ok: false, state, reason: 'ไม่สามารถสวมใส่ Modification Magic ใบนี้ให้กับ Avatar เป้าหมายได้' };
    }

    const shouldWake = decision.wakeTarget !== false;
    const equippedMod: CardInstance = {
      ...hellMod,
      controllerId: playerId,
      isFaceUp: true,
      isRested: false,
      attachedInstances: [],
      layerModifiers: []
    };
    const nextPlayers: GameState['players'] = {
      ...baseState.players,
      [playerId]: {
        ...controller,
        hell: controller.hell.filter(c => c.instanceId !== hellMod.instanceId),
        avatarZone: controller.avatarZone.map(av =>
          av.instanceId !== targetAvatar.instanceId
            ? av
            : {
                ...av,
                isRested: shouldWake ? false : av.isRested,
                usedDestructionReplacementOncePerSummon: true,
                attachedInstances: [...av.attachedInstances, equippedMod]
              }
        )
      }
    };
    const events: GameEvent[] = [
      {
        type: 'CARD_MOVED',
        instanceId: hellMod.instanceId,
        ownerId: getOriginalOwnerId(hellMod),
        controllerId: playerId,
        from: `${playerId}:hell`,
        to: `${playerId}:attached:${targetAvatar.instanceId}`,
        actorId: playerId,
        eventId: `${baseState.id}:${baseState.gameEvents?.length ?? 0}:bt12-014-equip-replace:${hellMod.instanceId}`
      }
    ];
    const withEvents = appendGameEvents(
      {
        ...baseState,
        players: nextPlayers,
        stateRevision: pending.expectedRevision + 1
      },
      events
    );
    const wakeNote = shouldWake && targetAvatar.isRested ? ' และเปลี่ยนเป็นสภาพตื่น' : '';
    return {
      ok: true,
      state: recomputeContinuousEffects(withEvents),
      reason: `สวมใส่ "${hellMod.card.name}" จากนรกให้ "${targetAvatar.card.name}" แทนการถูกทำลาย${wakeNote}`
    };
  }

  if (candidate.sourceZone === 'attached') {
    const hostPlayerId = Object.keys(baseState.players).find(pid =>
      baseState.players[pid]?.avatarZone.some(a => a.instanceId === candidate.hostInstanceId)
    );
    if (!hostPlayerId) {
      return { ok: false, state, reason: 'Host Avatar for substitute left the field' };
    }
    const hostPlayer = baseState.players[hostPlayerId];
    const host = hostPlayer.avatarZone.find(a => a.instanceId === candidate.hostInstanceId);
    const attached = host?.attachedInstances.find(item => item.instanceId === candidate.substituteInstanceId);
    if (!host || !attached) {
      return { ok: false, state, reason: 'Attached substitute card is no longer attached' };
    }

    const subOwnerId = getOriginalOwnerId(attached);
    const subOwner = baseState.players[subOwnerId];
    if (!subOwner) {
      return { ok: false, state, reason: 'Original owner of substitute does not exist' };
    }

    const cleanedAttached: CardInstance = {
      ...attached,
      originalOwnerId: subOwnerId,
      controllerId: subOwnerId,
      isRested: false,
      layerModifiers: [],
      attachedInstances: []
    };

    let nextPlayers: GameState['players'] = {
      ...baseState.players,
      [hostPlayerId]: {
        ...hostPlayer,
        avatarZone: hostPlayer.avatarZone.map(a =>
          a.instanceId !== host.instanceId
            ? a
            : {
                ...a,
                attachedInstances: a.attachedInstances.filter(
                  item => item.instanceId !== attached.instanceId
                )
              }
        )
      }
    };
    const updatedOwner = nextPlayers[subOwnerId];
    nextPlayers = {
      ...nextPlayers,
      [subOwnerId]: {
        ...updatedOwner,
        hell: [...updatedOwner.hell, cleanedAttached]
      }
    };

    const events: GameEvent[] = [
      {
        type: 'CARD_MOVED',
        instanceId: attached.instanceId,
        ownerId: subOwnerId,
        controllerId: attached.controllerId,
        from: `${hostPlayerId}:attached`,
        to: `${subOwnerId}:hell`,
        actorId: playerId,
        eventId: `${baseState.id}:${baseState.gameEvents?.length ?? 0}:replacement-attached:${attached.instanceId}`
      },
      {
        type: 'CARD_LEFT_FIELD',
        instanceId: attached.instanceId,
        ownerId: subOwnerId,
        controllerId: attached.controllerId,
        actorId: playerId,
        eventId: `${baseState.id}:${baseState.gameEvents?.length ?? 0}:replacement-left:${attached.instanceId}`
      }
    ];

    const withEvents = appendGameEvents(
      {
        ...baseState,
        players: nextPlayers,
        stateRevision: pending.expectedRevision + 1
      },
      events
    );
    return {
      ok: true,
      state: recomputeContinuousEffects(withEvents),
      reason: `${attached.card.name} ลงนรกแทนการถูกทำลาย`
    };
  }

  // Field Avatar or Construct substitute -> move substitute to Hell
  const subPlayerEntry = Object.entries(baseState.players).find(([, p]) =>
    p.avatarZone.some(c => c.instanceId === candidate.substituteInstanceId) ||
    p.constructZone.some(c => c.instanceId === candidate.substituteInstanceId)
  );
  if (!subPlayerEntry) {
    return { ok: false, state, reason: 'Substitute card left the field' };
  }
  const subCard =
    subPlayerEntry[1].avatarZone.find(c => c.instanceId === candidate.substituteInstanceId) ??
    subPlayerEntry[1].constructZone.find(c => c.instanceId === candidate.substituteInstanceId);
  if (!subCard) {
    return { ok: false, state, reason: 'Substitute card not found' };
  }

  const movedSub = moveCardBetweenZones(
    { ...baseState, stateRevision: pending.expectedRevision },
    {
      instanceId: candidate.substituteInstanceId,
      actorId: playerId,
      destination: 'hell',
      destinationPlayerId: getOriginalOwnerId(subCard),
      effectMove: true,
      cause: pending.cause,
      skipExitPrevention: true,
      skipReplacement: true
    }
  );
  if (!movedSub.ok) return movedSub;

  return {
    ok: true,
    state: recomputeContinuousEffects({
      ...movedSub.state,
      stateRevision: pending.expectedRevision + 1
    }),
    reason: `${subCard.card.name} ลงนรกแทนการถูกทำลาย`
  };
}
