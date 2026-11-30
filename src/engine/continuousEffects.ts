import type { CardInstance, ContinuousPowerEffect, GameState, PlayerState, PreventionShield } from './types';
import { calculateEffectiveSymbol, getEffectiveName } from './layers';
import { hasControlChangeImmunityText, parseCardText, parseProtectionShields, toTriggerAbility } from './cardTextAdapter';
import { appendGameEvents, type GameEvent } from './gameEvents';
import { checkModificationEquip } from './equipLegality';

function flattenFieldCard(card: CardInstance): CardInstance[] {
  return [card, ...card.attachedInstances.flatMap(flattenFieldCard)];
}

/** Avatars sitting in a Magic Zone cannot use printed/continuous abilities unless explicitly stated (Rule Book 3.2 p.9). */
function activeFieldCards(state: GameState): CardInstance[] {
  return [
    ...state.playerOrder.flatMap(playerId => {
      const player = state.players[playerId];
      return player ? [
        ...player.avatarZone.flatMap(flattenFieldCard),
        ...player.constructZone.flatMap(flattenFieldCard),
        ...player.magicZone.filter(card => card.card.type !== 'Avatar').flatMap(flattenFieldCard)
      ] : [];
    }),
    ...(state.landMagicZone ? flattenFieldCard(state.landMagicZone) : [])
  ];
}

function isAbilityBlankedOnField(card: CardInstance, state: GameState): boolean {
  return card.card.type === 'Avatar' && card.abilitiesBlankedUntilTurn === state.turnNumber;
}

/**
 * Phase 9.3 defense-in-depth: an AI-compiled continuous effect may only be
 * applied when its layer assignment is unambiguous under Rule Book 3.2
 * pp.15-17 — Layer 1 is a strictly self-targeting effect on a source Avatar,
 * everything else is a Layer 2 indirect aura. Anything else fails closed
 * (the effect is not applied) instead of being silently reinterpreted.
 */
function isApplicableAiContinuousEffect(source: CardInstance, effect: ContinuousPowerEffect): boolean {
  const selfTargeted = effect.targetSelf === true;
  if (selfTargeted && effect.layer !== 1) return false;
  if (!selfTargeted && effect.layer !== 2) return false;
  if (effect.layer === 1 && source.card.type !== 'Avatar') return false;
  return true;
}

function isEffectTarget(state: GameState, source: CardInstance, effect: ContinuousPowerEffect, target: CardInstance): boolean {
  if (effect.targetCardType && target.card.type !== effect.targetCardType) return false;
  if (effect.targetSelf && target.instanceId !== source.instanceId) return false;
  const relation = effect.targetController ?? 'SOURCE_CONTROLLER';
  if (relation === 'SOURCE_CONTROLLER' && target.controllerId !== source.controllerId) return false;
  if (relation === 'OPPONENT' && target.controllerId === source.controllerId) return false;
  const targetSymbols = effect.targetSymbols ?? (effect.targetSymbol ? [effect.targetSymbol] : []);
  // For symbol-add and per-symbol-count auras the {symbol X} token names the
  // granted/counted Symbol, not a target filter (BT03-032 counts its own new
  // Symbol); filtering on it would make the aura self-defeating.
  if (!effect.symbolAdd && !effect.perSymbolCountPower &&
    targetSymbols.length > 0 && !targetSymbols.some(symbol => calculateEffectiveSymbol(target)?.includes(symbol))) return false;
  if (effect.targetNameIncludes && !getEffectiveName(target).includes(effect.targetNameIncludes)) return false;
  // "ตราบเท่าที่ Avatar Zone ฝ่ายเรามี "X"": the aura lives only while that named
  // ally is on the source controller's Avatar Zone (คุณเก่งพลังช้าง / ทนายกิ๊บ / ทนายเตะปาก).
  if (effect.requiresAllyNamed) {
    const allyPresent = state.playerOrder.some(playerId => playerId === source.controllerId &&
      state.players[playerId]?.avatarZone.some(ally => getEffectiveName(ally).includes(effect.requiresAllyNamed!)));
    if (!allyPresent) return false;
  }
  return true;
}

/**
 * Effective Symbol of a target including the symbol-add auras that the same
 * recompute pass is about to write into its layer modifiers. Reading only the
 * stale modifiers would make a "นับเป็น Avatar {symbol X} ด้วย" source miss
 * itself on the first recompute (BT03-032 counts its own granted Symbol).
 */
function effectiveSymbolWithActiveAdds(
  state: GameState, sources: CardInstance[], target: CardInstance
): string | null {
  const base = calculateEffectiveSymbol(target);
  const adds = [...new Set(sources.filter(source => !isAbilityBlankedOnField(source, state)).flatMap(source => [
    ...(source.continuousEffects ?? []),
    ...(source.cardTextContinuousEffects ?? []),
    ...(source.aiCompiledContinuousEffects ?? []).filter(effect => isApplicableAiContinuousEffect(source, effect))
  ].filter(effect => effect.symbolAdd && isEffectTarget(state, source, effect, target))
    .map(effect => effect.symbolAdd!)))];
  if (adds.length === 0) return base;
  return [...new Set([...(base ? base.split(' ') : []), ...adds])].join(' ');
}

/** Dynamic POWER contribution of a continuous effect, evaluated against the live state. */
function dynamicPowerMod(
  state: GameState, sources: CardInstance[], source: CardInstance, effect: ContinuousPowerEffect
): number {
  if (effect.perFaceUpLifePower !== undefined) {
    const controller = state.players[source.controllerId];
    const faceUpLife = controller?.lifeDeck.filter(card => card.isFaceUp).length ?? 0;
    return effect.perFaceUpLifePower * faceUpLife;
  }
  if (effect.perSymbolCountPower !== undefined) {
    const count = state.playerOrder.reduce((total, playerId) => total +
      (state.players[playerId]?.avatarZone.filter(avatar =>
        effectiveSymbolWithActiveAdds(state, sources, avatar)?.includes(effect.perSymbolCountPower!.symbol)).length ?? 0), 0);
    return effect.perSymbolCountPower.amount * count;
  }
  if (effect.perFieldAvatarNamedPower !== undefined) {
    const spec = effect.perFieldAvatarNamedPower;
    const relation = spec.controller ?? 'SOURCE_CONTROLLER';
    const matchingPlayers = state.playerOrder.filter(playerId =>
      relation === 'ANY' ? true : relation === 'SOURCE_CONTROLLER' ? playerId === source.controllerId : playerId !== source.controllerId
    );
    const count = matchingPlayers.reduce((total, playerId) => {
      const player = state.players[playerId];
      if (!player) return total;
      const fieldAvatars = [
        ...player.avatarZone.filter(card => card.card.type === 'Avatar'),
        ...player.magicZone.filter(card => card.card.type === 'Avatar')
      ];
      return total + fieldAvatars.filter(avatar => getEffectiveName(avatar).includes(spec.nameIncludes)).length;
    }, 0);
    return spec.amount * count;
  }
  return effect.powerMod;
}

function cardPowerMod(card: CardInstance): number {
  const match = card.card.mainEffect.match(/POWER\s*([+-]\d+)/i);
  return match ? Number.parseInt(match[1], 10) : 0;
}

function legacyAuras(state: GameState, sources: CardInstance[], target: CardInstance): Array<{ layer: 1 | 2; powerMod: number; symbolMod?: string; sourceCardId: string }> {
  if (target.card.type !== 'Avatar') return [];
  const result: Array<{ layer: 1 | 2; powerMod: number; sourceCardId: string }> = [];
  for (const attached of target.attachedInstances) {
    const text = attached.card.mainEffect ?? '';
    let powerMod = cardPowerMod(attached);
    const conditionalPower = text.match(/ถ้า\s+Avatar\s+ที่สวมใส่การ์ดใบนี้คือ\s*["“]([^"”]+)["”][\s\S]{0,60}?POWER\s*([+-])\s*(\d+)\s*แทน/u);
    if (conditionalPower && target.card.name.includes(conditionalPower[1])) {
      powerMod = Number(conditionalPower[3]) * (conditionalPower[2] === '-' ? -1 : 1);
    }
    const symbolMod = text.match(/(?:ถูกเปลี่ยน|เปลี่ยน)\s*Symbol\s*(?:เป็น)?\s*\{?([^}\n.]+)\}?/i)?.[1]?.trim();
    if (attached.card.type === 'Magic' && attached.card.subtype === 'Modification' && (powerMod !== 0 || symbolMod)) {
      result.push({ layer: 1, powerMod, ...(symbolMod ? { symbolMod } : {}), sourceCardId: `aura-mod-${attached.instanceId}` });
    }
  }
  for (const source of sources) {
    if (isAbilityBlankedOnField(source, state)) continue;
    const text = source.card.mainEffect ?? '';
    // A source whose continuous text is already covered by the parser or by a
    // Phase 9.3 AI registration must not ALSO contribute a legacy heuristic
    // aura — that would double-count the same printed effect.
    if (source.cardTextContinuousEffects?.length || source.aiCompiledContinuousEffects?.length ||
      (text.includes('ต่อเนื่อง') && !source.registeredContinuousAbilities?.length)) continue;
    const powerMod = cardPowerMod(source);
    if (powerMod === 0 || source.instanceId === state.landMagicZone?.instanceId) continue;
    if (source.card.type === 'Avatar' && !text.includes('ต่อเนื่อง')) continue;
    if (source.card.type !== 'Avatar' && source.card.type !== 'Construct') continue;
    const isSelf = source.instanceId === target.instanceId;
    const appliesToAll = !text.includes('ชื่อ') && !text.includes('{symbol');
    const matchesSymbol = /\{symbol\s+([^}]+)\}/.exec(text)?.[1];
    const matchesTribe = !!matchesSymbol && (calculateEffectiveSymbol(target)?.includes(matchesSymbol) ?? false);
    if (isSelf || appliesToAll || matchesTribe) {
      result.push({ layer: 2, powerMod, sourceCardId: `aura-cont-${source.instanceId}` });
    }
  }
  const land = state.landMagicZone;
  if (land) {
    const text = land.card.mainEffect ?? '';
    if (land.cardTextContinuousEffects?.length || land.aiCompiledContinuousEffects?.length ||
      (text.includes('ต่อเนื่อง') && !land.registeredContinuousAbilities?.length)) return result;
    const powerMod = cardPowerMod(land);
    const appliesToAll = !text.includes('ชื่อ') && !text.includes('{symbol');
    const matchesSymbol = /\{symbol\s+([^}]+)\}/.exec(text)?.[1];
    const matchesTribe = !!matchesSymbol && (calculateEffectiveSymbol(target)?.includes(matchesSymbol) ?? false);
    const matchesNames = ['กุ่ย', 'ฮอล', 'นาย'].some(name => text.includes(name) && target.card.name.includes(name));
    if (powerMod !== 0 && (appliesToAll || matchesTribe || matchesNames)) {
      result.push({ layer: 2, powerMod, sourceCardId: `aura-land-${land.instanceId}` });
    }
  }
  return result;
}

function recalculatePlayer(state: GameState, player: PlayerState, sources: CardInstance[]): PlayerState {
  const activeSources = sources.filter(source => !isAbilityBlankedOnField(source, state));
  const recalculate = (target: CardInstance): CardInstance => {
    const blankGranted = target.blankGrantedAbilitiesUntilTurn === state.turnNumber;
    const retained = target.layerModifiers.filter(modifier =>
      !modifier.sourceCardId.startsWith('continuous:') && !modifier.sourceCardId.startsWith('card-text-continuous:') &&
      !modifier.sourceCardId.startsWith('ai-continuous:') && !modifier.sourceCardId.startsWith('aura-') &&
      !(blankGranted && modifier.layer === 1 && !modifier.sourceCardId.startsWith('aura-mod-'))
    );
    const typed = activeSources.flatMap(source => [
      ...(source.continuousEffects ?? []).flatMap((effect, index) => isEffectTarget(state, source, effect, target) ? [{
        layer: effect.layer, powerMod: dynamicPowerMod(state, activeSources, source, effect),
        ...(effect.symbolMod ? { symbolMod: effect.symbolMod } : {}),
        ...(effect.symbolAdd ? { symbolAdd: effect.symbolAdd } : {}),
        sourceCardId: `continuous:${source.instanceId}:${index}`
      }] : []),
      ...(source.cardTextContinuousEffects ?? []).flatMap((effect, index) => isEffectTarget(state, source, effect, target) ? [{
        layer: effect.layer, powerMod: dynamicPowerMod(state, activeSources, source, effect),
        ...(effect.symbolMod ? { symbolMod: effect.symbolMod } : {}),
        ...(effect.symbolAdd ? { symbolAdd: effect.symbolAdd } : {}),
        sourceCardId: `card-text-continuous:${source.instanceId}:${index}`
      }] : []),
      // Phase 9.3: AI-compiled continuous effects registered from a validated
      // EffectAst. Evaluated by the SAME pipeline — no separate engine, no AI
      // call — and namespaced so they can never collide with parser or
      // legacy modifier ids.
      ...(source.aiCompiledContinuousEffects ?? []).flatMap((effect, index) =>
        isApplicableAiContinuousEffect(source, effect) && isEffectTarget(state, source, effect, target) ? [{
          layer: effect.layer, powerMod: dynamicPowerMod(state, activeSources, source, effect),
          ...(effect.symbolMod ? { symbolMod: effect.symbolMod } : {}),
          ...(effect.symbolAdd ? { symbolAdd: effect.symbolAdd } : {}),
          sourceCardId: `ai-continuous:${source.instanceId}:${index}`
        }] : [])
    ]);
    // Continuous keyword grants ("ได้รับ สามัคคี / เตะไข่ / ลูกฮึด") are recomputed
    // alongside the stat auras so combat keyword checks see them immediately.
    const grantedKeywords = blankGranted ? [] : [...new Set(activeSources.flatMap(source => [
      ...(source.continuousEffects ?? []),
      ...(source.cardTextContinuousEffects ?? []),
      ...(source.aiCompiledContinuousEffects ?? []).filter(effect => isApplicableAiContinuousEffect(source, effect))
    ].flatMap(effect => effect.grantKeyword && isEffectTarget(state, source, effect, target)
      ? [effect.grantKeyword] : [])))];
    const derived = [...legacyAuras(state, activeSources, target), ...typed]
      .filter(modifier => !(blankGranted && modifier.layer === 1 && !modifier.sourceCardId.startsWith('aura-mod-')))
      .sort((left, right) => left.layer - right.layer || left.sourceCardId.localeCompare(right.sourceCardId));
    return {
      ...target,
      layerModifiers: [...retained, ...derived],
      grantedKeywords: grantedKeywords.length ? grantedKeywords : undefined,
      attachedInstances: target.attachedInstances.map(recalculate)
    };
  };
  return {
    ...player,
    avatarZone: player.avatarZone.map(recalculate),
    constructZone: player.constructZone.map(recalculate),
    magicZone: player.magicZone.map(recalculate)
  };
}

function enforceModificationEquipLegality(state: GameState): GameState {
  const players = { ...state.players };
  const events: GameEvent[] = [];
  for (const playerId of state.playerOrder) {
    const player = players[playerId];
    if (!player) continue;
    const avatarZone = player.avatarZone.map(avatar => {
      const kept: CardInstance[] = [];
      for (const attached of avatar.attachedInstances) {
        if (attached.card.type !== 'Magic' || attached.card.subtype !== 'Modification') {
          kept.push(attached);
          continue;
        }
        const legality = checkModificationEquip(attached.card, avatar.card);
        if (legality.legal) {
          kept.push(attached);
          continue;
        }
        const ownerId = attached.originalOwnerId ?? attached.ownerId;
        const owner = players[ownerId];
        if (!owner) {
          kept.push(attached);
          continue;
        }
        players[ownerId] = { ...owner, hell: [...owner.hell, { ...attached, attachedInstances: [] }] };
        events.push({
          type: 'CARD_MOVED', instanceId: attached.instanceId, ownerId, controllerId: attached.controllerId,
          from: `${playerId}:attached:${avatar.instanceId}`, to: `${ownerId}:hell`, actorId: avatar.controllerId,
          eventId: `${state.id}:${state.gameEvents?.length ?? 0}:equip-illegal:${attached.instanceId}:${avatar.instanceId}`
        });
        events.push({
          type: 'CARD_LEFT_FIELD', instanceId: attached.instanceId, ownerId, controllerId: attached.controllerId,
          actorId: avatar.controllerId,
          eventId: `${state.id}:${state.gameEvents?.length ?? 0}:equip-illegal-left:${attached.instanceId}:${avatar.instanceId}`
        });
      }
      return kept.length === avatar.attachedInstances.length ? avatar : { ...avatar, attachedInstances: kept };
    });
    players[playerId] = { ...players[playerId], avatarZone };
  }
  const next = { ...state, players };
  return events.length ? appendGameEvents(next, events) : next;
}

/** Rebuilds only derived source-based modifiers; printed card.power is never mutated. */
export function recomputeContinuousEffects(state: GameState): GameState {
  const legallyEquippedState = enforceModificationEquipLegality(state);
  const activeCards = activeFieldCards(legallyEquippedState);
  const sources = activeCards.filter(card => card.card.type === 'Avatar' || card.card.type === 'Construct' || card.card.subtype === 'Land');
  const activeSourceIds = new Set(activeCards.map(card => card.instanceId));
  const cleanShields = (card: CardInstance): CardInstance => {
    const { registeredActivatedAbilities: _oldActivated, registeredContinuousAbilities: _oldContinuous,
      cardTextContinuousEffects: _oldTextEffects, ...base } = card;
    const blanked = isAbilityBlankedOnField(card, legallyEquippedState);
    const active = !blanked && activeSourceIds.has(card.instanceId) &&
      (card.card.type === 'Avatar' || card.card.type === 'Construct' || card.card.subtype === 'Land');
    const parsed = active ? parseCardText(card.card) : undefined;
    // Printed continuous protections ("สว นาโนแมชชีน") register typed DESTRUCTION
    // shields scoped to their printed condition while the source stays on the field.
    const printedShields = active && parsed?.status === 'PARSED_READY' ? parseProtectionShields(card.card) : [];
    const shieldInstances: PreventionShield[] = printedShields.map((condition, index) => ({
      id: `printed-protection:${card.instanceId}:${index}`,
      kind: 'DESTRUCTION' as const,
      ...(Object.keys(condition).length ? { condition } : {})
    }));
    const controlImmune = active && parsed?.status === 'PARSED_READY' ? hasControlChangeImmunityText(card.card) : false;
    const filteredShields = card.preventionShields?.filter(shield => !shield.sourceInstanceId || activeSourceIds.has(shield.sourceInstanceId));
    return {
      ...base,
      ...(shieldInstances.length || filteredShields ? { preventionShields: [...(filteredShields ?? []), ...shieldInstances] } : {}),
      ...(controlImmune ? { controlChangeImmune: true } : {}),
      ...(blanked ? {} : parsed ? {
        // Activated abilities and event triggers register per clause: a clause the
        // adapter fully parsed stays usable even when a sibling clause keeps the
        // card status UNSUPPORTED (each clause fails closed on its own unresolved list).
        registeredActivatedAbilities: parsed.clauses.filter(clause => clause.timing.mode === 'ACTIVATED'),
        ...(parsed.status === 'PARSED_READY' ? {
          registeredContinuousAbilities: parsed.clauses.filter(clause => clause.timing.mode === 'CONTINUOUS'),
          cardTextContinuousEffects: parsed.continuousEffects
        } : {}),
        // Event clauses ("จุติ : …", "คำสั่งเสีย : …") register as typed triggers
        // so dispatchTriggersForEvent can queue them into the Reaction Window.
        // Explicitly-registered triggerAbilities on the instance are preserved:
        // the parsed registration only fills instances that carry none.
        ...(card.triggerAbilities ? {} : {
          triggerAbilities: parsed.clauses
            .map((clause, index) => toTriggerAbility(clause, `${card.instanceId}:trigger:${index}`, card.controllerId,
              { state: legallyEquippedState, sourceInstanceId: card.instanceId }))
            .filter((ability): ability is NonNullable<typeof ability> => ability !== null)
        })
      } : {}),
      attachedInstances: card.attachedInstances.map(cleanShields)
    };
  };
  const cleanPlayer = (player: PlayerState): PlayerState => ({
    ...player,
    preventionShields: player.preventionShields?.filter(shield => !shield.sourceInstanceId || activeSourceIds.has(shield.sourceInstanceId)),
    deck: player.deck.map(cleanShields),
    hand: player.hand.map(cleanShields),
    lifeDeck: player.lifeDeck.map(cleanShields),
    avatarZone: player.avatarZone.map(cleanShields),
    constructZone: player.constructZone.map(cleanShields),
    magicZone: player.magicZone.map(cleanShields),
    hell: player.hell.map(cleanShields),
    darkDimension: player.darkDimension.map(cleanShields)
  });
  const cleanedPlayers = Object.fromEntries(Object.entries(legallyEquippedState.players).map(([id, player]) => [id, cleanPlayer(player)]));
  const cleanedLand = legallyEquippedState.landMagicZone ? cleanShields(legallyEquippedState.landMagicZone) : null;
  const cleanedState = { ...legallyEquippedState, players: cleanedPlayers, landMagicZone: cleanedLand };
  const cleanedSources = activeFieldCards(cleanedState).filter(card => card.card.type === 'Avatar' || card.card.type === 'Construct' || card.card.subtype === 'Land');
  const firstPass = Object.fromEntries(Object.entries(cleanedState.players).map(([id, player]) => [id, recalculatePlayer(cleanedState, player, cleanedSources)]));
  // A second pass lets count-driven auras (e.g. BT03-032 "+1 per Insect Avatar")
  // see the Symbol additions applied in the same recompute.
  const onceState = { ...cleanedState, players: firstPass };
  const onceSources = activeFieldCards(onceState).filter(card => card.card.type === 'Avatar' || card.card.type === 'Construct' || card.card.subtype === 'Land');
  const players = Object.fromEntries(Object.entries(onceState.players).map(([id, player]) => [id, recalculatePlayer(onceState, player, onceSources)]));
  return { ...onceState, players };
}

export function expirePreventionShieldsAt(state: GameState, timing: PreventionShield['expiresAt'], playerId?: string): GameState {
  if (!timing) return state;
  const expire = (card: CardInstance): CardInstance => ({
    ...card,
    preventionShields: card.preventionShields?.filter(shield => shield.expiresAt !== timing),
    attachedInstances: card.attachedInstances.map(expire)
  });
  const players = Object.fromEntries(Object.entries(state.players).map(([id, player]) => {
    const mayExpire = playerId === undefined || id === playerId;
    if (!mayExpire) return [id, player];
    return [id, {
      ...player,
      preventionShields: player.preventionShields?.filter(shield => shield.expiresAt !== timing),
      deck: player.deck.map(expire), hand: player.hand.map(expire), lifeDeck: player.lifeDeck.map(expire),
      avatarZone: player.avatarZone.map(expire), constructZone: player.constructZone.map(expire),
      magicZone: player.magicZone.map(expire), hell: player.hell.map(expire), darkDimension: player.darkDimension.map(expire)
    }];
  }));
  const landMagicZone = state.landMagicZone && (playerId === undefined || state.landMagicZone.controllerId === playerId)
    ? expire(state.landMagicZone)
    : state.landMagicZone;
  return { ...state, players, landMagicZone };
}
