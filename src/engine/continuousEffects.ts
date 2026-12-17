import type { CardInstance, ContinuousPowerEffect, GameState, PlayerState, PreventionShield } from './types';
import { avatarHasColor, avatarHasSymbol, calculateEffectiveColor, calculateEffectiveSymbol, cardMatchesDelimitedName, cardMatchesName, getEffectiveColors, hasOneForAllEquipped, isBt12042AttackRestrictedCard, symbolMatches } from './layers';
import {
  buildBt11064NatActivatedClause,
  hasControlChangeImmunityText,
  hasNatInheritAttachedRule,
  parseCardText,
  parseProtectionShields,
  toTriggerAbility
} from './cardTextAdapter';
import { appendGameEvents, type GameEvent } from './gameEvents';
import { checkModificationEquip } from './equipLegality';

function flattenFieldCard(card: CardInstance): CardInstance[] {
  return [card, ...card.attachedInstances.flatMap(flattenFieldCard)];
}

export function isCardAbilitiesBlanked(card: CardInstance, turnNumber: number): boolean {
  if (card.card.type !== 'Avatar') return false;
  if (
    card.abilitiesBlankedUntilTurnNumber !== undefined &&
    card.abilitiesBlankedUntilTurnNumber >= turnNumber
  ) {
    return true;
  }
  // BT02-056 / PRMO-041 ("ขวานเงิน"): blanks all printed/active abilities of the equipped Avatar
  // unless the Avatar is immune to all Magic Cards.
  if (!card.immuneToAllMagic) {
    const hasSilverAxe = (card.attachedInstances ?? []).some(att =>
      att.card.type === 'Magic' &&
      att.card.subtype === 'Modification' &&
      (att.card.printId === 'BT02-056' ||
        att.card.printId.startsWith('BT02-056-') ||
        att.card.printId === 'PRMO-041' ||
        att.card.printId.startsWith('PRMO-041-') ||
        /ความสามารถของ\s*Avatar\s*ที่สวมใส่การ์ดใบนี้ที่มีอยู่ทั้งหมดจะไร้ผล/.test(att.card.mainEffect ?? ''))
    );
    if (hasSilverAxe) return true;
  }
  return false;
}

/** Counts distinct Avatar names in `playerId`'s Hell whose effective name matches `nameQuery`. */
export function countDistinctNamedAvatarsInHell(
  state: Pick<GameState, 'players'>,
  playerId: string,
  nameQuery: string
): number {
  const player = state.players[playerId];
  if (!player) return 0;
  const distinctNames = new Set<string>();
  for (const card of player.hell) {
    if (card.card.type !== 'Avatar') continue;
    if (!cardMatchesName(card, nameQuery, false)) continue;
    distinctNames.add((card.nameOverride ?? card.card.name).trim());
  }
  return distinctNames.size;
}

function activeFieldCards(state: GameState): CardInstance[] {
  return [
    ...state.playerOrder.flatMap(playerId => {
      const player = state.players[playerId];
      return player ? [
        ...player.avatarZone.flatMap(flattenFieldCard),
        ...player.constructZone.flatMap(flattenFieldCard),
        ...player.magicZone.flatMap(flattenFieldCard)
      ] : [];
    }),
    ...(state.landMagicZone ? flattenFieldCard(state.landMagicZone) : [])
  ];
}

/**
 * Phase 9.3 defense-in-depth: an AI-compiled continuous effect may only be
 * applied when its layer assignment is unambiguous under Rule Book 3.2
 * pp.15-17 — Layer 1 is a strictly self-targeting effect on a source Avatar,
 * everything else is a Layer 2 indirect aura. Anything else fails closed
 * (the effect is not applied) instead of being silently reinterpreted.
 */
function isApplicableAiContinuousEffect(source: CardInstance, effect: ContinuousPowerEffect): boolean {
  const isAttachedModHostBuff =
    source.card.type === 'Magic' &&
    source.card.subtype === 'Modification' &&
    effect.onlyAttachedHost === true;
  if (isAttachedModHostBuff) {
    return effect.layer === 1;
  }
  const selfTargeted = effect.targetSelf === true;
  if (selfTargeted && effect.layer !== 1) return false;
  if (!selfTargeted && effect.layer !== 2) return false;
  if (effect.layer === 1 && source.card.type !== 'Avatar') return false;
  return true;
}

function normalizeColorToken(color: string | undefined): string {
  return (color ?? '').trim().replace(/^สี/, '');
}

function isEffectTarget(state: GameState, source: CardInstance, effect: ContinuousPowerEffect, target: CardInstance): boolean {
  const activePlayerId = state.playerOrder[state.currentTurnPlayerIndex];
  if (effect.onlyDuringOwnBattlePhase) {
    if (state.currentPhase !== 'BATTLE' || activePlayerId !== source.controllerId) return false;
  }
  if (effect.onlyDuringTurn === 'self' && activePlayerId !== source.controllerId) return false;
  if (effect.onlyDuringTurn === 'opponent' && activePlayerId === source.controllerId) return false;
  if (effect.requiresCritical && !state.players[source.controllerId]?.isCritical) return false;
  if (effect.requiresLandNamed) {
    if (!state.landMagicZone || !cardMatchesName(state.landMagicZone, effect.requiresLandNamed, false)) return false;
  }
  if (effect.requiresOpponentFaceDownLife) {
    const oppHasFaceDown = state.playerOrder.some(
      pid => pid !== source.controllerId && (state.players[pid]?.lifeDeck.some(l => !l.isFaceUp) ?? false)
    );
    if (!oppHasFaceDown) return false;
  }
  if (effect.requiresDistinctColorsOnField !== undefined) {
    const controller = state.players[source.controllerId];
    const distinctColors = new Set(
      (controller?.avatarZone ?? [])
        .flatMap(av => getEffectiveColors(av).map(c => normalizeColorToken(c)))
        .filter(c => Boolean(c) && c !== 'ไร้สี')
    );
    if (distinctColors.size < effect.requiresDistinctColorsOnField) return false;
  }
  if (effect.requiresUniqueSymbolsMinAvatars !== undefined) {
    const avatars = state.players[source.controllerId]?.avatarZone ?? [];
    if (avatars.length < effect.requiresUniqueSymbolsMinAvatars) return false;
    const seenSymbols = new Set<string>();
    for (const av of avatars) {
      const syms = (calculateEffectiveSymbol(av) ?? '').split(/\s+/).filter(Boolean);
      for (const s of syms) {
        if (seenSymbols.has(s)) return false;
        seenSymbols.add(s);
      }
    }
  }
  if (effect.requiresHellCount) {
    const req = effect.requiresHellCount;
    const targetPlayerIds = req.controller === 'opponent'
      ? state.playerOrder.filter(pid => pid !== source.controllerId)
      : [source.controllerId];
    const matching = targetPlayerIds.flatMap(pid => (state.players[pid]?.hell ?? []).filter(card => {
      if (req.cardType && card.card.type !== req.cardType) return false;
      if (req.symbol && !avatarHasSymbol(card, req.symbol)) return false;
      if (req.nameIncludes && !cardMatchesName(card, req.nameIncludes, false)) return false;
      return true;
    }));
    const actualCount = req.uniqueNames
      ? new Set(matching.map(c => c.card.name.trim())).size
      : matching.length;
    if (actualCount < req.count) return false;
  }
  if (effect.targetCardType && target.card.type !== effect.targetCardType) return false;
  if (effect.targetSelf && target.instanceId !== source.instanceId) return false;
  if (effect.excludeSelf && target.instanceId === source.instanceId) return false;
  const mustBeAttachedHost =
    effect.onlyAttachedHost === true ||
    (source.card.type === 'Magic' && source.card.subtype === 'Modification' && effect.layer === 1) ||
    (
      source.card.type === 'Magic' &&
      source.card.subtype === 'Modification' &&
      !effect.targetSymbol &&
      !effect.targetSymbols?.length &&
      !effect.targetNameIncludes &&
      !effect.targetExactNames?.length &&
      !effect.targetDelimitedNames?.length &&
      effect.targetController !== 'OPPONENT' &&
      effect.targetController !== 'ANY'
    );
  if (mustBeAttachedHost) {
    const attachedToTarget = target.attachedInstances.some(att => att.instanceId === source.instanceId);
    if (!attachedToTarget) return false;
  }
  const relation = effect.targetController ?? 'SOURCE_CONTROLLER';
  if (relation === 'SOURCE_CONTROLLER' && target.controllerId !== source.controllerId) return false;
  if (relation === 'OPPONENT' && target.controllerId === source.controllerId) return false;
  if (effect.targetColor && !avatarHasColor(target, effect.targetColor)) return false;
  if (effect.targetTextIncludes && !(target.card.mainEffect ?? '').includes(effect.targetTextIncludes)) return false;
  if (effect.targetExactCost !== undefined && (target.card.cost ?? 0) !== effect.targetExactCost) return false;
  if (effect.targetMaxCost !== undefined && (target.card.cost ?? 0) > effect.targetMaxCost) return false;
  if (effect.targetExactGem !== undefined && (target.card.gem ?? 0) !== effect.targetExactGem) return false;
  if (effect.targetExactBasePower !== undefined && (target.card.power ?? 0) !== effect.targetExactBasePower) return false;
  const targetSymbols = effect.targetSymbols ?? (effect.targetSymbol ? [effect.targetSymbol] : []);
  // For symbol-add and per-symbol-count auras the {symbol X} token names the
  // granted/counted Symbol, not a target filter (BT03-032 counts its own new
  // Symbol); filtering on it would make the aura self-defeating.
  if (!effect.symbolAdd && !effect.perSymbolCountPower &&
    targetSymbols.length > 0 && !targetSymbols.some(symbol => symbolMatches(calculateEffectiveSymbol(target), symbol))) return false;
  if (effect.targetNameIncludes && !cardMatchesName(target, effect.targetNameIncludes, false)) return false;
  if (effect.targetExactNames?.length && !effect.targetExactNames.some(name => cardMatchesName(target, name, true))) return false;
  if (effect.targetDelimitedNames?.length && !effect.targetDelimitedNames.some(name => cardMatchesDelimitedName(target, name))) return false;
  // "ตราบเท่าที่ Avatar Zone ฝ่ายเรามี "X"": the aura lives only while that named
  // ally is on the source controller's Avatar Zone (คุณเก่งพลังช้าง / ทนายกิ๊บ / ทนายเตะปาก).
  if (effect.requiresAllyNamed) {
    const allyPresent = state.playerOrder.some(playerId => playerId === source.controllerId &&
      state.players[playerId]?.avatarZone.some(ally => cardMatchesName(ally, effect.requiresAllyNamed!, false)));
    if (!allyPresent) return false;
  }
  if (effect.requiresAllyDelimitedName) {
    const allyPresent = state.playerOrder.some(playerId => playerId === source.controllerId &&
      state.players[playerId]?.avatarZone.some(ally => cardMatchesDelimitedName(ally, effect.requiresAllyDelimitedName!)));
    if (!allyPresent) return false;
  }
  if (effect.requiresOtherAllyNamed) {
    const otherAllyPresent = state.playerOrder.some(playerId => playerId === source.controllerId &&
      state.players[playerId]?.avatarZone.some(ally =>
        ally.instanceId !== source.instanceId && cardMatchesName(ally, effect.requiresOtherAllyNamed!, false)));
    if (!otherAllyPresent) return false;
  }
  if (effect.requiresMinMatchingAvatars) {
    const controller = state.players[source.controllerId];
    const matchingCount = (controller?.avatarZone ?? []).filter(ally =>
      effect.requiresMinMatchingAvatars!.names.some(name => cardMatchesName(ally, name, false))
    ).length;
    if (matchingCount < effect.requiresMinMatchingAvatars.count) return false;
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
  const adds = [...new Set(sources.flatMap(source => [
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
  state: GameState, sources: CardInstance[], source: CardInstance, effect: ContinuousPowerEffect, target?: CardInstance
): number {
  if (effect.overridePowerIfHostNamed && target && cardMatchesName(target, effect.overridePowerIfHostNamed.name, false)) {
    return effect.overridePowerIfHostNamed.powerMod;
  }
  if (effect.perFaceUpLifePower !== undefined) {
    const scope = effect.perFaceUpLifeScope ?? 'self';
    const faceUpLife = state.playerOrder.reduce((sum, pid) => {
      const isSelf = pid === source.controllerId;
      if (scope === 'self' && !isSelf) return sum;
      if (scope === 'opponent' && isSelf) return sum;
      return sum + (state.players[pid]?.lifeDeck.filter(card => card.isFaceUp).length ?? 0);
    }, 0);
    return effect.perFaceUpLifePower * faceUpLife;
  }
  if (effect.perSymbolCountPower !== undefined) {
    const scope = effect.perSymbolCountPower.controller ?? 'any';
    const count = state.playerOrder.reduce((total, playerId) => {
      if (scope === 'self' && playerId !== source.controllerId) return total;
      if (scope === 'opponent' && playerId === source.controllerId) return total;
      return total +
        (state.players[playerId]?.avatarZone.filter(avatar =>
          symbolMatches(effectiveSymbolWithActiveAdds(state, sources, avatar), effect.perSymbolCountPower!.symbol)).length ?? 0);
    }, 0);
    return effect.perSymbolCountPower.amount * count;
  }
  if (effect.perHellNamedUniquePower !== undefined) {
    const spec = effect.perHellNamedUniquePower;
    const hell = state.players[source.controllerId]?.hell ?? [];
    const matching = hell.filter(card => {
      if (spec.cardType && card.card.type !== spec.cardType) return false;
      if (spec.symbol && !avatarHasSymbol(card, spec.symbol)) return false;
      if (spec.nameIncludes && !cardMatchesName(card, spec.nameIncludes, false)) return false;
      return true;
    });
    const count = spec.uniqueNames
      ? new Set(matching.map(c => c.card.name.trim())).size
      : matching.length;
    return spec.amount * count;
  }
  if (effect.perFieldNamedCountPower !== undefined) {
    const controller = state.players[source.controllerId];
    const targetName = effect.perFieldNamedCountPower.name;
    const fieldAvatars = controller
      ? [...controller.avatarZone, ...controller.magicZone.filter(card => card.card.type === 'Avatar')]
      : [];
    const count = fieldAvatars.filter(avatar => cardMatchesName(avatar, targetName, false)).length;
    return effect.perFieldNamedCountPower.amount * count;
  }
  if (effect.perAttachedCountPower !== undefined) {
    return effect.perAttachedCountPower * source.attachedInstances.length;
  }
  return effect.powerMod;
}

function cardPowerMod(card: CardInstance): number {
  const match = card.card.mainEffect.match(/POWER\s*([+-])\s*(\d+)/i);
  return match ? Number.parseInt(match[2], 10) * (match[1] === '-' ? -1 : 1) : 0;
}

function isTargetImmuneToSourceCard(target: CardInstance, source: CardInstance): boolean {
  if (target.immuneToAllMagic && source.card.type === 'Magic') return true;
  if (target.immuneToCardSymbols?.length) {
    const srcSymbol = calculateEffectiveSymbol(source);
    if (srcSymbol && target.immuneToCardSymbols.some(sym => symbolMatches(srcSymbol, sym))) return true;
  }
  return false;
}

function legacyAuras(state: GameState, sources: CardInstance[], target: CardInstance): Array<{ layer: 1 | 2; powerMod: number; symbolMod?: string; sourceCardId: string }> {
  if (target.card.type !== 'Avatar') return [];
  const result: Array<{ layer: 1 | 2; powerMod: number; symbolMod?: string; sourceCardId: string }> = [];
  for (const attached of target.attachedInstances) {
    if (isTargetImmuneToSourceCard(target, attached)) continue;
    if (attached.aiCompiledContinuousEffects?.length) continue;
    const text = attached.card.mainEffect ?? '';
    // Skip conditional-grant Modifications (e.g. BT11-064, BT12-068 Ascalon),
    // attack-only Modifications (e.g. BT06-056 เท่ระเบิด !!!!), and BT11-068 (dynamic transfer scaling)
    // whose POWER text is handled authoritatively elsewhere.
    if (attached.card.printId === 'BT11-068' || /หาก Avatar ที่สวมใส่ คือ|เมื่อ Avatar ที่สวมใส่การ์ดใบนี้ สั่งโจมตี|ถ้า Avatar ที่สวมใส่การ์ดใบนี้ชื่อว่า\s*"ฮิมไลน์"|ทุกครั้งที่มีการเปลี่ยน\s*Avatar\s*ที่สวมใส่การ์ดใบนี้/.test(text)) continue;
    let powerMod = cardPowerMod(attached);
    const conditionalPower = text.match(/ถ้า\s+Avatar\s+ที่สวมใส่การ์ดใบนี้(?:คือ|ชื่อ)\s*["“]([^"”]+)["”][\s\S]{0,60}?POWER\s*([+-])\s*(\d+)\s*แทน/u);
    if (conditionalPower && target.card.name.includes(conditionalPower[1])) {
      powerMod = Number(conditionalPower[3]) * (conditionalPower[2] === '-' ? -1 : 1);
    }
    const symbolMod = text.match(/(?:ถูกเปลี่ยน|เปลี่ยน)\s*Symbol\s*(?:เป็น)?\s*\{?([^}\n.]+)\}?/i)?.[1]?.trim();
    if (attached.card.type === 'Magic' && attached.card.subtype === 'Modification' && (powerMod !== 0 || symbolMod)) {
      result.push({ layer: 1, powerMod, ...(symbolMod ? { symbolMod } : {}), sourceCardId: `aura-mod-${attached.instanceId}` });
    } else if (attached.card.type === 'Avatar' && !isCardAbilitiesBlanked(attached, state.turnNumber)) {
      // CC01-014 ("วูตาตู"): while attached to an Avatar, sets host Symbol to {Symbol ผี} and grants POWER +3.
      const isCc01014 =
        attached.card.printId === 'CC01-014' ||
        attached.card.printId.startsWith('CC01-014-') ||
        /Avatar\s*ใบที่สวมใส่การ์ดใบนี้\s*จะถูกเปลี่ยน\s*Symbol\s*เป็น\s*\{\s*[Ss]ymbol\s+ผี\s*\}\s*POWER\s*ของ\s*Avatar\s*ที่สวมใส่\s*POWER\s*\+\s*3/i.test(text);
      if (isCc01014) {
        result.push({ layer: 1, powerMod: 3, symbolMod: 'ผี', sourceCardId: `aura-mod-${attached.instanceId}` });
        continue;
      }
      const equipBuff = text.match(/Avatar\s*(?:["“]?([^"”\s]+)["”]?\s*)?ที่สวม(?:ใส่)?(?:การ์ด|ใบ)?นี้\s*POWER\s*([+-])\s*(\d+)/u);
      if (equipBuff && (!equipBuff[1] || cardMatchesName(target, equipBuff[1]))) {
        const modVal = Number.parseInt(equipBuff[3], 10) * (equipBuff[2] === '-' ? -1 : 1);
        if (modVal !== 0) {
          result.push({ layer: 1, powerMod: modVal, sourceCardId: `aura-mod-${attached.instanceId}` });
        }
      }
    }
  }
  for (const source of sources) {
    if (isTargetImmuneToSourceCard(target, source)) continue;
    const text = source.card.mainEffect ?? '';
    // A source whose continuous text is already covered by the parser or by a
    // Phase 9.3 AI registration must not ALSO contribute a legacy heuristic
    // aura — that would double-count the same printed effect.
    if (source.cardTextContinuousEffects?.length || source.aiCompiledContinuousEffects?.length ||
      isPrmo140Mako(source) ||
      (text.includes('ต่อเนื่อง') && !source.registeredContinuousAbilities?.length)) continue;
    const powerMod = cardPowerMod(source);
    if (powerMod === 0 || source.instanceId === state.landMagicZone?.instanceId) continue;
    if (source.card.type === 'Avatar' && !text.includes('ต่อเนื่อง')) continue;
    if (source.card.type !== 'Avatar' && source.card.type !== 'Construct') continue;
    const isSelf = source.instanceId === target.instanceId;
    const appliesToAll = !text.includes('ชื่อ') && !text.includes('{symbol');
    const matchesSymbol = /\{symbol\s+([^}]+)\}/.exec(text)?.[1];
    const matchesTribe = !!matchesSymbol && avatarHasSymbol(target, matchesSymbol);
    if (isSelf || appliesToAll || matchesTribe) {
      result.push({ layer: 2, powerMod, sourceCardId: `aura-cont-${source.instanceId}` });
    }
  }
  const land = state.landMagicZone;
  if (land && !isTargetImmuneToSourceCard(target, land)) {
    const text = land.card.mainEffect ?? '';
    // SD02-020 ("สมชาย ห้องเช่าถูกๆ") applies ONLY on attack declaration until end of battle,
    // and SD07-019 ("เมืองลกเอี๋ยง") is handled authoritatively via cardTextContinuousEffects.
    const isAttackOnlyOrParsedLand =
      land.card.printId === 'SD02-020' ||
      land.card.printId.startsWith('SD02-020-') ||
      land.card.printId === 'SD07-019' ||
      land.card.printId.startsWith('SD07-019-') ||
      /ที่สั่งโจมตี\s*จนจบการต่อสู้นั้น/.test(text) ||
      /หากบน\s*Avatar Zone\s*ฝ่ายเรามี\s*Avatar\s*4\s*สี\s*ขึ้นไป/.test(text);
    if (land.cardTextContinuousEffects?.length || land.aiCompiledContinuousEffects?.length ||
      land.card.printId === 'BT11-070' ||
      isAttackOnlyOrParsedLand ||
      /ความสามารถ\s*ของการ์ดใบนี้จะเพิ่มขึ้นตามจำนวน\s*ต้นมะม่วง/.test(text) ||
      (text.includes('ต่อเนื่อง') && !land.registeredContinuousAbilities?.length)) return result;
    const powerMod = cardPowerMod(land);
    const appliesToAll = !text.includes('ชื่อ') && !text.includes('{symbol');
    const matchesSymbol = /\{symbol\s+([^}]+)\}/.exec(text)?.[1];
    const matchesTribe = !!matchesSymbol && avatarHasSymbol(target, matchesSymbol);
    const matchesNames = ['กุ่ย', 'ฮอล', 'นาย'].some(name => text.includes(name) && target.card.name.includes(name));
    if (powerMod !== 0 && (appliesToAll || matchesTribe || matchesNames)) {
      result.push({ layer: 2, powerMod, sourceCardId: `aura-land-${land.instanceId}` });
    }
  }
  return result;
}

function countMangoTreesInMagicZone(state: GameState, playerId: string): number {
  return (state.players[playerId]?.magicZone ?? []).filter(
    card => card.card.type === 'Avatar' && (card.nameOverride ?? card.card.name).trim() === 'ต้นมะม่วง'
  ).length;
}

function isMangoPlantAvatar(card: CardInstance): boolean {
  return (
    card.card.type === 'Avatar' &&
    cardMatchesName(card, 'มะม่วง') &&
    (calculateEffectiveSymbol(card) ?? card.card.symbol ?? '').includes('ต้นไม้')
  );
}

function isBt11070Land(card: CardInstance | null | undefined): card is CardInstance {
  if (!card || card.card.type !== 'Magic' || card.card.subtype !== 'Land') return false;
  return (
    card.card.printId === 'BT11-070' ||
    /ความสามารถ\s*ของการ์ดใบนี้จะเพิ่มขึ้นตามจำนวน\s*ต้นมะม่วง\s*ใน\s*Magic Zone\s*เรา/.test(card.card.mainEffect ?? '')
  );
}

function isBt10042Guardian(card: CardInstance): boolean {
  return (
    card.card.printId === 'BT10-042' ||
    /ตราบเท่าที่การ์ดใบนี้อยู่บน\s*Magic Zone\s*Avatar\s*ต้นมะม่วง\s*ทุกใบบน\s*Magic Zone\s*เราจะไม่ถูกทำลายจากความสามารถการ์ดฝ่ายตรงข้าม/.test(
      card.card.mainEffect ?? ''
    )
  );
}

function isPrmo140Mako(card: CardInstance): boolean {
  return (
    card.card.printId === 'PRMO-140' ||
    /ต่อเนื่อง\s+POWER\s*\+1\s*ตามจำนวน\s*ต้นมะม่วง\s*บน\s*Magic Zone\s*เรา/.test(card.card.mainEffect ?? '')
  );
}

function isCc03021MangoDragon(card: CardInstance): boolean {
  return (
    card.card.printId === 'CC03-021' ||
    /ต่อเนื่อง\s+ถ้า\s*Magic Zone\s*เรา\s*ไม่มี\s*Avatar\s*"มะม่วง"\s*ที่เป็น\s*\{\s*[Ss]ymbol\s+ต้นไม้\s*\}\s*ส่ง\s*Avatar\s*ใบนี้ลงนรก/i.test(
      card.card.mainEffect ?? ''
    )
  );
}

function recalculatePlayer(state: GameState, player: PlayerState, sources: CardInstance[]): PlayerState {
  const mangoTreeCount = countMangoTreesInMagicZone(state, player.id);
  const bt11070Land =
    state.landMagicZone &&
    !isCardAbilitiesBlanked(state.landMagicZone, state.turnNumber) &&
    isBt11070Land(state.landMagicZone)
      ? state.landMagicZone
      : null;
  const avatarZoneIds = new Set(player.avatarZone.map(card => card.instanceId));
  const recalculate = (target: CardInstance): CardInstance => {
    const retained = target.layerModifiers.filter(modifier =>
      !modifier.sourceCardId.startsWith('continuous:') && !modifier.sourceCardId.startsWith('card-text-continuous:') &&
      !modifier.sourceCardId.startsWith('ai-continuous:') && !modifier.sourceCardId.startsWith('aura-')
    );
    const applicableSources = sources.filter(source => !isTargetImmuneToSourceCard(target, source));
    const typed = applicableSources.flatMap(source => [
      ...(source.continuousEffects ?? []).flatMap((effect, index) => isEffectTarget(state, source, effect, target) ? [{
        layer: effect.layer, powerMod: dynamicPowerMod(state, applicableSources, source, effect, target),
        ...(effect.costMod !== undefined ? { costMod: effect.costMod } : {}),
        ...(effect.symbolMod ? { symbolMod: effect.symbolMod } : {}),
        ...(effect.symbolAdd ? { symbolAdd: effect.symbolAdd } : {}),
        sourceCardId: `continuous:${source.instanceId}:${index}`
      }] : []),
      ...(source.cardTextContinuousEffects ?? []).flatMap((effect, index) => isEffectTarget(state, source, effect, target) ? [{
        layer: effect.layer, powerMod: dynamicPowerMod(state, applicableSources, source, effect, target),
        ...(effect.costMod !== undefined ? { costMod: effect.costMod } : {}),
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
          layer: effect.layer, powerMod: dynamicPowerMod(state, applicableSources, source, effect, target),
          ...(effect.costMod !== undefined ? { costMod: effect.costMod } : {}),
          ...(effect.symbolMod ? { symbolMod: effect.symbolMod } : {}),
          ...(effect.symbolAdd ? { symbolAdd: effect.symbolAdd } : {}),
          sourceCardId: `ai-continuous:${source.instanceId}:${index}`
        }] : [])
    ]);
    // Continuous keyword grants ("ได้รับ สามัคคี / เตะไข่ / ลูกฮึด") are recomputed
    // alongside the stat auras so combat keyword checks see them immediately.
    const grantedKeywords = isCardAbilitiesBlanked(target, state.turnNumber)
      ? []
      : [...new Set(applicableSources.flatMap(source => [
          ...(source.continuousEffects ?? []),
          ...(source.cardTextContinuousEffects ?? []),
          ...(source.aiCompiledContinuousEffects ?? []).filter(effect => isApplicableAiContinuousEffect(source, effect))
        ].flatMap(effect => {
          if (!isEffectTarget(state, source, effect, target)) return [];
          const list: string[] = [];
          if (effect.grantKeyword) list.push(effect.grantKeyword);
          if (effect.grantKeywords?.length) list.push(...effect.grantKeywords);
          return list;
        })))];
    const auraControlImmune = applicableSources.some(source => [
      ...(source.continuousEffects ?? []),
      ...(source.cardTextContinuousEffects ?? []),
      ...(source.aiCompiledContinuousEffects ?? []).filter(effect => isApplicableAiContinuousEffect(source, effect))
    ].some(effect => effect.grantControlChangeImmune === true && isEffectTarget(state, source, effect, target)));
    const mangoDynamicMods: CardInstance['layerModifiers'] = [];
    if (avatarZoneIds.has(target.instanceId)) {
      if (bt11070Land && mangoTreeCount >= 2 && isMangoPlantAvatar(target) && !isTargetImmuneToSourceCard(target, bt11070Land)) {
        mangoDynamicMods.push({ layer: 2, powerMod: 1, sourceCardId: `aura-bt11-070:${bt11070Land.instanceId}` });
      }
      if (!isCardAbilitiesBlanked(target, state.turnNumber) && isPrmo140Mako(target) && mangoTreeCount > 0) {
        mangoDynamicMods.push({ layer: 2, powerMod: mangoTreeCount, sourceCardId: `aura-prmo-140:${target.instanceId}` });
      }
      // BT11-068 ("หนึ่งเดียวเพื่อทุกอย่าง"): attached host gets Layer 1 POWER +(1 + transfers).
      for (const att of target.attachedInstances) {
        if (isCardAbilitiesBlanked(att, state.turnNumber)) continue;
        const isOneForAll =
          att.card.printId === 'BT11-068' ||
          /ทุกครั้งที่มีการเปลี่ยน\s*Avatar\s*ที่สวมใส่การ์ดใบนี้\s*ความสามารถ\s*POWER\s*\+1\s*จะถูกเพิ่มขึ้นอีก\s*1/.test(att.card.mainEffect ?? '');
        if (!isOneForAll) continue;
        const bonus = 1 + Math.max(0, att.oneForAllTransfers ?? 0);
        mangoDynamicMods.push({
          layer: 1,
          powerMod: bonus,
          sourceCardId: `aura-bt11-068-one-for-all:${att.instanceId}`
        });
      }
    }
    const derived = [...legacyAuras(state, applicableSources, target), ...typed, ...mangoDynamicMods]
      .sort((left, right) => left.layer - right.layer || left.sourceCardId.localeCompare(right.sourceCardId));
    // BT01-020 / CC02-032 / ODY1-029 / PRMO-079 ("ศาลพระภูมิ"):
    // Continuous: while an unblanked "ศาลพระภูมิ" is on Avatar Zone AND another {symbol ผี} Avatar
    // (honoring live symbol changes such as CC01-014 วูตาตู) is on the same Avatar Zone,
    // opponent cannot choose Avatar "ศาลพระภูมิ" as an attack target.
    const isShrineProtectedTarget =
      avatarZoneIds.has(target.instanceId) &&
      cardMatchesName(target, 'ศาลพระภูมิ', false) &&
      player.avatarZone.some(shrine => {
        if (isCardAbilitiesBlanked(shrine, state.turnNumber)) return false;
        const isShrineSource =
          shrine.card.printId === 'BT01-020' ||
          shrine.card.printId.startsWith('BT01-020-') ||
          shrine.card.printId === 'CC02-032' ||
          shrine.card.printId.startsWith('CC02-032-') ||
          shrine.card.printId === 'ODY1-029' ||
          shrine.card.printId.startsWith('ODY1-029-') ||
          shrine.card.printId === 'PRMO-079' ||
          shrine.card.printId.startsWith('PRMO-079-') ||
          /ต่อเนื่อง\s+(?:ตราบเท่าที่|เมื่อ)มีการ์ด\s*Avatar\s*\{\s*[Ss]ymbol\s+ผี\s*\}\s*ใบอื่นบน\s*Avatar Zone\s*ฝ่ายเรา\s*อีกฝ่ายจะไม่สามารถเลือก\s*Avatar\s*["“]ศาลพระภูมิ["”]\s*เป็นเป้าหมาย(?:การ)?โจมตีได้/i.test(shrine.card.mainEffect ?? '');
        if (!isShrineSource) return false;
        return player.avatarZone.some(other =>
          other.instanceId !== shrine.instanceId && avatarHasSymbol(other, 'ผี')
        );
      });
    const nextAttackTargetPolicy = isShrineProtectedTarget
      ? { ...(target.attackTargetPolicy ?? {}), cannotBeTargeted: true }
      : target.attackTargetPolicy;
    return {
      ...target,
      layerModifiers: [...retained, ...derived],
      grantedKeywords: grantedKeywords.length ? grantedKeywords : undefined,
      ...(nextAttackTargetPolicy ? { attackTargetPolicy: nextAttackTargetPolicy } : {}),
      ...(auraControlImmune ? { controlChangeImmune: true } : {}),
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
        const hasLiveDrillSergeant = (players[playerId]?.avatarZone ?? []).some(ally =>
          !isCardAbilitiesBlanked(ally, state.turnNumber) &&
          (ally.card.printId === 'BT08-040' || /Avatar\s*\{\s*[Ss]ymbol\s+คน\s*\}\s*สีเขียว\s*ทุกใบบน\s*Avatar Zone\s*ฝ่ายเรา\s*ได้รับชื่อ\s*["“]ทหาร/.test(ally.card.mainEffect ?? ''))
        );
        const liveHostNames = hasLiveDrillSergeant && avatar.card.color === 'เขียว' && (avatar.symbolOverride ?? avatar.card.symbol ?? '').includes('คน')
          ? [...new Set([...(avatar.additionalNames ?? []), 'ทหาร'])]
          : avatar.additionalNames;
        const legality = checkModificationEquip(
          attached.card,
          avatar.card,
          { ...avatar, additionalNames: liveHostNames },
          attached.controllerId
        );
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

function enforceCc03021MangoRequirement(state: GameState): GameState {
  const players = { ...state.players };
  const events: GameEvent[] = [];
  for (const playerId of state.playerOrder) {
    const player = players[playerId];
    if (!player) continue;
    const hasMangoPlantInMagicZone = player.magicZone.some(isMangoPlantAvatar);
    if (hasMangoPlantInMagicZone) continue;
    const toRemove = player.avatarZone.filter(
      avatar => !isCardAbilitiesBlanked(avatar, state.turnNumber) && isCc03021MangoDragon(avatar)
    );
    if (toRemove.length === 0) continue;
    const removeIds = new Set(toRemove.map(avatar => avatar.instanceId));
    players[playerId] = {
      ...player,
      avatarZone: player.avatarZone.filter(avatar => !removeIds.has(avatar.instanceId))
    };
    for (const avatar of toRemove) {
      const ownerId = avatar.originalOwnerId ?? avatar.ownerId;
      const collectAttached = (items: CardInstance[]): CardInstance[] =>
        items.flatMap(item => [item, ...collectAttached(item.attachedInstances)]);
      for (const attached of collectAttached(avatar.attachedInstances)) {
        const attOwnerId = attached.originalOwnerId ?? attached.ownerId;
        const attOwner = players[attOwnerId];
        if (!attOwner) continue;
        players[attOwnerId] = {
          ...attOwner,
          hell: [...attOwner.hell, { ...attached, controllerId: attOwnerId, isRested: false, attachedInstances: [], layerModifiers: [] }]
        };
      }
      const owner = players[ownerId];
      if (!owner) continue;
      const cleanedAvatar: CardInstance = {
        ...avatar,
        controllerId: ownerId,
        isRested: false,
        attachedInstances: [],
        layerModifiers: [],
        nameOverride: undefined,
        symbolOverride: undefined,
        abilitiesBlankedUntilTurnNumber: undefined,
        grantedMangoLastWords: undefined
      };
      players[ownerId] = { ...owner, hell: [...owner.hell, cleanedAvatar] };
      events.push(
        {
          type: 'CARD_MOVED',
          instanceId: avatar.instanceId,
          ownerId,
          controllerId: avatar.controllerId,
          from: `${playerId}:avatarZone`,
          to: `${ownerId}:hell`,
          actorId: playerId,
          eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:cc03-021-no-mango:${avatar.instanceId}`
        },
        {
          type: 'CARD_LEFT_FIELD',
          instanceId: avatar.instanceId,
          ownerId,
          controllerId: avatar.controllerId,
          actorId: playerId,
          eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:cc03-021-left:${avatar.instanceId}`
        }
      );
    }
  }
  const next = { ...state, players };
  return events.length ? appendGameEvents(next, events) : next;
}

/** Rebuilds only derived source-based modifiers; printed card.power is never mutated. */
export function recomputeContinuousEffects(state: GameState): GameState {
  const legallyEquippedState = enforceCc03021MangoRequirement(enforceModificationEquipLegality(state));
  const activeCards = activeFieldCards(legallyEquippedState);
  const activeSourceIds = new Set(activeCards.filter(card => !isCardAbilitiesBlanked(card, legallyEquippedState.turnNumber)).map(card => card.instanceId));
  const avatarZoneIds = new Set(legallyEquippedState.playerOrder.flatMap(pid =>
    (legallyEquippedState.players[pid]?.avatarZone ?? []).map(c => c.instanceId)));
  const magicZoneIds = new Set(legallyEquippedState.playerOrder.flatMap(pid =>
    (legallyEquippedState.players[pid]?.magicZone ?? []).map(c => c.instanceId)));
  const bt11070ActiveLand =
    legallyEquippedState.landMagicZone &&
    !isCardAbilitiesBlanked(legallyEquippedState.landMagicZone, legallyEquippedState.turnNumber) &&
    isBt11070Land(legallyEquippedState.landMagicZone)
      ? legallyEquippedState.landMagicZone
      : null;
  const anyPlayerHasMangoTreeInMagicZone = legallyEquippedState.playerOrder.some(
    pid => countMangoTreesInMagicZone(legallyEquippedState, pid) >= 1
  );
  const isLockedByArthur = (card: CardInstance): boolean => {
    const lockedMap = legallyEquippedState.players[card.controllerId]?.arthurLockedAvatarNamesUntilTurn;
    if (!lockedMap) return false;
    const lockTurn = lockedMap[(card.nameOverride ?? card.card.name).trim()];
    return lockTurn !== undefined && lockTurn >= legallyEquippedState.turnNumber;
  };
  const cleanShields = (card: CardInstance): CardInstance => {
    const { registeredActivatedAbilities: _oldActivated, registeredContinuousAbilities: _oldContinuous,
      cardTextContinuousEffects: _oldTextEffects, additionalNames: _oldAdditionalNames, ...base } = card;
    const onAvatarZone = avatarZoneIds.has(card.instanceId);
    const arthurLocked = onAvatarZone && isLockedByArthur(card);
    const blanked = isCardAbilitiesBlanked(card, legallyEquippedState.turnNumber) || arthurLocked;
    const active = activeSourceIds.has(card.instanceId) &&
      (card.card.type === 'Avatar' || card.card.type === 'Construct' || card.card.subtype === 'Land');
    const onMagicZone = magicZoneIds.has(card.instanceId);
    const parsed = active && !blanked ? parseCardText(card.card) : undefined;
    // Printed continuous protections ("สว นาโนแมชชีน") register typed DESTRUCTION
    // shields scoped to their printed condition while the source stays on the field.
    const printedShields = active && !blanked && parsed?.status === 'PARSED_READY' ? parseProtectionShields(card.card) : [];
    const shieldInstances: PreventionShield[] = printedShields.map((condition, index) => ({
      id: `printed-protection:${card.instanceId}:${index}`,
      kind: 'DESTRUCTION' as const,
      ...(Object.keys(condition).length ? { condition } : {})
    }));
    const constructProtectionShields: PreventionShield[] = [];
    if (active && !blanked && card.card.type === 'Construct') {
      const text = card.card.mainEffect ?? '';
      if (/Construct\s*ใบนี้จะถูกทำลายได้จากการถูกโจมตีเท่านั้น/.test(text)) {
        constructProtectionShields.push({
          id: `construct-protection:${card.instanceId}:effect-only`,
          kind: 'DESTRUCTION',
          condition: { effectOnly: true }
        });
      }
      const bangRajanProtect = text.match(/ถ้าบน\s*Avatar Zone\s*ฝ่ายเรามี\s*Avatar\s*ที่มี\s*["“]([^"”]+)["”]\s*อยู่ใน\s*Text Box\s*การ์ดใบนี้ไม่สามารถถูกทำลาย\s*ด้วยความสามารถของการ์ด/);
      if (bangRajanProtect) {
        const needle = bangRajanProtect[1];
        const hasAlly = (legallyEquippedState.players[card.controllerId]?.avatarZone ?? [])
          .some(avatar => (avatar.card.mainEffect ?? '').includes(needle));
        if (hasAlly) {
          constructProtectionShields.push({
            id: `construct-protection:${card.instanceId}:effect-only`,
            kind: 'DESTRUCTION',
            condition: { effectOnly: true }
          });
        }
      }
    }
    const mangoAuraShields: PreventionShield[] = [];
    // BT10-042 ผู้พิทักษ์แห่งภาคีมะม่วง: while on Magic Zone, own "ต้นมะม่วง" on Magic Zone cannot be destroyed by opponent card abilities.
    if (
      onMagicZone &&
      card.card.type === 'Avatar' &&
      (card.nameOverride ?? card.card.name).trim() === 'ต้นมะม่วง'
    ) {
      const hasBt10042 = (legallyEquippedState.players[card.controllerId]?.magicZone ?? []).some(
        mzCard => !isCardAbilitiesBlanked(mzCard, legallyEquippedState.turnNumber) && isBt10042Guardian(mzCard)
      );
      if (hasBt10042) {
        mangoAuraShields.push({
          id: `mango-aura:bt10-042:${card.instanceId}`,
          kind: 'DESTRUCTION',
          condition: { effectOnly: true, opponentOnly: true }
        });
      }
    }
    // BT11-070 มะม่วงดราชิลด์ Tier 1 (>=1 ต้นมะม่วง): this Land Magic cannot be destroyed by card abilities.
    if (bt11070ActiveLand && card.instanceId === bt11070ActiveLand.instanceId && anyPlayerHasMangoTreeInMagicZone) {
      mangoAuraShields.push({
        id: `mango-aura:bt11-070-land:${card.instanceId}`,
        kind: 'DESTRUCTION',
        condition: { effectOnly: true }
      });
    }
    // BT11-070 มะม่วงดราชิลด์ Tier 3 (>=3 ต้นมะม่วง): own "มะม่วง" {ต้นไม้} Avatars on field cannot be targeted by opponent card abilities.
    if (
      bt11070ActiveLand &&
      (onAvatarZone || onMagicZone) &&
      isMangoPlantAvatar(card) &&
      countMangoTreesInMagicZone(legallyEquippedState, card.controllerId) >= 3
    ) {
      mangoAuraShields.push({
        id: `mango-aura:bt11-070-target:${card.instanceId}`,
        kind: 'TARGETING',
        condition: { opponentOnly: true }
      });
    }
    // CC03-002 ("พระนารายณ์ ผู้คุ้มครอง"): [Link พระอิศวร ผู้เมตตา] ต่อเนื่อง Avatar ใบนี้ไม่ถูกทำลายจากความสามารถการ์ด
    const godLinkShields: PreventionShield[] = [];
    if (
      onAvatarZone &&
      !blanked &&
      (card.card.printId === 'CC03-002' ||
        card.card.printId.startsWith('CC03-002-') ||
        (/\[Link\s+พระอิศวร\s+ผู้เมตตา\]/.test(card.card.mainEffect ?? '') &&
          /ต่อเนื่อง\s+Avatar\s+ใบนี้ไม่ถูกทำลายจากความสามารถการ์ด/.test(card.card.mainEffect ?? '')))
    ) {
      const hasLinkedShiva = (legallyEquippedState.players[card.controllerId]?.avatarZone ?? []).some(
        ally => ally.instanceId !== card.instanceId && cardMatchesName(ally, 'พระอิศวร ผู้เมตตา', false)
      );
      if (hasLinkedShiva) {
        godLinkShields.push({
          id: `god-link-protection:${card.instanceId}:effect-only`,
          kind: 'DESTRUCTION',
          condition: { effectOnly: true }
        });
      }
    }
    const allNewShields = [...shieldInstances, ...constructProtectionShields, ...mangoAuraShields, ...godLinkShields];
    const attachedControlImmune = onAvatarZone && card.attachedInstances.some(attached =>
      attached.card.type === 'Magic' && attached.card.subtype === 'Modification' && hasControlChangeImmunityText(attached.card));
    const controlImmune = Boolean(card.duoWithInstanceId) || attachedControlImmune ||
      (active && !blanked && parsed?.status === 'PARSED_READY' ? hasControlChangeImmunityText(card.card) : false);
    const filteredShields = blanked
      ? []
      : card.preventionShields?.filter(shield =>
          !shield.id.startsWith('construct-protection:') &&
          !shield.id.startsWith('printed-protection:') &&
          !shield.id.startsWith('mango-aura:') &&
          !shield.id.startsWith('god-link-protection:') &&
          (!shield.sourceInstanceId || activeSourceIds.has(shield.sourceInstanceId))
        );

    // Additional continuous names while on Avatar Zone:
    // - Self-declared additional names (e.g. BT11-033 เลอร์ติ๊ก สหายอัศวินตลิ่งชัน).
    // - BT08-040 จ่าอเวจี ทหารครูฝึก: Avatar {Symbol คน} สีเขียว ทุกใบบน Avatar Zone ฝ่ายเรา ได้รับชื่อ "ทหาร".
    const selfAdditionalNames = onAvatarZone && !blanked && parsed?.status === 'PARSED_READY'
      ? parsed.continuousEffects.flatMap(effect => effect.additionalNames ?? [])
      : [];
    const controllerAvatars = state.players[card.controllerId]?.avatarZone ?? [];
    const hasDrillSergeant = onAvatarZone && controllerAvatars.some(ally =>
      !isCardAbilitiesBlanked(ally, state.turnNumber) &&
      (ally.card.printId === 'BT08-040' || /Avatar\s*\{\s*[Ss]ymbol\s+คน\s*\}\s*สีเขียว\s*ทุกใบบน\s*Avatar Zone\s*ฝ่ายเรา\s*ได้รับชื่อ\s*["“]ทหาร/.test(ally.card.mainEffect ?? ''))
    );
    const cardEffectiveSymbol = card.symbolOverride ?? card.card.symbol ?? '';
    const drillSergeantGrant = hasDrillSergeant && card.card.color === 'เขียว' && cardEffectiveSymbol.includes('คน')
      ? ['ทหาร']
      : [];
    const additionalNames = [...new Set([...selfAdditionalNames, ...drillSergeantGrant])];

    // Collect activated abilities, continuous effects, and triggers from self + attached Modifications/Cards.
    const resolvedConstructActivated = active && !blanked && card.card.type === 'Construct' && parsed
      ? parsed.clauses.filter(clause => clause.timing.mode === 'ACTIVATED' && clause.unresolved.length === 0 && clause.effects.length > 0)
      : [];
    const activatedAbilities = parsed?.status === 'PARSED_READY' && !blanked
      ? [...parsed.clauses.filter(clause => clause.timing.mode === 'ACTIVATED')]
      : resolvedConstructActivated;
    const continuousEffectsList = !blanked && parsed && (parsed.status === 'PARSED_READY' || (active && card.card.type === 'Construct'))
      ? [...parsed.continuousEffects]
      : [];
    const attachedBattleTriggers: NonNullable<CardInstance['triggerAbilities']> = [];
    const inheritedTriggers: NonNullable<CardInstance['triggerAbilities']> = [];

    if (onAvatarZone && !blanked) {
      for (const attached of card.attachedInstances) {
        // BT11-064 ดาบแห่งแสงอรุณ & นัทคาลิเบอร์: conditional grants based on host name.
        if (attached.card.printId === 'BT11-064' || attached.card.name === 'ดาบแห่งแสงอรุณ & นัทคาลิเบอร์') {
          if (cardMatchesName(card, 'ไอ้นัท')) {
            activatedAbilities.push(buildBt11064NatActivatedClause());
          }
          if (cardMatchesName(card, 'เซอร์นัท')) {
            continuousEffectsList.push({
              layer: 2,
              powerMod: 1,
              targetCardType: 'Avatar',
              targetController: 'SOURCE_CONTROLLER',
              targetNameIncludes: 'อัศวินตลิ่งชัน',
              excludeSelf: true
            });
          }
        }
        // BT11-019 มีมมิ นักเรียนดีเด่น: when host battles, opposing battling Avatar becomes Purple until end of battle.
        const attachedParsed = parseCardText(attached.card);
        if (attachedParsed.status === 'PARSED_READY') {
          attachedParsed.clauses.forEach((clause, idx) => {
            if (clause.effects.some(effect => effect.kind === 'change_battle_opponent_color')) {
              const trigger = toTriggerAbility(clause, `${card.instanceId}:attached-trigger:${attached.instanceId}:${idx}`, card.controllerId,
                { state: legallyEquippedState, sourceInstanceId: card.instanceId });
              if (trigger) attachedBattleTriggers.push(trigger);
            }
          });
        }
        // P1.2: General Avatar-as-Equip & Named Inherit rules:
        // - Host rule: "ได้รับความสามารถของ ... ที่สวมใส่อยู่" (e.g. BT08-010/BT11-003 for ไอ้นัท, or general Avatar equip).
        // - Attached Avatar/Mod rule: attached clauses granting abilities/triggers while equipped (e.g. Tank Ranger, ริกกี้).
        const hostInheritMatch = (card.card.mainEffect ?? '').match(
          /ได้รับ\s*ความสามารถ(?:ทั้งหมด)?ของ\s*(?:Avatar|การ์ด)\s*(?:["“]([^"”]+)["”])?\s*ที่สวมใส่/
        );
        const inheritsByHostRule =
          (hasNatInheritAttachedRule(card.card) && cardMatchesName(attached, 'ไอ้นัท')) ||
          (hostInheritMatch !== null && (!hostInheritMatch[1] || cardMatchesName(attached, hostInheritMatch[1])));
        const isAttachedAvatarEquip = attached.card.type === 'Avatar' && !isCardAbilitiesBlanked(attached, legallyEquippedState.turnNumber);

        if (inheritsByHostRule || isAttachedAvatarEquip) {
          for (const clause of attachedParsed.clauses) {
            if (
              clause.timing.mode === 'ACTIVATED' &&
              clause.unresolved.length === 0 &&
              clause.effects.length > 0 &&
              (inheritsByHostRule || /ที่สวมใส่/.test(clause.source))
            ) {
              activatedAbilities.push(clause);
            }
          }
          if (inheritsByHostRule) {
            for (const ce of attachedParsed.continuousEffects) {
              if (ce.targetSelf || ce.targetController === 'SOURCE_CONTROLLER') {
                continuousEffectsList.push(ce);
              }
            }
          }
          attachedParsed.clauses.forEach((clause, idx) => {
            if (
              clause.timing.event &&
              clause.timing.event !== 'AVATAR_SUMMONED' &&
              clause.unresolved.length === 0 &&
              clause.effects.length > 0 &&
              (inheritsByHostRule || /ที่สวมใส่/.test(clause.source))
            ) {
              const trigger = toTriggerAbility(clause, `${card.instanceId}:inherited-trigger:${attached.instanceId}:${idx}`, card.controllerId,
                { state: legallyEquippedState, sourceInstanceId: card.instanceId });
              if (trigger) inheritedTriggers.push(trigger);
            }
          });
        }
      }
      // BT09-031 ลูเซเน่ โพลีกอน: +2 POWER if another "โพลีกอน"/"โพลิกอน" on own Avatar Zone, else +1 if another "จอมเวทย์".
      if (/ถ้าบน\s*Avatar Zone\s*ฝ่ายเรามี\s*["“]จอมเวทย์["”]\s*ใบอื่น\s*อยู่\s*POWER\s*\+1\s*แต่ถ้าบน\s*Avatar Zone\s*ฝ่ายเรามี\s*["“]โพล[ิี]กอน["”]\s*ใบอื่น\s*POWER\s*\+2\s*แทน/.test(card.card.mainEffect ?? '')) {
        const otherAllies = (legallyEquippedState.players[card.controllerId]?.avatarZone ?? [])
          .filter(ally => ally.instanceId !== card.instanceId);
        const hasOtherPolygon = otherAllies.some(ally => cardMatchesName(ally, 'โพลีกอน') || cardMatchesName(ally, 'โพลิกอน'));
        const hasOtherMage = otherAllies.some(ally => cardMatchesName(ally, 'จอมเวทย์'));
        const bonus = hasOtherPolygon ? 2 : hasOtherMage ? 1 : 0;
        if (bonus > 0) {
          continuousEffectsList.push({
            layer: 2,
            powerMod: bonus,
            targetCardType: 'Avatar',
            targetController: 'SOURCE_CONTROLLER',
            targetSelf: true
          });
        }
      }
      // BT09-002 เนอร์เกิ้ล เนียร์ สมาชิกลัทธิแห่หัว: +1 POWER to other "แห่หัว" Avatars normally, or +2 if summoned by พี่โปจิ.
      if (card.card.printId === 'BT09-002' || /ถ้า\s*Avatar\s*ใบนี้ถูก\s*อัญเชิญมาด้วยความสามารถของ\s*พี่โปจิ[\s\S]*POWER\s*\+\s*2/.test(card.card.mainEffect ?? '')) {
        const summonedByPochi = Boolean((card.summonedByCardName ?? '').replace(/\s+/g, '').includes('พี่โปจิเจ้าลัทธิแห่หัว'));
        continuousEffectsList.push({
          layer: 2,
          powerMod: summonedByPochi ? 2 : 1,
          targetCardType: 'Avatar',
          targetController: 'SOURCE_CONTROLLER',
          targetNameIncludes: 'แห่หัว',
          excludeSelf: true
        });
      }
      // BT06-022 แบงค์ผู้พิชิต: POWER +2 while controller has >= 5 distinct-named "แบงค์" Avatars in Hell.
      if (card.card.printId === 'BT06-022' || /ได้รับความสามารถเพิ่มตามจำนวน\s*Avatar\s*"แบงค์"\s*ที่ชื่อต่างกันในนรกเรา[\s\S]*5\s*ชื่อ\s*Avatar\s*ใบนี้\s*POWER\s*\+2/.test(card.card.mainEffect ?? '')) {
        if (countDistinctNamedAvatarsInHell(legallyEquippedState, card.controllerId, 'แบงค์') >= 5) {
          continuousEffectsList.push({
            layer: 1,
            powerMod: 2,
            targetCardType: 'Avatar',
            targetController: 'SOURCE_CONTROLLER',
            targetSelf: true
          });
        }
      }
      // BT08-059 / RM01-057 ดาบศักดิ์สิทธิ์ คาเรนต์: if equipped host is "มอเดรด", grants เตะไข่.
      if (
        cardMatchesName(card, 'มอเดรด', false) &&
        card.attachedInstances.some(att =>
          !isCardAbilitiesBlanked(att, legallyEquippedState.turnNumber) &&
          (att.card.printId === 'BT08-059' ||
            att.card.printId.startsWith('BT08-059-') ||
            att.card.printId === 'RM01-057' ||
            att.card.printId.startsWith('RM01-057-') ||
            /ถ้า\s*Avatar\s*ที่สวมใส่การ์ดใบนี้คือ\s*["“]มอเดรด["”]\s*จะได้รับ\s*เตะไข่/.test(att.card.mainEffect ?? ''))
        )
      ) {
        continuousEffectsList.push({
          layer: 1,
          powerMod: 0,
          targetCardType: 'Avatar',
          targetController: 'SOURCE_CONTROLLER',
          targetSelf: true,
          grantKeyword: 'เตะไข่'
        });
      }
    }

    // P1.1: Recompute continuous attack restriction ("การ์ดใบนี้โจมตีไม่ได้") and target policies.
    const rawText = card.card.mainEffect ?? '';
    const hasAiCannotAttack = onAvatarZone && !blanked && (
      (card.aiCompiledContinuousEffects ?? []).some(ce => ce.cannotAttack === true && (ce.targetSelf === true || !ce.onlyAttachedHost)) ||
      card.attachedInstances.some(att =>
        !isCardAbilitiesBlanked(att, legallyEquippedState.turnNumber) &&
        (att.aiCompiledContinuousEffects ?? []).some(ce => ce.cannotAttack === true && ce.onlyAttachedHost === true)
      )
    );
    const isBt12042MissingOneForAll = onAvatarZone && !blanked &&
      isBt12042AttackRestrictedCard(card) &&
      !hasOneForAllEquipped(card);
    const hasPrintedCannotAttack = arthurLocked || hasAiCannotAttack || isBt12042MissingOneForAll || (onAvatarZone && !blanked &&
      /(?:ต่อเนื่อง|คำสั่งเสีย|อัตโนมัติ).*?(?:การ์ด|Avatar)\s*(?:ใบนี้|ตัวนี้)\s*(?:โจมตีไม่ได้|ไม่สามารถ(?:สั่ง)?โจมตีได้)/.test(rawText) &&
      !/เมื่อการ์ดใบนี้เปลี่ยนการควบคุม/.test(rawText) &&
      !/ไม่มี\s*หนึ่งเดียวเพื่อทุกอย่าง\s*สวมใส่อยู่/.test(rawText));
    const mustTargetThisFirst = onAvatarZone && !blanked &&
      /ต้องเลือก\s*Avatar\s*(?:ใบนี้|ตัวนี้)\s*เป็นเป้าหมายการโจมตี/.test(rawText);
    const hasAiCannotBeTargeted = onAvatarZone && !blanked && (
      (card.aiCompiledContinuousEffects ?? []).some(
        ce => ce.cannotBeAttackTarget === true && (ce.targetSelf === true || !ce.onlyAttachedHost) &&
          isEffectTarget(legallyEquippedState, card, ce, card)
      ) ||
      card.attachedInstances.some(att =>
        !isCardAbilitiesBlanked(att, legallyEquippedState.turnNumber) &&
        (att.aiCompiledContinuousEffects ?? []).some(
          ce => ce.cannotBeAttackTarget === true && ce.onlyAttachedHost === true &&
            isEffectTarget(legallyEquippedState, att, ce, card)
        )
      )
    );
    const hasBt10045CannotBeTargeted = onAvatarZone && !blanked &&
      /ต่อเนื่อง\s+ตราบเท่าที่\s*Avatar Zone\s*ฝ่ายเรามี\s*"([^"]+)"[\s\S]{0,120}?Avatar\s*ใบนี้จะไม่สามารถถูกโจมตี/.test(rawText) &&
      (() => {
        const match = rawText.match(/ต่อเนื่อง\s+ตราบเท่าที่\s*Avatar Zone\s*ฝ่ายเรามี\s*"([^"]+)"/);
        const requiredName = match?.[1]?.trim();
        return requiredName
          ? (legallyEquippedState.players[card.controllerId]?.avatarZone ?? []).some(ally => cardMatchesName(ally, requiredName, false))
          : false;
      })();
    const hasUnconditionalPrintedCannotBeTargeted = onAvatarZone && !blanked &&
      rawText.split(/\r?\n/).some(line =>
        !/ตราบเท่าที่|ถ้า|หาก|สี(?:แดง|ฟ้า|เขียว|ม่วง|ไร้สี)/.test(line) &&
        /(?:การ์ด|Avatar)\s*(?:ใบนี้|ตัวนี้)\s*(?:ไม่สามารถ|จะไม่สามารถ)\s*(?:ถูก\s*เลือกเป็นเป้าหมายการโจมตี|ตกเป็นเป้า(?:หมาย)?การโจมตี)/.test(line)
      );
    const cannotBeTargetedByColors = onAvatarZone && !blanked
      ? [...new Set(
          rawText.split(/\r?\n/)
            .map(line => line.match(/ต่อเนื่อง\s+Avatar\s+สี(แดง|ฟ้า|เขียว|ม่วง|ไร้สี)\s+ของฝ่ายตรงข้ามจะไม่สามารถเลือก\s*Avatar\s*ใบนี้\s*เป็นเป้าหมายการโจมตีได้/)?.[1])
            .filter((color): color is string => Boolean(color))
        )]
      : [];
    const cannotBeTargeted = hasAiCannotBeTargeted || hasBt10045CannotBeTargeted || hasUnconditionalPrintedCannotBeTargeted;
    const attackTargetPolicy = mustTargetThisFirst || cannotBeTargeted || cannotBeTargetedByColors.length > 0
      ? {
          ...(mustTargetThisFirst ? { mustTargetThisFirst: true } : {}),
          ...(cannotBeTargeted ? { cannotBeTargeted: true } : {}),
          ...(cannotBeTargetedByColors.length > 0 ? { cannotBeTargetedByColors } : {})
        }
      : undefined;
    const immuneToAllMagic = onAvatarZone && !blanked &&
      (card.card.printId === 'BT10-038' || /ได้รับความสามารถตามจำนวน\s*Avatar\s*"แบงค์"\s*ที่ชื่อต่างกันในนรกเรา[\s\S]*8\s*ชื่อ[\s\S]*ไม่รับผลของ\s*Magic Card/.test(rawText)) &&
      countDistinctNamedAvatarsInHell(legallyEquippedState, card.controllerId, 'แบงค์') >= 8;

    // BT12-014 ฮิมไลน์ ผู้กล้าแห่งปาร์ตี้ผู้กล้า: while equipped with any "สมบัติศักดิ์สิทธิ์", base POWER = 7.
    const isBt12014 = card.card.printId === 'BT12-014' ||
      /ต่อเนื่อง\s*ตราบเท่าที่\s*Avatar\s*ใบนี้สวมใส่\s*การ์ด\s*"สมบัติศักดิ์สิทธิ์"\s*POWER\s*ตั้งต้นของการ์ดใบนี้จะเท่ากับ\s*7/.test(rawText);
    const basePowerOverride = onAvatarZone && !blanked && isBt12014 &&
      card.attachedInstances.some(att => cardMatchesName(att, 'สมบัติศักดิ์สิทธิ์', false))
      ? 7
      : undefined;

    // BT12-068 สมบัติศักดิ์สิทธิ์ แอสคาลอน: when equipped to "ฮิมไลน์", grants immunity to {Symbol นรก} card abilities.
    const hasAscalonHellImmunity = onAvatarZone && !blanked && cardMatchesName(card, 'ฮิมไลน์', false) &&
      card.attachedInstances.some(att =>
        !isCardAbilitiesBlanked(att, legallyEquippedState.turnNumber) &&
        (att.card.printId === 'BT12-068' ||
          /ถ้า\s*Avatar\s*ที่สวมใส่การ์ดใบนี้ชื่อว่า\s*"ฮิมไลน์"[\s\S]*ไม่รับผลความสามารถจากการ์ด\s*\{\s*[Ss]ymbol\s+นรก\s*\}/i.test(att.card.mainEffect ?? ''))
      );
    const immuneToCardSymbols = hasAscalonHellImmunity ? ['นรก'] : undefined;

    const ownDerivedTriggers = parsed?.status === 'PARSED_READY' && !blanked
      ? parsed.clauses
          .map((clause, index) => toTriggerAbility(clause, `${card.instanceId}:trigger:${index}`, card.controllerId,
            { state: legallyEquippedState, sourceInstanceId: card.instanceId }))
          .filter((ability): ability is NonNullable<typeof ability> => ability !== null)
      : [];
    // Preserve explicitly-registered non-derived triggers; rebuild derived/attached/inherited triggers fresh.
    const explicitTriggers = (card.triggerAbilities ?? []).filter(trigger =>
      !trigger.id.includes(':trigger:') && !trigger.id.includes(':attached-trigger:') && !trigger.id.includes(':inherited-trigger:'));
    // Attached battle triggers (e.g. BT11-019 turning opponent Purple) go BEFORE own battle triggers (e.g. BT08-010 +3 vs Purple).
    const combinedTriggers = blanked
      ? []
      : [...explicitTriggers, ...attachedBattleTriggers, ...ownDerivedTriggers, ...inheritedTriggers];

    return {
      ...base,
      ...(hasPrintedCannotAttack ? { cannotAttackContinuous: true } : { cannotAttackContinuous: undefined }),
      ...(attackTargetPolicy ? { attackTargetPolicy } : { attackTargetPolicy: undefined }),
      ...(immuneToAllMagic ? { immuneToAllMagic: true } : { immuneToAllMagic: undefined }),
      ...(basePowerOverride !== undefined ? { basePowerOverride } : { basePowerOverride: undefined }),
      ...(immuneToCardSymbols ? { immuneToCardSymbols } : { immuneToCardSymbols: undefined }),
      ...(additionalNames.length ? { additionalNames } : {}),
      ...(allNewShields.length || filteredShields !== undefined
        ? { preventionShields: [...(filteredShields ?? []), ...allNewShields] }
        : { preventionShields: undefined }),
      ...(controlImmune
        ? { controlChangeImmune: true }
        : card.controlChangeImmune === false
          ? { controlChangeImmune: false }
          : { controlChangeImmune: undefined }),
      ...(onAvatarZone && card.grantedBattleKillLifeDamageUntilTurnNumber !== undefined && card.grantedBattleKillLifeDamageUntilTurnNumber >= legallyEquippedState.turnNumber
        ? { grantedBattleKillLifeDamageUntilTurnNumber: card.grantedBattleKillLifeDamageUntilTurnNumber }
        : { grantedBattleKillLifeDamageUntilTurnNumber: undefined }),
      ...(onAvatarZone && card.grantedBattleAllOpponentAvatarsUntilTurnNumber !== undefined && card.grantedBattleAllOpponentAvatarsUntilTurnNumber >= legallyEquippedState.turnNumber
        ? { grantedBattleAllOpponentAvatarsUntilTurnNumber: card.grantedBattleAllOpponentAvatarsUntilTurnNumber }
        : { grantedBattleAllOpponentAvatarsUntilTurnNumber: undefined }),
      ...(parsed?.status === 'PARSED_READY' && !blanked ? {
        registeredActivatedAbilities: activatedAbilities,
        registeredContinuousAbilities: parsed.clauses.filter(clause => clause.timing.mode === 'CONTINUOUS'),
        cardTextContinuousEffects: continuousEffectsList,
        ...(combinedTriggers.length ? { triggerAbilities: combinedTriggers } : { triggerAbilities: undefined })
      } : {
        ...(activatedAbilities.length && !blanked ? { registeredActivatedAbilities: activatedAbilities } : {}),
        ...(continuousEffectsList.length && !blanked ? {
          registeredContinuousAbilities: parsed?.clauses.filter(clause => clause.timing.mode === 'CONTINUOUS') ?? [],
          cardTextContinuousEffects: continuousEffectsList
        } : {}),
        ...(explicitTriggers.length && !blanked ? { triggerAbilities: explicitTriggers } : {})
      }),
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
  const isActiveAuraSource = (card: CardInstance): boolean =>
    !isCardAbilitiesBlanked(card, cleanedState.turnNumber) &&
    (card.card.type === 'Avatar' ||
      card.card.type === 'Construct' ||
      card.card.subtype === 'Land' ||
      (card.card.type === 'Magic' && card.card.subtype === 'Modification' && Boolean(card.aiCompiledContinuousEffects?.length)));
  const cleanedSources = activeFieldCards(cleanedState).filter(isActiveAuraSource);
  const firstPass = Object.fromEntries(Object.entries(cleanedState.players).map(([id, player]) => [id, recalculatePlayer(cleanedState, player, cleanedSources)]));
  // A second pass lets count-driven auras (e.g. BT03-032 "+1 per Insect Avatar")
  // see the Symbol additions applied in the same recompute.
  const onceState = { ...cleanedState, players: firstPass };
  const onceSources = activeFieldCards(onceState).filter(isActiveAuraSource);
  const playersWithAuras = Object.fromEntries(Object.entries(onceState.players).map(([id, player]) => [id, recalculatePlayer(onceState, player, onceSources)]));

  // P1.1: Derive player-level magicRuleOverrides (ฤาษี ภฤคุ / จอมเวทย์), activeActionLocks (Overdose), and topDeckFaceUp (BT10-045).
  const players = Object.fromEntries(
    Object.entries(playersWithAuras).map(([pid, player]) => {
      const ownActive = [...player.avatarZone, ...player.constructZone].filter(
        c => !isCardAbilitiesBlanked(c, onceState.turnNumber)
      );
      const allowOppTurnSymbols: string[] = [];
      let unlimitedNormalMagic = false;
      const extraNormalMagicCardQuota: Record<string, number> = {};
      for (const card of ownActive) {
        const text = card.card.mainEffect ?? '';
        if (/สามารถใช้\s*Normal Magic.*ในเทิร์นฝ่ายตรงข้ามได้/.test(text)) {
          const symMatch = text.match(/\{\s*[Ss]ymbol\s+([^}]+)\}/);
          if (symMatch?.[1]) allowOppTurnSymbols.push(symMatch[1].trim());
        }
        if (/สามารถใช้\s*Normal Magic\s*ได้ไม่จำกัด|ใช้\s*Normal Magic\s*(?:เพิ่ม|ซ้ำ|มากกว่า\s*1\s*ครั้ง)/.test(text)) {
          unlimitedNormalMagic = true;
        }
        const extraCardMatch = text.match(/เราสามารถใช้\s*\{magic\}\s*"([^"]+)"\s*เพิ่มได้อีก\s*(\d+)\s*ใบนอกเหนือจากการใช้\s*\{magic\}\s*ปกติ/);
        if (extraCardMatch) {
          const magicName = extraCardMatch[1].trim();
          const bonusCount = Number(extraCardMatch[2]);
          if (magicName && Number.isFinite(bonusCount) && bonusCount > 0) {
            extraNormalMagicCardQuota[magicName] = (extraNormalMagicCardQuota[magicName] ?? 0) + bonusCount;
          }
        }
      }

      let blockAvatarMill = false;
      let blockAvatarScout = false;
      let revealTopDeckByOpponent = false;
      for (const otherId of onceState.playerOrder) {
        if (otherId === pid) continue;
        const opp = playersWithAuras[otherId];
        if (!opp) continue;
        const oppFaceUpLife = opp.lifeDeck.filter(l => l.isFaceUp).length;
        const oppLand =
          onceState.landMagicZone &&
          onceState.landMagicZone.controllerId === otherId &&
          !isCardAbilitiesBlanked(onceState.landMagicZone, onceState.turnNumber)
            ? [onceState.landMagicZone]
            : [];
        const oppActive = [...opp.avatarZone, ...opp.constructZone, ...oppLand].filter(
          c => !isCardAbilitiesBlanked(c, onceState.turnNumber)
        );
        for (const oppCard of oppActive) {
          const text = oppCard.card.mainEffect ?? '';
          const reqMatch = text.match(/ถ้า\s*LIFE Card\s*ฝ่ายเรา\s*หงายตั้งแต่\s*(\d+)\s*ใบ/);
          const minFaceUp = reqMatch ? Number(reqMatch[1]) : 3;
          if (/Overdose/.test(text) && oppFaceUpLife >= minFaceUp) {
            if (/ความสามารถ\s*ธรณีสูบ(?:\s*และ\s*สอดแนม)?\s*ของ\s*Avatar\s*ฝ่ายตรงข้ามจะไม่สามารถทำได้/.test(text)) {
              blockAvatarMill = true;
            }
            if (/ความสามารถ(?:\s*ธรณีสูบ\s*และ)?\s*สอดแนม\s*ของ\s*Avatar\s*ฝ่ายตรงข้ามจะไม่สามารถทำได้/.test(text)) {
              blockAvatarScout = true;
            }
          }
          const aiReveals = (oppCard.aiCompiledContinuousEffects ?? []).some(ce =>
            ce.revealOpponentTopDeck === true &&
            (ce.targetSelf
              ? isEffectTarget(onceState, oppCard, ce, oppCard)
              : (!ce.requiresAllyNamed || opp.avatarZone.some(ally => cardMatchesName(ally, ce.requiresAllyNamed!, false))))
          );
          const printedTopMatch = text.match(
            /ต่อเนื่อง\s+ตราบเท่าที่\s*Avatar Zone\s*ฝ่ายเรามี\s*"([^"]+)"\s*การ์ดใบบนสุดของ\s*Deck\s*ฝ่ายตรงข้าม\s*จะถูกหงายหน้า/
          );
          const printedReveals = Boolean(
            printedTopMatch &&
            opp.avatarZone.some(ally => cardMatchesName(ally, printedTopMatch[1].trim(), false))
          );
          if (aiReveals || printedReveals) {
            revealTopDeckByOpponent = true;
          }
        }
      }

      const nextDeck = player.deck.map((deckCard, idx) =>
        idx === 0
          ? (deckCard.isFaceUp === revealTopDeckByOpponent ? deckCard : { ...deckCard, isFaceUp: revealTopDeckByOpponent })
          : (deckCard.isFaceUp ? { ...deckCard, isFaceUp: false } : deckCard)
      );

      const hasExtraCardQuota = Object.keys(extraNormalMagicCardQuota).length > 0;
      const magicRuleOverrides =
        allowOppTurnSymbols.length > 0 || unlimitedNormalMagic || hasExtraCardQuota
          ? {
              ...(allowOppTurnSymbols.length ? { allowOpponentTurnMagicSymbols: [...new Set(allowOppTurnSymbols)] } : {}),
              ...(unlimitedNormalMagic ? { unlimitedNormalMagic: true } : {}),
              ...(hasExtraCardQuota ? { extraNormalMagicCardQuota } : {})
            }
          : undefined;
      const activeActionLocks =
        blockAvatarMill || blockAvatarScout
          ? {
              ...(blockAvatarMill ? { blockAvatarMill: true } : {}),
              ...(blockAvatarScout ? { blockAvatarScout: true } : {})
            }
          : undefined;

      return [
        pid,
        {
          ...player,
          deck: nextDeck,
          magicRuleOverrides,
          activeActionLocks,
          ...(revealTopDeckByOpponent ? { topDeckFaceUp: true } : { topDeckFaceUp: undefined })
        }
      ];
    })
  );

  const recomputed = { ...onceState, players };
  const postEnforced = enforceCc03021MangoRequirement(enforceModificationEquipLegality(recomputed));
  const detachedIllegal = (postEnforced.gameEvents?.length ?? 0) > (recomputed.gameEvents?.length ?? 0);
  return detachedIllegal ? recomputeContinuousEffects(postEnforced) : recomputed;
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
