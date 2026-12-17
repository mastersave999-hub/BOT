import { GameState, CardInstance, PlayerState, Card, PendingInteractiveTrigger } from './types';
import { getRegisteredLandMagicHook, isHospitalRestrictedThisTurn } from './gameRules';
import { registerImmediateLifeCardExecutor, registerMagicAbilityExecutor, resolveEffectPlan, type EffectDefinition } from './effectResolver';
import { recomputeContinuousEffects, expirePreventionShieldsAt, isCardAbilitiesBlanked } from './continuousEffects';
import { calculateEffectiveSymbol } from './layers';
import { dispatchTriggersForEvent } from './triggerEngine';
import { parseCardText, toCardTextEffectPlan, parseContinuousPowerEffects, isRegisteredTriggerEvent, activateRegisteredCardTextAbility } from './cardTextAdapter';
import { getVerifiedStaticAst } from './ai/verifiedStaticAsts';
import { analyzeAstClauseRequirements, executeAstClause } from './ai/astEngineAdapter';

type LayerMod = CardInstance['layerModifiers'][number];

const UNSUPPORTED_EFFECT_PATTERNS: Array<[string, RegExp]> = [
  ['conditional requirements', /(?:หาก|ถ้า)\s/],
  ['mixed continuous and triggered text', /ต่อเนื่อง/],
  ['search or selection from a private zone', /(?:นำ|เลือก|ค้นหา|หยิบ).{0,80}(?:Deck|เด็ค|นรก)|(?:Deck|เด็ค).{0,80}(?:นำ|เลือก|ค้นหา|หยิบ)/i],
  ['discard, sacrifice, or activation costs', /ทิ้ง|เซ่นไหว้|สังเวย|เทิร์นละครั้ง|สั่งใช้/],
  ['mill or scouting', /ธรณีสูบ|สอดแนม/],
  ['prevention, cancellation, or control changes', /ยกเลิก(?!การใช้\s*(?:Magic Card|(?:Normal|Modification|React|Land)\s*Magic)|.*(?:ความสามารถ|Ability))|ป้องกัน|เปลี่ยนการควบคุม|เนรเทศ|มิติมืด/],
  ['state changes not represented by the game model', /เปลี่ยนชื่อ|เปลี่ยน Symbol|เปลี่ยนสี|เปลี่ยนค่า Cost|ได้รับความสามารถ/],
  ['Hell selection or recovery destination', /นรก.{0,80}(?:อัญเชิญ|กลับเข้า Deck|นำขึ้นมือ)|(?:อัญเชิญ|กลับเข้า Deck|นำขึ้นมือ).{0,80}นรก/]
];

export function getUnsupportedEffectReason(card: Card): string | undefined {
  return UNSUPPORTED_EFFECT_PATTERNS.find(([, pattern]) => pattern.test(card.mainEffect || ''))?.[0];
}

export interface AvatarTriggerHints {
  hasOnSummon: boolean;
  hasOnAttack: boolean;
  hasOnDestroy: boolean;
}

/**
 * Lightweight trigger-timing detector used by Playmat to invoke runtimeFallback
 * for unverified Avatars on ON_SUMMON, ON_ATTACK, and ON_DESTROY without falsely
 * matching parenthetical keyword reminder text (e.g. สามัคคี's "...ที่สั่งโจมตี").
 */
export function detectAvatarTriggerHints(card: Card): AvatarTriggerHints {
  const raw = card.mainEffect || '';
  const withoutParens = raw.replace(/\([^)]*\)/g, '');
  const hasOnSummon = /จุติ|เมื่อ\s*(?:Avatar\s*(?:ตัวนี้|ใบนี้)?|การ์ดใบนี้)?\s*(?:ถูก)?(?:อัญเชิญ|เข้าสนาม|ลงสนาม)/.test(withoutParens);
  const hasOnAttack = /เมื่อ\s*(?:Avatar\s*(?:ตัวนี้|ใบนี้)?|การ์ดใบนี้)?\s*(?:เป็นเป้าหมายโจมตีหรือ)?(?:สั่ง)?โจมตี(?!สำเร็จ)/.test(withoutParens);
  const hasOnDestroy = raw.includes('คำสั่งเสีย') ||
    /เมื่อ(?:\s*(?:Avatar|การ์ด)\s*(?:ตัวนี้|ใบนี้)?)?[^:\n]{0,30}(?<!ไม่|จะ)ถูกทำลาย/.test(withoutParens);
  return { hasOnSummon, hasOnAttack, hasOnDestroy };
}

export interface AbilityParseResult {
  hasJuti: boolean;           // จุติ (On summon with cost)
  hasLastWords: boolean;      // คำสั่งเสีย (On destroy)
  hasContinuous: boolean;     // ต่อเนื่อง (Aura while on field)
  hasOnAttack: boolean;       // เมื่อโจมตี
  hasOnTargeted: boolean;     // เมื่อถูกโจมตี / เป็นเป้าหมายการโจมตี
  hasUnite: boolean;          // สามัคคี
  hasHumanShield: boolean;    // โล่มนุษย์
  hasGrit: boolean;           // ลูกฮึด
  hasEggKick: boolean;        // เตะไข่
  hasBackstab: boolean;       // แทงหลัง
  hasSacrifice: boolean;      // เซ่นไหว้
  needsTargetAvatar: boolean; // ต้องเลือกเป้าหมาย Avatar
  targetScope: 'ANY_AVATAR' | 'OWN_AVATAR' | 'OPPONENT_AVATAR' | 'NONE';
  drawCount: number;
  powerMod: number;
  resetsPower: boolean;
  destroysTarget: boolean;
  destroysAllOpponentAvatars: boolean;
  bouncesTarget: boolean;
  grantsKeyword?: string;
  summonsFromHell: boolean;
  recoversFromHell: number;
  recoversFromHellType?: 'Avatar' | 'Construct' | 'Magic';
  recoversFromHellSubtype?: 'Normal' | 'Modification' | 'React' | 'Land';
  flipLifeDown: number;
  destroysMagicOrLandCard: boolean;
  discardsCostCount: number;
}

/**
 * Parses a card's Thai mainEffect text into structured executable ability flags & values.
 */
export function parseCardAbility(card: Card): AbilityParseResult {
  const eff = card.mainEffect || '';

  const hasJuti = eff.includes('จุติ');
  const hasLastWords = eff.includes('คำสั่งเสีย');
  const hasContinuous = eff.includes('ต่อเนื่อง');
  const hasOnAttack = /เมื่อ\s*Avatar\s*(?:ใบนี้|ตัวนี้)\s*โจมตี|เมื่อโจมตี|เมื่อการ์ดใบนี้สั่งโจมตี/.test(eff);
  const hasOnTargeted = /เมื่อถูกโจมตี|เมื่อ\s*Avatar\s*(?:ใบนี้|ตัวนี้)\s*ถูกโจมตี|ตกเป็นเป้าหมายการโจมตี|เป็นเป้าหมายการโจมตี/.test(eff);
  const hasUnite = eff.includes('สามัคคี');
  const hasHumanShield = eff.includes('โล่มนุษย์');
  const hasGrit = eff.includes('ลูกฮึด');
  const hasEggKick = eff.includes('เตะไข่');
  const hasBackstab = eff.includes('แทงหลัง');
  const hasSacrifice = eff.includes('เซ่นไหว้');

  // Parse draw count: "จั่วการ์ด X ใบ" or "จั่ว X ใบ". Intermediate words such as
  // "จาก Deck เรา" (e.g. "จั่วการ์ดจาก Deck เรา 2 ใบ") are allowed between the
  // verb and the count, otherwise verified draw cards would never execute.
  let drawCount = 0;
  const drawMatch = eff.match(/จั่ว(?:การ์ด)?[^0-9]{0,40}?(\d+)\s*ใบ/);
  if (drawMatch) {
    drawCount = parseInt(drawMatch[1], 10);
  }

  // Parse POWER modification: "POWER +X" or "POWER -X"
  let powerMod = 0;
  const powerMatch = eff.match(/POWER\s*([+-]\d+)/i);
  if (powerMatch) {
    powerMod = parseInt(powerMatch[1], 10);
  }
  const resetsPower = /ปรับ\s*POWER.*กลับเป็น\s*POWER ตั้งต้น/.test(eff);

  // Parse destroy effects
  const destroysAllOpponentAvatars =
    eff.includes('ทำลาย Avatar ทุกใบบนสนามฝ่ายตรงข้าม') ||
    eff.includes('ทำลาย Avatar ฝ่ายตรงข้ามทุกใบ');

  // "ส่ง Avatar ที่ประกาศโจมตีลงนรก" (เจ้ากล้าดียังไง): sending the attacker to
  // Hell is a destruction; the resolver's destroy_avatar handler performs it.
  const destroysTarget =
    !destroysAllOpponentAvatars &&
    (eff.includes('ทำลาย Avatar') || eff.includes('ทำลายตัวนั้น') || /ส่ง\s*Avatar[^:]*ลงนรก/.test(eff));

  // Parse bounce to hand
  const bouncesTarget = eff.includes('กลับขึ้นมือ') || eff.includes('นำขึ้นมือ') ||
    /นำการ์ดใบนั้นขึ้นมือ/.test(eff);

  // Parse granted keyword (e.g. Modification Magic granting เตะไข่ or ลูกฮึด)
  let grantsKeyword: string | undefined;
  if (eff.includes('ได้รับความสามารถ')) {
    if (eff.includes('เตะไข่')) grantsKeyword = 'เตะไข่';
    else if (eff.includes('ลูกฮึด')) grantsKeyword = 'ลูกฮึด';
    else if (eff.includes('โล่มนุษย์')) grantsKeyword = 'โล่มนุษย์';
    else if (eff.includes('แทงหลัง')) grantsKeyword = 'แทงหลัง';
  }

  // Hell interactions
  const summonsFromHell = eff.includes('นรก') && eff.includes('อัญเชิญ');
  let recoversFromHell = 0;
  let recoversFromHellType: 'Avatar' | 'Construct' | 'Magic' | undefined;
  let recoversFromHellSubtype: 'Normal' | 'Modification' | 'React' | 'Land' | undefined;
  if (eff.includes('นรก') && (eff.includes('กลับเข้า Deck') || eff.includes('นำขึ้นมือ') || /ขึ้นมือ/.test(eff))) {
    // "นำ Normal Magic 1 ใบ จาก นรกฝ่ายเราขึ้นมือ": the card type (and optional
    // Magic subtype) precedes the count; "จาก นรก" may contain a space.
    const recMatch = eff.match(/นำ\s*(?:(Normal|Modification|React|Land)\s+)?(Avatar|Construct|Magic)[^0-9]{0,30}?(\d+)\s*ใบ\s*จาก\s*นรก/);
    if (recMatch) {
      recoversFromHell = parseInt(recMatch[3], 10);
      recoversFromHellType = recMatch[2] as 'Avatar' | 'Construct' | 'Magic';
      recoversFromHellSubtype = recMatch[1] as 'Normal' | 'Modification' | 'React' | 'Land' | undefined;
    } else if (/(\d+)\s*ใบ\s*จาก\s*นรก/.test(eff)) {
      recoversFromHell = parseInt(eff.match(/(\d+)\s*ใบ\s*จาก\s*นรก/)![1], 10);
    } else if (eff.includes('นำขึ้นมือ') || eff.includes('กลับเข้า Deck')) {
      recoversFromHell = 1;
    }
  }

  // "สุ่มคว่ำ LIFE Card ของฝ่ายเราได้ 1 ใบ" (ไอ นีด เมดิก): random face-down flip.
  let flipLifeDown = 0;
  const flipDownMatch = eff.match(/คว่ำ\s*LIFE Card[^0-9]{0,20}?(\d+)\s*ใบ/);
  if (flipDownMatch) flipLifeDown = parseInt(flipDownMatch[1], 10);

  // "ไต้ฝุ่น" (BT09-057): destroy a card in an opponent's Magic Zone or the
  // Land Magic Zone (deterministic mode priority in the resolver).
  const destroysMagicOrLandCard = /ทำลาย\s*การ์ด\s*\d+\s*ใบ\s*(?:ที่อยู่บน Magic Zone|บน Land Magic Zone)/.test(eff);

  // Discard cost requirement inside effect (e.g., "ทิ้ง Avatar ... 1 ใบ")
  let discardsCostCount = 0;
  const discMatch = eff.match(/ทิ้ง\s*.*?\s*(\d+)\s*ใบ/);
  if (discMatch && !eff.includes('สุ่มทิ้ง')) {
    discardsCostCount = parseInt(discMatch[1], 10);
  }

  // Target selection detection
  let targetScope: 'ANY_AVATAR' | 'OWN_AVATAR' | 'OPPONENT_AVATAR' | 'NONE' = 'NONE';
  if (card.type === 'Magic' && card.subtype === 'Modification') {
    targetScope = 'OWN_AVATAR';
  } else {
    const parsedCardText = parseCardText(card);
    if (parsedCardText.status === 'PARSED_READY') {
      const relevantClauses = parsedCardText.clauses.filter(clause =>
        clause.timing.mode !== 'ACTIVATED' &&
        clause.timing.mode !== 'CONTINUOUS' &&
        (
          card.type === 'Magic' ||
          clause.keywords.includes('จุติ') ||
          clause.timing.event === 'ON_SUMMON' ||
          !clause.timing.event
        )
      );
      const targetClause = relevantClauses.find(clause =>
        clause.effects.some(effect =>
          effect.kind !== 'bounce_from_magic_zone' &&
          effect.kind !== 'summon_servant_from_magic_zone' &&
          'target' in effect &&
          effect.target === 'selected_avatar'
        )
      );
      if (targetClause) {
        if (targetClause.selector?.controller === 'opponent') {
          targetScope = 'OPPONENT_AVATAR';
        } else if (targetClause.selector?.controller === 'self') {
          targetScope = 'OWN_AVATAR';
        } else {
          const selectorText = targetClause.effectText || targetClause.source;
          if (selectorText.includes('ฝ่ายตรงข้าม') && !selectorText.includes('ฝ่ายเรา')) {
            targetScope = 'OPPONENT_AVATAR';
          } else if (selectorText.includes('ฝ่ายเรา') && !selectorText.includes('ฝ่ายตรงข้าม')) {
            targetScope = 'OWN_AVATAR';
          } else {
            targetScope = 'ANY_AVATAR';
          }
        }
      }
    } else {
      const isZoneSelectionOrModal =
        /เลือกปฏิบัติ|จาก\s*(?:ใน)?\s*นรก|จาก\s*Deck|จากที่\s*สอดแนม/i.test(eff);
      if (
        !isZoneSelectionOrModal &&
        (eff.includes('เลือก Avatar') || eff.includes('นำ Avatar 1 ใบ') || (destroysTarget && !eff.includes('ตัวนั้น')))
      ) {
        if (eff.includes('ฝ่ายตรงข้าม')) {
          targetScope = 'OPPONENT_AVATAR';
        } else if (eff.includes('ฝ่ายเรา')) {
          targetScope = 'OWN_AVATAR';
        } else {
          targetScope = 'ANY_AVATAR';
        }
      }
    }
  }

  const needsTargetAvatar = targetScope !== 'NONE';

  return {
    hasJuti,
    hasLastWords,
    hasContinuous,
    hasOnAttack,
    hasOnTargeted,
    hasUnite,
    hasHumanShield,
    hasGrit,
    hasEggKick,
    hasBackstab,
    hasSacrifice,
    needsTargetAvatar,
    targetScope,
    drawCount,
    powerMod,
    resetsPower,
    destroysTarget,
    destroysAllOpponentAvatars,
    bouncesTarget,
    grantsKeyword,
    summonsFromHell,
    recoversFromHell,
    ...(recoversFromHellType ? { recoversFromHellType } : {}),
    ...(recoversFromHellSubtype ? { recoversFromHellSubtype } : {}),
    flipLifeDown,
    destroysMagicOrLandCard,
    discardsCostCount
  };
}

function hasPrintedKeyword(mainEffect: string, keyword: string): boolean {
  if (!mainEffect || !mainEffect.includes(keyword)) return false;
  const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const conditionalOrProhibitedRe = new RegExp(
    `(?:ถ้า|หาก|เมื่อ|ตราบเท่าที่|จุติ|คำสั่งเสีย|สั่งใช้|เทิร์นละครั้ง)[^\\n]*${escaped}|(?:ได้รับ(?:ความสามารถ)?|จะได้รับ|ไม่สามารถ(?:สั่ง)?ใช้|สูญเสีย|ยกเลิก)\\s*["“]?${escaped}["”]?`
  );
  for (const rawLine of mainEffect.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.includes(keyword)) continue;
    if (conditionalOrProhibitedRe.test(line)) continue;
    return true;
  }
  return false;
}

/**
 * Checks if an Avatar has a specific keyword either printed or granted by attached Modification Magic / continuous auras.
 */
export function avatarHasKeyword(avatar: CardInstance, keyword: string, turnNumber?: number): boolean {
  if (isCardAbilitiesBlanked(avatar, turnNumber ?? Number.POSITIVE_INFINITY)) return false;
  if (hasPrintedKeyword(avatar.card.mainEffect || '', keyword)) return true;
  if (keyword === 'คู่หู' && /\[\s*Link\s+[^\]\n]+\]/i.test(avatar.card.mainEffect || '')) return true;
  if (avatar.attachedInstances?.some(att => {
    // AI-compiled continuous effects manage keyword grants authoritatively via
    // recomputeContinuousEffects -> avatar.grantedKeywords (respecting conditions/blanking).
    if (att.aiCompiledContinuousEffects?.length) return false;
    const text = att.card.mainEffect || '';
    if (keyword === 'คู่หู' && /\[\s*Link\s+[^\]\n]+\]/i.test(text)) return true;
    if (!text.includes(keyword)) return false;
    // Ignore negation/prohibition references like "ฝ่ายตรงข้ามจะไม่สามารถสั่งใช้ โล่มนุษย์ ได้"
    // and conditional grants like "ถ้า Avatar ที่สวมใส่การ์ดใบนี้คือ \"มอเดรด\" จะได้รับ เตะไข่"
    // (handled authoritatively by continuousEffects.ts -> grantedKeywords).
    const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const conditionalOrProhibitedRe = new RegExp(
      `(?:ถ้า|หาก|เมื่อ|ตราบเท่าที่)[^\\n]*${escaped}|ไม่สามารถ(?:สั่ง)?ใช้\\s*["“]?${escaped}["”]?`
    );
    return text.split(/\r?\n/).some(rawLine => {
      const line = rawLine.trim();
      return Boolean(line && line.includes(keyword) && !conditionalOrProhibitedRe.test(line));
    });
  })) {
    return true;
  }
  // Keywords granted by continuous auras (เสาธง's ลูกฮึด, ผู้เจริญ นาย's สามัคคี, AI Layer 1/2 auras)
  // or one-shot grants (ยานรายการ's โล่มนุษย์, ภาคีสะพานเหล็ก's summon-cost grant).
  if (avatar.grantedKeywords?.includes(keyword)) return true;
  if (avatar.keywordGrants?.some(grant =>
    grant.keyword === keyword &&
    (turnNumber === undefined || grant.expiresAtTurnNumber === undefined || grant.expiresAtTurnNumber >= turnNumber)
  )) return true;
  return false;
}

/**
 * Recomputes continuous Layer 1 (attached Modification Magic) and Layer 2 (Land Magic + Continuous Avatars + Constructs)
 * modifiers across all Avatars on the battlefield.
 */
export function recomputeContinuousAuras(state: GameState): GameState {
  // Preserve eliminated Ad-Mua seats in state.players so original seat count,
  // PeerJS player-key validation, and spectator/eliminated UI badges stay intact.
  const newPlayers: Record<string, PlayerState> = { ...state.players };

  // Gather Land Magic aura
  const landCard = state.landMagicZone?.card;
  const landParsed = landCard ? parseCardAbility(landCard) : null;

  for (const pid of state.playerOrder) {
    const p = state.players[pid];
    if (!p) continue;

    // Gather this player's continuous Avatars and Constructs
    const continuousAvatars = p.avatarZone.filter(a => parseCardAbility(a.card).hasContinuous);
    const activeConstructs = p.constructZone;

    const updatedAvatars = p.avatarZone.map(avatar => {
      // Keep non-aura temporary modifiers (Layer 3, Layer 4, or one-turn Layer 1 buffs)
      const preservedMods = avatar.layerModifiers.filter(
        m => !m.sourceCardId.startsWith('aura-')
      );

      const auraMods: LayerMod[] = [];

      // Layer 1: Attached Modification Magic
      for (const att of avatar.attachedInstances || []) {
        const attText = att.card.mainEffect ?? '';
        if (
          att.card.printId === 'BT11-068' ||
          att.card.printId === 'BT05-064' || att.card.printId.startsWith('BT05-064-') ||
          att.card.printId === 'RM01-051' || att.card.printId.startsWith('RM01-051-') ||
          att.card.printId === 'BT08-060' || att.card.printId.startsWith('BT08-060-') ||
          /ถ้า Avatar ที่สวมใส่การ์ดใบนี้ชื่อว่า\s*"ฮิมไลน์"|หาก Avatar ที่สวมใส่ คือ|เมื่อ Avatar ที่สวมใส่การ์ดใบนี้ สั่งโจมตี|ทุกครั้งที่มีการเปลี่ยน\s*Avatar\s*ที่สวมใส่การ์ดใบนี้/.test(attText)
        ) {
          continue;
        }
        const parsedAtt = parseCardAbility(att.card);
        if (parsedAtt.powerMod !== 0) {
          auraMods.push({
            layer: 1,
            powerMod: parsedAtt.powerMod,
            sourceCardId: `aura-mod-${att.instanceId}`
          });
        }
      }

      // Layer 2: Continuous Avatars on own field
      for (const contAvatar of continuousAvatars) {
        const eff = contAvatar.card.mainEffect || '';
        if (
          contAvatar.card.printId === 'PRMO-140' ||
          contAvatar.card.printId === 'RM01-014' || contAvatar.card.printId.startsWith('RM01-014-') ||
          contAvatar.card.printId === 'BT05-015' || contAvatar.card.printId.startsWith('BT05-015-') ||
          /POWER\s*\+1\s*ตามจำนวน\s*ต้นมะม่วง\s*บน\s*Magic Zone\s*เรา|ในเทิร์นฝ่ายตรงข้าม|ในเทิร์นเรา/.test(eff)
        ) {
          continue;
        }
        const parsedCont = parseCardAbility(contAvatar.card);
        if (parsedCont.powerMod !== 0) {
          // Check if it affects all allies or matching symbol/name
          const appliesToAll = !eff.includes('ชื่อ') && !eff.includes('{symbol');
          const matchesSymbol = eff.includes('{symbol เทพ}') && (calculateEffectiveSymbol(avatar)?.includes('เทพ') || avatar.card.name.includes('พระ') || avatar.card.name.includes('เทวดา') || avatar.card.name.includes('นนทก'));
          if (appliesToAll || matchesSymbol || contAvatar.instanceId === avatar.instanceId) {
            auraMods.push({
              layer: 2,
              powerMod: parsedCont.powerMod,
              sourceCardId: `aura-cont-${contAvatar.instanceId}`
            });
          }
        }
      }

      // Layer 2: Constructs on own field
      for (const cons of activeConstructs) {
        const parsedCons = parseCardAbility(cons.card);
        if (parsedCons.hasContinuous && parsedCons.powerMod !== 0) {
          auraMods.push({
            layer: 2,
            powerMod: parsedCons.powerMod,
            sourceCardId: `aura-cons-${cons.instanceId}`
          });
        }
      }

      // Layer 2: Shared Land Magic Zone
      if (landCard && landParsed && landParsed.powerMod !== 0) {
        const landEff = landCard.mainEffect || '';
        if (
          landCard.printId === 'BT11-070' ||
          /ความสามารถ\s*ของการ์ดใบนี้จะเพิ่มขึ้นตามจำนวน\s*ต้นมะม่วง/.test(landEff)
        ) {
          // Tiered Mango Land aura is computed authoritatively by continuousEffects.ts.
        } else {
        const appliesToAll = !landEff.includes('ชื่อ') && !landEff.includes('{symbol');
        const matchesTribe = landEff.includes('{symbol เทพ}') && (calculateEffectiveSymbol(avatar)?.includes('เทพ') || avatar.card.name.includes('พระ') || avatar.card.name.includes('เทวดา') || avatar.card.name.includes('นนทก'));
        const matchesNames = landEff.includes('กุ่ย') && (avatar.card.name.includes('กุ่ย') || avatar.card.name.includes('ฮอล') || avatar.card.name.includes('นาย'));

        if (appliesToAll || matchesTribe || matchesNames) {
          auraMods.push({
            layer: 2,
            powerMod: landParsed.powerMod,
            sourceCardId: `aura-land-${state.landMagicZone!.instanceId}`
          });
        }
        }
      }

      return {
        ...avatar,
        layerModifiers: [...preservedMods, ...auraMods]
      };
    });

    newPlayers[pid] = {
      ...p,
      avatarZone: updatedAvatars
    };
  }

  return recomputeContinuousEffects({
    ...state,
    players: newPlayers
  });
}

/** Thai resolution log for a typed card-text effect definition. */
function describeCardTextEffect(source: Card, effect: EffectDefinition): string {
  switch (effect.kind) {
    case 'draw': return `${source.name}: จั่วการ์ด ${effect.count} ใบ`;
    case 'modify_power': return `${source.name}: ปรับ POWER ${effect.amount >= 0 ? '+' : ''}${effect.amount}`;
    case 'set_power': return `${source.name}: กำหนด POWER เป็น ${effect.value}`;
    case 'destroy_avatar': return `${source.name}: ทำลาย Avatar เป้าหมายลงนรก`;
    case 'bounce_avatar': return `${source.name}: นำ Avatar เป้าหมายกลับขึ้นมือ`;
    case 'banish_avatar': return `${source.name}: เนรเทศ Avatar เป้าหมาย`;
    case 'destroy_opponent_avatars': return `${source.name}: ทำลาย Avatar ฝ่ายตรงข้ามทั้งหมด`;
    case 'recover_from_hell': return `${source.name}: นำการ์ดจากนรกกลับ${effect.destination === 'hand' ? 'ขึ้นมือ' : 'เข้า Deck'}`;
    case 'summon_from_hell': return `${source.name}: อัญเชิญ Avatar จากนรก`;
    case 'banish_from_hell': return `${source.name}: ส่งการ์ดจากนรกไปมิติมืด`;
    case 'search_deck': return `${source.name}: ค้นหาการ์ดจาก Deck ขึ้นมือแล้วสับ Deck`;
    case 'return_to_hand': return `${source.name}: นำการ์ดเป้าหมายกลับขึ้นมือ`;
    case 'send_to_dark_dimension': return `${source.name}: ส่งการ์ดเป้าหมายไปมิติมืด`;
    case 'create_token': return `${source.name}: สร้าง Token "${effect.name}" ลงบน Avatar Zone`;
    case 'if_condition': return `${source.name}: ตรวจสอบเงื่อนไขและแก้ผลตามเงื่อนไข`;
    case 'flip_life': return `${source.name}: ${effect.face === 'up' ? 'หงาย' : 'คว่ำ'} LIFE Card ${effect.count} ใบ`;
    case 'grant_keyword': return `${source.name}: ให้ ${effect.keyword} แก่ Avatar เป้าหมาย`;
    case 'relocate_avatar_to_magic_zone': return `${source.name}: นำ Avatar เข้าสู่ Magic Zone`;
    case 'schedule_delayed_summon': return `${source.name}: กำหนดอัญเชิญใน Main Phase ถัดไป`;
    case 'swap_cost_and_power': return `${source.name}: สลับ Cost และ POWER จนจบการต่อสู้`;
    case 'destroy_magic_or_land_card': return `${source.name}: ทำลายการ์ดบน Magic Zone หรือ Land Magic Zone`;
    case 'bounce_avatar_from_magic_zone': return `${source.name}: นำ Avatar ใน Magic Zone กลับขึ้นมือเจ้าของ`;
    case 'suppress_ready_after_attack': return `${source.name}: หลังโจมตีจะไม่เปลี่ยนเป็นสภาพตื่นจนจบ End Phase ถัดไป`;
    case 'search_deck_or_hell_to_hand': return `${source.name}: ค้นหาการ์ดจาก Deck หรือนรกขึ้นมือ`;
    case 'search_to_hand': return `${source.name}: ค้นหาการ์ดจาก Deck ขึ้นมือ`;
    case 'schedule_avatar_destruction': return `${source.name}: กำหนดทำลายในตอน End Phase`;
    case 'change_symbol': return `${source.name}: เปลี่ยน Symbol ของ Avatar เป้าหมาย`;
    case 'change_avatar_control_temporary': return `${source.name}: เปลี่ยนการควบคุม Avatar จนจบเทิร์น`;
    case 'cancel_pending_magic': return `${source.name}: ยกเลิกผลของ Magic Card`;
    case 'reset_both_hands_and_draw': return `${source.name}: นำการ์ดบนมือทั้ง 2 ฝ่ายกลับเข้า Deck แล้วสับ จากนั้นจั่วคนละ ${effect.count} ใบ`;
    case 'blank_avatar_abilities': return `${source.name}: Avatar เป้าหมายสูญเสียความสามารถทั้งหมดจนจบเทิร์น`;
    case 'hospital_recover_from_hell': return `${source.name}: นำ Avatar Cost ไม่เกิน 3 จากนรกขึ้นมือ`;
    case 'survival_book_summon': return `${source.name}: อัญเชิญ Avatar สีฟ้าจากมือโดยลด Cost 2`;
    case 'apply_alien_restriction_emblem': return `${source.name}: เปิดใช้งานเงื่อนไขคำสั่งเสีย (อัญเชิญได้เฉพาะ {symbol เอเลี่ยน} สีฟ้า, ตัวอะไรสักอย่าง Cost -2)`;
    case 'bt09_020_hand_summon': return `${source.name}: อัญเชิญจุติจากมือ`;
    case 'gal_capture_opponent_avatar': return `${source.name}: ย้าย Avatar ฝ่ายตรงข้ามมาไว้ที่ Magic Zone เป็น "ข้ารับใช้ของ มนุษย์ดาว R18"`;
    case 'summon_servant_from_magic_zone': return `${source.name}: อัญเชิญ "ข้ารับใช้ของ มนุษย์ดาว R18" จาก Magic Zone ลงสนาม`;
    case 'bt06_014_last_words_send_servant': return `${source.name}: ส่ง "ข้ารับใช้ของ มนุษย์ดาว R18" ใน Magic Zone ลงนรกเจ้าของเดิม`;
    case 'kd01_015_choice': return `${source.name}: นำ Avatar Cost ไม่เกิน 5 จากนรก/Deck ขึ้นมือ`;
    case 'kd04_020_battle_mod_recover': return `${source.name}: นำ Modification Magic จากนรกขึ้นมือ และลด POWER คู่ต่อสู้ -1`;
    case 'bt09_061_watch_battle_win': return `${source.name}: เตรียมหงาย LIFE Card ฝ่ายตรงข้ามเมื่อชนะการต่อสู้`;
    case 'super_air_plane_summon': return `${source.name}: เปลี่ยนเป็น Avatar {Symbol หุ่นยนต์} Cost 5 GEM 0 POWER 5 ลง Avatar Zone (เทิร์นนี้เรียกได้เฉพาะ Avatar "Super Air")`;
    case 'cc03_019_mammoth_juti': return `${source.name}: เนรเทศ "เครื่องบิน Super Air" จากนรก เพื่อนำ "เครื่องบิน Super Air" จาก Deck ขึ้นมือแล้วสับ Deck`;
    case 'cc03_019_mammoth_last_words': return `${source.name}: คำสั่งเสีย นำ "เครื่องบิน Super Air" จากมิติมืดกลับเข้าใต้ Deck`;
    case 'cc03_020_tony_juti': return `${source.name}: นำ Magic Card "เครื่องบิน Super Air" จากมิติมืดขึ้นมือ`;
    case 'cc03_044_bkk_moon': return `${source.name}: ทำลาย "เครื่องบิน Super Air" ฝ่ายเรา ส่ง Avatar ฝ่ายตรงข้ามไว้บนสุดของ Deck และอัญเชิญ Avatar "Super Air" จากมือ`;
    case 'bt01_042_ricky_counterfeiter': return `${source.name}: เปลี่ยนการควบคุม Avatar ในสภาพนอนของฝ่ายตรงข้ามมาฝ่ายเรา และนำการ์ดใบนี้ไปเป็น Modification Magic`;
    case 'bt10_038_attack_banish_top2': return `${source.name} (4 ชื่อ): เนรเทศการ์ดใบบนสุดของ Deck ฝ่ายตรงข้าม 2 ใบ`;
    case 'bt06_022_hell_summon': return `${source.name}: ส่ง Avatar "แบงค์" 4 ใบจาก Avatar Zone ลงนรก อัญเชิญจากนรก`;
    case 'cc02_002_hell_summon': return `${source.name}: ทิ้งการ์ดบนมือ 1 ใบ อัญเชิญจากนรก`;
    case 'prmo_114_hand_summon': return `${source.name}: ทิ้งการ์ด GEM รวม 3 อัญเชิญจากมือ (POWER ตั้งต้น 3)`;
    case 'bt06_023_sac_mill_summon_bank': return `${source.name}: เซ่นไหว้ตัวเอง ธรณีสูบ 3 ใบ ค้นหา Avatar "แบงค์" (ไม่ใช่ Only #1) จาก Deck อัญเชิญ`;
    case 'bt10_021_modal_search': return `${source.name}: ทิ้งการ์ดบนมือ 1 ใบ เลือกปฏิบัติค้นหา Avatar "แบงค์" จาก Deck`;
    case 'bt07_058_bank_portal': return `${source.name}: สอดแนม 5 ใบ เลือก Avatar "แบงค์" 1 ใบขึ้นมือ และ 1 ใบลงนรก`;
    case 'bt12_056_discard_all_draw': return `${source.name}: ผู้เล่นทุกคนทิ้งการ์ดบนมือทั้งหมดและจั่วการ์ดตามจำนวนที่ทิ้ง`;
    case 'sl02_003_attack_discard': return `${source.name}: สุ่มทิ้งการ์ดบนมือฝ่ายตรงข้าม 1 ใบ`;
    case 'cc02_035_ecycle': return `${source.name}: ทิ้งการ์ดบนมือ 1 ใบ เลือกการ์ดในนรก 1 ใบกลับใต้ Deck แล้วจั่ว 1 ใบ`;
    case 'bt12_017_juti': return `${source.name}: ทอยลูกเต๋า 1 ครั้งเพื่อรับผลตามแต้มคู่/คี่`;
    case 'bt12_016_hitter_summon': return `${source.name}: เนรเทศตัวเอง อัญเชิญ "ฮิมไลน์" จากนรก และสวมใส่ "สมบัติศักดิ์สิทธิ์" จาก Deck`;
    case 'bt12_065_himlein_redirect': return `${source.name}: เปลี่ยนเป้าหมายการโจมตีมาที่ "ฮิมไลน์" แทน`;
    case 'bt09_032_wendigo_hand_summon': return `${source.name}: อัญเชิญจากบนมือลงบน Avatar Zone ฝ่ายเรา`;
    case 'bt09_032_wendigo_wipe': return `${source.name}: ฝ่ายตรงข้ามเลือกเก็บ Avatar 1 ใบ และส่งใบอื่นทุกใบลงนรก`;
    case 'rm01_021_manao_hand_summon': return `${source.name}: อัญเชิญจากบนมือลงบน Avatar Zone ฝ่ายเรา`;
    case 'bt02_006_rich_man_negate': return `${source.name}: ให้การ์ดบนมือ 1 ใบแก่อีกฝ่าย ยกเลิกความสามารถของการ์ดนั้น (และไม่สามารถใช้ React Magic ได้ในเทิร์นนี้)`;
    case 'bt03_057_expensive_kingdom_search': return `${source.name}: ทิ้งการ์ดบนมือ 1 ใบ ค้นหา "ราชาอาณาจักรของแพง  พระเจ้านิโคไล" จาก Deck ขึ้นมือแล้วสับ Deck`;
    case 'bt10_003_modal_search': return `${source.name}: ทิ้งการ์ดบนมือ 1 ใบ เลือกปฏิบัติค้นหา "พี่ซี๊ด แก๊งขยะ" หรือ "เบรกเกต แก๊งขยะ" จาก Deck ขึ้นมือ`;
    case 'bt10_003_unite_buff': return `${source.name}: ได้รับ สามัคคี จาก พี่ซี๊ด แก๊งขยะ — Avatar "แก๊งขยะ" ทุกใบบนสนามเรา POWER +1`;
    case 'bt10_013_juti': return `${source.name}: จุติ ค้นหา "พี่บูม แก๊งขยะ" จาก Deck ขึ้นมือและสับ Deck (Cost บนมือ -1 จนจบเทิร์น)`;
    case 'bt10_013_unite_summon': return `${source.name}: ได้รับ สามัคคี จาก พี่ซี๊ด แก๊งขยะ — อัญเชิญ Avatar "แก๊งขยะ" ชื่อแตกต่างกันจากนรกสูงสุด 2 ใบ`;
    case 'bt10_032_hell_summon': return `${source.name}: ทิ้งมือ 1 ใบ อัญเชิญ "พี่ซี๊ด แก๊งขยะ" จากนรก`;
    case 'bt10_047_unite_wake': return `${source.name}: ได้รับ สามัคคี จาก พี่ซี๊ด แก๊งขยะ — เปลี่ยนสภาพ Avatar ใบนี้เป็นสภาพตื่น`;
    case 'rm01_011_juti': return `${source.name}: จุติ ธรณีสูบ 5 ใบ นำ "อาวุธหุ่นนักรบผู้กล้า" จากนรกขึ้นมือ 1 ใบ`;
    case 'rm01_011_mod_scout_mill': return `${source.name}: สอดแนม Deck ฝ่ายตรงข้าม 1 ใบ (Magic ลงนรก / อื่น ๆ ไว้ใต้ Deck)`;
    case 'cc03_049_on_equip_destroy_magic': return `${source.name}: ทำลายการ์ดบน Magic Zone ฝ่ายตรงข้าม 1 ใบ`;
    case 'cc03_049_attack_discard2_wake': return `${source.name}: ทิ้งการ์ดบนมือ 2 ใบ เปลี่ยนสภาพ Avatar ที่สวมใส่เป็นสภาพตื่น`;
    case 'kd04_017_micro_plaza_search': return `${source.name}: ทิ้งการ์ดบนมือ 1 ใบ ค้นหา Modification Magic 1 ใบจาก Deck ขึ้นมือแล้วสับ Deck`;
    case 'kd04_004_proto_migraine_evolve': return `${source.name}: ส่งลงนรก → อัญเชิญ จุติ หุ่นนักรบผู้กล้า : ไมเกรน จาก Deck (โอนย้ายการ์ดสวมใส่ทั้งหมด) แล้วสับ Deck`;
    case 'cc03_004_hand_summon_attach_mod': return `${source.name}: อัญเชิญจากบนมือ และติด {mod} "อาวุธหุ่นนักรบผู้กล้า" จากนรกเรา 1 ใบ`;
    case 'cc03_004_battle_start_evolve': return `${source.name}: ส่งลงนรกช่วงเริ่ม Battle Phase → อัญเชิญ Avatar "ไมเกรน" จากนรก (โอนย้ายการ์ดสวมใส่ทั้งหมด)`;
    case 'cc01_045_shop_rule': return `${source.name}: แสดงการ์ดใบล่างสุดของ Deck ทั้ง 2 ฝ่าย เทียบ Cost Avatar — ฝ่ายที่ Cost มากกว่าเลือกปฏิบัติ`;
    case 'kd04_001_critical_migraine_modal': return `${source.name}: เนรเทศ Avatar "ไมเกรน" ชื่อแตกต่างกัน 3 ใบจากนรก → เลือกสวมใส่ {mod} จากนรกสูงสุด 2 ใบ หรือ ทำลาย Avatar จากการต่อสู้แล้วทำความเสียหาย LIFE 1 ครั้ง`;
    case 'kd04_012_grant_battle_all': return `${source.name}: มอบความสามารถโจมตีต่อสู้กับ Avatar ฝ่ายตรงข้ามทุกใบพร้อมกันจนจบเทิร์นให้ Avatar "ไมเกรน" 1 ใบ`;
    case 'kd04_012_hell_exile_attach_mods': return `${source.name}: เนรเทศการ์ดใบนี้จากนรก → สวมใส่ {mod} "อาวุธหุ่นนักรบผู้กล้า" ชื่อแตกต่างกันจากนรกให้ Avatar "ไมเกรน" 1 ใบ`;
    case 'bt10_031_modal': return `${source.name}: เนรเทศ Avatar ฝ่ายตรงข้ามบน Magic Zone เรา 1 ใบ → เลือกปฏิบัติ`;
    case 'bt07_027_bgn_juti': return `${source.name}: พอดี จุติ — ปรับมือทุกคนเป็น 5 ใบ เทียบผลรวม GEM ฝ่ายน้อยกว่าเลือกปฏิบัติ`;
    case 'bt12_042_juti_equip': return `${source.name}: จุติ สอดแนม 7 ใบ สวมใส่ "หนึ่งเดียวเพื่อทุกอย่าง" (นับเป็น {mod}) แล้วสับ Deck`;
    case 'bt07_061_end_show_bounce': return `${source.name}: ส่ง "ยานรายการ เถียงทันหน่วง" ลงนรก → นำ Avatar "พี่หน่วง" ขึ้นมือแทนการถูกทำลาย`;
    case 'cc01_046_zero_base_power': return `${source.name}: ปรับ POWER ตั้งต้นของ Avatar ที่กำลังต่อสู้ให้กลายเป็น 0 จนจบ Battle Phase`;
    case 'bt02_043_rps_destroy': return `${source.name}: เป่ายิ้งฉุบกับฝ่ายตรงข้าม → ผู้ชนะเลือกทำลาย Avatar บนสนาม 1 ใบ`;
    case 'cc03_001_shiva_juti': return `${source.name}: จุติ อัญเชิญ "พระนารายณ์ ผู้คุ้มครอง" จากมือหรือ Deck (ไม่ถูกทำลายจากความสามารถการ์ดจนจบเทิร์น)`;
    case 'cc03_001_shiva_destroy_and_buff': return `${source.name}: ทำลายการ์ดบนสนาม 1 ใบ และเลือก Avatar ใบอื่นฝ่ายเรา POWER +2 จนจบเทิร์น`;
    case 'cc03_003_indra_field_scout': return `${source.name}: เนรเทศการ์ด {Symbol เทพ} ในนรกเรา 1 ใบ → สอดแนม 3 ใบ นำ Avatar {Symbol เทพ} 1 ใบขึ้นมือแล้วสับ Deck`;
    case 'cc03_003_indra_hell_end': return `${source.name}: เนรเทศตัวเองจากนรกช่วง End Phase → นำ Avatar {Symbol เทพ} 1 ใบ (ไม่ใช่พระอินทร์ ผู้ช่วยเหลือ) จากนรกขึ้นมือ`;
    case 'bt10_001_ganesha_negate': return `${source.name}: เซ่นไหว้ Avatar {Symbol เทพ} ใบอื่น 1 ใบ → ยกเลิกความสามารถ Avatar หรือ Magic ของฝ่ายตรงข้าม`;
    case 'bt09_001_shiva_wheelchair_summon': return `${source.name}: อัญเชิญจากมือเมื่อ "พระอิศวร" ถูกทำลายลงนรก → ตั้ง POWER ตั้งต้นครึ่งหนึ่งและลด POWER ฝ่ายตรงข้าม`;
    case 'cc03_042_equivalent_exchange': return `${source.name}: แสดง Avatar บนมือ 2 ใบ นำกลับเข้า Deck สับ Deck แล้วจั่ว 3 ใบ`;
    case 'bt06_004_naga_match_power': return `${source.name}: ปรับ POWER ของ Avatar "นาค" {Symbol สัตว์มหัศจรรย์} ใบอื่นทุกใบบน Avatar Zone เราให้เท่ากับ POWER ของการ์ดใบนี้จนจบเทิร์น`;
    case 'bt07_001_flip_own_life_activate': return `${source.name}: หงาย LIFE Card ใบบนสุดของเรา → สั่งใช้ความสามารถของ LIFE Card ใบนั้นในเทิร์นนี้ทันที`;
    case 'bt05_004_tristan_destroy_field': return `${source.name}: ถูกอัญเชิญด้วยความสามารถของ Avatar "อัศวินโต๊ะกลม" → ทำลายการ์ด 1 ใบ บนสนามฝ่ายตรงข้าม`;
    case 'bt05_014_lancelot_juti': return `${source.name}: จุติ สอดแนม 2 ใบ → อัญเชิญ Avatar "อัศวินโต๊ะกลม" 1 ใบ (แดง: อัศวินโต๊ะกลมทุกใบ POWER +1 / ฟ้า: จั่ว 1 ใบ)`;
    case 'rm01_006_arthur_juti': return `${source.name}: จุติ ส่ง Modification "ดาบศักดิ์สิทธิ์" 2 ใบจาก Deck ลงนรก → อัญเชิญ Avatar "อัศวินโต๊ะกลม" 1 ใบจาก Deck แล้วสับ Deck`;
    case 'bt10_057_one_two_two': return `${source.name}: จั่วการ์ด 3 ใบ (ใช้เป็นใบแรกสุดของ Main Phase; ห้ามนำการ์ดจาก Deck ขึ้นมือด้วยความสามารถ Avatar/Magic/Construct และงดจั่วใน Draw Phase ถัดไปจนจบเทิร์นถัดไป)`;
    case 'bt01_020_shrine_juti': return `${source.name}: จุติ อัญเชิญ Avatar {Symbol ผี} จากใน Deck 1 ใบ ลง Avatar Zone ฝ่ายเรา จากนั้นสับ Deck`;
    case 'bt03_044_pee_shrine': return `${source.name}: อัญเชิญแบบ จุติ Avatar {Symbol ผี} ค่า Cost ไม่เกิน 4 จาก Deck ลง Avatar Zone ฝ่ายเรา แล้วสับ Deck`;
    case 'cc01_007_end_street_juti': return `${source.name}: จุติ นำ Avatar "กุ่ย", "ฮอล" และ "นาย" จากในนรกอย่างละ 1 ใบ มาสวมใส่ให้ Avatar ใบนี้`;
    case 'cc01_014_wutatu_equip': return `${source.name}: นำ Avatar ใบนี้จาก Avatar Zone ไปสวมใส่ให้ Avatar 1 ใบ บนสนามฝ่ายเรา (Symbol ผี, POWER +3)`;
    case 'prmo_059_beam': return `${source.name}: ทิ้งการ์ดบนมือ 1 ใบ → ทำลาย Avatar บนสนามฝ่ายตรงข้าม 1 ใบ`;
    case 'sd02_016_very_fat_man': return `${source.name}: ส่ง Avatar "กุ่ย", "ฮอล" และ "นาย" อย่างละ 1 ใบลงนรก → ทำลาย Avatar ทุกใบบนสนามฝ่ายตรงข้าม`;
    case 'bt09_012_handsome_kui_juti': return `${source.name}: พอดี จุติ สอดแนม 7 ใบ → เลือก Avatar "วีรบุรุษ" Cost 6 1 ใบขึ้นมือ และนำการ์ดที่เหลือกลับเข้า Deck แล้วสับ`;
    case 'bt09_013_handsome_hall_juti': return `${source.name}: พอดี จุติ นำ Avatar "วีรบุรุษ" Cost 6 1 ใบจากนรกกลับเข้า Deck แล้วสับ จากนั้นจั่วการ์ด 1 ใบ`;
    case 'bt09_014_handsome_nai_juti': return `${source.name}: พอดี จุติ อัญเชิญ Avatar "กุ่ย" หรือ "ฮอล" 1 ใบจากนรกฝ่ายเราลง Avatar Zone`;
    case 'ody1_026_ricky_friend_juti': return `${source.name}: จุติ นำการ์ดชื่อ "กุ่ย", "ฮอล" หรือ "นาย" สูงสุด 3 ใบจากนรกกลับเข้า Deck แล้วสับ จากนั้นจั่วการ์ด 1 ใบ`;
    default: return `${source.name}: ผลของการ์ดทำงานแล้ว`;
  }
}

/** True for Avatar automatic on-summon abilities that do not require จุติ (e.g. "เมื่อการ์ดใบนี้ถูกอัญเชิญ" or BT05-004 "ถ้า Avatar ใบนี้ ถูกอัญเชิญ"). */
export function hasOnSummonAutoAbility(card: Card): boolean {
  return card.type === 'Avatar' && /(?:เมื่อ|ถ้า)\s*(?:การ์ด|Avatar)\s*(?:ใบนี้|ตัวนี้)\s*ถูกอัญเชิญ/.test(card.mainEffect ?? '');
}

/**
 * Executes a card's triggered ability (e.g. จุติ, Magic Normal/React, คำสั่งเสีย, Life flip)
 * against the game state and an optional target Avatar instanceId.
 */
export function executeCardAbility(
  state: GameState,
  actorId: string,
  sourceCard: CardInstance,
  triggerType: 'SUMMON_JUTI' | 'MAGIC_CAST' | 'LAND_MAGIC' | 'ON_ATTACK' | 'ON_TARGETED' | 'LAST_WORDS' | 'LIFE_FLIP' | 'CONSTRUCT_ACTIVATE' | 'CARD_TEXT_ACTIVATE',
  targetAvatarId?: string
): { state: GameState; logs: string[] } {
  const logs: string[] = [];
  const existingActor = state.players[actorId];
  if (!existingActor) return { state, logs };
  const actor = { ...existingActor };

  const parsed = parseCardAbility(sourceCard.card);

  // Effects are dispatched only from the timing printed on the card. Previously,
  // every parsed operation ran for every trigger (e.g. a Last Words draw ran on
  // summon), which could apply effects before their legal timing.
  const triggerIsValid = (() => {
    switch (triggerType) {
      case 'SUMMON_JUTI': return sourceCard.card.type === 'Avatar' && (parsed.hasJuti || hasOnSummonAutoAbility(sourceCard.card));
      case 'MAGIC_CAST': return sourceCard.card.type === 'Magic' &&
        (sourceCard.card.subtype === 'Normal' || sourceCard.card.subtype === 'React');
      case 'LAND_MAGIC': return sourceCard.card.type === 'Magic' && sourceCard.card.subtype === 'Land';
      case 'ON_ATTACK': return sourceCard.card.type === 'Avatar' && parsed.hasOnAttack;
      case 'ON_TARGETED': return sourceCard.card.type === 'Avatar' && parsed.hasOnTargeted;
      case 'LAST_WORDS': return parsed.hasLastWords;
      case 'LIFE_FLIP': return sourceCard.card.type === 'Life';
      case 'CONSTRUCT_ACTIVATE': return sourceCard.card.type === 'Construct';
      case 'CARD_TEXT_ACTIVATE': return parseCardText(sourceCard.card).clauses.some(clause => clause.timing.mode === 'ACTIVATED');
      default: return false;
    }
  })();
  if (!triggerIsValid) return { state, logs };
  if (triggerType !== 'LAST_WORDS' && triggerType !== 'LIFE_FLIP' && isCardAbilitiesBlanked(sourceCard, state.turnNumber)) {
    logs.push(`${sourceCard.card.name}: สูญเสียความสามารถทั้งหมดจนจบเทิร์น`);
    return { state, logs };
  }
  if (triggerType !== 'LIFE_FLIP' && isHospitalRestrictedThisTurn(state, actorId, sourceCard.card.name)) {
    logs.push(`${sourceCard.card.name}: ขึ้นมือจาก "โรงบาล" — ไม่สามารถใช้ความสามารถในเทิร์นนี้`);
    return { state, logs };
  }

  // Registered continuous Land Magic hooks (e.g. "สภาแบงค์" BT06-061) are live auras
  // recomputed by gameRules on every legality and payment check; playing the card
  // only announces the aura instead of performing a one-shot state change.
  const landHook = sourceCard.card.subtype === 'Land' ? getRegisteredLandMagicHook(sourceCard.card) : null;
  if (landHook) {
    logs.push(`${sourceCard.card.name}: ออราต่อเนื่องทำงาน — ${landHook.description}`);
    return { state, logs };
  }

  // Rule Book 3.2 pp.12–13 requires an effect to resolve as a whole and costs
  // to be paid only when the complete effect is possible. Until the engine has
  // explicit choices/payment state for these mechanics, refuse the whole effect
  // instead of applying only the regex-recognized fragment.
  const unsupportedReason = getUnsupportedEffectReason(sourceCard.card);
  // Fully-parsed card text resolves through the typed card-text plan first
  // (all-or-nothing, exact costs/conditions); the legacy flag path below stays
  // as the fallback for cards whose text the adapter does not fully parse.
  const textParsed = parseCardText(sourceCard.card);
  // The legacy ON_ATTACK / ON_TARGETED path applies a plain fixed self-buff as a Layer 4
  // combat modifier. Only bypass PARSED_READY when every matching combat clause is a plain
  // fixed modify_power self-buff (so scaled/conditional effects like BT11-018 run typed).
  const isPlainFixedCombatSelfBuff = (() => {
    if (triggerType !== 'ON_ATTACK' && triggerType !== 'ON_TARGETED') return false;
    if (parsed.powerMod === 0) return false;
    if (textParsed.status !== 'PARSED_READY') return true;
    const matching = textParsed.clauses.filter(clause =>
      clause.timing.mode !== 'ACTIVATED' &&
      (triggerType === 'ON_ATTACK'
        ? clause.timing.event === 'ATTACK_DECLARED'
        : clause.timing.event === 'ATTACK_TARGET_CONFIRMED' || clause.timing.event === 'AVATAR_TARGETED')
    );
    return matching.length > 0 && matching.every(clause =>
      clause.effects.length === 1 &&
      clause.effects[0].kind === 'modify_power' &&
      clause.effects[0].target === 'source_avatar'
    );
  })();
  if (textParsed.status === 'PARSED_READY' && !isPlainFixedCombatSelfBuff) {
    if (triggerType === 'CONSTRUCT_ACTIVATE' || triggerType === 'CARD_TEXT_ACTIVATE') {
      const activated = activateRegisteredCardTextAbility(state, sourceCard.instanceId, 0, {
        actorId,
        ...(targetAvatarId ? { targetInstanceIds: [targetAvatarId] } : {})
      });
      if (activated.ok) {
        const recomputed = recomputeContinuousAuras(activated.state);
        const addedNewEvent = (recomputed.gameEvents?.length ?? 0) > (state.gameEvents?.length ?? 0);
        const lastEvent = addedNewEvent ? recomputed.gameEvents?.at(-1)?.event : undefined;
        const resolvedState = lastEvent ? dispatchTriggersForEvent(recomputed, lastEvent) : recomputed;
        if (resolvedState.pendingHellChoice || resolvedState.pendingDeckChoice || resolvedState.pendingModalChoice) {
          return {
            state: resolvedState,
            logs: [`${sourceCard.card.name}: เปิดหน้าต่างให้ผู้เล่นเลือกการ์ด`]
          };
        }
        return { state: resolvedState, logs: [`${sourceCard.card.name}: สั่งใช้ความสามารถสำเร็จ`] };
      }
      logs.push(`${sourceCard.card.name}: ${activated.reason ?? 'ไม่สามารถสั่งใช้ความสามารถได้'}`);
      return { state, logs };
    }
    const filteredClauses = textParsed.clauses.filter(clause => {
      if (clause.effects.length === 0 && !clause.cost) return true;
      switch (triggerType) {
        case 'MAGIC_CAST':
          return clause.timing.mode !== 'ACTIVATED' && clause.timing.event !== 'AVATAR_DESTROYED';
        case 'LAND_MAGIC':
          return clause.timing.mode !== 'ACTIVATED';
        case 'SUMMON_JUTI': {
          if (clause.timing.mode === 'ACTIVATED' || clause.timing.event !== 'AVATAR_SUMMONED') return false;
          if (clause.timing.requiresExactGemPaid) {
            const liveSource = state.players[actorId]?.avatarZone.find(c => c.instanceId === sourceCard.instanceId) ?? sourceCard;
            if (liveSource.summonedWithExactGem !== true) return false;
          }
          return true;
        }
        case 'LAST_WORDS':
          return clause.timing.mode !== 'ACTIVATED' && clause.timing.event === 'AVATAR_DESTROYED';
        case 'ON_ATTACK':
          return clause.timing.mode !== 'ACTIVATED' && clause.timing.event === 'ATTACK_DECLARED';
        case 'ON_TARGETED':
          return clause.timing.mode !== 'ACTIVATED' && (clause.timing.event === 'ATTACK_TARGET_CONFIRMED' || clause.timing.event === 'AVATAR_TARGETED');
        case 'LIFE_FLIP':
          return clause.timing.mode !== 'ACTIVATED';
        default:
          return clause.timing.mode !== 'ACTIVATED';
      }
    });
    const scopedParsed = { ...textParsed, clauses: filteredClauses };
    const hasOptionalTargetFallback = filteredClauses.some(clause =>
      clause.effects.some(effect =>
        effect.kind === 'recover_from_hell' ||
        effect.kind === 'summon_from_hell' ||
        effect.kind === 'hospital_recover_from_hell' ||
        (effect.kind === 'destroy_avatar' && effect.target === 'event_subject') ||
        effect.kind === 'bounce_from_magic_zone' ||
        effect.kind === 'prevent_avatar_destruction' ||
        effect.kind === 'sd06_014_go_monty' ||
        effect.kind === 'bt11_060_hijack_react' ||
        effect.kind === 'bt01_042_ricky_counterfeiter' ||
        effect.kind === 'bt07_061_end_show_bounce'
      )
    );
    const textPlan =
      toCardTextEffectPlan(
        scopedParsed,
        actorId,
        targetAvatarId ? [{ targetInstanceIds: [targetAvatarId] }] : [],
        state,
        sourceCard.instanceId
      ) ??
      (targetAvatarId && !hasOptionalTargetFallback
        ? toCardTextEffectPlan(scopedParsed, actorId, [], state, sourceCard.instanceId)
        : null);
    if (textPlan) {
      const textResolved = resolveEffectPlan(state, textPlan);
      if (textResolved.ok) {
        const recomputed = recomputeContinuousAuras(textResolved.state);
        const addedNewEvent = (recomputed.gameEvents?.length ?? 0) > (state.gameEvents?.length ?? 0);
        const lastEvent = addedNewEvent ? recomputed.gameEvents?.at(-1)?.event : undefined;
        const resolvedState = lastEvent ? dispatchTriggersForEvent(recomputed, lastEvent) : recomputed;
        if (resolvedState.pendingModalChoice || resolvedState.pendingHellChoice || resolvedState.pendingDeckChoice) {
          return {
            state: resolvedState,
            logs: [`${sourceCard.card.name}: เปิดหน้าต่างให้ผู้เล่นเลือกความสามารถ`]
          };
        }
        return { state: resolvedState, logs: textPlan.effects.map(effect => describeCardTextEffect(sourceCard.card, effect)) };
      }
      logs.push(`${sourceCard.card.name}: ${textResolved.reason ?? 'ไม่สามารถแก้ผลของการ์ดได้'} จึงไม่ทำผลใด ๆ`);
      return { state, logs };
    }
    if (!textPlan && targetAvatarId && filteredClauses.some(clause => clause.effects.length > 0)) {
      logs.push(`${sourceCard.card.name}: เป้าหมายที่เลือกไม่ตรงตามเงื่อนไขของการ์ด จึงไม่ทำผลใด ๆ`);
      return { state, logs };
    }
    if (triggerType === 'LAND_MAGIC') {
      const recomputed = recomputeContinuousAuras(state);
      return {
        state: recomputed,
        logs: [`${sourceCard.card.name}: วางบน Land Magic Zone แล้ว (สามารถสั่งใช้ความสามารถได้)`]
      };
    }
  }
  if (unsupportedReason) {
    logs.push(`${sourceCard.card.name}: ยังไม่รองรับ${unsupportedReason} จึงไม่ทำผลใด ๆ`);
    return { state, logs };
  }

  const hasResolvedOperation = parsed.drawCount > 0 || parsed.powerMod !== 0 || parsed.resetsPower ||
    parsed.destroysTarget || parsed.destroysAllOpponentAvatars || parsed.bouncesTarget ||
    parsed.summonsFromHell || parsed.recoversFromHell > 0 || parsed.flipLifeDown > 0 ||
    parsed.destroysMagicOrLandCard ||
    (triggerType === 'MAGIC_CAST' && /ยกเลิก(?:การใช้|ความสามารถ)\s*Magic Card/.test(sourceCard.card.mainEffect || ''));
  if (!hasResolvedOperation) {
    logs.push(`${sourceCard.card.name}: ยังไม่มีตัวจัดการผลของความสามารถนี้ จึงไม่ทำผลใด ๆ`);
    return { state, logs };
  }

  // Validate target legality before applying any portion of a multi-part effect.
  const targetOwnerId = targetAvatarId
    ? state.playerOrder.find(playerId => state.players[playerId]?.avatarZone.some(avatar => avatar.instanceId === targetAvatarId))
    : undefined;
  const targetRequired = parsed.needsTargetAvatar || parsed.destroysTarget || parsed.bouncesTarget ||
    parsed.resetsPower || (parsed.powerMod !== 0 && triggerType !== 'ON_ATTACK' && triggerType !== 'ON_TARGETED');
  const targetIsLegal = !targetRequired || (!!targetOwnerId &&
    (parsed.targetScope !== 'OWN_AVATAR' || targetOwnerId === actorId) &&
    (parsed.targetScope !== 'OPPONENT_AVATAR' || targetOwnerId !== actorId));
  if (!targetIsLegal) {
    logs.push(`${sourceCard.card.name}: เป้าหมายไม่ถูกต้องหรือไม่ได้เลือกเป้าหมาย ผลของการ์ดไม่ทำงาน`);
    return { state, logs };
  }

  const effectText = sourceCard.card.mainEffect || '';
  const effectDefinitions: Array<{ position: number; effect: EffectDefinition }> = [];
  const addEffect = (needle: string, effect: EffectDefinition) => {
    const position = effectText.indexOf(needle);
    if (position >= 0) effectDefinitions.push({ position, effect });
  };
  if (parsed.drawCount > 0) addEffect('จั่ว', { kind: 'draw', playerId: actorId, count: parsed.drawCount });
  if (parsed.destroysAllOpponentAvatars) addEffect('ทำลาย Avatar', { kind: 'destroy_opponent_avatars', actorId });
  if ((triggerType === 'ON_ATTACK' || triggerType === 'ON_TARGETED') && parsed.powerMod !== 0) {
    effectDefinitions.push({ position: effectText.indexOf('POWER'), effect: { kind: 'modify_power', targetId: sourceCard.instanceId, amount: parsed.powerMod, layer: 4, expiresAt: 'END_OF_TURN' } });
  } else if (targetAvatarId && parsed.destroysTarget) addEffect('ทำลาย', { kind: 'destroy_avatar', targetId: targetAvatarId });
  else if (targetAvatarId && parsed.bouncesTarget) addEffect('กลับขึ้นมือ', { kind: 'bounce_avatar', targetId: targetAvatarId });
  else if (targetAvatarId && parsed.resetsPower) addEffect('ปรับ', { kind: 'reset_power', targetId: targetAvatarId });
  else if (targetAvatarId && parsed.powerMod !== 0) addEffect('POWER', { kind: 'modify_power', targetId: targetAvatarId, amount: parsed.powerMod, ...(state.battleContext ? { layer: 4 as const } : {}) });
  if (parsed.recoversFromHell > 0) {
    const destination = /นรก.{0,80}นำขึ้นมือ|นำขึ้นมือ.{0,80}นรก/.test(effectText) ? 'hand' : 'deck_bottom';
    addEffect('นรก', { kind: 'recover_from_hell', playerId: actorId, count: parsed.recoversFromHell, instanceIds: [], destination,
      ...(parsed.recoversFromHellType ? { cardType: parsed.recoversFromHellType } : {}),
      ...(parsed.recoversFromHellSubtype ? { magicSubtype: parsed.recoversFromHellSubtype } : {}) });
  }
  if (parsed.flipLifeDown > 0) {
    addEffect('คว่ำ', { kind: 'flip_life', playerId: actorId, face: 'down', count: parsed.flipLifeDown, random: true });
  }
  if (parsed.destroysMagicOrLandCard) {
    addEffect('ทำลาย', { kind: 'destroy_magic_or_land_card', actorId });
  }
  if (parsed.summonsFromHell) {
    const candidates = actor.hell.filter(card => card.card.type === 'Avatar');
    if (candidates.length !== 1) {
      logs.push(`${sourceCard.card.name}: ต้องระบุ Avatar จากนรกอย่างชัดเจน จึงไม่ทำผลใด ๆ`);
      return { state, logs };
    }
    addEffect('นรก', { kind: 'summon_from_hell', playerId: actorId, instanceId: candidates[0].instanceId });
  }
  effectDefinitions.sort((left, right) => left.position - right.position);
  const sourceCardSymbol = calculateEffectiveSymbol(sourceCard) ?? undefined;
  const resolved = resolveEffectPlan(state, {
    actorId,
    sourceCardType: sourceCard.card.type,
    ...(sourceCardSymbol ? { sourceCardSymbol } : {}),
    sourceInstanceId: sourceCard.instanceId,
    effects: effectDefinitions.map(item => item.effect)
  });
  if (!resolved.ok) {
    logs.push(`${sourceCard.card.name}: Effect Resolver ปฏิเสธผลทั้งหมด (${resolved.reason})`);
    return { state, logs };
  }
  const recomputedState = recomputeContinuousAuras(resolved.state);
  const lastEvent = recomputedState.gameEvents?.at(-1)?.event;
  const resolvedState = lastEvent ? dispatchTriggersForEvent(recomputedState, lastEvent) : recomputedState;
  return { state: resolvedState, logs: effectDefinitions.map(({ effect }) => {
    switch (effect.kind) {
      case 'draw': return `${sourceCard.card.name}: จั่วการ์ด ${effect.count} ใบ`;
      case 'modify_power': return `${sourceCard.card.name}: ปรับ POWER ${effect.amount >= 0 ? '+' : ''}${effect.amount}`;
      case 'destroy_avatar': return `${sourceCard.card.name}: ทำลาย Avatar เป้าหมายลงนรก`;
      case 'bounce_avatar': return `${sourceCard.card.name}: นำ Avatar เป้าหมายกลับขึ้นมือ`;
      case 'destroy_opponent_avatars': return `${sourceCard.card.name}: ทำลาย Avatar ฝ่ายตรงข้ามทั้งหมด`;
      case 'recover_from_hell': return `${sourceCard.card.name}: นำการ์ดจากนรกกลับ${effect.destination === 'hand' ? 'ขึ้นมือ' : 'เข้า Deck'}`;
      case 'summon_from_hell': return `${sourceCard.card.name}: อัญเชิญ Avatar จากนรก`;
    }
  }) };

}

/** Expires only matching durations at the requested player's boundary across every card zone. */
export function transferLayerFourModifiers(state: GameState): GameState {
  const transferCard = (card: CardInstance): CardInstance => ({
    ...card,
    layerModifiers: card.layerModifiers
      .filter(modifier => modifier.expiresAt !== 'END_OF_BATTLE')
      .map(modifier => {
        if (modifier.layer !== 4) return modifier;
        const { transferToLayer, ...status } = modifier;
        return { ...status, layer: transferToLayer ?? 1 };
      }),
    attachedInstances: card.attachedInstances.map(transferCard)
  });
  const players = Object.fromEntries(Object.entries(state.players).map(([playerId, player]) => [playerId, {
    ...player,
    deck: player.deck.map(transferCard),
    hand: player.hand.map(transferCard),
    lifeDeck: player.lifeDeck.map(transferCard),
    avatarZone: player.avatarZone.map(transferCard),
    constructZone: player.constructZone.map(transferCard),
    magicZone: player.magicZone.map(transferCard),
    hell: player.hell.map(transferCard),
    darkDimension: player.darkDimension.map(transferCard)
  }]));
  return recomputeContinuousAuras({ ...state, players, landMagicZone: state.landMagicZone ? transferCard(state.landMagicZone) : null });
}

export function expireModifiersAt(
  state: GameState,
  timing: 'END_OF_BATTLE' | 'END_OF_BATTLE_PHASE' | 'END_OF_TURN' | 'DRAW_PHASE',
  playerId?: string
): GameState {
  const expireCard = (card: CardInstance): CardInstance => ({
    ...card,
    layerModifiers: card.layerModifiers.filter(modifier => modifier.expiresAt !== timing),
    attachedInstances: card.attachedInstances.map(expireCard)
  });
  const newPlayers: Record<string, PlayerState> = {};
  for (const [pid, player] of Object.entries(state.players)) {
    const mayExpire = playerId === undefined || pid === playerId;
    newPlayers[pid] = mayExpire ? {
      ...player,
      deck: player.deck.map(expireCard),
      hand: player.hand.map(expireCard),
      lifeDeck: player.lifeDeck.map(expireCard),
      avatarZone: player.avatarZone.map(expireCard),
      constructZone: player.constructZone.map(expireCard),
      magicZone: player.magicZone.map(expireCard),
      hell: player.hell.map(expireCard),
      darkDimension: player.darkDimension.map(expireCard)
    } : player;
  }
  const landMagicZone = state.landMagicZone && (playerId === undefined || state.landMagicZone.controllerId === playerId)
    ? expireCard(state.landMagicZone)
    : state.landMagicZone;
  return recomputeContinuousAuras(expirePreventionShieldsAt({ ...state, players: newPlayers, landMagicZone }, timing, playerId));
}

export function clearEndOfTurnModifiers(state: GameState): GameState {
  return expireModifiersAt(state, 'END_OF_TURN');
}

/**
 * Hotfix integrity audit: lists every reason the runtime pipeline
 * (executeCardAbility / continuous aura hooks) would refuse to execute a card's
 * printed effect. A card may only be classified VERIFIED_WORKING (AUTO) when this
 * returns no blockers — otherwise players would be cheated out of the effect.
 */
/**
 * Clause coverage shared by the hybrid classification and the runtime blocker
 * audit: every parsed clause must map to a runtime execution path — printed
 * effects (typed plan), combat keywords (combat engine), continuous auras
 * (recomputeContinuousAuras), timed clauses (trigger engine or the activated
 * ability pipeline), or a whitelisted inherent rule with a registered hook.
 */
function textParsedHasCompleteExecution(card: Card): boolean {
  const parsed = parseCardText(card);
  return parsed.status === 'PARSED_READY' && hasCompleteCardTextExecution(parsed);
}

export function hasCompleteCardTextExecution(parsed: ReturnType<typeof parseCardText>): boolean {
  // The cast/trigger pipeline supplies at most one player-chosen Avatar target
  // and no cost bindings; activated abilities receive their own cost and target
  // bindings through the ability-activation flow instead.
  const bindableTargets = parsed.clauses
    .filter(clause => clause.timing.mode !== 'ACTIVATED')
    .flatMap(clause => clause.effects)
    .filter(effect => effect.kind === 'bounce_from_magic_zone' ||
      effect.kind === 'gal_capture_opponent_avatar' ||
      effect.kind === 'bt09_061_watch_battle_win' ||
      effect.kind === 'summon_servant_from_magic_zone' ||
      effect.kind === 'cc03_044_bkk_moon' ||
      (effect.kind === 'blank_avatar_abilities' && effect.target === 'selected_avatar') ||
      (effect.kind !== 'schedule_avatar_destruction' && 'target' in effect && effect.target === 'selected_avatar')).length;
  return bindableTargets <= 1 && parsed.clauses.every(clause => {
    if (clause.unresolved.length > 0) return false;
    const handlerManagesCost = clause.effects.some(
      effect => effect.kind === 'prmo_059_beam' || effect.kind === 'sd02_016_very_fat_man'
    );
    if (clause.cost && clause.timing.mode !== 'ACTIVATED' && !handlerManagesCost) return false;
    if (clause.effects.length > 0) return true;
    if (clause.recognizedInherentRule || clause.equipRestriction || clause.attachedEndPhaseReady ||
      clause.attachedPowerModifier !== undefined) return true;
    if (parseContinuousPowerEffects(clause.source).length > 0) return true;
    if (clause.keywordSpecs.length > 0 && clause.keywordSpecs.every(spec => spec.kind === 'COMBAT_KEYWORD')) return true;
    return false;
  }) && parsed.clauses.every(clause => {
    // Timed clauses must map to a dispatch path the engine implements: a known
    // trigger event, an activated/automatic ability with printed effects, or a
    // registered inherent hook. TRIGGER keyword specs without an event fire only
    // through the legacy จุติ/คำสั่งเสีย/พอดี dispatch in executeCardAbility.
    if (clause.timing.event && !isRegisteredTriggerEvent(clause.timing.event)) return false;
    if ((clause.timing.mode === 'ACTIVATED' || clause.timing.mode === 'AUTOMATIC') &&
      clause.effects.length === 0 && !clause.recognizedInherentRule) return false;
    if (clause.keywordSpecs.some(spec => (spec.kind === 'INHERENT_RULE' && !clause.recognizedInherentRule &&
      !(spec.keyword === 'สอดแนม' && clause.effects.some(effect => effect.kind === 'scout_cards' || effect.kind === 'bt08_039_rotc_king_scout' || effect.kind === 'guess_top_deck_police' || effect.kind === 'bt07_058_bank_portal' || effect.kind === 'rm01_011_mod_scout_mill' || effect.kind === 'bt12_042_juti_equip' || effect.kind === 'cc03_003_indra_field_scout' || effect.kind === 'bt05_014_lancelot_juti')) &&
      !(spec.keyword === 'เลือกปฏิบัติ' && clause.effects.some(effect => effect.kind === 'bt10_021_modal_search' || effect.kind === 'cc01_050_sd_plaza' || effect.kind === 'bt10_003_modal_search' || effect.kind === 'cc01_045_shop_rule' || effect.kind === 'kd04_001_critical_migraine_modal' || effect.kind === 'bt10_031_modal' || effect.kind === 'bt07_027_bgn_juti')) &&
      !((spec.keyword === 'ธรณีสูบ' || spec.keyword === 'เนรเทศ') && clause.effects.some(effect =>
        effect.kind === 'bt09_026_black_cat_ability' ||
        effect.kind === 'bt11_003_negate_opponent_ability' ||
        effect.kind === 'bt11_024_penguin_hut_end_turn' ||
        effect.kind === 'kd02_001_board_wipe' ||
        effect.kind === 'kd02_002_lilith_recover' ||
        effect.kind === 'kd02_005_doctor_juti' ||
        effect.kind === 'kd02_006_attack_mill' ||
        effect.kind === 'kd02_014_blood_pact' ||
        effect.kind === 'bt11_020_blaster_last_words' ||
        effect.kind === 'bt11_021_trojan_summon' ||
        effect.kind === 'bt11_022_creeper_attack' ||
        effect.kind === 'bt11_059_install_drive' ||
        effect.kind === 'bt11_060_hijack_react' ||
        effect.kind === 'bt11_069_malware_zone' ||
        effect.kind === 'bt09_030_lapine_hell_activate' ||
        effect.kind === 'bt09_031_lucene_copy_magic' ||
        effect.kind === 'bt06_023_sac_mill_summon_bank' ||
        effect.kind === 'bt10_038_attack_banish_top2' ||
        effect.kind === 'bt12_016_hitter_summon' ||
        effect.kind === 'cc03_019_mammoth_juti' ||
        effect.kind === 'rm01_011_juti' ||
        effect.kind === 'kd04_001_critical_migraine_modal' ||
        effect.kind === 'kd04_012_hell_exile_attach_mods' ||
        effect.kind === 'bt10_031_modal' ||
        effect.kind === 'cc03_003_indra_field_scout' ||
        effect.kind === 'cc03_003_indra_hell_end' ||
        effect.kind === 'equip_self_from_hell'))) ||
      (spec.kind === 'TRIGGER' && !spec.event && !['จุติ', 'คำสั่งเสีย', 'พอดี', 'อัตโนมัติ'].includes(spec.keyword) &&
        !(spec.keyword === 'สั่งใช้' && clause.effects.some(effect => effect.kind === 'kd04_004_proto_migraine_evolve'))))) return false;
    if (/เมื่อ|จุติ|คำสั่งเสีย|อัตโนมัติ|ต่อเนื่อง|เทิร์นละครั้ง|สั่งใช้/.test(clause.source) &&
      !clause.timing.mode && !clause.timing.event && !clause.timing.frequency && !clause.recognizedInherentRule &&
      !clause.effects.some(effect => effect.kind === 'cc01_045_shop_rule' || effect.kind === 'kd04_012_grant_battle_all') &&
      !(clause.keywordSpecs.length > 0 && clause.keywordSpecs.every(spec => spec.kind === 'COMBAT_KEYWORD')) &&
      !clause.keywordSpecs.some(spec => ['TRIGGER', 'CONTINUOUS', 'ONCE_PER_TURN', 'ACTIVATED'].includes(spec.kind))) return false;
    return true;
  });
}

export function getRuntimeExecutionBlockers(card: Card): string[] {
  const text = card.mainEffect ?? '';
  if (!text.trim()) return [];

  if (card.type === 'Magic' && card.subtype === 'Land') {
    if (getRegisteredLandMagicHook(card)) return [];
    // Continuous POWER auras from Land Magic are applied by recomputeContinuousAuras.
    if (parseCardAbility(card).powerMod !== 0) return [];
    if (textParsedHasCompleteExecution(card)) return [];
    return ['Land Magic continuous aura has no registered runtime hook'];
  }

  // Fully-parsed card text resolves through the typed card-text pipeline
  // (executeCardAbility adapter-first plan, trigger engine, continuous auras,
  // and the activated-ability registration); incomplete parses keep the
  // legacy per-subtype audits below.
  if (textParsedHasCompleteExecution(card)) return [];

  if (card.type === 'Magic' && (card.subtype === 'Normal' || card.subtype === 'React')) {
    const blockers: string[] = [];
    const unsupportedReason = getUnsupportedEffectReason(card);
    if (unsupportedReason) blockers.push(`runtime refuses the whole effect: ${unsupportedReason}`);
    const parsed = parseCardAbility(card);
    const hasResolvedOperation = parsed.drawCount > 0 || parsed.powerMod !== 0 || parsed.resetsPower ||
      parsed.destroysTarget || parsed.destroysAllOpponentAvatars || parsed.bouncesTarget ||
      parsed.summonsFromHell || parsed.recoversFromHell > 0 || /ยกเลิก(?:การใช้|ความสามารถ)\s*Magic Card/.test(text);
    if (!hasResolvedOperation) {
      blockers.push('no runtime handler resolves any printed effect');
      return blockers;
    }
    // Clause coverage: every action word printed on the card must map to a runtime
    // operation, otherwise the card would only partially resolve "as written".
    if (/ทำลาย/.test(text) && !parsed.destroysTarget && !parsed.destroysAllOpponentAvatars) {
      blockers.push('destruction clause has no runtime handler');
    }
    if (/จั่ว/.test(text) && parsed.drawCount === 0) {
      blockers.push('draw clause has no runtime handler');
    }
    if ((text.match(/POWER\s*[+-]?\d+/gi)?.length ?? 0) > 1) {
      blockers.push('multiple POWER modifiers exceed the single-target runtime handler');
    }
    if (/กลับขึ้นมือ|นำขึ้นมือ/.test(text) && !parsed.bouncesTarget) {
      blockers.push('bounce-to-hand clause has no runtime handler');
    }
    if (/นรก/.test(text) && !parsed.summonsFromHell && parsed.recoversFromHell === 0) {
      blockers.push('Hell interaction clause has no runtime handler');
    }
    return blockers;
  }

  if (card.type === 'Magic' && card.subtype === 'Modification') {
    const parsed = parseCardAbility(card);
    if (parsed.powerMod !== 0 || parsed.grantsKeyword) return [];
    return ['Modification equip has no runtime handler for its printed effect'];
  }

  // Cards whose text the adapter cannot fully parse resolve automatically only
  // through the legacy handlers audited above; anything else stays manual so the
  // player is never cheated out of a printed effect.
  return ['printed effect has no verified runtime execution path'];
}

export function executeLifeCardAbilityImmediate(
  state: GameState,
  playerId: string,
  lifeCard: CardInstance
): { state: GameState; logs: string[] } {
  const beforeState = state;
  const direct = executeCardAbility(state, playerId, lifeCard, 'LIFE_FLIP');
  const staticAst = getVerifiedStaticAst(lifeCard.card);
  if (direct.state !== beforeState || (!staticAst && direct.logs.length > 0)) {
    return direct;
  }
  if (!staticAst) return direct;
  let nextState = state;
  const logs: string[] = [];
  for (let clauseIndex = 0; clauseIndex < staticAst.clauses.length; clauseIndex++) {
    const clause = staticAst.clauses[clauseIndex];
    if (!clause || clause.effects.length === 0) continue;
    const adapterCtx = {
      actorId: playerId,
      sourceInstanceId: lifeCard.instanceId,
      sourceCardType: 'Life' as const
    };
    const req = analyzeAstClauseRequirements(nextState, staticAst, clauseIndex, adapterCtx);
    if (req.status === 'READY') {
      const astRes = executeAstClause(nextState, staticAst, clauseIndex, adapterCtx);
      if (astRes.ok) {
        nextState = astRes.state;
        logs.push(...(astRes.logs.length > 0 ? astRes.logs : [`${lifeCard.card.name}: ผลของการ์ดทำงานแล้ว`]));
      }
    } else if (req.status === 'NEEDS_INPUT') {
      const triggerId = `${state.id}:bt07-001-life:${state.turnNumber}:${playerId}:${lifeCard.instanceId}:clause${clauseIndex}`;
      const existing = nextState.pendingInteractiveTriggers ?? [];
      if (!existing.some(item => item.id === triggerId)) {
        const pendingTrigger: PendingInteractiveTrigger = {
          id: triggerId,
          eventId: `${state.id}:bt07-001-life:${state.turnNumber}:${playerId}:${lifeCard.instanceId}`,
          sourceInstanceId: lifeCard.instanceId,
          card: lifeCard.card,
          controllerId: playerId,
          eventType: 'PHASE_STARTED',
          clauseIndex,
          ast: staticAst,
          promptKind: req.modalPrompt ? 'MODAL' : req.dicePrompt ? 'DICE' : req.costPrompt ? 'COST' : 'TARGET',
          turnNumber: state.turnNumber
        };
        nextState = {
          ...nextState,
          pendingInteractiveTriggers: [...existing, pendingTrigger]
        };
        logs.push(`${lifeCard.card.name}: รอผู้เล่นเลือกเป้าหมายความสามารถ LIFE Card`);
      }
    }
  }
  return { state: nextState, logs };
}

registerMagicAbilityExecutor((state, actorId, sourceCard, targetAvatarId) =>
  executeCardAbility(state, actorId, sourceCard, 'MAGIC_CAST', targetAvatarId)
);

registerImmediateLifeCardExecutor(executeLifeCardAbilityImmediate);
