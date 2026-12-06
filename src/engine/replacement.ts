import type {
  CardInstance,
  DestructionReplacementCandidate,
  GameState
} from './types';
import { isCardAbilitiesBlanked, recomputeContinuousEffects } from './continuousEffects';
import { appendGameEvents, type GameEvent } from './gameEvents';
import { getOriginalOwnerId, moveCardBetweenZones, type ZoneMoveResult } from './gameRules';
import { cardMatchesName } from './layers';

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

/**
 * Discovers optional "ตายแทน" (destruction replacement) candidates for an Avatar
 * about to be sent to Hell by COMBAT or EFFECT.
 */
export function findDestructionReplacementCandidates(
  state: GameState,
  targetCard: CardInstance,
  targetPlayerId: string
): DestructionReplacementCandidate[] {
  if (targetCard.card.type !== 'Avatar') return [];
  const controller = state.players[targetPlayerId];
  if (!controller) return [];

  const candidates: DestructionReplacementCandidate[] = [];

  // 1. Attached substitutes (e.g. Excalibur, Tank Ranger)
  for (const attached of targetCard.attachedInstances) {
    if (isCardAbilitiesBlanked(attached, state.turnNumber)) continue;
    const text = attached.card.mainEffect ?? '';
    if (/(?:ลงนรกแทน|ถูกทำลายแทน|แทนการถูกทำลาย)/.test(text)) {
      candidates.push({
        substituteInstanceId: attached.instanceId,
        sourceZone: 'attached',
        hostInstanceId: targetCard.instanceId,
        label: `${attached.card.name} (สวมใส่ — ลงนรกแทน)`,
        action: 'SEND_SUBSTITUTE_TO_HELL'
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
  | { choice: 'SUBSTITUTE'; substituteInstanceId: string };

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
        destination: 'hell',
        destinationPlayerId: pending.destinationPlayerId ?? pending.targetOwnerId,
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
